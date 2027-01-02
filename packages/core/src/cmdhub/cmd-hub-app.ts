import { CAP_ConfigRegistry, ConfigRegistry } from '../config-registry'
import { HubMaintenance } from './hub-maintenance'
import { registerOperatorPayoutSettings } from './operator-payout-settings'
import { CAP_OperatorAutoPayout, OperatorAutoPayout, configurePayouts } from './operator-auto-payout'
import { z } from 'zod'
import {
    Application,
    type ApplicationOptions,
    type AppMiddleware,
    type ApplicationPlugin,
    readConfigSlice,
    IUI,
    CapabilityKey,
    requireCap,
    CAP_ManagerRepo,
    CAP_AccountRepo,
    CAP_CmdAliasRepo,
    CAP_PendingDeleteRepo,
    CAP_NodeRecordRepo,
    CapabilityValidationError,
    log,
    type CapabilityValidationFailure,
    UiMessageRendererRegistry,
    IUiMessageRendererRegistry,
    UiUiMessageKindPlugin,
    uiMessageKindCap,
    registerBuiltinRenderers,
    CAP_SessionLogRepo,
    CAP_ServiceStore,
    CAP_BillingLedger,
    CAP_AdminAudit,
    CAP_OperatorApplications,
    CAP_OperatorStatements,
    CAP_OperatorTransferProvider,
    CmdArg,
    type BaseUIContext,
    CAP_FileBackend,
    type UiMessage,
} from '@cmd-hub/common'
import {
    CAP_ManifestAggregator,
    CAP_CmdNodeRegistry,
    CAP_CmdNodeClient,
    type ManifestAggregator,
    type UIRequirementsForFiltering,
    type AttachWarning,
} from '@cmd-hub/transport'
import { CAP_RemoteCmdInvoker, CAP_FederationRequires, CAP_CommandCatalog, CAP_InvocationSessionSeeder } from '../capabilities'
import { CommandCatalog, type CommandCatalogOptions } from './command-catalog'
import { accessConfig, CAP_OperatorAccess, resolveAccessPrincipal, type AccessResolver } from './access-policy'
import { CAP_OperatorNodes, operatorSettlementSchema } from '../middleware/node-federation-middleware'
import { managedSessionFactory } from './managed-sessions'
import { OperatorStatementsService } from './operator-statements-service'
import { nodeCommandBlock } from './node-eligibility'
import { OperatorTools } from './operator-tools'
import { CmdDispatcher, type DispatcherRepos } from '../ui/command-processor/dispatcher'
import { RemoteCmdInvoker, type DashboardSession } from '../ui/command-processor/remote-invoker'
import { ServiceDashboard } from '../ui/command-processor/dashboard/service-dashboard'
import { unique } from "@cmd-hub/common"

/** Federation requirements: cmd-node caps a UI plugin expects.
 *  `essential` — missing → command dropped from this UI's pool with a warning.
 *  `supported` — missing → command kept, warning only. */
export interface UIFederationRequires {
    readonly essential?: ReadonlyArray<CapabilityKey<unknown>>
    readonly supported?: ReadonlyArray<CapabilityKey<unknown>>
}

export interface IUIWithAttach extends ApplicationPlugin {
    onAppAttach?(app: CmdHubApp<any>): void | Promise<void>
    onAppDetach?(app: CmdHubApp<any>): void | Promise<void>
    /** Fired when a node attaches/detaches; e.g. Telegram re-pushes setMyCommands. */
    onFederationChange?(): void | Promise<void>
    readonly federationRequires?: UIFederationRequires
}

class OperatorApplicationArgs {
    @CmdArg({ description: 'Describe the node you want to operate. Leave out credentials.', required: true, position: 1 })
    note!: string
}

interface DispatcherForAttach {
    attachManifestAggregator?(a: unknown): void
    attachRemoteInvoker?(c: unknown): void
    attachNodeClient?(c: unknown): void
    attachRepos?(r: DispatcherRepos): void
    releaseBillingReservations?(): Promise<void>
    attachCommandCatalog?(catalog: CommandCatalog): void
    attachAccessPolicy?(resolve: AccessResolver): void
    localExecutorNames?(): Iterable<string>
    collectRegisteredCommands?(): { name: string; requires: readonly CapabilityKey<unknown>[] }[]
}

