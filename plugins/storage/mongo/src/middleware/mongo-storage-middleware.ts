import { z } from 'zod'
import {
    IAppMiddleware,
    ConfigContributor,
    AppLike,
    Phase,
    readConfigSlice,
    CAP_StorageConnection,
    CAP_BillingLedger,
    CAP_AdminAudit,
    CAP_OperatorApplications,
    CAP_OperatorStatements,
    CAP_SystemConfigRepo,
    CAP_UserConfigRepo,
    CAP_NodeRecordRepo,
    CAP_ManagerRepo,
    CAP_AccountRepo,
    CAP_GuidedDraftRepo,
    CAP_GuidedActivityRepo,
    CAP_CmdAliasRepo,
    CAP_PendingDeleteRepo,
    CAP_ServiceStore,
    CAP_SessionLogRepo,
    log,
} from '@cmd-hub/common'
import { MongooseStorageConnection } from '../connection'
import { MongoSystemConfigRepo } from '../repos/system-config.repo'
import { MongoUserConfigRepo } from '../repos/user-config.repo'
import { MongoNodeRecordRepo } from '../repos/node-record.repo'
import { MongoManagerRepo } from '../repos/manager.repo'
import { MongoAccountRepo } from '../repos/account.repo'
import { GuidedDraftModel, MongoGuidedDraftRepo } from '../repos/guided-draft.repo'
import { GuidedActivityModel, MongoGuidedActivityRepo } from '../repos/guided-activity.repo'
import { MongoCmdAliasRepo } from '../repos/cmd-alias.repo'
import { MongoPendingDeleteRepo } from '../repos/pending-delete.repo'
import { MongoServiceStore } from '../repos/service-store'
import { MongoOperatorStatements } from '../repos/operator-statements'
import { MongoOperatorApplications } from '../repos/operator-applications'
import { MongoAdminAudit } from '../repos/admin-audit'
import { MongoBillingLedger } from '../repos/billing-ledger'
import { MongoSessionLogRepo } from '../repos/session-log.repo'
import { migrateConfigToArgs } from '../migrations/0001-config-to-args'
import { assertIdentityMigrationComplete } from '../migrations/0002-telegram-identity'
import { ManagerModel } from '../models/manager.model'
import { AccountModel } from '../models/account/account.model'

export const MongoStorageConfigSchema = z.object({
    url: z.string().min(1),
    billingLedger: z.boolean().default(false),
    billingPartialRefundMode: z.enum(['review', 'proportional']).default('review'),
    billingRefundMode: z.enum(['review', 'auto-unused']).default('review'),
    adminAuditRetentionDays: z.number().int().min(1).max(36500).default(365),
})

export type MongoStorageConfig = z.infer<typeof MongoStorageConfigSchema>

/**
 * Connects mongoose during the Storage phase and publishes every Mongo-backed
 * repo atomically.
 *
 * Capability output:
 *   CAP_StorageConnection   — `IMongoStorageConnection` (lifecycle + mongoose handle)
 *   CAP_SystemConfigRepo    — singleton-scoped config rows
 *   CAP_UserConfigRepo      — per-user config rows
 *   CAP_NodeRecordRepo      — registered cmd-node persistence
 *   CAP_ManagerRepo         — Manager + companion Account creation, mutations
 *   CAP_AccountRepo         — Account + module + session aggregate access
 *   CAP_CmdAliasRepo        — per-Manager command aliases
 *   CAP_PendingDeleteRepo   — message-lifecycle persistence
 *   CAP_ServiceStore        — `BaseCommandService` session store
 *   CAP_SessionLogRepo      — append-only UiMessage history per session
 *
 * Plugins that need richer mongoose access (registering their own schema, GridFS
 * bucket, etc.) read `app.get(CAP_StorageConnection)` and `narrowToMongo()` it.
 */
export class MongoStorageMiddleware implements IAppMiddleware, ConfigContributor {
    readonly name = 'MongoStorageMiddleware'
    readonly phase = Phase.Storage
    readonly namespace = 'storage'
    readonly schema = MongoStorageConfigSchema

    private billingLedgerEnabled = false
    private connection: MongooseStorageConnection | null = null

    constructor(private readonly billingClock?: () => Date) {}

