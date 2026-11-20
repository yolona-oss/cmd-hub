import * as grpc from '@grpc/grpc-js'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { z } from 'zod'
import { Application, Phase } from '@cmd-hub/common'
import { CmdHubProto, createCA, signHubCert, signNodeCert } from '@cmd-hub/transport'
import { InvokeServerMiddleware } from '../invoke-server-middleware'
import type { IExecutor } from '../../runtime/invoke-server'
import {
    CAP_NodeExecutor,
    CAP_NodeInvokeServer,
    CAP_NodeInvokeBoundAddress,
} from '../../capabilities'

function stubExecutor(): IExecutor {
    return {
        async createService() { throw new Error('unreachable in this test') },
        getManifest() {
            return {
                nodeId: 'n', nodeName: 'n', version: '1.0.0',
                commands: [], services: [], configs: [],
                hardware: { cpuCores: 1, totalMemoryBytes: 1, os: 'x', arch: 'x', hostname: 'h' },
                metrics: { gauges: [], counters: [], histograms: [] },
                publishedCapabilities: [],
            }
        },
    }
}

class TestApp extends Application<any> {
    constructor(inline: any, private readonly executor: IExecutor) {
        super({
            configPath: '', baseSchema: z.object({}),
            inlineConfig: inline,
            name: `invoke-srv-mw-${Math.random().toString(36).slice(2)}`,
        })
    }
    async run(): Promise<void> {}

    async Initialize(): Promise<void> {
        this.provide(CAP_NodeExecutor, this.executor)
        await super.Initialize()
    }
}