export interface CmdHubAppOptions<Cfg> extends Omit<ApplicationOptions<Cfg>, 'baseSchema'> {
    baseSchema?: ApplicationOptions<Cfg>['baseSchema']
    commandCatalog?: CommandCatalogOptions
}

/** Hub-side Application with first-class UI plugins. */
export class CmdHubApp<Cfg = unknown> extends Application<Cfg> {
    private readonly _uis: Array<IUI<any> & IUIWithAttach> = []
    private readonly _attachedUIs: Array<IUI<any> & IUIWithAttach> = []
    private startup?: Promise<void>
    private startingUI?: IUI<any>
    private stopping = false
    /** Per-UI UiMessage renderer registries, keyed by reference identity
     *  with the UI instance. Each UI gets its own registry so its
     *  `federationRequires.supported` reflects what THAT UI can render. */
    private readonly _uiMessageRegistries = new Map<IUI<any>, UiMessageRendererRegistry>()
    /** Drained in `terminate()` so re-run() doesn't accumulate listeners. */
    private _aggregatorUnsubs: Array<() => void> = []
    private readonly federationDispatchers = new WeakSet<CmdDispatcher<BaseUIContext>>()
    private readonly operatorDispatchers = new WeakSet<CmdDispatcher<BaseUIContext>>()
    private readonly maintenance = new HubMaintenance()
    private operatorTools?: OperatorTools
    readonly commandCatalog: CommandCatalog

    constructor(options: CmdHubAppOptions<Cfg> = {}) {
        const base = options.baseSchema ?? z.object({})
        const sections = { access: accessConfig.schema, federation: operatorSettlementSchema }
        if (base instanceof z.ZodObject) {
            for (const [name, schema] of Object.entries(sections)) {
                if (Object.hasOwn(base.shape, name) && base.shape[name] !== schema) {
                    throw new Error(`config namespace collision: "${name}" is already declared by CmdHubApp`)
                }
            }
        }
        const baseSchema = base instanceof z.ZodObject ? base.extend(sections) : base
        super({ ...options, baseSchema })
        this.commandCatalog = new CommandCatalog(options.commandCatalog)
        this.provide(CAP_CommandCatalog, this.commandCatalog)
    }

    override use(plugin: AppMiddleware | (IUI<any> & IUIWithAttach)): this {
        if (typeof plugin === 'function' || 'install' in plugin) return super.use(plugin)
        return this.useUI(plugin)
    }

    useUI(ui: IUI<any> & IUIWithAttach): this {
        this._uis.push(ui)
        // Seed the per-UI registry with framework essentials (text + code).
        // UIs that want optional builtins (markdown/list/kv/link) call
        // `app.uiMessageRegistryFor(this)` from `onAppAttach` and register.
        const registry = new UiMessageRendererRegistry(ui.ContextType?.() ?? 'unknown')
        registerBuiltinRenderers(registry, [])  // essentials only
        this._uiMessageRegistries.set(ui, registry)
        return this
    }

    get UIs(): ReadonlyArray<IUI<any> & IUIWithAttach> {
        return this._uis
    }

    /** Returns the renderer registry owned by `ui`. UI plugins call this
     *  in `onAppAttach` to register their per-platform render-halves
     *  (CLI/Telegram/web) and to opt into optional framework builtins. */
    uiMessageRegistryFor(ui: IUI<any>): IUiMessageRendererRegistry {
        const reg = this._uiMessageRegistries.get(ui)
        if (!reg) {
            throw new Error('uiMessageRegistryFor: UI was not registered via useUI()')
        }
        return reg
    }

    /** Override: walk every registered UI and register the render half on
     *  each. Plugin authors can call `useUiMessageKind` once and have
     *  every UI pick it up. */
    protected override _registerUiMessageKindRender<P, R>(plugin: UiUiMessageKindPlugin<P, R>): void {
        for (const reg of this._uiMessageRegistries.values()) {
            reg.register(plugin)
        }
    }

    protected override _applicationPlugins(): readonly ApplicationPlugin[] {
        return [...super._applicationPlugins(), ...this._uis]
    }

