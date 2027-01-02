import { Telegram } from 'telegraf'
import type { AppLike } from '@cmd-hub/common'
import { CmdHubApp } from '@cmd-hub/core'
import { TelegramUI } from '../telegram-ui'

afterEach(() => jest.restoreAllMocks())

it('publishes the banner through the application with test mode and no services running', async () => {
    const read = jest.spyOn(Telegram.prototype, 'getMyDescription').mockResolvedValue({ description: '' })
    const write = jest.spyOn(Telegram.prototype, 'setMyDescription').mockResolvedValue(true)
    const ui = new TelegramUI()
    const install = jest.fn()
    const hub = new CmdHubApp({
        inlineConfig: { telegram: {
            botToken: '123:fixture', testEnvironment: true, welcomeBanner: { description: 'Hello' },
        } },
    }).use(install).useUI(ui)
    await hub.loadConfig()
    await ui.syncWelcomeBanner(hub)
    expect(install).not.toHaveBeenCalled()
    expect(ui.bot.telegram.options.testEnv).toBe(true)
    expect(read).toHaveBeenCalledWith('')
    expect(write).toHaveBeenCalledWith('Hello', '')
})

it('rejects conflicting Telegram settings before making a request', async () => {
    const hub = new CmdHubApp({ inlineConfig: { telegram: { botToken: '123:fixture', testEnvironment: true } } })
        .useUI(new TelegramUI())
    await hub.loadConfig()
    await expect(new TelegramUI('123:other').onAppAttach(hub)).rejects.toThrow('telegram.botToken')
    await expect(new TelegramUI('123:fixture').onAppAttach(hub)).rejects.toThrow('telegram.testEnvironment')
})

it('restricts incoming updates before signup and command handlers run', async () => {
    const ui = new TelegramUI()
    const app = {
        config: { telegram: { botToken: '123:fixture', privateChatUserIds: ['123'] } },
        get: () => ({}),
    } as unknown as AppLike
    await ui.onAppAttach(app)
    const next = jest.fn(async () => {})
    ui.bot.botInfo = {
        id: 1, is_bot: true, first_name: 'Demo', username: 'demo_bot',
        can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false,
    }
    ui.bot.use(next)
    const send = (id: number, type: 'private' | 'group') => ui.bot.handleUpdate({
        update_id: 1,
        message: {
            message_id: 1, date: 1, text: '/start',
            from: { id, is_bot: false, first_name: 'Tester' },
            chat: type === 'private' ? { id, type, first_name: 'Tester' } : { id: -10, type, title: 'Group' },
        },
    })
    await send(456, 'private')
    await send(123, 'group')
    expect(next).not.toHaveBeenCalled()
    await send(123, 'private')
    expect(next).toHaveBeenCalledTimes(1)
})
