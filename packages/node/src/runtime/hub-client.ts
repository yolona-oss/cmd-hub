import * as grpc from '@grpc/grpc-js'
import { log } from '@cmd-hub/common'
import { CmdHubProto } from '@cmd-hub/transport'
import type { MetricsCollector } from '../manifest/metrics-collector'

type RegisterRequest = CmdHubProto.RegisterRequest
type RegisterResponse = CmdHubProto.RegisterResponse
type HeartbeatClient = CmdHubProto.HeartbeatClient
type HeartbeatServer = CmdHubProto.HeartbeatServer
type NodeManifest = CmdHubProto.NodeManifest
type WriteGrantRequest = CmdHubProto.WriteGrantRequest
type WriteGrantResponse = CmdHubProto.WriteGrant

/** Register responses use 1 for ACTIVE. */
const ASSIGNED_ACTIVE = 1

/** Minimal slice of the generated client the runtime uses. Tests swap this
 *  out for in-process fakes. */
export interface IHubServiceClient {
    register(
        request: RegisterRequest,
        metadata: grpc.Metadata,
        callback: (err: grpc.ServiceError | null, resp: RegisterResponse) => void,
    ): grpc.ClientUnaryCall
    heartbeat(metadata: grpc.Metadata): grpc.ClientDuplexStream<HeartbeatClient, HeartbeatServer>
    createWriteGrant(
        request: WriteGrantRequest,
        metadata: grpc.Metadata,
        callback: (err: grpc.ServiceError | null, resp: WriteGrantResponse) => void,
    ): grpc.ClientUnaryCall
    close(): void
}

function wrapGeneratedClient(raw: CmdHubProto.CmdHubServiceClient): IHubServiceClient {
    return {
        register: (req, md, cb) => raw.register(req, md, cb),
        heartbeat: (md) => raw.heartbeat(md),
        createWriteGrant: (req, md, cb) => raw.createWriteGrant(req, md, cb),
        close: () => raw.close(),
    }
}

export interface HubClientOptions {
    address: string
    token: string
    nodeId: string
    /** This node's InvokeServer address — hub dials back here. */
    listenAddress: string
    /** mTLS client-cert fingerprint; on insecure transports doubles as the
     *  metadata-header value. */
    certFingerprint?: string
    heartbeatIntervalMs?: number
    credentials?: grpc.ChannelCredentials
    /** Extra gRPC channel options (e.g. a TLS target-name override). */
    channelOptions?: grpc.ChannelOptions
    /** First reconnect delay after the heartbeat drops or Register says PENDING. Default 1000. */
    reconnectInitialMs?: number
    /** Upper bound for the doubling reconnect delay. Default 60000. */
    reconnectMaxMs?: number
    /** Test seam. */
    client?: IHubServiceClient
}

export class HubClient {
    private readonly client: IHubServiceClient
    private readonly ownsClient: boolean
    private hbStream: grpc.ClientDuplexStream<HeartbeatClient, HeartbeatServer> | null = null
    private hbTimer: NodeJS.Timeout | null = null
    private _registerResponse: RegisterResponse | null = null
    private sessionToken = ''
    private manifest: NodeManifest | null = null
    private metrics: MetricsCollector | null = null
    private reconnectTimer: NodeJS.Timeout | null = null
    private closing = false
    private backoffMs: number

    constructor(private readonly opts: HubClientOptions) {
        if (!opts.address) throw new Error('HubClient: address is required')
        if (!opts.token) throw new Error('HubClient: token is required')
        if (!opts.nodeId) throw new Error('HubClient: nodeId is required')

        if (opts.client) {
            this.client = opts.client
            this.ownsClient = false
        } else {
            if (!opts.credentials) {
                throw new Error('HubClient: credentials are required (pass grpc.credentials.createInsecure() explicitly for insecure mode)')
            }
            const creds = opts.credentials
            this.client = wrapGeneratedClient(
                new CmdHubProto.CmdHubServiceClient(opts.address, creds, opts.channelOptions),
            )
            this.ownsClient = true
        }
        this.backoffMs = opts.reconnectInitialMs ?? 1000
    }

    private callMetadata(): grpc.Metadata {
        const md = new grpc.Metadata()
        md.set('x-cmdhub-node-id', this.opts.nodeId)
        if (this.opts.certFingerprint) {
            md.set('x-cmdhub-node-fingerprint', this.opts.certFingerprint)
        }
        if (this.sessionToken) md.set('x-cmdhub-session', this.sessionToken)
        return md
    }

    get registerResponse(): RegisterResponse | null {
        return this._registerResponse
    }

    async register(manifest: NodeManifest): Promise<RegisterResponse> {
        const md = this.callMetadata()

        const req: RegisterRequest = {
            nodeId: this.opts.nodeId,
            token: this.opts.token,
            manifest,
            listenAddress: this.opts.listenAddress,
        }
        log.info(`HubClient: registering "${this.opts.nodeId}" → ${this.opts.address} (${manifest.commands.length} commands)`)
        const resp = await new Promise<RegisterResponse>((resolve, reject) => {
            this.client.register(req, md, (err, r) => {
                if (err) reject(err); else resolve(r)
            })
        })
        this._registerResponse = resp
        this.sessionToken = resp.sessionToken
        log.info(`HubClient: registered (assignedState=${resp.assignedState}, pollInterval=${resp.pollIntervalMs}ms)`)
        return resp
    }

