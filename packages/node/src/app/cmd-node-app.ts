import { reportUnexpectedError } from '@cmd-hub/common'
import { z } from 'zod'
import { EventEmitter } from 'events'
import {
    Application,
    ApplicationOptions,
    AppMiddleware,
    BaseCommandService,
    CAP_ServiceStore,
    ConfigContributor,
    CommandRegistration,
    Phase,
    log,
    getCmdServiceMeta,
    getCmdOneShotMeta,
    bindArgsForSpec,
    makeCmdOneShotContext,
    decodeSessionSeed,
    invocationServiceStore,
    buildArgTreeFromClass,
    argBranch,
    unflattenArgs,
    CmdOneShotSpec,
    uiMessageKindCap,
    walkArgLeaves,
    INVOCATION_INPUT_FILES_CAP,
    MAX_INVOCATION_INPUT_BYTES,
    MAX_INVOCATION_INPUT_FILES,
    type InvocationInputFile,
    type ArgTree,
    type ArgBranch,
    type ArgLeaf,
} from '@cmd-hub/common'
import { CmdHubProto, treeToProto } from '@cmd-hub/transport'
import { hardwareInfo } from '../manifest/hardware-info'
import type { IExecutor, RunnableService } from '../runtime/invoke-server'
import { leafFailures, runLeafValidators, ValidationFailedError } from '../runtime/validate-args'
import { CAP_NodeManifest, CAP_NodeExecutor, CAP_NodePreflight, CAP_NodeSessionSeed, CAP_NodeManagedSession } from '../capabilities'

type NodeManifest = CmdHubProto.NodeManifest
type ProtoCommand = CmdHubProto.Command
type InvokeStart = CmdHubProto.InvokeStart

function preflightFields(tree: ArgTree) {
    const paths = Array.from(walkArgLeaves(tree))
        .filter(({ leaf }) => leaf.validator && !isInputDocument(leaf))
        .map(({ pathKey }) => pathKey)
    return { paths }
}

function isInputDocument(leaf: ArgLeaf): boolean {
    return leaf.type === 'string' && leaf.displayHint === 'telegram:document'
}

function bindInputFiles(start: InvokeStart, tree: ArgTree, prefix = ''): ReadonlyMap<string, InvocationInputFile> {
    const schema = new Map(Array.from(walkArgLeaves(tree))
        .filter(({ leaf }) => isInputDocument(leaf))
        .map(({ pathKey, leaf }) => [prefix + pathKey, leaf]))
    const files = start.inputFiles?.files ?? []
    if (files.length > MAX_INVOCATION_INPUT_FILES) throw new Error('Too many input documents')
    let remaining = MAX_INVOCATION_INPUT_BYTES
    const bound = new Map<string, InvocationInputFile>()
    for (const { path, name, mime, data } of files) {
        const key = path.slice(prefix.length)
        if (!schema.has(path) || bound.has(key) || !name || name.length > 255 || mime.length > 255) {
            throw new ValidationFailedError(path, 'Invalid input document', '')
        }
        remaining -= data.byteLength
        if (remaining < 0) throw new Error('Input documents exceed the byte limit')
        bound.set(key, { name, mime, data })
    }
    for (const [path, leaf] of schema) {
        if ((leaf.required || Object.hasOwn(start.args, path)) && !bound.has(path.slice(prefix.length))) {
            throw new ValidationFailedError(path, 'Attach a document to this field', '')
        }
    }
    return bound
}

interface HubConfigFragment {
    hub?: Record<'nodeId' | 'nodeName' | 'version', unknown>
}

