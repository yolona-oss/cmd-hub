import { CAP_OperatorTransferProvider, type OperatorTransferProvider } from '@cmd-hub/common'
import { CmdHubApp, CmdNodeClientMiddleware, GrpcServerMiddleware, NodeFederationMiddleware, type CommandCatalogOptions } from '@cmd-hub/core'
import { GridFsStorageMiddleware, MongoStorageMiddleware } from '@cmd-hub/storage-mongo'
import { TelegramUI, type TelegramFlowConfig } from '@cmd-hub/ui-telegram'
import { z } from 'zod'
import type { AppSettings } from './config'

export interface HubProfile {
    commandCatalog?: CommandCatalogOptions
    billing?: boolean
    transferProvider?: OperatorTransferProvider
    federation?: Record<string, unknown>
}

export function createHub(
    settings: { mongoUrl: string; hubPort: number; uploadPort: number },
    profile: HubProfile,
    options: { name: string; billingClock?: () => Date; masters?: string[]; telegram?: Record<string, unknown> },
) {
    const hub = new CmdHubApp({
        name: options.name,
        configPath: '',
        baseSchema: z.object({}),
        inlineConfig: {
            storage: { url: settings.mongoUrl, billingLedger: !!profile.billing },
            access: { masterTelegramIds: options.masters ?? [] },
            federation: profile.federation ?? {},
            ...(options.telegram ? { telegram: options.telegram } : {}),
            grpc: { bindAddress: `127.0.0.1:${settings.hubPort}` },
            gridfs: {
                bindAddress: `127.0.0.1:${settings.uploadPort}`,
                publicBaseUrl: `http://127.0.0.1:${settings.uploadPort}`,
            },
        },
        commandCatalog: profile.commandCatalog,
    }).use(new MongoStorageMiddleware(options.billingClock))
        .use(new GridFsStorageMiddleware())
        .use(new GrpcServerMiddleware({ insecure: true }))
        .use(new CmdNodeClientMiddleware())
    if (profile.federation) hub.use(new NodeFederationMiddleware())
    if (profile.transferProvider) hub.provide(CAP_OperatorTransferProvider, profile.transferProvider)
    return hub
}

export function telegramUI(settings: z.output<typeof AppSettings>, flow: TelegramFlowConfig, hiddenPanels: string[]) {
    const telegram = new TelegramUI(settings.telegramBotToken, undefined, { testEnv: settings.telegramTestEnvironment })
        .hideRunPanelFor(...hiddenPanels).useFlow(flow)
    const testers = new Set(settings.testerTelegramIds)
    telegram.bot.use(async (ctx, next) => {
        if (ctx.chat?.type === 'private' && ctx.from && testers.has(String(ctx.from.id))) await next()
    })
    return telegram
}
