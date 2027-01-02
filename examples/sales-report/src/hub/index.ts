import 'reflect-metadata'
import { CAP_ManagerRepo, requireCap } from '@cmd-hub/common'
import { applicationProfile, draftFields } from './catalog'
import { AppSettings, readConfig } from './config'
import { createHub, telegramUI } from './app'
import { provisionNode } from '../local/provision'
import { waitForStop, withLocalHub } from '../local/launcher'
import { identityFile } from '../shared/node-identity'
import { parseConfig } from '../shared/cli'
import { reportHome } from './home'

async function main() {
    const settings = parseConfig(AppSettings, await readConfig())
    const hubOnly = process.argv.includes('--hub-only')
    const ui = telegramUI(settings, reportHome, ['report_preview', 'report_compare', 'report_scenario'])
    const hub = createHub(settings, applicationProfile, {
        name: 'cmdhub-telegram-example',
        masters: settings.masterTelegramIds,
        telegram: {
            botToken: settings.telegramBotToken,
            botName: 'Разбор продаж',
            starsPackages: settings.starsPackages,
            starsExcessPaymentMode: settings.starsExcessPaymentMode,
            welcomeBanner: settings.welcomeBanner,
            draftFields,
        },
    }).useUI(ui)
    await withLocalHub(hub, async () => {
        const managers = requireCap(hub, CAP_ManagerRepo)
        const id = settings.operatorTelegramId
        const owner = id ? await managers.findByTelegramId(id)
            ?? await managers.signupWithTelegram({ externalId: id, name: 'Example operator' }) : undefined
        const identity = await provisionNode(hub, owner?.id, identityFile)
        return hubOnly ? undefined : { identity }
    }, async child => {
        console.log(hubOnly ? 'Hub ready. Start the node with pnpm run start:node.' : 'Hub and node ready.')
        await waitForStop(child)
    })
}

void main().catch(error => {
    console.error('Example startup failed:', error instanceof Error ? error.message : 'unknown error')
    process.exitCode = 1
})
