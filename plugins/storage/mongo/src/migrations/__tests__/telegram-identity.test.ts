import mongoose from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { migrateTelegramIdentity, assertIdentityMigrationComplete } from '../0002-telegram-identity'
import { MongoManagerRepo } from '../../repos/manager.repo'
import { AccountModel } from '../../models/account/account.model'
import { ManagerModel } from '../../models/manager.model'

describe('Identity and Access identity migration', () => {
    let mongo: MongoMemoryServer
    beforeAll(async () => {
        mongo = await MongoMemoryServer.create()
        await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false })
    }, 120_000)

    afterAll(async () => {
        await mongoose.disconnect()
        await mongo?.stop()
    })

    it('requires classifications, removes web-only data, and preserves a Telegram account across repeat runs', async () => {
        const db = mongoose.connection.db!
        const managers = db.collection(ManagerModel.collection.collectionName)
        const accounts = db.collection(AccountModel.collection.collectionName)
        const telegram = new mongoose.Types.ObjectId()
        const web = new mongoose.Types.ObjectId()
        const telegramAccount = new mongoose.Types.ObjectId()
        const webAccount = new mongoose.Types.ObjectId()
        await managers.insertMany([
            { _id: telegram, userId: 123, name: 'Telegram', isAdmin: true, account: null },
            { _id: web, userId: 456, name: 'Web', passwordHash: 'legacy', account: webAccount },
        ])
        await managers.createIndex({ name: 1 }, { unique: true })
        await accounts.insertMany([
            { _id: telegramAccount, owner_id: telegram, module_ids: [] },
            { _id: webAccount, owner_id: web, module_ids: [] },
        ])
        await db.createCollection('invitation_links')

        await expect(assertIdentityMigrationComplete()).rejects.toThrow('Legacy identity data')
        await expect(migrateTelegramIdentity({ apply: true })).rejects.toThrow('requires classification')
        const classify = { [telegram.toHexString()]: 'telegram', [web.toHexString()]: 'web-only' } as const
        expect((await migrateTelegramIdentity({ classify })).applied).toBe(false)
        expect(await managers.countDocuments()).toBe(2)

        await migrateTelegramIdentity({ classify, apply: true })
        await migrateTelegramIdentity({ classify, apply: true })
        await expect(assertIdentityMigrationComplete()).resolves.toBeUndefined()
        expect(await managers.findOne({ _id: web })).toBeNull()
        expect(await accounts.findOne({ _id: webAccount })).toBeNull()
        expect(await managers.findOne({ _id: telegram })).not.toHaveProperty('isAdmin')
        const repo = new MongoManagerRepo()
        expect(await repo.findByTelegramId('123')).toMatchObject({
            id: telegram.toHexString(), accountId: telegramAccount.toHexString(), status: 'active',
        })
        expect(await repo.findByTelegramId('456')).toBeNull()
    })

    it('creates one manager and one account for concurrent verified signups', async () => {
        await Promise.all([ManagerModel.createIndexes(), AccountModel.createIndexes()])
        const repo = new MongoManagerRepo()
        const records = await Promise.all(Array.from({ length: 10 }, () =>
            repo.signupWithTelegram({ externalId: '7223', name: 'Shared display name' }),
        ))
        const [record] = records
        expect(record.accountId).toBeTruthy()
        expect(new Set(records.map(manager => manager.id))).toEqual(new Set([record.id]))
        expect(new Set(records.map(manager => manager.accountId))).toEqual(new Set([record.accountId]))
        expect(await AccountModel.countDocuments({ owner_id: record.id })).toBe(1)
        await expect(repo.signupWithTelegram({ externalId: '7224', name: 'Shared display name' })).resolves.toMatchObject({
            identities: [{ kind: 'telegram', externalId: '7224' }],
        })
    })
})
