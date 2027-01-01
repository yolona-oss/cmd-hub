import type { BillingLedger, BillingSettlement, CreditGrant, SubscriptionTerm, ConfirmedPayment, ConfirmedRefund, CreditPurchase, CreditReversal, BatchCreditQuote, RunPrice, BillingStatistics, BillingPlan, RenewalQuote, SubscriptionPayment, PaymentAmount, CreditPromo, ServedCredits } from '@cmd-hub/common'
import { BILLING_LEASE_RENEWAL_MS } from '@cmd-hub/common'
import { isDeepStrictEqual } from 'node:util'
import type { Connection, mongo } from 'mongoose'
import { adminTransaction } from '../admin-transaction'

interface GrantRecord extends CreditGrant {
    _id: string
    createdAt: Date
    remaining: number
    reversal?: { credits: number; at: Date }
}

interface SubscriptionRecord {
    revokedAt?: Date
    _id: string
    term: SubscriptionTerm
    remaining: number | null
    rollover?: { priorTermId: string; cap: number }
}

interface PurchaseRecord extends CreditPurchase {
    _id: string
    confirmation?: { paymentId: string; at: Date }
    refundedAt?: Date
    verifiedRefundUnits?: number
    reviewedPartialUnits?: number
    partialCreditsReversed?: number
    refundReportedAt?: Date
    refundKind?: 'refund' | 'chargeback'
    chargebackReference?: string
    originalAmount?: PaymentAmount
    checkoutAttempt?: string
    createdAt?: Date
    cancelledAt?: Date
    paymentReference?: string
    checkedAt?: Date
}

interface RenewalRecord {
    verifiedRefundUnits?: number
    reviewedRefundUnits?: number
    refundKind?: 'refund' | 'chargeback'
    revokedAt?: Date
    _id: string
    order: SubscriptionPayment
    priorTermId: string
    paidAt?: Date
    cancelledAt?: Date
    plan: BillingPlan
    paymentId?: string
    checkoutAttempt?: string
    checkoutStartedAt?: Date
    paymentReference?: string
    checkedAt?: Date
}

interface Reservation {
    _id: string
    accountId: string
    runId: string
    leaseUntil: Date
    providerRetried?: boolean
    servingNode?: { nodeId: string; operatorManagerId?: string }
    settledAt?: Date
    adjustment?: boolean
    credits: number
    allocations: { grantId: string; credits: number }[]
    subscriptionId?: string
    checkpoint: boolean
    settlement?: BillingSettlement
}

class DuplicatePaymentError extends Error {}

export class MongoBillingLedger implements BillingLedger {
    private readonly grants: mongo.Collection<GrantRecord>
    private readonly purchases: mongo.Collection<PurchaseRecord>
    private readonly paymentRefunds: mongo.Collection<ConfirmedRefund & { _id: string; at: Date }>
    private readonly paymentIds: mongo.Collection<{ _id: string; orderId: string }>
    private readonly commandPrices: mongo.Collection<RunPrice & { _id: string }>
    private readonly promos: mongo.Collection<{ _id: string; promo: CreditPromo; used: number; held: number }>
    private readonly redemptions: mongo.Collection<{ _id: string; at: Date }>
    private readonly archivedPlans: mongo.Collection<{ _id: string }>
    private readonly plans: mongo.Collection<BillingPlan & { _id: string }>
    private readonly renewals: mongo.Collection<RenewalRecord>
    private readonly completions: mongo.Collection<{ _id: string; accountId: string; command: string; at: Date }>
    private readonly subscriptions: mongo.Collection<SubscriptionRecord>
    private readonly reservations: mongo.Collection<Reservation>
    private readonly accounts: mongo.Collection<{ _id: string; revision: number }>

    constructor(
        private readonly connection: Connection,
        private readonly now: () => Date = () => new Date(),
        private readonly refundMode: 'auto-unused' | 'review' = 'review',
        private readonly partialRefundMode: 'review' | 'proportional' = 'review',
    ) {
        const db = connection.db
        if (!db) throw new Error('Billing ledger requires a connected Mongo database')
        this.grants = db.collection<GrantRecord>('billing_credit_grants')
        this.purchases = db.collection<PurchaseRecord>('billing_purchases')
        this.paymentRefunds = db.collection('billing_verified_refunds')
        this.paymentIds = db.collection('billing_payment_ids')
        this.commandPrices = db.collection('billing_prices')
        this.promos = db.collection('billing_promos')
        this.redemptions = db.collection('billing_promo_redemptions')
        this.plans = db.collection('billing_plan_versions')
        this.archivedPlans = db.collection('billing_archived_plans')
        this.renewals = db.collection('billing_renewals')
        this.completions = db.collection('billing_command_completions')
        this.subscriptions = db.collection<SubscriptionRecord>('billing_subscription_terms')
        this.reservations = db.collection<Reservation>('billing_reservations')
        this.accounts = db.collection('billing_credit_accounts')
    }

    async initialize(): Promise<void> {
        await Promise.all([
            this.grants.createIndex({ accountId: 1, expiresAt: 1, createdAt: 1 }),
            this.reservations.createIndex({ settlement: 1, leaseUntil: 1 }),
            this.reservations.createIndex({ settlement: 1, settledAt: 1 }),
            this.subscriptions.createIndex({ 'term.accountId': 1, 'term.expiresAt': 1 }),
            this.completions.createIndex({ command: 1, at: 1, accountId: 1 }),
            this.plans.createIndex({ id: 1, version: -1 }),
            this.purchases.createIndex({ provider: 1, confirmation: 1, createdAt: 1 }),
            this.purchases.createIndex({ provider: 1, chargebackReference: 1 }, {
                unique: true, partialFilterExpression: { chargebackReference: { $exists: true } },
            }),
        ])
    }

    private key(accountId: string, id: string): string {
        return JSON.stringify([accountId, id])
    }

    private async transaction<T>(accountId: string, run: (session: mongo.ClientSession) => Promise<T>): Promise<T> {
        const outer = adminTransaction.getStore()
        if (outer) {
            await this.accounts.updateOne({ _id: accountId }, { $inc: { revision: 1 } }, { upsert: true, session: outer })
            return run(outer)
        }
        // Initialize the lock document outside the transaction so concurrent first use
        // can retry write conflicts without racing transactional upserts.
        try {
            await this.accounts.updateOne({ _id: accountId }, { $setOnInsert: { revision: 0 } }, { upsert: true })
        } catch (error) {
            if ((error as { code?: number }).code !== 11000) throw error
        }
        const session = await this.connection.startSession()
        try {
            return await session.withTransaction(async () => {
                await this.accounts.updateOne({ _id: accountId }, { $inc: { revision: 1 } }, { session })
                return run(session)
            })
        } finally {
            await session.endSession()
        }
    }

    private usable(accountId: string) {
        return {
            accountId,
            remaining: { $gt: 0 },
            $or: [{ expiresAt: { $exists: false } }, { expiresAt: { $gt: this.now() } }],
        }
    }

