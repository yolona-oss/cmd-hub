import { strict as assert } from 'node:assert'
import { CAP_FileBackend, requireCap } from '@cmd-hub/common'
import { CAP_RemoteCmdInvoker } from '@cmd-hub/core'
import { inspectLink, ProgressService, readDocument, showOptions, summarizeLink } from './commands'
import type { StagingSuite } from './scenarios'

export const telegramWorkflows: StagingSuite = {
    commands: [readDocument, inspectLink, summarizeLink, showOptions, ProgressService],
    commandCatalog: { mode: 'merge' },
    async smoke({ hub, invoke, output }) {
        const remote = requireCap(hub, CAP_RemoteCmdInvoker)
        const review = (url: string) => remote.preflight(
            'p4_inspect_link', 'staging-smoke', new Map([['url', url]]), [], new AbortController().signal,
        )
        const before = output()
        assert.deepEqual(await review('invalid'), ['url'])
        assert.deepEqual(await review('https://example.org/docs'), [])
        assert.equal(output(), before)

        const storage = requireCap(hub, CAP_FileBackend)
        const input = Buffer.from('staging attachment')
        const handle = await storage.writeInput!({
            name: 'smoke.txt', mime: 'text/plain', maxBytes: input.length, ttlSeconds: 60,
        }, (async function* () { yield input })())
        const result = await invoke('p4_read_document', { document: 'smoke.txt' }, new Map([['document', handle]]))
        assert.equal(result.success, true, result.markup.text)
        assert.match(output(), /smoke\.txt: 18 bytes/)
        console.log('Staging smoke passed: node preflight and GridFS document delivery over gRPC.')
    },
}
