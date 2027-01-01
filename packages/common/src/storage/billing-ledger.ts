import type { ConfirmedPayment, ConfirmedRefund, CreditPurchase, PaymentAmount, SubscriptionPayment } from './payment-provider'
import { defineCapability } from '../application/capability'

export interface CreditGrant {
    id: string
    accountId: string
    credits: number
    expiresAt?: Date
}

export type BillingSettlement = 'capture' | 'release'

export interface SubscriptionTerm {
    id: string
    accountId: string
    planId: string
    planVersion: number
    startsAt: Date
    expiresAt: Date
    /** A null allowance is unlimited. */
    allowance: number | null
    eligibleCommands?: readonly string[]
    paidAmount?: PaymentAmount
}

export interface BillingPlan {
    id: string
    version: number
    amount: PaymentAmount
    durationDays: number
    allowance: number | null
    rolloverCap: number
    eligibleCommands?: readonly string[]
}

export interface RenewalQuote {
    termId: string
    plan: BillingPlan
    requiresConsent: boolean
}

export type CreditReversal = { status: 'reversed'; credits: number; renewal?: 'revoked' | 'retained' } | { status: 'review' | 'missing' }

export interface RunPrice {
    command: string
    credits: number
    creditsEnabled: boolean
}

export interface BatchCreditQuote {
    items: Array<{ command: string; credits: number; covered: boolean; subscription?: boolean; unavailable?: boolean }>
    shortfall: number
}

export interface BillingStatistics {
    currencies: Array<{ currency: string; purchaseCount: number; purchased: number; refundCount: number; refunded: number }>
    activeSubscriptions: number
    capturedCredits: number
}

export type CreditPromo = {
    code: string
    expiresAt: Date
    maximumUses: number
} & ({ kind: 'grant'; credits: number; lifetimeDays: number } | { kind: 'discount'; percent: number })

export const BILLING_LEASE_RENEWAL_MS = 30_000

export interface ServedCredits {
    nodeId: string
    operatorManagerId: string | null
    credits: number
}

export interface BillingLedger {
    bindServingNode(accountId: string, runId: string, nodeId: string, operatorManagerId?: string, retryFrom?: string): Promise<void>
    creditIntegrity(): Promise<{ checkedGrants: number; mismatchedGrants: number; orphanedGrantReferences: number }>
    periodRevenue(start: Date, end: Date): Promise<Array<{ currency: string; netMinorUnits: string }>>
    servedCredits(start: Date, end: Date): Promise<ServedCredits[]>
    renewReservation(accountId: string, runId: string): Promise<void>
    recoverExpiredReservations(): Promise<number>
    prices(): Promise<RunPrice[]>
    setPrice(price: RunPrice): Promise<void>
    publishPromo(promo: CreditPromo): Promise<void>
    redeemPromo(accountId: string, code: string): Promise<'redeemed' | 'duplicate' | 'unavailable'>
    publishPlan(plan: BillingPlan): Promise<void>
    planStatus(planId: string): Promise<'active' | 'archived' | undefined>
    setPlanArchived(planId: string, archived: boolean): Promise<boolean>
    latestSubscription(accountId: string): Promise<SubscriptionTerm | undefined>
    pendingRenewal(orderId: string, includeClaimedRetries?: boolean): Promise<SubscriptionPayment | undefined>
    quoteRenewal(accountId: string, termId: string): Promise<RenewalQuote | undefined>
    /** Reopen an abandoned checkout only after the provider has been checked outside the transaction. */
    recoverRenewalCheckout?(
        accountId: string, termId: string, provider: string, verifyUnpaid: (orderId: string) => Promise<boolean>,
    ): Promise<'ready' | 'pending' | 'paid'>
    prepareRenewal(accountId: string, orderId: string, provider: string, quote: RenewalQuote, consent?: PaymentAmount): Promise<SubscriptionPayment>
    fulfillRenewal(payment: ConfirmedPayment): Promise<'fulfilled' | 'duplicate' | 'mismatch' | 'excess' | 'refunded'>
    /** A provider-confirmed full refund may arrive before its payment or without the invoice payload. */
    reportStarsRefund?(accountId: string, paymentId: string, units: number, orderId?: string): Promise<void>
    claimExcessRefund?(accountId: string, payment: ConfirmedPayment): Promise<boolean>
    pendingExcessPayments?(accountId?: string): Promise<ConfirmedPayment[]>
    statistics(): Promise<BillingStatistics>
    activeSubscribers(): Promise<string[]>
    recordCompletion(accountId: string, runId: string, command: string): Promise<void>
    frequentAccounts(command: string, since: Date, minimum: number): Promise<string[]>
    quote(accountId: string, prices: readonly RunPrice[]): Promise<BatchCreditQuote>
    grant(grant: CreditGrant): Promise<void>
    adjustCredits(accountId: string, operationId: string, credits: number): Promise<boolean>
    approveReportedRefund(orderId: string, expectedUnits?: number): Promise<CreditReversal>
    rememberPaymentReference(orderId: string, provider: string, paymentId: string, renewal?: boolean): Promise<void>
    cancelPendingPayment(payment: ConfirmedPayment): Promise<'canceled' | 'duplicate' | 'mismatch'>
    pendingPaymentReferences(provider: string, limit: number): Promise<string[]>
    claimCheckout(orderId: string, accountId: string, provider: string, amount: PaymentAmount, attemptId: string): Promise<boolean>
    pendingPurchase(orderId: string): Promise<CreditPurchase | undefined>
    createPurchase(purchase: CreditPurchase): Promise<CreditPurchase>
    fulfillPurchase(confirmation: ConfirmedPayment): Promise<'fulfilled' | 'duplicate' | 'mismatch' | 'refunded'>
    reverseGrant(accountId: string, grantId: string, approveUsed?: boolean): Promise<CreditReversal>
    pendingRefunds(orderId?: string): Promise<Array<{ orderId: string; provider: string; amount: PaymentAmount; kind: 'refund' | 'chargeback'; partial?: boolean; renewal?: boolean }>>
    reportChargeback(orderId: string, providerReference: string): Promise<CreditReversal>
    reportPaymentRefund(refund: ConfirmedRefund): Promise<CreditReversal>
    reportRefund(confirmation: ConfirmedPayment, kind?: 'refund' | 'chargeback'): Promise<CreditReversal>
    reversePurchase(orderId: string, mode: 'approve' | 'auto-unused' | 'review'): Promise<CreditReversal>
    balance(accountId: string): Promise<number>
    activateSubscription(term: SubscriptionTerm): Promise<void>
    reserve(accountId: string, runId: string, credits: number, pricing?: {
        command: string
        creditsEnabled: boolean
    }): Promise<'reserved' | 'insufficient' | 'duplicate' | 'credits-disabled'>
    checkpoint(accountId: string, runId: string): Promise<void>
    settle(accountId: string, runId: string, settlement: BillingSettlement): Promise<BillingSettlement>
}

export const CAP_BillingLedger = defineCapability<BillingLedger>('common.billingLedger')
