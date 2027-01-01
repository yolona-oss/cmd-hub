import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { OperatorPeriod, OperatorStatement, OperatorStatements, OperatorPayoutPreference, OperatorTransfer, OperatorTransferOutcome } from '@cmd-hub/common'
import type { Connection, mongo } from 'mongoose'
import { adminTransaction } from '../admin-transaction'

export class MongoOperatorStatements implements OperatorStatements {
    private readonly periods: mongo.Collection<OperatorPeriod & { _id: string }>
    private readonly statements: mongo.Collection<OperatorStatement & { _id: string; transferId?: string }>
    private readonly preferences: mongo.Collection<OperatorPayoutPreference & { _id: string; managerId: string }>
    private readonly transfers: mongo.Collection<OperatorTransfer & { _id: string; outcome?: Exclude<OperatorTransferOutcome, { status: 'pending' }> }>
    private readonly payouts: mongo.Collection<{ _id: string; managerId: string; currency: string; minorUnits: string; at: Date }>
    private readonly locks: mongo.Collection<{ _id: string; revision: number }>

    constructor(private readonly connection: Connection) {
        const db = connection.db
        if (!db) throw new Error('Operator statements require a connected Mongo database')
        this.periods = db.collection('federation_periods')
        this.statements = db.collection('federation_statements')
        this.preferences = db.collection('federation_payout_preferences')
        this.transfers = db.collection('federation_automatic_transfers')
        this.payouts = db.collection('federation_manual_payouts')
        this.locks = db.collection('federation_settlement_locks')
    }

    private async transact<T>(key: string, work: (session: mongo.ClientSession) => Promise<T>): Promise<T> {
        const locked = async (session: mongo.ClientSession) => {
            await this.locks.updateOne({ _id: key }, { $inc: { revision: 1 } }, { upsert: true, session })
            return work(session)
        }
        const outer = adminTransaction.getStore()
        if (outer) return locked(outer)
        const session = await this.connection.startSession()
        try {
            return await session.withTransaction(() => locked(session))
        } finally {
            await session.endSession()
        }
    }

    private operatorCurrency(managerId: string, currency: string): string {
        return JSON.stringify([managerId, currency])
    }

    async getPreference(managerId: string, currency: string): Promise<OperatorPayoutPreference | undefined> {
        const value = await this.preferences.findOne({ _id: this.operatorCurrency(managerId, currency) })
        if (!value) return undefined
        const { _id, managerId: owner, ...preference } = value
        return preference
    }

    async setPreference(managerId: string, preference: OperatorPayoutPreference): Promise<void> {
        if (!managerId || !/^[A-Z][A-Z0-9]{2,9}$/.test(preference.currency) ||
            !['manual', 'automatic'].includes(preference.method) ||
            (preference.method === 'automatic' && (!preference.provider || !preference.recipient || !/^[A-Za-z0-9._:-]{1,128}$/.test(preference.recipient) ||
                !Number.isSafeInteger(preference.capMinorUnits) || preference.capMinorUnits! < 1))) {
            throw new RangeError('Invalid payout preference')
        }
        const _id = this.operatorCurrency(managerId, preference.currency)
        await this.transact(_id, async session => {
            const fields: OperatorPayoutPreference = preference.method === 'manual'
                ? { currency: preference.currency, method: 'manual' } : preference
            await this.preferences.replaceOne({ _id }, { managerId, ...fields }, { upsert: true, session })
        })
    }

    async automaticCandidates(provider: string): Promise<Array<{ managerId: string; currency: string }>> {
        const [pending, preferences] = await Promise.all([
            this.transfers.find({ provider, outcome: { $exists: false } }).project<{ managerId: string; currency: string }>({ managerId: 1, currency: 1 }).toArray(),
            this.preferences.find({ provider, method: 'automatic' }).project<{ managerId: string; currency: string }>({ managerId: 1, currency: 1 }).toArray(),
        ])
        return [...new Map([...pending, ...preferences].map(item => [this.operatorCurrency(item.managerId, item.currency), item])).values()]
    }

    async reserveTransfer(managerId: string, currency: string, provider: string, allowed?: (transfer: OperatorTransfer) => boolean): Promise<OperatorTransfer | undefined> {
        const key = this.operatorCurrency(managerId, currency)
        return this.transact(key, async session => {
            const existing = await this.transfers.findOne({ managerId, currency, outcome: { $exists: false } }, { session })
            if (existing) {
                if (existing.provider !== provider) throw new Error('Pending transfer requires its original provider')
                const { _id, outcome, ...transfer } = existing
                return transfer
            }
            const preference = await this.preferences.findOne({ _id: key }, { session })
            if (preference?.method !== 'automatic' || preference.provider !== provider || !preference.recipient || !preference.capMinorUnits) return undefined
            const approved = await this.statements.find({ operatorManagerId: managerId, state: 'approved', currency }, { session }).toArray()
            const { amount, minimum } = this.balanceOf(approved)
            if (amount === 0n || amount < BigInt(minimum) || amount > BigInt(preference.capMinorUnits)) return undefined
            const id = randomUUID()
            const transfer: OperatorTransfer = {
                id, managerId, currency, provider, recipient: preference.recipient, minorUnits: amount.toString(),
                reservedAt: new Date(), ...(preference.route && { route: preference.route }),
            }
            if (allowed && !allowed(transfer)) return undefined
            await this.transfers.insertOne({ _id: id, ...transfer }, { session })
            await this.statements.updateMany(
                { _id: { $in: approved.map(item => item._id) }, state: 'approved' },
                { $set: { state: 'processing', transferId: id } }, { session },
            )
            return transfer
        })
    }

