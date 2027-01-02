import { CAP_ManagerRepo, Phase, requireCap, type IAppMiddleware } from '@cmd-hub/common'
import type { CmdHubApp } from '@cmd-hub/core'
import type { DemoConfig } from '../hub/config'
import { identityFile } from '../shared/node-identity'
import { launchNode } from './launcher'
import { provisionNode } from './provision'

export class SalesWorker implements IAppMiddleware {
    readonly name = 'SalesWorker'
    readonly phase = Phase.Services
    private stop?: () => Promise<void>

    async install(hub: CmdHubApp<DemoConfig>) {
        const { operatorTelegramId } = hub.config.demo
        const managers = requireCap(hub, CAP_ManagerRepo)
        const owner = operatorTelegramId ? await managers.findByTelegramId(operatorTelegramId)
            ?? await managers.signupWithTelegram({ externalId: operatorTelegramId, name: 'Example operator' }) : undefined
        await provisionNode(hub, identityFile, owner?.id)
        if (!process.argv.includes('--hub-only')) this.stop = await launchNode(hub, identityFile)
    }

    async uninstall() {
        await this.stop?.()
    }
}
