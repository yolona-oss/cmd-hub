import type { ConfirmedPayment, ConfirmedRefund, CreditPurchase, PaymentProvider, SubscriptionPayment, VerifiedPaymentStatus } from '@cmd-hub/common'

interface YooKassaPayment {
    id?: string
    status?: string
    paid?: boolean
    payment_id?: string
    amount?: { value?: string; currency?: string }
    metadata?: { order_id?: string }
    confirmation?: { confirmation_url?: string }
}

function validId(value: unknown): value is string {
    return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value)
}

function rubMinorUnits(amount: YooKassaPayment['amount']): number | undefined {
    if (amount?.currency !== 'RUB' || typeof amount.value !== 'string' || !/^\d+\.\d{2}$/.test(amount.value)) return undefined
    const units = Number(amount.value.replace('.', ''))
    return Number.isSafeInteger(units) && units > 0 ? units : undefined
}

export class YooKassaPaymentProvider implements PaymentProvider<string> {
    readonly id = 'yookassa'

    constructor(
        private readonly shopId: string,
        private readonly secretKey: string,
        private readonly returnUrl: string,
        private readonly request: typeof fetch = fetch,
    ) {}

    private async api(path: string, method: 'GET' | 'POST', body?: object, idempotencyKey?: string): Promise<YooKassaPayment> {
        const headers = new Headers({
            Authorization: 'Basic ' + Buffer.from(`${this.shopId}:${this.secretKey}`).toString('base64'),
        })
        if (body) headers.set('Content-Type', 'application/json')
        if (idempotencyKey) headers.set('Idempotence-Key', idempotencyKey)
        const response = await this.request(`https://api.yookassa.ru/v3${path}`, {
            method, headers, body: body && JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(8000),
        })
        if (!response.ok) throw new Error(`YooKassa request failed (${response.status})`)
        return await response.json() as YooKassaPayment
    }

    async createPayment(order: CreditPurchase | SubscriptionPayment): Promise<{ paymentId: string; checkoutUrl: string }> {
        const { units, currency } = order.amount
        if (order.provider !== this.id || currency !== 'RUB' || !Number.isSafeInteger(units) || units < 1 ||
            !validId(order.id)) {
            throw new RangeError('Invalid YooKassa order')
        }
        const value = `${Math.floor(units / 100)}.${String(units % 100).padStart(2, '0')}`
        const payment = await this.api('/payments', 'POST', {
            amount: { value, currency },
            capture: true,
            confirmation: { type: 'redirect', return_url: this.returnUrl },
            metadata: { order_id: order.id },
        }, order.id)
        const checkoutUrl = payment?.confirmation?.confirmation_url
        if (!validId(payment?.id) || typeof checkoutUrl !== 'string' || !URL.canParse(checkoutUrl) || new URL(checkoutUrl).protocol !== 'https:') {
            throw new Error('YooKassa returned no usable checkout')
        }
        return { paymentId: payment.id, checkoutUrl }
    }

    async inspectPayment(paymentId: string): Promise<VerifiedPaymentStatus> {
        if (!validId(paymentId)) return { status: 'pending' }
        const payment = await this.api('/payments/' + paymentId, 'GET')
        const units = rubMinorUnits(payment?.amount)
        const orderId = payment?.metadata?.order_id
        const status = payment?.status
        if (payment?.id !== paymentId || !validId(orderId) || units === undefined ||
            (status !== 'canceled' && status !== 'succeeded') || payment.paid !== (status === 'succeeded')) {
            return { status: 'pending' }
        }
        return { status, payment: { provider: this.id, paymentId, orderId, amount: { units, currency: 'RUB' } } }
    }

    async confirm(paymentId: string): Promise<ConfirmedPayment | undefined> {
        const status = await this.inspectPayment(paymentId)
        return status.status === 'succeeded' ? status.payment : undefined
    }

    async readRefund(refundId: string): Promise<ConfirmedRefund | undefined> {
        if (!validId(refundId)) return undefined
        const refund = await this.api('/refunds/' + refundId, 'GET')
        const units = rubMinorUnits(refund?.amount)
        if (refund?.id !== refundId || refund.status !== 'succeeded' || !validId(refund.payment_id) || units === undefined) return undefined
        const payment = await this.confirm(refund.payment_id)
        if (!payment || units > payment.amount.units) return undefined
        return { refundId, payment, amount: { units, currency: payment.amount.currency } }
    }

    async confirmRefund(refundId: string): Promise<ConfirmedPayment | undefined> {
        const refund = await this.readRefund(refundId)
        return refund && refund.amount.units === refund.payment.amount.units ? refund.payment : undefined
    }
}