    run(): Promise<void> {
        if (this.stopping) return Promise.reject(new Error('Cannot start a stopped hub'))
        return this.startup ??= this.startInterfaces()
    }

    private async startInterfaces(): Promise<void> {
        const aggregator = this.get(CAP_ManifestAggregator)
        const nodeClient = this.get(CAP_CmdNodeClient)
        let remoteInvoker = this.get(CAP_RemoteCmdInvoker)

        // The remote invoker needs aggregator + nodeClient + a UI-aware
        // dashboard factory, so it's constructed here once UIs are known
        // rather than by a middleware.
        if (!remoteInvoker && aggregator && nodeClient) {
            const createDashboard = (session: DashboardSession): ServiceDashboard => {
                const uiImpl = session.uiHandle.uiImpl
                const registry = this.uiMessageRegistryFor(uiImpl)
                const baseCtx = { ui: uiImpl.ContextType() } as const
                const renderUiMessage = (msg: UiMessage): string =>
                    String(registry.render(msg, baseCtx) ?? '')
                return new ServiceDashboard(
                    uiImpl,
                    session.userId,
                    session.sessionId,
                    {
                        renderUiMessage,
                        autoShow: session.showRunPanel ?? (session.command ? uiImpl.shouldShowRunPanel?.(session.command) : undefined),
                        title: uiImpl.ContextType() === 'telegram' && session.command ? `/${session.command}` : undefined,
                        locale: (session.uiHandle.ctx as { manager?: { locale?: 'en' | 'ru' } } | undefined)?.manager?.locale,
                    },
                )
            }
            // Optional: when storage middleware is installed, persist
            // every session's UiMessage history and replay on resume.
            // Absent → invoker runs without persistence (e.g. test harnesses).
            const sessionLogRepo = this.get(CAP_SessionLogRepo)
            const fileBackend = this.get(CAP_FileBackend)
            const nodeRecords = this.get(CAP_NodeRecordRepo)
            const managedServices = this.get(CAP_OperatorNodes)?.settlement.managedSessions
            const prepareManagedSession = managedServices && Object.keys(managedServices).length
                ? managedSessionFactory(managedServices, requireCap(this, CAP_ManagerRepo), requireCap(this, CAP_ServiceStore))
                : undefined
            remoteInvoker = new RemoteCmdInvoker({
                aggregator,
                client: nodeClient,
                createDashboard,
                isRetryable: command => this.commandCatalog.find(command)?.retryable === true,
                prepareManagedSession,
                seedSession: this.get(CAP_InvocationSessionSeeder),
                readOperatorOwner: this.has(CAP_OperatorNodes) && nodeRecords
                    ? async nodeId => (await nodeRecords.findById(nodeId))?.operatorManagerId
                    : undefined,
                sessionLogRepo,
                fileBackend,
                isNodeActive: nodeRecords
                    ? async (nodeId, command) => {
                        const node = await nodeRecords.findById(nodeId)
                        return !nodeCommandBlock(node, command)
                    }
                    : undefined,
            })
            this.provide(CAP_RemoteCmdInvoker, remoteInvoker)
        }

        // Build per-UI federation requirements: merge app-level (from
        // FederationCapsMiddleware, if installed) with each UI's own.
        if (aggregator) {
            const fedReq = this.get(CAP_FederationRequires)
            const appEssential = (fedReq?.essential ?? []).map(k => k as string)
            const appSupported = (fedReq?.supported ?? []).map(k => k as string)

            const uiReqs: UIRequirementsForFiltering[] = []
            for (const ui of this._uis) {
                const uiEssential = (ui.federationRequires?.essential ?? []).map(k => k as string)
                const uiSupported = (ui.federationRequires?.supported ?? []).map(k => k as string)

                // Inject UiMessage kinds the UI's renderer registry knows
                // about. `text` is always essential (every UI MUST render
                // it); the rest are supported (missing → text fallback).
                const reg = this._uiMessageRegistries.get(ui)
                const kindCaps = reg
                    ? reg.registeredKinds().map(kind => uiMessageKindCap(kind) as string)
                    : []
                const textCap = uiMessageKindCap('text') as string

                const mergedEssential = unique([
                    ...appEssential,
                    ...uiEssential,
                    textCap,
                ])
                // UI essentials win: drop them from supported even if appSupported includes them.
                const mergedSupported = unique([
                    ...appSupported,
                    ...uiSupported,
                    ...kindCaps,
                ]).filter(k => !mergedEssential.includes(k))

                if (mergedEssential.length === 0 && mergedSupported.length === 0) continue
                uiReqs.push({
                    uiName: ui.ContextType(),
                    essential: mergedEssential,
                    supported: mergedSupported,
                })
            }
            aggregator.setUIRequirements(uiReqs)
            this._wrapAggregatorWarnings(aggregator)
        }
        const repos: DispatcherRepos = {
            manager:        requireCap(this, CAP_ManagerRepo,
                'CmdHubApp needs a storage middleware that provides the manager/account/alias/etc. repo capabilities before run()'),
            account:        requireCap(this, CAP_AccountRepo),
            cmdAlias:       requireCap(this, CAP_CmdAliasRepo),
            pendingDelete:  requireCap(this, CAP_PendingDeleteRepo),
            sessionLog:     this.get(CAP_SessionLogRepo),
            billingLedger:  this.get(CAP_BillingLedger),
        }

        const ledger = repos.billingLedger
        if (ledger) {
            this.commandCatalog.replacePriceOverrides(await ledger.prices())
            await ledger.recoverExpiredReservations()
            this.maintenance.startBilling(ledger, warning => {
                const recipients = readConfigSlice(this, accessConfig).masterTelegramIds
                const telegram = this._uis.find(ui => ui.ContextType() === 'telegram' && ui.isRunning())
                if (!telegram) return
                for (const id of new Set(recipients)) {
                    void Promise.resolve().then(() => telegram.sendMessage(id, warning))
                        .catch(() => log.warn('Could not send credit ledger warning to a master'))
                }
            })
        }
        const statementStore = this.get(CAP_OperatorStatements)
        const federation = this.get(CAP_OperatorNodes)
        const statements = federation && ledger && statementStore
            ? new OperatorStatementsService(ledger, statementStore, federation.settlement)
            : undefined
        const adapter = this.get(CAP_OperatorTransferProvider)
        const transferProvider = federation?.settlement.automaticPayouts && adapter
            ? configurePayouts(adapter, federation.settlement) : undefined
        if (federation?.settlement.automaticPayouts && statementStore && transferProvider && !this.has(CAP_OperatorAutoPayout)) {
            const payouts = new OperatorAutoPayout(statementStore, transferProvider)
            this.provide(CAP_OperatorAutoPayout, payouts)
            this.maintenance.startPayouts(payouts)
        }
        const audit = this.get(CAP_AdminAudit)
        if (audit) {
            const deps = {
                managers: repos.manager, audit, catalog: this.commandCatalog, ledger: repos.billingLedger,
                registry: this.get(CAP_CmdNodeRegistry), manifests: aggregator, remote: remoteInvoker,
                masters: () => readConfigSlice(this, accessConfig).masterTelegramIds,
                hubs: readConfigSlice(this, accessConfig).observedHubs,
                statements,
                creditIntegrityWarning: () => this.maintenance.creditIntegrityWarning,
                applications: this.has(CAP_OperatorNodes) ? this.get(CAP_OperatorApplications) : undefined,
            }
            if (this.operatorTools) this.operatorTools.reconnect(deps)
            else this.operatorTools = new OperatorTools(deps)
        }

        const configRegistry = this.get(CAP_ConfigRegistry) ?? new ConfigRegistry(this.config)
        // Attach every UI's dispatcher BEFORE validation, since some UIs
        // lazy-construct theirs in `onAppAttach`.
        for (const ui of this._uis) {
            if (this.stopping) return
            this._checkPluginRequirements(ui, ui.ContextType())
            if (typeof ui.onAppAttach === 'function') {
                await ui.onAppAttach(this)
            }
            this._attachedUIs.push(ui)
            const dispatcher = (ui as { dispatcher?: unknown }).dispatcher as DispatcherForAttach | undefined
            if (dispatcher instanceof CmdDispatcher) dispatcher.configRegistry = configRegistry
            if (dispatcher instanceof CmdDispatcher && this.operatorTools && ['cli', 'telegram'].includes(ui.ContextType())
                && !this.operatorDispatchers.has(dispatcher)) {
                this.operatorTools.install(dispatcher)
                this.operatorDispatchers.add(dispatcher)
            }
            if (dispatcher instanceof CmdDispatcher && ui.ContextType() === 'telegram' && this.has(CAP_OperatorNodes)
                && !this.federationDispatchers.has(dispatcher)) {
                dispatcher.unBoundRegister({
                    command: { command: 'mynode', description: 'View your provisioned nodes', roles: ['operator', 'master'] },
                    invokable: async (_args, ctx) => {
                        if ((ctx as { chat?: { type?: string } }).chat?.type !== 'private') return
                        const nodes = await this.get(CAP_OperatorNodes)?.listOwnedNodes(ctx.manager.id) ?? []
                        const lines = nodes.slice(0, 20).map(node => `${node.name} · ${node.state} · ${node.id}`)
                        const earnings = await this.get(CAP_OperatorStatements)?.listForOperator(ctx.manager.id) ?? []
                        const statementLines = earnings.slice(0, 10).map(item =>
                            `${item.periodId} · ${item.minorUnits} ${item.currency} minor units · ${item.state}`,
                        )
                        const currency = this.get(CAP_OperatorNodes)?.settlement.settlementCurrency
                        const preference = currency ? await this.get(CAP_OperatorStatements)?.getPreference(ctx.manager.id, currency) : undefined
                        const settings = currency && this.has(CAP_OperatorStatements) && `${currency} payouts: ${preference?.method ?? 'manual'} · /my_payout`
                        await ctx.reply([...lines, ...statementLines, ...(settings ? [settings] : [])].join('\n') || 'No nodes or statements are linked to your account.')
                    },
                })
                if (this.get(CAP_OperatorNodes)?.settlement.applicationsOpen && this.has(CAP_OperatorApplications)) {
                    dispatcher.unBoundRegister({
                        command: { command: 'become_operator', description: 'Apply to operate a hub node', args: OperatorApplicationArgs, roles: ['user'] },
                        invokable: async (args, ctx) => {
                            if ((ctx as { chat?: { type?: string } }).chat?.type !== 'private') return
                            const applications = this.get(CAP_OperatorApplications)
                            if (!applications || !this.get(CAP_OperatorNodes)?.settlement.applicationsOpen) return
                            const note = args.getOrThrow('note').trim()
                            if (!note || note.length > 500) {
                                await ctx.reply('Please use 1–500 characters.')
                                return
                            }
                            const submitted = await applications.submit(ctx.manager.id, note)
                            await ctx.reply(submitted ? 'Application submitted for master review.' : 'An application already exists for this account.')
                        },
                    })
                }
                if (statementStore) {
                    registerOperatorPayoutSettings(dispatcher, () => this.get(CAP_OperatorStatements), () => transferProvider)
                }
                this.federationDispatchers.add(dispatcher)
            }
            for (const name of dispatcher?.localExecutorNames?.() ?? []) {
                this.commandCatalog.reserveLocal(name)
            }
            dispatcher?.attachCommandCatalog?.(this.commandCatalog)
            dispatcher?.attachAccessPolicy?.((manager, ui) => resolveAccessPrincipal(
                manager, ui, readConfigSlice(this, accessConfig).masterTelegramIds, this.get(CAP_OperatorAccess),
            ))
            if (dispatcher?.attachManifestAggregator && aggregator) {
                dispatcher.attachManifestAggregator(aggregator)
            }
            if (dispatcher?.attachNodeClient && nodeClient) {
                dispatcher.attachNodeClient(nodeClient)
            }
            if (dispatcher?.attachRemoteInvoker && remoteInvoker) {
                dispatcher.attachRemoteInvoker(remoteInvoker)
            }
            if (dispatcher?.attachRepos) {
                dispatcher.attachRepos(repos)
            }
        }

        if (aggregator) {
            aggregator.setCommandAdmission?.(this.commandCatalog.admission.bind(this.commandCatalog))
            for (const ui of this._uis) {
                if (typeof ui.onFederationChange !== 'function') continue
                const unsub = aggregator.onChange(() => {
                    void Promise.resolve(ui.onFederationChange!()).catch((e: unknown) => {
                        log.warn(`UI "${ui.ContextType()}" onFederationChange failed: ${(e as Error)?.message ?? e}`)
                    })
                })
                this._aggregatorUnsubs.push(unsub)
            }
        }

        this._validateAttachedDispatchers()

        log.info(`CmdHubApp: starting ${this._uis.length} UI(s)`)
        for (const ui of this._uis) {
            if (this.stopping) return
            log.info(`CmdHubApp: starting UI "${ui.ContextType()}"`)
            this.startingUI = ui
            try {
                await ui.run()
            } finally {
                this.startingUI = undefined
            }
        }
    }

