import type { BatchCreditQuote } from '@cmd-hub/common'
import type { TelegramFlowAction, TelegramFlowScreen, TelegramGeneratedForm, TelegramLinkMatch } from './guided-flow'
import type { TgContext } from './types/context'

export const LINKS_PER_PAGE = 8

export interface GuidedBatch {
    entries: BatchEntry[]
    page: number
    editing?: TelegramGeneratedForm
    quote?: BatchCreditQuote
    executing?: boolean
}

export interface BatchBilling {
    quote(ctx: TgContext, commands: readonly string[]): Promise<BatchCreditQuote | undefined>
    partial(): boolean
}

export interface BatchEntry {
    match: TelegramLinkMatch
    form?: TelegramGeneratedForm
}

export interface BatchSubmission {
    label: string
    action: Extract<TelegramFlowAction, { kind: 'run' }>
    answers: ReadonlyMap<string, string>
}

export function batchReview(batch: GuidedBatch, partial: boolean): TelegramFlowScreen {
    return {
        text: (_answers, ctx) => {
            const ru = ctx.manager.locale === 'ru'
            if (batch.executing) return ru ? 'Выполняются оплаченные команды.' : 'Running the funded items.'
            const ready = batch.entries.filter(({ form }) => form?.ready?.(form.answers)).length
            const title = ru ? 'Проверьте пакет перед запуском.' : 'Review the batch before running.'
            const quote = batch.quote
            const amounts = quote?.items.map(item => `/${item.command}: ${item.unavailable ? 'unavailable'
                : item.subscription ? 'subscription' : `${item.credits} credits`}`)
            if (quote && amounts) {
                amounts.push(`Total: ${quote.items.reduce((sum, item) => sum + item.credits, 0)} credits`)
                if (quote.shortfall) amounts.push(`Shortfall: ${quote.shortfall} credits. Open /credits to top up.`)
            }
            return [`${title}\n${ready}/${batch.entries.length} ${ru ? 'готово' : 'ready'}`, ...(amounts ?? [])].join('\n')
        },
        rows: (_answers, ctx) => {
            const ru = ctx.manager.locale === 'ru'
            const start = batch.page * LINKS_PER_PAGE
            const rows: TelegramFlowAction[][] = batch.entries.slice(start, start + LINKS_PER_PAGE)
                .map(({ match, form }) => [{
                    kind: 'batch-edit', command: match.command,
                    label: `${match.label} · ${!form ? (ru ? 'Недоступна' : 'Unavailable')
                        : form.ready?.(form.answers) ? (ru ? 'Готово' : 'Ready') : (ru ? 'Нужны параметры' : 'Needs input')}`,
                }])
            const navigation: TelegramFlowAction[] = []
            if (batch.page > 0) navigation.push({ kind: 'batch-page', label: '‹', page: batch.page - 1 })
            if (start + LINKS_PER_PAGE < batch.entries.length) {
                navigation.push({ kind: 'batch-page', label: '›', page: batch.page + 1 })
            }
            if (navigation.length) rows.push(navigation)
            if (!batch.executing && batch.entries.every(({ form }) => form?.submission && form.ready?.(form.answers))) {
                const covered = batch.quote?.items.filter(item => item.covered).length
                const canRun = covered === undefined || covered === batch.entries.length || (!!covered && partial)
                rows.push([{ kind: 'batch-confirm', label: canRun
                    ? (ru ? 'Запустить пакет' : 'Run batch')
                    : (ru ? 'Обновить расчёт' : 'Refresh quote') }])
            }
            rows.push([{ kind: 'back', label: ru ? 'К выбору команд' : 'Back to selection' }])
            return rows
        },
    }
}

function batchSubmissions({ entries }: GuidedBatch): BatchSubmission[] | undefined {
    if (!entries?.length) return undefined
    const submissions: BatchSubmission[] = []
    for (const { match, form } of entries) {
        if (!form?.submission || !form.ready?.(form.answers)) return undefined
        submissions.push({ label: match.label, action: form.submission, answers: new Map(form.answers) })
    }
    return submissions
}

export async function confirmBatch(ctx: TgContext, batch: GuidedBatch, billing?: BatchBilling) {
    if (batch.executing) return
    const submissions = batchSubmissions(batch)
    if (!submissions) return
    const quote = await billing?.quote(ctx, submissions.map(({ action }) => action.command))
    if (JSON.stringify(quote) !== JSON.stringify(batch.quote)) return
    if (!quote || quote.items.every(item => item.covered)) return { submissions, remaining: [] }
    if (!billing?.partial()) return
    const covered = submissions.filter((_, index) => quote.items[index].covered)
    if (!covered.length) return
    return {
        submissions: covered,
        remaining: batch.entries.filter((_, index) => !quote.items[index].covered),
    }
}
