import 'reflect-metadata'
import { randomUUID } from 'node:crypto'

import { BILLING_LEASE_RENEWAL_MS, accountPrincipalKey, managerIdFromPrincipal, WithInit, Chain, isContainsAll, anyToString, reportUnexpectedError, validateWithNeighborsMap } from "@cmd-hub/common";
import type {
    BatchCreditQuote,
    BillingLedger,
    BillingSettlement,
    IManagerRepo,
    IAccountRepo,
    ISessionLogRepo,
    ICmdAliasRepo,
    IPendingDeleteRepo,
    CapabilityKey,
} from "@cmd-hub/common";
import { argBranch, buildArgTreeFromClass, walkArgLeaves, type ArgTree } from "@cmd-hub/common";
import type { ManifestAggregator } from '@cmd-hub/transport'
import type { CommandCatalog } from '../../cmdhub/command-catalog'
import type { AccessPrincipal, AccessResolver } from '../../cmdhub/access-policy'

import log from '../../application/logger';
import { BaseUIContext } from "../../ui/types";
import { BaseCommandService } from "../../ui/types/command/service";
import { isOneShot, isService, IUICommandProcessed, type ICommandCompiled } from "../../ui/types/command";
import { IUI, UiUnicodeSymbols } from "../../ui";

import { CommandSequenceHandler } from "./sequence-handler";
import {
    IUICommandEntry,
    IHandleResult,
    ICmdRegisterManyEntry,
    ICmdRegisterEntry,
} from "./types";
import { CommandBuilder } from "./builder";
import {
    HandleInvokation,
    HandleCmdBuilder,
    HandleSequenceCommand
} from "./handlers";
import { HandleCommandAlias } from "./handlers/alias";
import { ICommandHandlerChain } from "./handlers/abstract-handler";
import {
    SetVariableCommand,
    GetVariableCommand,
    RemoveVariableCommand,

    ServiceStopCommand,
    ServiceRunCommand,
    ServiceSendMsgCommand,
    ServiceListCommand,

    NextInSeqCommand,
    BackInSeqCommand,
    CancelSeqCommand,

    ConcreetHelp,
    CommonHelp,

    AliasCommand,
    UnaliasCommand,
    ListAliases,

    CalibrateCommand,
    DashboardCommand,
    SArgsCommand,
    ConfigCommand,
    SInfoCommand,
    LogCommand,
} from "./built-in-cmd";
import { BuiltInCommandNames, toRegister } from "./built-in-cmd";
import { RemoteCmdInvoker, type RemoteInvokeResult } from "./remote-invoker"
import { ServiceDashboard } from "./dashboard";
import { tokenizeCommandArgs } from './arg-tokens'
import { localizeMenuText, type CommandMenu, type CommandMenuOptions } from '../command-menu'

/** Hub-side view of one cmd-node command. The aggregator decodes
 *  the proto on `attach` (see cmd-hub-service-impl.ts toAggregated),
 *  so consumers receive an already-decoded `ArgTree` — no
 *  further proto decoding needed. */
export interface RemoteCommandSpec {
    name: string
    description: string
    argsTree?: ArgTree
}

export interface DispatcherRepos {
    readonly manager: IManagerRepo
    readonly account: IAccountRepo
    readonly cmdAlias: ICmdAliasRepo
    readonly pendingDelete: IPendingDeleteRepo
    /** Optional. Set when storage middleware exposes
     *  `CAP_SessionLogRepo`; absent in test harnesses without storage. */
    readonly sessionLog?: ISessionLogRepo
    readonly billingLedger?: BillingLedger
}

/** The aggregator surface the dispatcher reads. `findCommand` stays optional
 *  for older test fixtures that mock only `listManifests`. */
type DispatcherAggregator =
    Pick<ManifestAggregator, 'listManifests' | 'configModuleOwners'>
    & Partial<Pick<ManifestAggregator, 'findCommand' | 'listCommandNames' | 'getPool'>>

/** Hub-side index of live dashboards keyed by (userId, serviceName).
 *  RemoteCmdInvoker registers each dashboard it spawns so UI callback
 *  handlers (telegram, web) and built-ins (`/dashboard`, `/wipe_chat`)
 *  can find them — local `active_services` only ever holds in-process
 *  services, so it can't be the lookup table for remote dashboards. */
export interface IDashboardRegistry<UICtx extends BaseUIContext = BaseUIContext> {
    setDashboard(userId: string, serviceName: string, dashboard: ServiceDashboard<UICtx>): void
    getDashboard(userId: string, serviceName: string): ServiceDashboard<UICtx> | undefined
    removeDashboard(userId: string, serviceName: string): void
    listUserDashboards(userId: string): Array<{ serviceName: string; dashboard: ServiceDashboard<UICtx> }>
    trackRunDashboard?(userId: string, serviceName: string, dashboard: ServiceDashboard<UICtx>): () => void
}