    async grant(grant: CreditGrant): Promise<void> {
        if (!Number.isSafeInteger(grant.credits) || grant.credits < 1 ||
            (grant.expiresAt && !Number.isFinite(grant.expiresAt.getTime()))) {
            throw new RangeError('Invalid credit grant')
        }
        await this.transaction(grant.accountId, async session => {
            const _id = this.key(grant.accountId, grant.id)
            const existing = await this.grants.findOne({ _id }, { session })
            if (existing) {
                if (existing.credits !== grant.credits || existing.expiresAt?.getTime() !== grant.expiresAt?.getTime()) {
                    throw new Error('Credit grant ID already has different terms')
                }
                return
            }
            const { expiresAt, ...terms } = grant
            await this.grants.insertOne({
                ...terms, _id, ...(expiresAt && { expiresAt }), createdAt: this.now(), remaining: grant.credits,
            }, { session })
        })
    }

    async rememberPaymentReference(orderId: string, provider: string, paymentId: string, renewal = false): Promise<void> {
        if (!paymentId) throw new RangeError('Missing provider payment reference')
        const reference = { $or: [{ paymentReference: { $exists: false } }, { paymentReference: paymentId }] }
        const update = { $set: { paymentReference: paymentId } }
        const result = renewal
            ? await this.renewals.updateOne({ _id: orderId, 'order.provider': provider, ...reference }, update)
            : await this.purchases.updateOne({ _id: orderId, provider, ...reference }, update)
        if (!result.matchedCount) throw new Error('Pending payment reference does not match the order')
    }

    async cancelPendingPayment(payment: ConfirmedPayment): ReturnType<BillingLedger['cancelPendingPayment']> {
        const purchase = await this.purchases.findOne({
            _id: payment.orderId, provider: payment.provider, paymentReference: payment.paymentId,
            'amount.currency': payment.amount.currency, 'amount.units': payment.amount.units,
        })
        if (purchase) {
            return this.transaction(purchase.accountId, async session => {
                const current = await this.purchases.findOne({ _id: purchase.id }, { session })
                if (!current || current.confirmation) return 'mismatch'
                if (current.cancelledAt) return 'duplicate'
                await this.purchases.updateOne({ _id: current._id }, { $set: { cancelledAt: this.now() } }, { session })
                if (current.promoCode) await this.promos.updateOne({ _id: current.promoCode }, { $inc: { held: -1 } }, { session })
                return 'canceled'
            })
        }
        const filter = {
            _id: payment.orderId, 'order.provider': payment.provider, paymentReference: payment.paymentId,
            'order.amount.currency': payment.amount.currency, 'order.amount.units': payment.amount.units,
            paymentId: { $exists: false },
        }
        const result = await this.renewals.updateOne({ ...filter, cancelledAt: { $exists: false } }, { $set: { cancelledAt: this.now() } })
        if (result.modifiedCount) return 'canceled'
        return await this.renewals.findOne({ ...filter, cancelledAt: { $exists: true } }) ? 'duplicate' : 'mismatch'
    }

    async pendingPaymentReferences(provider: string, limit: number): Promise<string[]> {
        const renewal = { 'order.provider': provider, paymentId: { $exists: false }, cancelledAt: { $exists: false }, paymentReference: { $exists: true } }
        const purchase = { provider, confirmation: { $exists: false }, cancelledAt: { $exists: false }, paymentReference: { $exists: true } }
        const [purchases, renewals] = await Promise.all([
            this.purchases.find(purchase).sort({ checkedAt: 1 }).limit(limit).toArray(),
            this.renewals.find(renewal).sort({ checkedAt: 1 }).limit(limit).toArray(),
        ])
        const sorted = [...purchases, ...renewals].sort((a, b) => (a.checkedAt?.getTime() ?? 0) - (b.checkedAt?.getTime() ?? 0))
            .slice(0, limit)
        const references = sorted.flatMap(order => order.paymentReference ? [order.paymentReference] : [])
        const checkedAt = this.now()
        await Promise.all([
            this.purchases.updateMany({ ...purchase, paymentReference: { $in: references } }, { $set: { checkedAt } }),
            this.renewals.updateMany({ ...renewal, paymentReference: { $in: references } }, { $set: { checkedAt } }),
        ])
        return [...new Set(references)]
    }

    async claimCheckout(orderId: string, accountId: string, provider: string, amount: PaymentAmount, attemptId: string): Promise<boolean> {
        if (!attemptId) return false
        const attempt = { $or: [{ checkoutAttempt: { $exists: false } }, { checkoutAttempt: attemptId }] }
        const purchase = await this.purchases.updateOne({
            _id: orderId, accountId, provider, 'amount.currency': amount.currency, 'amount.units': amount.units,
            confirmation: { $exists: false }, cancelledAt: { $exists: false }, ...attempt,
        }, { $set: { checkoutAttempt: attemptId } })
        if (purchase.matchedCount) return true
        const renewal = await this.renewals.updateOne({
            _id: orderId, 'order.accountId': accountId, 'order.provider': provider,
            'order.amount.currency': amount.currency, 'order.amount.units': amount.units,
            paymentId: { $exists: false }, cancelledAt: { $exists: false }, ...attempt,
        }, { $set: { checkoutAttempt: attemptId, checkoutStartedAt: this.now() } })
        return renewal.matchedCount > 0
    }

    async pendingPurchase(orderId: string): Promise<CreditPurchase | undefined> {
        const order = await this.purchases.findOne({ _id: orderId, confirmation: { $exists: false }, cancelledAt: { $exists: false } })
        if (!order) return undefined
        const { id, accountId, provider, amount, credits } = order
        return { id, accountId, provider, amount, credits }
    }

    async prices(): Promise<RunPrice[]> {
        const records = await this.commandPrices.find({}, { session: adminTransaction.getStore() }).toArray()
        return records.map(({ command, credits, creditsEnabled }) => ({ command, credits, creditsEnabled }))
    }

    async setPrice(price: RunPrice): Promise<void> {
        if (!/^[a-zA-Z0-9_-]{1,64}$/.test(price.command) || !Number.isSafeInteger(price.credits) || price.credits < 1) {
            throw new RangeError('Invalid command price')
        }
        await this.commandPrices.updateOne({ _id: price.command }, { $set: price }, { upsert: true, session: adminTransaction.getStore() })
    }

    async publishPromo(promo: CreditPromo): Promise<void> {
        if (!/^[A-Z0-9_-]{1,48}$/.test(promo.code) || !Number.isSafeInteger(promo.maximumUses) || promo.maximumUses < 1 ||
            !Number.isFinite(promo.expiresAt.getTime()) || promo.expiresAt <= this.now() ||
            (promo.kind === 'grant' && (!Number.isSafeInteger(promo.credits) || promo.credits < 1 ||
                !Number.isSafeInteger(promo.lifetimeDays) || promo.lifetimeDays < 1 || promo.lifetimeDays > 3650)) ||
            (promo.kind === 'discount' && (!Number.isSafeInteger(promo.percent) || promo.percent < 1 || promo.percent > 99))) {
            throw new RangeError('Invalid promo settings')
        }
        try {
            await this.promos.insertOne({ _id: promo.code, promo, held: 0, used: 0 }, { session: adminTransaction.getStore() })
        } catch (error) {
            if ((error as { code?: number }).code !== 11000) throw error
            const existing = await this.promos.findOne({ _id: promo.code })
            if (!existing || !isDeepStrictEqual(existing.promo, promo)) throw new Error('Promo code already has different terms')
        }
    }

