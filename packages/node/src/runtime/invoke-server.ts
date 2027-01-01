import { encodeSessionSeed, reportUnexpectedError, type SessionSeed } from '@cmd-hub/common'
import * as grpc from '@grpc/grpc-js'
import type { INodeUiMessageRegistry } from '@cmd-hub/common'
import { CmdHubProto } from '@cmd-hub/transport'
import { adaptService } from './event-adapter'
import { dispatchIntercom } from './intercom-dispatch'
import { ValidationFailedError } from './validate-args'

/** RPC-level errors (duplicate InvokeStart, invoke handler crash, etc.)
 *  ride the same UiMessageEnvelope channel as service-emitted errors so
 *  the hub has one wire path to decode. severity='error' tags them as
 *  operator-visible failures. */
function rpcErrorEnvelope(seq: number, text: string): CmdHubProto.InvokeServer {
    return {
        seq,
        uiMessage: {
            kind: 'text',
            payloadJson: Buffer.from(JSON.stringify({ text })),
            severity: 'error',
            compatibilityId: 'cmd-hub.builtin.text',
            version: '1.0.0',
        },
    }
}

function validationFailedEnvelope(seq: number, err: ValidationFailedError): CmdHubProto.InvokeServer {
    return {
        seq,
        validationFailed: {
            argPath: err.argPath,
            message: err.reason,
            rawValue: err.rawValue,
        },
    }
}

type InvokeStart = CmdHubProto.InvokeStart
type InvokeClient = CmdHubProto.InvokeClient
type InvokeServer = CmdHubProto.InvokeServer
type ConfigReloadRequest = CmdHubProto.ConfigReloadRequest
type ConfigReloadResponse = CmdHubProto.ConfigReloadResponse
type GetManifestRequest = CmdHubProto.GetManifestRequest
type NodeManifest = CmdHubProto.NodeManifest

/**
 * Minimal contract the invoke server needs from a "running service":
 *   - event-emitter-shaped `on`/`off`/`emit` so adaptService can splice events
 *     onto the stream. Loose-typed on purpose — concrete services may use a
 *     TypedEventEmitter with a narrow event map and TS variance makes a full
 *     `extends EventEmitter` constraint reject those subclasses.
 *   - receiveMsg() so dispatchIntercom can forward intercom/cancel
 *   - run() to kick off the actual work
 *   - optional terminate() + Initialize() for clean lifecycle
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface RunnableService {
    on(event: string, listener: (...args: any[]) => void): unknown
    off(event: string, listener: (...args: any[]) => void): unknown
    emit(event: string, ...args: any[]): boolean
    receiveMsg(actionId: string, args: string[]): Promise<void>
    run(): Promise<void>
    terminate?(): Promise<void>
    Initialize?(): Promise<void>
}

/**
 * An executor knows how to materialize a `RunnableService` from an InvokeStart
 * (command name, userId, args, serviceDataBlob). CmdNodeApp builds an executor
 * over its registered services; tests pass an in-memory stub.
 */
export interface IExecutor {
    preflight?(request: CmdHubProto.PreflightRequest): CmdHubProto.PreflightResponse | undefined
    createService(start: InvokeStart, checkpoint?: () => Promise<void>, writeSession?: (updates: Record<string, unknown>) => Promise<void>): Promise<RunnableService>
    /** Manifest accessor used by the GetManifest RPC. */
    getManifest(): NodeManifest
    /** Optional hook used by the ConfigReload RPC. */
    reloadConfig?(moduleName: string): Promise<boolean>
}

export interface MakeInvokeServerImplOptions {
    executor: IExecutor
    /** Registry the event-adapter consults to look up `compatibilityId` /
     *  `version` for outgoing UiMessage envelopes. */
    nodeUiMessageRegistry: INodeUiMessageRegistry
    /** When set, every call must pass this check (the node middleware uses
     *  it to accept only the hub's certificate). */
    authorizeCall?: (call: grpc.ServerUnaryCall<unknown, unknown> | grpc.ServerDuplexStream<unknown, unknown>) => boolean
}

/**
 * Build the `CmdNodeServiceServer` gRPC impl. The returned object is what
 * `grpc.Server.addService(CmdNodeServiceService, impl)` expects.
 */
