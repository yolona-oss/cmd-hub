import type { BillingSettlement, CreditGrant, SubscriptionTerm, ConfirmedPayment, ConfirmedRefund, CreditPurchase, RunPrice, BillingPlan, SubscriptionPayment, PaymentAmount, CreditPromo } from '@cmd-hub/common'
import type { Connection, mongo } from 'mongoose'
import { adminTransaction } from '../../admin-transaction'

export interface GrantRecord extends CreditGrant {
    _id: string
    createdAt: Date
    remaining: number
    reversal?: { credits: number; at: Date }
}

export interface SubscriptionRecord {
    revokedAt?: Date
    _id: string
    term: SubscriptionTerm
    remaining: number | null
    rollover?: { priorTermId: string; cap: number }
}

export interface PurchaseRecord extends CreditPurchase {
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

export interface RenewalRecord {
    chargebackReference?: string
    verifiedRefundUnits?: number
    reviewedRefundUnits?: number
    refundKind?: 'refund' | 'chargeback'
    revokedAt?: Date
    _id: string
    order: SubscriptionPayment
    priorTermId: string
    paidAt?: Date
    excessAt?: Date
    excessRefundedAt?: Date
    refundClaimedAt?: Date
    cancelledAt?: Date
    plan: BillingPlan
    paymentId?: string
    checkoutAttempt?: string
    checkoutStartedAt?: Date
    paymentReference?: string
    checkedAt?: Date
}

export interface Reservation {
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

export class DuplicatePaymentError extends Error {}

export class BillingStore {
    readonly grants: mongo.Collection<GrantRecord>
    readonly purchases: mongo.Collection<PurchaseRecord>
    readonly paymentRefunds: mongo.Collection<ConfirmedRefund & { _id: string; at: Date }>
    readonly unmatchedStarsRefunds: mongo.Collection<{ _id: string; at: Date }>
    readonly paymentIds: mongo.Collection<{ _id: string; orderId: string }>
    readonly commandPrices: mongo.Collection<RunPrice & { _id: string }>
    readonly promos: mongo.Collection<{ _id: string; promo: CreditPromo; used: number; held: number }>
    readonly redemptions: mongo.Collection<{ _id: string; at: Date }>
    readonly archivedPlans: mongo.Collection<{ _id: string }>
    readonly plans: mongo.Collection<BillingPlan & { _id: string }>
    readonly renewals: mongo.Collection<RenewalRecord>
    readonly completions: mongo.Collection<{ _id: string; accountId: string; command: string; at: Date }>
    readonly subscriptions: mongo.Collection<SubscriptionRecord>
    readonly reservations: mongo.Collection<Reservation>
    readonly accounts: mongo.Collection<{ _id: string; revision: number }>

    constructor(
        readonly connection: Connection,
        readonly now: () => Date = () => new Date(),
        readonly refundMode: 'auto-unused' | 'review' = 'review',
        readonly partialRefundMode: 'review' | 'proportional' = 'review',
    ) {
        const db = connection.db
        if (!db) throw new Error('Billing ledger requires a connected Mongo database')
        this.grants = db.collection<GrantRecord>('billing_credit_grants')
        this.purchases = db.collection<PurchaseRecord>('billing_purchases')
        this.paymentRefunds = db.collection('billing_verified_refunds')
        this.unmatchedStarsRefunds = db.collection('billing_unmatched_stars_refunds')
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
            this.renewals.createIndex({ excessAt: 1 }, { sparse: true }),
            this.renewals.createIndex({ 'order.accountId': 1, priorTermId: 1 }),
            this.renewals.createIndex({ 'order.provider': 1, chargebackReference: 1 }, {
                unique: true, partialFilterExpression: { chargebackReference: { $exists: true } },
            }),
            this.plans.createIndex({ id: 1, version: -1 }),
            this.purchases.createIndex({ provider: 1, confirmation: 1, createdAt: 1 }),
            this.purchases.createIndex({ provider: 1, chargebackReference: 1 }, {
                unique: true, partialFilterExpression: { chargebackReference: { $exists: true } },
            }),
        ])
    }

    key(accountId: string, id: string): string {
        return JSON.stringify([accountId, id])
    }

    starsRefundKey(accountId: string, paymentId: string, units: number, orderId?: string): string {
        return JSON.stringify([accountId, paymentId, units, orderId])
    }

    /** Serialize both event orders on the payer's account. Never expose a grant
     * or term for a payment that Telegram has already returned. */
    async claimPayment(accountId: string, payment: ConfirmedPayment, session: mongo.ClientSession) {
        const { provider, paymentId, amount, orderId } = payment
        const _id = this.key(provider, paymentId)
        if (await this.paymentIds.findOne({ _id }, { session })) throw new DuplicatePaymentError()
        try {
            await this.paymentIds.insertOne({ _id, orderId }, { session })
        } catch (error) {
            if ((error as { code?: number }).code === 11000) throw new DuplicatePaymentError()
            throw error
        }
        if (provider !== 'telegram-stars' || amount.currency !== 'XTR') return 'paid'
        const keys = [orderId, undefined].map(id => this.starsRefundKey(accountId, paymentId, amount.units, id))
        const pending = await this.unmatchedStarsRefunds.deleteMany({ _id: { $in: keys } }, { session })
        return pending.deletedCount ? 'refunded' : 'paid'
    }

    async transaction<T>(accountId: string, run: (session: mongo.ClientSession) => Promise<T>): Promise<T> {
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
}
