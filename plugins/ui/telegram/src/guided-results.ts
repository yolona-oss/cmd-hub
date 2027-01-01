import { log } from '@cmd-hub/common'
import { randomBytes } from 'node:crypto'
import { chunkForTelegram } from './chunk'
import type { BatchSubmission } from './guided-batch'
import type { TelegramFlowAction, TelegramFlowConfig, TelegramFlowRunResult } from './guided-flow'
import type { TgContext } from './types/context'

export const FLOW_CALLBACK_PREFIX = 'flow:'
export const DRAFT_RETENTION_MS = 24 * 60 * 60 * 1000

export class GuidedResults {
    private readonly resultActions = new Map<string, {
        chatId: number; owner: string; messageId: number; expires: number; action: TelegramFlowAction
    }>()

    constructor(
        private readonly config: TelegramFlowConfig,
        private readonly observeMessage: (chat: number, message: number) => void,
    ) {}

    lookup(ctx: TgContext, token: string) {
        const saved = this.resultActions.get(token)
        if (!saved || saved.expires <= Date.now() || ctx.chat?.type !== 'private'
            || saved.chatId !== ctx.chat.id || saved.owner !== ctx.manager.id
            || saved.messageId !== ctx.callbackQuery?.message?.message_id) return undefined
        return saved
    }

    remove(token: string): void {
        this.resultActions.delete(token)
    }

    private resultButtons(
        ctx: TgContext, result: Extract<TelegramFlowRunResult, { success: boolean }>, label?: string,
    ): TelegramFlowAction[] {
        const ru = ctx.manager.locale === 'ru'
        const { activity, undeliveredText } = result
        const suffix = label ? ` · ${label}` : ''
        const actions: TelegramFlowAction[] = []
        if (undeliveredText) actions.push({
            kind: 'retry-output', text: undeliveredText, label: (ru ? 'Доставить результат' : 'Resend result') + suffix,
        })
        if (activity) actions.push({
            kind: 'form', command: activity.command, activityId: activity.id, label: (ru ? 'Повторить' : 'Again') + suffix,
        })
        if (activity && Object.hasOwn(this.config.screens, 'preset-name')) {
            actions.push({
                kind: 'screen', to: 'preset-name', values: { 'activity-id': activity.id },
                label: (ru ? 'Сохранить пресет' : 'Save preset') + suffix,
            })
        }
        return actions
    }

    private resultMenu(ctx: TgContext): TelegramFlowAction {
        return { kind: 'screen', to: this.config.home, label: ctx.manager.locale === 'ru' ? 'Меню' : 'Menu' }
    }

    private async replyWithResultButtons(ctx: TgContext, text: string, rows: TelegramFlowAction[][]): Promise<void> {
        const now = Date.now()
        for (const [token, saved] of this.resultActions) {
            if (saved.expires <= now) this.resultActions.delete(token)
        }
        // Make room for recent results rather than dropping the whole reply.
        const size = rows.reduce((count, row) => count + row.length, 0)
        for (const token of this.resultActions.keys()) {
            if (this.resultActions.size + size <= 1024) break
            this.resultActions.delete(token)
        }
        const bindings = new Map<string, TelegramFlowAction>()
        const keyboard = rows.filter(row => row.length).map(row => row.map(action => {
            const token = FLOW_CALLBACK_PREFIX + randomBytes(12).toString('base64url')
            bindings.set(token, action)
            return { text: action.label, callback_data: token }
        }))
        const message = await ctx.reply(text, keyboard.length ? { reply_markup: { inline_keyboard: keyboard } } : undefined)
        this.observeMessage(ctx.chat!.id, message.message_id)
        for (const [token, action] of bindings) {
            this.resultActions.set(token, {
                chatId: ctx.chat!.id, owner: ctx.manager.id, messageId: message.message_id,
                expires: now + DRAFT_RETENTION_MS, action,
            })
        }
    }

    async offer(
        ctx: TgContext, result: Extract<TelegramFlowRunResult, { success: boolean }>,
    ): Promise<void> {
        const ru = ctx.manager.locale === 'ru'
        const status = result.success ? (ru ? 'Запуск завершён.' : 'Run finished.')
            : (ru ? 'Запуск завершился с ошибкой.' : 'The run did not complete.')
        const actions = [...this.resultButtons(ctx, result), this.resultMenu(ctx)]
        try {
            await this.replyWithResultButtons(ctx, result.outputText || status, [actions])
        } catch (error) {
            if (!result.outputText) throw error
            await this.offer(ctx, { ...result, outputText: undefined, undeliveredText: result.outputText })
        }
    }

    async executeBatch(
        ctx: TgContext, submissions: readonly BatchSubmission[],
        run: (ctx: TgContext, action: BatchSubmission['action'], answers: BatchSubmission['answers'], batch: true) => Promise<TelegramFlowRunResult>,
    ): Promise<void> {
        const ru = ctx.manager.locale === 'ru'
        const results: Array<{ text: string; buttons?: TelegramFlowAction[] }> = []
        for (const { label, action, answers } of submissions) {
            try {
                const result = await run(ctx, action, answers, true)
                if (result && 'success' in result) {
                    const output = result.outputText || result.undeliveredText
                    results.push({
                        text: `${result.success ? '✓' : '×'} ${label}${output ? '\n' + output : ''}`,
                        buttons: this.resultButtons(ctx, result, label),
                    })
                    continue
                }
                if (result && 'answerKey' in result) {
                    results.push({ text: `× ${label} — ${result.message}` })
                    continue
                }
            } catch {
                log.warn('Telegram batch command failed')
            }
            results.push({ text: `× ${label}` })
        }
        const title = ru ? 'Итоги пакетного запуска' : 'Batch results'
        let text = title
        let rows: TelegramFlowAction[][] = []
        const flush = async (menu = false) => {
            const chunks = chunkForTelegram(text)
            const last = chunks.pop()!
            for (const chunk of chunks) await ctx.reply(chunk)
            await this.replyWithResultButtons(ctx, last, menu && rows.length ? [...rows, [this.resultMenu(ctx)]] : rows)
            text = title
            rows = []
        }
        for (const item of results) {
            if (text !== title && (rows.length + (item.buttons?.length ?? 0) > 24
                || chunkForTelegram(`${text}\n\n${item.text}`).length > 1)) {
                await flush()
            }
            text += '\n\n' + item.text
            for (const action of item.buttons ?? []) rows.push([action])
        }
        if (text !== title) await flush(true)
    }
}
