import type { ManagedInvocationSession, ManagedInvocationSessionFactory } from '../../cmdhub/managed-sessions'
import { randomUUID } from 'crypto'
import { NODE_PREFLIGHT_CAPABILITY } from '@cmd-hub/transport'
import type {
    ICmdNodeClient,
    ManifestAggregator,
    PoolMember,
    CmdHubProto,
} from '@cmd-hub/transport'
import type {
    IUI,
    BaseUIContext,
    ISessionLogRepo,
    UiMessage,
    IFileBackend,
    FileHandle,
} from '@cmd-hub/common'
import {
    SessionLogWriter,
    encodeSessionSeed,
    decodeSessionSeed,
    MANAGED_SESSION_CAPABILITY,
    SESSION_SEED_CAPABILITY,
    log,
    reportUnexpectedError,
    managerIdFromPrincipal,
    INVOCATION_INPUT_FILES_CAP,
    MAX_INVOCATION_INPUT_BYTES,
    MAX_INVOCATION_INPUT_FILES,
    walkArgLeaves,
} from '@cmd-hub/common'
import type { InvocationSessionSeeder } from '../../capabilities'
import type { ICommandCompiled } from '../../ui/types/command'
import type { ServiceDashboard } from './dashboard/service-dashboard'
import type { IDashboardRegistry } from './dispatcher'

import { protoToDashboardEvent } from './dashboard/proto-to-dashboard-event'
export { protoToDashboardEvent }
type InvokeClient = CmdHubProto.InvokeClient

class InputDocumentError extends Error {
    constructor(readonly path: string, message: string) { super(message) }
}

/** Per-invocation handle threaded UI → invoker → dashboard factory.
 *  `ctx` rides along opaquely for UI-specific dashboard narrowing. */
export interface UIHandle {
    ctx: unknown
    uiImpl: IUI<BaseUIContext, unknown>
}

export interface RemoteInvokeInput {
    command: string
    args: Record<string, string>
    inputFiles?: ReadonlyMap<string, FileHandle>
    showRunPanel?: boolean
    billableCheckpoint?: () => Promise<void>
    bindServingNode?: (nodeId: string, operatorManagerId?: string, retryFrom?: string) => Promise<void>
    userId: string
    uiHandle: UIHandle
    /** Compatibility key used only by the node's existing service store. */
    storageUserId?: string
    nodeOverride?: string
    canRetry?: () => Promise<boolean>
    /** When set, restricts node picks to those eligible for this UI. */
    uiName?: string
    /** Hub-side dashboard index. The invoker registers the dashboard
     *  here so UI callback handlers can find it; deregisters on every
     *  exit path. Optional only for test harnesses. */
    dashboardRegistry?: IDashboardRegistry<any>
}

export interface RemoteInvokeResult {
    success: boolean
    markup: { text: string }
    messageType?: 'system' | 'builder' | 'dashboard' | 'result'
    /** Set when the node terminated the run with a `validation_failed`
     *  envelope. The dispatcher uses this to focus the parser back onto
     *  the failed leaf instead of treating the run as a regular error. */
    validationFailed?: { argPath: string; message: string; rawValue: string }
    uncertain?: boolean
    /** A terminal event confirmed that the node finished, even on failure. */
    completed?: boolean
}

export interface DashboardSession {
    showRunPanel?: boolean
    sessionId: string
    userId: string
    uiHandle: UIHandle
    command?: string
}

export type DashboardFactory = (session: DashboardSession) => ServiceDashboard<any>

export interface RemoteCmdInvokerDeps {
    aggregator: ManifestAggregator
    client: ICmdNodeClient
    createDashboard: DashboardFactory
    prepareManagedSession?: ManagedInvocationSessionFactory
    isRetryable?: (command: string) => boolean
    seedSession?: InvocationSessionSeeder
    readOperatorOwner?: (nodeId: string) => Promise<string | undefined>
    isNodeActive?: (nodeId: string, command: string) => Promise<boolean>
    /** Optional. When present, every UiMessage seen on the wire is
     *  appended to this repo (batched) and existing entries are
     *  replayed to the dashboard before live events. Skip when no
     *  storage middleware is installed. */
    sessionLogRepo?: ISessionLogRepo
    /** Optional. When present, `file` events are delivered to the UI's
     *  `onFile` hook by reading bytes from this backend. Without it,
     *  file events are dropped with a warning. */
    fileBackend?: IFileBackend
}

