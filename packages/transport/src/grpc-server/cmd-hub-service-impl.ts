import * as grpc from '@grpc/grpc-js'
import { log } from '@cmd-hub/common'
import type {
    CmdHubServiceServer,
    RegisterRequest,
    RegisterResponse,
    HeartbeatClient,
    HeartbeatServer,
    WriteGrantRequest,
    WriteGrant as ProtoWriteGrant,
    NodeManifest,
} from '../grpc/generated/cmd_node'
import type { CmdNodeRegistry } from '../registry/cmd-node-registry'
import type { ManifestAggregator, AggregatedManifest } from '../pool/manifest-aggregator'
import { protoToTree } from '../arg-tree-codec'
import type { FileService } from '../files/file-service'
import type { MetricStore } from '../metrics/metric-store'
import { NodeSessionTable, SESSION_METADATA_KEY, type NodeSession } from './node-session-table'

const HEARTBEAT_INTERVAL_MS = 15_000

/** Default upper bound for a single write grant: 100 MiB. */
export const DEFAULT_MAX_GRANT_BYTES = 100 * 1024 * 1024

type AnyServerCall = grpc.ServerUnaryCall<unknown, unknown> | grpc.ServerDuplexStream<unknown, unknown>

function statusError(code: grpc.status, details: string): grpc.ServiceError {
    return Object.assign(new Error(details), { code, details, metadata: new grpc.Metadata() })
}

/** Resolves the mTLS client-cert fingerprint from a call. In v1 insecure
 *  tests this reads `x-cmdhub-node-fingerprint` metadata. */
export type FingerprintResolver = (
    call: grpc.ServerUnaryCall<unknown, unknown> | grpc.ServerDuplexStream<unknown, unknown>,
) => string | null

export interface CmdHubServiceDeps {
    registry: CmdNodeRegistry
    aggregator: ManifestAggregator
    fileService: FileService
    metrics: MetricStore
    onNodeRegistered?: (nodeId: string, listenAddress: string, fingerprint: string) => void
    onNodeDisconnected?: (nodeId: string) => void
    /** Live node sessions. Defaults to a fresh in-memory table. */
    sessions?: NodeSessionTable
    /** Largest `maxBytes` a node may request per write grant. */
    maxGrantBytes?: number
    /** Defaults to reading an `x-cmdhub-node-fingerprint` metadata header. */
    resolveFingerprint?: FingerprintResolver
}

function defaultFingerprintResolver(
    call: grpc.ServerUnaryCall<unknown, unknown> | grpc.ServerDuplexStream<unknown, unknown>,
): string | null {
    const md = call.metadata.get('x-cmdhub-node-fingerprint')
    return md.length > 0 ? String(md[0]) : null
}

function toAggregated(m: NodeManifest): AggregatedManifest {
    return {
        nodeId: m.nodeId,
        nodeName: m.nodeName,
        version: m.version,
        commands: m.commands.map((c) => ({
            name: c.name,
            compatibilityId: c.compatibilityId,
            version: c.version,
            description: c.description,
            args: protoToTree(c.args),
            aliases: c.aliases,
            requires: c.requires,
            preflightPaths: c.preflightFields?.paths,
        })),
        services: m.services,
        configs: m.configs.map((c) => ({ name: c.name, scope: c.scope, fields: c.fields })),
        hardware: m.hardware,
        metrics: m.metrics,
        publishedCapabilities: m.publishedCapabilities,
    }
}

