import * as grpc from '@grpc/grpc-js'
import { EventEmitter } from 'events'
import { CmdHubProto } from '@cmd-hub/transport'
import { HubClient, type IHubServiceClient } from '../hub-client'
import { MetricsCollector } from '../../manifest/metrics-collector'

type RegisterRequest = CmdHubProto.RegisterRequest
type RegisterResponse = CmdHubProto.RegisterResponse
type HeartbeatClient = CmdHubProto.HeartbeatClient
type HeartbeatServer = CmdHubProto.HeartbeatServer
type WriteGrantRequest = CmdHubProto.WriteGrantRequest
type WriteGrantResponse = CmdHubProto.WriteGrant

const ACTIVE: RegisterResponse = { sessionToken: 'sess-1', pollIntervalMs: 10_000, assignedState: 1 }
const PENDING: RegisterResponse = { sessionToken: '', pollIntervalMs: 10_000, assignedState: 0 }
const grpcError = (code: grpc.status) => Object.assign(new Error(`code ${code}`), { code }) as grpc.ServiceError

class ScriptedHub implements IHubServiceClient {
    registerCalls = 0
    heartbeatMetadata: grpc.Metadata[] = []
    grantMetadata: grpc.Metadata[] = []
    streams: EventEmitter[] = []
    constructor(private readonly responses: Array<RegisterResponse | grpc.ServiceError>) {}

    register(_req: RegisterRequest, _md: grpc.Metadata, cb: (e: grpc.ServiceError | null, r: RegisterResponse) => void) {
        const resp = this.responses[Math.min(this.registerCalls, this.responses.length - 1)]
        this.registerCalls += 1
        setImmediate(() => (resp instanceof Error ? cb(resp as grpc.ServiceError, null as never) : cb(null, resp)))
        return {} as grpc.ClientUnaryCall
    }
    heartbeat(md: grpc.Metadata) {
        this.heartbeatMetadata.push(md)
        const s = new EventEmitter() as EventEmitter & { write: (m: HeartbeatClient) => boolean; end: () => void }
        s.write = () => true
        s.end = () => { s.emit('end') }
        this.streams.push(s)
        return s as unknown as grpc.ClientDuplexStream<HeartbeatClient, HeartbeatServer>
    }
    createWriteGrant(_req: WriteGrantRequest, md: grpc.Metadata, cb: (e: grpc.ServiceError | null, r: WriteGrantResponse) => void) {
        this.grantMetadata.push(md)
        setImmediate(() => cb(null, { grantId: 'g', uploadUrl: 'u', token: 't', expiresAtMs: 0, prospectiveHandle: undefined }))
        return {} as grpc.ClientUnaryCall
    }
    close() { /* noop */ }
}

const manifest: CmdHubProto.NodeManifest = {
    nodeId: 'n-1', nodeName: 'n1', version: '0.0.1',
    commands: [], services: [], configs: [],
    hardware: { cpuCores: 1, totalMemoryBytes: 1, os: 'x', arch: 'x', hostname: 'h' },
    metrics: { gauges: [], counters: [], histograms: [] },
    publishedCapabilities: [],
}

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
    const start = Date.now()
    while (!cond()) {
        if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out')
        await new Promise((r) => setTimeout(r, 5))
    }
}

function makeClient(hub: ScriptedHub) {
    return new HubClient({
        address: 'hub:1', token: 't', nodeId: 'n-1', listenAddress: '', certFingerprint: 'fp',
        client: hub, reconnectInitialMs: 5, reconnectMaxMs: 20, heartbeatIntervalMs: 60_000,
    })
}

describe('HubClient', () => {
    it('sends the session token on heartbeat and write-grant calls', async () => {
        const hub = new ScriptedHub([ACTIVE])
        const c = makeClient(hub)
        await c.connect(manifest, new MetricsCollector())
        await c.createWriteGrant({
            sessionId: '', nodeId: '', name: 'a', mime: 'text/plain', ttlSeconds: 1, permanent: false, maxBytes: 1,
        })
        expect(hub.heartbeatMetadata[0].get('x-cmdhub-session')).toEqual(['sess-1'])
        expect(hub.grantMetadata[0].get('x-cmdhub-session')).toEqual(['sess-1'])
        await c.close()
    })

    it('re-registers and restarts the heartbeat after the stream errors', async () => {
        const hub = new ScriptedHub([ACTIVE])
        const c = makeClient(hub)
        await c.connect(manifest, new MetricsCollector())
        hub.streams[0].emit('error', new Error('boom'))
        await waitFor(() => hub.registerCalls === 2 && hub.heartbeatMetadata.length === 2)
        await c.close()
    })

    it('keeps retrying while PENDING and starts the heartbeat once ACTIVE', async () => {
        const hub = new ScriptedHub([PENDING, PENDING, ACTIVE])
        const c = makeClient(hub)
        const first = await c.connect(manifest, new MetricsCollector())
        expect(first?.assignedState).toBe(0)
        expect(hub.heartbeatMetadata).toHaveLength(0)
        await waitFor(() => hub.heartbeatMetadata.length === 1)
        expect(hub.registerCalls).toBe(3)
        await c.close()
    })

    it('stops retrying after close()', async () => {
        const hub = new ScriptedHub([PENDING])
        const c = makeClient(hub)
        await c.connect(manifest, new MetricsCollector())
        await c.close()
        const calls = hub.registerCalls
        await new Promise((r) => setTimeout(r, 60))
        expect(hub.registerCalls).toBe(calls)
    })

    it('requires explicit credentials when no client is injected', () => {
        expect(() => new HubClient({ address: 'hub:1', token: 't', nodeId: 'n', listenAddress: '' }))
            .toThrow(/credentials are required/)
    })

    it('ignores a late end from a stream that was already replaced', async () => {
        const hub = new ScriptedHub([ACTIVE])
        const c = makeClient(hub)
        await c.connect(manifest, new MetricsCollector())
        hub.streams[0].emit('error', new Error('boom'))
        await waitFor(() => hub.heartbeatMetadata.length === 2)
        hub.streams[0].emit('end')
        await new Promise((r) => setTimeout(r, 60))
        expect(hub.registerCalls).toBe(2)
        expect(hub.heartbeatMetadata).toHaveLength(2)
        await c.close()
    })

    it('keeps retrying when the hub is unreachable at startup', async () => {
        const hub = new ScriptedHub([grpcError(grpc.status.UNAVAILABLE), grpcError(grpc.status.UNAVAILABLE), ACTIVE])
        const c = makeClient(hub)
        await expect(c.connect(manifest, new MetricsCollector())).resolves.toBeNull()
        await waitFor(() => hub.heartbeatMetadata.length === 1)
        expect(hub.registerCalls).toBe(3)
        await c.close()
    })

    it('fails fast when the hub rejects the credentials at startup', async () => {
        const hub = new ScriptedHub([grpcError(grpc.status.UNAUTHENTICATED)])
        const c = makeClient(hub)
        await expect(c.connect(manifest, new MetricsCollector())).rejects.toMatchObject({ code: grpc.status.UNAUTHENTICATED })
        await c.close()
    })
})