/** Fans /command out to a remote cmd-node over gRPC. Picks via the pool,
 *  spins up a ServiceDashboard, pipes InvokeServer events through it, and
 *  wires intercom clicks back. */
export class RemoteCmdInvoker {
    constructor(private readonly deps: RemoteCmdInvokerDeps) {}

    private acceptsInputFiles(member: PoolMember, paths?: Iterable<string>): boolean {
        if (!this.deps.aggregator.getManifest(member.nodeId)?.publishedCapabilities?.includes(INVOCATION_INPUT_FILES_CAP)) return false
        if (!paths) return true
        const accepted = new Set(Array.from(walkArgLeaves(member.command.args))
            .filter(({ leaf }) => leaf.type === 'string' && leaf.displayHint === 'telegram:document')
            .map(({ pathKey }) => pathKey))
        return Array.from(paths).every(path => accepted.has(path))
    }

    hasInputFileProvider(command: string, ui: string): boolean {
        return Boolean(this.deps.fileBackend && this.deps.aggregator.getPool().members(command)
            .some(member => (!member.eligibleUIs || member.eligibleUIs.has(ui)) && this.acceptsInputFiles(member)))
    }

    /** Inspect members without consuming a turn in the execution pool. */
    async preflight(
        command: string, ui: string, values: ReadonlyMap<string, string>,
        documents: readonly string[], signal: AbortSignal,
    ): Promise<string[] | undefined> {
        const { aggregator, client, isNodeActive } = this.deps
        if (!client.preflight || (documents.length && !this.deps.fileBackend)) return
        const pool = aggregator.getPool()
        for (const member of pool.members(command)) {
            if (signal.aborted) return
            const { nodeId, eligibleUIs } = member
            if (eligibleUIs && !eligibleUIs.has(ui)) continue
            if (!aggregator.getManifest(nodeId)?.publishedCapabilities?.includes(NODE_PREFLIGHT_CAPABILITY)) continue
            if (documents.length && !this.acceptsInputFiles(member, documents)) continue
            // Never send all answers to a peer that lacks a validator list.
            if (!member.command.preflightPaths) continue
            if (isNodeActive && !await isNodeActive(nodeId, command)) continue
            if (!pool.members(command).includes(member)) continue
            if (signal.aborted) return
            const requested = new Set(member.command.preflightPaths)
            const args = new Map<string, string>()
            for (const { pathKey, leaf } of walkArgLeaves(member.command.args)) {
                const value = values.get(pathKey)
                if (value !== undefined && requested.has(pathKey) && leaf.displayHint !== 'telegram:document') {
                    args.set(pathKey, value)
                }
            }
            if (!args.size) return []
            const response = await client.preflight(nodeId, { commandName: command, args: Object.fromEntries(args) }, { signal })
            if (signal.aborted || !pool.members(command).includes(member)) return
            return response?.invalidPaths.filter(path => args.has(path))
        }
        return undefined
    }

    private async readInputFiles(inputs: ReadonlyMap<string, FileHandle>): Promise<CmdHubProto.InvokeInputFiles> {
        const backend = this.deps.fileBackend
        if (!backend || inputs.size > MAX_INVOCATION_INPUT_FILES) throw new Error('Input document storage unavailable or too many attachments')
        let remaining = MAX_INVOCATION_INPUT_BYTES
        const files: CmdHubProto.InvokeInputFile[] = []
        for (const [path, handle] of inputs) {
            try {
                if (handle.backend !== backend.name) throw new Error('Unexpected file backend')
                const current = await backend.stat(handle)
                if (current.size > remaining) throw new InputDocumentError(path, 'Input documents exceed the 20 MiB limit per run.')
                const chunks: Buffer[] = []
                for await (const chunk of backend.read(current)) {
                    remaining -= chunk.length
                    if (remaining < 0) throw new InputDocumentError(path, 'Input documents exceed the 20 MiB limit per run.')
                    chunks.push(chunk)
                }
                const data = Buffer.concat(chunks)
                if (data.length !== current.size) throw new Error('Input document size changed')
                files.push({ path, name: current.name, mime: current.mime, data })
            } catch (error) {
                if (error instanceof InputDocumentError) throw error
                throw new InputDocumentError(path, 'The input document is unavailable. Attach it again.')
            }
        }
        return { files }
    }