    /** Register, then heartbeat while ACTIVE. Keeps the node connected:
     *  a dropped heartbeat, a PENDING answer or an unreachable hub schedules
     *  a re-register with exponential backoff until `close()`. Resolves null
     *  when the hub was unreachable; throws only when the hub answers with a
     *  rejection (bad token, cert, manifest), which retrying can't fix. */
    async connect(manifest: NodeManifest, metrics: MetricsCollector): Promise<RegisterResponse | null> {
        this.manifest = manifest
        this.metrics = metrics
        this.closing = false
        let resp: RegisterResponse
        try {
            resp = await this.register(manifest)
        } catch (err) {
            const code = (err as grpc.ServiceError)?.code
            if (code !== grpc.status.UNAVAILABLE && code !== grpc.status.DEADLINE_EXCEEDED) throw err
            log.warn(`HubClient: hub at ${this.opts.address} is unreachable (${(err as Error).message}); retrying`)
            this.scheduleReconnect()
            return null
        }
        this.afterRegister(resp)
        return resp
    }

    private afterRegister(resp: RegisterResponse): void {
        if (resp.assignedState === ASSIGNED_ACTIVE) {
            this.backoffMs = this.opts.reconnectInitialMs ?? 1000
            this.startHeartbeat(this.metrics!)
            return
        }
        log.info(`HubClient: node is not active yet (assignedState=${resp.assignedState}); retrying registration`)
        this.scheduleReconnect()
    }

    private scheduleReconnect(): void {
        if (this.closing || this.reconnectTimer || !this.manifest) return
        const jitter = 0.8 + Math.random() * 0.4
        const delay = Math.round(this.backoffMs * jitter)
        this.backoffMs = Math.min(this.backoffMs * 2, this.opts.reconnectMaxMs ?? 60_000)
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null
            if (this.closing) return
            this.register(this.manifest!).then(
                (resp) => this.afterRegister(resp),
                (err) => {
                    log.warn(`HubClient: re-register failed: ${(err as Error)?.message ?? err}`)
                    this.scheduleReconnect()
                },
            )
        }, delay)
        this.reconnectTimer.unref?.()
    }

    startHeartbeat(metrics: MetricsCollector): void {
        if (this.hbStream || this.hbTimer) return
        const md = this.callMetadata()
        const intervalMs = this.opts.heartbeatIntervalMs ??
            (this._registerResponse?.pollIntervalMs && this._registerResponse.pollIntervalMs > 0
                ? this._registerResponse.pollIntervalMs
                : 15_000)

        const stream = this.client.heartbeat(md)
        this.hbStream = stream

        log.info(`HubClient: heartbeat starting (interval=${intervalMs}ms)`)
        stream.on('data', (_msg: HeartbeatServer) => { /* shutdown signalling tbd */ })
        // Events from a stream we already replaced (or closed) must not tear
        // down the current heartbeat or force a needless re-register.
        stream.on('error', (e) => {
            if (stream !== this.hbStream) return
            log.warn(`HubClient: heartbeat errored: ${(e as Error)?.message ?? e}`)
            this.stopHeartbeat()
            this.scheduleReconnect()
        })
        stream.on('end', () => {
            if (stream !== this.hbStream) return
            log.info('HubClient: heartbeat ended')
            this.stopHeartbeat()
            this.scheduleReconnect()
        })

        const tick = () => {
            if (!this.hbStream) return
            const samples = metrics.snapshot()
            const msg: HeartbeatClient = {
                timestampMs: Date.now(),
                samples: samples.map((s) => ({ name: s.name, value: s.value, atMs: s.atMs })),
            }
            try { this.hbStream.write(msg) } catch { /* stream closed */ }
        }

        // First tick is eager so the hub sees liveness without waiting one interval.
        tick()
        this.hbTimer = setInterval(tick, intervalMs)
        this.hbTimer.unref?.()
    }

    /** Issue a single-shot write grant. The returned `uploadUrl`+`token`
     *  are how the caller PUTs bytes; on success the backend's
     *  `completeWrite` finalizes the metadata record and returns a
     *  `FileHandle`. The HubClient is just the gRPC pipe — uploaders
     *  drive the rest of the protocol. */
    async createWriteGrant(req: WriteGrantRequest): Promise<WriteGrantResponse> {
        const md = this.callMetadata()
        return new Promise((resolve, reject) => {
            this.client.createWriteGrant(req, md, (err, resp) => {
                if (err) reject(err); else resolve(resp)
            })
        })
    }

    private stopHeartbeat(): void {
        if (this.hbTimer) {
            clearInterval(this.hbTimer)
            this.hbTimer = null
        }
        if (this.hbStream) {
            const s = this.hbStream
            this.hbStream = null
            try { s.end() } catch { /* ignore */ }
        }
    }

    async close(): Promise<void> {
        this.closing = true
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer)
            this.reconnectTimer = null
        }
        this.stopHeartbeat()
        if (this.ownsClient) {
            try { this.client.close() } catch { /* ignore */ }
        }
    }
}
