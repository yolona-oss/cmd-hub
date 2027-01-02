import { runWorker, type NodeLaunch } from '@cmd-hub/sales-report-demo'
import { loadScenario } from './scenarios'

process.once('message', ({ identity, scenario }: NodeLaunch & { scenario: string }) => {
    void runWorker(identity, loadScenario(scenario).commands)
})
