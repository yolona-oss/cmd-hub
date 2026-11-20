import * as grpc from '@grpc/grpc-js'
import { z } from 'zod'
import { EventEmitter } from 'events'
import { Application, Phase, log } from '@cmd-hub/common'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { CmdHubProto, createCA, signHubCert, signNodeCert } from '@cmd-hub/transport'
import { HubClientMiddleware } from '../hub-client-middleware'
import type { IHubServiceClient } from '../../runtime/hub-client'
import {
    CAP_NodeManifest,
    CAP_NodeInvokeBoundAddress,
    CAP_NodeHubClient,
    CAP_NodeMetricsCollector,
    CAP_NodeInvokeCertFingerprint,
} from '../../capabilities'

type RegisterRequest = CmdHubProto.RegisterRequest
type RegisterResponse = CmdHubProto.RegisterResponse
type HeartbeatClient = CmdHubProto.HeartbeatClient
type HeartbeatServer = CmdHubProto.HeartbeatServer
type WriteGrantRequest = CmdHubProto.WriteGrantRequest
type WriteGrantResponse = CmdHubProto.WriteGrant

class FakeHubServiceClient implements IHubServiceClient {
    public lastRegister: RegisterRequest | null = null
    public registerCalls = 0
    public heartbeatCalls = 0
    public heartbeatWrites: HeartbeatClient[] = []
    public closed = false
    private hbStreams: EventEmitter[] = []

    register(
        req: RegisterRequest,
        _md: grpc.Metadata,
        cb: (err: grpc.ServiceError | null, resp: RegisterResponse) => void,
    ): grpc.ClientUnaryCall {
        this.registerCalls += 1
        this.lastRegister = req
        const resp: RegisterResponse = { sessionToken: 'tok', pollIntervalMs: 50, assignedState: 1 }
        setImmediate(() => cb(null, resp))
        return {} as grpc.ClientUnaryCall
    }

    heartbeat(
        _md: grpc.Metadata,
    ): grpc.ClientDuplexStream<HeartbeatClient, HeartbeatServer> {
        this.heartbeatCalls += 1
        const bus = new EventEmitter() as EventEmitter & {
            write: (msg: HeartbeatClient) => boolean
            end: () => void
        }
        bus.write = (msg: HeartbeatClient) => {
            this.heartbeatWrites.push(msg)
            return true
        }
        bus.end = () => { bus.emit('end') }
        this.hbStreams.push(bus)
        return bus as unknown as grpc.ClientDuplexStream<HeartbeatClient, HeartbeatServer>
    }

    createWriteGrant(
        _req: WriteGrantRequest,
        _md: grpc.Metadata,
        cb: (err: grpc.ServiceError | null, resp: WriteGrantResponse) => void,
    ): grpc.ClientUnaryCall {
        const resp: WriteGrantResponse = {
            grantId: 'fake-grant',
            uploadUrl: 'http://example.invalid/upload',
            token: 'fake-token',
            expiresAtMs: Date.now() + 60_000,
            prospectiveHandle: undefined,
        }
        setImmediate(() => cb(null, resp))
        return {} as grpc.ClientUnaryCall
    }

    close(): void { this.closed = true }
}

class TestNodeApp extends Application<any> {
    constructor(
        inline: any,
        private readonly manifest: CmdHubProto.NodeManifest,
        private readonly listenAddr: string,
    ) {
        super({
            configPath: '',
            baseSchema: z.object({}),
            inlineConfig: inline,
            name: `hub-client-mw-${Math.random().toString(36).slice(2)}`,
        })
    }
    async run(): Promise<void> {}

    async Initialize(): Promise<void> {
        this.provide(CAP_NodeManifest, this.manifest)
        this.provide(CAP_NodeInvokeBoundAddress, this.listenAddr)
        await super.Initialize()
    }
}

