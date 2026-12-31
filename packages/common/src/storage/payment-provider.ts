export interface PaymentAmount {
    /** Integer in the provider currency's smallest unit. */
    units: number
    currency: string
}

export interface PaymentOrder {
    id: string
    accountId: string
    provider: string
    amount: PaymentAmount
}

export interface CreditPurchase extends PaymentOrder {
    credits: number
    promoCode?: string
}

export interface SubscriptionPayment extends PaymentOrder {
    planId: string
    planVersion: number
}

export interface ConfirmedPayment {
    provider: string
    paymentId: string
    orderId: string
    amount: PaymentAmount
}

export interface ConfirmedRefund {
    refundId: string
    payment: ConfirmedPayment
    amount: PaymentAmount
}

export type VerifiedPaymentStatus = { status: 'pending' } |
    { status: 'succeeded' | 'canceled'; payment: ConfirmedPayment }

export interface PaymentProvider<ConfirmationInput = unknown> {
    readonly id: string
    /** Callers may repeat this with the same order ID and terms. */
    createPayment(order: CreditPurchase | SubscriptionPayment): Promise<{ paymentId?: string; checkoutUrl?: string }>
    /** Returns payment facts after verification with the provider. */
    inspectPayment?(input: ConfirmationInput): Promise<VerifiedPaymentStatus>
    confirm(input: ConfirmationInput): Promise<ConfirmedPayment | undefined>
    readRefund?(input: ConfirmationInput): Promise<ConfirmedRefund | undefined>
    confirmRefund?(input: ConfirmationInput): Promise<ConfirmedPayment | undefined>
}

export interface CryptoPaymentProvider<ConfirmationInput = unknown> extends PaymentProvider<ConfirmationInput> {
    readonly supportedCurrencies: readonly string[]
}
