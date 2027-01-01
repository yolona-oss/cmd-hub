import type { BillingLedger, ConfirmedPayment, CreditPurchase, RunPrice, PaymentAmount, CreditPromo } from '@cmd-hub/common'
import { adminTransaction } from '../../admin-transaction'
import { isDeepStrictEqual } from 'node:util'
import { DuplicatePaymentError } from './store'
import type { BillingStore } from './store'

export class PaymentOrders {
    constructor(private readonly store: BillingStore) {}

    async rememberPaymentReference(orderId: string, provider: string, paymentId: string, renewal = false): Promise<void> {
        if (!paymentId) throw new RangeError('Missing provider payment reference')
        const reference = { $or: [{ paymentReference: { $exists: false } }, { paymentReference: paymentId }] }
        const update = { $set: { paymentReference: paymentId } }
        const result = renewal
            ? await this.store.renewals.updateOne({ _id: orderId, 'order.provider': provider, ...reference }, update)
            : await this.store.purchases.updateOne({ _id: orderId, provider, ...reference }, update)
        if (!result.matchedCount) throw new Error('Pending payment reference does not match the order')
    }

    async cancelPendingPayment(payment: ConfirmedPayment): ReturnType<BillingLedger['cancelPendingPayment']> {
        const purchase = await this.store.purchases.findOne({
            _id: payment.orderId, provider: payment.provider, paymentReference: payment.paymentId,
            'amount.currency': payment.amount.currency, 'amount.units': payment.amount.units,
        })
        if (purchase) {
            return this.store.transaction(purchase.accountId, async session => {
                const current = await this.store.purchases.findOne({ _id: purchase.id }, { session })
                if (!current || current.confirmation) return 'mismatch'
                if (current.cancelledAt) return 'duplicate'
                await this.store.purchases.updateOne({ _id: current._id }, { $set: { cancelledAt: this.store.now() } }, { session })
                if (current.promoCode) await this.store.promos.updateOne({ _id: current.promoCode }, { $inc: { held: -1 } }, { session })
                return 'canceled'
            })
        }
        const filter = {
            _id: payment.orderId, 'order.provider': payment.provider, paymentReference: payment.paymentId,
            'order.amount.currency': payment.amount.currency, 'order.amount.units': payment.amount.units,
            paymentId: { $exists: false },
        }
        const result = await this.store.renewals.updateOne({ ...filter, cancelledAt: { $exists: false } }, { $set: { cancelledAt: this.store.now() } })
        if (result.modifiedCount) return 'canceled'
        return await this.store.renewals.findOne({ ...filter, cancelledAt: { $exists: true } }) ? 'duplicate' : 'mismatch'
    }

    async pendingPaymentReferences(provider: string, limit: number): Promise<string[]> {
        const renewal = { 'order.provider': provider, paymentId: { $exists: false }, cancelledAt: { $exists: false }, paymentReference: { $exists: true } }
        const purchase = { provider, confirmation: { $exists: false }, cancelledAt: { $exists: false }, paymentReference: { $exists: true } }
        const [purchases, renewals] = await Promise.all([
            this.store.purchases.find(purchase).sort({ checkedAt: 1 }).limit(limit).toArray(),
            this.store.renewals.find(renewal).sort({ checkedAt: 1 }).limit(limit).toArray(),
        ])
        const sorted = [...purchases, ...renewals].sort((a, b) => (a.checkedAt?.getTime() ?? 0) - (b.checkedAt?.getTime() ?? 0))
            .slice(0, limit)
        const references = sorted.flatMap(order => order.paymentReference ? [order.paymentReference] : [])
        const checkedAt = this.store.now()
        await Promise.all([
            this.store.purchases.updateMany({ ...purchase, paymentReference: { $in: references } }, { $set: { checkedAt } }),
            this.store.renewals.updateMany({ ...renewal, paymentReference: { $in: references } }, { $set: { checkedAt } }),
        ])
        return [...new Set(references)]
    }

