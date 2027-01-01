import { readFile } from 'node:fs/promises'
import mongoose from 'mongoose'
import { telegramExternalId } from '@cmd-hub/common'
import { MongooseStorageConnection } from '../connection'
import { AccountModel } from '../models/account/account.model'
import { AccountModuleModel } from '../models/account/account-module.model'
import { AccountSessionModel } from '../models/account/account-session.model'
import { CmdAliasModel } from '../models/cmd-alias.model'
import { ManagerModel } from '../models/manager.model'
import { MsgHistoryModel } from '../models/messages-history.model'
import { PendingDeleteModel } from '../models/pending-delete.model'
import { UserConfigModel } from '../models/user-config.model'
import { MongoManagerRepo } from '../repos/manager.repo'

const CLI_USER_ID = -100500
const legacy = { status: { $exists: false } } as const
const invitationCollection = 'invitation_links'

export type LegacyAccountKind = 'telegram' | 'web-only' | 'local-cli'
export type LegacyAccountClassification = Readonly<Record<string, LegacyAccountKind>>

interface MigrationOptions {
    classify?: LegacyAccountClassification
    apply?: boolean
}

async function legacyNameIndexes(): Promise<string[]> {
    const db = mongoose.connection.db!
    const name = ManagerModel.collection.collectionName
    if (!await db.listCollections({ name }, { nameOnly: true }).hasNext()) return []
    const indexes = await ManagerModel.collection.indexes()
    return indexes.flatMap(index =>
        index.unique && Object.keys(index.key).length === 1 && index.key.name === 1 && index.name
            ? [index.name] : [],
    )
}

async function hasInvitationCollection(): Promise<boolean> {
    return mongoose.connection.db!.listCollections({ name: invitationCollection }, { nameOnly: true }).hasNext()
}

export async function assertIdentityMigrationComplete(): Promise<void> {
    if (await ManagerModel.collection.findOne(legacy, { projection: { _id: 1 } })
        || (await legacyNameIndexes()).length || await hasInvitationCollection()) {
        throw new Error('Legacy identity data detected. Run the Telegram identity migration before starting cmd-hub.')
    }
}

/**
 * Run with v1 and v2.0.0 writers stopped. Mark a retained manager only after
 * repairing its account. Remove a web manager last so an interrupted cleanup
 * can reuse its ownership and legacy user ID on the next run.
 */
