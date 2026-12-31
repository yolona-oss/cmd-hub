import { model, Schema } from 'mongoose'
import type { GuidedActivity, IGuidedActivityRepo } from '@cmd-hub/common'

const HISTORY_MS = 30 * 24 * 60 * 60 * 1000
type ActivityDoc = Omit<GuidedActivity, 'answers'> & {
    scope: string
    accountId: string
    answers: Array<{ path: string; value: string }>
    expiresAt?: Date
}

const schema = new Schema<ActivityDoc>({
    scope: { type: String, required: true },
    accountId: { type: String, required: true },
    id: { type: String, required: true },
    command: { type: String, required: true },
    kind: { type: String, required: true },
    answers: [{ _id: false, path: String, value: String }],
    createdAt: { type: Number, required: true },
    expiresAt: Date,
    name: String,
    outcome: String,
    contract: String,
    durationMs: Number,
})
schema.index({ scope: 1, accountId: 1, id: 1 }, { unique: true })
schema.index({ scope: 1, accountId: 1, kind: 1, createdAt: -1 })
schema.index({ scope: 1, accountId: 1, kind: 1, name: 1 }, {
    unique: true, partialFilterExpression: { kind: 'preset' },
})
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })

export const GuidedActivityModel = model<ActivityDoc>('guided_activity', schema)

function toActivity(doc: ActivityDoc): GuidedActivity {
    return {
        id: doc.id, command: doc.command, kind: doc.kind, createdAt: doc.createdAt,
        name: doc.name, outcome: doc.outcome,
        contract: doc.contract, durationMs: doc.durationMs,
        answers: doc.answers.map(({ path, value }) => [path, value]),
    }
}

function duplicate(error: unknown): boolean {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === 11000
}

export class MongoGuidedActivityRepo implements IGuidedActivityRepo {
    async list(scope: string, accountId: string, kind: GuidedActivity['kind'], limit: number): Promise<GuidedActivity[]> {
        const filter = kind === 'run' ? { expiresAt: { $gt: new Date() } } : {}
        const docs = await GuidedActivityModel.find({ scope, accountId, kind, ...filter })
            .sort({ createdAt: -1, id: 1 }).limit(limit).lean()
        return docs.map(toActivity)
    }

    async find(scope: string, accountId: string, id: string): Promise<GuidedActivity | null> {
        const doc = await GuidedActivityModel.findOne({
            scope, accountId, id, $or: [{ kind: 'preset' }, { expiresAt: { $gt: new Date() } }],
        }).lean()
        return doc && toActivity(doc)
    }

    async recordRun(scope: string, accountId: string, activity: GuidedActivity): Promise<void> {
        await GuidedActivityModel.create({
            ...activity, scope, accountId, kind: 'run', expiresAt: new Date(activity.createdAt + HISTORY_MS),
            answers: activity.answers.map(([path, value]) => ({ path, value })),
        })
    }

    async createPreset(scope: string, accountId: string, activity: GuidedActivity): Promise<boolean> {
        try {
            const result = await GuidedActivityModel.updateOne({ scope, accountId, name: activity.name, kind: 'preset' }, {
                $setOnInsert: {
                    ...activity, answers: activity.answers.map(([path, value]) => ({ path, value })),
                },
            }, { upsert: true })
            return result.upsertedCount === 1
        } catch (error) {
            if (duplicate(error)) return false
            throw error
        }
    }

    async replacePreset(scope: string, accountId: string, name: string, activity: GuidedActivity): Promise<boolean> {
        const result = await GuidedActivityModel.updateOne({ scope, accountId, name, kind: 'preset' }, {
            $set: { command: activity.command, answers: activity.answers.map(([path, value]) => ({ path, value })) },
        })
        return result.matchedCount === 1
    }

    async renamePreset(scope: string, accountId: string, id: string, name: string): Promise<boolean> {
        try {
            const result = await GuidedActivityModel.updateOne({ scope, accountId, id, kind: 'preset' }, { $set: { name } })
            return result.matchedCount === 1
        } catch (error) {
            if (duplicate(error)) return false
            throw error
        }
    }

    async removePreset(scope: string, accountId: string, id: string): Promise<void> {
        await GuidedActivityModel.deleteOne({ scope, accountId, id, kind: 'preset' })
    }

    async clearRuns(scope: string, accountId: string): Promise<void> {
        await GuidedActivityModel.deleteMany({ scope, accountId, kind: 'run' })
    }

    async popular(scope: string, limit: number): Promise<Array<{ command: string; count: number }>> {
        return GuidedActivityModel.aggregate([
            { $match: { scope, kind: 'run', outcome: 'success', expiresAt: { $gt: new Date() } } },
            { $group: { _id: '$command', count: { $sum: 1 } } },
            { $sort: { count: -1, _id: 1 } },
            { $limit: limit },
            { $project: { _id: 0, command: '$_id', count: 1 } },
        ])
    }
}