    async rememberTransferReference(id: string, reference: string): Promise<void> {
        if (!/^[A-Za-z0-9._:/-]{1,120}$/.test(reference)) throw new Error('Invalid automatic transfer reference')
        const result = await this.transfers.updateOne(
            { _id: id, outcome: { $exists: false }, $or: [{ providerReference: { $exists: false } }, { providerReference: reference }] },
            { $set: { providerReference: reference } },
        )
        if (!result.matchedCount) throw new Error('Cannot bind payout reference')
    }

    async finishTransfer(id: string, outcome: Exclude<OperatorTransferOutcome, { status: 'pending' }>): Promise<void> {
        const transfer = await this.transfers.findOne({ _id: id })
        if (!transfer) throw new Error('Unknown automatic transfer')
        if (outcome.status === 'paid' && !/^[A-Za-z0-9._:/-]{1,120}$/.test(outcome.reference)) {
            throw new Error('Invalid automatic transfer reference')
        }
        await this.transact(this.operatorCurrency(transfer.managerId, transfer.currency), async session => {
            const current = await this.transfers.findOne({ _id: id }, { session })
            if (outcome.status === 'paid' && current?.providerReference && outcome.reference !== current.providerReference) {
                throw new Error('Payout reference changed')
            }
            const result = await this.transfers.updateOne({ _id: id, outcome: { $exists: false } }, { $set: { outcome } }, { session })
            if (result.modifiedCount === 0) return
            const fields = outcome.status === 'paid'
                ? { state: 'paid', payoutReference: outcome.reference } as const
                : { state: 'approved' } as const
            await this.statements.updateMany(
                { transferId: id, state: 'processing' }, { $set: fields, $unset: { transferId: '' } }, { session },
            )
            if (outcome.status === 'rejected') {
                // A definite rejection requires the operator to opt in again before another transfer.
                await this.preferences.replaceOne(
                    { _id: this.operatorCurrency(transfer.managerId, transfer.currency), method: 'automatic', provider: transfer.provider, recipient: transfer.recipient,
                        route: transfer.route ?? { $exists: false } },
                    { managerId: transfer.managerId, currency: transfer.currency, method: 'manual' },
                    { session },
                )
            }
        })
    }

    async closePeriod(period: OperatorPeriod): Promise<boolean> {
        return this.transact('periods', async session => {
            const _id = period.id
            const existing = await this.periods.findOne({ _id }, { session })
            if (existing) {
                if (!isDeepStrictEqual(existing, { ...period, _id })) throw new Error('Settlement period already has different terms')
                return false
            }
            if (await this.periods.findOne({ startsAt: { $lt: period.endsAt }, endsAt: { $gt: period.startsAt } }, { session })) {
                throw new Error('Settlement period overlaps a closed period')
            }
            await this.periods.insertOne({ ...period, _id }, { session })
            if (period.allocations.length) {
                await this.statements.insertMany(period.allocations.map(item => ({
                    _id: JSON.stringify([period.id, item.operatorManagerId]),
                    periodId: period.id, operatorManagerId: item.operatorManagerId,
                    currency: period.currency, minorUnits: item.minorUnits, minimumPayoutMinorUnits: period.minimumPayoutMinorUnits, state: 'draft',
                })), { session })
            }
            return true
        })
    }

    async listForOperator(managerId: string, periodId?: string): Promise<OperatorStatement[]> {
        if (periodId !== undefined) {
            const statement = await this.statements.findOne({ _id: JSON.stringify([periodId, managerId]) })
            return statement ? [statement] : []
        }
        return this.statements.find({ operatorManagerId: managerId }).sort({ periodId: -1 }).limit(24).toArray()
    }

    async drafts(): Promise<OperatorStatement[]> {
        return this.statements.find({ state: 'draft' }).sort({ periodId: 1 }).limit(50).toArray()
    }

    async approve(periodId: string, managerId: string): Promise<boolean> {
        const result = await this.statements.updateOne(
            { _id: JSON.stringify([periodId, managerId]), state: 'draft' },
            { $set: { state: 'approved' } }, { session: adminTransaction.getStore() },
        )
        return result.modifiedCount > 0
    }

    private balanceOf(statements: readonly OperatorStatement[]) {
        const amount = statements.reduce((sum, item) => sum + BigInt(item.minorUnits), 0n)
        const minimum = statements.reduce((max, item) => Math.max(max, item.minimumPayoutMinorUnits), 0)
        return { amount, minimum }
    }

    async payoutBalance(managerId: string, currency: string): Promise<{ minorUnits: string; minimum: number }> {
        const statements = await this.statements.find({ operatorManagerId: managerId, state: 'approved', currency }).toArray()
        const { amount, minimum } = this.balanceOf(statements)
        return { minorUnits: amount.toString(), minimum }
    }

    async recordManualPayout(managerId: string, currency: string, reference: string, expectedMinorUnits: string): Promise<string | undefined> {
        return this.transact(JSON.stringify([managerId, currency]), async session => {
            const previous = await this.payouts.findOne({ _id: reference }, { session })
            if (previous) {
                if (previous.managerId !== managerId || previous.currency !== currency || previous.minorUnits !== expectedMinorUnits) throw new Error('Payout reference is already used')
                return previous.minorUnits
            }
            const approved = await this.statements.find({ operatorManagerId: managerId, state: 'approved', currency }, { session }).toArray()
            const { amount, minimum } = this.balanceOf(approved)
            if (amount === 0n || amount < BigInt(minimum) || amount.toString() !== expectedMinorUnits) return undefined
            await this.payouts.insertOne({ _id: reference, managerId, currency, minorUnits: amount.toString(), at: new Date() }, { session })
            await this.statements.updateMany(
                { _id: { $in: approved.map(item => item._id) }, state: 'approved' },
                { $set: { state: 'paid', payoutReference: reference } }, { session },
            )
            return amount.toString()
        })
    }
}
