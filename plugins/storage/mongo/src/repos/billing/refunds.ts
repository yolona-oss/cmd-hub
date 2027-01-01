import type { BillingLedger, ConfirmedPayment, ConfirmedRefund, CreditReversal } from '@cmd-hub/common'
import { adminTransaction } from '../../admin-transaction'
import type { BillingStore, PurchaseRecord } from './store'

export class Refunds {
    constructor(private readonly store: BillingStore) {}

    reverseGrant(accountId: string, grantId: string, approveUsed = false): Promise<CreditReversal> {
        return this.reverseCredit(accountId, this.store.key(accountId, grantId), approveUsed ? 'approve' : 'auto-unused')
    }

    async pendingExcessPayments(accountId?: string): Promise<ConfirmedPayment[]> {
        const rows = await this.store.renewals.find({
            excessAt: { $exists: true }, excessRefundedAt: { $exists: false },
            ...(accountId !== undefined && { 'order.accountId': accountId }),
        }).sort({ excessAt: 1 }).limit(20).toArray()
        return rows.map(({ order, paymentId }) => ({
            orderId: order.id, provider: order.provider, paymentId: paymentId!, amount: order.amount,
        }))
    }

    async claimExcessRefund(accountId: string, payment: ConfirmedPayment): Promise<boolean> {
        if (payment.provider !== 'telegram-stars' || payment.amount.currency !== 'XTR') return false
        const now = this.store.now()
        const result = await this.store.renewals.updateOne({
            _id: payment.orderId, paymentId: payment.paymentId, 'order.accountId': accountId,
            'order.provider': 'telegram-stars', 'order.amount.currency': 'XTR', 'order.amount.units': payment.amount.units,
            excessAt: { $exists: true }, excessRefundedAt: { $exists: false },
            $or: [{ refundClaimedAt: { $exists: false } }, { refundClaimedAt: { $lte: new Date(now.getTime() - 300_000) } }],
        }, { $set: { refundClaimedAt: now } })
        return result.modifiedCount === 1
    }

    async reportStarsRefund(accountId: string, paymentId: string, units: number, orderId?: string): Promise<void> {
        if (!accountId || !paymentId || !Number.isSafeInteger(units) || units < 1) return
        const provider = 'telegram-stars'
        await this.store.transaction(accountId, session => adminTransaction.run(session, async () => {
            const link = await this.store.paymentIds.findOne({ _id: this.store.key(provider, paymentId) }, { session })
            if (!link) {
                const _id = this.store.starsRefundKey(accountId, paymentId, units, orderId)
                await this.store.unmatchedStarsRefunds.updateOne({ _id }, { $setOnInsert: { at: this.store.now() } }, { upsert: true, session })
                return
            }
            if (orderId !== undefined && link.orderId !== orderId) return
            const _id = link.orderId
            const purchase = await this.store.purchases.findOne({ _id, accountId, 'confirmation.paymentId': paymentId }, { session })
            if (purchase?.refundReportedAt) return
            if (!purchase) {
                const renewal = await this.store.renewals.findOne({ _id, 'order.accountId': accountId, paymentId }, { session })
                if (!renewal || renewal.excessRefundedAt || renewal.verifiedRefundUnits === units) return
            }
            await this.reportRefund({ orderId: _id, provider, paymentId, amount: { units, currency: 'XTR' } })
        }))
    }

