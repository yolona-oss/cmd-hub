import type { ConfirmedPayment, CreditPurchase, PaymentProvider, SubscriptionPayment } from '@cmd-hub/common'

export interface StarsInvoiceClient {
    createInvoiceLink(invoice: {
        title: string
        description: string
        payload: string
        currency: 'XTR'
        prices: Array<{ label: string; amount: number }>
    }): Promise<string>
}

export interface StarsPaymentUpdate {
    currency: string
    total_amount: number
    invoice_payload: string
    telegram_payment_charge_id: string
}

export class TelegramStarsPaymentProvider implements PaymentProvider<StarsPaymentUpdate> {
    readonly id = 'telegram-stars'

    constructor(private readonly client: StarsInvoiceClient) {}

    async createPayment(order: CreditPurchase | SubscriptionPayment): Promise<{ checkoutUrl: string }> {
        if (order.provider !== this.id || order.amount.currency !== 'XTR' ||
            !Number.isSafeInteger(order.amount.units) || order.amount.units < 1 ||
            !order.id || Buffer.byteLength(order.id) > 128) {
            throw new RangeError('Invalid Telegram Stars order')
        }
        const checkoutUrl = await this.client.createInvoiceLink({
            title: 'credits' in order ? 'Command credits' : 'Subscription renewal',
            description: 'credits' in order ? `${order.credits} command credits` : 'Prepaid subscription term',
            payload: order.id,
            currency: 'XTR',
            prices: [{ label: 'credits' in order ? 'Command credits' : 'Subscription', amount: order.amount.units }],
        })
        return { checkoutUrl }
    }

    /** Accept only successful_payment from the authenticated Bot API update path. */
    async confirm(update: StarsPaymentUpdate): Promise<ConfirmedPayment | undefined> {
        if (update.currency !== 'XTR' || !Number.isSafeInteger(update.total_amount) ||
            update.total_amount < 1 || !update.invoice_payload || !update.telegram_payment_charge_id) return undefined
        return {
            provider: this.id,
            paymentId: update.telegram_payment_charge_id,
            orderId: update.invoice_payload,
            amount: { units: update.total_amount, currency: 'XTR' },
        }
    }
}
