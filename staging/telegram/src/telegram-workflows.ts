import { strict as assert } from 'node:assert'
import { CAP_FileBackend, requireCap } from '@cmd-hub/common'
import { inspectLink, ProgressService, readDocument, showOptions, summarizeLink } from './commands'
import type { StagingSuite } from './suite'

export const telegramWorkflows: StagingSuite = {
    hiddenRunPanels: ['p4_read_document'],
    commands: [readDocument, inspectLink, summarizeLink, showOptions, ProgressService],
    telegram: {
        draftFields: { p4_summarize_link: ['url', 'title'], p4_options: ['format', 'sections'] },
        listFields: { p4_options: { sections: ['Summary', 'Links', 'Redirects'] } },
    },
    commandCatalog: {
        mode: 'merge',
        linkInputs: ['p4_inspect_link', 'p4_summarize_link'].map(command => ({
            command, arg: 'url', pattern: { hostname: 'example.org' },
        })),
        menu: {
            p4_read_document: { label: 'Read document', section: { id: 'files', label: 'Files' } },
            p4_inspect_link: { label: 'Inspect link', section: { id: 'links', label: 'Links' } },
            p4_summarize_link: { label: 'Summarize link', section: { id: 'links', label: 'Links' } },
            p4_options: { label: 'Try input options' },
            p4_progress: { label: 'Watch progress' },
        },
    },
    customFlow: {
        home: 'home',
        screens: {
            home: {
                text: 'Telegram staging · custom home',
                rows: [
                    [{ kind: 'screen', label: 'Try buttons and text', to: 'title' }],
                    [{ kind: 'form', label: 'Read document', command: 'p4_read_document' }],
                    [{ kind: 'form', label: 'Watch progress', command: 'p4_progress' }],
                ],
            },
            title: {
                text: 'Choose a title or send a custom one.',
                rows: [
                    [{ kind: 'answer', label: 'Weekly report', value: 'Weekly report' },
                     { kind: 'answer', label: 'Site audit', value: 'Site audit' }],
                    [{ kind: 'back', label: 'Back' }],
                ],
                prompt: { key: 'title', mode: 'suggestions', next: 'review' },
            },
            review: {
                text: answers => `Summarize the sample link as “${answers.get('title')}”?`,
                rows: [
                    [{ kind: 'run', label: 'Run', command: 'p4_summarize_link',
                        args: { title: { answer: 'title' }, url: { value: 'https://example.org/docs' } } }],
                    [{ kind: 'back', label: 'Back' }],
                ],
            },
        },
    },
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