    /** Idempotent — checks a marker property to avoid double-wrapping. */
    private _wrapAggregatorWarnings(aggregator: ManifestAggregator): void {
        const marker = '__cmdHubAppWarningsWrapped' as const
        type Wrappable = ManifestAggregator & { [marker]?: true }
        const w = aggregator as Wrappable
        if (w[marker]) return
        const original = aggregator.attach.bind(aggregator)
        aggregator.attach = (...args: Parameters<ManifestAggregator['attach']>) => {
            const result = original(...args)
            for (const warning of result.warnings) {
                this._logAttachWarning(warning)
            }
            return result
        }
        w[marker] = true
    }

    private _logAttachWarning(w: AttachWarning): void {
        const cmd = `${w.commandName} @ ${w.compatibilityId} v${w.commandVersion}`
        const caps = w.missingCaps.join(', ')
        if (w.severity === 'rejected') {
            log.warn(
                `[ManifestAggregator] dropped ${cmd} from UI "${w.uiName}" routing pool ` +
                `on node ${w.nodeId} — essential cap(s) missing: ${caps}`,
            )
        } else {
            log.warn(
                `[ManifestAggregator] kept ${cmd} for UI "${w.uiName}" routing on node ${w.nodeId} ` +
                `with degraded support — supported cap(s) missing: ${caps}`,
            )
        }
    }

