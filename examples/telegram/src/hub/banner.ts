import { TelegramUI, syncTelegramWelcomeBanner } from '@cmd-hub/ui-telegram'
import { TelegramSettings, readConfig } from './config'
import { parseConfig } from '../shared/cli'

async function main() {
    const settings = parseConfig(TelegramSettings, await readConfig())
    if (!settings.welcomeBanner) throw new Error('Set welcomeBanner before publishing.')
    const { bot } = new TelegramUI(settings.telegramBotToken, undefined, { testEnv: settings.telegramTestEnvironment })
    await syncTelegramWelcomeBanner(bot.telegram, settings.welcomeBanner)
    console.log('Telegram welcome banner is up to date.')
}

void main().catch(error => {
    console.error('Banner publication failed:', error instanceof Error ? error.message : 'unknown error')
    process.exitCode = 1
})
