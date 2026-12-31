import type { AppLike, ManagerRecord } from '@cmd-hub/common'
import { TelegramUI } from '../telegram-ui'
import type { TgContext } from '../types'

it('creates an unknown account on private /start and blocks a banned account', async () => {
    const manager: ManagerRecord = {
        id: 'manager', userId: 123, identities: [{ kind: 'telegram', externalId: '123' }],
        status: 'active', locale: 'ru', name: 'First Last', accountId: 'account',
        online: false, useGreeting: false, messageWidth: null,
    }
    const repo = {
        findByTelegramId: jest.fn(async (_id: string): Promise<ManagerRecord | null> => null),
        signupWithTelegram: jest.fn(async () => manager),
    }
    const ui = new TelegramUI('123:token')
    await ui.onAppAttach({
        config: { telegram: { botToken: '123:token' } },
        get: (key: string) => key === 'common.managerRepo' ? repo : {},
    } as unknown as AppLike)

    let gate: ((ctx: TgContext, next: () => Promise<void>) => Promise<void>) | undefined
    jest.spyOn(ui.bot, 'use').mockImplementation((...middleware) => {
        gate = middleware[0] as typeof gate
        return ui.bot
    })
    await (ui as unknown as { setupAuth(): Promise<void> }).setupAuth()

    const message = {
        from: { id: 123, is_bot: false, first_name: 'First', last_name: 'Last', language_code: 'ru-RU' },
        text: '/start',
        message: {},
        chat: { type: 'private' },
        botInfo: { username: 'testbot' },
        reply: jest.fn(),
    }
    const next = jest.fn(async () => {})
    await gate!({ ...message, chat: { type: 'group' } } as unknown as TgContext, next)
    expect(repo.signupWithTelegram).not.toHaveBeenCalled()
    expect(next).not.toHaveBeenCalled()

    const privateStart = { ...message } as unknown as TgContext
    await gate!(privateStart, next)
    expect(repo.signupWithTelegram).toHaveBeenCalledWith({ externalId: '123', name: 'First Last', locale: 'ru' })
    expect(privateStart.manager).toEqual(manager)
    expect(next).toHaveBeenCalledTimes(1)

    repo.findByTelegramId.mockResolvedValue({ ...manager, status: 'banned' })
    await gate!(privateStart, next)
    expect(message.reply).toHaveBeenLastCalledWith('This account is banned.')
    expect(next).toHaveBeenCalledTimes(1)
})
