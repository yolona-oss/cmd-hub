import { randomUUID } from 'node:crypto'
import type { Agent } from 'node:http'
import { get } from 'node:https'
import type { FileHandle, IFileBackend } from '@cmd-hub/common'
import type { TgContext } from './types/context'

const MAX_BYTES = 20 * 1024 * 1024
const TTL_SECONDS = 30 * 60
const MAX_REFERENCES = 512

interface DocumentInput {
    id: string
    name?: string
    mimeType?: string
    size?: number
}

interface FileReference {
    owner: string
    command: string
    path: string
    handle: FileHandle
    expiresAt: number
    active: number
    cleanup: boolean
    uncertain: boolean
    retry: boolean
}

export interface InputFileUse {
    handle: FileHandle
    release(outcome: 'completed' | 'retry' | 'uncertain'): Promise<void>
}

async function* responseBytes(body: ReadableStream<Uint8Array>): AsyncIterable<Buffer> {
    const reader = body.getReader()
    try {
        for (;;) {
            const { done, value } = await reader.read()
            if (done) return
            yield Buffer.from(value)
        }
    } finally {
        await reader.cancel().catch(() => undefined)
        reader.releaseLock()
    }
}

export class TelegramInputFiles {
    private readonly references = new Map<string, FileReference>()
    private pending = 0

    constructor(private readonly backend: IFileBackend, private readonly agent?: Agent) {}

    private async download(link: URL): Promise<AsyncIterable<Buffer>> {
        const signal = AbortSignal.timeout(30_000)
        if (this.agent) {
            return new Promise((resolve, reject) => {
                const request = get(link, { agent: this.agent, signal }, response => {
                    if (response.statusCode !== 200) {
                        response.destroy()
                        reject(new Error('Telegram download failed'))
                    } else resolve(response)
                })
                request.on('error', reject)
            })
        }
        const response = await fetch(link, { redirect: 'error', signal })
        if (!response.ok || !response.body) {
            await response.body?.cancel()
            throw new Error('Telegram download failed')
        }
        return responseBytes(response.body)
    }

    async upload(ctx: TgContext, command: string, path: string, file: DocumentInput): Promise<string> {
        const owner = ctx.manager.accountId
        if (!owner || ctx.chat?.type !== 'private' || !this.backend.writeInput) throw new Error('File upload unavailable')
        if (file.size !== undefined && file.size > MAX_BYTES) throw new Error('File exceeds the upload limit')
        for (const [key, reference] of this.references) {
            if (!reference.active && reference.expiresAt <= Date.now()) this.references.delete(key)
        }
        if (this.references.size + this.pending >= MAX_REFERENCES) throw new Error('Input file capacity reached')

        this.pending++
        try {
            const link = await ctx.telegram.getFileLink(file.id)
            if (link.origin !== 'https://api.telegram.org') throw new Error('Unexpected Telegram file origin')
            const bytes = await this.download(link)
            const handle = await this.backend.writeInput({
                name: (file.name || 'document').replace(/[\x00-\x1f\x7f/\\]/g, '_').slice(0, 255),
                mime: file.mimeType ?? 'application/octet-stream',
                ttlSeconds: TTL_SECONDS,
                maxBytes: MAX_BYTES,
            }, bytes)
            const token = randomUUID()
            this.references.set(token, { owner, command, path, handle, expiresAt: Date.now() + TTL_SECONDS * 1000,
                active: 0, cleanup: false, uncertain: false, retry: false })
            return token
        } finally {
            this.pending--
        }
    }

    async acquire(ctx: TgContext, command: string, path: string, token: string): Promise<InputFileUse | undefined> {
        const ref = this.references.get(token)
        if (!ref || ctx.chat?.type !== 'private' || ref.owner !== ctx.manager.accountId
            || ref.command !== command || ref.path !== path || ref.expiresAt <= Date.now() || ref.cleanup) return undefined
        ref.active++
        const unhold = this.backend.holdInput?.(ref.handle)
        let released = false
        const release: InputFileUse['release'] = async outcome => {
            if (released) return
            released = true
            unhold?.()
            if (outcome === 'completed') ref.cleanup = true
            if (outcome === 'uncertain') ref.uncertain = true
            if (outcome === 'retry') ref.retry = true
            ref.active--
            if (ref.active) return
            if (ref.cleanup && !ref.uncertain && !ref.retry) {
                this.references.delete(token)
                await this.backend.delete(ref.handle)
            } else {
                ref.cleanup = false
                ref.retry = false
            }
        }
        try {
            return { handle: await this.backend.stat(ref.handle), release }
        } catch {
            await release('retry')
            return undefined
        }
    }

    async resolve(ctx: TgContext, command: string, path: string, token: string): Promise<FileHandle | undefined> {
        const ref = this.references.get(token)
        if (!ref || ctx.chat?.type !== 'private' || ref.owner !== ctx.manager.accountId
            || ref.command !== command || ref.path !== path || (!ref.active && ref.expiresAt <= Date.now())) return undefined
        try {
            return await this.backend.stat(ref.handle)
        } catch {
            return undefined
        }
    }

    async open(ctx: TgContext, command: string, path: string, token: string): Promise<AsyncIterable<Buffer>> {
        const handle = await this.resolve(ctx, command, path, token)
        if (!handle) throw new Error('Input file is unavailable')
        return this.backend.read(handle)
    }
}
