import type { BatchCreditQuote } from '@cmd-hub/common'
import { randomBytes } from 'node:crypto'
import { log, type GuidedDraft } from '@cmd-hub/common'
import { chunkForTelegram } from './chunk'
import { readListField } from './list-field'
import { escapeHtml } from './ui-message-renderers'
import type { TgContext } from './types/context'

type Answers = ReadonlyMap<string, string>
type ScreenContent<T> = T | ((answers: Answers, ctx: TgContext) => T | Promise<T>)
type Destination = ScreenContent<string>

export type TelegramFlowAction = { label: string } & (
    | { kind: 'screen'; to: string; values?: Readonly<Record<string, string>>; replace?: boolean }
    | { kind: 'answer'; value: string }
    | { kind: 'back' }
    | { kind: 'link'; url: string }
    | { kind: 'command'; command: string }
    | ({ kind: 'form'; replace?: boolean } & FormRequest)
    | { kind: 'link-page'; page: number }
    | { kind: 'batch-toggle'; command: string }
    | { kind: 'batch-run' }
    | { kind: 'batch-edit'; command: string }
    | { kind: 'batch-page'; page: number }
    | { kind: 'batch-confirm' }
    | { kind: 'batch-discard-edit' }
    | { kind: 'list-toggle'; value: string }
    | { kind: 'list-page'; page: number }
    | { kind: 'list-save' }
    | { kind: 'resume' }
    | { kind: 'leave-form' }
    | { kind: 'discard-form' }
    | { kind: 'screen-task'; name: string }
    | { kind: 'retry-output'; text: string }
    | { kind: 'run'; command: string; args?: Readonly<Record<string, { answer: string } | { value: string }>> }
)

export interface TelegramFlowPrompt {
    key: string
    mode: 'text' | 'choice' | 'suggestions' | 'document' | 'multi-select'
    next: Destination
    replace?: boolean
    picker?: 'contact' | 'location' | 'chat'
    document?: (file: { id: string; name?: string; mimeType?: string; size?: number }, ctx: TgContext) => Promise<string>
    selection?: { choices: readonly string[]; required: boolean }
    validate?: (value: string, answers: Answers, ctx: TgContext) => string | undefined
}

export interface TelegramFlowScreen {
    text: ScreenContent<string>
    heading?: string
    rows?: ScreenContent<readonly (readonly TelegramFlowAction[])[]>
    prompt?: TelegramFlowPrompt
    delivery?: 'edit' | 'send'
    tasks?: Readonly<Record<string, (answers: Answers, ctx: TgContext) => Promise<string | void>>>
}

export interface TelegramFlowConfig {
    home: string
    includeActivityScreens?: boolean
    screens: Readonly<Record<string, TelegramFlowScreen>>
}

interface Session {
    owner: string
    screen: string
    trail: string[]
    answers: Map<string, string>
    actions: Map<string, TelegramFlowAction>
    messageId?: number
    refreshScreen?: boolean
    latestMessageId?: number
    expires: number
    form?: TelegramGeneratedForm
    savedDraft?: GuidedDraft
    pendingForm?: FormRequest
    links?: { matches: readonly TelegramLinkMatch[]; page: number; selected: Set<string> }
    batch?: { entries: BatchEntry[]; page: number; editing?: TelegramGeneratedForm; quote?: BatchCreditQuote; executing?: boolean }
    picker?: { screen: string; requestId: number }
    listEdit?: { screen: string; selected: Set<string>; page: number }
}

interface BatchEntry {
    match: TelegramLinkMatch
    form?: TelegramGeneratedForm
}

interface BatchSubmission {
    label: string
    action: Extract<TelegramFlowAction, { kind: 'run' }>
    answers: Answers
}

interface FormRequest {
    command: string
    input?: { arg: string; value: string }
    activityId?: string
}

export interface TelegramLinkMatch {
    command: string
    label: string
    input: NonNullable<FormRequest['input']>
}

export interface TelegramGeneratedForm {
    command: string
    screens: ReadonlyMap<string, TelegramFlowScreen>
    answers: Map<string, string>
    entry: (answers: Answers) => string
    restorablePaths?: ReadonlySet<string>
    submission?: Extract<TelegramFlowAction, { kind: 'run' }>
    ready?: (answers: Answers) => boolean
}

export interface TelegramDraftStorage {
    load(ctx: TgContext): Promise<GuidedDraft | null>
    save(ctx: TgContext, draft: GuidedDraft): Promise<void>
    clear(ctx: TgContext): Promise<void>
    restore(ctx: TgContext, draft: GuidedDraft): Promise<TelegramGeneratedForm | undefined>
}

type CommandAction = Extract<TelegramFlowAction, { kind: 'command' | 'run' }>
export interface TelegramFlowCorrection {
    answerKey: string
    message: string
}
export type TelegramFlowRunResult = void | TelegramFlowCorrection | {
    success: boolean
    activity?: { id: string; command: string }
    undeliveredText?: string
    outputText?: string
}
const IDLE_TIMEOUT_MS = 30 * 60 * 1000
const DRAFT_RETENTION_MS = 24 * 60 * 60 * 1000
const REPLACE_FORM = 'generated:replace'
const LINK_PICKER = 'generated:links'
const BATCH_PICKER = 'generated:batch'
const BATCH_REVIEW = 'generated:batch-review'
const DISCARD_FORM = 'generated:discard'
const LINKS_PER_PAGE = 8
export const FLOW_CALLBACK_PREFIX = 'flow:'

