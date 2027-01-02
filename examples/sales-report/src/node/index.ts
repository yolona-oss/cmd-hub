import { node } from './app'
import { commands } from './commands'

void node.useCommands(commands).start().catch(error => {
    console.error('Sales worker startup failed:', error instanceof Error ? error.message : 'unknown error')
    process.exitCode = 1
})