export interface ServiceConstructorInput {
    args: unknown
    intercom: unknown
    sessionId: string
    sessionData: Record<string, unknown>
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ServiceClass = new (...args: any[]) => RunnableService

export interface ServiceClassWithOptionalConfig extends ServiceClass {
    configNamespace?: string
    configSchema?: z.ZodType<unknown>
}

export type CmdRegistrable = ServiceClassWithOptionalConfig | CmdOneShotSpec

export interface CmdNodeAppOptions<Cfg>
    extends Omit<ApplicationOptions<Cfg>, 'baseSchema'> {
    baseSchema?: ApplicationOptions<Cfg>['baseSchema']
    nodeId?: string
    nodeName?: string
    version?: string
}

/** Split a flat dot-path-keyed wire-args map by top-level slice prefix.
 *  Keys not matching any prefix land in a `_unprefixed` bucket the caller
 *  ignores. Used to feed `unflattenArgs` per-slice with the right sub-map. */
function sliceArgsByPrefix<P extends string>(
    args: { [k: string]: string },
    prefixes: readonly P[],
): Record<P, Map<string, string>> {
    const out = {} as Record<P, Map<string, string>>
    for (const p of prefixes) out[p] = new Map<string, string>()
    for (const [k, v] of Object.entries(args)) {
        for (const p of prefixes) {
            const head = `${p}/`
            if (k.startsWith(head)) {
                out[p].set(k.slice(head.length), v)
                break
            }
            if (k === p) {
                // root-leaf at the slice level — single-key entry
                out[p].set('', v)
                break
            }
        }
    }
    return out
}

function buildServiceTree(cls: unknown): ArgTree {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const meta = getCmdServiceMeta(cls as any)
    if (!meta) {
        throw new Error(`buildServiceTree: class is not decorated with @CmdService`)
    }
    const slices: Record<string, ArgTree> = {
        args: buildArgTreeFromClass(meta.args),
        intercom: buildArgTreeFromClass(meta.intercom),
    }
    return argBranch(slices, { description: meta.description }) as ArgBranch
}

/** Wraps a `CmdOneShotSpec` as a `RunnableService` so the
 *  executor/event-adapter pipeline works unchanged. */
function makeOneShotService(
    spec: CmdOneShotSpec,
    start: InvokeStart,
    app: Application<unknown>,
    inputFiles: ReadonlyMap<string, InvocationInputFile>,
    billableCheckpoint?: () => Promise<void>,
): RunnableService {
    const ee = new EventEmitter()
    const ctx = makeCmdOneShotContext({
        args: bindArgsForSpec(spec, start.args),
        userId: start.userId,
        sessionId: start.sessionId,
        sessionSeed: decodeSessionSeed(start.serviceDataBlob),
        registry: app,
        inputFiles,
        billableCheckpoint,
        emit: (event) => {
            // Translate the OneShot context's free-form text events into
            // the unified `uiMessage` channel — there's no legacy text
            // event on the service emitter anymore.
            if (event.kind === 'message') {
                ee.emit('uiMessage', { kind: 'text', text: event.text })
            } else {
                ee.emit('uiMessage', { kind: 'text', text: event.text, severity: 'error' })
            }
        },
    })

    return {
        on: ee.on.bind(ee),
        off: ee.off.bind(ee),
        emit: ee.emit.bind(ee),
        async receiveMsg(_id: string, _args: string[]): Promise<void> { /* one-shot: no intercom */ },
        async run(): Promise<void> {
            try {
                await spec.invokable(ctx)
                ee.emit('done', '')
            } catch (error) {
                const text = `Command failed. Reference ${reportUnexpectedError('Node command execution', error)}.`
                ee.emit('uiMessage', { kind: 'text', text, severity: 'error' })
                ee.emit('done', '')
            }
        },
    }
}

/** Node-side Application: register `@CmdService`/`@CmdOneShot` classes or
 *  `CmdOneShot({...})` specs via `.useCommand(...)`, wire HubClient +
 *  InvokeServer middlewares, then `Initialize()`/`run()`. */
export class CmdNodeApp<Cfg = unknown> extends Application<Cfg> {
    private readonly _nodeIdOverride?: string
    private readonly _nodeNameOverride?: string
    private readonly _versionOverride?: string

    private readonly _serviceClasses: Map<string, ServiceClassWithOptionalConfig> = new Map()
    private readonly _functionCommands: Map<string, CmdOneShotSpec> = new Map()
    private _cachedManifest: NodeManifest | null = null

    constructor(opts: CmdNodeAppOptions<Cfg> = {}) {
        const baseSchema: z.ZodType<unknown> = opts.baseSchema ?? z.object({}).passthrough()
        super({
            arguments: opts.arguments,
            configPath: opts.configPath,
            baseSchema,
            inlineConfig: opts.inlineConfig,
            validateConfig: opts.validateConfig,
            name: opts.name ?? (opts.nodeId ? `cmd-node-${opts.nodeId}` : 'cmd-node'),
        })
        this._nodeIdOverride = opts.nodeId
        this._nodeNameOverride = opts.nodeName
        this._versionOverride = opts.version
    }

