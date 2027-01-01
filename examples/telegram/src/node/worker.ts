import { commands } from './commands'
import { createNode } from './app'
import type { NodeIdentity } from '../shared/node-identity'

export interface NodeLaunch {
    identity: NodeIdentity
    scenario?: string
}

process.once('message', async ({ identity, scenario }: NodeLaunch) => {
    try {
        const registered = scenario ? (await import('../staging/scenarios')).loadScenario(scenario).commands : commands
        const node = createNode(identity, registered)
        try {
            await node.Initialize()
        } catch (error) {
            await node.terminate()
            throw error
        }
        if (!process.connected) {
            await node.terminate()
            return
        }
        process.once('disconnect', () => { void node.terminate().catch(() => { process.exitCode = 1 }) })
        process.send?.('ready')
    } catch (error) {
        console.error('Node startup failed:', error instanceof Error ? error.message : 'unknown error')
        if (process.connected) process.disconnect()
        process.exitCode = 1
    }
})
