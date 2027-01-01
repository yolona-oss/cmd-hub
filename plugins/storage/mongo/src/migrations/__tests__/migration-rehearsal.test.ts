import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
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
import { MongoManagerRepo } from '../../repos/manager.repo'
import { MongoServiceStore } from '../../repos/service-store'

const oid = () => new mongoose.Types.ObjectId()
const collection = (name: string) => mongoose.connection.db!.collection(name)

// Raw v1 records from the schema at 9b7906b. Creating them through v2.0.0 models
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
        { name: 'Linked', userId: 8123456790, kind: 'telegram' },
    ] as const
    return Promise.all(rows.map(async ({ name, userId, kind }) => {
        const manager = oid(), account = oid(), moduleId = oid(), session = oid()
        const accountLink = name === 'Telegram' ? null : account
        await managers.insertOne({
            _id: manager, name, userId, account: accountLink, isAdmin: userId === 1,
            useGreeting: false, messageWidth: 68, passwordHash: 'synthetic-only',
        })
        await collection(AccountModel.collection.name).insertOne({ _id: account, owner_id: manager, module_ids: [moduleId] })
        await collection(AccountModuleModel.collection.name).insertOne({
            _id: moduleId, account_id: account, name: 'report', data: { region: 'west', label: name }, session_ids: [session],
        })
        const now = Date.now()
        await collection(AccountSessionModel.collection.name).insertOne({
            _id: session, name: 'saved', createTime: now, expirity: 86400000, initialExpirity: 86400000,
            incrementalExpirity: true, data: { args: { limit: 12, label: name } },
        })
        await collection(CmdAliasModel.collection.name).insertOne({ owner_id: manager, alias: 'r', command: 'report' })
        await collection(UserConfigModel.collection.name).insertOne({ userId: String(userId), module: 'report', data: { rows: 8 } })
        await collection(MsgHistoryModel.collection.name).insertOne({ userId, chatId: userId, text: '/report', timestamp: new Date(now) })
        await collection(PendingDeleteModel.collection.name).insertOne({
            userId: manager.toHexString(), messageId: '44', type: 'text', createdAt: now, deleteAfter: now + 10000,
        })
        return { manager, account, accountLink, moduleId, session, kind, userId, name }
    }))
}

async function inventory() {
    const collections = await mongoose.connection.db!.listCollections({}, { nameOnly: true }).toArray()
    return Promise.all(collections.map(({ name }) => name).sort().map(async name => ({
        name, indexes: await collection(name).indexes(), rows: await collection(name).find().sort({ _id: 1 }).toArray(),
    })))
}

// A shallow CI checkout still runs both restores. With a trusted v1 build,
// load its schemas in a separate process to avoid sharing Mongoose models.
async function checkV1(uri: string, rows: Awaited<ReturnType<typeof seedV1>>) {
    const v1 = process.env.CMD_HUB_V1_MONGO_PACKAGE
    if (!v1) return
    await promisify(execFile)(process.execPath, [
        join(__dirname, 'v1-restore.cjs'), resolve(v1), uri, JSON.stringify(rows),
    ], { timeout: 20_000 })
}

