import 'reflect-metadata'
import { CmdHubApp, CmdNodeClientMiddleware, GrpcServerMiddleware, NodeFederationMiddleware } from '@cmd-hub/core'
import { GridFsStorageMiddleware, MongoStorageMiddleware } from '@cmd-hub/storage-mongo'
import { TelegramUI } from '@cmd-hub/ui-telegram'
import { SalesWorker } from '../local/sales-worker'
import { argument } from '../shared/cli'
import { commandCatalog } from './catalog'
import { demoSchema, validateLocalConfig, type DemoConfig } from './config'
import { reportHome } from './home'

export const telegram = new TelegramUI()
    .hideRunPanelFor('report_preview', 'report_compare', 'report_scenario')
    .useFlow(reportHome)

export const hub = new CmdHubApp<DemoConfig>({
    name: 'sales-report-hub',
    configPath: argument('--config'),
    baseSchema: demoSchema,
    validateConfig: validateLocalConfig,
    commandCatalog,
}).use(new MongoStorageMiddleware())
    .use(new GridFsStorageMiddleware())
    .use(new GrpcServerMiddleware({ insecure: true }))
    .use(new CmdNodeClientMiddleware())
    .use(new NodeFederationMiddleware())
    .use(new SalesWorker())
    .useUI(telegram)