    private readonly activeCancellations = new Map<string, Set<() => Promise<void>>>()

    async cancelNode(nodeId: string): Promise<void> {
        await Promise.allSettled([...(this.activeCancellations.get(nodeId) ?? [])].map(cancel => cancel()))
    }

    async invoke(input: RemoteInvokeInput): Promise<RemoteInvokeResult> {
        // Keep the worker's invocation ID stable across attempts.
        const sessionId = (input.args.s || input.args.sessionId || randomUUID()).toString()
        const first: { nodeId?: string; retry?: boolean } = {}
        const result = await this.invokeAttempt(input, sessionId, first)
        if (!first.retry || !first.nodeId || input.nodeOverride || !this.deps.isRetryable?.(input.command)) return result

        if (input.canRetry && !await input.canRetry()) return result
        const next: { nodeId?: string } = {}
        const retried = await this.invokeAttempt(input, sessionId, next, first.nodeId)
        return next.nodeId ? retried : result
    }

    private async selectProvider(input: RemoteInvokeInput, retryFrom?: string) {
        const pool = this.deps.aggregator.getPool()
        const excluded = new Set(retryFrom ? [retryFrom] : [])
        if (input.inputFiles?.size) {
            for (const member of pool.members(input.command)) {
                if (!this.acceptsInputFiles(member, input.inputFiles.keys())) excluded.add(member.nodeId)
            }
        }
        const pickOptions = { nodeId: input.nodeOverride, uiName: input.uiName, excluded }
        let pick = pool.pick(input.command, pickOptions)
        const isNodeActive = this.deps.isNodeActive
        while (pick && isNodeActive) {
            if (await isNodeActive(pick.nodeId, input.command) && pool.members(input.command).includes(pick)) break
            excluded.add(pick.nodeId)
            pick = pool.pick(input.command, pickOptions)
        }
        return { pick, pool, isNodeActive }
    }

    private async prepareSession(input: RemoteInvokeInput, sessionId: string, nodeId: string) {
        const managerId = managerIdFromPrincipal(input.userId)
        const managedSession = await this.deps.prepareManagedSession?.({
            managerId, command: input.command, args: input.args,
        })
        const seed = managedSession?.seed ?? (managerId && await this.deps.seedSession?.({
            managerId, command: input.command, sessionId, nodeId,
        }))
        if (!seed) return { managedSession, serviceDataBlob: new Uint8Array() }
        const required = managedSession ? MANAGED_SESSION_CAPABILITY : SESSION_SEED_CAPABILITY
        if (!this.deps.aggregator.getManifest(nodeId)?.publishedCapabilities?.includes(required)) {
            throw new Error('Node does not support session seeding')
        }
        return { managedSession, serviceDataBlob: new Uint8Array(encodeSessionSeed(seed)) }
    }