    override async loadConfig(): Promise<Cfg> {
        const config = await super.loadConfig()
        const hub = (config as HubConfigFragment | null)?.hub
        for (const [key, override] of [
            ['nodeId', this._nodeIdOverride],
            ['nodeName', this._nodeNameOverride],
            ['version', this._versionOverride],
        ] as const) {
            if (override !== undefined && hub?.[key] !== undefined && override !== hub[key]) {
                throw new Error(`CmdNodeApp: constructor ${key} conflicts with hub.${key}`)
            }
        }
        return config
    }

    get nodeId(): string {
        return this._nodeIdOverride ?? this._requireHubField('nodeId')
    }
    get nodeName(): string {
        return this._nodeNameOverride ?? this._requireHubField('nodeName')
    }
    get nodeVersion(): string {
        return this._versionOverride ?? this._requireHubField('version')
    }

    private _requireHubField(key: 'nodeId' | 'nodeName' | 'version'): string {
        const cfg = this.config
        const hub = (cfg !== null && typeof cfg === 'object')
            ? (cfg as HubConfigFragment).hub
            : undefined
        const v = hub?.[key]
        if (typeof v !== 'string' || v.length === 0) {
            throw new Error(
                `CmdNodeApp: config.hub.${key} is missing — either pass it via constructor opts or declare it in config.json`,
            )
        }
        return v
    }

    useCommand(reg: CmdRegistrable): this {
        if (typeof reg === 'object' && typeof (reg as CmdOneShotSpec).invokable === 'function') {
            this._registerOneShot(reg as CmdOneShotSpec)
            return this
        }

        const cmdMeta = getCmdOneShotMeta(reg)
        if (cmdMeta) {
            this._registerOneShot(cmdMeta)
            return this
        }

        const cls = reg as ServiceClassWithOptionalConfig
        const meta = getCmdServiceMeta(cls)
        if (!meta) {
            throw new Error(
                `CmdNodeApp.useCommand: ${cls.name ?? '(anon)'} is not decorated with @CmdService or @CmdOneShot`,
            )
        }
        if (this._serviceClasses.has(meta.name) || this._functionCommands.has(meta.name)) {
            throw new Error(`CmdNodeApp.useCommand: duplicate command name "${meta.name}"`)
        }
        this._serviceClasses.set(meta.name, cls)
        this._cachedManifest = null
        return this
    }

    useCommands(arr: readonly CmdRegistrable[]): this {
        for (const reg of arr) this.useCommand(reg)
        return this
    }

    private _registerOneShot(spec: CmdOneShotSpec): void {
        if (this._functionCommands.has(spec.name) || this._serviceClasses.has(spec.name)) {
            throw new Error(`CmdNodeApp.useCommand: duplicate command name "${spec.name}"`)
        }
        this._functionCommands.set(spec.name, spec)
        this._cachedManifest = null
    }

    get services(): ReadonlyMap<string, ServiceClassWithOptionalConfig> {
        return this._serviceClasses
    }

    get functionCommands(): ReadonlyMap<string, CmdOneShotSpec> {
        return this._functionCommands
    }

