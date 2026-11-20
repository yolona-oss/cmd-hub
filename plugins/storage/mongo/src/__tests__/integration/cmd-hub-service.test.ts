import * as grpc from '@grpc/grpc-js'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import mongoose from 'mongoose'
import { log } from '@cmd-hub/common'
import {
    startHubGrpcServer,
    type HubGrpcServerHandle,
    CmdNodeRegistry,
    ManifestAggregator,
    FileService,
    InternalTokenVerifier,
    MetricStore,
    CmdHubProto,
    NodeSessionTable,
} from '@cmd-hub/transport'
import { GridFsBackend } from '../../files/gridfs-backend'
import { NodeRecordModel } from '../../models/node-record.model'
import { MongoNodeRecordRepo } from '../../repos/node-record.repo'

type CmdHubServiceClient = CmdHubProto.CmdHubServiceClient
const CmdHubServiceClient = CmdHubProto.CmdHubServiceClient
type RegisterRequest = CmdHubProto.RegisterRequest
type RegisterResponse = CmdHubProto.RegisterResponse
type WriteGrantRequest = CmdHubProto.WriteGrantRequest
type WriteGrant = CmdHubProto.WriteGrant
type HeartbeatClient = CmdHubProto.HeartbeatClient
type HeartbeatServer = CmdHubProto.HeartbeatServer
type NodeManifest = CmdHubProto.NodeManifest

const FP = 'abcd1234' // stand-in fingerprint for tests without real mTLS

function makeClient(address: string): CmdHubServiceClient {
    return new CmdHubServiceClient(address, grpc.credentials.createInsecure())
}

function callUnary<Req, Res>(
    fn: (req: Req, md: grpc.Metadata, cb: (e: grpc.ServiceError | null, r: Res) => void) => grpc.ClientUnaryCall,
    req: Req,
    md: grpc.Metadata,
): Promise<Res> {
    return new Promise((resolve, reject) => {
        fn(req, md, (err, res) => {
            if (err) reject(err); else resolve(res)
        })
    })
}

function metaWithFingerprint(fp: string, nodeId?: string): grpc.Metadata {
    const md = new grpc.Metadata()
    md.set('x-cmdhub-node-fingerprint', fp)
    if (nodeId) md.set('x-cmdhub-node-id', nodeId)
    return md
}

function blankManifest(nodeId: string, name: string): NodeManifest {
    return {
        nodeId,
        nodeName: nodeId,
        version: '1.0.0',
        commands: [{
            name,
            compatibilityId: `com.ex.${name}`,
            version: '1.0.0',
            description: '',
            aliases: [],
            requires: [],
        }],
        services: [],
        configs: [],
        hardware: { cpuCores: 1, totalMemoryBytes: 0, os: '', arch: '', hostname: '' },
        metrics: { gauges: [], counters: [], histograms: [] },
        publishedCapabilities: [],
    }
}

function sessionMeta(sessionToken: string): grpc.Metadata {
    const md = metaWithFingerprint(FP)
    md.set('x-cmdhub-session', sessionToken)
    return md
}

