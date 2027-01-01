import type { BillingLedger, CreditPurchase, CreditReversal, PaymentProvider, SubscriptionPayment } from '@cmd-hub/common'

export type PaymentReconciliation = 'pending' | 'fulfilled' | 'duplicate' | 'mismatch' | 'canceled' | 'refunded' | 'excess'

export class BillingPaymentIntake<Input> {
    constructor(private readonly ledger: BillingLedger, private readonly provider: PaymentProvider<Input>) {}

    async openPurchase(order: CreditPurchase) {
        if (order.provider !== this.provider.id) throw new Error('Order belongs to another payment provider')
        await this.ledger.createPurchase(order)
        const pending = await this.ledger.pendingPurchase(order.id)
        if (!pending) throw new Error('Pending purchase is unavailable')
        const checkout = await this.provider.createPayment(pending)
        if (checkout.paymentId) await this.ledger.rememberPaymentReference(order.id, this.provider.id, checkout.paymentId)
        return checkout
    }

    async openRenewal(order: SubscriptionPayment) {
        if (order.provider !== this.provider.id) throw new Error('Order belongs to another payment provider')
        const pending = await this.ledger.pendingRenewal(order.id)
        if (!pending || pending.accountId !== order.accountId || pending.provider !== order.provider) {
            throw new Error('Pending renewal is unavailable')
        }
        const checkout = await this.provider.createPayment(pending)
        if (checkout.paymentId) await this.ledger.rememberPaymentReference(order.id, this.provider.id, checkout.paymentId, true)
        return checkout
    }

    /** Pass a notification reference or poll input to the provider's verification path. */
    async reconcile(input: Input): Promise<PaymentReconciliation> {
        const status = await this.provider.inspectPayment?.(input)
        if (status?.status === 'pending') return 'pending'
        const payment = status?.payment ?? await this.provider.confirm(input)
        if (!payment) return 'pending'
        if (payment.provider !== this.provider.id) return 'mismatch'
        if (status?.status === 'canceled') return this.ledger.cancelPendingPayment(payment)
        const purchase = await this.ledger.fulfillPurchase(payment)
        return purchase !== 'mismatch' ? purchase : this.ledger.fulfillRenewal(payment)
    }

    async reconcilePending(
        this: BillingPaymentIntake<string>, limit = 50,
    ): Promise<PromiseSettledResult<PaymentReconciliation>[]> {
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError('Invalid reconciliation limit')
        const references = await this.ledger.pendingPaymentReferences(this.provider.id, limit)
        const results: PromiseSettledResult<PaymentReconciliation>[] = []
        for (const reference of references) {
            try {
                results.push({ status: 'fulfilled', value: await this.reconcile(reference) })
            } catch (reason) {
                results.push({ status: 'rejected', reason })
            }
        }
        return results
    }

    async reconcileRefund(input: Input): Promise<CreditReversal> {
        if (this.provider.readRefund) {
            const refund = await this.provider.readRefund(input)
            if (!refund || refund.payment.provider !== this.provider.id) return { status: 'missing' }
            return this.ledger.reportPaymentRefund(refund)
        }
        const payment = await this.provider.confirmRefund?.(input)
        if (!payment || payment.provider !== this.provider.id) return { status: 'missing' }
        return this.ledger.reportRefund(payment)
    }

}
