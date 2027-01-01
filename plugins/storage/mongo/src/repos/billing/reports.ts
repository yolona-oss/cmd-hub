import type { BillingLedger, BillingStatistics, ServedCredits } from '@cmd-hub/common'
import type { BillingStore } from './store'

export class BillingReports {
    constructor(private readonly store: BillingStore) {}

    async activeSubscribers(): Promise<string[]> {
        const now = this.store.now()
        return this.store.subscriptions.distinct('term.accountId', {
            revokedAt: { $exists: false },
            'term.startsAt': { $lte: now }, 'term.expiresAt': { $gt: now },
        }) as Promise<string[]>
    }

    async recordCompletion(accountId: string, runId: string, command: string): Promise<void> {
        const _id = this.store.key(accountId, runId)
        await this.store.completions.updateOne({ _id }, { $setOnInsert: { accountId, command, at: this.store.now() } }, { upsert: true })
    }

    async frequentAccounts(command: string, since: Date, minimum: number): Promise<string[]> {
        const records = await this.store.completions.aggregate<{ _id: string }>([
            { $match: { command, at: { $gte: since } } },
            { $group: { _id: '$accountId', count: { $sum: 1 } } },
            { $match: { count: { $gte: minimum } } },
        ]).toArray()
        return records.map(record => record._id)
    }

    async statistics(): Promise<BillingStatistics> {
        const [currencies, subscribers, captured] = await Promise.all([
            this.store.purchases.aggregate<BillingStatistics['currencies'][number]>([
                { $match: { confirmation: { $exists: true } } },
                { $project: {
                    currency: '$amount.currency', purchaseCount: { $literal: 1 }, purchased: '$amount.units',
                    refundCount: { $cond: [{ $and: ['$refundedAt', { $not: ['$verifiedRefundUnits'] }] }, 1, 0] },
                    refunded: { $cond: [{ $and: ['$refundedAt', { $not: ['$verifiedRefundUnits'] }] }, '$amount.units', 0] },
                } },
                { $unionWith: {
                    coll: this.store.renewals.collectionName,
                    pipeline: [
                        { $match: { paymentId: { $exists: true } } },
                        { $project: {
                            currency: '$order.amount.currency', purchaseCount: { $literal: 1 }, purchased: '$order.amount.units',
                            refundCount: { $cond: ['$excessRefundedAt', 1, 0] },
                            refunded: { $cond: ['$excessRefundedAt', '$order.amount.units', 0] },
                        } },
                    ],
                } },
                { $unionWith: {
                    coll: this.store.paymentRefunds.collectionName,
                    pipeline: [{ $project: { currency: '$amount.currency', refundCount: { $literal: 1 }, refunded: '$amount.units' } }],
                } },
                { $group: {
                    _id: '$currency', purchaseCount: { $sum: '$purchaseCount' }, purchased: { $sum: '$purchased' },
                    refundCount: { $sum: '$refundCount' }, refunded: { $sum: '$refunded' },
                } },
                { $project: { _id: 0, currency: '$_id', purchaseCount: 1, purchased: 1, refundCount: 1, refunded: 1 } },
            ]).toArray(),
            this.activeSubscribers(),
            this.store.reservations.aggregate<{ credits: number }>([
                { $match: { settlement: 'capture', adjustment: { $ne: true } } },
                { $group: { _id: null, credits: { $sum: '$credits' } } },
            ]).toArray(),
        ])
        return { currencies, activeSubscriptions: subscribers.length, capturedCredits: captured[0]?.credits ?? 0 }
    }

