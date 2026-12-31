import type { AdminAudit, AdminAuditRecord } from '@cmd-hub/common'
import type { Connection, mongo } from 'mongoose'
import { adminTransaction } from '../admin-transaction'

export class MongoAdminAudit implements AdminAudit {
    private readonly collection: mongo.Collection<AdminAuditRecord & { _id: string; expiresAt: Date }>

    private transactions = false

    constructor(private readonly connection: Connection, private readonly retentionDays: number) {
        if (!connection.db) throw new Error('Admin audit requires a connected Mongo database')
        this.collection = connection.db.collection('admin_audit')
    }

    async initialize(): Promise<void> {
        const topology = await this.connection.db!.admin().command({ hello: 1 })
        this.transactions = !!(topology.setName || topology.msg === 'isdbgrid') && topology.logicalSessionTimeoutMinutes != null
        await this.collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
    }

    async transaction<T>(work: () => Promise<T>): Promise<T> {
        if (!this.transactions) return work()
        const session = await this.connection.startSession()
        try {
            return await session.withTransaction(() => adminTransaction.run(session, work))
        } finally {
            await session.endSession()
        }
    }

    async append(entry: AdminAuditRecord): Promise<void> {
        await this.collection.insertOne({
            ...entry,
            _id: entry.id,
            expiresAt: new Date(entry.at.getTime() + this.retentionDays * 86400_000),
        }, { session: adminTransaction.getStore() })
    }
}
