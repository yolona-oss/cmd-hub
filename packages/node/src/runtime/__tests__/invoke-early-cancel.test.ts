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
