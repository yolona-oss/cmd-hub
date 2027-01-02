import 'reflect-metadata'
import { CmdNodeApp, HubClientMiddleware, InvokeServerMiddleware } from '@cmd-hub/node'
import { identityFile, localNodeConfig } from '../shared/node-identity'
import { notifyParent } from '../local/launcher'

export const node = new CmdNodeApp({
    name: 'sales-report-node',
    configPath: identityFile,
    arguments: { configAlias: 'identity' },
    validateConfig: config => localNodeConfig.parse(config),
}).use(new InvokeServerMiddleware({ insecure: true }))
    .use(new HubClientMiddleware({ insecure: true }))
    .use(notifyParent)
