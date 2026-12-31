import { CmdArgumentProxy, type BaseUIContext } from '@cmd-hub/common'
import { CommandCatalog, type CommandCatalogOptions } from '../../../cmdhub/command-catalog'
import type { IUI } from '../../../ui'
import { CmdDispatcher, type DispatcherRepos } from '../dispatcher'
import type { ICmdOneShot } from '../../types/command'
import type { RemoteCmdInvoker } from '../remote-invoker'

const ctx: BaseUIContext = {
    type: 'telegram',
    manager: { id: 'm1', userId: 321 },
    reply: jest.fn(),
}
const ui = { ContextType: () => 'telegram' } as IUI<BaseUIContext>
const compiled = { command: 'report', proxy: CmdArgumentProxy.empty(), raw: new Map(), billingRunId: 'run' }

function setup(billing?: CommandCatalogOptions['billing'], ledgerEnabled = true) {
    const ledger = {
        reserve: jest.fn().mockResolvedValue('reserved'),
        checkpoint: jest.fn().mockResolvedValue(undefined),
        settle: jest.fn().mockResolvedValue('capture'),
        recordCompletion: jest.fn().mockResolvedValue(undefined),
    }
    const dispatcher = new CmdDispatcher<BaseUIContext>()
    const executor = jest.fn<ReturnType<ICmdOneShot<BaseUIContext>>, Parameters<ICmdOneShot<BaseUIContext>>>()
    dispatcher.register({ command: { command: 'report', description: 'Report' }, invokable: executor })
    dispatcher.attachCommandCatalog(new CommandCatalog({ mode: 'merge', billing }))
    if (ledgerEnabled) dispatcher.attachRepos({ billingLedger: ledger } as unknown as DispatcherRepos)
    return { ledger, dispatcher, executor, execute: () => dispatcher.executeCompiled('account:m1', compiled, ctx, ui) }
}

describe('dispatcher billing', () => {
    const pricing = { prices: { report: { credits: 3 } } }

    it('captures on success and prevents duplicate execution', async () => {
        const { ledger, executor, execute } = setup(pricing)
        await expect(execute()).resolves.toMatchObject({ success: true })
        expect(ledger.reserve).toHaveBeenCalledWith('account:m1', 'run', 3, { command: 'report', creditsEnabled: true })
        expect(ledger.settle).toHaveBeenCalledWith('account:m1', 'run', 'capture')
        ledger.reserve.mockResolvedValue('duplicate')
        await expect(execute()).resolves.toMatchObject({ success: false })
        expect(executor).toHaveBeenCalledTimes(1)
    })

    it('reports the local checkpoint and requests release after a failure', async () => {
        const { ledger, executor, execute } = setup(pricing)
        executor.mockImplementation(async (_args, _ctx, _ui, billing) => {
            await billing?.checkpoint()
            throw new Error('failed')
        })
        await expect(execute()).rejects.toThrow('failed')
        expect(ledger.checkpoint).toHaveBeenCalledWith('account:m1', 'run')
        expect(ledger.settle).toHaveBeenCalledWith('account:m1', 'run', 'release')
    })

    it('keeps the existing execution path when the ledger is absent', async () => {
        const { executor, execute } = setup(pricing, false)
        await expect(execute()).resolves.toMatchObject({ success: true })
        expect(executor).toHaveBeenCalledWith(compiled.proxy, ctx, ui)
    })

    it('checks access before billing and blocks unaffordable or disabled runs', async () => {
        const { dispatcher, ledger, executor, execute } = setup(pricing)
        jest.spyOn(dispatcher, 'checkAccess').mockResolvedValueOnce({ success: false, markup: { text: 'denied' } })
        await expect(execute()).resolves.toMatchObject({ success: false })
        expect(ledger.reserve).not.toHaveBeenCalled()
        ledger.reserve.mockResolvedValue('insufficient')
        await expect(execute()).resolves.toMatchObject({ success: false })
        expect(executor).not.toHaveBeenCalled()

        for (const disabled of [
            { ...pricing, creditsEnabled: false },
            { services: { reports: { creditsEnabled: false } }, prices: { report: { credits: 3, service: 'reports' } } },
            { prices: { report: { credits: 3, creditsEnabled: false } } },
        ]) {
            const run = setup(disabled)
            run.ledger.reserve.mockResolvedValue('credits-disabled')
            await expect(run.execute()).resolves.toMatchObject({ success: false })
            expect(run.ledger.reserve).toHaveBeenCalledWith('account:m1', 'run', 3, { command: 'report', creditsEnabled: false })
            expect(run.executor).not.toHaveBeenCalled()
        }
    })

    it('releases an interrupted remote run', async () => {
        const { dispatcher, ledger, execute } = setup(pricing)
        jest.spyOn(dispatcher, 'tryGetInvokable').mockReturnValue(undefined)
        jest.spyOn(dispatcher, 'checkAccess').mockResolvedValue(undefined)
        dispatcher.attachRemoteInvoker({
            invokeLegacy: jest.fn().mockResolvedValue({ success: false, uncertain: true, markup: { text: 'Interrupted' } }),
        } as unknown as RemoteCmdInvoker)
        await expect(execute()).resolves.toMatchObject({ success: false, uncertain: true })
        expect(ledger.settle).toHaveBeenCalledWith('account:m1', 'run', 'release')
    })

    it('releases a reservation acquired during shutdown without starting its command', async () => {
        const { dispatcher, ledger, executor, execute } = setup(pricing)
        let grantReservation!: () => void
        const started = new Promise<void>(signal => {
            ledger.reserve.mockImplementation(() => new Promise(resolve => {
                grantReservation = () => resolve('reserved')
                signal()
            }))
        })
        const run = execute()
        await started
        const shutdown = dispatcher.releaseBillingReservations()
        grantReservation()
        await shutdown
        await expect(run).resolves.toMatchObject({ success: false })
        expect(executor).not.toHaveBeenCalled()
        expect(ledger.settle).toHaveBeenCalledTimes(1)
        expect(ledger.settle).toHaveBeenCalledWith('account:m1', 'run', 'release')
    })

})