const manifest: CmdHubProto.NodeManifest = {
    nodeId: 'n-1', nodeName: 'n1', version: '0.0.1',
    commands: [], services: [], configs: [],
    hardware: { cpuCores: 1, totalMemoryBytes: 1, os: 'x', arch: 'x', hostname: 'h' },
    metrics: { gauges: [], counters: [], histograms: [] },
    publishedCapabilities: [],
}

describe('HubClientMiddleware', () => {
    it('contributes a zod schema under the "hub" namespace', () => {
        const mw = new HubClientMiddleware()
        expect(mw.namespace).toBe('hub')
        const parsed = mw.schema.parse({
            address: 'localhost:1', token: 't', nodeId: 'n', nodeName: 'n', version: '1.0.0',
        })
        expect((parsed as any).certFingerprint).toBe('')
        expect((parsed as any).tls).toEqual({ caCertPath: '', certPath: '', keyPath: '', serverName: '' })
    })

    it('refuses to connect without TLS config unless insecure', async () => {
        const app = new TestNodeApp({
            hub: { address: 'localhost:1', token: 't', nodeId: 'n-1', nodeName: 'n1', version: '1.0.0' },
        }, manifest, '').use(new HubClientMiddleware())
        await expect(app.Initialize()).rejects.toThrow(
            'HubClientMiddleware: missing hub.tls.caCertPath, hub.tls.certPath, hub.tls.keyPath (',
        )
    })

    it('installs in the Services phase', () => {
        const mw = new HubClientMiddleware()
        expect(mw.phase).toBe(Phase.Services)
    })

    it('registers with the hub and publishes _hubClient + _metrics', async () => {
        const fake = new FakeHubServiceClient()
        const app = new TestNodeApp({
            hub: {
                address: 'localhost:50051', token: 't', nodeId: 'n-1',
                nodeName: 'n1', version: '0.0.1', heartbeatIntervalMs: 1000,
            },
        }, manifest, '127.0.0.1:50052')
            .use(new HubClientMiddleware({ clientOverride: fake }))

        await app.Initialize()

        expect(fake.registerCalls).toBe(1)
        expect(fake.lastRegister?.nodeId).toBe('n-1')
        expect(fake.lastRegister?.manifest?.nodeId).toBe('n-1')
        expect(fake.lastRegister?.listenAddress).toBe('127.0.0.1:50052')
        expect(fake.heartbeatCalls).toBe(1)
        expect(fake.heartbeatWrites.length).toBeGreaterThan(0)
        expect(app.get(CAP_NodeHubClient)).toBeDefined()
        expect(app.get(CAP_NodeMetricsCollector)).toBeTruthy()

        await app.terminate()
        expect(app.get(CAP_NodeHubClient)).toBeUndefined()
        expect(app.get(CAP_NodeMetricsCollector)).toBeUndefined()
    })

    it('throws during install when CAP_NodeManifest is missing', async () => {
        class NakedApp extends Application<any> {
            constructor() {
                super({
                    configPath: '', baseSchema: z.object({}),
                    inlineConfig: {
                        hub: {
                            address: 'localhost:1', token: 't', nodeId: 'n',
                            nodeName: 'n', version: '1.0.0',
                        },
                    },
                    name: `naked-${Math.random().toString(36).slice(2)}`,
                })
            }
            async run(): Promise<void> {}
        }
        const app = new NakedApp().use(new HubClientMiddleware({ clientOverride: new FakeHubServiceClient() }))
        await expect(app.Initialize()).rejects.toThrow(/CAP_NodeManifest/)
    })

    it('skipNetwork avoids Register + Heartbeat but still stashes capabilities', async () => {
        const fake = new FakeHubServiceClient()
        const app = new TestNodeApp({
            hub: {
                address: 'localhost:1', token: 't', nodeId: 'n-1',
                nodeName: 'n1', version: '0.0.1',
            },
        }, manifest, '')
            .use(new HubClientMiddleware({ clientOverride: fake, skipNetwork: true }))

        await app.Initialize()
        expect(fake.registerCalls).toBe(0)
        expect(fake.heartbeatCalls).toBe(0)
        expect(app.get(CAP_NodeHubClient)).toBeDefined()
        await app.terminate()
    })

    describe('over mTLS to a hub at an IP address', () => {
        const ca = createCA('test-ca')
        const hub = signHubCert(ca, ['localhost', '127.0.0.1'])
        const node = signNodeCert(ca, 'node-1')
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmdhub-hubclient-tls-'))
        fs.writeFileSync(path.join(dir, 'ca.crt'), ca.certPem)
        fs.writeFileSync(path.join(dir, 'node.crt'), node.certPem)
        fs.writeFileSync(path.join(dir, 'node.key'), node.keyPem)
        const tls = {
            caCertPath: path.join(dir, 'ca.crt'),
            certPath: path.join(dir, 'node.crt'),
            keyPath: path.join(dir, 'node.key'),
        }
        let server: grpc.Server
        let address: string
        let registers = 0

        beforeAll(async () => {
            server = new grpc.Server()
            server.addService(CmdHubProto.CmdHubServiceService, {
                register: (_c, cb) => { registers++; cb(null, { sessionToken: 'tok', pollIntervalMs: 60_000, assignedState: 1 }) },
                heartbeat: () => { /* keep open */ },
                createWriteGrant: (_c, cb) => cb({ code: grpc.status.UNIMPLEMENTED } as grpc.ServiceError, null),
            } as CmdHubProto.CmdHubServiceServer)
            const creds = grpc.ServerCredentials.createSsl(
                Buffer.from(ca.certPem),
                [{ cert_chain: Buffer.from(hub.certPem), private_key: Buffer.from(hub.keyPem) }],
                true,
            )
            const port = await new Promise<number>((resolve, reject) =>
                server.bindAsync('127.0.0.1:0', creds, (e, p) => (e ? reject(e) : resolve(p))))
            address = `127.0.0.1:${port}`
        })
        afterAll(() => server.forceShutdown())

        const hubCfg = (extraTls: Record<string, string> = {}) => ({
            hub: {
                address, token: 't', nodeId: 'n-1', nodeName: 'n1', version: '1.0.0',
                certFingerprint: node.fingerprint, tls: { ...tls, ...extraTls },
            },
        })

        it('registers when hub.tls.serverName names a DNS SAN of the hub cert', async () => {
            const app = new TestNodeApp(hubCfg({ serverName: 'localhost' }), manifest, '').use(new HubClientMiddleware())
            await app.Initialize()
            expect(registers).toBe(1)
            await app.terminate()
        }, 20_000)

        it('fails at startup with a named key when the address is an IP and no serverName is set', async () => {
            const app = new TestNodeApp(hubCfg(), manifest, '').use(new HubClientMiddleware())
            await expect(app.Initialize()).rejects.toThrow(/hub\.tls\.serverName/)
        })

        it('names only the TLS keys that are missing', async () => {
            const cfg = hubCfg({ serverName: 'localhost' })
            cfg.hub.tls.keyPath = ''
            const app = new TestNodeApp(cfg, manifest, '').use(new HubClientMiddleware())
            await expect(app.Initialize()).rejects.toThrow('HubClientMiddleware: missing hub.tls.keyPath (')
        })

        it('warns when the invoke server serves a different cert than the one used to register', async () => {
            const warn = jest.spyOn(log, 'warn')
            const other = signNodeCert(ca, 'other')
            const app = new TestNodeApp(hubCfg({ serverName: 'localhost' }), manifest, '').use(new HubClientMiddleware())
            app.provide(CAP_NodeInvokeCertFingerprint, other.fingerprint)
            await app.Initialize()
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('different certificates'))
            warn.mockRestore()
            await app.terminate()
        }, 20_000)
    })
})