    async buildManifest(): Promise<NodeManifest> {
        const commands: ProtoCommand[] = []
        const serviceCommands: ProtoCommand[] = []
        let acceptsInputFiles = false
        for (const [, cls] of this._serviceClasses) {
            const meta = getCmdServiceMeta(cls)
            if (!meta) continue
            const tree = buildServiceTree(cls)
            acceptsInputFiles ||= Array.from(walkArgLeaves(tree)).some(({ pathKey, leaf }) =>
                pathKey.startsWith('args/') && isInputDocument(leaf))
            const cmd: ProtoCommand = {
                name: meta.name,
                compatibilityId: meta.compatibilityId,
                version: meta.version,
                description: meta.description,
                args: treeToProto(tree),
                preflightFields: preflightFields(tree),
                aliases: [],
                requires: (meta.requires ?? []).map(k => k as string),
            }
            commands.push(cmd)
            serviceCommands.push(cmd)
        }
        for (const [, spec] of this._functionCommands) {
            const tree: ArgTree = spec.argsClass
                ? buildArgTreeFromClass(spec.argsClass)
                : argBranch({})
            acceptsInputFiles ||= Array.from(walkArgLeaves(tree)).some(({ leaf }) => isInputDocument(leaf))
            commands.push({
                name: spec.name,
                compatibilityId: spec.compatibilityId,
                version: spec.version,
                description: spec.description,
                args: treeToProto(tree),
                preflightFields: preflightFields(tree),
                aliases: [],
                requires: (spec.requires ?? []).map(k => k as string),
            })
        }
        return {
            nodeId: this.nodeId,
            nodeName: this.nodeName,
            version: this.nodeVersion,
            commands,
            // services[] carries ONLY @CmdService classes — function commands
            // (one-shots) live in commands[] but not here. The hub uses this
            // distinction to decide whether to always open the builder.
            services: serviceCommands.map((c) => ({
                command: c,
                intercomActions: [],
                caps: { supportsPause: false, supportsStop: true },
            })),
            configs: [],
            hardware: hardwareInfo(),
            metrics: { gauges: [], counters: [], histograms: [] },
            publishedCapabilities: [
                ...(acceptsInputFiles ? [INVOCATION_INPUT_FILES_CAP] : []),
                ...this.manifestSnapshot().capabilities.map(c => c.key),
                // One cap per UiMessage kind this node may emit. UIs whose
                // `federationRequires.supported` lists matching caps render
                // those kinds natively; UIs missing a kind get a warning at
                // attach time and the dashboard falls back to text.
                ...this.nodeUiMessageRegistry.registeredKinds().map(kind => uiMessageKindCap(kind) as string),
            ],
        }
    }

    protected buildExecutor(): IExecutor {
        const serviceClasses = this._serviceClasses
        const functionCommands = this._functionCommands
        const getCachedManifest = (): NodeManifest => {
            if (!this._cachedManifest) {
                throw new Error(
                    'CmdNodeApp.executor.getManifest: manifest not yet built — ' +
                    'Initialize() must complete before the executor handles RPCs',
                )
            }
            return this._cachedManifest
        }
        const app = this

        return {
            preflight({ commandName, args }) {
                const invalidPaths: string[] = []
                const check = (tree: ArgTree, prefix = '') => {
                    for (const { path } of leafFailures(tree, args, prefix)) invalidPaths.push(path)
                }
                const fn = functionCommands.get(commandName)
                if (fn) {
                    if (fn.argsClass) check(buildArgTreeFromClass(fn.argsClass))
                } else {
                    const cls = serviceClasses.get(commandName)
                    if (!cls) return undefined
                    const meta = getCmdServiceMeta(cls)!
                    check(buildArgTreeFromClass(meta.args), 'args/')
                    check(buildArgTreeFromClass(meta.intercom), 'intercom/')
                }
                return { invalidPaths }
            },
            async createService(start: InvokeStart, checkpoint?: () => Promise<void>, writeSession?: (updates: Record<string, unknown>) => Promise<void>): Promise<RunnableService> {
                const fnSpec = functionCommands.get(start.commandName)
                if (fnSpec) {
                    if (start.managedSession) throw new Error('Managed sessions require a command service')
                    const tree = fnSpec.argsClass ? buildArgTreeFromClass(fnSpec.argsClass) : argBranch({})
                    const inputFiles = bindInputFiles(start, tree)
                    runLeafValidators(tree, start.args)
                    return makeOneShotService(fnSpec, start, app, inputFiles, checkpoint)
                }
                const cls = serviceClasses.get(start.commandName)
                if (!cls) {
                    throw new Error(`no service registered for command "${start.commandName}"`)
                }
                const meta = getCmdServiceMeta(cls)!
                // `start.args` is a flat slash-keyed wire map across the
                // whole service tree (e.g. args/aiAgent/model, intercom/pause).
                // Split by slice prefix, then unflatten each slice's
                // sub-map against its own tree to produce typed objects.
                // Validate per slice BEFORE materializing the service so a
                // bad value is caught before any constructor side effects.
                const argsTree = buildArgTreeFromClass(meta.args)
                const intercomTree = buildArgTreeFromClass(meta.intercom)
                const inputFiles = bindInputFiles(start, argsTree, 'args/')
                runLeafValidators(argsTree, start.args, 'args/')
                runLeafValidators(intercomTree, start.args, 'intercom/')

                const sliced = sliceArgsByPrefix(start.args, ['args', 'intercom'])
                const args = unflattenArgs(argsTree, sliced.args)
                const intercom = unflattenArgs(intercomTree, sliced.intercom)
                const sessionSeed = decodeSessionSeed(start.serviceDataBlob)
                const input: ServiceConstructorInput = {
                    args, intercom,
                    sessionId: start.sessionId,
                    sessionData: sessionSeed ?? {},
                }
                // `name` is persisted into `account_modules.name` as a string,
                // so pass the registered command name (not `input`).
                const service = new cls(start.userId, input, start.commandName)
                if (start.managedSession) {
                    if (!(service instanceof BaseCommandService) || !writeSession || !sessionSeed) {
                        throw new Error('Managed session service is unavailable')
                    }
                    service.setInvocationStore(invocationServiceStore(sessionSeed, writeSession))
                }
                if (inputFiles.size) {
                    if (!(service instanceof BaseCommandService)) throw new Error('Service cannot accept input documents')
                    service.setInvocationInputFiles(inputFiles)
                }
                if (checkpoint && service instanceof BaseCommandService) service.setInvocationCheckpoint(checkpoint)
                return service
            },
            getManifest(): NodeManifest {
                return getCachedManifest()
            },
        }
    }