    private async invokeAttempt(
        input: RemoteInvokeInput, sessionId: string, attempt: { nodeId?: string; retry?: boolean }, retryFrom?: string,
    ): Promise<RemoteInvokeResult> {
        const { pick, pool, isNodeActive } = await this.selectProvider(input, retryFrom)
        if (!pick) {
            const reason = input.inputFiles?.size
                ? `No available node accepts the input documents for /${input.command}.`
                : input.nodeOverride
                ? `node "${input.nodeOverride}" is not an eligible peer for /${input.command}`
                : input.uiName
                    ? `no nodes eligible for /${input.command} from UI "${input.uiName}" — check federationRequires`
                    : `no nodes available for /${input.command}`
            log.warn(`RemoteCmdInvoker: ${reason}`)
            return { success: false, markup: { text: reason }, messageType: 'system' }
        }

        // If the caller passed an explicit session id (via `s=<id>` or
        // `sessionId=<id>`), reuse it — that's how replay-on-resume hooks
        // up to the persisted log. Otherwise generate a fresh UUID.
        attempt.nodeId = pick.nodeId
        const logKey = managerIdFromPrincipal(input.userId) ? `${input.userId}:${sessionId}` : sessionId
        const isResume = !!retryFrom || sessionId === input.args.s || sessionId === input.args.sessionId
        log.info(`RemoteCmdInvoker: /${input.command} → node "${pick.nodeId}" (session=${sessionId}${isResume ? ', resume' : ''})`)
        const dashboard = this.deps.createDashboard({
            sessionId,
            userId: input.userId,
            uiHandle: input.uiHandle,
            command: input.command,
            showRunPanel: input.showRunPanel,
        })
        const untrack = input.dashboardRegistry?.trackRunDashboard?.(input.userId, input.command, dashboard)
        if (!untrack) input.dashboardRegistry?.setDashboard(input.userId, input.command, dashboard)

        const writer = this.deps.sessionLogRepo
            ? new SessionLogWriter(this.deps.sessionLogRepo, logKey)
            : null
        let sawDone = false
        let replayUnsafe = false
        let removeCancellation: (() => void) | undefined
        let forced = false
        let detached = false
        const detachOnce = async (status?: string) => {
            if (detached) return
            detached = true
            try { await dashboard.detach(status) } catch { /* ignore */ }
        }

        try {
            // Replay existing log entries to the dashboard BEFORE attach + before
            // the live event loop so the user sees historical state immediately.
            if (writer) await writer.seedSeqFromExisting()
            if (this.deps.sessionLogRepo && isResume) {
                try {
                    const existing = await this.deps.sessionLogRepo.read(logKey)
                    for (const entry of existing) {
                        const msg = {
                            kind: entry.kind,
                            severity: entry.severity,
                            ...entry.payload,
                        } as unknown as UiMessage
                        dashboard.onEvent({
                            kind: 'uiMessage',
                            message: msg,
                            compatibilityId: entry.compatibilityId,
                            version: entry.version,
                        })
                    }
                    if (existing.length > 0) {
                        log.info(`RemoteCmdInvoker: replayed ${existing.length} log entries for session=${sessionId}`)
                    }
                } catch (e) {
                    log.warn(`RemoteCmdInvoker: replay failed for session=${sessionId}: ${(e as Error).message}`)
                }
            }

            try { await dashboard.attach() } catch { log.warn('RemoteCmdInvoker: could not deliver progress panel') }

            let handle: Awaited<ReturnType<ICmdNodeClient['invoke']>>
            let managedSession: ManagedInvocationSession | undefined
            let lastWrite = 0
            try {
                const inputFiles = input.inputFiles?.size ? await this.readInputFiles(input.inputFiles) : undefined
                let serviceDataBlob: Uint8Array
                try {
                    const session = await this.prepareSession(input, sessionId, pick.nodeId)
                    managedSession = session.managedSession
                    serviceDataBlob = session.serviceDataBlob
                } catch {
                    dashboard.setStage?.('Failed')
                    await detachOnce()
                    return { success: false, markup: { text: 'Could not prepare invocation session data.' }, messageType: 'system' }
                }
                if (input.bindServingNode && this.deps.readOperatorOwner) {
                    const operatorManagerId = await this.deps.readOperatorOwner(pick.nodeId)
                    await input.bindServingNode(pick.nodeId, operatorManagerId, retryFrom)
                }
                if (isNodeActive && (!await isNodeActive(pick.nodeId, input.command) || !pool.members(input.command).includes(pick))) {
                    dashboard.setStage?.('Failed')
                    await detachOnce()
                    return { success: false, markup: { text: `/${input.command} has no available provider.` }, messageType: 'system' }
                }
                handle = await this.deps.client.invoke(pick.nodeId, {
                    sessionId,
                    userId: input.storageUserId ?? input.userId,
                    commandName: input.command,
                    args: input.args,
                    serviceDataBlob,
                    ...(managedSession && { managedSession: true }),
                    ...(input.billableCheckpoint && { billingCheckpointEnabled: true }),
                    ...(inputFiles ? { inputFiles } : {}),
                })
            } catch (e) {
                if (e instanceof InputDocumentError) {
                    dashboard.setStage?.('Failed')
                    await detachOnce()
                    return {
                        success: false, markup: { text: e.message }, messageType: 'system',
                        validationFailed: { argPath: e.path, message: e.message, rawValue: '' },
                    }
                }
                const reference = reportUnexpectedError('Open remote invocation', e)
                dashboard.setStage?.('Failed')
                await detachOnce()
                return {
                    success: false,
                    markup: { text: `Could not start the command. Reference ${reference}.` },
                    messageType: 'system',
                }
            }

            const nodeId = pick.nodeId
            const cancel = async () => {
                if (sawDone) return
                forced = true
                await handle.cancel('Node disabled by administrator')
            }
            const cancellations = this.activeCancellations.get(nodeId) ?? new Set()
            cancellations.add(cancel)
            this.activeCancellations.set(nodeId, cancellations)
            removeCancellation = () => {
                cancellations.delete(cancel)
                if (!cancellations.size) this.activeCancellations.delete(nodeId)
            }
            dashboard.setStage?.('Running')
            dashboard.sendIntercom = async (actionId, args) => {
                replayUnsafe = true
                const msg: InvokeClient = { intercom: { actionId, args } }
                await handle.send(msg)
            }

            let finalText = ''
            let lastText = ''
            let errored = false
            let validationFailure: RemoteInvokeResult['validationFailed']
            for await (const e of handle.events()) {
                if (e.sessionWrite) {
                    replayUnsafe = true
                    try {
                        if (!managedSession || forced || e.sessionWrite.id !== lastWrite + 1) throw new Error()
                        const updates = decodeSessionSeed(e.sessionWrite.updates)
                        if (!updates) throw new Error()
                        await managedSession.write(updates)
                        lastWrite = e.sessionWrite.id
                        await handle.send({ sessionWriteAck: { id: lastWrite } })
                    } catch {
                        await handle.cancel('Managed session write failed').catch(() => undefined)
                        throw new Error('Managed session write failed')
                    }
                    continue
                }
                if (e.billingCheckpoint !== undefined) {
                    replayUnsafe = true
                    if (input.billableCheckpoint) {
                        try {
                            await input.billableCheckpoint()
                            await handle.send({ billingCheckpointAck: {} })
                        } catch (error) {
                            await handle.cancel('Billing checkpoint failed').catch(() => undefined)
                            throw error
                        }
                    }
                    continue
                }
                // ValidationFailed is terminal AND distinct: surface to caller
                // verbatim so the dispatcher can re-prompt the failed leaf.
                // Don't route through the dashboard — the run never started.
                if (e.validationFailed !== undefined) {
                    validationFailure = {
                        argPath: e.validationFailed.argPath,
                        message: e.validationFailed.message,
                        rawValue: e.validationFailed.rawValue,
                    }
                    continue
                }

                const dashEvent = protoToDashboardEvent(e)
                if (dashEvent) dashboard.onEvent(dashEvent)
                if (input.uiName === 'telegram' && dashEvent?.kind === 'uiMessage'
                    && dashEvent.message.kind === 'text' && dashEvent.message.severity !== 'error'
                    && typeof dashEvent.message.text === 'string' && dashEvent.message.text.trim()) {
                    lastText = dashEvent.message.text
                }

                // Persist UiMessages to the session log (batched via writer).
                // Use the wire envelope's compatibilityId/version directly —
                // they're already present, no registry lookup needed.
                if (writer && dashEvent?.kind === 'uiMessage') {
                    writer.record(dashEvent.message, {
                        compatibilityId: dashEvent.compatibilityId,
                        version: dashEvent.version,
                    })
                }

                // File delivery: read bytes from the hub-side backend and
                // hand them to the UI's onFile hook. Errors here don't
                // tear down the run — log and continue.
                if (dashEvent?.kind === 'file') {
                    replayUnsafe = true
                    dashboard.setStage?.('Finishing')
                    void this._deliverFile(input, dashEvent.handle as FileHandle).catch((err: unknown) => {
                        log.warn(`RemoteCmdInvoker: file delivery failed: ${(err as Error)?.message ?? err}`)
                    })
                }

                // Track terminal failure: any error-severity UiMessage marks
                // the run as errored so the post-stream finalize state knows
                // to flag the failure even if `done` is missing.
                if (e.uiMessage?.severity === 'error') {
                    errored = true
                    if (!finalText) {
                        try {
                            const parsed = JSON.parse(Buffer.from(e.uiMessage.payloadJson).toString('utf8')) as { text?: string }
                            finalText = parsed.text ?? ''
                        } catch {
                            finalText = `[malformed envelope: kind=${e.uiMessage.kind}]`
                        }
                    }
                }
                if (e.done !== undefined) {
                    sawDone = true
                    finalText = e.done.finalMessage || (errored ? finalText : '')
                }
            }
            if (forced) {
                await detachOnce('Interrupted')
                return { success: false, markup: { text: 'Node disabled during execution.' }, uncertain: true }
            }
            if (validationFailure) {
                dashboard.setStage?.('Failed')
                await detachOnce()
                return {
                    success: false,
                    markup: { text: `${validationFailure.argPath}: ${validationFailure.message}` },
                    messageType: 'system',
                    validationFailed: validationFailure,
                }
            }
            attempt.retry = !sawDone && !replayUnsafe && !managedSession && (!errored || handle.interrupted?.() === true)
            if (errored) {
                if (!sawDone) {
                    dashboard.setStage?.('Failed')
                    await detachOnce()
                }
                return {
                    success: false,
                    markup: { text: finalText || 'command failed' },
                    messageType: 'dashboard',
                    completed: sawDone,
                    uncertain: !sawDone,
                }
            }
            if (!sawDone) {
                await detachOnce('Interrupted')
                return {
                    success: false,
                    markup: { text: 'The connection ended before completion could be confirmed.' },
                    messageType: 'system',
                    uncertain: true,
                }
            }
            return { success: true, markup: { text: finalText || lastText }, messageType: 'dashboard' }
        } finally {
            removeCancellation?.()
            // Final flush so the trailing batch lands, on every exit path.
            if (writer) {
                try { await writer.close() } catch { /* logged inside */ }
            }
            if (!sawDone) await detachOnce('Interrupted')
            // Only remove our own entry: a newer run of the same command may
            // have registered its dashboard under the same key.
            if (untrack) {
                untrack()
            } else if (input.dashboardRegistry?.getDashboard(input.userId, input.command) === dashboard) {
                input.dashboardRegistry.removeDashboard(input.userId, input.command)
            }
        }
    }

