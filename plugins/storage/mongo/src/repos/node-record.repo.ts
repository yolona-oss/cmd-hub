import type { INodeRecordRepo, NodeRecord, NodeState } from '@cmd-hub/common'
import { adminTransaction } from '../admin-transaction'
import { NodeRecordModel } from '../models/node-record.model'

export class MongoNodeRecordRepo implements INodeRecordRepo {
    async create(record: NodeRecord): Promise<void> {
        await NodeRecordModel.create(record)
    }

    async findById(nodeId: string): Promise<NodeRecord | null> {
        return NodeRecordModel.findOne({ nodeId }).session(adminTransaction.getStore() ?? null).lean<NodeRecord | null>()
    }

    async list(): Promise<NodeRecord[]> {
        return NodeRecordModel.find({}).lean<NodeRecord[]>()
    }

    async listByOperator(managerId: string): Promise<NodeRecord[]> {
        return NodeRecordModel.find({ operatorManagerId: managerId }).lean<NodeRecord[]>()
    }

    async setAllowedCommands(nodeId: string, commands?: readonly string[]): Promise<boolean> {
        const update = commands ? { $set: { allowedCommands: commands } } : { $unset: { allowedCommands: 1 } }
        const result = await NodeRecordModel.updateOne({ nodeId }, update, { session: adminTransaction.getStore() })
        return result.matchedCount > 0
    }

    async setState(
        nodeId: string,
        state: NodeState,
        options: { onlyIfState?: NodeState } = {},
    ): Promise<number> {
        const filter: Record<string, unknown> = { nodeId }
        if (options.onlyIfState) filter.state = options.onlyIfState
        const res = await NodeRecordModel.updateOne(filter, { $set: { state } }, { session: adminTransaction.getStore() })
        return res.modifiedCount ?? 0
    }

    async markRegistered(
        nodeId: string,
        patch: { registeredAt: number; lastSeen: number; manifestSnapshotId: string },
    ): Promise<NodeRecord | null> {
        const doc = await NodeRecordModel.findOneAndUpdate(
            { nodeId },
            { $set: patch },
            { new: true },
        ).lean<NodeRecord | null>()
        return doc ?? null
    }

    async touchLastSeen(nodeId: string, ts: number): Promise<void> {
        await NodeRecordModel.updateOne({ nodeId }, { $set: { lastSeen: ts } })
    }

    async deleteById(nodeId: string): Promise<void> {
        await NodeRecordModel.deleteOne({ nodeId })
    }
}
