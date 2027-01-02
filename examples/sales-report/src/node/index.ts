import { readFile } from 'node:fs/promises'
import { commands } from './commands'
import { argument, parseConfig } from '../shared/cli'
import { waitForStop } from '../local/launcher'
import { createNode } from './app'
import { identityFile, NodeIdentity } from '../shared/node-identity'

async function main() {
    const file = argument('--identity') ?? identityFile
    const identity = parseConfig(NodeIdentity, JSON.parse(await readFile(file, 'utf8')))
    const node = createNode(identity, commands)
    try {
        await node.Initialize()
        console.log('Node registered.')
        await waitForStop()
    } finally {
        await node.terminate()
    }
}

void main().catch(error => {
    console.error('Node startup failed:', error instanceof Error ? error.message : 'unknown error')
    process.exitCode = 1
})