    async claimCheckout(orderId: string, accountId: string, provider: string, amount: PaymentAmount, attemptId: string): Promise<boolean> {
        if (!attemptId) return false
        const attempt = { $or: [{ checkoutAttempt: { $exists: false } }, { checkoutAttempt: attemptId }] }
        const purchase = await this.store.purchases.updateOne({
            _id: orderId, accountId, provider, 'amount.currency': amount.currency, 'amount.units': amount.units,
            confirmation: { $exists: false }, cancelledAt: { $exists: false }, ...attempt,
        }, { $set: { checkoutAttempt: attemptId } })
        if (purchase.matchedCount) return true
        const renewal = await this.store.renewals.updateOne({
            _id: orderId, 'order.accountId': accountId, 'order.provider': provider,
            'order.amount.currency': amount.currency, 'order.amount.units': amount.units,
            paymentId: { $exists: false }, cancelledAt: { $exists: false }, ...attempt,
        }, [{ $set: {
            checkoutAttempt: { $literal: attemptId },
            checkoutStartedAt: { $ifNull: ['$checkoutStartedAt', this.store.now()] },
        } }])
        return renewal.matchedCount > 0
    }

    async pendingPurchase(orderId: string): Promise<CreditPurchase | undefined> {
        const order = await this.store.purchases.findOne({ _id: orderId, confirmation: { $exists: false }, cancelledAt: { $exists: false } })
        if (!order) return undefined
        const { id, accountId, provider, amount, credits } = order
        return { id, accountId, provider, amount, credits }
    }

    async prices(): Promise<RunPrice[]> {
        const records = await this.store.commandPrices.find({}, { session: adminTransaction.getStore() }).toArray()
        return records.map(({ command, credits, creditsEnabled }) => ({ command, credits, creditsEnabled }))
    }

    async setPrice(price: RunPrice): Promise<void> {
        if (!/^[a-zA-Z0-9_-]{1,64}$/.test(price.command) || !Number.isSafeInteger(price.credits) || price.credits < 1) {
            throw new RangeError('Invalid command price')
        }
        await this.store.commandPrices.updateOne({ _id: price.command }, { $set: price }, { upsert: true, session: adminTransaction.getStore() })
    }

    async publishPromo(promo: CreditPromo): Promise<void> {
        if (!/^[A-Z0-9_-]{1,48}$/.test(promo.code) || !Number.isSafeInteger(promo.maximumUses) || promo.maximumUses < 1 ||
            !Number.isFinite(promo.expiresAt.getTime()) || promo.expiresAt <= this.store.now() ||
            (promo.kind === 'grant' && (!Number.isSafeInteger(promo.credits) || promo.credits < 1 ||
                !Number.isSafeInteger(promo.lifetimeDays) || promo.lifetimeDays < 1 || promo.lifetimeDays > 3650)) ||
            (promo.kind === 'discount' && (!Number.isSafeInteger(promo.percent) || promo.percent < 1 || promo.percent > 99))) {
            throw new RangeError('Invalid promo settings')
        }
        try {
            await this.store.promos.insertOne({ _id: promo.code, promo, held: 0, used: 0 }, { session: adminTransaction.getStore() })
        } catch (error) {
            if ((error as { code?: number }).code !== 11000) throw error
            const existing = await this.store.promos.findOne({ _id: promo.code })
            if (!existing || !isDeepStrictEqual(existing.promo, promo)) throw new Error('Promo code already has different terms')
        }
    }

    async redeemPromo(accountId: string, code: string): ReturnType<BillingLedger['redeemPromo']> {
        return this.store.transaction(accountId, async session => {
            const _id = this.store.key(accountId, code)
            if (await this.store.redemptions.findOne({ _id }, { session })) return 'duplicate'
            const now = this.store.now()
            const promo = await this.store.promos.findOne({ _id: code, 'promo.expiresAt': { $gt: now } }, { session })
            if (!promo || promo.promo.kind !== 'grant' || promo.used + promo.held >= promo.promo.maximumUses) return 'unavailable'
            const { credits, lifetimeDays } = promo.promo
            await this.store.promos.updateOne({ _id: code }, { $inc: { used: 1 } }, { session })
            await this.store.grants.insertOne({
                _id: JSON.stringify([accountId, 'promo', code]), id: code, accountId, credits, remaining: credits,
                createdAt: now, expiresAt: new Date(now.getTime() + lifetimeDays * 86400_000),
            }, { session })
            await this.store.redemptions.insertOne({ _id, at: now }, { session })
            return 'redeemed'
        })
    }

