import { hub } from './app'

void hub.start().catch(error => {
    console.error('Sales bot startup failed:', error instanceof Error ? error.message : 'unknown error')
    process.exitCode = 1
})
