import { accountPrincipalKey, CmdArgumentProxy, type ManagerRecord } from '@cmd-hub/common'
import { resolveAccessPrincipal } from '../access-policy'
import { CmdDispatcher, type DispatcherRepos } from '../../ui/command-processor'
import { CLI_USER_ID } from '../../ui/command-processor/constants'
import type { IUI } from '../../ui'
import type { BaseUIContext } from '@cmd-hub/common'

const telegramManager: ManagerRecord = {
    id: 'm1', userId: 321, name: 'Telegram', status: 'active', locale: 'en',
    identities: [{ kind: 'telegram', externalId: '321' }], accountId: 'a1',
    online: false, useGreeting: false, messageWidth: null,
}

describe('dispatcher identity and access', () => {
    it('rechecks roles for an alias and a command compiled before a role change', async () => {
        let masterIds = ['321']
        let current = telegramManager
        const ctx = { type: 'telegram', manager: telegramManager, reply: jest.fn() }
        const ui = { ContextType: () => 'telegram' } as IUI<BaseUIContext>
        const dispatcher = new CmdDispatcher()
        const executor = jest.fn()
        dispatcher.register({ command: { command: 'secret', description: 'Limited', roles: ['master'] }, invokable: executor })
        dispatcher.attachRepos({
            manager: { findById: jest.fn(async () => current) },
            cmdAlias: { findByOwnerAndAlias: jest.fn(async () => ({ command: 'secret', alias: 'myalias' })) },
        } as unknown as DispatcherRepos)
        dispatcher.attachAccessPolicy((manager, platform) => resolveAccessPrincipal(manager, platform, masterIds))

        const compiled = { command: 'secret', proxy: CmdArgumentProxy.empty(), raw: new Map() }
        expect((await dispatcher.executeCompiled(accountPrincipalKey(current), compiled, ctx, ui)).success).toBe(true)
        executor.mockClear()
        masterIds = []
        expect((await dispatcher.handleCommand('myalias', 'myalias', ctx, ui)).success).toBe(false)
        expect((await dispatcher.executeCompiled(accountPrincipalKey(current), compiled, ctx, ui)).success).toBe(false)

        current = { ...telegramManager, status: 'banned' }
        masterIds = ['321']
        expect((await dispatcher.executeCompiled(accountPrincipalKey(current), compiled, ctx, ui)).success).toBe(false)
        expect(executor).not.toHaveBeenCalled()
    })

    it('preserves local CLI administrative access and uses only verified identities for master', async () => {
        const local = { ...telegramManager, userId: CLI_USER_ID, identities: [] }
        await expect(resolveAccessPrincipal(local, 'cli', [])).resolves.toEqual({ role: 'user', administer: true })
        await expect(resolveAccessPrincipal(local, 'web', ['321'])).resolves.toBeNull()
        await expect(resolveAccessPrincipal({ ...telegramManager, userId: 42 }, 'telegram', ['42']))
            .resolves.toEqual({ role: 'user', administer: false })
        await expect(resolveAccessPrincipal(telegramManager, 'web', ['321']))
            .resolves.toEqual({ role: 'master', administer: false })
    })
})
