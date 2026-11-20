import 'reflect-metadata'
import { EventEmitter } from 'events'

const mockLog = { trace: jest.fn(), debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
jest.mock('../../../application/logger', () => ({ __esModule: true, default: mockLog, log: mockLog }))
jest.mock('../../../config-registry', () => ({ ConfigRegistry: { register: jest.fn() } }))

import { CmdArg } from '@cmd-hub/common'
import { CmdDispatcher } from '../dispatcher'

class FakeService extends EventEmitter {
    readonly name = 'svc'
    constructor(private readonly emitsDone: boolean) { super() }
    terminate = jest.fn(async () => { if (this.emitsDone) this.emit('done') })
}

describe('CmdDispatcher fixes', () => {
    it('rejects registering the same command name twice', () => {
        const d = new CmdDispatcher()
        const entry = { command: { command: 'dup', description: '' }, invokable: async () => {} } as any
        d.register(entry)
        expect(() => d.register(entry)).toThrow(/already registered: dup/)
    })

    it('stopAllServices resolves when terminate() emits done synchronously', async () => {
        const d = new CmdDispatcher()
        const svc = new FakeService(true)
        d.UserActiveServices('u1').push(svc as any)
        await expect(d.stopAllServices(1000)).resolves.toBeUndefined()
        expect(svc.terminate).toHaveBeenCalled()
    })

    it('stopAllServices gives up on a service that never finishes', async () => {
        const d = new CmdDispatcher()
        d.UserActiveServices('u1').push(new FakeService(false) as any)
        await expect(d.stopAllServices(20)).resolves.toBeUndefined()
        expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('did not finish'))
    })

    it('stopAllServices gives up on a service whose terminate() never settles', async () => {
        const d = new CmdDispatcher()
        const svc = new FakeService(false)
        svc.terminate = jest.fn(() => new Promise<void>(() => { /* never settles */ }))
        d.UserActiveServices('u1').push(svc as any)
        await expect(d.stopAllServices(20)).resolves.toBeUndefined()
    })

    it('a required leaf with a default counts as passed', () => {
        class Args {
            @CmdArg({ required: true, default: '10' })
            limit?: string
        }
        const d = new CmdDispatcher()
        d.register({ command: { command: 'one', description: '', args: Args }, invokable: async () => {} } as any)
        expect(d.isAllArgsPassed('one', [])).toBe(true)
    })
})
