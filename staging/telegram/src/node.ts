import 'reflect-metadata'
import { z } from 'zod'
import { CmdNodeApp, HubClientMiddleware, InvokeServerMiddleware } from '@cmd-hub/node'
import { loadSuite, type SuiteSelection } from './suite'

export interface NodeLaunch {
    address: string
    nodeId: string
    token: string
    fingerprint: string
    selection: SuiteSelection
}

async function start(settings: NodeLaunch): Promise<void> {
    const identity = {
        nodeId: settings.nodeId, nodeName: 'telegram-staging-node', version: '1.0.0',
    }
    const node = new CmdNodeApp({
        ...identity,
        name: `cmdhub-telegram-staging-node-${settings.nodeId}`,
        configPath: '',
        baseSchema: z.object({}),
        inlineConfig: {
            hub: { ...identity, address: settings.address, token: settings.token, certFingerprint: settings.fingerprint },
            invokeServer: { bindAddress: '127.0.0.1:0' },
        },
    })
        .use(new InvokeServerMiddleware({ insecure: true }))
        .use(new HubClientMiddleware({ insecure: true }))

    try {
        for (const command of loadSuite(settings.selection).commands) node.useCommand(command)
        await node.Initialize()
        process.once('disconnect', () => { void node.terminate().catch(() => { process.exitCode = 1 }) })
        process.send?.('ready')
    } catch (error) {
        await node.terminate()
        throw error
    }
}

process.once('message', (message: NodeLaunch) => {
    void start(message).catch(error => {
        console.error('Staging node startup failed:', error instanceof Error ? error.message : 'unknown error')
        if (process.connected) process.disconnect()
        process.exitCode = 1
    })
})