function resolve<T>(entry: ScreenContent<T>, session: Session, ctx: TgContext): T | Promise<T> {
    return typeof entry === 'function'
        ? (entry as (answers: Answers, context: TgContext) => T | Promise<T>)(new Map(session.answers), ctx)
        : entry
}

export class TelegramGuidedFlow {
    private readonly sessions = new Map<number, Session>()
    private readonly busy = new Set<number>()
    private readonly submitting = new WeakSet<TelegramGeneratedForm>()
    private readonly completed = new WeakSet<TelegramGeneratedForm>()
    private readonly resultActions = new Map<string, {
        chatId: number; owner: string; messageId: number; expires: number; action: TelegramFlowAction
    }>()

    constructor(
        private readonly config: TelegramFlowConfig,
        private readonly run: (ctx: TgContext, action: CommandAction, answers: Answers, batch?: boolean) => Promise<TelegramFlowRunResult>,
        private readonly openForm?: (ctx: TgContext, command: string, input?: FormRequest['input'], activityId?: string) => Promise<TelegramGeneratedForm | undefined>,
        private readonly matchLinks?: (ctx: TgContext, value: string) => Promise<readonly TelegramLinkMatch[]>,
        private readonly drafts?: TelegramDraftStorage,
        private readonly edit?: (ctx: TgContext, work: () => Promise<unknown>) => Promise<void>,
        private readonly deepLink?: (ctx: TgContext, payload: string) => Promise<FormRequest | undefined>,
        private readonly billing?: {
            quote(ctx: TgContext, commands: readonly string[]): Promise<BatchCreditQuote | undefined>
            partial(): boolean
        },
    ) {
        this.screen(config.home)
        for (const [id, screen] of Object.entries(config.screens)) {
            if (id.startsWith('generated:')) throw new Error('Telegram flow screen uses a reserved prefix')
            if (typeof screen.prompt?.next === 'string') this.screen(screen.prompt.next)
            if (Array.isArray(screen.rows)) {
                for (const row of screen.rows) {
                    for (const action of row as readonly TelegramFlowAction[]) {
                        if (action.kind === 'screen') this.screen(action.to)
                        if (action.kind === 'answer' && !screen.prompt) {
                            throw new Error('Telegram flow answer button requires a prompt')
                        }
                    }
                }
            }
        }
    }

