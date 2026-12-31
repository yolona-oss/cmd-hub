import type {
    IManagerRepo,
    IManagerHandle,
    ManagerRecord,
    ManagerUpdate,
    CreateManagerInput,
    TelegramSignupInput,
} from '@cmd-hub/common'
import { telegramExternalId } from '@cmd-hub/common'
import { ManagerModel, type ManagerHydrated } from '../models/manager.model'
import { adminTransaction } from '../admin-transaction'
import { AccountModel } from '../models/account/account.model'
import { MongoManagerHandle, managerDocToRecord } from './manager-handle'

export class MongoManagerRepo implements IManagerRepo {
    async findById(id: string): Promise<ManagerRecord | null> {
        const doc = await ManagerModel.findById(id).session(adminTransaction.getStore() ?? null)
        return doc ? managerDocToRecord(doc) : null
    }

    async findByUserId(userId: number | string): Promise<ManagerRecord | null> {
        const doc = await ManagerModel.findOne({ userId: typeof userId === 'string' ? Number(userId) : userId })
        return doc ? managerDocToRecord(doc) : null
    }

    async findByTelegramId(externalId: string): Promise<ManagerRecord | null> {
        const id = telegramExternalId(externalId)
        if (!id) return null
        const doc = await ManagerModel.findOne({ 'identities.externalId': id })
        return doc ? managerDocToRecord(doc) : null
    }

    async signupWithTelegram(input: TelegramSignupInput): Promise<ManagerRecord> {
        const externalId = telegramExternalId(input.externalId)
        if (!externalId) throw new Error('Invalid Telegram user ID')
        return this.upsertWithAccount(
            { 'identities.externalId': externalId },
            {
                userId: Number(externalId),
                name: input.name,
                identities: [{ kind: 'telegram', externalId }],
                locale: input.locale ?? 'en',
            },
        )
    }

    async list(): Promise<ManagerRecord[]> {
        const docs = await ManagerModel.find().session(adminTransaction.getStore() ?? null)
        return docs.map(managerDocToRecord)
    }

    async createWithAccount(input: CreateManagerInput): Promise<ManagerRecord> {
        return this.upsertWithAccount({ userId: input.userId }, input)
    }

    private async upsertWithAccount(
        lookup: { userId: number } | { 'identities.externalId': string },
        fields: Partial<ManagerHydrated>,
    ): Promise<ManagerRecord> {
        // A retry can complete signup after any of these writes.
        const manager = await ManagerModel.findOneAndUpdate(lookup, {
            $setOnInsert: fields,
        }, { upsert: true, new: true, runValidators: true }).catch(async (error: unknown) => {
            if ((error as { code?: number }).code !== 11000) throw error
            const existing = await ManagerModel.findOne(lookup)
            if (!existing) throw error
            return existing
        })
        if (manager.account) return managerDocToRecord(manager)

        const owner = { owner_id: manager._id }
        const account = await AccountModel.findOneAndUpdate(owner, {
            $setOnInsert: { module_ids: [] },
        }, { upsert: true, new: true }).catch(async (error: unknown) => {
            if ((error as { code?: number }).code !== 11000) throw error
            const existing = await AccountModel.findOne(owner)
            if (!existing) throw error
            return existing
        })
        await ManagerModel.updateOne({ _id: manager._id, account: null }, { $set: { account: account._id } })
        manager.account = account._id
        return managerDocToRecord(manager)
    }

    async updateById(id: string, patch: ManagerUpdate): Promise<void> {
        const $set: Record<string, unknown> = {}
        if (patch.name !== undefined)         $set.name = patch.name
        if (patch.status !== undefined)       $set.status = patch.status
        if (patch.locale !== undefined)       $set.locale = patch.locale
        if (patch.online !== undefined)       $set.online = patch.online
        if (patch.useGreeting !== undefined)  $set.useGreeting = patch.useGreeting
        if (patch.messageWidth !== undefined) $set.messageWidth = patch.messageWidth
        if (Object.keys($set).length === 0) return
        await ManagerModel.updateOne({ _id: id }, { $set }, { runValidators: true, session: adminTransaction.getStore() })
    }

    async setAllOffline(): Promise<void> {
        await ManagerModel.updateMany({ online: true }, { online: false })
    }

    async handleById(id: string): Promise<IManagerHandle | null> {
        const doc = await ManagerModel.findById(id)
        return doc ? new MongoManagerHandle(doc) : null
    }

    async handleByUserId(userId: number | string): Promise<IManagerHandle | null> {
        const numericId = typeof userId === 'string' ? Number(userId) : userId
        const doc = await ManagerModel.findOne({ userId: numericId })
        return doc ? new MongoManagerHandle(doc) : null
    }

    /** Internal helper used by `MongoServiceStore` — saves a redundant lookup
     *  when the caller already has the hydrated doc. */
    static toHandle(doc: ManagerHydrated): IManagerHandle {
        return new MongoManagerHandle(doc)
    }
}
