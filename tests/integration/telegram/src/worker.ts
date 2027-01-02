import { Phase, readArguments } from '@cmd-hub/common'
import { node } from '@cmd-hub/sales-report-demo'
import { loadScenario } from './scenarios'

const startupOptions = { suite: { type: 'string' } } as const
node.use({
    phase: Phase.Infrastructure,
    startupOptions,
    install(app) {
        const { suite } = readArguments(app, startupOptions)
        if (!suite) throw new Error('Specify a scenario with --suite')
        node.useCommands(loadScenario(suite).commands)
    },
})

void node.start().catch(error => {
    console.error('Scenario worker startup failed:', error instanceof Error ? error.message : 'unknown error')
    process.exitCode = 1
})
