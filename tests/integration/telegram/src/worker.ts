import { argument, node } from '@cmd-hub/sales-report-demo'
import { loadScenario } from './scenarios'

const scenario = loadScenario(argument('--suite')!)
for (const command of scenario.commands) node.useCommand(command)

void node.start().catch(error => {
    console.error('Scenario worker startup failed:', error instanceof Error ? error.message : 'unknown error')
    process.exitCode = 1
})