    async redeemPromo(accountId: string, code: string): ReturnType<BillingLedger['redeemPromo']> {
        return this.transaction(accountId, async session => {
            const _id = this.key(accountId, code)
            if (await this.redemptions.findOne({ _id }, { session })) return 'duplicate'
            const now = this.now()
            const promo = await this.promos.findOne({ _id: code, 'promo.expiresAt': { $gt: now } }, { session })
            if (!promo || promo.promo.kind !== 'grant' || promo.used + promo.held >= promo.promo.maximumUses) return 'unavailable'
            const { credits, lifetimeDays } = promo.promo
            await this.promos.updateOne({ _id: code }, { $inc: { used: 1 } }, { session })
            await this.grants.insertOne({
                _id: JSON.stringify([accountId, 'promo', code]), id: code, accountId, credits, remaining: credits,
                createdAt: now, expiresAt: new Date(now.getTime() + lifetimeDays * 86400_000),
            }, { session })
            await this.redemptions.insertOne({ _id, at: now }, { session })
            return 'redeemed'
        })
    }

    async createPurchase(purchase: CreditPurchase): Promise<CreditPurchase> {
        if (!purchase.id || !purchase.accountId || !purchase.provider || !purchase.amount.currency ||
            !Number.isSafeInteger(purchase.amount.units) || purchase.amount.units < 1 ||
            !Number.isSafeInteger(purchase.credits) || purchase.credits < 1) {
            throw new RangeError('Invalid credit purchase')
        }
        return this.transaction(purchase.accountId, async session => {
            const existing = await this.purchases.findOne({ _id: purchase.id }, { session })
            if (existing) {
                if (existing.cancelledAt || existing.accountId !== purchase.accountId || existing.provider !== purchase.provider ||
                    existing.credits !== purchase.credits || existing.promoCode !== purchase.promoCode ||
                    !isDeepStrictEqual(existing.originalAmount ?? existing.amount, purchase.amount)) {
                    throw new Error('Purchase ID already has different terms')
                }
                return { ...purchase, amount: existing.amount }
            }
            const promoCode = purchase.promoCode
            if (!promoCode) {
                await this.purchases.insertOne({ ...purchase, _id: purchase.id, createdAt: this.now() }, { session })
                return purchase
            }
            const promo = await this.promos.findOne({ _id: promoCode, 'promo.expiresAt': { $gt: this.now() } }, { session })
            if (!promo || promo.promo.kind !== 'discount' || promo.used + promo.held >= promo.promo.maximumUses) {
                throw new Error('Purchase promo is unavailable')
            }
            const discounted = Number(BigInt(purchase.amount.units) * BigInt(100 - promo.promo.percent) / 100n)
            const effective = { ...purchase, amount: { ...purchase.amount, units: Math.max(1, discounted) } }
            await this.promos.updateOne({ _id: promoCode }, { $inc: { held: 1 } }, { session })
            await this.purchases.insertOne({ ...effective, _id: purchase.id, originalAmount: purchase.amount, createdAt: this.now() }, { session })
            return effective
        })
    }

    async fulfillPurchase(payment: ConfirmedPayment): ReturnType<BillingLedger['fulfillPurchase']> {
        if (!payment.paymentId) return 'mismatch'
        const purchase = await this.purchases.findOne({ _id: payment.orderId })
        if (!purchase || purchase.provider !== payment.provider ||
            purchase.amount.currency !== payment.amount.currency || purchase.amount.units !== payment.amount.units) {
            return 'mismatch'
        }
        try {
            return await this.transaction(purchase.accountId, async session => {
                const current = await this.purchases.findOne({ _id: purchase._id }, { session })
                if (!current || current.cancelledAt || (current.paymentReference && current.paymentReference !== payment.paymentId)) return 'mismatch'
                if (current.confirmation) return current.confirmation.paymentId === payment.paymentId ? 'duplicate' : 'mismatch'
                const key = this.key(payment.provider, payment.paymentId)
                if (await this.paymentIds.findOne({ _id: key }, { session })) return 'mismatch'
                try {
                    await this.paymentIds.insertOne({ _id: key, orderId: purchase.id }, { session })
                } catch (error) {
                    if ((error as { code?: number }).code === 11000) throw new DuplicatePaymentError()
                    throw error
                }
                const id = purchase.id
                const accountId = purchase.accountId
                const createdAt = this.now()
                await this.grants.insertOne({
                    _id: JSON.stringify([accountId, 'purchase', id]), id, accountId,
                    credits: purchase.credits, remaining: purchase.credits, createdAt,
                }, { session })
                if (purchase.promoCode) {
                    await this.promos.updateOne({ _id: purchase.promoCode }, { $inc: { held: -1, used: 1 } }, { session })
                }
                await this.purchases.updateOne(
                    { _id: purchase._id },
                    { $set: { confirmation: { paymentId: payment.paymentId, at: createdAt } } },
                    { session },
                )
                return 'fulfilled'
            })
        } catch (error) {
            if (error instanceof DuplicatePaymentError) return 'mismatch'
            throw error
        }
    }

    reverseGrant(accountId: string, grantId: string, approveUsed = false): Promise<CreditReversal> {
        return this.reverseCredit(accountId, this.key(accountId, grantId), approveUsed ? 'approve' : 'auto-unused')
    }

    async pendingRefunds(orderId?: string): ReturnType<BillingLedger['pendingRefunds']> {
        const orders = await this.purchases.find({
            ...(orderId && { _id: orderId }),
            refundedAt: { $exists: false },
            $or: [{ refundReportedAt: { $exists: true } }, { $expr: { $gt: [
                { $ifNull: ['$verifiedRefundUnits', 0] }, { $ifNull: ['$reviewedPartialUnits', 0] },
            ] } }],
        }).sort({ refundReportedAt: 1 }).limit(50).toArray()
        const renewals = await this.renewals.find({
            ...(orderId && { _id: orderId }),
            verifiedRefundUnits: { $gt: 0 },
            $expr: { $gt: ['$verifiedRefundUnits', { $ifNull: ['$reviewedRefundUnits', 0] }] },
        }).sort({ paidAt: 1 }).limit(50).toArray()
        const purchases = orders.map(order => {
            const units = order.verifiedRefundUnits ?? order.amount.units
            return {
                orderId: order.id, provider: order.provider, amount: { ...order.amount, units },
                kind: order.refundKind ?? 'refund',
                ...(units < order.amount.units && { partial: true }),
            }
        })
        return [...purchases, ...renewals.map(({ order, verifiedRefundUnits, refundKind }) => ({
            orderId: order.id, provider: order.provider, renewal: true,
            amount: { ...order.amount, units: verifiedRefundUnits! }, kind: refundKind ?? 'refund' as const,
            ...(verifiedRefundUnits! < order.amount.units && { partial: true }),
        }))]
    }

