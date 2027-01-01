import type { BillingLedger, BillingSettlement, CreditGrant, SubscriptionTerm, ConfirmedPayment, ConfirmedRefund, CreditPurchase, CreditReversal, BatchCreditQuote, RunPrice, BillingStatistics, BillingPlan, RenewalQuote, SubscriptionPayment, PaymentAmount, CreditPromo, ServedCredits } from '@cmd-hub/common'
import type { Connection } from 'mongoose'
import { BillingStore } from './billing/store'
import { PaymentOrders } from './billing/orders'
import { Refunds } from './billing/refunds'
import { Subscriptions } from './billing/subscriptions'
import { BillingReports } from './billing/reports'
import { CreditReservations } from './billing/credits'

export class MongoBillingLedger implements BillingLedger {
    private readonly store: BillingStore
    private readonly orders: PaymentOrders
    private readonly refunds: Refunds
    private readonly subscriptions: Subscriptions
    private readonly reports: BillingReports
    private readonly credits: CreditReservations

    constructor(
        connection: Connection,
        now: () => Date = () => new Date(),
        refundMode: 'auto-unused' | 'review' = 'review',
        partialRefundMode: 'review' | 'proportional' = 'review',
    ) {
        this.store = new BillingStore(connection, now, refundMode, partialRefundMode)
        this.orders = new PaymentOrders(this.store)
        this.refunds = new Refunds(this.store)
        this.subscriptions = new Subscriptions(this.store)
        this.reports = new BillingReports(this.store)
        this.credits = new CreditReservations(this.store)
    }

    initialize(): Promise<void> {
        return this.store.initialize()
    }

    grant(grant: CreditGrant): Promise<void> {
        return this.credits.grant(grant)
    }

    rememberPaymentReference(orderId: string, provider: string, paymentId: string, renewal = false): Promise<void> {
        return this.orders.rememberPaymentReference(orderId, provider, paymentId, renewal)
    }

    cancelPendingPayment(payment: ConfirmedPayment): ReturnType<BillingLedger['cancelPendingPayment']> {
        return this.orders.cancelPendingPayment(payment)
    }

    pendingPaymentReferences(provider: string, limit: number): Promise<string[]> {
        return this.orders.pendingPaymentReferences(provider, limit)
    }

    claimCheckout(orderId: string, accountId: string, provider: string, amount: PaymentAmount, attemptId: string): Promise<boolean> {
        return this.orders.claimCheckout(orderId, accountId, provider, amount, attemptId)
    }

    pendingPurchase(orderId: string): Promise<CreditPurchase | undefined> {
        return this.orders.pendingPurchase(orderId)
    }

    prices(): Promise<RunPrice[]> {
        return this.orders.prices()
    }

    setPrice(price: RunPrice): Promise<void> {
        return this.orders.setPrice(price)
    }

    publishPromo(promo: CreditPromo): Promise<void> {
        return this.orders.publishPromo(promo)
    }

    redeemPromo(accountId: string, code: string): ReturnType<BillingLedger['redeemPromo']> {
        return this.orders.redeemPromo(accountId, code)
    }

    createPurchase(purchase: CreditPurchase): Promise<CreditPurchase> {
        return this.orders.createPurchase(purchase)
    }

    fulfillPurchase(payment: ConfirmedPayment): ReturnType<BillingLedger['fulfillPurchase']> {
        return this.orders.fulfillPurchase(payment)
    }

    reverseGrant(accountId: string, grantId: string, approveUsed = false): Promise<CreditReversal> {
        return this.refunds.reverseGrant(accountId, grantId, approveUsed)
    }

    reportStarsRefund(accountId: string, paymentId: string, units: number, orderId?: string) {
        return this.refunds.reportStarsRefund(accountId, paymentId, units, orderId)
    }

    claimExcessRefund(accountId: string, payment: ConfirmedPayment) {
        return this.refunds.claimExcessRefund(accountId, payment)
    }

    pendingExcessPayments(accountId?: string) {
        return this.refunds.pendingExcessPayments(accountId)
    }

    pendingRefunds(orderId?: string): ReturnType<BillingLedger['pendingRefunds']> {
        return this.refunds.pendingRefunds(orderId)
    }

    reportPaymentRefund(refund: ConfirmedRefund): Promise<CreditReversal> {
        return this.refunds.reportPaymentRefund(refund)
    }

    reportChargeback(orderId: string, providerReference: string): Promise<CreditReversal> {
        return this.refunds.reportChargeback(orderId, providerReference)
    }

    reportRefund(confirmation: ConfirmedPayment, kind: 'refund' | 'chargeback' = 'refund'): Promise<CreditReversal> {
        return this.refunds.reportRefund(confirmation, kind)
    }

