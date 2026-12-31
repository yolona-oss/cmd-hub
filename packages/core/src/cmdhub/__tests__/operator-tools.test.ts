import { argBranch, CmdArgumentProxy, type BaseUIContext, type IManagerRepo } from '@cmd-hub/common'
import { CmdDispatcher } from '../../ui/command-processor/dispatcher'
import type { IUI } from '../../ui'
import { CommandCatalog } from '../command-catalog'
import { OperatorTools } from '../operator-tools'

it('requires a current administrator, binds confirmations to their actor, and rejects bans of masters', async () => {
    const dispatcher = new CmdDispatcher<BaseUIContext>()
    const updateById = jest.fn(async () => {})
    const append = jest.fn(async () => {})
    let allowed = true
    let master = false
    const tools = new OperatorTools({
        managers: {
            findById: jest.fn(async () => ({ id: 'target', accountId: 'target-account', status: 'active',
                identities: [{ kind: 'telegram', externalId: master ? '7' : '8' }] })),
            updateById,
        } as unknown as IManagerRepo,
        audit: { append }, masters: () => ['7'], catalog: new CommandCatalog(), hubs: [],
    })
    tools.install(dispatcher)
    jest.spyOn(dispatcher, 'canAdminister').mockImplementation(async () => allowed)
    const reply = jest.fn(async (_text: string) => {})
    const ui = { ContextType: () => 'telegram' } as IUI<BaseUIContext>
    const ctx = { type: 'telegram', manager: { id: 'admin', userId: 7 }, reply }
    const invoke = async (command: string, values: Record<string, string>, actor = ctx) => {
        const entry = dispatcher.tryGetInvokable(command)
        if (!entry || typeof entry.invokable !== 'function') throw new Error('Missing operator command')
        await entry.invokable(new CmdArgumentProxy(new Map(Object.entries(values)), argBranch({})), actor, ui)
    }
    const prepare = async () => {
        await invoke('admin_prepare', { action: 'ban', target: 'target', reason: 'Abuse' })
        return reply.mock.lastCall?.[0].match(/\/admin_confirm ([a-f0-9-]+)/)?.[1] ?? ''
    }
    const code = await prepare()
    expect(code).toBeTruthy()
    allowed = false
    await invoke('admin_confirm', { code })
    allowed = true
    await invoke('admin_confirm', { code }, { ...ctx, manager: { ...ctx.manager, id: 'other' } })
    expect(updateById).not.toHaveBeenCalled()
    await invoke('admin_confirm', { code })
    await invoke('admin_confirm', { code })
    expect(updateById).toHaveBeenCalledTimes(1)
    expect(append).toHaveBeenCalledWith(expect.objectContaining({ actor: 'admin', action: 'ban', target: 'target', reason: 'Abuse', before: 'active', after: 'banned' }))
    master = true
    await invoke('admin_confirm', { code: await prepare() })
    expect(updateById).toHaveBeenCalledTimes(1)
})