    private async reportRenewalRefund(
        payment: ConfirmedPayment, refund?: ConfirmedRefund, kind: 'refund' | 'chargeback' = 'refund',
    ): Promise<CreditReversal> {
        if (!payment.paymentId) return { status: 'missing' }
        const filter = {
            _id: payment.orderId, paymentId: payment.paymentId, 'order.provider': payment.provider,
            'order.amount.currency': payment.amount.currency, 'order.amount.units': payment.amount.units,
        }
        const renewal = await this.renewals.findOne(filter)
        if (!renewal) return { status: 'missing' }
        return this.transaction(renewal.order.accountId, async session => {
            const current = await this.renewals.findOne(filter, { session })
            if (!current) return { status: 'missing' }
            const total = current.verifiedRefundUnits ?? 0
            // A full-payment notification has no separate refund ID. Keep its key
            // distinct from provider-issued refund IDs and book only the remainder.
            const _id = refund ? this.key(payment.provider, refund.refundId)
                : JSON.stringify([payment.provider, 'full', payment.paymentId])
            const existing = await this.paymentRefunds.findOne({ _id }, { session })
            if (existing && (existing.payment.orderId !== current._id ||
                existing.payment.paymentId !== payment.paymentId ||
                (refund && existing.amount.units !== refund.amount.units))) return { status: 'missing' }
            if (existing || total === payment.amount.units) {
                if (current.reviewedRefundUnits !== total) return { status: 'review' }
                return { status: 'reversed', credits: 0, renewal: current.revokedAt ? 'revoked' : 'retained' }
            }
            const amount = refund?.amount ?? { ...payment.amount, units: payment.amount.units - total }
            const next = total + amount.units
            if (next > payment.amount.units) return { status: 'missing' }
            await this.paymentRefunds.insertOne({
                _id, refundId: refund?.refundId ?? payment.paymentId, amount, payment, at: this.now(),
            }, { session })
            await this.renewals.updateOne(filter, { $set: { verifiedRefundUnits: next, refundKind: kind } }, { session })
            return { status: 'review' }
        })
    }

    private async approveRenewalRefund(orderId: string, expectedUnits?: number): Promise<CreditReversal> {
        const renewal = await this.renewals.findOne({ _id: orderId }, { session: adminTransaction.getStore() })
        if (!renewal) return { status: 'missing' }
        const { accountId } = renewal.order
        return this.transaction(accountId, async session => {
            const current = await this.renewals.findOne({ _id: orderId }, { session })
            const units = current?.verifiedRefundUnits
            if (!current || !units || (expectedUnits !== undefined && expectedUnits !== units)) return { status: 'missing' }
            const full = units === current.order.amount.units
            if (current.reviewedRefundUnits !== units) {
                const revokedAt = this.now()
                if (full) {
                    const term = await this.subscriptions.updateOne(
                        { _id: this.key(accountId, orderId) }, { $set: { revokedAt } }, { session },
                    )
                    if (!term.matchedCount) throw new Error('Refunded subscription term is missing')
                }
                await this.renewals.updateOne({ _id: orderId }, {
                    $set: { reviewedRefundUnits: units, ...(full && { revokedAt }) },
                }, { session })
            }
            return { status: 'reversed', credits: 0, renewal: full ? 'revoked' : 'retained' }
        })
    }

    async reportPaymentRefund(refund: ConfirmedRefund): Promise<CreditReversal> {
        const { payment, amount, refundId } = refund
        if (!refundId || !Number.isSafeInteger(amount.units) || amount.units < 1 ||
            amount.units > payment.amount.units || amount.currency !== payment.amount.currency) return { status: 'missing' }
        const purchase = await this.purchases.findOne({
            _id: payment.orderId, provider: payment.provider, 'confirmation.paymentId': payment.paymentId,
            'amount.currency': payment.amount.currency, 'amount.units': payment.amount.units,
        })
        if (!purchase) return this.reportRenewalRefund(payment, refund)

        const recorded = await this.transaction(purchase.accountId, async session => {
            const current = await this.purchases.findOne({ _id: purchase.id }, { session })
            if (!current) return 'missing'
            if (current.verifiedRefundUnits === undefined && (current.refundReportedAt || current.refundedAt)) return 'full'
            const _id = this.key(payment.provider, refundId)
            const existing = await this.paymentRefunds.findOne({ _id }, { session })
            const total = current.verifiedRefundUnits ?? 0
            if (existing) {
                if (existing.payment.orderId !== purchase.id || existing.amount.units !== amount.units) return 'missing'
                return total === current.amount.units ? 'full' : 'partial'
            }
            const nextTotal = total + amount.units
            if (nextTotal > current.amount.units) return 'missing'
            const at = this.now()
            await this.paymentRefunds.insertOne({ ...refund, _id, at }, { session })
            const full = nextTotal === current.amount.units
            await this.purchases.updateOne({ _id: purchase.id }, { $set: {
                verifiedRefundUnits: nextTotal,
                ...(full && { refundReportedAt: at, refundKind: 'refund' }),
            } }, { session })
            return full ? 'full' : 'partial'
        })
        if (recorded === 'missing') return { status: 'missing' }
        if (recorded === 'partial') return this.partialRefundMode === 'proportional'
            ? this.applyPartialRefund(purchase, false) : { status: 'review' }
        return this.reversePurchase(purchase.id, this.refundMode)
    }

    private async applyPartialRefund(purchase: PurchaseRecord, approved: boolean, expectedUnits?: number): Promise<CreditReversal> {
        return this.transaction(purchase.accountId, async session => {
            const order = await this.purchases.findOne({ _id: purchase.id }, { session })
            const units = order?.verifiedRefundUnits
            if (!order || !units || units >= order.amount.units || (expectedUnits !== undefined && expectedUnits !== units)) {
                return { status: 'missing' }
            }
            if ((order.reviewedPartialUnits ?? 0) >= units) return { status: 'reversed', credits: 0 }
            const _id = JSON.stringify([order.accountId, 'purchase', order.id])
            const grant = await this.grants.findOne({ _id }, { session })
            if (!grant || grant.reversal) return { status: 'missing' }
            const reversed = order.partialCreditsReversed ?? 0
            const target = Number(BigInt(order.credits) * BigInt(units) / BigInt(order.amount.units))
            const delta = target - reversed
            if (delta > 0 && (grant.remaining < delta || (!approved && grant.remaining < grant.credits - reversed))) return { status: 'review' }
            if (delta) await this.grants.updateOne({ _id }, { $inc: { remaining: -delta } }, { session })
            await this.purchases.updateOne({ _id: order.id }, {
                $set: { reviewedPartialUnits: units, partialCreditsReversed: target },
            }, { session })
            return { status: 'reversed', credits: delta }
        })
    }

    /** Records a full chargeback that a master has verified in the provider's dispute records. */
    async reportChargeback(orderId: string, providerReference: string): Promise<CreditReversal> {
        if (!/^[a-zA-Z0-9._:/-]{1,120}$/.test(providerReference)) return { status: 'missing' }
        const purchase = await this.purchases.findOne({ _id: orderId }, { session: adminTransaction.getStore() })
        if (!purchase?.confirmation) return { status: 'missing' }
        const recorded = await this.transaction(purchase.accountId, async session => {
            const current = await this.purchases.findOne({ _id: orderId }, { session })
            if (!current?.confirmation || current.verifiedRefundUnits || current.refundedAt && !current.chargebackReference) return false
            if (current.refundReportedAt) return current.chargebackReference === providerReference
            if (await this.purchases.findOne({ provider: current.provider, chargebackReference: providerReference }, { session })) return false
            await this.purchases.updateOne({ _id: orderId }, { $set: {
                refundReportedAt: this.now(), refundKind: 'chargeback', chargebackReference: providerReference,
            } }, { session })
            return true
        })
        return recorded ? this.reversePurchase(orderId, this.refundMode) : { status: 'missing' }
    }

