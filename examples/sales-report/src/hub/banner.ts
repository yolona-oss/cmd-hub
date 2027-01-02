import { hub, telegram } from './app'

async function publish() {
    await hub.loadConfig()
    await telegram.syncWelcomeBanner(hub)
    console.log('Telegram welcome banner is up to date.')
}

void publish().catch(() => {
    console.error('Banner publication failed. Check telegram.botToken, telegram.testEnvironment and telegram.welcomeBanner.')
    process.exitCode = 1
})