export function makeInvokeServerImpl(
    opts: MakeInvokeServerImplOptions,
): CmdHubProto.CmdNodeServiceServer {
    const { executor, nodeUiMessageRegistry, authorizeCall } = opts
    const denied = (): grpc.ServiceError => Object.assign(new Error('caller is not the hub'), {
        code: grpc.status.PERMISSION_DENIED, details: 'caller is not the hub', metadata: new grpc.Metadata(),
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const allowed = (call: grpc.ServerUnaryCall<any, any> | grpc.ServerDuplexStream<any, any>): boolean =>
        !authorizeCall || authorizeCall(call)

    return {
        preflight(call, callback) {
            if (!allowed(call)) return callback(denied())
            if (call.cancelled) return
            if (!executor.preflight) return callback({ code: grpc.status.UNIMPLEMENTED })
            let result
            try {
                result = executor.preflight(call.request)
            } catch {
                return callback({ code: grpc.status.INTERNAL, details: 'Preflight failed' })
            }
            if (!result) return callback({ code: grpc.status.NOT_FOUND, details: 'Unknown command' })
            callback(null, result)
        },
        invoke(call: grpc.ServerDuplexStream<InvokeClient, InvokeServer>) {
            if (!allowed(call)) { call.emit('error', denied()); return }
            let svc: RunnableService | null = null
            let stopAdapter: (() => void) | null = null
            let started = false
            let cancelled = false
            let closed = false
            let checkpoint: Promise<void> | undefined
            let acknowledgeCheckpoint: (() => void) | undefined
            let rejectCheckpoint: ((reason: Error) => void) | undefined

            let sessionSequence = 0
            let sessionQueue = Promise.resolve()
            let pendingWrite: { id: number; resolve: () => void; reject: (error: Error) => void } | undefined
            const interruptWrite = () => {
                pendingWrite?.reject(new Error('Managed session write was interrupted'))
                pendingWrite = undefined
            }
            const writeSession = (updates: Record<string, unknown>): Promise<void> => {
                sessionQueue = sessionQueue.then(() => {
                    if (closed || cancelled) throw new Error('Managed session stream is closed')
                    const bytes = encodeSessionSeed(updates as SessionSeed)
                    const id = ++sessionSequence
                    return new Promise<void>((resolve, reject) => {
                        pendingWrite = { id, resolve, reject }
                        writer({ seq: 0, sessionWrite: { id, updates: bytes } })
                    })
                })
                return sessionQueue
            }

            const closeStream = () => {
                if (closed) return
                closed = true
                interruptWrite()
                rejectCheckpoint?.(new Error('Billing checkpoint was interrupted'))
                try { call.end() } catch { /* ignore */ }
                if (stopAdapter) { try { stopAdapter() } catch { /* ignore */ } stopAdapter = null }
            }

            const writer = (msg: InvokeServer) => {
                if (closed) return
                try { call.write(msg) } catch { /* stream already dead */ }
                // Both `done` and `validationFailed` are terminal — flush
                // and close the stream so the hub doesn't keep waiting.
                if (msg.done !== undefined || msg.validationFailed !== undefined) {
                    closeStream()
                }
            }

            const requestCheckpoint = (): Promise<void> => {
                if (closed || cancelled) return Promise.reject(new Error('Billing checkpoint stream is closed'))
                if (!checkpoint) {
                    checkpoint = new Promise((resolve, reject) => {
                        acknowledgeCheckpoint = resolve
                        rejectCheckpoint = reject
                    })
                    writer({ seq: 0, billingCheckpoint: {} })
                }
                return checkpoint
            }

            call.on('data', (msg: InvokeClient) => {
                void (async () => {
                    try {
                        if (msg.start !== undefined) {
                            if (started) {
                                writer(rpcErrorEnvelope(0, 'duplicate InvokeStart on the same stream'))
                                closeStream()
                                return
                            }
                            started = true
                            try {
                                svc = msg.start.managedSession
                                    ? await executor.createService(msg.start, msg.start.billingCheckpointEnabled ? requestCheckpoint : undefined, writeSession)
                                    : msg.start.billingCheckpointEnabled
                                        ? await executor.createService(msg.start, requestCheckpoint)
                                        : await executor.createService(msg.start)
                            } catch (err) {
                                // Distinguish authoritative arg-validation
                                // failure from a generic createService crash:
                                // the hub re-prompts the failed leaf instead
                                // of treating the run as a hard error.
                                if (err instanceof ValidationFailedError) {
                                    writer(validationFailedEnvelope(0, err))
                                } else {
                                    writer(rpcErrorEnvelope(0, `Service initialization failed. Reference ${reportUnexpectedError('Node service initialization', err)}.`))
                                }
                                closeStream()
                                return
                            }
                            if (cancelled) {
                                // The hub cancelled or hung up while we were
                                // still creating the service: never start it.
                                if (typeof svc.terminate === 'function') {
                                    try { await svc.terminate() } catch { /* ignore */ }
                                }
                                closeStream()
                                return
                            }
                            stopAdapter = adaptService(svc, writer, nodeUiMessageRegistry)
                            if (typeof svc.Initialize === 'function') {
                                try { await svc.Initialize() } catch (err) {
                                    writer(rpcErrorEnvelope(0, `Service initialization failed. Reference ${reportUnexpectedError('Node service initialization', err)}.`))
                                    closeStream()
                                    return
                                }
                            }
                            // Fire and forget run() — its events flow through the adapter.
                            svc.run().catch(err => {
                                writer(rpcErrorEnvelope(0, `Service run failed. Reference ${reportUnexpectedError('Node service execution', err)}.`))
                                closeStream()
                            })
                            return
                        }
                        if (msg.billingCheckpointAck !== undefined && acknowledgeCheckpoint) {
                            acknowledgeCheckpoint()
                            return
                        }
                        if (msg.sessionWriteAck && pendingWrite?.id === msg.sessionWriteAck.id) {
                            const write = pendingWrite
                            pendingWrite = undefined
                            write.resolve()
                            return
                        }
                        if (msg.cancel !== undefined) {
                            cancelled = true
                            interruptWrite()
                            rejectCheckpoint?.(new Error('Billing checkpoint was cancelled'))
                            if (!svc && started) return
                        }
                        if (!svc) {
                            writer(rpcErrorEnvelope(0, 'received InvokeClient message before InvokeStart'))
                            closeStream()
                            return
                        }
                        await dispatchIntercom(svc, msg)
                    } catch (err) {
                        writer(rpcErrorEnvelope(0, `Invocation failed. Reference ${reportUnexpectedError('Node invocation handling', err)}.`))
                        closeStream()
                    }
                })()
            })

            call.on('end', () => {
                // Client half-closed. Terminate the service if still running.
                void (async () => {
                    cancelled = true
                    interruptWrite()
                    rejectCheckpoint?.(new Error('Billing checkpoint was interrupted'))
                    if (svc && typeof svc.terminate === 'function') {
                        try { await svc.terminate() } catch { /* ignore */ }
                    }
                    closeStream()
                })()
            })

            call.on('error', () => {
                void (async () => {
                    cancelled = true
                    interruptWrite()
                    rejectCheckpoint?.(new Error('Billing checkpoint was interrupted'))
                    if (svc && typeof svc.terminate === 'function') {
                        try { await svc.terminate() } catch { /* ignore */ }
                    }
                    closeStream()
                })()
            })
        },

        configReload(
            call: grpc.ServerUnaryCall<ConfigReloadRequest, ConfigReloadResponse>,
            callback: grpc.sendUnaryData<ConfigReloadResponse>,
        ) {
            if (!allowed(call)) { callback(denied(), null); return }
            void (async () => {
                try {
                    let acknowledged = true
                    if (typeof executor.reloadConfig === 'function') {
                        acknowledged = await executor.reloadConfig(call.request.moduleName)
                    }
                    callback(null, { acknowledged })
                } catch (err) {
                    callback({
                        code: grpc.status.INTERNAL,
                        message: (err as Error).message,
                    } as grpc.ServiceError, null)
                }
            })()
        },

        getManifest(
            call: grpc.ServerUnaryCall<GetManifestRequest, NodeManifest>,
            callback: grpc.sendUnaryData<NodeManifest>,
        ) {
            if (!allowed(call)) { callback(denied(), null); return }
            try {
                callback(null, executor.getManifest())
            } catch (err) {
                callback({
                    code: grpc.status.INTERNAL,
                    message: (err as Error).message,
                } as grpc.ServiceError, null)
            }
        },
    }
}

export interface NodeGrpcServerOptions {
    bindAddress: string
    credentials: grpc.ServerCredentials
    impl: CmdHubProto.CmdNodeServiceServer
}

export interface NodeGrpcServerHandle {
    readonly boundAddress: string
    readonly port: number
    shutdown(): Promise<void>
}

export async function startNodeGrpcServer(
    opts: NodeGrpcServerOptions,
): Promise<NodeGrpcServerHandle> {
    // The application also checks the aggregate attachment byte limit.
    const server = new grpc.Server({ 'grpc.max_receive_message_length': 24 * 1024 * 1024 })
    server.addService(CmdHubProto.CmdNodeServiceService, opts.impl)

    const port = await new Promise<number>((resolve, reject) => {
        server.bindAsync(opts.bindAddress, opts.credentials, (err, p) => {
            if (err) reject(err); else resolve(p)
        })
    })
    const host = opts.bindAddress.split(':')[0]
    const boundAddress = `${host}:${port}`

    return {
        boundAddress,
        port,
        async shutdown() {
            // tryShutdown() waits for every open http2 session to close —
            // including the hub's long-lived Invoke channel to this node.
            // Fall back to forceShutdown after a short grace period so a
            // hung peer (or a hub that hasn't yet noticed our heartbeat
            // ended) can't block our process exit indefinitely.
            const GRACE_MS = 2000
            await new Promise<void>((resolve) => {
                let done = false
                const finish = () => {
                    if (done) return
                    done = true
                    resolve()
                }
                const timer = setTimeout(() => {
                    try { server.forceShutdown() } catch { /* ignore */ }
                    finish()
                }, GRACE_MS)
                timer.unref?.()
                server.tryShutdown(() => {
                    clearTimeout(timer)
                    finish()
                })
            })
        },
    }
}