function countRequiredLeaves(tree: ArgTree): number {
    let n = 0
    for (const { leaf } of walkArgLeaves(tree)) {
        if (leaf.required && leaf.default === undefined) n++
    }
    return n
}

export class CmdDispatcher<UIContextType extends BaseUIContext> extends WithInit
    implements IDashboardRegistry<UIContextType> {
    private readonly administrativeCommands = new Set<string>()
    private active_services: Map<string, Array<BaseCommandService<any>>>
    private dashboards: Map<string, ServiceDashboard<UIContextType>> = new Map()
    private runDashboards = new Map<string, Map<ServiceDashboard<UIContextType>, string>>()
    private cmd_registry: Map<string, IUICommandEntry<UIContextType>>
    /** Required-leaf count per local command, computed once at registration.
     *  The local registry's tree is immutable post-register, so the count
     *  never changes. Hot-path: `isAllArgsPassed` is called per `/command`. */
    private _localRequiredCount: Map<string, number> = new Map()

    /** Initialised in done() — see neighbours map validation. */
    private sequenceHandler!: CommandSequenceHandler
    private cmdBuilder: CommandBuilder
    /** Null in bootstrap-only tests that never attach a node. */
    private _remoteInvoker: RemoteCmdInvoker | null = null
    private _manifestAggregator: DispatcherAggregator | null = null
    private catalog?: CommandCatalog
    private accessResolver?: AccessResolver
    private _nodeClient: { configReload?(nodeId: string, moduleName: string): Promise<void> } | null = null
    private _repos: DispatcherRepos | null = null
    private acceptingPaidRuns = true
    private readonly activeBillingReleases = new Set<() => Promise<void>>()
    private chain: ICommandHandlerChain<UIContextType>

    constructor() {
        super()
        this.chain = new Chain()
        this.cmd_registry = new Map()
        this.active_services = new Map()
        this.cmdBuilder = new CommandBuilder()

        this.chain.use(new HandleCommandAlias<UIContextType>)
        this.chain.use(new HandleCmdBuilder<UIContextType>)
        this.chain.use(new HandleSequenceCommand<UIContextType>)
        this.chain.use(new HandleInvokation<UIContextType>)
    }

    attachRemoteInvoker(invoker: RemoteCmdInvoker): void {
        this._remoteInvoker = invoker
    }

    hasInputFileProvider(command: string, ui: string): boolean {
        return this._remoteInvoker?.hasInputFileProvider(command, ui) ?? false
    }

    attachManifestAggregator(agg: DispatcherAggregator): void {
        this._manifestAggregator = agg
    }

    attachCommandCatalog(catalog: CommandCatalog): void {
        this.catalog = catalog
    }

    matchLinkInputs(text: string) {
        return this.catalog?.matchLinkInputs(text) ?? []
    }

    attachAccessPolicy(resolve: AccessResolver): void {
        this.accessResolver = resolve
    }

    private async principal(ctx: BaseUIContext, ui: string): Promise<AccessPrincipal | null> {
        if (!ctx.manager?.id) return null
        if (!this.accessResolver) return { role: 'user', administer: false }
        const manager = await this._repos?.manager.findById(ctx.manager.id)
        return manager ? this.accessResolver(manager, ui) : null
    }

    async canAdminister(ctx: BaseUIContext, ui: string): Promise<boolean> {
        return (await this.principal(ctx, ui))?.administer === true
    }

    async canUseAccount(ctx: BaseUIContext, ui: string): Promise<boolean> {
        return (await this.principal(ctx, ui)) !== null
    }

    private rolesFor(command: string) {
        return this.catalog?.find(command)?.roles ?? this.tryGetInvokable(command)?.roles
    }

    async commandsFor(ctx: BaseUIContext, ui: string): Promise<IUICommandProcessed[]> {
        const principal = await this.principal(ctx, ui)
        if (!principal) return []
        return this.toUICommands().filter(({ command }) =>
            (this.rolesFor(command)?.includes(principal.role) ?? true) &&
            (!this.administrativeCommands.has(command) || principal.administer),
        )
    }

    async commandMenuFor(ctx: BaseUIContext, ui: string, options: CommandMenuOptions = {}): Promise<CommandMenu> {
        const query = options.query?.trim().toLowerCase() ?? ''
        const commands = await this.commandsFor(ctx, ui)
        const aliases = query && commands.length && ctx.manager
            ? await this._repos?.cmdAlias?.listByOwner?.(ctx.manager.id) ?? []
            : []
        const matchingAliases = new Set(aliases.filter(alias => alias.alias.toLowerCase().includes(query)).map(alias => alias.command))
        const sections = new Map<string, { id: string; label: string }>()
        const entries: CommandMenu['entries'] = []
        for (const command of commands) {
            if (options.exclude?.includes(command.command)
                || (options.includeBuiltIns === false && this.isBuiltInCommand(command.command))) continue
            const menu = this.catalog?.menuFor(command.command)
            const locale = options.locale ?? 'en'
            const label = localizeMenuText(menu?.label, locale, `/${command.command}`)
            const section = menu?.section && {
                id: menu.section.id, label: localizeMenuText(menu.section.label, locale, menu.section.id),
            }
            if (section) sections.set(section.id, section)
            if (options.section && section?.id !== options.section) continue
            if (query && ![command.command, command.description, label].some(text => text.toLowerCase().includes(query))
                && !matchingAliases.has(command.command)) continue
            entries.push({ ...command, label, section })
        }
        return { entries, sections: Array.from(sections.values()) }
    }

    async checkAccess(command: string, ctx: BaseUIContext, ui: string, requireProvider = true): Promise<RemoteInvokeResult | undefined> {
        const denied = (text: string): RemoteInvokeResult => ({ success: false, markup: { text }, messageType: 'system' })
        const principal = await this.principal(ctx, ui)
        if (!principal) return denied('This account cannot use commands.')

        if (this.administrativeCommands.has(command) && !principal.administer) return denied('Administrator access is required.')
        const roles = this.rolesFor(command)
        if (roles && !roles.includes(principal.role)) return denied('This command is unavailable to you.')

        const local = this.tryGetInvokable(command)
        if (!local && !this.tryGetRemoteCommand(command)) return denied(`Unknown command: /${command}`)
        if (requireProvider && !(local && isOneShot(local.invokable))) {
            const pool = this._manifestAggregator?.getPool?.()
            if (pool && !pool.hasProvider(command, ui)) return denied(`/${command} has no available provider.`)
        }
        return undefined
    }

    async quoteBatch(commands: readonly string[], ctx: UIContextType, ui: string): Promise<BatchCreditQuote | undefined> {
        const ledger = this._repos?.billingLedger
        if (!ledger || !commands.some(command => this.catalog?.priceFor(command))) return undefined
        const access = await Promise.all(commands.map(command => this.checkAccess(command, ctx, ui)))
        const priced = commands.map((command, index) => {
            const price = access[index] ? undefined : this.catalog?.priceFor(command)
            return { command, ...(price ?? { credits: 0, creditsEnabled: true }) }
        })
        const quote = await ledger.quote(accountPrincipalKey(ctx.manager), priced)
        for (const [index, denied] of access.entries()) {
            if (denied) Object.assign(quote.items[index], { covered: false, unavailable: true })
        }
        return quote
    }

    async executeCompiled(
        userId: string,
        compiled: ICommandCompiled,
        ctx: UIContextType,
        uiImpl: IUI<UIContextType>,
    ): Promise<RemoteInvokeResult> {
        const denied = await this.checkAccess(compiled.command, ctx, uiImpl.ContextType())
        if (denied) return denied
        const ledger = this._repos?.billingLedger
        const price = ledger && this.catalog?.priceFor(compiled.command)
        if (!ledger || !price) {
            const result = await this.invokeCompiled(userId, compiled, ctx, uiImpl)
            if (ledger && !this.administrativeCommands.has(compiled.command)) {
                await this.recordBillingCompletion(ledger, accountPrincipalKey(ctx.manager), compiled.billingRunId ?? randomUUID(), compiled.command, result)
            }
            return result
        }

        const rejected = (text: string): RemoteInvokeResult => ({ success: false, markup: { text }, messageType: 'system' })
        if (!this.acceptingPaidRuns) return rejected('Billing is shutting down.')
        const accountId = accountPrincipalKey(ctx.manager)
        const runId = compiled.billingRunId ?? randomUUID()
        const reservation = ledger.reserve(accountId, runId, price.credits, {
            command: compiled.command,
            creditsEnabled: price.creditsEnabled,
        })
        let settlement: Promise<BillingSettlement> | undefined
        const settle = (outcome: BillingSettlement) => {
            settlement ??= ledger.settle(accountId, runId, outcome)
            return settlement
        }
        let heartbeat: NodeJS.Timeout | undefined
        const release = async () => {
            if (heartbeat) clearInterval(heartbeat)
            if (await reservation === 'reserved') await settle('release')
        }
        this.activeBillingReleases.add(release)
        try {
            const funding = await reservation
            if (funding === 'credits-disabled') return rejected('Credit-funded execution is disabled for this command.')
            if (funding === 'duplicate') return rejected('This run has already been submitted.')
            if (funding === 'insufficient') return rejected(`This run requires ${price.credits} credits.`)

            let result: RemoteInvokeResult | undefined
            heartbeat = setInterval(() => {
                void ledger.renewReservation(accountId, runId).catch(() => log.warn('Could not renew billing reservation'))
            }, BILLING_LEASE_RENEWAL_MS)
            heartbeat.unref()
            try {
                if (!this.acceptingPaidRuns) return rejected('Billing is shutting down.')
                result = await this.invokeCompiled(userId, compiled, ctx, uiImpl, {
                    checkpoint: () => ledger.checkpoint(accountId, runId),
                    bindServingNode: (nodeId, managerId, retryFrom) => ledger.bindServingNode(accountId, runId, nodeId, managerId, retryFrom),
                })
                return result
            } finally {
                clearInterval(heartbeat)
                await settle(result?.success ? 'capture' : 'release')
                if (result) await this.recordBillingCompletion(ledger, accountId, runId, compiled.command, result)
            }
        } finally {
            this.activeBillingReleases.delete(release)
        }
    }

    private async recordBillingCompletion(
        ledger: BillingLedger, accountId: string, runId: string, command: string, result: RemoteInvokeResult,
    ): Promise<void> {
        if (!result.success && !result.completed) return
        try {
            await ledger.recordCompletion(accountId, runId, command)
        } catch {
            log.warn('Could not record completed command for billing statistics')
        }
    }

    async releaseBillingReservations(): Promise<void> {
        this.acceptingPaidRuns = false
        const outcomes = await Promise.allSettled([...this.activeBillingReleases].map(release => release()))
        if (outcomes.some(outcome => outcome.status === 'rejected')) {
            throw new Error('Some billing reservations could not be released during shutdown')
        }
    }

    private async invokeCompiled(
        userId: string,
        compiled: ICommandCompiled,
        ctx: UIContextType,
        uiImpl: IUI<UIContextType>,
        billing?: { checkpoint(): Promise<void>; bindServingNode(nodeId: string, managerId?: string, retryFrom?: string): Promise<void> },
    ): Promise<RemoteInvokeResult> {
        const local = this.tryGetInvokable(compiled.command)
        if (local && isOneShot(local.invokable)) {
            if (billing) {
                const result = await local.invokable.call(this, compiled.proxy, ctx, uiImpl, { checkpoint: billing.checkpoint })
                if (result?.error) return { success: false, markup: { text: result.error }, messageType: 'system' }
            } else {
                await local.invokable.call(this, compiled.proxy, ctx, uiImpl)
            }
            return { success: true, markup: { text: '' }, messageType: 'system' }
        }
        if (this._remoteInvoker) {
            const canRetry = async () => (!billing || this.acceptingPaidRuns) &&
                !await this.checkAccess(compiled.command, ctx, uiImpl.ContextType())
            return this._remoteInvoker.invokeLegacy(userId, compiled, ctx, uiImpl, this,
                billing?.checkpoint, billing?.bindServingNode, canRetry)
        }
        return { success: false, markup: { text: 'No remote invoker attached to dispatcher' }, messageType: 'system' }
    }

    attachNodeClient(client: NonNullable<typeof this._nodeClient>): void {
        this._nodeClient = client
    }

    attachRepos(repos: DispatcherRepos): void {
        this._repos = repos
        this.acceptingPaidRuns = true
    }

    /** Throws when no storage middleware has run. */
    requireRepos(callerName: string): DispatcherRepos {
        if (!this._repos) {
            throw new Error(
                `CmdDispatcher.${callerName}: no repos attached — ` +
                `register a storage middleware that provides the required repo capabilities and use CmdHubApp`,
            )
        }
        return this._repos
    }

    /** Prefer `requireRepos()`. The nullable getter is for callers that
     *  run before boot validation and want to degrade silently when
     *  repos aren't yet attached. */
    get repos(): DispatcherRepos | null { return this._repos }

    /** Local commands only; remote commands flow through their own (future
     *  Phase C) distributed validation path. Returns the cap keys with their
     *  brand intact so consumers (e.g. `CmdHubApp._validateAttachedDispatchers`)
     *  can pass them straight to `app.has(...)` without flattening to `string`
     *  and recasting via `as never`. */
    collectRegisteredCommands(): { name: string; requires: readonly CapabilityKey<unknown>[] }[] {
        const out: { name: string; requires: readonly CapabilityKey<unknown>[] }[] = []
        for (const [name, entry] of this.cmd_registry) {
            out.push({
                name,
                requires: entry.requires ?? [],
            })
        }
        return out
    }

    *localExecutorNames(): Iterable<string> {
        for (const [name, entry] of this.cmd_registry) {
            if (isOneShot(entry.invokable)) yield name
        }
    }

    /** Fan a ConfigReload to every node that declared the module. Errors
     *  per-node are swallowed; returns null when transport isn't wired. */
    async fanoutConfigReload(moduleName: string): Promise<{ notified: number; failed: number } | null> {
        if (!this._manifestAggregator || !this._nodeClient?.configReload) return null
        const owners = this._manifestAggregator.configModuleOwners(moduleName)
        let notified = 0
        let failed = 0
        for (const nodeId of owners) {
            try {
                await this._nodeClient.configReload(nodeId, moduleName)
                notified++
            } catch {
                failed++
            }
        }
        return { notified, failed }
    }

    public async handleCommand(command: string, userText: string, ctx: UIContextType, uiImpl: IUI<UIContextType>): Promise<IHandleResult> {
        command = command.split(' ')[0]
        const rest = userText.trim().split(/\s+/).slice(1).join(' ')
        const _userId = ctx.manager?.id ? accountPrincipalKey(ctx.manager) : null

        if (!_userId) {
            return {
                success: false,
                markup: {
                    text: ` ${UiUnicodeSymbols.error} No user id.`,
                }
            }
        }

        try {
            if (!await this.canUseAccount(ctx, uiImpl.ContextType())) {
                return { success: false, markup: { text: 'This account cannot use commands.' }, messageType: 'system' }
            }
            const args = tokenizeCommandArgs(rest, this.getCommandTree(command))
            return await this.chain.handle({
                dispatcher: this,
                command: command,
                text: [command, ...args].join(' '),
                userId: String(_userId),
                ownerId: String(ctx.manager!.id),
                words: args,
                uiCtx: ctx,
                uiImpl: uiImpl
            })
        } catch (error) {
            const reference = reportUnexpectedError('Command handling', error)
            return { success: false, markup: { text: `Could not handle the command. Reference ${reference}.` }, messageType: 'system' }
        }
    }

    public registerMany(entries: ICmdRegisterManyEntry<UIContextType>) {
        entries.forEach(entry => this.register(entry))
    }

    isAdministrativeCommand(command: string): boolean {
        return this.administrativeCommands.has(command)
    }

    registerAdministrative(entry: ICmdRegisterEntry<UIContextType>): void {
        this.unBoundRegister(entry)
        this.administrativeCommands.add(entry.command.command)
    }

    public register({command, invokable, requires}: ICmdRegisterEntry<UIContextType>) {
        if (this.isInitialized()) {
            throw new Error("Not permitted to register command after init");
        }

        this.validateCmdName(command.command)
        this.registerWrapper({command, invokable, requires})
    }

    /**
    * @description All command registred with this method not allowed to use in sequence
    */
    unBoundRegister({command, invokable, requires}: ICmdRegisterEntry<UIContextType>) {
        this.validateCmdName(command.command)
        this.registerWrapper({command, invokable, requires}, false)
    }

    private validateCmdName(command: string) {
        if (this.cmd_registry.has(command)) {
            throw new Error("CommandHandler.register() command already registered: " + command);
        }
    }

    private registerWrapper({command, invokable, requires}: ICmdRegisterEntry<UIContextType>, bounded = true) {
        const options = command.args ? buildArgTreeFromClass(command.args) : argBranch({})
        this.cmd_registry.set(
            command.command,
            {
                invokable: invokable,
                description: command.description,
                roles: command.roles,
                argsTree: options,
                next: command.next,
                prev: command.prev,
                seqBounded: bounded,
                requires,
            },
        );
        this._localRequiredCount.set(command.command, countRequiredLeaves(options))
    }

    done() {
        this.registerMany([
            toRegister(SetVariableCommand, this),
            toRegister(RemoveVariableCommand, this),
            toRegister(GetVariableCommand, this),

            toRegister(ServiceStopCommand, this),
            toRegister(ServiceRunCommand, this),
            toRegister(ServiceSendMsgCommand, this),
            toRegister(ServiceListCommand, this),

            toRegister(NextInSeqCommand, this),
            toRegister(BackInSeqCommand, this),
            toRegister(CancelSeqCommand, this),

            toRegister(ConcreetHelp, this),
            toRegister(CommonHelp, this),

            toRegister(AliasCommand, this),
            toRegister(UnaliasCommand, this),
            toRegister(ListAliases, this),

            toRegister(CalibrateCommand, this),
            toRegister(DashboardCommand, this),
            toRegister(SArgsCommand, this),
            toRegister(ConfigCommand, this),
            toRegister(SInfoCommand, this),
            toRegister(LogCommand, this),
        ])

        const cbNames = Array.from(this.cmd_registry.keys())
        if (!isContainsAll(cbNames, BuiltInCommandNames)) {
            throw new Error("CommandHandler::done() not all built-in commands registered");
        }

        if (!validateWithNeighborsMap(this.cmd_registry)) {
            throw new Error("CommandHandler::done() invalid invokables map");
        }

        const targets: string[] = Array.from(this.cmd_registry.keys())
        const naighbors: IUICommandEntry<UIContextType>[] = Array.from(this.cmd_registry.values())
        this.sequenceHandler = new CommandSequenceHandler(
            Array.from(
                targets.map((v, i) =>
                    ({
                        target: v,
                        next: naighbors[i].next,
                        prev: naighbors[i].prev
                    })
                )
            )
        )

        log.info(`CmdDispatcher: registered ${targets.length} command(s)`)
        this.setInitialized()
    }

    async stopAllServices(timeoutMs = 30_000) {
        for (const [userId, services] of this.active_services) {
            log.info(` -- Stopping services for user: ${userId}`)
            await Promise.all(services.map((s) => this._stopService(s, timeoutMs)))
            log.info(`  -- All services for user: ${userId} stopped`)
        }
        log.info(' -- All services stopped')
    }

    /** Listens for `done` BEFORE terminating — `terminate()` emits it itself. */
    private async _stopService(s: BaseCommandService<any>, timeoutMs: number): Promise<void> {
        log.info(`  -- terminating service: ${s.name}`)
        let timer: NodeJS.Timeout | undefined
        const done = new Promise<void>((resolve) => { s.once('done', () => resolve()) })
        const timeout = new Promise<void>((resolve) => {
            timer = setTimeout(() => {
                log.warn(`  -- service "${s.name}" did not finish within ${timeoutMs} ms; moving on`)
                resolve()
            }, timeoutMs)
            timer.unref?.()
        })
        try {
            // The timeout also covers terminate() itself: a service whose
            // terminateWrapper never settles must not block shutdown.
            await Promise.race([Promise.all([s.terminate(), done]), timeout])
        } catch (e) {
            log.error(`  -- service "${s.name}" failed to terminate: ${anyToString(e)}`)
        } finally {
            clearTimeout(timer)
        }
    }

    async terminateService(userId: string, serviceName: string) {
        if (!this.isServiceActive(userId, serviceName)) {
            throw new Error(`Service "${serviceName}" of user ${userId} not active`)
        }

        const services = this.UserActiveServices(userId)
        try {
            await services.find(serv => serv.name === serviceName)!.terminate()
        } catch (e) {
            log.error(`Cannot terminate service "${serviceName}" for user "${userId}": ${anyToString(e)}`)
            throw new Error(`Service "${serviceName}" terminate error: ${anyToString(e)}`)
        }
    }

    public isService(name: string): boolean {
        const declared = this.catalog?.find(name)
        if (declared) return declared.service === true
        const cb = this.tryGetInvokable(name)
        if (cb) return isService(cb.invokable)
        // Remote: present in some node's services[] iff it's a service.
        return this._isRemoteService(name)
    }

    isAllArgsPassed(command: string, passedArgs: string[]): boolean {
        const cmd = this.cmd_registry.get(command)
        if (cmd) {
            if (isOneShot(cmd.invokable)) {
                return passedArgs.length >= (this._localRequiredCount.get(command) ?? 0)
            }
            // Services always open the builder, even with all args typed.
            return false
        }

        const remote = this.tryGetRemoteCommand(command)
        if (remote) {
            // Services declared in any node's `services[]` always open the
            // builder so the user can review hydrated saved data and
            // toggle `-now` to skip it explicitly.
            if (this._isRemoteService(command)) return false
            // Aggregator already decoded the proto on attach; remote.argsTree
            // is an ArgTree. Empty/undefined → no required leaves → 0 ≥ 0.
            return passedArgs.length >= countRequiredLeaves(remote.argsTree ?? argBranch({}))
        }

        log.error(`While processing command "${command}" with passed arguments "${passedArgs.join(", ")}", command not found`)
        return true
    }

    /** A remote command is a service iff at least one node lists it under
     *  `services[]` in its manifest. The aggregator publishes the same
     *  command shape under both `commands` and `services[].command`, so
     *  the name-match here is unambiguous. */
    private _isRemoteService(command: string): boolean {
        if (this.catalog?.mode === 'explicit') {
            return this.catalog.find(command)?.service === true
        }
        const agg = this._manifestAggregator
        if (!agg) return false
        for (const m of agg.listManifests()) {
            // services[] is typed `unknown[]` on AggregatedManifest — it's
            // emitted from the proto NodeManifest where each entry has
            // `command.name`. Defensive cast: anything missing the shape
            // is ignored.
            for (const s of (m.services as Array<{ command?: { name?: string } }>) ?? []) {
                if (s?.command?.name === command) return true
            }
        }
        return false
    }

    isBuiltInCommand(command: string) {
        return BuiltInCommandNames.includes(command)
    }

    isCommandRegistered(command: string) {
        return this.cmd_registry.has(command)
    }

    get RemoteInvoker(): RemoteCmdInvoker | null {
        return this._remoteInvoker
    }

    get SequenceHandler() {
        return this.sequenceHandler!
    }

    get CommandBuilder() {
        return this.cmdBuilder
    }

    get ActiveServices() {
        return this.active_services
    }

    UserActiveServices(userId: string): Array<BaseCommandService<any>> {
        const s = this.active_services.get(userId)
        if (!s) {
            this.active_services.set(userId, [])
        }
        return this.active_services.get(userId)!
    }

    RemoveUserActiveService(userId: string, serviceName: string) {
        const s = this.UserActiveServices(userId)
        const instance = s.find(serv => serv.name === serviceName)
        if (!instance) {
            throw new Error(`No active service "${serviceName}" for user "${userId}" `)
        }
        s.splice(s.indexOf(instance), 1)
        // Detach dashboard (keeps message as final snapshot, doesn't remove reference)
        const dash = this.getDashboard(userId, serviceName)
        if (dash) {
            dash.detach().catch(() => {})
        }
    }

    /** Destroy dashboard and remove reference (for explicit close / wipe) */
    async destroyDashboard(userId: string, serviceName: string) {
        const dash = this.getDashboard(userId, serviceName)
        if (dash) {
            await dash.destroy()
            if (this.dashboards.get(this.dashboardKey(userId, serviceName)) === dash) {
                this.removeDashboard(userId, serviceName)
            }
            this.untrackRunDashboard(userId, dash)
        }
    }

    /** Destroy all dashboards for a user */
    async destroyAllDashboards(userId: string) {
        const runs = this.runDashboards.get(userId)
        if (runs) {
            for (const dashboard of Array.from(runs.keys())) {
                await dashboard.destroy()
                this.untrackRunDashboard(userId, dashboard)
            }
        }
        const keys = Array.from(this.dashboards.keys()).filter(k => k.startsWith(userId + ':'))
        for (const key of keys) {
            const dash = this.dashboards.get(key)
            if (dash) {
                await dash.destroy()
            }
            this.dashboards.delete(key)
        }
    }

    // Dashboard management

    private dashboardKey(userId: string, serviceName: string) {
        return `${userId}:${serviceName}`
    }

    setDashboard(userId: string, serviceName: string, dashboard: ServiceDashboard<UIContextType>) {
        this.dashboards.set(this.dashboardKey(userId, serviceName), dashboard)
    }

    trackRunDashboard(userId: string, serviceName: string, dashboard: ServiceDashboard<UIContextType>): () => void {
        const runs = this.runDashboards.get(userId) ?? new Map()
        runs.set(dashboard, serviceName)
        this.runDashboards.set(userId, runs)
        return () => this.untrackRunDashboard(userId, dashboard)
    }

    private untrackRunDashboard(userId: string, dashboard: ServiceDashboard<UIContextType>): void {
        const runs = this.runDashboards.get(userId)
        if (runs?.delete(dashboard) && runs.size === 0) this.runDashboards.delete(userId)
    }

    getDashboard(userId: string, serviceName: string): ServiceDashboard<UIContextType> | undefined {
        let latest = this.dashboards.get(this.dashboardKey(userId, serviceName))
        for (const [dashboard, name] of this.runDashboards.get(userId) ?? []) {
            if (name === serviceName) latest = dashboard
        }
        return latest
    }

    removeDashboard(userId: string, serviceName: string) {
        this.dashboards.delete(this.dashboardKey(userId, serviceName))
    }

    listUserDashboards(userId: string): Array<{ serviceName: string; dashboard: ServiceDashboard<UIContextType> }> {
        const prefix = userId + ':'
        const out: Array<{ serviceName: string; dashboard: ServiceDashboard<UIContextType> }> = []
        for (const [key, dashboard] of this.dashboards) {
            if (key.startsWith(prefix)) {
                out.push({ serviceName: key.slice(prefix.length), dashboard })
            }
        }
        for (const [dashboard, serviceName] of this.runDashboards.get(userId) ?? []) {
            out.push({ serviceName, dashboard })
        }
        return out
    }

    async UserServiceSessions(userId: string, serviceName: string): Promise<string[]> {
        const cmd = this.getInvokable(serviceName)
        if (isOneShot(cmd.invokable)) {
            return []
        }
        const repos = this._repos
        if (!repos) return []

        const managerId = managerIdFromPrincipal(userId)
        const owner = managerId ? await repos.manager.findById(managerId) : await repos.manager.findByUserId(userId)
        if (!owner) return []
        const account = await repos.account.handleByOwnerId(owner.id)
        if (!account) return []
        const moduleHandle = await account.getModuleByName(serviceName)
        if (!moduleHandle) return []
        const sessions = await moduleHandle.getSessions()
        return sessions.map(s => s.record.name)
    }

    isServiceActive(userId: string, serviceName: string) {
        const services = this.active_services.get(userId)
        if (!services) {
            return false
        }
        return services.map(s => s.name).includes(serviceName)
    }

    getInvokable(command: string): IUICommandEntry<UIContextType> {
        const cb = this.cmd_registry.get(command)
        if (!cb) {
            throw new Error(`Command ${UiUnicodeSymbols.arrowRight} "${command}" not found.`)
        }
        return cb!
    }

    /** Non-throwing variant of `getInvokable`. */
    tryGetInvokable(command: string): IUICommandEntry<UIContextType> | undefined {
        return this.cmd_registry.get(command)
    }

    /** Pool-backed name index when available; falls back to linear walk
     *  for older test fixtures that mock the aggregator without `findCommand`. */
    tryGetRemoteCommand(command: string): RemoteCommandSpec | undefined {
        if (this.catalog?.mode === 'explicit') {
            return this.catalog.find(command)
        }
        const agg = this._manifestAggregator
        if (!agg) return undefined
        if (agg.findCommand) {
            const c = agg.findCommand(command)
            if (!c) return undefined
            return { name: c.name, description: c.description, argsTree: c.args }
        }
        for (const m of agg.listManifests()) {
            for (const c of m.commands) {
                if (c.name === command) {
                    return { name: c.name, description: c.description, argsTree: c.args }
                }
            }
        }
        return undefined
    }

    tryGetDeclaredCommand(command: string) {
        return this.catalog?.find(command)
    }

    /** Resolve `command` to its `ArgTree`, regardless of whether it's
     *  served locally (registry-cached tree) or remotely. The aggregator
     *  decodes remote proto trees once on attach, so this is a plain
     *  pass-through for both. Returns `undefined` for unknown commands. */
    getCommandTree(command: string): ArgTree | undefined {
        const declared = this.catalog?.find(command)
        if (declared) return declared.argsTree
        const local = this.cmd_registry.get(command)
        if (local) return local.argsTree
        const remote = this.tryGetRemoteCommand(command)
        return remote?.argsTree
    }

    public getRegistredServiceNames(): string[] {
        let ret: string[] = []
        this.cmd_registry.forEach((v) => {
            if (isService(v.invokable)) {
                ret.push(v.invokable.name)
            }
        })
        return ret
    }

    public getRegistredCommandNames(): string[] {
        let ret: string[] = []
        for (const [key, value] of this.cmd_registry) {
            if (isOneShot(value.invokable)) {
                ret.push(key)
            }
        }
        return ret
    }

    public toUICommands(): IUICommandProcessed[] {
        const out: IUICommandProcessed[] = []
        for (const [name, entry] of this.cmd_registry) {
            const declared = this.catalog?.find(name)
            out.push({
                command: name,
                description: declared?.description ?? entry.description,
                roles: declared?.roles ?? entry.roles,
                argsTree: declared?.argsTree ?? entry.argsTree,
            })
        }

        const names = this.catalog?.mode === 'explicit'
            ? Array.from(this.catalog.list(), c => c.name)
            : this._manifestAggregator?.listCommandNames?.() ?? this._manifestAggregator?.listManifests()
                .flatMap(manifest => manifest.commands.map(command => command.name)) ?? []
        const localNames = new Set(this.cmd_registry.keys())
        for (const name of new Set(names)) {
            if (localNames.has(name)) continue
            const command = this.tryGetRemoteCommand(name)
            if (command) {
                out.push({
                    command: name,
                    description: command.description,
                    roles: this.rolesFor(name),
                    argsTree: command.argsTree ?? argBranch({}),
                })
            }
        }

        return out
    }

}