    protected _collectSubclassContributors(): ConfigContributor[] {
        const out: ConfigContributor[] = []
        const seen = new Set<string>()
        for (const [, cls] of this._serviceClasses) {
            const ns = cls.configNamespace
            const schema = cls.configSchema
            if (!ns || !schema) continue
            // Duplicates fall through; Application._buildMergedSchema reports them.
            seen.add(ns)
            out.push({ namespace: ns, schema })
        }
        return out
    }

    protected _collectRegisteredCommands(): CommandRegistration[] {
        const out: CommandRegistration[] = []
        for (const [, cls] of this._serviceClasses) {
            const meta = getCmdServiceMeta(cls)
            if (!meta) continue
            out.push({
                name: meta.name,
                requires: (meta.requires ?? []).map(k => k as string),
            })
        }
        for (const [, spec] of this._functionCommands) {
            out.push({
                name: spec.name,
                requires: (spec.requires ?? []).map(k => k as string),
            })
        }
        return out
    }

    async Initialize(): Promise<void> {
        const executor = this.buildExecutor()
        this.provide(CAP_NodeExecutor, executor)
        if (executor.preflight) this.provide(CAP_NodePreflight, true)
        this.provide(CAP_NodeSessionSeed, true)
        this.provide(CAP_NodeManagedSession, true)
        // Manifest is built at BeforeServices, after Storage/Transport caps
        // have published — building earlier would ship an empty
        // publishedCapabilities and break UI federationRequires checks.
        this._installManifestRefreshHook()
        await super.Initialize()
    }

    private _installManifestRefreshHook(): void {
        const refresh: AppMiddleware = {
            name: 'CmdNodeAppManifestRefresh',
            phase: Phase.BeforeServices,
            install: async (app) => {
                this._cachedManifest = await this.buildManifest()
                this.provide(CAP_NodeManifest, this._cachedManifest)
                log.info(
                    `CmdNodeAppManifestRefresh: refreshed CAP_NodeManifest with ` +
                    `${this._cachedManifest.publishedCapabilities.length} published caps`,
                )
                const store = app.get(CAP_ServiceStore)
                if (store) {
                    BaseCommandService.setStore(store)
                    log.info('CmdNodeAppManifestRefresh: wired BaseCommandService.setStore from CAP_ServiceStore')
                }
            },
        }
        this.use(refresh)
    }

    run(): Promise<void> {
        return this.stopped
    }

    async getManifest(): Promise<NodeManifest> {
        return this._cachedManifest ?? (await this.buildManifest())
    }
}
