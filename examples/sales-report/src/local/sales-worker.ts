import { CAP_ManagerRepo, Phase, readArguments, requireCap, type IAppMiddleware } from '@cmd-hub/common'
import type { CmdHubApp } from '@cmd-hub/core'
import { CAP_CmdNodeRegistry, CAP_GrpcBoundAddress } from '@cmd-hub/transport'
import { z } from 'zod'
import type { DemoConfig } from '../hub/config'
import { identityFile } from '../shared/node-identity'
import { launchNode } from './launcher'
import { provisionNode } from './provision'

export class SalesWorker implements IAppMiddleware {
    readonly name = 'SalesWorker'
    readonly phase = Phase.Services
    readonly requires = [CAP_ManagerRepo, CAP_CmdNodeRegistry, CAP_GrpcBoundAddress]
    readonly startupOptions = { 'hub-only': z.boolean().default(false) }
    private stop?: () => Promise<void>

    async install(hub: CmdHubApp<DemoConfig>) {
        const { operatorTelegramId } = hub.config.demo
        const managers = requireCap(hub, CAP_ManagerRepo)
        const owner = operatorTelegramId ? await managers.findByTelegramId(operatorTelegramId)
            ?? await managers.signupWithTelegram({ externalId: operatorTelegramId, name: 'Example operator' }) : undefined
        await provisionNode(hub, identityFile, owner?.id)
        const { 'hub-only': hubOnly } = readArguments(hub, this.startupOptions)
        if (!hubOnly) this.stop = await launchNode(hub, identityFile)
    }

    async uninstall() {
        await this.stop?.()
    }
}