    async reportRefund(confirmation: ConfirmedPayment, kind: 'refund' | 'chargeback' = 'refund'): Promise<CreditReversal> {
        const order = await this.purchases.findOne({
            _id: confirmation.orderId, provider: confirmation.provider, 'confirmation.paymentId': confirmation.paymentId,
            'amount.currency': confirmation.amount.currency, 'amount.units': confirmation.amount.units,
        })
        if (!order) return this.reportRenewalRefund(confirmation, undefined, kind)
        await this.purchases.updateOne(
            { _id: order._id, refundReportedAt: { $exists: false } }, { $set: { refundReportedAt: this.now(), refundKind: kind } },
        )
        return this.reversePurchase(order.id, this.refundMode)
    }

    async reversePurchase(orderId: string, mode: 'approve' | 'auto-unused' | 'review'): Promise<CreditReversal> {
        const purchase = await this.purchases.findOne({ _id: orderId }, { session: adminTransaction.getStore() })
        if (!purchase) return { status: 'missing' }
        return this.reverseCredit(purchase.accountId, JSON.stringify([purchase.accountId, 'purchase', orderId]), mode, orderId)
    }

    private async reverseCredit(
        accountId: string, _id: string, mode: 'approve' | 'auto-unused' | 'review', orderId?: string,
    ): Promise<CreditReversal> {
        return this.transaction(accountId, async session => {
            const grant = await this.grants.findOne({ _id }, { session })
            if (!grant) return { status: 'missing' }
            if (grant.reversal) return { status: 'reversed', credits: grant.reversal.credits }
            const order = orderId ? await this.purchases.findOne({ _id: orderId }, { session }) : undefined
            if (mode === 'review' || (mode === 'auto-unused' && grant.remaining < grant.credits - (order?.partialCreditsReversed ?? 0))) {
                return { status: 'review' }
            }
            const reversal = { credits: grant.remaining, at: this.now() }
            await this.grants.updateOne({ _id }, { $set: { remaining: 0, reversal } }, { session })
            if (orderId) await this.purchases.updateOne({ _id: orderId }, { $set: { refundedAt: reversal.at } }, { session })
            return { status: 'reversed', credits: reversal.credits }
        })
    }

    async adjustCredits(accountId: string, operationId: string, credits: number): Promise<boolean> {
        if (!Number.isSafeInteger(credits) || credits === 0) throw new RangeError('Invalid credit correction')
        if (credits > 0) {
            await this.grant({ id: operationId, accountId, credits })
            return true
        }
        // Keep the reservation, capture and reporting tag in one transaction.
        return this.transaction(accountId, session => adminTransaction.run(session, async () => {
            const runId = `adjustment:${operationId}`
            const outcome = await this.reserve(accountId, runId, -credits)
            if (outcome === 'insufficient') return false
            const reservation = await this.reservations.findOne({ _id: this.key(accountId, runId) }, { session })
            if (!reservation) return false
            await this.reservations.updateOne({ _id: reservation._id }, { $set: { adjustment: true } }, { session })
            await this.settleReservation(reservation, 'capture', session)
            return true
        }))
    }

    async approveReportedRefund(orderId: string, expectedUnits?: number): Promise<CreditReversal> {
        const order = await this.purchases.findOne({ _id: orderId }, { session: adminTransaction.getStore() })
        if (!order) return this.approveRenewalRefund(orderId, expectedUnits)
        if (order.refundReportedAt && (expectedUnits === undefined || order.amount.units === expectedUnits)) {
            return this.reversePurchase(orderId, 'approve')
        }
        if (order.verifiedRefundUnits) return this.applyPartialRefund(order, true, expectedUnits)
        return { status: 'missing' }
    }

    async balance(accountId: string): Promise<number> {
        const [balance] = await this.grants.aggregate<{ credits: number }>([
            { $match: this.usable(accountId) },
            { $group: { _id: null, credits: { $sum: '$remaining' } } },
        ], { session: adminTransaction.getStore() }).toArray()
        return balance?.credits ?? 0
    }

    async quote(accountId: string, prices: readonly RunPrice[]): Promise<BatchCreditQuote> {
        const session = await this.connection.startSession()
        try {
            return await session.withTransaction(async () => {
                const now = this.now()
                const subscription = await this.subscriptions.findOne({
                    revokedAt: { $exists: false }, 'term.accountId': accountId, 'term.startsAt': { $lte: now }, 'term.expiresAt': { $gt: now },
                }, { session })
                let allowance = subscription?.remaining === null ? Infinity : subscription?.remaining ?? 0
                if (subscription?.rollover && subscription.remaining !== null) {
                    const prior = await this.subscriptions.findOne({ _id: subscription.rollover.priorTermId, revokedAt: { $exists: false } }, { session })
                    allowance += Math.min(subscription.rollover.cap, prior?.remaining ?? 0)
                }
                const grants = await this.grants.find(this.usable(accountId), { session }).toArray()
                let balance = grants.reduce((sum, grant) => sum + grant.remaining, 0)
                let total = 0
                const items = prices.map(({ command, credits, creditsEnabled }) => {
                    if (credits === 0) return { command, credits, covered: true }
                    if (allowance > 0 && (!subscription?.term.eligibleCommands || subscription.term.eligibleCommands.includes(command))) {
                        allowance--
                        return { command, credits: 0, covered: true, subscription: true }
                    }
                    if (!creditsEnabled) return { command, credits, covered: false, unavailable: true }
                    total += credits
                    const covered = balance >= credits
                    if (covered) balance -= credits
                    return { command, credits, covered }
                })
                return { items, shortfall: Math.max(0, total - grants.reduce((sum, grant) => sum + grant.remaining, 0)) }
            }, { readConcern: { level: 'snapshot' } })
        } finally {
            await session.endSession()
        }
    }

    async activeSubscribers(): Promise<string[]> {
        const now = this.now()
        return this.subscriptions.distinct('term.accountId', {
            revokedAt: { $exists: false },
            'term.startsAt': { $lte: now }, 'term.expiresAt': { $gt: now },
        }) as Promise<string[]>
    }

    async recordCompletion(accountId: string, runId: string, command: string): Promise<void> {
        const _id = this.key(accountId, runId)
        await this.completions.updateOne({ _id }, { $setOnInsert: { accountId, command, at: this.now() } }, { upsert: true })
    }

    async frequentAccounts(command: string, since: Date, minimum: number): Promise<string[]> {
        const records = await this.completions.aggregate<{ _id: string }>([
            { $match: { command, at: { $gte: since } } },
            { $group: { _id: '$accountId', count: { $sum: 1 } } },
            { $match: { count: { $gte: minimum } } },
        ]).toArray()
        return records.map(record => record._id)
    }