function heartbeatError(client: CmdHubServiceClient, md: grpc.Metadata): Promise<grpc.ServiceError> {
    return new Promise((resolve) => {
        const hb = client.heartbeat(md)
        hb.on('data', () => { /* ignore */ })
        hb.on('error', (e: grpc.ServiceError) => resolve(e))
    })
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('CmdHubService gRPC (loopback, insecure)', () => {
    let rs: MongoMemoryReplSet
    let server: HubGrpcServerHandle
    let client: CmdHubServiceClient
    let registry: CmdNodeRegistry
    let aggregator: ManifestAggregator
    let fileService: FileService
    let metrics: MetricStore
    let registrationCallbacks: Array<{ nodeId: string; addr: string }>
    let sessions: NodeSessionTable
    let disconnects: string[]

    beforeAll(async () => {
        rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
        await mongoose.connect(rs.getUri('cmdhub-grpc-test'))
        await NodeRecordModel.init()

        registry = new CmdNodeRegistry({
            tokens: new InternalTokenVerifier(4),
            repo: new MongoNodeRecordRepo(),
        })
        aggregator = new ManifestAggregator()
        fileService = new FileService(new GridFsBackend({
            conn: mongoose.connection,
            hubPublicBaseUrl: 'http://hub.test',
        }))
        metrics = new MetricStore()
        registrationCallbacks = []
        sessions = new NodeSessionTable()
        disconnects = []

        server = await startHubGrpcServer({
            bindAddress: '127.0.0.1:0',
            credentials: grpc.ServerCredentials.createInsecure(),
            registry, aggregator, fileService, metrics, sessions,
            onNodeRegistered: (nodeId, addr) => registrationCallbacks.push({ nodeId, addr }),
            onNodeDisconnected: (nodeId) => { disconnects.push(nodeId); aggregator.detach(nodeId) },
            maxGrantBytes: 1_000_000,
        })
        client = makeClient(server.boundAddress)
    }, 180_000)

    afterAll(async () => {
        client.close()
        await server.shutdown()
        await mongoose.disconnect()
        await rs.stop()
    })

    it('accepts a valid Register and attaches the manifest', async () => {
        const { nodeId, token } = await registry.provision({
            nodeName: 'alpha', certFingerprint: FP,
            createdVia: 'manual', autoActivate: true,
        })

        const req: RegisterRequest = {
            nodeId, token, listenAddress: '127.0.0.1:50052',
            manifest: blankManifest(nodeId, 'cmd-alpha'),
        }
        const res: RegisterResponse = await callUnary(
            client.register.bind(client), req, metaWithFingerprint(FP),
        )
        expect(res.pollIntervalMs).toBeGreaterThan(0)
        expect(aggregator.getManifest(nodeId)?.commands[0].name).toBe('cmd-alpha')
        expect(registrationCallbacks).toContainEqual({ nodeId, addr: '127.0.0.1:50052' })
    })

    it('rejects Register with a bad fingerprint', async () => {
        const { nodeId, token } = await registry.provision({
            nodeName: 'beta', certFingerprint: FP,
            createdVia: 'manual', autoActivate: true,
        })
        const req: RegisterRequest = {
            nodeId, token, listenAddress: '',
            manifest: blankManifest(nodeId, 'cmd-beta'),
        }
        await expect(callUnary(
            client.register.bind(client), req, metaWithFingerprint('WRONG'),
        )).rejects.toThrow(/fingerprint/)
        // Must not have attached anything.
        expect(aggregator.getManifest(nodeId)).toBeUndefined()
    })

    it('rejects Register with a conflicting manifest (compatibility_id mismatch)', async () => {
        const first = await registry.provision({
            nodeName: 'ga', certFingerprint: FP,
            createdVia: 'manual', autoActivate: true,
        })
        await callUnary(client.register.bind(client), {
            nodeId: first.nodeId, token: first.token, listenAddress: '',
            manifest: blankManifest(first.nodeId, 'shared'),
        }, metaWithFingerprint(FP))

        const second = await registry.provision({
            nodeName: 'gb', certFingerprint: FP,
            createdVia: 'manual', autoActivate: true,
        })
        const bad = blankManifest(second.nodeId, 'shared')
        bad.commands[0].compatibilityId = 'com.other'

        await expect(callUnary(client.register.bind(client), {
            nodeId: second.nodeId, token: second.token, listenAddress: '',
            manifest: bad,
        }, metaWithFingerprint(FP))).rejects.toThrow(/manifest rejected/)

        // Second node should be rolled back to not-registered state so it can reconnect cleanly.
        expect(aggregator.getManifest(second.nodeId)).toBeUndefined()
        // A bad manifest must not permanently disable the node.
        expect((await registry.get(second.nodeId))?.state).toBe('ACTIVE')
    })

    async function registerActive(name: string, cmd: string) {
        const { nodeId, token } = await registry.provision({
            nodeName: name, certFingerprint: FP, createdVia: 'manual', autoActivate: true,
        })
        const req: RegisterRequest = { nodeId, token, listenAddress: '', manifest: blankManifest(nodeId, cmd) }
        const res: RegisterResponse = await callUnary(client.register.bind(client), req, metaWithFingerprint(FP))
        return { nodeId, token, req, sessionToken: res.sessionToken }
    }

    it('CreateWriteGrant returns a usable grant pointing at the hub', async () => {
        const { nodeId, sessionToken } = await registerActive('wg', 'cmd-wg')
        const spy = jest.spyOn(fileService, 'issueWriteGrant')
        const req: WriteGrantRequest = {
            sessionId: 's1', nodeId: 'spoofed-node', name: 'report.csv',
            mime: 'text/csv', ttlSeconds: 3600, permanent: false, maxBytes: 10_000,
        }
        const grant: WriteGrant = await callUnary(
            client.createWriteGrant.bind(client), req, sessionMeta(sessionToken),
        )
        expect(grant.uploadUrl).toContain('http://hub.test')
        expect(grant.prospectiveHandle?.backend).toBe('gridfs')
        expect(grant.prospectiveHandle?.name).toBe('report.csv')
        // The node id comes from the session, never from the request.
        expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ nodeId }))
        spy.mockRestore()
    })

    it('CreateWriteGrant without a session is UNAUTHENTICATED', async () => {
        const req: WriteGrantRequest = {
            sessionId: 's1', nodeId: 'n1', name: 'x', mime: 'text/plain',
            ttlSeconds: 60, permanent: false, maxBytes: 10,
        }
        await expect(callUnary(client.createWriteGrant.bind(client), req, metaWithFingerprint(FP)))
            .rejects.toMatchObject({ code: grpc.status.UNAUTHENTICATED })
    })

    it('CreateWriteGrant above maxGrantBytes is INVALID_ARGUMENT', async () => {
        const { sessionToken } = await registerActive('wg-big', 'cmd-wg-big')
        const req: WriteGrantRequest = {
            sessionId: 's1', nodeId: '', name: 'big.bin', mime: 'application/octet-stream',
            ttlSeconds: 60, permanent: false, maxBytes: 1_000_001,
        }
        await expect(callUnary(client.createWriteGrant.bind(client), req, sessionMeta(sessionToken)))
            .rejects.toMatchObject({ code: grpc.status.INVALID_ARGUMENT })
    })

    it('Heartbeat records metric samples and updates lastSeen', async () => {
        const { nodeId, sessionToken } = await registerActive('hb', 'cmd-hb')
        const hb = client.heartbeat(sessionMeta(sessionToken))
        const replies: HeartbeatServer[] = []
        hb.on('data', (msg: HeartbeatServer) => replies.push(msg))
        const replyPromise = new Promise<void>((resolve) => {
            hb.on('data', () => { if (replies.length === 1) resolve() })
        })
        const msg: HeartbeatClient = {
            timestampMs: Date.now(),
            samples: [{ name: 'process.memory.rss', value: 12345, atMs: Date.now() }],
        }
        hb.write(msg)
        await replyPromise
        hb.end()

        expect(replies).toHaveLength(1)
        expect(metrics.recent(nodeId, 5).map((s) => s.name)).toEqual(['process.memory.rss'])
        const rec = await registry.get(nodeId)
        expect(rec?.lastSeen).not.toBeNull()
    })
    it('returns a session token for an ACTIVE node', async () => {
        const { nodeId, token } = await registry.provision({
            nodeName: 'sess', certFingerprint: FP, createdVia: 'manual', autoActivate: true,
        })
        const res: RegisterResponse = await callUnary(client.register.bind(client), {
            nodeId, token, listenAddress: '', manifest: blankManifest(nodeId, 'cmd-sess'),
        }, metaWithFingerprint(FP))
        expect(res.assignedState).toBe(1)
        expect(res.sessionToken).not.toBe('')
        expect(sessions.resolve(res.sessionToken)?.nodeId).toBe(nodeId)
    })

    it('rejects Register when manifest.nodeId differs from nodeId', async () => {
        const { nodeId, token } = await registry.provision({
            nodeName: 'mismatch', certFingerprint: FP, createdVia: 'manual', autoActivate: true,
        })
        await expect(callUnary(client.register.bind(client), {
            nodeId, token, listenAddress: '', manifest: blankManifest('someone-else', 'cmd-mm'),
        }, metaWithFingerprint(FP))).rejects.toMatchObject({ code: grpc.status.INVALID_ARGUMENT })
        expect(aggregator.getManifest(nodeId)).toBeUndefined()
        expect(aggregator.getManifest('someone-else')).toBeUndefined()
    })

    it('does not route a PENDING node until it is approved and re-registers', async () => {
        const { nodeId, token } = await registry.provision({
            nodeName: 'pending', certFingerprint: FP, createdVia: 'manual', autoActivate: false,
        })
        const req: RegisterRequest = {
            nodeId, token, listenAddress: '127.0.0.1:50099', manifest: blankManifest(nodeId, 'cmd-pending'),
        }
        const pending: RegisterResponse = await callUnary(client.register.bind(client), req, metaWithFingerprint(FP))
        expect(pending.assignedState).toBe(0)
        expect(pending.sessionToken).toBe('')
        expect(aggregator.getManifest(nodeId)).toBeUndefined()
        expect(registrationCallbacks.map(c => c.nodeId)).not.toContain(nodeId)

        await registry.approve(nodeId)
        const active: RegisterResponse = await callUnary(client.register.bind(client), req, metaWithFingerprint(FP))
        expect(active.assignedState).toBe(1)
        expect(active.sessionToken).not.toBe('')
        expect(aggregator.getManifest(nodeId)?.commands[0].name).toBe('cmd-pending')
    })
    it('Heartbeat without a session is UNAUTHENTICATED', async () => {
        const md = metaWithFingerprint(FP)
        md.set('x-cmdhub-node-id', 'whatever')
        const err = await heartbeatError(client, md)
        expect(err.code).toBe(grpc.status.UNAUTHENTICATED)
    })

    it('Heartbeat with a forged session is UNAUTHENTICATED', async () => {
        const err = await heartbeatError(client, sessionMeta('forged-token'))
        expect(err.code).toBe(grpc.status.UNAUTHENTICATED)
    })

    it('ending the current heartbeat stream disconnects the node', async () => {
        const { nodeId, sessionToken } = await registerActive('hb-end', 'cmd-hb-end')
        const hb = client.heartbeat(sessionMeta(sessionToken))
        hb.on('data', () => { /* ignore */ })
        hb.on('error', () => { /* ignore */ })
        hb.write({ timestampMs: Date.now(), samples: [] })
        await sleep(50)
        hb.end()
        await sleep(100)
        expect(disconnects).toContain(nodeId)
        expect(aggregator.getManifest(nodeId)).toBeUndefined()
    })

    it('a stale heartbeat stream ending does not detach a re-registered node', async () => {
        const first = await registerActive('hb-stale', 'cmd-hb-stale')
        const oldStream = client.heartbeat(sessionMeta(first.sessionToken))
        oldStream.on('data', () => { /* ignore */ })
        oldStream.on('error', () => { /* ignore */ })
        oldStream.write({ timestampMs: Date.now(), samples: [] })
        await sleep(50)

        const again: RegisterResponse = await callUnary(
            client.register.bind(client), first.req, metaWithFingerprint(FP),
        )
        expect(again.sessionToken).not.toBe(first.sessionToken)

        oldStream.end()
        await sleep(100)
        expect(disconnects).not.toContain(first.nodeId)
        expect(aggregator.getManifest(first.nodeId)?.commands[0].name).toBe('cmd-hb-stale')
    })

    it('warns loudly when a node re-registers while its heartbeat is still open', async () => {
        const warn = jest.spyOn(log, 'warn')
        const first = await registerActive('dup', 'cmd-dup')
        const stream = client.heartbeat(sessionMeta(first.sessionToken))
        stream.on('data', () => { /* ignore */ })
        stream.on('error', () => { /* ignore */ })
        stream.write({ timestampMs: Date.now(), samples: [] })
        await sleep(50)

        await callUnary(client.register.bind(client), first.req, metaWithFingerprint(FP))
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('still open'))
        warn.mockRestore()
        stream.end()
    })
})
