import { isDeepStrictEqual } from 'node:util'
import type { ConfirmedPayment, CreditPurchase, PaymentProvider, SubscriptionPayment } from '@cmd-hub/common'

/** In-memory simulator for fixtures and staging. Payments are never charged. */
export class TestPaymentProvider implements PaymentProvider<string> {
    readonly id = 'test'
    private readonly payments = new Map<string, { order: CreditPurchase | SubscriptionPayment; paid: boolean }>()

    async createPayment(order: CreditPurchase | SubscriptionPayment): Promise<{ paymentId: string }> {
        if (order.provider !== this.id) throw new Error('Order belongs to another provider')
        const paymentId = `test:${order.id}`
        const payment = this.payments.get(paymentId)
        if (payment && !isDeepStrictEqual(payment.order, order)) throw new Error('Payment already has different terms')
        if (!payment) this.payments.set(paymentId, { order: { ...order, amount: { ...order.amount } }, paid: false })
        return { paymentId }
    }

    markPaid(paymentId: string): void {
        const payment = this.payments.get(paymentId)
        if (!payment) throw new Error('Unknown simulated payment')
        payment.paid = true
    }

    async confirm(paymentId: string): Promise<ConfirmedPayment | undefined> {
        const payment = this.payments.get(paymentId)
        if (!payment?.paid) return undefined
        return { provider: this.id, paymentId, orderId: payment.order.id, amount: { ...payment.order.amount } }
    }
}
