import type { IManagerRepo, IServiceStore } from '@cmd-hub/common'
import { managedSessionFactory } from '../managed-sessions'

it('projects and commits only explicitly allowlisted fields of the bound service and account', async () => {
    const setFields = jest.fn(async (_updates: Record<string, unknown>) => {})
    const load = jest.fn(async () => ({
        accountLayer: { data: { args: { locale: 'ru', token: 'fixture' } } },
        sessionLayer: { name: 'selected', data: { state: { count: 2, other: 3 } }, setFields },
    }))
    const managers = { findById: jest.fn(async () => ({ status: 'active', accountId: 'owner', userId: 7 })) }
    const factory = managedSessionFactory(
        { count: ['args.locale', 'state.count'] },
        managers as unknown as IManagerRepo, { load } as unknown as IServiceStore,
    )
    await expect(factory({ command: 'count', args: {} })).rejects.toThrow('authenticated account')
    const session = await factory({ managerId: 'manager', command: 'count', args: { 'args/sessionId': 'selected' } })
    expect(load).toHaveBeenCalledWith(expect.objectContaining({ userId: '7', serviceName: 'count', desiredSessionId: 'selected' }))
    expect(session?.seed).toEqual({ name: 'selected', account: { args: { locale: 'ru' } }, session: { state: { count: 2 } } })
    await session?.write({ state: { count: 3, other: 4 }, 'args.token': 'not permitted' })
    expect(setFields).toHaveBeenCalledWith({ 'state.count': 3 })
    await expect(session?.write({ 'state.count': { '$set': 'denied' } })).rejects.toThrow('Invalid managed session value')
    expect(setFields).toHaveBeenCalledTimes(1)
})