    async pendingRefunds(orderId?: string): ReturnType<BillingLedger['pendingRefunds']> {
        const orders = await this.store.purchases.find({
            ...(orderId && { _id: orderId }),
            refundedAt: { $exists: false },
            $or: [{ refundReportedAt: { $exists: true } }, { $expr: { $gt: [
                { $ifNull: ['$verifiedRefundUnits', 0] }, { $ifNull: ['$reviewedPartialUnits', 0] },
            ] } }],
        }).sort({ refundReportedAt: 1 }).limit(50).toArray()
        const renewals = await this.store.renewals.find({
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
        chargebackReference?: string,
    ): Promise<CreditReversal> {
        if (!payment.paymentId) return { status: 'missing' }
        const filter = {
            _id: payment.orderId, paymentId: payment.paymentId, 'order.provider': payment.provider,
            'order.amount.currency': payment.amount.currency, 'order.amount.units': payment.amount.units,
        }
        const renewal = await this.store.renewals.findOne(filter, { session: adminTransaction.getStore() })
        if (!renewal) return { status: 'missing' }
        return this.store.transaction(renewal.order.accountId, async session => {
            const current = await this.store.renewals.findOne(filter, { session })
            if (!current) return { status: 'missing' }
            if (current.excessAt) {
                if (refund && refund.amount.units !== payment.amount.units) return { status: 'missing' }
                if (!current.excessRefundedAt) {
                    await this.store.renewals.updateOne(filter, { $set: {
                        excessRefundedAt: this.store.now(), refundKind: kind, ...(chargebackReference && { chargebackReference }),
                    } }, { session })
                } else if (chargebackReference && current.chargebackReference !== chargebackReference) return { status: 'missing' }
                return { status: 'reversed', credits: 0 }
            }
            const total = current.verifiedRefundUnits ?? 0
            if (chargebackReference && total && current.chargebackReference !== chargebackReference) {
                return { status: 'missing' }
            }
            // A full-payment notification has no separate refund ID. Keep its key
            // distinct from provider-issued refund IDs and book only the remainder.
            const _id = refund ? this.store.key(payment.provider, refund.refundId)
                : JSON.stringify([payment.provider, 'full', payment.paymentId])
            const existing = await this.store.paymentRefunds.findOne({ _id }, { session })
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
            await this.store.paymentRefunds.insertOne({
                _id, refundId: refund?.refundId ?? payment.paymentId, amount, payment, at: this.store.now(),
            }, { session })
            await this.store.renewals.updateOne(filter, { $set: {
                verifiedRefundUnits: next, refundKind: kind, ...(chargebackReference && { chargebackReference }),
            } }, { session })
            return { status: 'review' }
        })
    }

    private async approveRenewalRefund(orderId: string, expectedUnits?: number): Promise<CreditReversal> {
        const renewal = await this.store.renewals.findOne({ _id: orderId }, { session: adminTransaction.getStore() })
        if (!renewal) return { status: 'missing' }
        const { accountId } = renewal.order
        return this.store.transaction(accountId, async session => {
            const current = await this.store.renewals.findOne({ _id: orderId }, { session })
            const units = current?.verifiedRefundUnits
            if (!current || !units || (expectedUnits !== undefined && expectedUnits !== units)) return { status: 'missing' }
            const full = units === current.order.amount.units
            if (current.reviewedRefundUnits !== units) {
                const revokedAt = this.store.now()
                if (full) {
                    const term = await this.store.subscriptions.updateOne(
                        { _id: this.store.key(accountId, orderId) }, { $set: { revokedAt } }, { session },
                    )
                    if (!term.matchedCount) throw new Error('Refunded subscription term is missing')
                }
                await this.store.renewals.updateOne({ _id: orderId }, {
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
        const purchase = await this.store.purchases.findOne({
            _id: payment.orderId, provider: payment.provider, 'confirmation.paymentId': payment.paymentId,
            'amount.currency': payment.amount.currency, 'amount.units': payment.amount.units,
        }, { session: adminTransaction.getStore() })
        if (!purchase) return this.reportRenewalRefund(payment, refund)

        const recorded = await this.store.transaction(purchase.accountId, async session => {
            const current = await this.store.purchases.findOne({ _id: purchase.id }, { session })
            if (!current) return 'missing'
            if (current.verifiedRefundUnits === undefined && (current.refundReportedAt || current.refundedAt)) return 'full'
            const _id = this.store.key(payment.provider, refundId)
            const existing = await this.store.paymentRefunds.findOne({ _id }, { session })
            const total = current.verifiedRefundUnits ?? 0
            if (existing) {
                if (existing.payment.orderId !== purchase.id || existing.amount.units !== amount.units) return 'missing'
                return total === current.amount.units ? 'full' : 'partial'
            }
            const nextTotal = total + amount.units
            if (nextTotal > current.amount.units) return 'missing'
            const at = this.store.now()
            await this.store.paymentRefunds.insertOne({ ...refund, _id, at }, { session })
            const full = nextTotal === current.amount.units
            await this.store.purchases.updateOne({ _id: purchase.id }, { $set: {
                verifiedRefundUnits: nextTotal,
                ...(full && { refundReportedAt: at, refundKind: 'refund' }),
            } }, { session })
            return full ? 'full' : 'partial'
        })
        if (recorded === 'missing') return { status: 'missing' }
        if (recorded === 'partial') return this.store.partialRefundMode === 'proportional'
            ? this.applyPartialRefund(purchase, false) : { status: 'review' }
        return this.reversePurchase(purchase.id, this.store.refundMode)
    }

    private async applyPartialRefund(purchase: PurchaseRecord, approved: boolean, expectedUnits?: number): Promise<CreditReversal> {
        return this.store.transaction(purchase.accountId, async session => {
            const order = await this.store.purchases.findOne({ _id: purchase.id }, { session })
            const units = order?.verifiedRefundUnits
            if (!order || !units || units >= order.amount.units || (expectedUnits !== undefined && expectedUnits !== units)) {
                return { status: 'missing' }
            }
            if ((order.reviewedPartialUnits ?? 0) >= units) return { status: 'reversed', credits: 0 }
            const _id = JSON.stringify([order.accountId, 'purchase', order.id])
            const grant = await this.store.grants.findOne({ _id }, { session })
            if (!grant || grant.reversal) return { status: 'missing' }
            const reversed = order.partialCreditsReversed ?? 0
            const target = Number(BigInt(order.credits) * BigInt(units) / BigInt(order.amount.units))
            const delta = target - reversed
            if (delta > 0 && (grant.remaining < delta || (!approved && grant.remaining < grant.credits - reversed))) return { status: 'review' }
            if (delta) await this.store.grants.updateOne({ _id }, { $inc: { remaining: -delta } }, { session })
            await this.store.purchases.updateOne({ _id: order.id }, {
                $set: { reviewedPartialUnits: units, partialCreditsReversed: target },
            }, { session })
            return { status: 'reversed', credits: delta }
        })
    }

    /** Records a full chargeback that a master has verified in the provider's dispute records. */
    async reportChargeback(orderId: string, providerReference: string): Promise<CreditReversal> {
        if (!/^[a-zA-Z0-9._:/-]{1,120}$/.test(providerReference)) return { status: 'missing' }
        const session = adminTransaction.getStore()
        const purchase = await this.store.purchases.findOne({ _id: orderId }, { session })
        const renewal = purchase ? null : await this.store.renewals.findOne({ _id: orderId }, { session })
        const provider = purchase?.provider ?? renewal?.order.provider
        if (!provider || (!purchase?.confirmation && !renewal?.paymentId)) return { status: 'missing' }

        // Lock the case before the account so two orders in different collections
        // cannot both use it. Join the master's audit transaction when present.
        const caseKey = JSON.stringify(['chargeback', provider, providerReference])
        return this.store.transaction(caseKey, tx => adminTransaction.run(tx, async (): Promise<CreditReversal> => {
            const other = { _id: { $ne: orderId }, chargebackReference: providerReference }
            if (await this.store.purchases.findOne({ ...other, provider }, { session: tx }) ||
                await this.store.renewals.findOne({ ...other, 'order.provider': provider }, { session: tx })) {
                return { status: 'missing' }
            }
            if (renewal?.paymentId) {
                return this.reportRenewalRefund({
                    provider, orderId, paymentId: renewal.paymentId, amount: renewal.order.amount,
                }, undefined, 'chargeback', providerReference)
            }
            return this.reportPurchaseChargeback(orderId, purchase!.accountId, providerReference)
        }))
    }

    private async reportPurchaseChargeback(orderId: string, accountId: string, providerReference: string): Promise<CreditReversal> {
        const recorded = await this.store.transaction(accountId, async session => {
            const current = await this.store.purchases.findOne({ _id: orderId }, { session })
            if (!current?.confirmation || current.verifiedRefundUnits || current.refundedAt && !current.chargebackReference) return false
            if (current.refundReportedAt) return current.chargebackReference === providerReference
            await this.store.purchases.updateOne({ _id: orderId }, { $set: {
                refundReportedAt: this.store.now(), refundKind: 'chargeback', chargebackReference: providerReference,
            } }, { session })
            return true
        })
        return recorded ? this.reversePurchase(orderId, this.store.refundMode) : { status: 'missing' }
    }

    async reportRefund(confirmation: ConfirmedPayment, kind: 'refund' | 'chargeback' = 'refund'): Promise<CreditReversal> {
        const order = await this.store.purchases.findOne({
            _id: confirmation.orderId, provider: confirmation.provider, 'confirmation.paymentId': confirmation.paymentId,
            'amount.currency': confirmation.amount.currency, 'amount.units': confirmation.amount.units,
        }, { session: adminTransaction.getStore() })
        if (!order) return this.reportRenewalRefund(confirmation, undefined, kind)
        await this.store.purchases.updateOne(
            { _id: order._id, refundReportedAt: { $exists: false } }, { $set: { refundReportedAt: this.store.now(), refundKind: kind } },
            { session: adminTransaction.getStore() },
        )
        return this.reversePurchase(order.id, this.store.refundMode)
    }

    async reversePurchase(orderId: string, mode: 'approve' | 'auto-unused' | 'review'): Promise<CreditReversal> {
        const purchase = await this.store.purchases.findOne({ _id: orderId }, { session: adminTransaction.getStore() })
        if (!purchase) return { status: 'missing' }
        return this.reverseCredit(purchase.accountId, JSON.stringify([purchase.accountId, 'purchase', orderId]), mode, orderId)
    }

    private async reverseCredit(
        accountId: string, _id: string, mode: 'approve' | 'auto-unused' | 'review', orderId?: string,
    ): Promise<CreditReversal> {
        return this.store.transaction(accountId, async session => {
            const grant = await this.store.grants.findOne({ _id }, { session })
            if (!grant) return { status: 'missing' }
            if (grant.reversal) return { status: 'reversed', credits: grant.reversal.credits }
            const order = orderId ? await this.store.purchases.findOne({ _id: orderId }, { session }) : undefined
            if (mode === 'review' || (mode === 'auto-unused' && grant.remaining < grant.credits - (order?.partialCreditsReversed ?? 0))) {
                return { status: 'review' }
            }
            const reversal = { credits: grant.remaining, at: this.store.now() }
            await this.store.grants.updateOne({ _id }, { $set: { remaining: 0, reversal } }, { session })
            if (orderId) await this.store.purchases.updateOne({ _id: orderId }, { $set: { refundedAt: reversal.at } }, { session })
            return { status: 'reversed', credits: reversal.credits }
        })
    }

    async approveReportedRefund(orderId: string, expectedUnits?: number): Promise<CreditReversal> {
        const order = await this.store.purchases.findOne({ _id: orderId }, { session: adminTransaction.getStore() })
        if (!order) return this.approveRenewalRefund(orderId, expectedUnits)
        if (order.refundReportedAt && (expectedUnits === undefined || order.amount.units === expectedUnits)) {
            return this.reversePurchase(orderId, 'approve')
        }
        if (order.verifiedRefundUnits) return this.applyPartialRefund(order, true, expectedUnits)
        return { status: 'missing' }
    }
}
