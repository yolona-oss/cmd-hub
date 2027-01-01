import type { BillingLedger, SubscriptionTerm, ConfirmedPayment, BillingPlan, RenewalQuote, SubscriptionPayment, PaymentAmount } from '@cmd-hub/common'
import type { mongo } from 'mongoose'
import { adminTransaction } from '../../admin-transaction'
import { isDeepStrictEqual } from 'node:util'
import { DuplicatePaymentError } from './store'
import type { BillingStore } from './store'

export class Subscriptions {
    constructor(private readonly store: BillingStore) {}

    async publishPlan(plan: BillingPlan): Promise<void> {
        if (!plan.id || !Number.isSafeInteger(plan.version) || plan.version < 1 ||
            !Number.isSafeInteger(plan.amount.units) || plan.amount.units < 1 || !plan.amount.currency ||
            !Number.isSafeInteger(plan.durationDays) || plan.durationDays < 1 || plan.durationDays > 3650 ||
            !Number.isSafeInteger(plan.rolloverCap) || plan.rolloverCap < 0 ||
            (plan.allowance !== null && (!Number.isSafeInteger(plan.allowance) || plan.allowance < 0 ||
                !Number.isSafeInteger(plan.allowance + plan.rolloverCap)))) {
            throw new RangeError('Invalid plan version')
        }
        const _id = this.store.key(plan.id, String(plan.version))
        try {
            await this.store.plans.insertOne({ ...plan, _id }, { session: adminTransaction.getStore() })
        } catch (error) {
            if ((error as { code?: number }).code !== 11000) throw error
            const existing = await this.store.plans.findOne({ _id })
            if (!existing) throw error
            const { _id: ignored, ...version } = existing
            if (!isDeepStrictEqual(version, plan)) throw new Error('Plan version already has different terms')
        }
    }

    async planStatus(planId: string): ReturnType<BillingLedger['planStatus']> {
        if (!await this.store.plans.findOne({ id: planId })) return undefined
        return await this.store.archivedPlans.findOne({ _id: planId }) ? 'archived' : 'active'
    }

    async setPlanArchived(planId: string, archived: boolean): Promise<boolean> {
        const session = adminTransaction.getStore()
        if (!await this.store.plans.findOne({ id: planId }, { session })) return false
        if (!archived) {
            return (await this.store.archivedPlans.deleteOne({ _id: planId }, { session })).deletedCount === 1
        }
        const result = await this.store.archivedPlans.updateOne(
            { _id: planId }, { $setOnInsert: { _id: planId } }, { upsert: true, session },
        )
        return result.upsertedCount === 1
    }

    async latestSubscription(accountId: string): Promise<SubscriptionTerm | undefined> {
        const last = await this.store.subscriptions.find({ 'term.accountId': accountId, revokedAt: { $exists: false } })
            .sort({ 'term.expiresAt': -1 }).limit(1).next()
        return last?.term
    }

    async pendingRenewal(orderId: string): Promise<SubscriptionPayment | undefined> {
        return (await this.store.renewals.findOne({ _id: orderId, paymentId: { $exists: false }, cancelledAt: { $exists: false } }))?.order
    }

    async quoteRenewal(accountId: string, termId: string): Promise<RenewalQuote | undefined> {
        return this.readRenewalQuote(accountId, termId)
    }

    private async readRenewalQuote(accountId: string, termId: string, session?: mongo.ClientSession): Promise<RenewalQuote | undefined> {
        const previous = await this.store.subscriptions.findOne({ _id: this.store.key(accountId, termId) }, { session })
        if (!previous || previous.revokedAt || await this.store.archivedPlans.findOne({ _id: previous.term.planId }, { session })) return undefined
        const planVersion = await this.store.plans.find({ id: previous.term.planId, version: { $gte: previous.term.planVersion } }, { session })
            .sort({ version: -1 }).limit(1).next()
        if (!planVersion) return undefined
        const { _id, ...plan } = planVersion
        const paid = previous.term.paidAmount
        return { termId, plan, requiresConsent: paid?.currency !== plan.amount.currency || paid.units < plan.amount.units }
    }