export async function migrateTelegramIdentity(options: MigrationOptions = {}) {
    const rows = await ManagerModel.collection.find(legacy, {
        projection: { _id: 1, userId: 1, account: 1 },
    }).toArray()
    const issues: string[] = []
    const records = await Promise.all(rows.map(async manager => {
        const id = manager._id.toHexString()
        const kind = options.classify?.[id]
        if (kind !== 'telegram' && kind !== 'local-cli' && kind !== 'web-only') {
            issues.push(`Manager ${id} requires classification`)
            return { manager, kind: undefined, accounts: [], modules: [], sessions: [] }
        }
        if (kind === 'telegram' && !telegramExternalId(manager.userId)
            || kind === 'local-cli' && manager.userId !== CLI_USER_ID
            || kind === 'web-only' && manager.userId === CLI_USER_ID) {
            issues.push(`Manager ${id} has an invalid legacy ID for ${kind}`)
        }
        const accounts = await AccountModel.find({ owner_id: manager._id }).select('_id').lean()
        const accountIds = accounts.map(account => account._id)
        if (accounts.length > 1 || (manager.account && await AccountModel.exists({
            _id: manager.account, owner_id: { $ne: manager._id },
        })) || (accountIds.length > 0 && await ManagerModel.exists({
            _id: { $ne: manager._id }, account: { $in: accountIds },
        }))) {
            issues.push(`Manager ${id} has ambiguous account ownership`)
        }

        const modules = kind === 'web-only' && accountIds.length
            ? await AccountModuleModel.find({ account_id: { $in: accountIds } }).select('_id session_ids').lean()
            : []
        const moduleIds = modules.map(module => module._id)
        if (moduleIds.length && await AccountModel.exists({
            _id: { $nin: accountIds }, module_ids: { $in: moduleIds },
        })) {
            issues.push(`Manager ${id} shares service modules with a different account`)
        }
        const sessions = [...new Set(modules.flatMap(module => module.session_ids.map(session => session.toHexString())))]
        if (sessions.length && await AccountModuleModel.exists({
            _id: { $nin: moduleIds }, session_ids: { $in: sessions },
        })) {
            issues.push(`Manager ${id} shares saved sessions with a different account`)
        }
        return { manager, kind, accounts: accountIds, modules: moduleIds, sessions }
    }))

    const result = {
        applied: false,
        accounts: records.map(({ manager, kind, modules, sessions }) => ({
            managerId: manager._id.toHexString(),
            legacyUserId: manager.userId,
            kind: kind ?? 'unclassified',
            modulesToDelete: modules.length,
            sessionsToDelete: sessions.length,
        })),
        issues,
        removesInvitations: await hasInvitationCollection(),
    }
    if (!options.apply) return result
    if (issues.length) throw new Error(`Identity migration blocked:\n${issues.sort().join('\n')}`)

    const repo = new MongoManagerRepo()
    await AccountModel.createIndexes()
    await ManagerModel.createIndexes()
    for (const { manager, kind, accounts, modules, sessions } of records) {
        const id = manager._id
        if (kind === 'web-only') {
            await AccountSessionModel.deleteMany({ _id: { $in: sessions } })
            await AccountModuleModel.deleteMany({ _id: { $in: modules } })
            await AccountModel.deleteMany({ _id: { $in: accounts }, owner_id: id })
            await CmdAliasModel.deleteMany({ owner_id: id })
            await UserConfigModel.deleteMany({ userId: { $in: [String(manager.userId), id.toHexString()] } })
            await PendingDeleteModel.deleteMany({ userId: { $in: [String(manager.userId), id.toHexString()] } })
            await MsgHistoryModel.deleteMany({ userId: manager.userId })
            await ManagerModel.collection.deleteOne({ _id: id })
            continue
        }

        if (!manager.account || !accounts.some(account => account.equals(manager.account))) {
            await ManagerModel.collection.updateOne({ _id: id }, { $set: { account: null } })
            const retained = await ManagerModel.findById(id).orFail()
            await repo.createWithAccount({ userId: retained.userId, name: retained.name })
        }
        await ManagerModel.collection.updateOne({ _id: id }, {
            $set: {
                identities: kind === 'telegram'
                    ? [{ kind: 'telegram', externalId: String(manager.userId) }]
                    : [],
                status: 'active',
                locale: 'en',
            },
            $unset: { isAdmin: '', passwordHash: '' },
        })
    }

    for (const index of await legacyNameIndexes()) await ManagerModel.collection.dropIndex(index)
    if (await hasInvitationCollection()) await mongoose.connection.db!.dropCollection(invitationCollection)
    return { ...result, applied: true }
}

async function main(): Promise<void> {
    const args = process.argv.slice(2)
    if (args.some(arg => arg.startsWith('--') && arg !== '--apply') || args.filter(arg => arg !== '--apply').length > 1) {
        throw new Error('Usage: set CMD_HUB_MIGRATION_MONGO_URL and pass [classification.json] [--apply]')
    }
    const url = process.env.CMD_HUB_MIGRATION_MONGO_URL
    if (!url) throw new Error('Set CMD_HUB_MIGRATION_MONGO_URL for the migration')
    const file = args.find(arg => arg !== '--apply')
    const classify = file ? JSON.parse(await readFile(file, 'utf8')) as LegacyAccountClassification : undefined
    const connection = new MongooseStorageConnection(url, { autoIndex: false, autoCreate: false })
    await connection.connect()
    try {
        const result = await migrateTelegramIdentity({ classify, apply: args.includes('--apply') })
        console.log(JSON.stringify(result, null, 2))
    } finally {
        await connection.disconnect()
    }
}

if (require.main === module) {
    void main().catch((error: unknown) => {
        console.error(error instanceof Error ? error.message : 'Identity migration failed')
        process.exitCode = 1
    })
}