    async statistics(): Promise<BillingStatistics> {
        const [currencies, subscribers, captured] = await Promise.all([
            this.purchases.aggregate<BillingStatistics['currencies'][number]>([
                { $match: { confirmation: { $exists: true } } },
                { $project: {
                    currency: '$amount.currency', purchaseCount: { $literal: 1 }, purchased: '$amount.units',
                    refundCount: { $cond: [{ $and: ['$refundedAt', { $not: ['$verifiedRefundUnits'] }] }, 1, 0] },
                    refunded: { $cond: [{ $and: ['$refundedAt', { $not: ['$verifiedRefundUnits'] }] }, '$amount.units', 0] },
                } },
                { $unionWith: {
                    coll: this.renewals.collectionName,
                    pipeline: [
                        { $match: { paymentId: { $exists: true } } },
                        { $project: { currency: '$order.amount.currency', purchaseCount: { $literal: 1 }, purchased: '$order.amount.units' } },
                    ],
                } },
                { $unionWith: {
                    coll: this.paymentRefunds.collectionName,
                    pipeline: [{ $project: { currency: '$amount.currency', refundCount: { $literal: 1 }, refunded: '$amount.units' } }],
                } },
                { $group: {
                    _id: '$currency', purchaseCount: { $sum: '$purchaseCount' }, purchased: { $sum: '$purchased' },
                    refundCount: { $sum: '$refundCount' }, refunded: { $sum: '$refunded' },
                } },
                { $project: { _id: 0, currency: '$_id', purchaseCount: 1, purchased: 1, refundCount: 1, refunded: 1 } },
            ]).toArray(),
            this.activeSubscribers(),
            this.reservations.aggregate<{ credits: number }>([
                { $match: { settlement: 'capture', adjustment: { $ne: true } } },
                { $group: { _id: null, credits: { $sum: '$credits' } } },
            ]).toArray(),
        ])
        return { currencies, activeSubscriptions: subscribers.length, capturedCredits: captured[0]?.credits ?? 0 }
    }

    async publishPlan(plan: BillingPlan): Promise<void> {
        if (!plan.id || !Number.isSafeInteger(plan.version) || plan.version < 1 ||
            !Number.isSafeInteger(plan.amount.units) || plan.amount.units < 1 || !plan.amount.currency ||
            !Number.isSafeInteger(plan.durationDays) || plan.durationDays < 1 || plan.durationDays > 3650 ||
            !Number.isSafeInteger(plan.rolloverCap) || plan.rolloverCap < 0 ||
            (plan.allowance !== null && (!Number.isSafeInteger(plan.allowance) || plan.allowance < 0 ||
                !Number.isSafeInteger(plan.allowance + plan.rolloverCap)))) {
            throw new RangeError('Invalid plan version')
        }
        const _id = this.key(plan.id, String(plan.version))
        try {
            await this.plans.insertOne({ ...plan, _id }, { session: adminTransaction.getStore() })
        } catch (error) {
            if ((error as { code?: number }).code !== 11000) throw error
            const existing = await this.plans.findOne({ _id })
            if (!existing) throw error
            const { _id: ignored, ...version } = existing
            if (!isDeepStrictEqual(version, plan)) throw new Error('Plan version already has different terms')
        }
    }

    async planStatus(planId: string): ReturnType<BillingLedger['planStatus']> {
        if (!await this.plans.findOne({ id: planId })) return undefined
        return await this.archivedPlans.findOne({ _id: planId }) ? 'archived' : 'active'
    }

    async setPlanArchived(planId: string, archived: boolean): Promise<boolean> {
        const session = adminTransaction.getStore()
        if (!await this.plans.findOne({ id: planId }, { session })) return false
        if (!archived) {
            return (await this.archivedPlans.deleteOne({ _id: planId }, { session })).deletedCount === 1
        }
        const result = await this.archivedPlans.updateOne(
            { _id: planId }, { $setOnInsert: { _id: planId } }, { upsert: true, session },
        )
        return result.upsertedCount === 1
    }

    async latestSubscription(accountId: string): Promise<SubscriptionTerm | undefined> {
        const last = await this.subscriptions.find({ 'term.accountId': accountId, revokedAt: { $exists: false } })
            .sort({ 'term.expiresAt': -1 }).limit(1).next()
        return last?.term
    }

    async pendingRenewal(orderId: string): Promise<SubscriptionPayment | undefined> {
        return (await this.renewals.findOne({ _id: orderId, paymentId: { $exists: false }, cancelledAt: { $exists: false } }))?.order
    }

    async quoteRenewal(accountId: string, termId: string): Promise<RenewalQuote | undefined> {
        return this.readRenewalQuote(accountId, termId)
    }

    private async readRenewalQuote(accountId: string, termId: string, session?: mongo.ClientSession): Promise<RenewalQuote | undefined> {
        const previous = await this.subscriptions.findOne({ _id: this.key(accountId, termId) }, { session })
        if (!previous || previous.revokedAt || await this.archivedPlans.findOne({ _id: previous.term.planId }, { session })) return undefined
        const planVersion = await this.plans.find({ id: previous.term.planId, version: { $gte: previous.term.planVersion } }, { session })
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
        const order = await this.renewals.findOne(pending)
        if (!order) return 'ready'
        const claim = { ...pending, _id: order._id, checkoutAttempt: order.checkoutAttempt }
        if (!order.checkoutStartedAt) {
            // Legacy claims have no timestamp. Start the grace period on first retry.
            await this.renewals.updateOne({ ...claim, checkoutStartedAt: { $exists: false } },
                { $set: { checkoutStartedAt: this.now() } })
            return 'pending'
        }
        if (this.now().getTime() - order.checkoutStartedAt.getTime() < 3_600_000) return 'pending'
        if (!await verifyUnpaid(order._id)) return 'paid'

        // A receipt or another retry can win while payment history is being read.
        const closed = await this.renewals.updateOne({ ...claim, checkoutStartedAt: order.checkoutStartedAt },
            { $set: { cancelledAt: this.now() } })
        return closed.modifiedCount ? 'ready' : 'pending'
    }

    async prepareRenewal(accountId: string, orderId: string, provider: string, quote: RenewalQuote, consent?: PaymentAmount): Promise<SubscriptionPayment> {
        if (quote.requiresConsent && !isDeepStrictEqual(consent, quote.plan.amount)) throw new Error('Renewal price requires explicit consent')
        if (!orderId || !provider) throw new RangeError('Invalid renewal order')
        const order: SubscriptionPayment = {
            id: orderId, accountId, provider, amount: quote.plan.amount, planId: quote.plan.id, planVersion: quote.plan.version,
        }
        return this.transaction(accountId, async session => {
            const current = await this.readRenewalQuote(accountId, quote.termId, session)
            if (!current || !isDeepStrictEqual(current, quote)) throw new Error('Renewal quote has changed')
            const existing = await this.renewals.findOne({ 'order.accountId': accountId, priorTermId: quote.termId, revokedAt: { $exists: false }, cancelledAt: { $exists: false } }, { session })
            if (existing) {
                if (existing.paymentId || existing.order.provider !== provider || !isDeepStrictEqual(existing.plan, quote.plan)) {
                    throw new Error('This term already has a renewal order')
                }
                return existing.order
            }
            await this.renewals.insertOne({ _id: orderId, order, priorTermId: quote.termId, plan: quote.plan }, { session })
            return order
        })
    }