    private screen(id: string, session?: Session): TelegramFlowScreen {
        if (id === DISCARD_FORM && session) return {
            text: (_answers, ctx) => ctx.manager.locale === 'ru' ? 'Удалить незавершённую форму?' : 'Discard the unfinished form?',
            rows: (_answers, ctx) => [[{ kind: 'discard-form', label: ctx.manager.locale === 'ru' ? 'Удалить форму' : 'Discard form' }],
                [{ kind: 'back', label: ctx.manager.locale === 'ru' ? 'Назад' : 'Back' }]],
        }
        const request = session?.pendingForm
        if (id === REPLACE_FORM && request) {
            return {
                text: (_answers, ctx) => ctx.manager.locale === 'ru'
                    ? `Открыть /${request.command} и заменить незавершённую форму?`
                    : `Open /${request.command} and replace the unfinished form?`,
                rows: (_answers, ctx) => {
                    const ru = ctx.manager.locale === 'ru'
                    return [
                        [{ kind: 'resume', label: ru ? 'Продолжить текущую форму' : 'Continue current form' }],
                        [{ kind: 'form', ...request, replace: true, label: ru ? 'Заменить форму' : 'Replace form' }],
                        [{ kind: 'back', label: ru ? 'Назад' : 'Back' }],
                    ]
                },
            }
        }
        const links = session?.links
        if ((id === LINK_PICKER || id === BATCH_PICKER) && links) {
            const batch = id === BATCH_PICKER
            return {
                text: (_answers, ctx) => batch
                    ? (ctx.manager.locale === 'ru' ? 'Выберите команды для пакетного запуска.' : 'Select tools to run as a batch.')
                    : (ctx.manager.locale === 'ru' ? 'Что сделать с этой ссылкой?' : 'What would you like to do with this link?'),
                rows: (_answers, ctx) => {
                    const start = links.page * LINKS_PER_PAGE
                    const rows: TelegramFlowAction[][] = links.matches.slice(start, start + LINKS_PER_PAGE)
                        .map(match => batch
                            ? [{ kind: 'batch-toggle', command: match.command, label: `${links.selected.has(match.command) ? '✓ ' : ''}${match.label}` }]
                            : [{ kind: 'form', ...match }])
                    const navigation: TelegramFlowAction[] = []
                    if (links.page > 0) navigation.push({ kind: 'link-page', label: '‹', page: links.page - 1 })
                    if (start + LINKS_PER_PAGE < links.matches.length) {
                        navigation.push({ kind: 'link-page', label: '›', page: links.page + 1 })
                    }
                    if (navigation.length) rows.push(navigation)
                    if (!batch) rows.push([{
                        kind: 'screen', to: BATCH_PICKER, label: ctx.manager.locale === 'ru' ? 'Выбрать несколько' : 'Select several',
                    }])
                    else if (links.selected.size) rows.push([{
                        kind: 'batch-run', label: ctx.manager.locale === 'ru'
                            ? `Проверить выбранные (${links.selected.size})` : `Review selected (${links.selected.size})`,
                    }])
                    rows.push([{ kind: 'back', label: ctx.manager.locale === 'ru' ? 'Назад' : 'Back' }])
                    return rows
                },
            }
        }
        const batch = session?.batch
        if (id === BATCH_REVIEW && batch) {
            return {
                text: async (_answers, ctx) => {
                    const ru = ctx.manager.locale === 'ru'
                    if (batch.executing) return ru ? 'Выполняются оплаченные команды.' : 'Running the funded items.'
                    batch.quote = await this.billing?.quote(ctx, batch.entries.map(({ match }) => match.command))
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
                        const canRun = covered === undefined || covered === batch.entries.length || (!!covered && this.billing?.partial())
                        rows.push([{ kind: 'batch-confirm', label: canRun
                            ? (ru ? 'Запустить пакет' : 'Run batch')
                            : (ru ? 'Обновить расчёт' : 'Refresh quote') }])
                    }
                    rows.push([{ kind: 'back', label: ru ? 'К выбору команд' : 'Back to selection' }])
                    return rows
                },
            }
        }
        const screen = (session?.batch?.editing ?? session?.form)?.screens.get(id)
            ?? (Object.hasOwn(this.config.screens, id) ? this.config.screens[id] : undefined)
        if (!screen) throw new Error(`Unknown Telegram flow screen "${id}"`)
        return screen
    }

    private session(ctx: TgContext): Session | undefined {
        if (ctx.chat?.type !== 'private') return
        const session = this.sessions.get(ctx.chat.id)
        if (session?.owner === ctx.manager.id && session.expires > Date.now()) return session
        return undefined
    }

    private async withChat(ctx: TgContext, work: () => Promise<void>): Promise<void> {
        const chatId = ctx.chat!.id
        if (this.busy.has(chatId)) return
        this.busy.add(chatId)
        try {
            await work()
        } finally {
            this.busy.delete(chatId)
        }
    }

    observeMessage(chatId: number, messageId: number): void {
        const session = this.sessions.get(chatId)
        if (session) session.latestMessageId = Math.max(messageId, session.latestMessageId ?? 0)
    }

    private async render(ctx: TgContext, session: Session, options: { error?: string; omitRun?: boolean; fresh?: boolean } = {}): Promise<void> {
        const screen = this.screen(session.screen, session)
        const scope = this.scope(session)
        const text = await resolve(screen.text, scope, ctx)
        const batchNote = session.batch?.editing && !screen.prompt
            ? (ctx.manager.locale === 'ru' ? 'Ответы сохранятся при возврате к пакету.' : 'Your answers are kept when you return to the batch.')
            : undefined
        const body = [text, batchNote, options.error].filter(Boolean).join('\n\n')
        const message = screen.heading ? `<b>${escapeHtml(screen.heading)}</b>\n\n${escapeHtml(body)}` : body
        const actions = new Map<string, TelegramFlowAction>()
        const rows = (await resolve(screen.rows ?? [], scope, ctx)).map(row => row.map(action => {
            if (!session.batch?.editing) return action
            const ru = ctx.manager.locale === 'ru'
            if (action.kind === 'run') return { ...action, label: ru ? 'К списку команд' : 'Return to batch' }
            if (action.kind === 'leave-form') return {
                kind: 'batch-discard-edit' as const, label: ru ? 'Отменить правки' : 'Discard edits',
            }
            return action
        }))
        const list = this.listKeyboard(ctx, session, screen.prompt, scope.answers)
        if (list.length) rows.unshift(...list)
        if ((session.form || session.savedDraft) && session.screen === this.config.home) {
            const ru = ctx.manager.locale === 'ru'
            rows.unshift([
                { kind: 'resume', label: ru ? 'Продолжить форму' : 'Continue form' },
                { kind: 'screen', to: DISCARD_FORM, label: ru ? 'Удалить черновик' : 'Discard draft' },
            ])
        }
        const inline_keyboard = rows.map(row => row.filter(action =>
            !options.omitRun || (action.kind !== 'run' && action.kind !== 'command'),
        ).map(action => {
            if (action.kind === 'link') return { text: action.label, url: action.url }
            const token = FLOW_CALLBACK_PREFIX + randomBytes(12).toString('base64url')
            actions.set(token, action)
            return { text: action.label, callback_data: token }
        })).filter(row => row.length > 0)
        const extra = {
            reply_markup: { inline_keyboard },
            ...(screen.heading ? { parse_mode: 'HTML' as const } : {}),
        }
        const belowScreen = (session.latestMessageId ?? 0) > (session.messageId ?? 0)
        if (session.messageId !== undefined && screen.delivery !== 'send'
            && !options.fresh && !session.refreshScreen && !belowScreen) {
            try {
                const messageId = session.messageId
                const work = () => ctx.telegram.editMessageText(ctx.chat!.id, messageId, undefined, message, extra)
                if (this.edit) await this.edit(ctx, work)
                else await work()
            } catch (error) {
                if (!(error instanceof Error)) throw error
                if (!/message is not modified/i.test(error.message)) {
                    if (!/message to edit not found|message can.t be edited/i.test(error.message)) throw error
                    session.messageId = (await ctx.reply(message, extra)).message_id
                }
            }
        } else {
            const previousId = session.messageId
            session.messageId = (await ctx.reply(message, extra)).message_id
            session.refreshScreen = false
            if (previousId !== undefined && previousId !== session.messageId) {
                await ctx.telegram.deleteMessage(ctx.chat!.id, previousId).catch(() =>
                    ctx.telegram.editMessageReplyMarkup(ctx.chat!.id, previousId, undefined, { inline_keyboard: [] })
                        .catch(() => undefined),
                )
            }
        }
        session.actions = actions
        session.expires = Date.now() + IDLE_TIMEOUT_MS
        await this.syncPicker(ctx, session, screen.prompt)
    }

    private listKeyboard(ctx: TgContext, session: Session, prompt: TelegramFlowPrompt | undefined, answers: Answers): TelegramFlowAction[][] {
        if (prompt?.mode !== 'multi-select' || !prompt.selection) {
            session.listEdit = undefined
            return []
        }
        const { choices, required } = prompt.selection
        if (session.listEdit?.screen !== session.screen) {
            session.listEdit = {
                screen: session.screen, page: 0,
                selected: new Set(readListField(answers.get(prompt.key) ?? '[]', choices, false)),
            }
        }
        const { page, selected } = session.listEdit
        const start = page * LINKS_PER_PAGE
        const rows: TelegramFlowAction[][] = choices.slice(start, start + LINKS_PER_PAGE).map(value => [{
            kind: 'list-toggle', value,
            label: `${selected.has(value) ? '✓ ' : ''}${Array.from(value).slice(0, 55).join('')}`,
        }])
        const pagination: TelegramFlowAction[] = []
        if (page > 0) pagination.push({ kind: 'list-page', page: page - 1, label: '‹' })
        if (start + LINKS_PER_PAGE < choices.length) pagination.push({ kind: 'list-page', page: page + 1, label: '›' })
        if (pagination.length) rows.push(pagination)
        if (!required || selected.size) rows.push([{
            kind: 'list-save', label: ctx.manager.locale === 'ru' ? `Готово (${selected.size})` : `Done (${selected.size})`,
        }])
        return rows
    }

    private async hidePicker(ctx: TgContext, session: Session): Promise<void> {
        if (!session.picker) return
        session.picker = undefined
        const notice = await ctx.reply(ctx.manager.locale === 'ru' ? 'Клавиатура закрыта.' : 'Keyboard closed.', {
            reply_markup: { remove_keyboard: true },
        })
        await ctx.telegram.deleteMessage(ctx.chat!.id, notice.message_id).catch(() => undefined)
    }

    private async syncPicker(ctx: TgContext, session: Session, prompt?: TelegramFlowPrompt): Promise<void> {
        if (session.picker && session.picker.screen !== session.screen) await this.hidePicker(ctx, session)
        if (!prompt?.picker || session.picker) return
        const ru = ctx.manager.locale === 'ru'
        const requestId = randomBytes(4).readInt32BE()
        const button = prompt.picker === 'contact'
            ? { text: ru ? 'Отправить контакт' : 'Share contact', request_contact: true }
            : prompt.picker === 'location'
                ? { text: ru ? 'Отправить геопозицию' : 'Share location', request_location: true }
                : { text: ru ? 'Выбрать чат' : 'Choose chat', request_chat: { request_id: requestId, chat_is_channel: false } }
        await ctx.reply(ru ? 'Используйте кнопку клавиатуры.' : 'Use the keyboard button.', {
            reply_markup: { keyboard: [[button]], one_time_keyboard: true, resize_keyboard: true },
        })
        session.picker = { screen: session.screen, requestId }
    }

    private pickerAnswer(ctx: TgContext, session: Session, prompt: TelegramFlowPrompt): string | undefined {
        const message = ctx.message
        if (!message || session.picker?.screen !== session.screen) return undefined
        if (prompt.picker === 'contact' && 'contact' in message) return message.contact.phone_number
        if (prompt.picker === 'location' && 'location' in message) {
            return `${message.location.latitude},${message.location.longitude}`
        }
        if (prompt.picker === 'chat' && 'chat_shared' in message && message.chat_shared.request_id === session.picker.requestId) {
            return String(message.chat_shared.chat_id)
        }
        return undefined
    }

    private async navigate(ctx: TgContext, session: Session, to: string, error?: string): Promise<void> {
        this.screen(to, session)
        session.trail.push(session.screen)
        if (session.trail.length > 50) session.trail.shift()
        session.screen = to
        await this.render(ctx, session, { error })
    }

    private scope(session: Session): Session {
        const form = session.batch?.editing ?? session.form
        return form?.screens.has(session.screen)
            ? { ...session, answers: form.answers }
            : session
    }

    private async accept(ctx: TgContext, session: Session, value: string, removeMessage = false): Promise<void> {
        const prompt = this.screen(session.screen, session).prompt
        if (!prompt) return
        const scope = this.scope(session)
        if (prompt.mode === 'multi-select' && (!prompt.selection
            || !readListField(value, prompt.selection.choices, prompt.selection.required))) {
            await this.render(ctx, session, { error: ctx.manager.locale === 'ru' ? 'Проверьте выбранные значения.' : 'Check the selected values.' })
            return
        }
        const error = prompt.validate?.(value, new Map(scope.answers), ctx)
        if (error) return this.render(ctx, session, { error })
        const answers = new Map(scope.answers)
        answers.set(prompt.key, value)
        const next = await resolve(prompt.next, { ...session, answers }, ctx)
        this.screen(next, session)
        const form = session.batch?.editing ?? session.form
        if (scope !== session && form) form.answers = answers
        else session.answers = answers
        if (scope !== session && !session.batch?.editing) await this.persistDraft(ctx, session)
        if (prompt.replace) {
            if (session.trail.at(-1) === next) session.trail.pop()
            session.screen = next
            await this.render(ctx, session)
        } else await this.navigate(ctx, session, next)
        if (removeMessage && ctx.message) {
            await ctx.telegram.deleteMessage(ctx.chat!.id, ctx.message.message_id).catch(() => undefined)
        }
    }

    private execute(ctx: TgContext, session: Session, action: CommandAction): void {
        const revision = session.actions
        const scope = this.scope(session)
        const form = scope !== session ? session.form : undefined
        if (form && (this.submitting.has(form) || this.completed.has(form))) return
        if (form) this.submitting.add(form)
        void this.run(ctx, action, new Map(scope.answers)).then(async result => {
            if (!result) return
            if (form && 'success' in result && result.success) this.completed.add(form)
            await this.withChat(ctx, async () => {
                const current = this.session(ctx)
                if (current !== session || session.actions !== revision) {
                    if ('success' in result && result.success && form && current?.form === form) {
                        await this.leaveForm(ctx, current, true, true)
                    }
                    return
                }
                if ('success' in result) {
                    if (result.success && form && session.form === form) await this.leaveForm(ctx, session, true)
                    return
                }
                const index = session.trail.findLastIndex(id => this.screen(id, session).prompt?.key === result.answerKey)
                const generated = Array.from(form?.screens ?? []).find(([, screen]) => screen.prompt?.key === result.answerKey)
                if (generated) {
                    if (form) this.submitting.delete(form)
                    await this.persistDraft(ctx, session)
                    await this.navigate(ctx, session, generated[0], result.message)
                    return
                }
                if (index < 0) {
                    await ctx.reply(result.message)
                    return
                }
                session.screen = session.trail[index]
                session.trail = session.trail.slice(0, index)
                await this.render(ctx, session, { error: result.message })
            })
            if ('success' in result && (result.activity || result.undeliveredText)) await this.offerResultActions(ctx, result)
        }).catch(() => {
            log.error('Telegram guided command execution failed')
            void ctx.reply(ctx.manager.locale === 'ru' ? 'Не удалось запустить команду.' : 'Could not run the command.').catch(() => undefined)
        }).finally(() => { if (form) this.submitting.delete(form) })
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

    private async offerResultActions(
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
            await this.offerResultActions(ctx, { ...result, outputText: undefined, undeliveredText: result.outputText })
        }
    }

    private async handleResultAction(ctx: TgContext, token: string): Promise<boolean> {
        const saved = this.resultActions.get(token)
        if (!saved || saved.expires <= Date.now() || ctx.chat?.type !== 'private'
            || saved.chatId !== ctx.chat.id || saved.owner !== ctx.manager.id
            || saved.messageId !== ctx.callbackQuery?.message?.message_id) return false
        await ctx.answerCbQuery().catch(() => undefined)
        await this.withChat(ctx, async () => {
            if (this.resultActions.get(token) !== saved) return
            const action = saved.action
            if (action.kind === 'retry-output') {
                for (const chunk of chunkForTelegram(action.text)) {
                    const sent = await ctx.reply(chunk)
                    this.observeMessage(ctx.chat!.id, sent.message_id)
                }
                this.resultActions.delete(token)
                return
            }
            const previous = this.session(ctx)
            if (action.kind === 'screen' && action.to === this.config.home) {
                if (previous?.picker) await this.hidePicker(ctx, previous)
                await this.render(ctx, await this.newSession(ctx, previous), { fresh: true })
                return
            }
            const session = previous ?? await this.newSession(ctx)
            session.refreshScreen = true
            if (action.kind === 'form') await this.enterForm(ctx, session, action)
            if (action.kind === 'screen') {
                for (const [key, value] of Object.entries(action.values ?? {})) session.answers.set(key, value)
                await this.navigate(ctx, session, action.to)
            }
        })
        return true
    }

    private async prepareBatch(ctx: TgContext, session: Session): Promise<void> {
        const selected = session.links?.matches.filter(match => session.links?.selected.has(match.command)) ?? []
        if (!selected.length) return
        const entries: BatchEntry[] = []
        for (const match of selected) {
            const previous = session.batch?.entries.find(entry => entry.match === match && entry.form)
            if (previous) {
                entries.push(previous)
                continue
            }
            try {
                entries.push({ match, form: await this.openForm?.(ctx, match.command, match.input) })
            } catch {
                entries.push({ match })
                log.warn('Telegram could not prepare a batch command')
            }
        }
        session.batch = { entries, page: 0 }
        await this.navigate(ctx, session, BATCH_REVIEW)
    }

    private async finishBatchEdit(ctx: TgContext, session: Session, save = true): Promise<void> {
        const batch = session.batch
        if (!batch?.editing) return
        const edited = batch.editing
        const entry = batch.entries.find(({ match }) => match.command === edited.command)
        if (save && entry) entry.form = edited
        batch.editing = undefined
        const anchor = session.trail.lastIndexOf(BATCH_REVIEW)
        if (anchor !== -1) session.trail.length = anchor
        session.screen = BATCH_REVIEW
        await this.render(ctx, session)
    }

    private batchSubmissions(session: Session): BatchSubmission[] | undefined {
        const entries = session.batch?.entries
        if (!entries?.length) return undefined
        const submissions: BatchSubmission[] = []
        for (const { match, form } of entries) {
            if (!form?.submission || !form.ready?.(form.answers)) return undefined
            submissions.push({ label: match.label, action: form.submission, answers: new Map(form.answers) })
        }
        return submissions
    }

    private async executeBatch(ctx: TgContext, submissions: readonly BatchSubmission[]): Promise<void> {
        const ru = ctx.manager.locale === 'ru'
        const results: Array<{ text: string; buttons?: TelegramFlowAction[] }> = []
        for (const { label, action, answers } of submissions) {
            try {
                const result = await this.run(ctx, action, answers, true)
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

    private async leaveForm(ctx: TgContext, session: Session, clear: boolean, preserveScreen = false): Promise<void> {
        if (clear && session.batch?.editing) {
            session.form = undefined
            session.savedDraft = undefined
            return
        }
        session.trail = session.trail.filter(id => id !== REPLACE_FORM && !session.form?.screens.has(id))
        if (clear) {
            if (session.form?.screens.has(session.screen)) preserveScreen = false
            session.form = undefined
            session.savedDraft = undefined
        }
        if (!preserveScreen) session.screen = session.trail.pop() ?? this.config.home
        await this.render(ctx, session)
    }

    private async newSession(ctx: TgContext, previous?: Session): Promise<Session> {
        const now = Date.now()
        const stored = this.sessions.get(ctx.chat!.id)
        const messageId = stored?.owner === ctx.manager.id ? stored.messageId : undefined
        for (const [chat, session] of this.sessions) {
            if (session.expires <= now && !this.busy.has(chat)) this.sessions.delete(chat)
        }
        const session: Session = {
            owner: ctx.manager.id, screen: this.config.home, trail: [],
            answers: previous?.answers ?? new Map(), actions: new Map(),
            messageId, expires: now + IDLE_TIMEOUT_MS, form: previous?.form,
        }
        if (!session.form && this.drafts) {
            try {
                const draft = await this.drafts.load(ctx)
                if (draft && draft.expiresAt > now) session.savedDraft = draft
            } catch {
                log.warn('Telegram could not load the saved form')
            }
        }
        this.sessions.set(ctx.chat!.id, session)
        return session
    }

    private async persistDraft(ctx: TgContext, session: Session): Promise<void> {
        const form = session.form
        if (!this.drafts || !form || this.submitting.has(form) || this.completed.has(form)) return
        try {
            await this.drafts.save(ctx, {
                command: form.command,
                answers: Array.from(form.answers).filter(([path, value]) => form.restorablePaths?.has(path) && value.length <= 2048),
                expiresAt: Date.now() + IDLE_TIMEOUT_MS + DRAFT_RETENTION_MS,
            })
        } catch {
            log.warn('Telegram could not save the form')
        }
    }

    private async resumeForm(ctx: TgContext, session: Session): Promise<void> {
        if (session.form && this.completed.has(session.form)) {
            await this.leaveForm(ctx, session, true, true)
            return
        }
        if (!session.form && session.savedDraft && session.savedDraft.expiresAt > Date.now()) {
            session.form = await this.drafts?.restore(ctx, session.savedDraft)
        }
        if (session.form) {
            session.savedDraft = undefined
            await this.persistDraft(ctx, session)
            await this.navigate(ctx, session, session.form.entry(session.form.answers))
        }
    }

    private async enterForm(ctx: TgContext, session: Session, request: FormRequest, replace = false): Promise<void> {
        if (session.batch?.editing) await this.finishBatchEdit(ctx, session)
        const fresh = request.input !== undefined || request.activityId !== undefined
        if (session.savedDraft?.command === request.command && !fresh) {
            await this.resumeForm(ctx, session)
            return
        }
        const continuing = session.form?.command === request.command && !fresh
        if ((session.form || session.savedDraft) && !continuing && !replace) {
            session.pendingForm = request
            await this.navigate(ctx, session, REPLACE_FORM)
            return
        }
        const form = continuing ? session.form : await this.openForm?.(ctx, request.command, request.input, request.activityId)
        if (form) {
            session.form = form
            session.savedDraft = undefined
            session.trail = session.trail.filter(id => id === LINK_PICKER || !id.startsWith('generated:'))
            if (session.screen === REPLACE_FORM) session.screen = session.trail.pop() ?? this.config.home
            else if (session.screen.startsWith('generated:') && session.screen !== LINK_PICKER) {
                session.screen = session.trail.pop() ?? this.config.home
            }
            session.pendingForm = undefined
            await this.persistDraft(ctx, session)
            await this.navigate(ctx, session, form.entry(form.answers))
        } else {
            await this.render(ctx, session)
        }
    }

    private async pastedLink(ctx: TgContext, previous: Session | undefined, text: string): Promise<boolean> {
        const matchLinks = this.matchLinks
        if (!matchLinks || !/^\s*https?:\/\//iu.test(text)) return false
        let handled = false
        await this.withChat(ctx, async () => {
            const matches = await matchLinks(ctx, text)
            if (!matches.length) return
            handled = true
            const session = previous ?? await this.newSession(ctx)
            session.refreshScreen = true
            if (session.batch) {
                const anchor = session.trail.lastIndexOf(BATCH_REVIEW)
                const inside = session.screen === BATCH_REVIEW || session.screen === BATCH_PICKER
                    || session.batch.editing?.screens.has(session.screen)
                if (anchor !== -1) session.trail.length = anchor
                session.batch = undefined
                session.trail = session.trail.filter(id => id !== BATCH_REVIEW && id !== BATCH_PICKER && id !== LINK_PICKER)
                if (inside) session.screen = session.trail.pop() ?? this.config.home
            }
            if (matches.length === 1) {
                await this.enterForm(ctx, session, matches[0])
            } else {
                session.links = { matches, page: 0, selected: new Set() }
                if (session.screen === LINK_PICKER) await this.render(ctx, session)
                else await this.navigate(ctx, session, LINK_PICKER)
            }
        })
        return handled
    }

    async message(ctx: TgContext): Promise<boolean> {
        if (ctx.chat?.type !== 'private') return false
        if (ctx.message) this.observeMessage(ctx.chat.id, ctx.message.message_id)
        const text = ctx.text ?? ''
        const command = text.toLowerCase()
        const previous = this.session(ctx)
        const link = /^\/start(?:@([a-z0-9_]+))?\s+((?:run|preset)_[a-z0-9_-]{1,57})$/i.exec(text)
        if (link && (!link[1] || link[1].toLowerCase() === ctx.botInfo.username.toLowerCase()) && this.deepLink) {
            let handled = false
            await this.withChat(ctx, async () => {
                const request = await this.deepLink?.(ctx, link[2])
                if (!request) return
                handled = true
                const session = previous ?? await this.newSession(ctx)
                session.refreshScreen = true
                await this.enterForm(ctx, session, request)
            })
            if (handled) return true
        }
        if (['/start', '/menu', `/start@${ctx.botInfo.username.toLowerCase()}`, `/menu@${ctx.botInfo.username.toLowerCase()}`].includes(command)) {
            await this.withChat(ctx, async () => {
                if (previous?.picker) await this.hidePicker(ctx, previous)
                const session = await this.newSession(ctx, previous)
                await this.render(ctx, session, { fresh: true })
            })
            return true
        }
        const prompt = previous && this.screen(previous.screen, previous).prompt
        const reply = ctx.message && 'reply_to_message' in ctx.message ? ctx.message.reply_to_message : undefined
        if (previous && prompt?.document && ctx.message && 'document' in ctx.message) {
            const upload = prompt.document
            const doc = ctx.message.document
            await this.withChat(ctx, async () => {
                if (reply && reply.message_id !== previous.messageId) {
                    await ctx.reply(ctx.manager.locale === 'ru' ? 'Ответьте на текущий вопрос.' : 'Reply to the current prompt.')
                    return
                }
                let value: string
                try {
                    value = await upload({ id: doc.file_id, name: doc.file_name, mimeType: doc.mime_type, size: doc.file_size }, ctx)
                } catch {
                    await this.render(ctx, previous, { error: ctx.manager.locale === 'ru'
                        ? 'Не удалось принять файл. Попробуйте отправить его ещё раз.'
                        : 'Could not accept the file. Try sending it again.' })
                    return
                }
                await this.accept(ctx, previous, value, true)
            })
            return true
        }
        if (previous && prompt?.picker) {
            const value = this.pickerAnswer(ctx, previous, prompt)
            if (value !== undefined) {
                await this.withChat(ctx, () => this.accept(ctx, previous, value, true))
                return true
            }
        }
        if (!text) return false
        if (!previous || !prompt) return !reply && !text.startsWith('/') && this.pastedLink(ctx, previous, text)
        if (text.startsWith('/') && reply?.message_id !== previous.messageId) return false
        await this.withChat(ctx, async () => {
            if (reply && reply.message_id !== previous.messageId) {
                await ctx.reply(ctx.manager.locale === 'ru' ? 'Ответьте на текущий вопрос.' : 'Reply to the current prompt.')
            } else if (prompt.mode === 'document') {
                await this.render(ctx, previous, { error: ctx.manager.locale === 'ru' ? 'Прикрепите документ.' : 'Attach a document.' })
            } else if (prompt.mode === 'choice' || prompt.mode === 'multi-select') {
                await this.render(ctx, previous, {
                    error: ctx.manager.locale === 'ru' ? 'Выберите вариант кнопкой.' : 'Choose an option using a button.',
                })
            } else {
                await this.accept(ctx, previous, text, true)
            }
        })
        return true
    }

    async callback(ctx: TgContext, token: string): Promise<void> {
        const session = this.session(ctx)
        const action = session?.actions.get(token)
        if (!session || !action || ctx.callbackQuery?.message?.message_id !== session.messageId) {
            if (await this.handleResultAction(ctx, token)) return
            await ctx.answerCbQuery(ctx.manager.locale === 'ru' ? 'Эта кнопка устарела.' : 'This button has expired.')
            return
        }
        const chatId = ctx.chat!.id
        if (this.busy.has(chatId)) {
            await ctx.answerCbQuery()
            return
        }
        let launch: CommandAction | undefined
        let batch: BatchSubmission[] | undefined
        await this.withChat(ctx, async () => {
            await ctx.answerCbQuery().catch(() => undefined)
            session.actions.clear()
            switch (action.kind) {
                case 'answer': await this.accept(ctx, session, action.value); break
                case 'list-toggle': {
                    const selected = session.listEdit?.selected
                    if (selected && !selected.delete(action.value)) selected.add(action.value)
                    await this.render(ctx, session)
                    break
                }
                case 'list-page':
                    if (session.listEdit) session.listEdit.page = action.page
                    await this.render(ctx, session)
                    break
                case 'list-save': {
                    const selected = session.listEdit?.selected
                    const prompt = this.screen(session.screen, session).prompt
                    if (selected && prompt?.selection && (!prompt.selection.required || selected.size)) {
                        await this.accept(ctx, session, JSON.stringify(prompt.selection.choices.filter(choice => selected.has(choice))))
                    }
                    break
                }
                case 'screen': {
                    if (action.values) {
                        const scope = this.scope(session)
                        for (const [key, value] of Object.entries(action.values)) scope.answers.set(key, value)
                    }
                    if (action.replace) {
                        session.screen = action.to
                        await this.render(ctx, session)
                    } else await this.navigate(ctx, session, action.to)
                    break
                }
                case 'form': await this.enterForm(ctx, session, action, action.replace); break
                case 'link-page':
                    if (session.links) {
                        session.links.page = action.page
                        await this.render(ctx, session)
                    }
                    break
                case 'batch-toggle': {
                    const selected = session.links?.selected
                    if (selected && !selected.delete(action.command)) selected.add(action.command)
                    await this.render(ctx, session)
                    break
                }
                case 'batch-run': await this.prepareBatch(ctx, session); break
                case 'batch-edit': {
                    const form = session.batch?.entries.find(({ match }) => match.command === action.command)?.form
                    if (session.batch && form) {
                        session.batch.editing = { ...form, answers: new Map(form.answers) }
                        await this.navigate(ctx, session, form.entry(form.answers))
                    } else await this.render(ctx, session)
                    break
                }
                case 'batch-page':
                    if (session.batch) {
                        session.batch.page = action.page
                        await this.render(ctx, session)
                    }
                    break
                case 'batch-discard-edit':
                    await this.finishBatchEdit(ctx, session, false)
                    break
                case 'batch-confirm':
                    if (session.screen === BATCH_REVIEW && session.batch && (batch = this.batchSubmissions(session))) {
                        const quote = await this.billing?.quote(ctx, batch.map(({ action }) => action.command))
                        if (JSON.stringify(quote) !== JSON.stringify(session.batch.quote)) {
                            batch = undefined
                            await this.render(ctx, session)
                            break
                        }
                        if (quote && quote.items.some(item => !item.covered)) {
                            const covered = batch.filter((_submission, index) => quote.items[index].covered)
                            if (!this.billing?.partial() || !covered.length) {
                                batch = undefined
                                await this.render(ctx, session)
                                break
                            }
                            session.batch.entries = session.batch.entries.filter((_entry, index) => !quote.items[index].covered)
                            session.batch.page = 0
                            session.batch.executing = true
                            batch = covered
                            await this.render(ctx, session)
                            break
                        }
                        session.batch = undefined
                        session.links = undefined
                        session.trail = session.trail.filter(id => id !== BATCH_PICKER && id !== LINK_PICKER && id !== BATCH_REVIEW)
                        session.screen = session.trail.pop() ?? this.config.home
                        await this.render(ctx, session).catch(() => undefined)
                    }
                    break
                case 'screen-task': {
                    const tasks = this.screen(session.screen, session).tasks
                    const task = tasks && Object.hasOwn(tasks, action.name) ? tasks[action.name] : undefined
                    const next = await task?.(new Map(this.scope(session).answers), ctx)
                    if (next) await this.navigate(ctx, session, next)
                    else await this.render(ctx, session)
                    break
                }
                case 'retry-output':
                    // Retry tokens are issued only on result messages.
                    break
                case 'resume':
                    await this.resumeForm(ctx, session)
                    break
                case 'leave-form':
                    if (session.batch?.editing) await this.finishBatchEdit(ctx, session)
                    else await this.leaveForm(ctx, session, false)
                    break
                case 'discard-form':
                    await this.drafts?.clear(ctx)
                    await this.leaveForm(ctx, session, true)
                    break
                case 'back':
                    if (session.batch?.editing && session.trail.at(-1) === BATCH_REVIEW) {
                        await this.finishBatchEdit(ctx, session)
                        break
                    }
                    session.screen = session.trail.pop() ?? this.config.home
                    await this.render(ctx, session)
                    break
                case 'command':
                case 'run': {
                    if (action.kind === 'run' && session.batch?.editing) {
                        await this.finishBatchEdit(ctx, session, true)
                        break
                    }
                    if (action.kind === 'run' && this.scope(session) !== session) {
                        const form = session.form!
                        if (this.submitting.has(form) || this.completed.has(form)) {
                            await this.render(ctx, session, { omitRun: true })
                            break
                        }
                        try {
                            await this.drafts?.clear(ctx)
                        } catch {
                            await this.render(ctx, session, { error: ctx.manager.locale === 'ru'
                                ? 'Не удалось закрыть черновик. Попробуйте ещё раз.'
                                : 'Could not close the saved draft. Try again.' })
                            break
                        }
                    }
                    // Refresh the tokens before submitting. If editing fails,
                    // the consumed tokens still stay invalid.
                    await this.render(ctx, session, { omitRun: action.kind === 'run' }).catch(() => undefined)
                    launch = action
                    break
                }
            }
        })
        if (launch) this.execute(ctx, session, launch)
        if (batch) {
            const remaining = session.batch
            void this.executeBatch(ctx, batch).finally(async () => {
                if (remaining?.executing && this.session(ctx) === session && session.batch === remaining) {
                    remaining.executing = false
                    if (session.screen === BATCH_REVIEW) await this.withChat(ctx, () => this.render(ctx, session))
                }
            }).catch(() => log.warn('Telegram could not deliver batch results'))
        }
    }
}