export function makeCmdHubServiceImpl(deps: CmdHubServiceDeps): CmdHubServiceServer {
    const resolveFingerprint = deps.resolveFingerprint ?? defaultFingerprintResolver
    const sessions = deps.sessions ?? new NodeSessionTable()
    const maxGrantBytes = deps.maxGrantBytes ?? DEFAULT_MAX_GRANT_BYTES
    /** Session of each node's currently open heartbeat stream. */
    const liveStreams = new Map<string, NodeSession>()

    /** Resolves the caller's session from metadata and checks the peer
     *  fingerprint still matches the one it registered with. */
    function authenticate(call: AnyServerCall): NodeSession | null {
        const md = call.metadata.get(SESSION_METADATA_KEY)
        const token = md.length > 0 ? String(md[0]) : ''
        if (!token) return null
        const session = sessions.resolve(token)
        if (!session) return null
        const fp = resolveFingerprint(call)
        if (!fp || fp !== session.fingerprint) return null
        return session
    }

    return {
        register(
            call: grpc.ServerUnaryCall<RegisterRequest, RegisterResponse>,
            callback: grpc.sendUnaryData<RegisterResponse>,
        ) {
            void (async () => {
                try {
                    const req = call.request
                    if (!req.manifest) {
                        callback({
                            code: grpc.status.INVALID_ARGUMENT,
                            message: 'RegisterRequest.manifest is required',
                        } as grpc.ServiceError, null)
                        return
                    }
                    if (req.manifest.nodeId !== req.nodeId) {
                        callback({
                            code: grpc.status.INVALID_ARGUMENT,
                            message: `manifest.nodeId "${req.manifest.nodeId}" does not match nodeId "${req.nodeId}"`,
                        } as grpc.ServiceError, null)
                        return
                    }
                    const fp = resolveFingerprint(call)
                    if (!fp) {
                        callback({
                            code: grpc.status.UNAUTHENTICATED,
                            message: 'no client certificate fingerprint available',
                        } as grpc.ServiceError, null)
                        return
                    }

                    let rec
                    try {
                        rec = await deps.registry.markRegistered(req.nodeId, {
                            presentedToken: req.token,
                            presentedFingerprint: fp,
                            manifestSnapshotId: `${req.nodeId}@${Date.now()}`,
                        })
                    } catch (err) {
                        callback({
                            code: grpc.status.UNAUTHENTICATED,
                            message: (err as Error).message,
                        } as grpc.ServiceError, null)
                        return
                    }

                    // Only ACTIVE nodes enter routing. A PENDING node learns its
                    // state and retries Register until an operator approves it.
                    if (rec.state !== 'ACTIVE') {
                        log.info(`CmdHubService: node "${req.nodeId}" registered but is ${rec.state}; not routable`)
                        callback(null, {
                            sessionToken: '',
                            pollIntervalMs: HEARTBEAT_INTERVAL_MS,
                            assignedState: rec.state === 'PENDING' ? 0 : 2,
                        })
                        return
                    }

                    // `replace: true` swaps any stale prior session in-place
                    // so reconnects emit `onChange` once, not twice.
                    const attach = deps.aggregator.attach(
                        toAggregated(req.manifest),
                        undefined,
                        { replace: true },
                    )
                    if (!attach.ok) {
                        // The node keeps its state; the operator fixes the
                        // manifest and restarts it.
                        callback({
                            code: grpc.status.FAILED_PRECONDITION,
                            message: 'manifest rejected: ' + attach.rejected
                                .map((r) => `${r.command}: ${r.reason}`).join('; '),
                        } as grpc.ServiceError, null)
                        return
                    }

                    const open = liveStreams.get(req.nodeId)
                    if (open && sessions.isCurrent(open)) {
                        log.warn(
                            `CmdHubService: node "${req.nodeId}" re-registered while its previous connection is still open — ` +
                            'two processes may be running with the same node identity; they will keep replacing each other',
                        )
                    }
                    const session = sessions.issue(req.nodeId, fp)
                    if (req.listenAddress) {
                        deps.onNodeRegistered?.(req.nodeId, req.listenAddress, fp)
                    }

                    log.info(`CmdHubService: registered node "${req.nodeId}" (generation=${session.generation}, listen=${req.listenAddress || '(none)'})`)
                    callback(null, {
                        sessionToken: session.token,
                        pollIntervalMs: HEARTBEAT_INTERVAL_MS,
                        assignedState: 1,
                    })
                } catch (err) {
                    callback({
                        code: grpc.status.INTERNAL,
                        message: (err as Error).message,
                    } as grpc.ServiceError, null)
                }
            })()
        },

        heartbeat(call: grpc.ServerDuplexStream<HeartbeatClient, HeartbeatServer>) {
            const session = authenticate(call as AnyServerCall)
            if (!session) {
                // grpc-js turns an 'error' emitted on a server stream into the call status.
                call.emit('error', statusError(grpc.status.UNAUTHENTICATED, 'invalid or missing node session'))
                return
            }
            const nodeId = session.nodeId
            liveStreams.set(nodeId, session)
            let disconnected = false
            const disconnect = (why: string) => {
                if (disconnected) return
                disconnected = true
                if (liveStreams.get(nodeId) === session) liveStreams.delete(nodeId)
                if (sessions.revoke(session)) {
                    log.info(`CmdHubService: heartbeat stream ${why} for node "${nodeId}"`)
                    deps.onNodeDisconnected?.(nodeId)
                } else {
                    log.info(`CmdHubService: stale heartbeat stream ${why} for node "${nodeId}" (generation ${session.generation}); ignoring`)
                }
            }

            call.on('data', (msg: HeartbeatClient) => {
                if (!sessions.isCurrent(session)) {
                    call.emit('error', statusError(grpc.status.UNAUTHENTICATED, 'node session superseded'))
                    return
                }
                void (async () => {
                    await deps.registry.touchLastSeen(nodeId).catch(() => undefined)
                    if (msg.samples?.length) deps.metrics.push(nodeId, msg.samples)
                    call.write({ timestampMs: Date.now(), shutdown: undefined } as HeartbeatServer)
                })()
            })

            call.on('end', () => {
                disconnect('ended')
                call.end()
            })
            call.on('error', (e) => {
                log.warn(`CmdHubService: heartbeat stream errored for node "${nodeId}": ${(e as Error)?.message ?? e}`)
                disconnect('errored')
            })
        },

        createWriteGrant(
            call: grpc.ServerUnaryCall<WriteGrantRequest, ProtoWriteGrant>,
            callback: grpc.sendUnaryData<ProtoWriteGrant>,
        ) {
            void (async () => {
                try {
                    const session = authenticate(call as AnyServerCall)
                    if (!session) {
                        callback(statusError(grpc.status.UNAUTHENTICATED, 'invalid or missing node session'), null)
                        return
                    }
                    const req = call.request
                    const requested = Number(req.maxBytes)
                    if (requested > maxGrantBytes) {
                        callback(statusError(
                            grpc.status.INVALID_ARGUMENT,
                            `maxBytes ${requested} exceeds the hub limit of ${maxGrantBytes}`,
                        ), null)
                        return
                    }
                    const grant = await deps.fileService.issueWriteGrant({
                        sessionId: req.sessionId || null,
                        nodeId: session.nodeId,
                        name: req.name,
                        mime: req.mime,
                        ttlSeconds: req.ttlSeconds,
                        permanent: req.permanent,
                        maxBytes: requested > 0 ? requested : maxGrantBytes,
                    })
                    const proto: ProtoWriteGrant = {
                        grantId: grant.grantId,
                        uploadUrl: grant.uploadUrl,
                        token: grant.token,
                        expiresAtMs: grant.expiresAt,
                        prospectiveHandle: {
                            fileId: grant.prospective.fileId,
                            backend: grant.prospective.backend,
                            size: grant.prospective.size,
                            name: grant.prospective.name,
                            mime: grant.prospective.mime,
                            permanent: grant.prospective.permanent,
                        },
                    }
                    callback(null, proto)
                } catch (err) {
                    callback({
                        code: grpc.status.INTERNAL,
                        message: (err as Error).message,
                    } as grpc.ServiceError, null)
                }
            })()
        },
    }
}
