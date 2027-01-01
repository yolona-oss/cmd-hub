import { strict as assert } from 'node:assert'
import { CAP_FileBackend, requireCap } from '@cmd-hub/common'
import { inspectLink, ProgressService, readDocument, showOptions, summarizeLink } from './commands'
import type { StagingSuite } from './scenarios'

export const telegramWorkflows: StagingSuite = {
    commands: [readDocument, inspectLink, summarizeLink, showOptions, ProgressService],
    commandCatalog: { mode: 'merge' },
    async smoke({ hub, invoke, output }) {
        const storage = requireCap(hub, CAP_FileBackend)
        const input = Buffer.from('staging attachment')
        const handle = await storage.writeInput!({
            name: 'smoke.txt', mime: 'text/plain', maxBytes: input.length, ttlSeconds: 60,
        }, (async function* () { yield input })())
        const result = await invoke('p4_read_document', { document: 'smoke.txt' }, new Map([['document', handle]]))
        assert.equal(result.success, true, result.markup.text)
        assert.match(output(), /smoke\.txt: 18 bytes/)
        console.log('Staging smoke passed: the remote node read the GridFS document over gRPC.')
    },
}
