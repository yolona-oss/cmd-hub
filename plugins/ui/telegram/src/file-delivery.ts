import crypto from 'node:crypto'
import { accountPrincipalKey, type BaseUIContext, type FileDeliveryContext, type FileHandle } from '@cmd-hub/common'
import { UiUnicodeSymbols } from '@cmd-hub/core'
import type { Telegraf } from 'telegraf'
import type { TgContext } from './types'

interface DeliveryOptions {
    telegram(): Pick<Telegraf<TgContext>['telegram'], 'sendMessage' | 'sendDocument'>
    deliver<T>(chat: string | number, work: () => Promise<T>): Promise<T>
    unreachable: ReadonlySet<string>
    observe(chat: number, message: number): void
    canRead(command: string, ctx: BaseUIContext): Promise<boolean>
    dispatch(ctx: Pick<TgContext, 'reply' | 'answerCbQuery'>, work: () => Promise<void>): void
}

export class TelegramFileDelivery {
    private readonly fileRetries = new Map<string, {
        userId: string; messageId: number; handle: FileHandle; delivery: FileDeliveryContext; expires: number; busy: boolean
    }>()

    constructor(private readonly deps: DeliveryOptions) {}

    /** Deliver a file emitted by a node-side service. Buffers bytes from
     *  the hub-side `IFileBackend` (capped at the Telegram document limit
     *  to avoid OOM on accidental huge handles) and sends as a document
     *  with the original filename. */
    async send(recipient: string | number, userId: string, handle: FileHandle, bytes: AsyncIterable<Buffer>, delivery?: FileDeliveryContext): Promise<void> {
        try {
            await this.sendFile(recipient, handle, bytes)
        } catch (error) {
            if (!delivery || this.deps.unreachable.has(String(recipient))) throw error
            const now = Date.now()
            for (const [id, retry] of this.fileRetries) {
                if (retry.expires <= now) this.fileRetries.delete(id)
            }
            if (this.fileRetries.size >= 256) throw error
            const token = crypto.randomUUID()
            const message = await this.deps.deliver(recipient, () => this.deps.telegram().sendMessage(recipient,
                'The file could not be delivered. You can resend it without running the command again.', {
                    reply_markup: { inline_keyboard: [[{ text: 'Resend file', callback_data: `file_retry:${token}` }]] },
                },
            ))
            this.fileRetries.set(token, {
                userId, messageId: message.message_id, handle, delivery, expires: now + 30 * 60 * 1000, busy: false,
            })
        }
    }

    private async sendFile(recipient: string | number, handle: FileHandle, bytes: AsyncIterable<Buffer>): Promise<void> {
        const TELEGRAM_DOCUMENT_LIMIT = 50 * 1024 * 1024
        if (handle.size > TELEGRAM_DOCUMENT_LIMIT) {
            await this.deps.telegram().sendMessage(
                recipient,
                `${UiUnicodeSymbols.error} File "${handle.name}" is ${handle.size}B — over Telegram's 50MB document limit; not delivered.`,
            )
            return
        }
        const chunks: Buffer[] = []
        let total = 0
        for await (const chunk of bytes) {
            total += chunk.length
            if (total > TELEGRAM_DOCUMENT_LIMIT) {
                await this.deps.telegram().sendMessage(
                    recipient,
                    `${UiUnicodeSymbols.error} File "${handle.name}" exceeded Telegram's 50MB document limit during read; not delivered.`,
                )
                return
            }
            chunks.push(chunk)
        }
        const sent = await this.deps.deliver(recipient, () => this.deps.telegram().sendDocument(recipient, {
            source: Buffer.concat(chunks),
            filename: handle.name,
        }))
        this.deps.observe(Number(recipient), sent.message_id)
    }

    register(bot: Telegraf<TgContext>): void {
        bot.action(/^file_retry:([a-f0-9-]+)$/, async ctx => {
            const token = ctx.match[1]
            const retry = this.fileRetries.get(token)
            if (!retry || retry.expires <= Date.now() || ctx.chat?.type !== 'private'
                || retry.userId !== accountPrincipalKey(ctx.manager) || retry.messageId !== ctx.callbackQuery.message?.message_id) {
                await ctx.answerCbQuery('This delivery is unavailable.')
                return
            }
            if (retry.busy) {
                await ctx.answerCbQuery()
                return
            }
            retry.busy = true
            this.deps.dispatch(ctx, async () => {
                try {
                    if (!await this.deps.canRead(retry.delivery.command, ctx)) {
                        this.fileRetries.delete(token)
                        await ctx.reply('This delivery is unavailable.')
                        return
                    }
                    await this.sendFile(ctx.chat!.id, retry.handle, retry.delivery.read())
                    this.fileRetries.delete(token)
                    await ctx.deleteMessage().catch(() => undefined)
                } catch {
                    await ctx.reply('The file is unavailable or delivery failed. Try again if it is still available.')
                } finally {
                    retry.busy = false
                }
            })
        })
    }
}
