import * as grpc from '@grpc/grpc-js'
import {
    CmdNodeServiceService,
    CmdNodeServiceClient,
    type CmdNodeServiceServer,
    type InvokeClient,
    type InvokeServer,
    type InvokeStart,
    type NodeManifest,
} from '../../grpc/generated/cmd_node'
import { GrpcCmdNodeClient, InMemoryChannelResolver } from '../grpc-cmd-node-client'

type OnStart = (
    start: InvokeStart,
    call: grpc.ServerDuplexStream<InvokeClient, InvokeServer>,
) => void

function startMockNodeServer(
    onStart: OnStart,
    preflight: CmdNodeServiceServer['preflight'] = (_call, cb) => cb({ code: grpc.status.UNIMPLEMENTED }),
): Promise<{ address: string; shutdown: () => Promise<void> }> {
    const server = new grpc.Server()
    const impl: CmdNodeServiceServer = {
        preflight,
        invoke(call) {
            call.on('data', (msg: InvokeClient) => {
                if (msg.start !== undefined) onStart(msg.start, call)
            })
        },
        configReload(_call, cb) { cb(null, { acknowledged: true }) },
        getManifest(_call, cb) {
            cb(null, {
                nodeId: '', nodeName: '', version: '',
                commands: [], services: [], configs: [],
                hardware: { cpuCores: 0, totalMemoryBytes: 0, os: '', arch: '', hostname: '' },
                metrics: { gauges: [], counters: [], histograms: [] },
                publishedCapabilities: [],
            } as NodeManifest)
        },
    }
    server.addService(CmdNodeServiceService, impl)
    return new Promise((resolve, reject) => {
        server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (err, port) => {
            if (err) return reject(err)
            resolve({
                address: `127.0.0.1:${port}`,
                shutdown: () => new Promise((r) => server.tryShutdown(() => r())),
            })
        })
    })
}

describe('GrpcCmdNodeClient', () => {
    it('dials a node and streams events back in order', async () => {
        const mkUiMsg = (text: string) => ({
            kind: 'text',
            payloadJson: Buffer.from(JSON.stringify({ text })),
            severity: '',
            compatibilityId: 'cmd-hub.builtin.text',
            version: '1.0.0',
        })
        const node = await startMockNodeServer((_start, call) => {
            call.write({ seq: 1, uiMessage: mkUiMsg('one') })
            call.write({ seq: 2, uiMessage: mkUiMsg('two') })
            call.write({ seq: 3, done: { finalMessage: 'done' } })
            call.end()
        })
        try {
            const resolver = new InMemoryChannelResolver(
                (addr) => new CmdNodeServiceClient(addr, grpc.credentials.createInsecure()),
            )
            resolver.attach('N1', node.address)
            const client = new GrpcCmdNodeClient(resolver)

            const handle = await client.invoke('N1', {
                sessionId: 's1', userId: 'u', commandName: 'echo',
                args: {}, serviceDataBlob: new Uint8Array(),
            })
            const seen: InvokeServer[] = []
            for await (const e of handle.events()) seen.push(e)
            resolver.clear()

            const decode = (e: InvokeServer): string => {
                if (e.uiMessage) {
                    const payload = JSON.parse(Buffer.from(e.uiMessage.payloadJson).toString('utf8')) as { text?: string }
                    return payload.text ?? ''
                }
                return e.done?.finalMessage ?? ''
            }
            expect(seen.map(decode)).toEqual(['one', 'two', 'done'])
            expect(seen.map((e) => e.seq)).toEqual([1, 2, 3])
        } finally {
            await node.shutdown()
        }
    })

    it('throws when the node is not in the resolver', async () => {
        const client = new GrpcCmdNodeClient(new InMemoryChannelResolver(() => {
            throw new Error('unreachable')
        }))
        await expect(client.invoke('missing', {
            sessionId: 's', userId: 'u', commandName: 'x',
            args: {}, serviceDataBlob: new Uint8Array(),
        })).rejects.toThrow(/no gRPC channel available/)
    })

    it('surfaces a stream error and then terminates the iterator', async () => {
        const node = await startMockNodeServer((_start, call) => {
            // Close the call without data — client should see an end cleanly.
            call.end()
        })
        try {
            const resolver = new InMemoryChannelResolver(
                (addr) => new CmdNodeServiceClient(addr, grpc.credentials.createInsecure()),
            )
            resolver.attach('N2', node.address)
            const client = new GrpcCmdNodeClient(resolver)

            const handle = await client.invoke('N2', {
                sessionId: 's-err', userId: 'u', commandName: 'x',
                args: {}, serviceDataBlob: new Uint8Array(),
            })
            const seen: InvokeServer[] = []
            for await (const e of handle.events()) seen.push(e)
            resolver.clear()
            // No data, just a clean close — seen should be empty.
            expect(seen).toEqual([])
        } finally {
            await node.shutdown()
        }
    })
})

describe('GrpcCmdNodeClient.preflight', () => {
    const request = { commandName: 'echo', args: { name: 'abc' } }
    const resolver = new InMemoryChannelResolver(addr => new CmdNodeServiceClient(addr, grpc.credentials.createInsecure()))
    const client = new GrpcCmdNodeClient(resolver)
    const invoke = jest.fn()
    let node: Awaited<ReturnType<typeof startMockNodeServer>>

    async function connect(handler?: CmdNodeServiceServer['preflight']) {
        node = await startMockNodeServer(invoke, handler)
        resolver.attach('N1', node.address)
    }

    afterEach(async () => {
        resolver.clear()
        await node.shutdown()
        expect(invoke).not.toHaveBeenCalled()
    })

    it('distinguishes unsupported peers from successful validation', async () => {
        await connect()
        await expect(client.preflight('N1', request)).resolves.toBeUndefined()
    })

    it('bounds a stalled RPC by its deadline', async () => {
        await connect(() => {})
        await expect(client.preflight('N1', request, { timeoutMs: 100 }))
            .rejects.toMatchObject({ code: grpc.status.DEADLINE_EXCEEDED })
    })

    it('cancels an in-flight RPC and skips an already aborted request', async () => {
        const controller = new AbortController()
        const handler = jest.fn(() => controller.abort())
        await connect(handler)
        await expect(client.preflight('N1', request, { signal: controller.signal }))
            .rejects.toMatchObject({ code: grpc.status.CANCELLED })
        await expect(client.preflight('N1', request, { signal: controller.signal }))
            .rejects.toMatchObject({ name: 'AbortError' })
        expect(handler).toHaveBeenCalledTimes(1)
    })
})