    async install(app: AppLike): Promise<void> {
        const cfg = readConfigSlice(app, this)
        this.connection = new MongooseStorageConnection(cfg.url)
        await this.connection.connect()

        const audit = new MongoAdminAudit(this.connection.connection, cfg.adminAuditRetentionDays)
        let billingLedger: MongoBillingLedger | undefined
        try {
            await audit.initialize()
            if (cfg.billingLedger) {
                const hello = await this.connection.connection.db!.admin().command({ hello: 1 })
                if ((!hello.setName && hello.msg !== 'isdbgrid') || hello.logicalSessionTimeoutMinutes == null) {
                    throw new Error('storage.billingLedger requires a transaction-capable MongoDB deployment')
                }
                billingLedger = new MongoBillingLedger(this.connection.connection, this.billingClock, cfg.billingRefundMode, cfg.billingPartialRefundMode)
                await billingLedger.initialize()
            }
            await assertIdentityMigrationComplete()
            await Promise.all([
                ManagerModel.createIndexes(), AccountModel.createIndexes(),
                GuidedDraftModel.createIndexes(), GuidedActivityModel.createIndexes(),
            ])
            const migrationResult = await migrateConfigToArgs()
            if (migrationResult.moduleCount > 0 || migrationResult.sessionCount > 0) {
                log.info(
                    `mongo-storage: migrated ${migrationResult.moduleCount} modules + ${migrationResult.sessionCount} sessions to args/state schema`,
                )
            }
        } catch (error) {
            await this.connection.disconnect()
            this.connection = null
            throw error
        }

        app.provide(CAP_StorageConnection, this.connection)
        app.provide(CAP_AdminAudit, audit)
        app.provide(CAP_OperatorApplications, new MongoOperatorApplications(this.connection.connection))
        if (billingLedger) {
            app.provide(CAP_BillingLedger, billingLedger)
            app.provide(CAP_OperatorStatements, new MongoOperatorStatements(this.connection.connection))
            this.billingLedgerEnabled = true
        }
        app.provide(CAP_SystemConfigRepo, new MongoSystemConfigRepo())
        app.provide(CAP_UserConfigRepo, new MongoUserConfigRepo())
        app.provide(CAP_NodeRecordRepo, new MongoNodeRecordRepo())
        app.provide(CAP_ManagerRepo, new MongoManagerRepo())
        app.provide(CAP_AccountRepo, new MongoAccountRepo())
        app.provide(CAP_GuidedDraftRepo, new MongoGuidedDraftRepo())
        app.provide(CAP_GuidedActivityRepo, new MongoGuidedActivityRepo())
        app.provide(CAP_CmdAliasRepo, new MongoCmdAliasRepo())
        app.provide(CAP_PendingDeleteRepo, new MongoPendingDeleteRepo())
        app.provide(CAP_ServiceStore, new MongoServiceStore())
        // FIXME(storage): MongoSessionLogRepo is currently an in-memory stub
        // (see ../repos/session-log.repo.ts). Replay across hub restarts and
        // multi-process deployments is broken until a persistent Mongo model
        // lands. Track before any production release.
        app.provide(CAP_SessionLogRepo, new MongoSessionLogRepo())
    }

    async uninstall(app: AppLike): Promise<void> {
        app.revoke(CAP_SessionLogRepo)
        app.revoke(CAP_ServiceStore)
        app.revoke(CAP_PendingDeleteRepo)
        app.revoke(CAP_CmdAliasRepo)
        app.revoke(CAP_AccountRepo)
        app.revoke(CAP_GuidedDraftRepo)
        app.revoke(CAP_GuidedActivityRepo)
        app.revoke(CAP_ManagerRepo)
        app.revoke(CAP_NodeRecordRepo)
        app.revoke(CAP_UserConfigRepo)
        app.revoke(CAP_SystemConfigRepo)
        if (this.billingLedgerEnabled) {
            app.revoke(CAP_OperatorStatements)
            app.revoke(CAP_BillingLedger)
        }
        this.billingLedgerEnabled = false
        app.revoke(CAP_OperatorApplications)
        app.revoke(CAP_AdminAudit)
        app.revoke(CAP_StorageConnection)
        if (this.connection) {
            await this.connection.disconnect()
            this.connection = null
        }
    }
}