describe('InvokeServerMiddleware', () => {
    it('contributes a zod schema under "invokeServer"', () => {
        const mw = new InvokeServerMiddleware()
        expect(mw.namespace).toBe('invokeServer')
        expect(mw.schema.parse({ bindAddress: '127.0.0.1:0' })).toEqual({
            bindAddress: '127.0.0.1:0',
            hubCertFingerprint: '',
            tls: { caCertPath: '', certPath: '', keyPath: '' },
        })
    })

    it('installs in the Transport phase', () => {
        const mw = new InvokeServerMiddleware()
        expect(mw.phase).toBe(Phase.Transport)
    })

    it('starts a gRPC server and publishes _invokeServer + _invokeBoundAddress', async () => {
        const app = new TestApp({
            invokeServer: { bindAddress: '127.0.0.1:0' },
        }, stubExecutor())
            .use(new InvokeServerMiddleware({ insecure: true }))

        await app.Initialize()
        const handle = app.get(CAP_NodeInvokeServer)
        const bound = app.get(CAP_NodeInvokeBoundAddress)!
        expect(handle).toBeTruthy()
        expect(typeof bound).toBe('string')
        expect(bound).toMatch(/^127\.0\.0\.1:\d+$/)

        // Dial into it and call GetManifest to prove wiring.
        const client = new CmdHubProto.CmdNodeServiceClient(bound, grpc.credentials.createInsecure())
        const manifest = await new Promise<CmdHubProto.NodeManifest>((resolve, reject) => {
            client.getManifest({ nodeId: 'n' }, (err, resp) => {
                if (err) reject(err); else resolve(resp)
            })
        })
        expect(manifest.nodeId).toBe('n')
        client.close()

        await app.terminate()
        expect(app.get(CAP_NodeInvokeServer)).toBeUndefined()
        expect(app.get(CAP_NodeInvokeBoundAddress)).toBeUndefined()
    }, 20_000)

    it('throws during install when CAP_NodeExecutor is missing', async () => {
        class NakedApp extends Application<any> {
            constructor() {
                super({
                    configPath: '', baseSchema: z.object({}),
                    inlineConfig: { invokeServer: { bindAddress: '127.0.0.1:0' } },
                    name: `naked-${Math.random().toString(36).slice(2)}`,
                })
            }
            async run(): Promise<void> {}
        }
        const app = new NakedApp().use(new InvokeServerMiddleware({ insecure: true }))
        await expect(app.Initialize()).rejects.toThrow(/CAP_NodeExecutor/)
    })

    it('refuses to start without TLS config unless insecure', async () => {
        const app = new TestApp({ invokeServer: { bindAddress: '127.0.0.1:0' } }, stubExecutor())
            .use(new InvokeServerMiddleware())
        await expect(app.Initialize()).rejects.toThrow(
            'InvokeServerMiddleware: missing invokeServer.tls.caCertPath, invokeServer.tls.certPath, invokeServer.tls.keyPath, invokeServer.hubCertFingerprint',
        )
    })

    it('names only the TLS keys that are missing', async () => {
        const app = new TestApp({
            invokeServer: { bindAddress: '127.0.0.1:0', tls: { caCertPath: '/x/ca.crt', certPath: '/x/node.crt' } },
        }, stubExecutor()).use(new InvokeServerMiddleware())
        await expect(app.Initialize()).rejects.toThrow(
            'InvokeServerMiddleware: missing invokeServer.tls.keyPath, invokeServer.hubCertFingerprint (',
        )
    })

    it('normalises hubCertFingerprint pasted in openssl form', () => {
        const hex = 'ab'.repeat(32)
        const openssl = hex.toUpperCase().match(/../g)!.join(':')
        const parsed = new InvokeServerMiddleware().schema.parse({ bindAddress: 'x:1', hubCertFingerprint: openssl })
        expect(parsed.hubCertFingerprint).toBe(hex)
    })

    it('rejects a hubCertFingerprint that is not a SHA-256 fingerprint', () => {
        expect(() => new InvokeServerMiddleware().schema.parse({ bindAddress: 'x:1', hubCertFingerprint: 'not-a-fingerprint' }))
            .toThrow(/64 hex/)
    })

    describe('with mTLS', () => {
        const ca = createCA('test-ca')
        const hub = signHubCert(ca, ['localhost'])
        const node = signNodeCert(ca, 'node-1')
        const stranger = signNodeCert(ca, 'stranger')
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmdhub-invoke-tls-'))
        fs.writeFileSync(path.join(dir, 'ca.crt'), ca.certPem)
        fs.writeFileSync(path.join(dir, 'node.crt'), node.certPem)
        fs.writeFileSync(path.join(dir, 'node.key'), node.keyPem)

        const clientFor = (bound: string, leaf: { certPem: string; keyPem: string }) =>
            new CmdHubProto.CmdNodeServiceClient(bound, grpc.credentials.createSsl(
                Buffer.from(ca.certPem), Buffer.from(leaf.keyPem), Buffer.from(leaf.certPem),
                { checkServerIdentity: () => undefined },
            ), { 'grpc.ssl_target_name_override': 'cmd-hub-node' })
        const getManifest = (c: CmdHubProto.CmdNodeServiceClient) =>
            new Promise<CmdHubProto.NodeManifest>((resolve, reject) =>
                c.getManifest({ nodeId: 'n' }, (e, r) => (e ? reject(e) : resolve(r))))

        it('accepts the hub and rejects any other CA-signed client', async () => {
            const app = new TestApp({
                invokeServer: {
                    bindAddress: '127.0.0.1:0',
                    hubCertFingerprint: hub.fingerprint,
                    tls: {
                        caCertPath: path.join(dir, 'ca.crt'),
                        certPath: path.join(dir, 'node.crt'),
                        keyPath: path.join(dir, 'node.key'),
                    },
                },
            }, stubExecutor()).use(new InvokeServerMiddleware())
            await app.Initialize()
            const bound = app.get(CAP_NodeInvokeBoundAddress)!

            const hubClient = clientFor(bound, hub)
            await expect(getManifest(hubClient)).resolves.toMatchObject({ nodeId: 'n' })
            hubClient.close()

            const strangerClient = clientFor(bound, stranger)
            await expect(getManifest(strangerClient)).rejects.toMatchObject({ code: grpc.status.PERMISSION_DENIED })
            strangerClient.close()

            await app.terminate()
        }, 20_000)
    })
})
