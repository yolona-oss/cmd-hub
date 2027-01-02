import { node } from './app'
import { commands } from './commands'

for (const command of commands) node.useCommand(command)

void node.start().catch(error => {
    console.error('Sales worker startup failed:', error instanceof Error ? error.message : 'unknown error')
    process.exitCode = 1
})
