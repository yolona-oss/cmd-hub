import type { BillingLedger, BillingSettlement, CreditGrant, BatchCreditQuote, RunPrice } from '@cmd-hub/common'
import { BILLING_LEASE_RENEWAL_MS } from '@cmd-hub/common'
import type { mongo } from 'mongoose'
import { adminTransaction } from '../../admin-transaction'
import type { BillingStore, Reservation } from './store'

export class CreditReservations {
    constructor(private readonly store: BillingStore) {}

    private usable(accountId: string) {
        return {
            accountId,
            remaining: { $gt: 0 },
            $or: [{ expiresAt: { $exists: false } }, { expiresAt: { $gt: this.store.now() } }],
        }
    }

    async grant(grant: CreditGrant): Promise<void> {
        if (!Number.isSafeInteger(grant.credits) || grant.credits < 1 ||
            (grant.expiresAt && !Number.isFinite(grant.expiresAt.getTime()))) {
            throw new RangeError('Invalid credit grant')
        }
        await this.store.transaction(grant.accountId, async session => {
            const _id = this.store.key(grant.accountId, grant.id)
            const existing = await this.store.grants.findOne({ _id }, { session })
            if (existing) {
                if (existing.credits !== grant.credits || existing.expiresAt?.getTime() !== grant.expiresAt?.getTime()) {
                    throw new Error('Credit grant ID already has different terms')
                }
                return
            }
            const { expiresAt, ...terms } = grant
            await this.store.grants.insertOne({
                ...terms, _id, ...(expiresAt && { expiresAt }), createdAt: this.store.now(), remaining: grant.credits,
            }, { session })
        })
    }

    async adjustCredits(accountId: string, operationId: string, credits: number): Promise<boolean> {
        if (!Number.isSafeInteger(credits) || credits === 0) throw new RangeError('Invalid credit correction')
        if (credits > 0) {
            await this.grant({ id: operationId, accountId, credits })
            return true
        }
        // Keep the reservation, capture and reporting tag in one transaction.
        return this.store.transaction(accountId, session => adminTransaction.run(session, async () => {
            const runId = `adjustment:${operationId}`
            const outcome = await this.reserve(accountId, runId, -credits)
            if (outcome === 'insufficient') return false
            const reservation = await this.store.reservations.findOne({ _id: this.store.key(accountId, runId) }, { session })
            if (!reservation) return false
            await this.store.reservations.updateOne({ _id: reservation._id }, { $set: { adjustment: true } }, { session })
            await this.settleReservation(reservation, 'capture', session)
            return true
        }))
    }

    async balance(accountId: string): Promise<number> {
        const [balance] = await this.store.grants.aggregate<{ credits: number }>([
            { $match: this.usable(accountId) },
            { $group: { _id: null, credits: { $sum: '$remaining' } } },
        ], { session: adminTransaction.getStore() }).toArray()
        return balance?.credits ?? 0
    }

    private async subscriptionFunding(accountId: string, session: mongo.ClientSession) {
        const now = this.store.now()
        const subscription = await this.store.subscriptions.findOne({
            revokedAt: { $exists: false }, 'term.accountId': accountId,
            'term.startsAt': { $lte: now }, 'term.expiresAt': { $gt: now },
        }, { session })
        let allowance = subscription?.remaining === null ? Infinity : subscription?.remaining ?? 0
        if (subscription?.rollover && subscription.remaining !== null) {
            const prior = await this.store.subscriptions.findOne({
                _id: subscription.rollover.priorTermId, revokedAt: { $exists: false },
            }, { session })
            allowance += Math.min(subscription.rollover.cap, prior?.remaining ?? 0)
        }
        const commands = subscription?.term.eligibleCommands
        return { subscription, allowance, eligible: (command: string) => !commands || commands.includes(command) }
    }

    async quote(accountId: string, prices: readonly RunPrice[]): Promise<BatchCreditQuote> {
        const session = await this.store.connection.startSession()
        try {
            return await session.withTransaction(async () => {
                const funding = await this.subscriptionFunding(accountId, session)
                let allowance = funding.allowance
                const grants = await this.store.grants.find(this.usable(accountId), { session }).toArray()
                let balance = grants.reduce((sum, grant) => sum + grant.remaining, 0)
                let total = 0
                const items = prices.map(({ command, credits, creditsEnabled }) => {
                    if (credits === 0) return { command, credits, covered: true }
                    if (allowance > 0 && funding.eligible(command)) {
                        allowance--
                        return { command, credits: 0, covered: true, subscription: true }
                    }
                    if (!creditsEnabled) return { command, credits, covered: false, unavailable: true }
                    total += credits
                    const covered = balance >= credits
                    if (covered) balance -= credits
                    return { command, credits, covered }
                })
                return { items, shortfall: Math.max(0, total - grants.reduce((sum, grant) => sum + grant.remaining, 0)) }
            }, { readConcern: { level: 'snapshot' } })
        } finally {
            await session.endSession()
        }
    }

