import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import mongoose from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { assertIdentityMigrationComplete, migrateTelegramIdentity } from '../0002-telegram-identity'
import { ManagerModel } from '../../models/manager.model'
import { AccountModel } from '../../models/account/account.model'
import { AccountModuleModel } from '../../models/account/account-module.model'
import { AccountSessionModel } from '../../models/account/account-session.model'
import { CmdAliasModel } from '../../models/cmd-alias.model'
import { UserConfigModel } from '../../models/user-config.model'
import { MsgHistoryModel } from '../../models/messages-history.model'
import { PendingDeleteModel } from '../../models/pending-delete.model'

const oid = () => new mongoose.Types.ObjectId()
const collection = (name: string) => mongoose.connection.db!.collection(name)

// Raw v1 records from the schema at 9b7906b. Creating them through v2 models
// would inject new identity defaults and bypass the migration.
async function seedV1() {
    const managers = collection(ManagerModel.collection.name)
    await managers.createIndex({ name: 1 }, { unique: true })
    await managers.createIndex({ userId: 1 }, { unique: true })
    const invitation = collection('invitation_links')
    await invitation.createIndex({ token: 1 }, { unique: true })
    await invitation.insertOne({ token: 'fixture', createdBy: 1, usedBy: 314159265, used: true, expiresAt: null })
    const rows = [
        { name: 'Telegram', userId: 8123456789, kind: 'telegram' },
        { name: 'admin', userId: 1, kind: 'web-only' },
        { name: 'Invite', userId: 314159265, kind: 'web-only' },
        { name: 'CLI', userId: -100500, kind: 'local-cli' },
    ] as const
    return Promise.all(rows.map(async ({ name, userId, kind }) => {
        const manager = oid(), account = oid(), moduleId = oid(), session = oid()
        const telegram = kind === 'telegram'
        await managers.insertOne({
            _id: manager, name, userId, account: telegram ? null : account, isAdmin: userId === 1,
            useGreeting: false, messageWidth: 68, passwordHash: 'synthetic-only',
        })
        await collection(AccountModel.collection.name).insertOne({ _id: account, owner_id: manager, module_ids: [moduleId] })
        await collection(AccountModuleModel.collection.name).insertOne({
            _id: moduleId, account_id: account, name: 'report', data: { region: 'west' }, session_ids: [session],
        })
        const now = Date.now()
        await collection(AccountSessionModel.collection.name).insertOne({
            _id: session, name: 'saved', createTime: now, expirity: 86400000, initialExpirity: 86400000,
            incrementalExpirity: true, data: { args: { limit: 12 } },
        })
        await collection(CmdAliasModel.collection.name).insertOne({ owner_id: manager, alias: 'r', command: 'report' })
        await collection(UserConfigModel.collection.name).insertOne({ userId: String(userId), module: 'report', data: { rows: 8 } })
        await collection(MsgHistoryModel.collection.name).insertOne({ userId, chatId: userId, text: '/report', timestamp: new Date(now) })
        await collection(PendingDeleteModel.collection.name).insertOne({
            userId: manager.toHexString(), messageId: '44', type: 'text', createdAt: now, deleteAfter: now + 10000,
        })
        return { manager, account, moduleId, session, kind, userId }
    }))
}

async function inventory() {
    const collections = await mongoose.connection.db!.listCollections({}, { nameOnly: true }).toArray()
    return Promise.all(collections.map(({ name }) => name).sort().map(async name => ({
        name, indexes: await collection(name).indexes(), rows: await collection(name).find().sort({ _id: 1 }).toArray(),
    })))
}

it('rehearses a v1 upgrade and restores the stopped database with its original documents and indexes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cmd-hub-upgrade-'))
    const live = join(root, 'live'), backup = join(root, 'backup')
    let mongo: MongoMemoryServer | undefined
    async function open(dbPath: string) {
        mongo = await MongoMemoryServer.create({ instance: { dbPath } })
        await mongoose.connect(mongo.getUri('rehearsal'), { autoIndex: false, autoCreate: false })
    }
    async function stop() {
        await mongoose.disconnect()
        await mongo?.stop({ doCleanup: false })
        mongo = undefined
    }
    try {
        await mkdir(live)
        await open(live)
        const rows = await seedV1()
        const [telegram, admin, invited, cli] = rows
        const original = await inventory()
        await stop()
        await cp(live, backup, { recursive: true })
        await open(live)
        const classify = Object.fromEntries(rows.map(row => [row.manager.toHexString(), row.kind]))
        const plan = await migrateTelegramIdentity({ classify })
        expect(plan.issues).toEqual([])
        expect(plan.removesInvitations).toBe(true)
        expect(plan.accounts.filter(item => item.sessionsToDelete === 1)).toHaveLength(2)
        await expect(migrateTelegramIdentity({ apply: true })).rejects.toThrow('requires classification')
        expect(await inventory()).toEqual(original)

        const modules = collection(AccountModuleModel.collection.name)
        await modules.updateOne({ _id: invited.moduleId }, { $set: { session_ids: [invited.session, telegram.session] } })
        await expect(migrateTelegramIdentity({ apply: true, classify })).rejects.toThrow('shares saved sessions')
        await modules.updateOne({ _id: invited.moduleId }, { $set: { session_ids: [invited.session] } })
        await migrateTelegramIdentity({ apply: true, classify })
        await assertIdentityMigrationComplete()
        const upgraded = await inventory()
        await migrateTelegramIdentity({ apply: true, classify })
        expect(await inventory()).toEqual(upgraded)
        expect(await ManagerModel.findById(telegram.manager).lean()).toMatchObject({
            account: telegram.account, messageWidth: 68, useGreeting: false,
            identities: [{ kind: 'telegram', externalId: String(telegram.userId) }],
        })
        expect(await ManagerModel.findById(cli.manager).lean()).toMatchObject({ identities: [], status: 'active' })
        expect(await ManagerModel.countDocuments({ _id: { $in: [admin.manager, invited.manager] } })).toBe(0)
        expect(await collection(ManagerModel.collection.name).countDocuments({ passwordHash: { $exists: true } })).toBe(0)
        for (const { name, rows: documents } of original) {
            if (name === 'invitation_links' || name === ManagerModel.collection.name) continue
            const retained = documents.filter(doc => [telegram, cli].some(row =>
                row.manager.equals(doc.owner_id) || row.account.equals(doc.account_id) || row.session.equals(doc._id) ||
                doc.userId === row.manager.toHexString() || String(doc.userId) === String(row.userId)))
            expect(retained).toHaveLength(2)
            expect(upgraded.find(item => item.name === name)?.rows).toEqual(retained)
        }
        await stop()
        await open(backup)
        expect(await inventory()).toEqual(original)
        await expect(assertIdentityMigrationComplete()).rejects.toThrow('Legacy identity data')
        await migrateTelegramIdentity({ apply: true, classify })
        await assertIdentityMigrationComplete()
    } finally {
        await stop()
        await rm(root, { recursive: true, force: true })
    }
}, 120_000)
