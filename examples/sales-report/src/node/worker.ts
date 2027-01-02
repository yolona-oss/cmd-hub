import type { CmdRegistrable } from '@cmd-hub/node'
import { commands } from './commands'
import { createNode } from './app'
import type { NodeIdentity } from '../shared/node-identity'

export interface NodeLaunch {
    identity: NodeIdentity
}

export async function runWorker(identity: NodeIdentity, registered: readonly CmdRegistrable[]) {
    try {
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
}

if (require.main === module) {
    process.once('message', ({ identity }: NodeLaunch) => void runWorker(identity, commands))
}
