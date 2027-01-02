import { Phase, readArguments } from '@cmd-hub/common'
import { node } from '@cmd-hub/sales-report-demo'
import { z } from 'zod'
import { loadScenario } from './scenarios'

const startupOptions = { suite: z.string().min(1) }
node.use({
    phase: Phase.Infrastructure,
    startupOptions,
    install(app) {
        const { suite } = readArguments(app, startupOptions)
        node.useCommands(loadScenario(suite).commands)
    },
})

void node.start().catch(error => {
    console.error('Scenario worker startup failed:', error instanceof Error ? error.message : 'unknown error')
    process.exitCode = 1
})