    async creditIntegrity(): ReturnType<BillingLedger['creditIntegrity']> {
        const session = await this.store.connection.startSession()
        try {
            return await session.withTransaction(async () => {
                const allocations = await this.store.reservations.aggregate<{ _id: string; credits: number }>([
                    { $match: { settlement: { $ne: 'release' } } },
                    { $unwind: '$allocations' },
                    { $group: { _id: '$allocations.grantId', credits: { $sum: '$allocations.credits' } } },
                ], { session }).toArray()
                const usedByGrant = new Map(allocations.map(item => [item._id, item.credits]))
                const partialRefunds = await this.store.purchases.find({ partialCreditsReversed: { $gt: 0 } }, { session }).toArray()
                const reversedByGrant = new Map(partialRefunds.map(order =>
                    [JSON.stringify([order.accountId, 'purchase', order.id]), order.partialCreditsReversed ?? 0],
                ))
                let checkedGrants = 0
                let mismatchedGrants = 0
                for await (const grant of this.store.grants.find({}, { session })) {
                    const used = usedByGrant.get(grant._id) ?? 0
                    const reversed = reversedByGrant.get(grant._id) ?? 0
                    const expected = grant.reversal ? 0 : grant.credits - used - reversed
                    if (!Number.isSafeInteger(expected) || expected < 0 || grant.remaining !== expected) mismatchedGrants++
                    checkedGrants++
                    usedByGrant.delete(grant._id)
                    reversedByGrant.delete(grant._id)
                }
                return {
                    checkedGrants, mismatchedGrants,
                    orphanedGrantReferences: new Set([...usedByGrant.keys(), ...reversedByGrant.keys()]).size,
                }
            }, { readConcern: { level: 'snapshot' } })
        } finally {
            await session.endSession()
        }
    }

    async periodRevenue(start: Date, end: Date): ReturnType<BillingLedger['periodRevenue']> {
        const window = { $gte: start, $lt: end }
        const rows = await this.store.purchases.aggregate<{ currency: string; netMinorUnits: string }>([
            { $match: { 'confirmation.at': window } },
            { $project: { amount: '$amount', units: { $toDecimal: { $toLong: '$amount.units' } } } },
            { $unionWith: {
                coll: this.store.purchases.collectionName,
                pipeline: [
                    { $set: { refundTime: { $ifNull: ['$refundReportedAt', '$refundedAt'] } } },
                    { $match: { refundTime: window, confirmation: { $exists: true }, verifiedRefundUnits: { $exists: false } } },
                    { $project: { amount: '$amount', units: { $multiply: [-1, { $toDecimal: { $toLong: '$amount.units' } }] } } },
                ],
            } },
            { $unionWith: {
                coll: this.store.paymentRefunds.collectionName,
                pipeline: [
                    { $match: { at: window } },
                    { $project: { amount: '$amount', units: { $multiply: [-1, { $toDecimal: { $toLong: '$amount.units' } }] } } },
                ],
            } },
            { $unionWith: {
                coll: this.store.renewals.collectionName,
                pipeline: [
                    { $match: { paidAt: window } },
                    { $project: { amount: '$order.amount', units: { $toDecimal: { $toLong: '$order.amount.units' } } } },
                ],
            } },
            { $group: { _id: '$amount.currency', units: { $sum: '$units' } } },
            { $project: { _id: 0, currency: '$_id', netMinorUnits: { $toString: '$units' } } },
            { $sort: { currency: 1 } },
        ]).toArray()
        return rows
    }

    async servedCredits(start: Date, end: Date): Promise<ServedCredits[]> {
        if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start >= end) {
            throw new RangeError('Invalid credit reporting period')
        }
        return this.store.reservations.aggregate<ServedCredits>([
            { $match: {
                settlement: 'capture', settledAt: { $gte: start, $lt: end },
                credits: { $gt: 0 }, adjustment: { $ne: true }, 'servingNode.nodeId': { $exists: true },
            } },
            { $match: { $expr: { $ne: [
                '$accountId', { $concat: ['account:', { $ifNull: ['$servingNode.operatorManagerId', ''] }] },
            ] } } },
            { $group: {
                _id: { nodeId: '$servingNode.nodeId', operatorManagerId: { $ifNull: ['$servingNode.operatorManagerId', null] } },
                credits: { $sum: '$credits' },
            } },
            { $project: { _id: 0, nodeId: '$_id.nodeId', operatorManagerId: '$_id.operatorManagerId', credits: 1 } },
            { $sort: { nodeId: 1, operatorManagerId: 1 } },
        ]).toArray()
    }
}
