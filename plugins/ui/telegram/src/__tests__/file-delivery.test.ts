import { accountPrincipalKey } from '@cmd-hub/common'
import type { Telegraf } from 'telegraf'
import { TelegramFileDelivery } from '../file-delivery'
import type { TgContext } from '../types'

it.each([true, false])('checks ownership and current access before a single retry (allowed %s)', async allowed => {
    const sendDocument = jest.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ message_id: 3 })
    const sendMessage = jest.fn().mockResolvedValue({ message_id: 2 })
    const canRead = jest.fn(async () => allowed)
    const observe = jest.fn()
    let pending: Promise<void> | undefined
    const files = new TelegramFileDelivery({
        telegram: () => ({ sendDocument, sendMessage }), canRead, observe,
        unreachable: new Set(), deliver: (_, work) => work(), dispatch: (_, work) => { pending = work() },
    })
    const action = jest.fn()
    files.register({ action } as unknown as Telegraf<TgContext>)
    const handle = { backend: 'test', fileId: 'id', name: 'file.txt', size: 2, permanent: false, mime: 'text/plain' }
    const read = jest.fn(async function* () { yield Buffer.from('ok') })
    const manager = { id: 'manager' }
    await files.send(1, accountPrincipalKey(manager), handle, read(), { command: 'report', read })
    const data = sendMessage.mock.calls[0][2].reply_markup.inline_keyboard[0][0].callback_data
    const [pattern, retry] = action.mock.calls[0]
    const ctx = {
        chat: { id: 1, type: 'private' }, callbackQuery: { message: { message_id: 2 } },
        reply: jest.fn(), answerCbQuery: jest.fn(), deleteMessage: jest.fn(async () => {}), manager, match: data.match(pattern),
    }
    await retry({ ...ctx, manager: { id: 'other' } })
    expect(canRead).not.toHaveBeenCalled()
    await retry(ctx)
    await pending
    await retry(ctx)
    expect(canRead).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledTimes(allowed ? 2 : 1)
    expect(sendDocument).toHaveBeenCalledTimes(allowed ? 2 : 1)
    expect(observe).toHaveBeenCalledTimes(allowed ? 1 : 0)
})
