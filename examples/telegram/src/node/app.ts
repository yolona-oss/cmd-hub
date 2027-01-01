import 'reflect-metadata'
import { z } from 'zod'
import { CmdNodeApp, HubClientMiddleware, InvokeServerMiddleware, type CmdRegistrable } from '@cmd-hub/node'

import type { NodeIdentity } from '../shared/node-identity'

export function createNode(settings: NodeIdentity, commands: readonly CmdRegistrable[]) {
    const identity = { nodeId: settings.nodeId, nodeName: 'telegram-example-node', version: '1.0.0' }
    const node = new CmdNodeApp({
        ...identity,
        name: `cmdhub-telegram-node-${settings.nodeId}`,
        configPath: '',
        baseSchema: z.object({}),
        inlineConfig: {
            hub: { ...identity, address: settings.address, token: settings.token, certFingerprint: settings.fingerprint },
            invokeServer: { bindAddress: '127.0.0.1:0' },
        },
    }).use(new InvokeServerMiddleware({ insecure: true }))
        .use(new HubClientMiddleware({ insecure: true }))
    for (const command of commands) node.useCommand(command)
    return node
}