    async recoverRenewalCheckout(
        accountId: string, termId: string, provider: string, verifyUnpaid: (orderId: string) => Promise<boolean>,
    ): Promise<'ready' | 'pending' | 'paid'> {
        const pending = {
            'order.accountId': accountId, priorTermId: termId, 'order.provider': provider,
            cancelledAt: { $exists: false }, paymentId: { $exists: false }, checkoutAttempt: { $exists: true },
        }
        const order = await this.store.renewals.findOne(pending)
        if (!order) return 'ready'
        const claim = { ...pending, _id: order._id, checkoutAttempt: order.checkoutAttempt }
        if (!order.checkoutStartedAt) {
            // Legacy claims have no timestamp. Start the grace period on first retry.
            await this.store.renewals.updateOne({ ...claim, checkoutStartedAt: { $exists: false } },
                { $set: { checkoutStartedAt: this.store.now() } })
            return 'pending'
        }
        if (this.store.now().getTime() - order.checkoutStartedAt.getTime() < 3_600_000) return 'pending'
        if (!await verifyUnpaid(order._id)) return 'paid'

        // A receipt or another retry can win while payment history is being read.
        const closed = await this.store.renewals.updateOne({ ...claim, checkoutStartedAt: order.checkoutStartedAt },
            { $set: { cancelledAt: this.store.now() } })
        return closed.modifiedCount ? 'ready' : 'pending'
    }

    async prepareRenewal(accountId: string, orderId: string, provider: string, quote: RenewalQuote, consent?: PaymentAmount): Promise<SubscriptionPayment> {
        if (quote.requiresConsent && !isDeepStrictEqual(consent, quote.plan.amount)) throw new Error('Renewal price requires explicit consent')
        if (!orderId || !provider) throw new RangeError('Invalid renewal order')
        const order: SubscriptionPayment = {
            id: orderId, accountId, provider, amount: quote.plan.amount, planId: quote.plan.id, planVersion: quote.plan.version,
        }
        return this.store.transaction(accountId, async session => {
            const current = await this.readRenewalQuote(accountId, quote.termId, session)
            if (!current || !isDeepStrictEqual(current, quote)) throw new Error('Renewal quote has changed')
            const existing = await this.store.renewals.findOne({
                'order.accountId': accountId, priorTermId: quote.termId,
                revokedAt: { $exists: false }, cancelledAt: { $exists: false },
            }, { session })
            if (existing) {
                if (existing.paymentId || existing.order.provider !== provider) {
                    throw new Error('This term already has a renewal order')
                }
                if (isDeepStrictEqual(existing.plan, quote.plan)) return existing.order

                // Stars requires a successful pre-checkout claim before payment. Retire
                // the old link and insert its replacement in the same transaction.
                if (provider !== 'telegram-stars' || existing._id === orderId) {
                    throw new Error('This term already has a renewal order')
                }
                const retired = await this.store.renewals.updateOne({
                    _id: existing._id, checkoutAttempt: { $exists: false },
                    paymentReference: { $exists: false }, paymentId: { $exists: false },
                }, { $set: { cancelledAt: this.store.now() } }, { session })
                if (!retired.modifiedCount) throw new Error('This term already has a renewal order')
            }
            await this.store.renewals.insertOne({ _id: orderId, order, priorTermId: quote.termId, plan: quote.plan }, { session })
            return order
        })
    }