    async fulfillRenewal(payment: ConfirmedPayment): ReturnType<BillingLedger['fulfillRenewal']> {
        const renewal = await this.renewals.findOne({ _id: payment.orderId })
        if (!renewal || !payment.paymentId || renewal.order.provider !== payment.provider ||
            !isDeepStrictEqual(renewal.order.amount, payment.amount)) return 'mismatch'
        const { accountId } = renewal.order
        try {
            return await this.transaction(accountId, async session => {
                const current = await this.renewals.findOne({ _id: payment.orderId }, { session })
                if (!current || current.cancelledAt || (current.paymentReference && current.paymentReference !== payment.paymentId)) return 'mismatch'
                if (current.paymentId) return current.paymentId === payment.paymentId ? 'duplicate' : 'mismatch'
                const previous = await this.subscriptions.findOne({ _id: this.key(accountId, current.priorTermId) }, { session })
                if (!previous) return 'mismatch'
                const { plan } = current
                const now = this.now()
                const startsAt = previous.term.expiresAt > now ? previous.term.expiresAt : now
                const expiresAt = new Date(startsAt.getTime() + plan.durationDays * 86400_000)
                const overlaps = await this.subscriptions.findOne({
                    revokedAt: { $exists: false }, 'term.accountId': accountId, 'term.startsAt': { $lt: expiresAt }, 'term.expiresAt': { $gt: startsAt },
                }, { session })
                if (overlaps) return 'mismatch'
                const key = this.key(payment.provider, payment.paymentId)
                if (await this.paymentIds.findOne({ _id: key }, { session })) return 'mismatch'
                try {
                    await this.paymentIds.insertOne({ _id: key, orderId: payment.orderId }, { session })
                } catch (error) {
                    if ((error as { code?: number }).code === 11000) throw new DuplicatePaymentError()
                    throw error
                }
                const term: SubscriptionTerm = {
                    id: payment.orderId, accountId, planId: plan.id, planVersion: plan.version,
                    startsAt, expiresAt, allowance: plan.allowance, paidAmount: payment.amount,
                    ...(plan.eligibleCommands && { eligibleCommands: plan.eligibleCommands }),
                }
                await this.subscriptions.insertOne({
                    _id: this.key(accountId, term.id), term, remaining: plan.allowance,
                    rollover: { priorTermId: previous._id, cap: plan.rolloverCap },
                }, { session })
                await this.renewals.updateOne({ _id: payment.orderId }, { $set: { paymentId: payment.paymentId, paidAt: now } }, { session })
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
        await this.transaction(term.accountId, async session => {
            const _id = this.key(term.accountId, term.id)
            const existing = await this.subscriptions.findOne({ _id }, { session })
            if (existing) {
                if (!isDeepStrictEqual(existing.term, normalized)) throw new Error('Subscription ID already has different terms')
                return
            }
            const overlapping = await this.subscriptions.findOne({
                revokedAt: { $exists: false }, 'term.accountId': term.accountId,
                'term.startsAt': { $lt: term.expiresAt },
                'term.expiresAt': { $gt: term.startsAt },
            }, { session })
            if (overlapping) throw new Error('Subscription overlaps an existing prepaid term')
            await this.subscriptions.insertOne({ _id, term: normalized, remaining: term.allowance }, { session })
        })
    }

    async reserve(accountId: string, runId: string, credits: number, pricing?: {
        command: string
        creditsEnabled: boolean
    }): ReturnType<BillingLedger['reserve']> {
        if (!Number.isSafeInteger(credits) || credits < 1) throw new RangeError('Invalid reservation amount')
        return this.transaction(accountId, async session => {
            const _id = this.key(accountId, runId)
            const hold = { _id, accountId, runId, leaseUntil: this.leaseUntil() }
            if (await this.reservations.findOne({ _id }, { session })) return 'duplicate'
            if (pricing) {
                const now = this.now()
                const subscription = await this.subscriptions.findOne({
                    revokedAt: { $exists: false }, 'term.accountId': accountId,
                    'term.startsAt': { $lte: now },
                    'term.expiresAt': { $gt: now },
                    $or: [{ 'term.eligibleCommands': { $exists: false } }, { 'term.eligibleCommands': pricing.command }],
                }, { session })
                let allowance = subscription?.remaining ?? 0
                if (subscription?.rollover && subscription.remaining !== null) {
                    const prior = await this.subscriptions.findOne({ _id: subscription.rollover.priorTermId, revokedAt: { $exists: false } }, { session })
                    allowance += Math.min(subscription.rollover.cap, prior?.remaining ?? 0)
                }
                if (subscription && (subscription.remaining === null || allowance > 0)) {
                    const limited = subscription.remaining !== null
                    if (limited) {
                        await this.subscriptions.updateOne(
                            { _id: subscription._id }, { $set: { remaining: allowance - 1 }, $unset: { rollover: '' } }, { session },
                        )
                    }
                    await this.reservations.insertOne({
                        ...hold, credits: 0, allocations: [], checkpoint: false,
                        ...(limited && { subscriptionId: subscription._id }),
                    }, { session })
                    return 'reserved'
                }
                if (!pricing.creditsEnabled) return 'credits-disabled'
            }
            const grants = await this.grants.find(this.usable(accountId), { session })
                .sort({ createdAt: 1, _id: 1 }).toArray()
            grants.sort((a, b) => (a.expiresAt?.getTime() ?? Infinity) - (b.expiresAt?.getTime() ?? Infinity) || 0)
            let shortfall = credits
            const allocations: Reservation['allocations'] = []
            for (const grant of grants) {
                const amount = Math.min(shortfall, grant.remaining)
                allocations.push({ grantId: grant._id, credits: amount })
                shortfall -= amount
                if (shortfall === 0) break
            }
            if (shortfall > 0) return 'insufficient'
            for (const allocation of allocations) {
                await this.grants.updateOne({ _id: allocation.grantId }, { $inc: { remaining: -allocation.credits } }, { session })
            }
            await this.reservations.insertOne({ ...hold, credits, allocations, checkpoint: false }, { session })
            return 'reserved'
        })
    }

    async bindServingNode(accountId: string, runId: string, nodeId: string, operatorManagerId?: string, retryFrom?: string): Promise<void> {
        const servingNode = { nodeId, ...(operatorManagerId && { operatorManagerId }) }
        const updated = await this.reservations.updateOne({
            _id: this.key(accountId, runId), settlement: { $exists: false },
            $or: [{ servingNode: { $exists: false } }, { servingNode },
                ...(retryFrom ? [{ checkpoint: false, providerRetried: { $ne: true }, 'servingNode.nodeId': retryFrom }] : [])],
        }, { $set: { servingNode, ...(retryFrom && { providerRetried: true }) } })
        if (!updated.matchedCount) throw new Error('Billing reservation could not be bound to the serving node')
    }

    async creditIntegrity(): ReturnType<BillingLedger['creditIntegrity']> {
        const session = await this.connection.startSession()
        try {
            return await session.withTransaction(async () => {
                const allocations = await this.reservations.aggregate<{ _id: string; credits: number }>([
                    { $match: { settlement: { $ne: 'release' } } },
                    { $unwind: '$allocations' },
                    { $group: { _id: '$allocations.grantId', credits: { $sum: '$allocations.credits' } } },
                ], { session }).toArray()
                const usedByGrant = new Map(allocations.map(item => [item._id, item.credits]))
                const partialRefunds = await this.purchases.find({ partialCreditsReversed: { $gt: 0 } }, { session }).toArray()
                const reversedByGrant = new Map(partialRefunds.map(order =>
                    [JSON.stringify([order.accountId, 'purchase', order.id]), order.partialCreditsReversed ?? 0],
                ))
                let checkedGrants = 0
                let mismatchedGrants = 0
                for await (const grant of this.grants.find({}, { session })) {
                    const used = usedByGrant.get(grant._id) ?? 0
                    const reversed = reversedByGrant.get(grant._id) ?? 0
                    const expected = grant.reversal ? 0 : grant.credits - used - reversed
                    if (!Number.isSafeInteger(expected) || expected < 0 || grant.remaining !== expected) mismatchedGrants++
                    checkedGrants++
                    usedByGrant.delete(grant._id)
                    reversedByGrant.delete(grant._id)
                }
                return {
                    checkedGrants, mismatchedGrants,
                    orphanedGrantReferences: new Set([...usedByGrant.keys(), ...reversedByGrant.keys()]).size,
                }
            }, { readConcern: { level: 'snapshot' } })
        } finally {
            await session.endSession()
        }
    }

    async periodRevenue(start: Date, end: Date): ReturnType<BillingLedger['periodRevenue']> {
        const window = { $gte: start, $lt: end }
        const rows = await this.purchases.aggregate<{ currency: string; netMinorUnits: string }>([
            { $match: { 'confirmation.at': window } },
            { $project: { amount: '$amount', units: { $toDecimal: { $toLong: '$amount.units' } } } },
            { $unionWith: {
                coll: this.purchases.collectionName,
                pipeline: [
                    { $set: { refundTime: { $ifNull: ['$refundReportedAt', '$refundedAt'] } } },
                    { $match: { refundTime: window, confirmation: { $exists: true }, verifiedRefundUnits: { $exists: false } } },
                    { $project: { amount: '$amount', units: { $multiply: [-1, { $toDecimal: { $toLong: '$amount.units' } }] } } },
                ],
            } },
            { $unionWith: {
                coll: this.paymentRefunds.collectionName,
                pipeline: [
                    { $match: { at: window } },
                    { $project: { amount: '$amount', units: { $multiply: [-1, { $toDecimal: { $toLong: '$amount.units' } }] } } },
                ],
            } },
            { $unionWith: {
                coll: this.renewals.collectionName,
                pipeline: [
                    { $match: { paidAt: window } },
                    { $project: { amount: '$order.amount', units: { $toDecimal: { $toLong: '$order.amount.units' } } } },
                ],
            } },
            { $group: { _id: '$amount.currency', units: { $sum: '$units' } } },
            { $project: { _id: 0, currency: '$_id', netMinorUnits: { $toString: '$units' } } },
            { $sort: { currency: 1 } },
        ]).toArray()
        return rows
    }

    async servedCredits(start: Date, end: Date): Promise<ServedCredits[]> {
        if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start >= end) {
            throw new RangeError('Invalid credit reporting period')
        }
        return this.reservations.aggregate<ServedCredits>([
            { $match: {
                settlement: 'capture', settledAt: { $gte: start, $lt: end },
                credits: { $gt: 0 }, adjustment: { $ne: true }, 'servingNode.nodeId': { $exists: true },
            } },
            { $match: { $expr: { $ne: [
                '$accountId', { $concat: ['account:', { $ifNull: ['$servingNode.operatorManagerId', ''] }] },
            ] } } },
            { $group: {
                _id: { nodeId: '$servingNode.nodeId', operatorManagerId: { $ifNull: ['$servingNode.operatorManagerId', null] } },
                credits: { $sum: '$credits' },
            } },
            { $project: { _id: 0, nodeId: '$_id.nodeId', operatorManagerId: '$_id.operatorManagerId', credits: 1 } },
            { $sort: { nodeId: 1, operatorManagerId: 1 } },
        ]).toArray()
    }

    async checkpoint(accountId: string, runId: string): Promise<void> {
        await this.transaction(accountId, async session => {
            const result = await this.reservations.updateOne(
                { _id: this.key(accountId, runId), settlement: { $ne: 'release' } },
                { $set: { checkpoint: true } },
                { session },
            )
            if (!result.matchedCount) throw new Error('Billing reservation is missing or released')
        })
    }

    private leaseUntil(): Date {
        return new Date(this.now().getTime() + BILLING_LEASE_RENEWAL_MS * 4)
    }

    async renewReservation(accountId: string, runId: string): Promise<void> {
        await this.reservations.updateOne(
            { _id: this.key(accountId, runId), settlement: { $exists: false } },
            { $set: { leaseUntil: this.leaseUntil() } },
        )
    }

    private async expireUnclaimedStarsOrders(at: Date): Promise<void> {
        const abandoned = {
            provider: 'telegram-stars', createdAt: { $lte: new Date(at.getTime() - 3_600_000) },
            confirmation: { $exists: false }, checkoutAttempt: { $exists: false }, cancelledAt: { $exists: false },
        }
        for await (const order of this.purchases.find(abandoned)) {
            await this.transaction(order.accountId, async session => {
                const changed = await this.purchases.updateOne(
                    { _id: order._id, ...abandoned }, { $set: { cancelledAt: at } }, { session },
                )
                if (changed.modifiedCount && order.promoCode) {
                    await this.promos.updateOne({ _id: order.promoCode }, { $inc: { held: -1 } }, { session })
                }
            })
        }
    }

    async recoverExpiredReservations(): Promise<number> {
        let recovered = 0
        const at = this.now()
        const expired = this.reservations.find({ settlement: { $exists: false }, leaseUntil: { $lte: at } })
        for await (const hold of expired) {
            await this.transaction(hold.accountId, async session => {
                const current = await this.reservations.findOne({
                    _id: hold._id, settlement: { $exists: false }, leaseUntil: { $lte: at },
                }, { session })
                if (!current) return false
                await this.settleReservation(current, 'release', session)
                return true
            }).then(changed => { if (changed) recovered++ })
        }
        await this.expireUnclaimedStarsOrders(at)
        return recovered
    }

    async settle(accountId: string, runId: string, settlement: BillingSettlement): Promise<BillingSettlement> {
        return this.transaction(accountId, async session => {
            const _id = this.key(accountId, runId)
            const reservation = await this.reservations.findOne({ _id }, { session })
            if (!reservation) throw new Error('Billing reservation is missing')
            return this.settleReservation(reservation, settlement, session)
        })
    }

    private async settleReservation(reservation: Reservation, settlement: BillingSettlement, session: mongo.ClientSession): Promise<BillingSettlement> {
        if (reservation.settlement) return reservation.settlement
        const outcome = reservation.checkpoint ? 'capture' : settlement
        if (outcome === 'release') {
            if (reservation.subscriptionId) {
                await this.subscriptions.updateOne(
                    { _id: reservation.subscriptionId }, { $inc: { remaining: 1 } }, { session },
                )
            }
            for (const allocation of reservation.allocations) {
                await this.grants.updateOne(
                    { _id: allocation.grantId, reversal: { $exists: false } },
                    { $inc: { remaining: allocation.credits } },
                    { session },
                )
            }
        }
        await this.reservations.updateOne({ _id: reservation._id }, { $set: { settlement: outcome, settledAt: this.now() } }, { session })
        return outcome
    }
}
