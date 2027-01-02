import 'reflect-metadata'
import { CmdNodeApp, HubClientMiddleware, InvokeServerMiddleware } from '@cmd-hub/node'
import { argument } from '../shared/cli'
import { identityFile, localNodeConfig } from '../shared/node-identity'
import { notifyParent } from '../local/launcher'

export const node = new CmdNodeApp({
    name: 'sales-report-node',
    configPath: argument('--identity') ?? identityFile,
    validateConfig: config => localNodeConfig.parse(config),
}).use(new InvokeServerMiddleware({ insecure: true }))
    .use(new HubClientMiddleware({ insecure: true }))
    .use(notifyParent)