    private _validateAttachedDispatchers(): void {
        const failures: CapabilityValidationFailure[] = []
        for (const ui of this._uis) {
            const dispatcher = (ui as { dispatcher?: unknown }).dispatcher as DispatcherForAttach | undefined
            if (!dispatcher?.collectRegisteredCommands) continue
            for (const cmd of dispatcher.collectRegisteredCommands()) {
                const missing = cmd.requires.filter(key => !this.has(key)).map(k => k as string)
                if (missing.length > 0) {
                    failures.push({ commandName: cmd.name, missing })
                }
            }
        }
        if (failures.length > 0) throw new CapabilityValidationError(failures)
    }

    protected override async onTerminate(): Promise<void> {
        this.stopping = true
        // An active UI may keep run() pending until terminate() is called.
        if (this.startup && !this.startingUI?.isRunning()) await Promise.allSettled([this.startup])
        await this.maintenance.stop()
        if (this.has(CAP_OperatorAutoPayout)) this.revoke(CAP_OperatorAutoPayout)
        if (this.get(CAP_BillingLedger)) {
            const outcomes = await Promise.allSettled(this._uis.map(ui => {
                const dispatcher = (ui as { dispatcher?: unknown }).dispatcher as DispatcherForAttach | undefined
                return dispatcher?.releaseBillingReservations?.()
            }))
            if (outcomes.some(outcome => outcome.status === 'rejected')) {
                log.error('Could not release all billing reservations during hub shutdown')
            }
        }
        for (const unsub of this._aggregatorUnsubs) {
            try { unsub() } catch (error) { log.error('Could not unsubscribe from manifest changes', error) }
        }
        this._aggregatorUnsubs = []
        for (const ui of this._attachedUIs.splice(0).reverse()) {
            try {
                if (ui.isRunning()) await ui.terminate()
            } catch (error) {
                log.error(`Could not stop UI "${ui.ContextType()}"`, error)
            }
            try {
                await ui.onAppDetach?.(this)
            } catch (error) {
                log.error(`Could not detach UI "${ui.ContextType()}"`, error)
            }
        }
    }
}