    /** Read bytes for `handle` from the hub-side `IFileBackend` and hand
     *  them to the UI's `onFile`. No-op (with a debug log) when either
     *  the backend isn't published or the UI plugin doesn't implement
     *  the hook. Errors in `onFile` propagate so the caller can log. */
    private async _deliverFile(
        input: RemoteInvokeInput,
        handle: FileHandle,
    ): Promise<void> {
        const backend = this.deps.fileBackend
        if (!backend) {
            log.warn(
                `RemoteCmdInvoker: received a file event for "${handle.name}" but ` +
                'no IFileBackend is published on the hub — install a storage middleware ' +
                'that provides CAP_FileBackend (e.g. GridFsStorageMiddleware).',
            )
            return
        }
        const onFile = input.uiHandle.uiImpl.onFile?.bind(input.uiHandle.uiImpl)
        if (!onFile) {
            log.debug(
                `RemoteCmdInvoker: UI "${input.uiHandle.uiImpl.ContextType()}" does not ` +
                `implement onFile — dropping "${handle.name}" (${handle.size}B)`,
            )
            return
        }
        const read = () => backend.read(handle)
        await onFile(input.userId, handle, read(), { command: input.command, read })
    }

    /** Convenience overload: hand the invoker a compiled-builder result
     *  and it ships `compiled.raw` (the slash-delimited dot-path map)
     *  straight as the proto `args` map.
     *
     *  `dashboardRegistry` is the dispatcher that owns this invocation —
     *  one invoker is shared across UIs but each UI carries its own
     *  dispatcher, so the registry must be threaded per-call. */
    async invokeLegacy<Ctx extends BaseUIContext>(
        userId: string,
        compiled: ICommandCompiled,
        ctx: Ctx,
        uiImpl: IUI<Ctx, unknown>,
        dashboardRegistry?: IDashboardRegistry<any>,
        billableCheckpoint?: () => Promise<void>,
        bindServingNode?: RemoteInvokeInput['bindServingNode'],
        canRetry?: RemoteInvokeInput['canRetry'],
    ): Promise<RemoteInvokeResult> {
        return this.invoke({
            command: compiled.command,
            args: Object.fromEntries(compiled.raw),
            inputFiles: compiled.inputFiles,
            showRunPanel: compiled.showRunPanel,
            userId,
            uiHandle: { ctx, uiImpl },
            storageUserId: String(ctx.manager.userId),
            uiName: uiImpl.ContextType(),
            dashboardRegistry,
            ...(billableCheckpoint && { billableCheckpoint }),
            ...(bindServingNode && { bindServingNode }),
            ...(canRetry && { canRetry }),
        })
    }
}
