import * as grpc from '@grpc/grpc-js'
import { EventEmitter } from 'events'
import { CmdHubProto } from '@cmd-hub/transport'
import { makeInvokeServerImpl, startNodeGrpcServer, type IExecutor, type RunnableService } from '../invoke-server'

describe('invoke server — cancel during createService', () => {
    it('terminates instead of running a service whose caller already left', async () => {
        let resolveSvc!: (s: RunnableService) => void
        const executor: IExecutor = {
            createService: () => new Promise<RunnableService>((r) => { resolveSvc = r }),
            getManifest: () => { throw new Error('unused') },
        }
        const handle = await startNodeGrpcServer({
            bindAddress: '127.0.0.1:0',
            credentials: grpc.ServerCredentials.createInsecure(),
            impl: makeInvokeServerImpl({ executor, nodeUiMessageRegistry: {} as any }),
        })
        const client = new CmdHubProto.CmdNodeServiceClient(handle.boundAddress, grpc.credentials.createInsecure())
        const call = client.invoke()
        call.on('data', () => { /* ignore */ })
        call.on('error', () => { /* ignore */ })
        call.write({ start: { sessionId: 's', userId: 'u', commandName: 'svc', args: {}, serviceDataBlob: new Uint8Array() } })
        call.write({ cancel: { reason: 'user left' } })
        call.end()
        await new Promise((r) => setTimeout(r, 100))

        const svc = Object.assign(new EventEmitter(), {
            run: jest.fn(async () => {}),
            terminate: jest.fn(async () => {}),
            receiveMsg: jest.fn(async () => {}),
        })
        resolveSvc(svc as unknown as RunnableService)
        await new Promise((r) => setTimeout(r, 50))

        expect(svc.run).not.toHaveBeenCalled()
        expect(svc.terminate).toHaveBeenCalled()
        client.close()
        await handle.shutdown()
    })
})

describe('invoke server billing checkpoint', () => {
    it('waits for the hub to acknowledge the checkpoint before resuming the service', async () => {
        let continued = false
        const executor: IExecutor = {
            async createService(_start, checkpoint) {
                const service = new EventEmitter()
                return Object.assign(service, {
                    async receiveMsg() {},
                    async run() {
                        await checkpoint?.()
                        continued = true
                        service.emit('done', 'finished')
                    },
                })
            },
            getManifest: () => { throw new Error('unused') },
        }
        const handle = await startNodeGrpcServer({
            bindAddress: '127.0.0.1:0',
            credentials: grpc.ServerCredentials.createInsecure(),
            impl: makeInvokeServerImpl({ executor, nodeUiMessageRegistry: {} as any }),
        })
        const client = new CmdHubProto.CmdNodeServiceClient(handle.boundAddress, grpc.credentials.createInsecure())
        const call = client.invoke()
        try {
            const finished = new Promise<string>((resolve, reject) => {
                call.on('error', reject)
                call.on('data', (event: CmdHubProto.InvokeServer) => {
                    if (event.billingCheckpoint) {
                        if (continued) reject(new Error('Service continued before acknowledgement'))
                        call.write({ billingCheckpointAck: {} })
                    }
                    if (event.done) resolve(event.done.finalMessage)
                })
            })
            call.write({
                start: {
                    sessionId: 's', userId: 'u', commandName: 'svc', args: {},
                    serviceDataBlob: new Uint8Array(), billingCheckpointEnabled: true,
                },
            })
            await expect(finished).resolves.toBe('finished')
            expect(continued).toBe(true)
        } finally {
            client.close()
            await handle.shutdown()
        }
    })
})