    async createPurchase(purchase: CreditPurchase): Promise<CreditPurchase> {
        if (!purchase.id || !purchase.accountId || !purchase.provider || !purchase.amount.currency ||
            !Number.isSafeInteger(purchase.amount.units) || purchase.amount.units < 1 ||
            !Number.isSafeInteger(purchase.credits) || purchase.credits < 1) {
            throw new RangeError('Invalid credit purchase')
        }
        return this.store.transaction(purchase.accountId, async session => {
            const existing = await this.store.purchases.findOne({ _id: purchase.id }, { session })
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
                await this.store.purchases.insertOne({ ...purchase, _id: purchase.id, createdAt: this.store.now() }, { session })
                return purchase
            }
            const promo = await this.store.promos.findOne({ _id: promoCode, 'promo.expiresAt': { $gt: this.store.now() } }, { session })
            if (!promo || promo.promo.kind !== 'discount' || promo.used + promo.held >= promo.promo.maximumUses) {
                throw new Error('Purchase promo is unavailable')
            }
            const discounted = Number(BigInt(purchase.amount.units) * BigInt(100 - promo.promo.percent) / 100n)
            const effective = { ...purchase, amount: { ...purchase.amount, units: Math.max(1, discounted) } }
            await this.store.promos.updateOne({ _id: promoCode }, { $inc: { held: 1 } }, { session })
            await this.store.purchases.insertOne({ ...effective, _id: purchase.id, originalAmount: purchase.amount, createdAt: this.store.now() }, { session })
            return effective
        })
    }

    async fulfillPurchase(payment: ConfirmedPayment): ReturnType<BillingLedger['fulfillPurchase']> {
        if (!payment.paymentId) return 'mismatch'
        const purchase = await this.store.purchases.findOne({ _id: payment.orderId })
        if (!purchase || purchase.provider !== payment.provider ||
            purchase.amount.currency !== payment.amount.currency || purchase.amount.units !== payment.amount.units) {
            return 'mismatch'
        }
        try {
            return await this.store.transaction(purchase.accountId, async session => {
                const current = await this.store.purchases.findOne({ _id: purchase._id }, { session })
                if (!current || current.cancelledAt || (current.paymentReference && current.paymentReference !== payment.paymentId)) return 'mismatch'
                if (current.confirmation) return current.confirmation.paymentId === payment.paymentId ? 'duplicate' : 'mismatch'
                const { id, accountId } = purchase
                const createdAt = this.store.now()
                const confirmation = { paymentId: payment.paymentId, at: createdAt }
                if (await this.store.claimPayment(accountId, payment, session) === 'refunded') {
                    await this.store.purchases.updateOne({ _id: id }, { $set: {
                        confirmation, refundedAt: createdAt, refundReportedAt: createdAt, refundKind: 'refund',
                    } }, { session })
                    if (purchase.promoCode) {
                        await this.store.promos.updateOne({ _id: purchase.promoCode }, { $inc: { held: -1 } }, { session })
                    }
                    return 'refunded'
                }
                await this.store.grants.insertOne({
                    _id: JSON.stringify([accountId, 'purchase', id]), id, accountId,
                    credits: purchase.credits, remaining: purchase.credits, createdAt,
                }, { session })
                if (purchase.promoCode) {
                    await this.store.promos.updateOne({ _id: purchase.promoCode }, { $inc: { held: -1, used: 1 } }, { session })
                }
                await this.store.purchases.updateOne(
                    { _id: purchase._id },
                    { $set: { confirmation } },
                    { session },
                )
                return 'fulfilled'
            })
        } catch (error) {
            if (error instanceof DuplicatePaymentError) return 'mismatch'
            throw error
        }
    }

    async expireUnclaimedStarsOrders(at: Date): Promise<void> {
        const abandoned = {
            provider: 'telegram-stars', createdAt: { $lte: new Date(at.getTime() - 3_600_000) },
            confirmation: { $exists: false }, checkoutAttempt: { $exists: false }, cancelledAt: { $exists: false },
        }
        for await (const order of this.store.purchases.find(abandoned)) {
            await this.store.transaction(order.accountId, async session => {
                const changed = await this.store.purchases.updateOne(
                    { _id: order._id, ...abandoned }, { $set: { cancelledAt: at } }, { session },
                )
                if (changed.modifiedCount && order.promoCode) {
                    await this.store.promos.updateOne({ _id: order.promoCode }, { $inc: { held: -1 } }, { session })
                }
            })
        }
    }
}
