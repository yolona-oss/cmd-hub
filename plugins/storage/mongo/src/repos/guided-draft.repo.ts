import { model, Schema } from 'mongoose'
import type { GuidedDraft, IGuidedDraftRepo } from '@cmd-hub/common'

interface GuidedDraftDoc {
    scope: string
    accountId: string
    command: string
    answers: Array<{ path: string; value: string }>
    expiresAt: Date
}

const schema = new Schema<GuidedDraftDoc>({
    scope: { type: String, required: true },
    accountId: { type: String, required: true },
    command: { type: String, required: true },
    answers: [{ _id: false, path: String, value: String }],
    expiresAt: { type: Date, required: true },
})
schema.index({ scope: 1, accountId: 1 }, { unique: true })
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })

export const GuidedDraftModel = model<GuidedDraftDoc>('guided_drafts', schema)

export class MongoGuidedDraftRepo implements IGuidedDraftRepo {
    async load(scope: string, accountId: string): Promise<GuidedDraft | null> {
        const doc = await GuidedDraftModel.findOne({ scope, accountId, expiresAt: { $gt: new Date() } }).lean()
        return doc && {
            command: doc.command,
            answers: doc.answers.map(({ path, value }) => [path, value]),
            expiresAt: doc.expiresAt.getTime(),
        }
    }

    async save(scope: string, accountId: string, draft: GuidedDraft): Promise<void> {
        await GuidedDraftModel.updateOne({ scope, accountId }, {
            $set: {
                command: draft.command,
                answers: draft.answers.map(([path, value]) => ({ path, value })),
                expiresAt: new Date(draft.expiresAt),
            },
        }, { upsert: true })
    }

    async clear(scope: string, accountId: string): Promise<void> {
        await GuidedDraftModel.deleteOne({ scope, accountId })
    }
}