    async fulfillRenewal(payment: ConfirmedPayment): ReturnType<BillingLedger['fulfillRenewal']> {
        const renewal = await this.store.renewals.findOne({ _id: payment.orderId })
        if (!renewal || !payment.paymentId || renewal.order.provider !== payment.provider ||
            !isDeepStrictEqual(renewal.order.amount, payment.amount)) return 'mismatch'
        const { accountId } = renewal.order
        try {
            return await this.store.transaction(accountId, async session => {
                const current = await this.store.renewals.findOne({ _id: payment.orderId }, { session })
                if (!current || current.cancelledAt || (current.paymentReference && current.paymentReference !== payment.paymentId)) return 'mismatch'
                if (current.paymentId) return current.paymentId === payment.paymentId ? 'duplicate' : 'mismatch'
                const previous = await this.store.subscriptions.findOne({ _id: this.store.key(accountId, current.priorTermId) }, { session })
                if (!previous) return 'mismatch'
                const { plan } = current
                const now = this.store.now()
                const startsAt = previous.term.expiresAt > now ? previous.term.expiresAt : now
                const expiresAt = new Date(startsAt.getTime() + plan.durationDays * 86400_000)
                const overlaps = await this.store.subscriptions.findOne({
                    revokedAt: { $exists: false }, 'term.accountId': accountId, 'term.startsAt': { $lt: expiresAt }, 'term.expiresAt': { $gt: startsAt },
                }, { session })
                if (overlaps) return 'mismatch'
                const key = this.store.key(payment.provider, payment.paymentId)
                if (await this.store.paymentIds.findOne({ _id: key }, { session })) return 'mismatch'
                try {
                    await this.store.paymentIds.insertOne({ _id: key, orderId: payment.orderId }, { session })
                } catch (error) {
                    if ((error as { code?: number }).code === 11000) throw new DuplicatePaymentError()
                    throw error
                }
                const term: SubscriptionTerm = {
                    id: payment.orderId, accountId, planId: plan.id, planVersion: plan.version,
                    startsAt, expiresAt, allowance: plan.allowance, paidAmount: payment.amount,
                    ...(plan.eligibleCommands && { eligibleCommands: plan.eligibleCommands }),
                }
                await this.store.subscriptions.insertOne({
                    _id: this.store.key(accountId, term.id), term, remaining: plan.allowance,
                    rollover: { priorTermId: previous._id, cap: plan.rolloverCap },
                }, { session })
                await this.store.renewals.updateOne({ _id: payment.orderId }, { $set: { paymentId: payment.paymentId, paidAt: now } }, { session })
                return 'fulfilled'
            })
        } catch (error) {
            if (error instanceof DuplicatePaymentError) return 'mismatch'
            throw error
        }
    }

    async activateSubscription(term: SubscriptionTerm): Promise<void> {
        if (!Number.isSafeInteger(term.planVersion) || term.planVersion < 1 ||
            !Number.isFinite(term.startsAt.getTime()) || !Number.isFinite(term.expiresAt.getTime()) ||
            term.startsAt >= term.expiresAt ||
            (term.allowance !== null && (!Number.isSafeInteger(term.allowance) || term.allowance < 0))) {
            throw new RangeError('Invalid subscription term')
        }
        const { eligibleCommands, ...terms } = term
        const normalized = { ...terms, ...(eligibleCommands && { eligibleCommands: [...new Set(eligibleCommands)].sort() }) }
        await this.store.transaction(term.accountId, async session => {
            const _id = this.store.key(term.accountId, term.id)
            const existing = await this.store.subscriptions.findOne({ _id }, { session })
            if (existing) {
                if (!isDeepStrictEqual(existing.term, normalized)) throw new Error('Subscription ID already has different terms')
                return
            }
            const overlapping = await this.store.subscriptions.findOne({
                revokedAt: { $exists: false }, 'term.accountId': term.accountId,
                'term.startsAt': { $lt: term.expiresAt },
                'term.expiresAt': { $gt: term.startsAt },
            }, { session })
            if (overlapping) throw new Error('Subscription overlaps an existing prepaid term')
            await this.store.subscriptions.insertOne({ _id, term: normalized, remaining: term.allowance }, { session })
        })
    }
}
