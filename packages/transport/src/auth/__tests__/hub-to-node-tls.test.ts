import * as grpc from '@grpc/grpc-js'
import { createCA, signHubCert, signNodeCert } from '../../ca'
import { hubToNodeCredentials, HUB_TO_NODE_CHANNEL_OPTIONS } from '../../grpc-server/tls'
import { CmdNodeServiceClient, CmdNodeServiceService, type CmdNodeServiceServer, type NodeManifest } from '../../grpc/generated/cmd_node'

const manifest: NodeManifest = {
    nodeId: 'n1', nodeName: 'n1', version: '1.0.0', commands: [], services: [], configs: [],
    hardware: { cpuCores: 1, totalMemoryBytes: 0, os: '', arch: '', hostname: '' },
    metrics: { gauges: [], counters: [], histograms: [] }, publishedCapabilities: [],
}

describe('hubToNodeCredentials', () => {
    const ca = createCA('test-ca')
    const hub = signHubCert(ca, ['localhost'])
    const node = signNodeCert(ca, 'node-1')
    const material = { ca: Buffer.from(ca.certPem), cert: Buffer.from(hub.certPem), key: Buffer.from(hub.keyPem) }
    let server: grpc.Server
    let addr: string

    beforeAll(async () => {
        server = new grpc.Server()
        server.addService(CmdNodeServiceService, {
            invoke: () => { /* unused */ },
            preflight: (_c, cb) => cb({ code: grpc.status.UNIMPLEMENTED }),
            configReload: (_c, cb) => cb(null, { acknowledged: true }),
            getManifest: (_c, cb) => cb(null, manifest),
        } as CmdNodeServiceServer)
        const creds = grpc.ServerCredentials.createSsl(
            Buffer.from(ca.certPem),
            [{ cert_chain: Buffer.from(node.certPem), private_key: Buffer.from(node.keyPem) }],
            true,
        )
        const port = await new Promise<number>((resolve, reject) =>
            server.bindAsync('127.0.0.1:0', creds, (e, p) => (e ? reject(e) : resolve(p))))
        addr = `127.0.0.1:${port}`
    })
    afterAll(() => server.forceShutdown())

    const getManifest = (client: CmdNodeServiceClient) =>
        new Promise<NodeManifest>((resolve, reject) =>
            client.getManifest({ nodeId: 'n1' }, (e, r) => (e ? reject(e) : resolve(r))))

    it('connects when the node cert matches the registered fingerprint', async () => {
        const client = new CmdNodeServiceClient(addr, hubToNodeCredentials(material, node.fingerprint), HUB_TO_NODE_CHANNEL_OPTIONS)
        await expect(getManifest(client)).resolves.toMatchObject({ nodeId: 'n1' })
        client.close()
    })

    it('refuses a node whose cert does not match the registered fingerprint', async () => {
        const other = signNodeCert(ca, 'other')
        const client = new CmdNodeServiceClient(addr, hubToNodeCredentials(material, other.fingerprint), HUB_TO_NODE_CHANNEL_OPTIONS)
        await expect(getManifest(client)).rejects.toMatchObject({ code: grpc.status.UNAVAILABLE })
        client.close()
    })
})