    reversePurchase(orderId: string, mode: 'approve' | 'auto-unused' | 'review'): Promise<CreditReversal> {
        return this.refunds.reversePurchase(orderId, mode)
    }

    adjustCredits(accountId: string, operationId: string, credits: number): Promise<boolean> {
        return this.credits.adjustCredits(accountId, operationId, credits)
    }

    approveReportedRefund(orderId: string, expectedUnits?: number): Promise<CreditReversal> {
        return this.refunds.approveReportedRefund(orderId, expectedUnits)
    }

    balance(accountId: string): Promise<number> {
        return this.credits.balance(accountId)
    }

    quote(accountId: string, prices: readonly RunPrice[]): Promise<BatchCreditQuote> {
        return this.credits.quote(accountId, prices)
    }

    activeSubscribers(): Promise<string[]> {
        return this.reports.activeSubscribers()
    }

    recordCompletion(accountId: string, runId: string, command: string): Promise<void> {
        return this.reports.recordCompletion(accountId, runId, command)
    }

    frequentAccounts(command: string, since: Date, minimum: number): Promise<string[]> {
        return this.reports.frequentAccounts(command, since, minimum)
    }

    statistics(): Promise<BillingStatistics> {
        return this.reports.statistics()
    }

    publishPlan(plan: BillingPlan): Promise<void> {
        return this.subscriptions.publishPlan(plan)
    }

    planStatus(planId: string): ReturnType<BillingLedger['planStatus']> {
        return this.subscriptions.planStatus(planId)
    }

    setPlanArchived(planId: string, archived: boolean): Promise<boolean> {
        return this.subscriptions.setPlanArchived(planId, archived)
    }

    latestSubscription(accountId: string): Promise<SubscriptionTerm | undefined> {
        return this.subscriptions.latestSubscription(accountId)
    }

    pendingRenewal(orderId: string, includeClaimedRetries = false): Promise<SubscriptionPayment | undefined> {
        return this.subscriptions.pendingRenewal(orderId, includeClaimedRetries)
    }

    quoteRenewal(accountId: string, termId: string): Promise<RenewalQuote | undefined> {
        return this.subscriptions.quoteRenewal(accountId, termId)
    }

    recoverRenewalCheckout(
        accountId: string, termId: string, provider: string, verifyUnpaid: (orderId: string) => Promise<boolean>,
    ): Promise<'ready' | 'pending' | 'paid'> {
        return this.subscriptions.recoverRenewalCheckout(accountId, termId, provider, verifyUnpaid)
    }

    prepareRenewal(accountId: string, orderId: string, provider: string, quote: RenewalQuote, consent?: PaymentAmount): Promise<SubscriptionPayment> {
        return this.subscriptions.prepareRenewal(accountId, orderId, provider, quote, consent)
    }

    fulfillRenewal(payment: ConfirmedPayment): ReturnType<BillingLedger['fulfillRenewal']> {
        return this.subscriptions.fulfillRenewal(payment)
    }

    activateSubscription(term: SubscriptionTerm): Promise<void> {
        return this.subscriptions.activateSubscription(term)
    }

    reserve(accountId: string, runId: string, credits: number, pricing?: {
        command: string
        creditsEnabled: boolean
    }): ReturnType<BillingLedger['reserve']> {
        return this.credits.reserve(accountId, runId, credits, pricing)
    }

    bindServingNode(accountId: string, runId: string, nodeId: string, operatorManagerId?: string, retryFrom?: string): Promise<void> {
        return this.credits.bindServingNode(accountId, runId, nodeId, operatorManagerId, retryFrom)
    }

    creditIntegrity(): ReturnType<BillingLedger['creditIntegrity']> {
        return this.reports.creditIntegrity()
    }

    periodRevenue(start: Date, end: Date): ReturnType<BillingLedger['periodRevenue']> {
        return this.reports.periodRevenue(start, end)
    }

    servedCredits(start: Date, end: Date): Promise<ServedCredits[]> {
        return this.reports.servedCredits(start, end)
    }

    checkpoint(accountId: string, runId: string): Promise<void> {
        return this.credits.checkpoint(accountId, runId)
    }

    renewReservation(accountId: string, runId: string): Promise<void> {
        return this.credits.renewReservation(accountId, runId)
    }

    async recoverExpiredReservations(): Promise<number> {
        const at = this.store.now()
        const recovered = await this.credits.recoverExpiredReservations(at)
        await this.orders.expireUnclaimedStarsOrders(at)
        return recovered
    }

    settle(accountId: string, runId: string, settlement: BillingSettlement): Promise<BillingSettlement> {
        return this.credits.settle(accountId, runId, settlement)
    }
}
