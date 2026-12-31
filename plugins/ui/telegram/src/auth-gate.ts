import { telegramExternalId, type IAuthGate } from '@cmd-hub/common'
import type { TgContext } from './types'

export class TelegramAuthGate implements IAuthGate<TgContext, TgContext> {
    async identify(raw: TgContext): Promise<{ userIdLookup: string } | null> {
        const id = raw.from && !raw.from.is_bot ? telegramExternalId(raw.from.id) : null
        return id ? { userIdLookup: id } : null
    }

    async challenge(raw: TgContext): Promise<void> {
        const message = 'Open a private chat with this bot and send /start to create your account.'
        if (raw.callbackQuery) {
            await raw.answerCbQuery(message)
        } else if (raw.message && raw.from && !raw.from.is_bot) {
            await raw.reply(message)
        }
    }
}