    async reserve(accountId: string, runId: string, credits: number, pricing?: {
        command: string
        creditsEnabled: boolean
    }): ReturnType<BillingLedger['reserve']> {
        if (!Number.isSafeInteger(credits) || credits < 1) throw new RangeError('Invalid reservation amount')
        return this.store.transaction(accountId, async session => {
            const _id = this.store.key(accountId, runId)
            const hold = { _id, accountId, runId, leaseUntil: this.leaseUntil() }
            if (await this.store.reservations.findOne({ _id }, { session })) return 'duplicate'
            if (pricing) {
                const { subscription, allowance, eligible } = await this.subscriptionFunding(accountId, session)
                if (subscription && allowance > 0 && eligible(pricing.command)) {
                    const limited = subscription.remaining !== null
                    if (limited) {
                        await this.store.subscriptions.updateOne(
                            { _id: subscription._id }, { $set: { remaining: allowance - 1 }, $unset: { rollover: '' } }, { session },
                        )
                    }
                    await this.store.reservations.insertOne({
                        ...hold, credits: 0, allocations: [], checkpoint: false,
                        ...(limited && { subscriptionId: subscription._id }),
                    }, { session })
                    return 'reserved'
                }
                if (!pricing.creditsEnabled) return 'credits-disabled'
            }
            const grants = await this.store.grants.find(this.usable(accountId), { session })
                .sort({ createdAt: 1, _id: 1 }).toArray()
            grants.sort((a, b) => (a.expiresAt?.getTime() ?? Infinity) - (b.expiresAt?.getTime() ?? Infinity) || 0)
            let shortfall = credits
            const allocations: Reservation['allocations'] = []
            for (const grant of grants) {
                const amount = Math.min(shortfall, grant.remaining)
                allocations.push({ grantId: grant._id, credits: amount })
                shortfall -= amount
                if (shortfall === 0) break
            }
            if (shortfall > 0) return 'insufficient'
            for (const allocation of allocations) {
                await this.store.grants.updateOne({ _id: allocation.grantId }, { $inc: { remaining: -allocation.credits } }, { session })
            }
            await this.store.reservations.insertOne({ ...hold, credits, allocations, checkpoint: false }, { session })
            return 'reserved'
        })
    }

    async bindServingNode(accountId: string, runId: string, nodeId: string, operatorManagerId?: string, retryFrom?: string): Promise<void> {
        const servingNode = { nodeId, ...(operatorManagerId && { operatorManagerId }) }
        const updated = await this.store.reservations.updateOne({
            _id: this.store.key(accountId, runId), settlement: { $exists: false },
            $or: [{ servingNode: { $exists: false } }, { servingNode },
                ...(retryFrom ? [{ checkpoint: false, providerRetried: { $ne: true }, 'servingNode.nodeId': retryFrom }] : [])],
        }, { $set: { servingNode, ...(retryFrom && { providerRetried: true }) } })
        if (!updated.matchedCount) throw new Error('Billing reservation could not be bound to the serving node')
    }

    async checkpoint(accountId: string, runId: string): Promise<void> {
        await this.store.transaction(accountId, async session => {
            const result = await this.store.reservations.updateOne(
                { _id: this.store.key(accountId, runId), settlement: { $ne: 'release' } },
                { $set: { checkpoint: true } },
                { session },
            )
            if (!result.matchedCount) throw new Error('Billing reservation is missing or released')
        })
    }

    private leaseUntil(): Date {
        return new Date(this.store.now().getTime() + BILLING_LEASE_RENEWAL_MS * 4)
    }

    async renewReservation(accountId: string, runId: string): Promise<void> {
        await this.store.reservations.updateOne(
            { _id: this.store.key(accountId, runId), settlement: { $exists: false } },
            { $set: { leaseUntil: this.leaseUntil() } },
        )
    }

    async recoverExpiredReservations(at: Date): Promise<number> {
        let recovered = 0
        const expired = this.store.reservations.find({ settlement: { $exists: false }, leaseUntil: { $lte: at } })
        for await (const hold of expired) {
            await this.store.transaction(hold.accountId, async session => {
                const current = await this.store.reservations.findOne({
                    _id: hold._id, settlement: { $exists: false }, leaseUntil: { $lte: at },
                }, { session })
                if (!current) return false
                await this.settleReservation(current, 'release', session)
                return true
            }).then(changed => { if (changed) recovered++ })
        }
        return recovered
    }

    async settle(accountId: string, runId: string, settlement: BillingSettlement): Promise<BillingSettlement> {
        return this.store.transaction(accountId, async session => {
            const _id = this.store.key(accountId, runId)
            const reservation = await this.store.reservations.findOne({ _id }, { session })
            if (!reservation) throw new Error('Billing reservation is missing')
            return this.settleReservation(reservation, settlement, session)
        })
    }

    private async settleReservation(reservation: Reservation, settlement: BillingSettlement, session: mongo.ClientSession): Promise<BillingSettlement> {
        if (reservation.settlement) return reservation.settlement
        const outcome = reservation.checkpoint ? 'capture' : settlement
        if (outcome === 'release') {
            if (reservation.subscriptionId) {
                await this.store.subscriptions.updateOne(
                    { _id: reservation.subscriptionId }, { $inc: { remaining: 1 } }, { session },
                )
            }
            for (const allocation of reservation.allocations) {
                await this.store.grants.updateOne(
                    { _id: allocation.grantId, reversal: { $exists: false } },
                    { $inc: { remaining: allocation.credits } },
                    { session },
                )
            }
        }
        await this.store.reservations.updateOne({ _id: reservation._id }, { $set: { settlement: outcome, settledAt: this.store.now() } }, { session })
        return outcome
    }
}
