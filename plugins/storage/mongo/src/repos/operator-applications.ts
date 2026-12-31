import type { OperatorApplication, OperatorApplications } from '@cmd-hub/common'
import type { Connection, mongo } from 'mongoose'
import { adminTransaction } from '../admin-transaction'

export class MongoOperatorApplications implements OperatorApplications {
    private readonly applications: mongo.Collection<OperatorApplication & { _id: string }>

    constructor(connection: Connection) {
        if (!connection.db) throw new Error('Operator applications require a connected Mongo database')
        this.applications = connection.db.collection('operator_applications')
    }

    async submit(managerId: string, note: string): Promise<boolean> {
        if (!managerId || !note.trim() || note.length > 500) throw new RangeError('Invalid operator application')
        try {
            await this.applications.insertOne({
                _id: managerId, managerId, note: note.trim(), state: 'pending', submittedAt: new Date(),
            })
            return true
        } catch (error) {
            if ((error as { code?: number }).code === 11000) return false
            throw error
        }
    }

    async pending(): Promise<OperatorApplication[]> {
        return this.applications.find({ state: 'pending' }).sort({ submittedAt: 1 }).limit(50).toArray()
    }

    async review(managerId: string, state: 'approved' | 'rejected'): Promise<boolean> {
        const updated = await this.applications.updateOne(
            { _id: managerId, state: 'pending' }, { $set: { state, reviewedAt: new Date() } },
            { session: adminTransaction.getStore() },
        )
        return updated.modifiedCount > 0
    }
}
