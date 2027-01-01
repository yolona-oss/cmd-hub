import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { CmdArg, CmdOneShot, CmdService, type CmdOneShotContext } from '@cmd-hub/common'

const version = '1.0.0'

class DocumentArgs {
    @CmdArg({ required: true, description: 'Attach the sample document.', displayHint: 'telegram:document' })
    document!: string
}

export const readDocument = CmdOneShot({
    name: 'p4_read_document', description: 'Count the bytes in an uploaded document',
    compatibilityId: 'staging.telegram.read-document', version, argsClass: DocumentArgs,
    async invokable(ctx: CmdOneShotContext) {
        const document = ctx.inputFiles?.get('document')
        if (!document) throw new Error('Document unavailable')
        ctx.emit({ kind: 'message', text: `${document.name}: ${document.data.byteLength} bytes` })
    },
})

class LinkArgs {
    @CmdArg({ required: true, description: 'Paste a URL such as https://example.org/docs.', validator: raw => URL.canParse(raw) })
    url!: string
}

class SummaryArgs extends LinkArgs {
    @CmdArg({ required: true, description: 'Choose a name for the summary.' })
    title!: string
}

export const inspectLink = CmdOneShot({
    name: 'p4_inspect_link', description: 'Display the hostname and path of a link',
    compatibilityId: 'staging.telegram.inspect-link', version, argsClass: LinkArgs,
    async invokable(ctx: CmdOneShotContext) {
        const url = new URL(ctx.args.url)
        ctx.emit({ kind: 'message', text: `${url.hostname} · ${url.pathname}` })
    },
})

export const summarizeLink = CmdOneShot({
    name: 'p4_summarize_link', description: 'Label a link using a custom title',
    compatibilityId: 'staging.telegram.summarize-link', version, argsClass: SummaryArgs,
    async invokable(ctx: CmdOneShotContext) {
        ctx.emit({ kind: 'message', text: `${ctx.args.title}\n${ctx.args.url}` })
    },
})

class OptionsArgs {
    @CmdArg({ required: true, description: 'Choose an output format.', choices: ['Text', 'CSV'] })
    format!: string

    @CmdArg({ required: true, description: 'Choose the sections to include.' })
    sections!: string

    @CmdArg({ description: 'Optionally share a location from Settings.', displayHint: 'telegram:location' })
    location?: string
}

export const showOptions = CmdOneShot({
    name: 'p4_options', description: 'Try fixed choices, multiple selections, and a location picker',
    compatibilityId: 'staging.telegram.options', version, argsClass: OptionsArgs,
    async invokable(ctx: CmdOneShotContext) {
        const sections = JSON.parse(ctx.args.sections) as string[]
        ctx.emit({ kind: 'message', text: `${ctx.args.format} · ${sections.join(', ')}\nLocation: ${ctx.args.location ? 'received' : 'omitted'}` })
    },
})

class ProgressArgs {}
class ProgressIntercom {}

@CmdService({
    name: 'p4_progress', description: 'Run a 12-second job with pause and stop',
    compatibilityId: 'staging.telegram.progress', version, args: ProgressArgs, intercom: ProgressIntercom,
})
export class ProgressService extends EventEmitter {
    private paused = false
    private readonly abort = new AbortController()

    async receiveMsg(action: string): Promise<void> {
        if (action === 'pause') this.paused = true
        if (action === 'resume') this.paused = false
        if (action === 'stop') this.abort.abort()
    }

    async terminate(): Promise<void> {
        this.abort.abort()
    }

    async run(): Promise<void> {
        const signal = this.abort.signal
        this.emit('intercom', [{ id: 'resume', label: 'Resume' }])
        try {
            for (let step = 1; step <= 12; step++) {
                await delay(1000, undefined, { signal })
                while (this.paused) await delay(200, undefined, { signal })
                this.emit('progress', 'Staging job', step, 12)
            }
            this.emit('done', 'Staging job completed.')
        } catch (error) {
            if (!signal.aborted) throw error
            this.emit('done', 'Staging job stopped.')
        }
    }
}
