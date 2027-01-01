import { argBranch, argLeaf, CmdArgumentProxy, type BaseUIContext } from '@cmd-hub/common'
import { ManifestAggregator, NODE_PREFLIGHT_CAPABILITY, type ICmdNodeClient } from '@cmd-hub/transport'
import { CommandCatalog } from '../../../cmdhub/command-catalog'
import type { IUI } from '../../../ui'
import { CmdDispatcher, type DispatcherRepos } from '../dispatcher'
import { RemoteCmdInvoker } from '../remote-invoker'

const ctx: BaseUIContext = { type: 'telegram', manager: { id: 'm1', userId: 321 }, reply: jest.fn() }
const ui = { ContextType: () => 'telegram' } as IUI<BaseUIContext>
const tree = argBranch({ title: argLeaf({}), extra: argLeaf({}), file: argLeaf({ displayHint: 'telegram:document' }) })
const catalog = (credits: number) => new CommandCatalog({
    mode: 'explicit', commands: [{
        name: 'report', compatibilityId: 'test.report', majorVersion: 1, description: 'Report',
        roles: ['operator'], argsTree: tree,
    }],
    billing: { prices: { report: { credits } } },
})

function fixture() {
    const aggregator = new ManifestAggregator()
    const pool = aggregator.getPool()
    const attach = (nodeId: string, publishedCapabilities = [NODE_PREFLIGHT_CAPABILITY]) => aggregator.attach({
        nodeId, nodeName: nodeId, version: '1.0.0', publishedCapabilities,
        commands: [{
            name: 'report', compatibilityId: 'test.report', version: '1.0.0', description: 'Report',
            args: tree, aliases: [], preflightPaths: ['title', 'file', 'unknown'],
        }],
        services: [], configs: [], hardware: {}, metrics: {},
    })
    attach('first')
    attach('second')
    const preflight = jest.fn().mockResolvedValue({ invalidPaths: ['title', 'extra', 'private'] })
    const invoke = jest.fn<ReturnType<ICmdNodeClient['invoke']>, Parameters<ICmdNodeClient['invoke']>>(async () => ({
        sessionId: 's', send: async () => {}, cancel: async () => {},
        async *events() { yield { seq: 1, done: { finalMessage: 'done' } } },
    }))
    const active = jest.fn().mockResolvedValue(true)
    const createDashboard = jest.fn().mockReturnValue({ attach: jest.fn(), detach: jest.fn(), onEvent: jest.fn() })
    const ledger = {
        reserve: jest.fn().mockResolvedValue('reserved'), settle: jest.fn().mockResolvedValue('capture'),
        recordCompletion: jest.fn(),
    }
    const principal = jest.fn().mockResolvedValue({ role: 'operator', administer: false })
    const dispatcher = new CmdDispatcher<BaseUIContext>()
    dispatcher.attachAccessPolicy(principal)
    dispatcher.attachCommandCatalog(catalog(2))
    dispatcher.attachManifestAggregator(aggregator)
    dispatcher.attachRepos({
        manager: { findById: async () => ctx.manager }, billingLedger: ledger,
    } as unknown as DispatcherRepos)
    dispatcher.attachRemoteInvoker(new RemoteCmdInvoker({
        aggregator, client: { preflight, invoke }, createDashboard, isNodeActive: active,
    }))
    const raw = new Map([['title', 'draft']])
    const review = () => dispatcher.preflight('report', ctx, 'telegram', new Map([
        ...raw, ['extra', 'unused'], ['file', 'token'], ['unknown', 'private'],
    ]), [], new AbortController().signal)
    const execute = () => dispatcher.executeCompiled('account:m1', {
        command: 'report', proxy: CmdArgumentProxy.empty(), raw, billingRunId: 'run',
    }, ctx, ui)
    return { review, execute, principal, preflight, invoke, active, ledger, pool, aggregator, dispatcher, createDashboard }
}

it('withholds inputs from denied accounts, unauthorized roles and ineligible providers', async () => {
    const { review, principal, preflight, active, pool, ledger } = fixture()
    principal.mockResolvedValueOnce(null).mockResolvedValueOnce({ role: 'user', administer: false })
    await review()
    await review()
    expect(active).not.toHaveBeenCalled()
    pool.members('report')[0].eligibleUIs = new Set(['web'])
    active.mockResolvedValue(false)
    await review()
    expect(active).toHaveBeenCalledTimes(1)
    expect(active).toHaveBeenCalledWith('second', 'report')
    expect(preflight).not.toHaveBeenCalled()
    expect(ledger.reserve).not.toHaveBeenCalled()
})

it('checks only requested fields on a live compatible peer without consuming a turn or reserving credits', async () => {
    const { review, active, pool, ledger, preflight, invoke, createDashboard, aggregator } = fixture()
    aggregator.getManifest('first')!.publishedCapabilities = []
    await expect(review()).resolves.toEqual(['title'])
    expect(active).toHaveBeenCalledWith('second', 'report')
    expect(preflight).toHaveBeenCalledWith('second', { commandName: 'report', args: { title: 'draft' } }, expect.anything())
    expect(pool.pick('report')?.nodeId).toBe('first')
    expect(ledger.reserve).not.toHaveBeenCalled()
    expect(invoke).not.toHaveBeenCalled()
    expect(createDashboard).not.toHaveBeenCalled()
    pool.members('report')[1].command.preflightPaths = undefined
    await expect(review()).resolves.toBeUndefined()
    expect(preflight).toHaveBeenCalledTimes(1)
})

it('rechecks account and current price at submission and respects a depleted balance', async () => {
    const { review, execute, principal, dispatcher, ledger, invoke } = fixture()
    await review()
    principal.mockResolvedValueOnce(null)
    await expect(execute()).resolves.toMatchObject({ success: false })
    expect(ledger.reserve).not.toHaveBeenCalled()
    dispatcher.attachCommandCatalog(catalog(7))
    ledger.reserve.mockResolvedValue('insufficient')
    await expect(execute()).resolves.toMatchObject({ success: false })
    expect(ledger.reserve).toHaveBeenCalledTimes(1)
    expect(ledger.reserve).toHaveBeenCalledWith('account:m1', 'run', 7, expect.anything())
    expect(invoke).not.toHaveBeenCalled()
})

it('selects the replacement provider and reserves and invokes once after review', async () => {
    const { review, execute, principal, aggregator, preflight, ledger, invoke } = fixture()
    await review()
    aggregator.detach('first')
    principal.mockClear()
    await expect(execute()).resolves.toMatchObject({ success: true })
    expect(principal).toHaveBeenCalledTimes(1)
    expect(ledger.reserve).toHaveBeenCalledTimes(1)
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(invoke.mock.calls[0][0]).toBe('second')
    expect(preflight).toHaveBeenCalledTimes(1)
})
