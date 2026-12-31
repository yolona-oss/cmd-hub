import mongoose, { Schema, Document, type HydratedDocument } from 'mongoose'
import { DbModelsEnum } from './models-enum'
import type { AccountLocale, AccountStatus, TelegramIdentity } from '@cmd-hub/common'

/**
 * Mongoose-internal Manager document. Schema methods (message-history ops,
 * etc.) live on the handle wrapper in `repos/manager.repo.ts` instead of
 * being attached to the schema — keeps cross-document mongoose calls out of
 * the model and inside the impl-level handle code.
 */
export interface ManagerDoc extends Document {
    userId: number
    identities: TelegramIdentity[]
    status: AccountStatus
    locale: AccountLocale
    name: string
    online?: boolean
    useGreeting?: boolean
    account: mongoose.Types.ObjectId | null
    messageWidth?: number
}

export const ManagerSchema: Schema<ManagerDoc> = new Schema({
    userId: { type: Number, required: true, unique: true },
    name: { type: String, required: true },
    identities: {
        type: [new Schema<TelegramIdentity>({
            kind: { type: String, enum: ['telegram'], required: true },
            externalId: { type: String, required: true },
        }, { _id: false })],
        default: [],
    },
    status: { type: String, enum: ['active', 'banned'], default: 'active' },
    locale: { type: String, enum: ['en', 'ru'], default: 'en' },
    online: { type: Boolean, required: false, default: false },
    useGreeting: { type: Boolean, required: false, default: true },
    account: { type: Schema.Types.ObjectId, ref: DbModelsEnum.Accounts, default: null },
    messageWidth: { type: Number, required: false, default: undefined },
})

ManagerSchema.index({ 'identities.externalId': 1 }, { unique: true, sparse: true })

export const ManagerModel = mongoose.model<ManagerDoc>(DbModelsEnum.Managers, ManagerSchema)
export type ManagerHydrated = HydratedDocument<ManagerDoc>