it('rehearses a v1 upgrade and restores the stopped database with its original documents and indexes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cmd-hub-upgrade-'))
    const live = join(root, 'live'), backup = join(root, 'backup')
    const upgrade = join(root, 'upgrade'), rollback = join(root, 'rollback')
    let mongo: MongoMemoryServer | undefined
    async function open(dbPath: string) {
        mongo = await MongoMemoryServer.create({ instance: { dbPath } })
        await mongoose.connect(mongo.getUri('rehearsal'), { autoIndex: false, autoCreate: false })
        return mongo.getUri('rehearsal')
    }
    async function stop() {
        await mongoose.disconnect()
        await mongo?.stop({ doCleanup: false })
        mongo = undefined
    }
    try {
        await mkdir(live)
        const liveUri = await open(live)
        const rows = await seedV1()
        const [telegram, admin, invited, cli, linked] = rows
        const retainedRows = [telegram, cli, linked]
        const original = await inventory()
        await checkV1(liveUri, rows)
        expect(await inventory()).toEqual(original)
        await stop()
        await cp(live, backup, { recursive: true })
        await cp(backup, upgrade, { recursive: true })
        await open(upgrade)
        expect(await inventory()).toEqual(original)
        expect((await migrateTelegramIdentity()).issues).toHaveLength(rows.length)
        const classify = Object.fromEntries(rows.map(row => [row.manager.toHexString(), row.kind]))
        const plan = await migrateTelegramIdentity({ classify })
        expect(plan.issues).toEqual([])
        expect(plan.removesInvitations).toBe(true)
        expect(plan.accounts.filter(item => item.sessionsToDelete === 1)).toHaveLength(2)
        await expect(migrateTelegramIdentity({ apply: true })).rejects.toThrow('requires classification')
        expect(await inventory()).toEqual(original)

        async function expectBlocked(reason: string) {
            const before = await inventory()
            expect((await migrateTelegramIdentity({ classify })).issues.some(issue => issue.includes(reason))).toBe(true)
            await expect(migrateTelegramIdentity({ apply: true, classify })).rejects.toThrow(reason)
            expect(await inventory()).toEqual(before)
        }
        const managers = collection(ManagerModel.collection.name)
        await managers.updateOne({ _id: telegram.manager }, { $set: { account: invited.account } })
        await expectBlocked('ambiguous account ownership')
        await managers.updateOne({ _id: telegram.manager }, { $set: { account: null } })

        const accounts = collection(AccountModel.collection.name)
        await accounts.updateOne({ _id: telegram.account }, { $set: { module_ids: [telegram.moduleId, invited.moduleId] } })
        await expectBlocked('shares service modules')
        await accounts.updateOne({ _id: telegram.account }, { $set: { module_ids: [telegram.moduleId] } })

        const modules = collection(AccountModuleModel.collection.name)
        await modules.updateOne({ _id: invited.moduleId }, { $set: { session_ids: [invited.session, telegram.session] } })
        await expectBlocked('shares saved sessions')
        await modules.updateOne({ _id: invited.moduleId }, { $set: { session_ids: [invited.session] } })
        expect(await inventory()).toEqual(original)
        await migrateTelegramIdentity({ apply: true, classify })
        await assertIdentityMigrationComplete()
        const upgraded = await inventory()
        expect(await migrateTelegramIdentity({ apply: true, classify })).toMatchObject({
            accounts: [], issues: [], removesInvitations: false, applied: true,
        })
        expect(await inventory()).toEqual(upgraded)
        const indexes = await managers.indexes()
        expect(indexes).toEqual(expect.arrayContaining([
            expect.objectContaining({ key: { userId: 1 }, unique: true }),
            expect.objectContaining({ key: { 'identities.externalId': 1 }, unique: true, sparse: true }),
        ]))
        expect(indexes.some(index => index.unique && index.key.name)).toBe(false)
        expect(await accounts.indexes()).toContainEqual(expect.objectContaining({ key: { owner_id: 1 }, unique: true }))
        expect(await managers.countDocuments()).toBe(retainedRows.length)
        expect(await ManagerModel.countDocuments({ _id: { $in: [admin.manager, invited.manager] } })).toBe(0)
        expect(await managers.countDocuments({ $or: [{ passwordHash: { $exists: true } }, { isAdmin: { $exists: true } }] })).toBe(0)
        const repo = new MongoManagerRepo()
        const store = new MongoServiceStore()
        for (const row of retainedRows) {
            const userId = String(row.userId)
            const record = await repo.findByUserId(userId)
            expect(record).toMatchObject({
                id: row.manager.toHexString(), accountId: row.account.toHexString(),
                status: 'active', locale: 'en', messageWidth: 68, useGreeting: false,
                identities: row.kind === 'telegram' ? [{ kind: 'telegram', externalId: userId }] : [],
            })
            expect(await repo.findByTelegramId(userId)).toEqual(row.kind === 'telegram' ? record : null)
            const service = await store.load({
                userId, serviceName: 'report', desiredSessionId: 'saved',
                defaultExpirityMs: 86400000, incrementalExpirity: true,
            })
            expect(service.accountLayer.data).toEqual({ region: 'west', label: row.name })
            expect(service.sessionLayer.data).toEqual({ args: { limit: 12, label: row.name } })
        }
        expect(await inventory()).toEqual(upgraded)
        for (const { name, rows: documents } of original) {
            if (name === 'invitation_links' || name === ManagerModel.collection.name) continue
            const retained = documents.filter(doc => retainedRows.some(row =>
                row.manager.equals(doc.owner_id) || row.account.equals(doc.account_id) || row.session.equals(doc._id) ||
                doc.userId === row.manager.toHexString() || String(doc.userId) === String(row.userId)))
            expect(retained).toHaveLength(retainedRows.length)
            expect(upgraded.find(item => item.name === name)?.rows).toEqual(retained)
        }
        await stop()
        const started = performance.now()
        await cp(backup, rollback, { recursive: true })
        const rollbackUri = await open(rollback)
        expect(await inventory()).toEqual(original)
        await expect(assertIdentityMigrationComplete()).rejects.toThrow('Legacy identity data')
        await checkV1(rollbackUri, rows)
        expect(await inventory()).toEqual(original)
        if (process.env.CMD_HUB_V1_MONGO_PACKAGE) {
            const count = (data: typeof original) => data.reduce((sum, item) => sum + item.rows.length, 0)
            console.log({ original: count(original), upgraded: count(upgraded), rollbackMs: Math.round(performance.now() - started) })
        }
        await migrateTelegramIdentity({ apply: true, classify })
        await assertIdentityMigrationComplete()
        expect(await inventory()).toEqual(upgraded)
    } finally {
        await stop()
        await rm(root, { recursive: true, force: true })
    }
}, 120_000)
