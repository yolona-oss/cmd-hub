import { BaseUI } from '@cmd-hub/core'
import { MessageType } from '@cmd-hub/core'
import {
    CommandPublisher,
    CBDescriptorCompiler,
    HistoryRecorder,
    loadSavedSources,
    isOneShot,
    TELEGRAM_COMMAND_CONSTRAINTS,
} from '@cmd-hub/core'

import { TelegramUI_BuiltIns, toRegister } from './constants/commands'
import { TgContext } from "./types"
import { ITelegramPlugin } from './types/plugin'
import { TelegramAuthGate } from './auth-gate'
import type { IAuthGate } from '@cmd-hub/common'

import { LockManager } from '@cmd-hub/common'
import type { UIFederationRequires } from '@cmd-hub/core'
import { CmdHubApp } from '@cmd-hub/core'

/** How long Telegraf waits for a single middleware/handler to finish before
 *  it gives up with `Promise timed out after Nms`. The default is 90s, which
 *  trips for any handler that synchronously builds a service dashboard (rare
 *  but real on cold-start with Mongo round-trips). The structural fix is to
 *  make slow handlers fire-and-forget — see `dispatchAsync` below — but we
 *  also widen the safety net to 5 min for handlers that legitimately can't
 *  detach (`replyByCommandResult` while a sync chain runs). */
const TELEGRAF_HANDLER_TIMEOUT_MS = 5 * 60 * 1000
import {
    log,
    readConfigSlice,
    CAP_HttpAgent,
    CAP_FileBackend,
    CAP_GuidedDraftRepo,
    CAP_BillingLedger,
    CAP_SystemConfigRepo,
    type ISystemConfigRepo,
    reportUnexpectedError,
    type BillingLedger,
    CAP_GuidedActivityRepo,
    type IGuidedDraftRepo,
    type IGuidedActivityRepo,
    type FileHandle,
    type FileDeliveryContext,
    layoutCommonKeyboard,
    layoutBuilderKeyboard,
    accountPrincipalKey,
    managerIdFromPrincipal,
    telegramExternalId,
    CmdArgumentProxy,
    walkArgLeaves,
    type MessageHistoryInput,
    type AppLike,
} from '@cmd-hub/common'
import { registerTelegramRenderers } from './ui-message-renderers'
import { chunkForTelegram } from './chunk'
import {
    FLOW_CALLBACK_PREFIX, TelegramGuidedFlow,
    type TelegramFlowAction, type TelegramFlowConfig, type TelegramFlowCorrection, type TelegramFlowRunResult,
    type TelegramLinkMatch,
} from './guided-flow'
import { acceptsFlowValue, generateTelegramForm } from './generated-form'
import { syncTelegramWelcomeBanner, TelegramWelcomeBannerSchema } from './welcome-banner'
import { activityOwner, activityScreens } from './activity-screens'
import { TelegramEditQueue, telegramFailure } from './edit-queue'
import { TelegramInputFiles, type InputFileUse } from './input-files'
import { setupTelegramBilling, startStarsReconciliation } from './telegram-billing'
import { readListField } from './list-field'

import crypto from 'crypto'
import type { Agent } from 'http'
import * as telegraf from 'telegraf'
import chalk from 'chalk'
import { IUICommandProcessed } from '@cmd-hub/core'
import { InlineKeyboardButton } from 'telegraf/typings/core/types/typegram'
import type { ExtraReplyMessage, ExtraEditMessageText } from 'telegraf/typings/telegram-types'
import { UiUnicodeSymbols, handleCalibrationCallback } from '@cmd-hub/core'
import type { MessageOptions } from '@cmd-hub/common'
import { z } from 'zod'

function fromTgContext(ctx: TgContext): MessageHistoryInput {
    return {
        chatId: ctx.chat!.id,
        userId: ctx.from!.id,
        text: ctx.text ?? "",
        messageId: ctx.message!.message_id,
    }
}

function flowContract(tree: Parameters<typeof walkArgLeaves>[0], slice?: string): string {
    const shape = Array.from(walkArgLeaves(tree), ({ pathKey, leaf }) =>
        [pathKey, leaf.type, leaf.required, leaf.default, leaf.choices, leaf.persistent],
    )
    return crypto.createHash('sha256').update(JSON.stringify([slice, shape])).digest('hex')
}

import { CmdDispatcher, IHandleResult } from '@cmd-hub/core'
import { IBaseMarkup, IMarkupOption } from '@cmd-hub/core'

export class TelegramUI extends BaseUI<TgContext> {
    static UserIdFromCtx(ctx: Pick<TgContext, 'manager'>): string {
        return accountPrincipalKey(ctx.manager)
    }

    public bot!: telegraf.Telegraf<TgContext>
    public dispatcher!: CmdDispatcher<TgContext>
    private isActive: boolean = false
    private publisher!: CommandPublisher<TgContext>
    private historyRecorder!: HistoryRecorder
    private authGate?: IAuthGate<TgContext, TgContext>
    private guidedFlow?: TelegramGuidedFlow
    private customFlow?: TelegramFlowConfig
    private readonly hiddenRunPanels = new Set<string>()

    hideRunPanelFor(...commands: string[]): this {
        for (const command of commands) this.hiddenRunPanels.add(command)
        return this
    }

    shouldShowRunPanel(command: string): boolean {
        return !this.hiddenRunPanels.has(command)
    }
    private billingLedger?: BillingLedger
    private systemConfigRepo?: ISystemConfigRepo
    private stopStarsReconciliation?: () => Promise<void>
    private draftRepo?: IGuidedDraftRepo
    private activityRepo?: IGuidedActivityRepo
    private inputFiles?: TelegramInputFiles
    private readonly edits = new TelegramEditQueue()
    private readonly unreachable = new Set<string>()
    private readonly chatCommandLists = new Map<number, string>()
    private readonly fileRetries = new Map<string, {
        userId: string; messageId: number; handle: FileHandle; delivery: FileDeliveryContext; expires: number; busy: boolean
    }>()
    private readonly descriptorCompiler = new CBDescriptorCompiler()

    useFlow(config: TelegramFlowConfig): this {
        if (this.isInitialized()) throw new Error('Configure Telegram flows before starting the UI')
        this.customFlow = config
        return this
    }

    private createFlow(config: TelegramFlowConfig): TelegramGuidedFlow {
        return new TelegramGuidedFlow(config, async (ctx, action, answers, batch) => {
            if (action.kind === 'run') return this.runFlowCommand(ctx, action, answers, batch)
            const denied = await this.dispatcher.checkAccess(action.command, ctx, this.ContextType())
            if (denied) return this.replyByCommandResult(ctx, denied)
            if (this.dispatcher.CommandBuilder.isUserOnBuild(TelegramUI.UserIdFromCtx(ctx))) {
                await ctx.reply(ctx.manager.locale === 'ru'
                    ? 'Сначала завершите или отмените текущую команду.'
                    : 'Finish or cancel the current command first.')
                return
            }
            await this.handleInput(action.command, `/${action.command}`, ctx)
        }, async (ctx, command, input, activityId) => {
            if (!activityId) return this.openGeneratedForm(ctx, command, input)
            const activity = await this.activityRepo?.find(...activityOwner(ctx), activityId)
            if (activity?.command === command) {
                return this.openGeneratedForm(ctx, command, input, new Map(activity.answers))
            }
            await ctx.reply(ctx.manager.locale === 'ru' ? 'Эта запись недоступна.' : 'This entry is unavailable.')
            return undefined
        }, (ctx, value) => this.matchPastedLink(ctx, value), {
            load: async ctx => this.draftRepo?.load(`telegram:${ctx.botInfo.id}`, ctx.manager.accountId!) ?? null,
            save: async (ctx, draft) => { await this.draftRepo?.save(`telegram:${ctx.botInfo.id}`, ctx.manager.accountId!, draft) },
            clear: async ctx => { await this.draftRepo?.clear(`telegram:${ctx.botInfo.id}`, ctx.manager.accountId!) },
            restore: (ctx, draft) => this.openGeneratedForm(ctx, draft.command, undefined, new Map(draft.answers)),
        }, (ctx, work) => this.editChat(ctx.chat!.id, work), async (ctx, payload) => {
            if (payload.startsWith('run_')) return { command: payload.slice(4) }
            const record = await this.activityRepo?.find(...activityOwner(ctx), payload.slice(7))
            if (record?.kind === 'preset') return { command: record.command, activityId: record.id }
            await ctx.reply(ctx.manager.locale === 'ru' ? 'Этот пресет недоступен.' : 'This preset is unavailable.')
            return undefined
        }, {
            quote: (ctx, commands) => this.dispatcher.quoteBatch(commands, ctx, this.ContextType()),
            partial: () => this.tgConfig?.billingBatchMode === 'partial',
        })
    }

    private async matchPastedLink(ctx: TgContext, text: string): Promise<TelegramLinkMatch[]> {
        const rules = this.dispatcher.matchLinkInputs(text)
        if (!rules.length) return []
        const userId = TelegramUI.UserIdFromCtx(ctx)
        if (this.dispatcher.CommandBuilder.isUserOnBuild(userId)) return []
        const available = new Set((await this.dispatcher.commandsFor(ctx, this.ContextType()))
            .map(command => command.command))
        const matches = new Map<string, TelegramLinkMatch>()
        for (const { command, arg, value } of rules) {
            if (!available.has(command) || matches.has(command)) continue
            if (await this.dispatcher.checkAccess(command, ctx, this.ContextType())) continue
            if (!this.dispatcher.getCommandTree(command)) continue
            const { tree, slice } = await this.descriptorCompiler.compile(command, userId, this.dispatcher, ctx)
            if (slice === 'intercom' || this.listFields(command, tree).has(arg) || !this.acceptsLinkValue(tree, { arg, value })) continue
            matches.set(command, { command, label: `/${command}`, input: { arg, value } })
        }
        return Array.from(matches.values())
    }

    private acceptsLinkValue(tree: Parameters<typeof walkArgLeaves>[0], input: TelegramLinkMatch['input']): boolean {
        for (const { pathKey, leaf } of walkArgLeaves(tree)) {
            if (pathKey === input.arg) {
                return leaf.type === 'string' && leaf.displayHint !== 'telegram:document' && acceptsFlowValue(leaf, input.value)
            }
        }
        return false
    }

    private async openGeneratedForm(
        ctx: TgContext, command: string, input?: TelegramLinkMatch['input'], restored?: ReadonlyMap<string, string>,
    ) {
        const denied = await this.dispatcher.checkAccess(command, ctx, this.ContextType())
        if (denied) {
            await this.replyByCommandResult(ctx, denied)
            return undefined
        }
        const userId = TelegramUI.UserIdFromCtx(ctx)
        const { tree, slice } = await this.descriptorCompiler.compile(command, userId, this.dispatcher, ctx)
        const executor = this.dispatcher.tryGetInvokable(command)
        const canUpload = this.inputFiles && slice !== 'intercom' && (
            (executor && isOneShot(executor.invokable)) || this.dispatcher.hasInputFileProvider(command, this.ContextType())
        )
        if (!canUpload && Array.from(walkArgLeaves(tree)).some(({ leaf }) => leaf.required && leaf.displayHint === 'telegram:document')) {
            await ctx.reply(ctx.manager.locale === 'ru'
                ? 'Загрузка документов для этой команды недоступна.'
                : 'Document uploads are unavailable for this command.')
            return undefined
        }
        if (input && (slice === 'intercom' || this.listFields(command, tree).has(input.arg) || !this.acceptsLinkValue(tree, input)
            || !this.dispatcher.matchLinkInputs(input.value).some(rule => rule.command === command && rule.arg === input.arg))) {
            await ctx.reply(ctx.manager.locale === 'ru'
                ? 'Эта команда больше не принимает ссылку.'
                : 'This tool no longer accepts the link.')
            return undefined
        }
        const saved = await this.readFlowSavedValues(ctx, command, tree, slice)
        const description = this.dispatcher.tryGetDeclaredCommand(command)?.description
            ?? this.dispatcher.tryGetInvokable(command)?.description
            ?? this.dispatcher.tryGetRemoteCommand(command)?.description
            ?? ''
        const policy = this.restorablePaths(command)
        const restorablePaths = new Set(Array.from(walkArgLeaves(tree))
            .filter(({ pathKey, leaf }) => leaf.displayHint !== 'telegram:document' && policy.has(pathKey))
            .map(({ pathKey }) => pathKey))
        const recent = this.activityRepo ? (await this.activityRepo.list(...activityOwner(ctx), 'run', 20)
            .catch(() => []))
            .filter(record => record.command === command && record.outcome === 'success') : []
        if (restorablePaths.size && !restored) {
            for (const { pathKey, leaf } of walkArgLeaves(tree)) {
                if (!restorablePaths.has(pathKey) || saved.has(pathKey)) continue
                const candidate = recent.flatMap(record => record.answers)
                    .find(([path, value]) => path === pathKey && acceptsFlowValue(leaf, value))
                if (candidate) saved.set(...candidate)
            }
        }
        const contract = flowContract(tree, slice)
        const durations = recent.flatMap(record => record.contract === contract && record.durationMs !== undefined
            ? [record.durationMs] : []).sort((a, b) => a - b)
        const middle = Math.floor(durations.length / 2)
        const estimate = durations.length < 3 ? undefined
            : durations.length % 2 ? durations[middle] : (durations[middle - 1] + durations[middle]) / 2
        const approvedAnswers = restored && new Map(Array.from(restored).filter(([path]) => restorablePaths.has(path)))
        return {
            ...generateTelegramForm(
                command, description, tree, saved, ctx.manager.locale === 'ru', input, approvedAnswers,
                async () => !await this.dispatcher.checkAccess(command, ctx, this.ContextType()),
                estimate,
                path => async (file, uploadContext) => {
                    if (!canUpload) throw new Error('Document uploads are unavailable')
                    if (await this.dispatcher.checkAccess(command, uploadContext, this.ContextType())) {
                        throw new Error('Command access has changed')
                    }
                    return this.inputFiles!.upload(uploadContext, command, path, file)
                },
                this.listFields(command, tree),
                async () => {
                    const quote = await this.dispatcher.quoteBatch([command], ctx, this.ContextType())
                    const item = quote?.items[0]
                    if (!item) return undefined
                    const text = item.unavailable ? 'This run is unavailable.'
                        : item.subscription ? 'Covered by your subscription.'
                        : item.covered ? `Run price: ${item.credits} credits.`
                        : `Run price: ${item.credits} credits. Open /credits to top up.`
                    return { text, covered: item.covered }
                },
            ),
            restorablePaths,
        }
    }

    private restorablePaths(command: string): Set<string> {
        const allowed = this.tgConfig?.draftFields
        return new Set(allowed && Object.hasOwn(allowed, command) ? allowed[command] : [])
    }

    private listFields(command: string, tree: Parameters<typeof walkArgLeaves>[0]): Map<string, readonly string[]> {
        const config = this.tgConfig?.listFields
        const result = new Map<string, readonly string[]>()
        if (!config || !Object.hasOwn(config, command)) return result
        const fields = config[command]
        for (const { pathKey, leaf } of walkArgLeaves(tree)) {
            if (leaf.type === 'string' && !leaf.choices.length && leaf.displayHint !== 'telegram:document'
                && Object.hasOwn(fields, pathKey)) result.set(pathKey, fields[pathKey])
        }
        return result
    }

    async openInputFile(ctx: TgContext, command: string, path: string, token: string): Promise<AsyncIterable<Buffer>> {
        if (!this.inputFiles) throw new Error('Input file storage is unavailable')
        return this.inputFiles.open(ctx, command, path, token)
    }

    private async readFlowSavedValues(ctx: TgContext, command: string, tree: Parameters<typeof walkArgLeaves>[0], slice?: string) {
        const values = new Map<string, string>()
        const repos = this.dispatcher.repos
        if (!repos || slice === 'intercom' || !this.dispatcher.isService(command)) return values
        const leaves = Array.from(walkArgLeaves(tree)).filter(({ leaf }) => leaf.persistent && leaf.displayHint !== 'telegram:document')
        if (!leaves.length) return values
        const saved = await loadSavedSources(repos, String(ctx.manager.userId), command)
        for (const { pathKey, leaf } of leaves) {
            const entry = saved.get(pathKey.startsWith('args/') && !slice ? pathKey : `args/${pathKey}`)
            if (entry && acceptsFlowValue(leaf, entry.value)) values.set(pathKey, entry.value)
        }
        return values
    }

    private defaultFlow(): TelegramGuidedFlow {
        return this.createFlow({
            home: 'home',
            screens: {
                home: {
                    text: (_answers, ctx) => this.tgConfig?.botName ?? ctx.botInfo.first_name,
                    rows: async (_answers, ctx) => {
                        const ru = ctx.manager.locale === 'ru'
                        const rows: TelegramFlowAction[][] = [
                            [{ kind: 'screen', label: ru ? 'Команды' : 'Tools', to: 'tools' }],
                            [{ kind: 'screen', label: ru ? 'Профиль' : 'Profile', to: 'profile' }],
                            [{ kind: 'command', label: ru ? 'Помощь' : 'Help', command: 'help' }],
                        ]
                        if (this.activityRepo) rows.splice(1, 0,
                            [{ kind: 'screen', label: ru ? 'История' : 'History', to: 'history' },
                             { kind: 'screen', label: ru ? 'Пресеты' : 'Presets', to: 'presets' }],
                        )
                        if (this.activityRepo) {
                            rows.push([{ kind: 'screen', to: 'popular', label: ru ? 'Популярные' : 'Popular' }])
                            const runs = await this.activityRepo.list(...activityOwner(ctx), 'run', 20)
                            const known = new Set((await this.dispatcher.commandsFor(ctx, this.ContextType()))
                                .map(entry => entry.command))
                            const repeated = new Map<string, { id: string; count: number }>()
                            for (const run of runs) {
                                if (run.outcome !== 'success' || !known.has(run.command)) continue
                                const recent = repeated.get(run.command)
                                if (recent) recent.count++
                                else repeated.set(run.command, { id: run.id, count: 1 })
                            }
                            const usuals = [...repeated].sort((a, b) => b[1].count - a[1].count).slice(0, 3)
                            rows.unshift(...usuals.map(([command, run]): TelegramFlowAction[] => [{
                                kind: 'form', command, activityId: run.id, label: ru ? `Повторить /${command}` : `Again /${command}`,
                            }]))
                        }
                        const jobs = this.dispatcher.listUserDashboards(TelegramUI.UserIdFromCtx(ctx)).filter(entry => entry.dashboard.isAttached)
                        if (jobs.length) rows.unshift([{
                            kind: 'screen', to: 'jobs', label: ru ? `Активные задачи (${jobs.length})` : `Active jobs (${jobs.length})`,
                        }])
                        return rows
                    },
                },
                tools: {
                    text: (answers, ctx) => {
                        const title = ctx.manager.locale === 'ru' ? 'Выберите команду' : 'Choose a tool'
                        const query = answers.get('tool-query')
                        return query ? `${title}\n${query}` : title
                    },
                    rows: async (answers, ctx) => {
                        const ru = ctx.manager.locale === 'ru'
                        const query = answers.get('tool-query')?.trim().toLowerCase() ?? ''
                        const section = answers.get('tool-section') || undefined
                        const { entries: commands, sections } = await this.dispatcher.commandMenuFor(ctx, this.ContextType(), {
                            query, section, locale: ctx.manager.locale, includeBuiltIns: false, exclude: ['start'],
                        })
                        const size = 8
                        const pageKey = `tool-page:${section ?? ''}:${query}`
                        const page = Math.min(Number(answers.get(pageKey) ?? 0), Math.max(0, Math.ceil(commands.length / size) - 1))
                        const rows: TelegramFlowAction[][] = commands.slice(page * size, (page + 1) * size)
                            .map(entry => [{ kind: 'form', label: entry.label, command: entry.command }])
                        const sectionPage = Math.min(Number(answers.get('section-page') ?? 0),
                            Math.max(0, Math.ceil(sections.length / size) - 1))
                        const filters: TelegramFlowAction[][] = section
                            ? [[{ kind: 'screen', to: 'tools', replace: true, label: ru ? 'Все разделы' : 'All sections', values: { 'tool-section': '' } }]]
                            : sections.slice(sectionPage * size, (sectionPage + 1) * size).map(group => [{
                                kind: 'screen', to: 'tools', replace: true, label: group.label, values: { 'tool-section': group.id },
                            }])
                        const sectionNav: TelegramFlowAction[] = []
                        if (!section && sectionPage > 0) sectionNav.push({
                            kind: 'screen', to: 'tools', replace: true,
                            label: ru ? '‹ Разделы' : '‹ Sections', values: { 'section-page': String(sectionPage - 1) },
                        })
                        if (!section && (sectionPage + 1) * size < sections.length) sectionNav.push({
                            kind: 'screen', to: 'tools', replace: true,
                            label: ru ? 'Разделы ›' : 'Sections ›', values: { 'section-page': String(sectionPage + 1) },
                        })
                        if (sectionNav.length) filters.push(sectionNav)
                        rows.unshift(...filters)
                        const navigation: TelegramFlowAction[] = []
                        if (page > 0) navigation.push({ kind: 'screen', to: 'tools', label: '‹', replace: true, values: { [pageKey]: String(page - 1) } })
                        if ((page + 1) * size < commands.length) {
                            navigation.push({ kind: 'screen', to: 'tools', label: '›', replace: true, values: { [pageKey]: String(page + 1) } })
                        }
                        if (navigation.length) rows.push(navigation)
                        rows.push([{ kind: 'screen', to: 'search', label: ru ? 'Поиск' : 'Search' }])
                        if (query) rows.push([{
                            kind: 'screen', to: 'tools', label: ru ? 'Сбросить поиск' : 'Clear search',
                            replace: true, values: { 'tool-query': '', [`tool-page:${section ?? ''}:`]: '0' },
                        }])
                        rows.push([{ kind: 'back', label: ru ? 'Назад' : 'Back' }])
                        return rows
                    },
                },
                search: {
                    text: (_answers, ctx) => ctx.manager.locale === 'ru'
                        ? 'Отправьте название или описание команды.' : 'Send a tool name or description.',
                    prompt: {
                        key: 'tool-query', mode: 'text', replace: true,
                        next: 'tools',
                        validate: (value, _answers, ctx) => value.trim() && value.length <= 100
                            ? undefined
                            : (ctx.manager.locale === 'ru' ? 'Введите до 100 символов.' : 'Enter up to 100 characters.'),
                    },
                    rows: (_answers, ctx) => [[{
                        kind: 'back', label: ctx.manager.locale === 'ru' ? 'Отмена' : 'Cancel',
                    }]],
                },
                profile: {
                    text: (_answers, ctx) => ctx.manager.locale === 'ru'
                        ? `Профиль\n${ctx.manager.name}\nЯзык · Русский`
                        : `Profile\n${ctx.manager.name}\nLanguage · English`,
                    rows: (_answers, ctx) => [
                        [{ kind: 'screen-task', name: 'language', label: ctx.manager.locale === 'ru' ? 'Switch to English' : 'Переключить на русский' }],
                        [{ kind: 'back', label: ctx.manager.locale === 'ru' ? 'Назад' : 'Back' }],
                    ],
                    tasks: {
                        language: async (_answers, ctx) => {
                            const locale = ctx.manager.locale === 'ru' ? 'en' : 'ru'
                            await this.requireRepos('Telegram profile').manager.updateById(ctx.manager.id, { locale })
                            ctx.manager.locale = locale
                        },
                    },
                },
                jobs: {
                    text: (_answers, ctx) => ctx.manager.locale === 'ru' ? 'Активные задачи' : 'Active jobs',
                    rows: (_answers, ctx) => {
                        const ru = ctx.manager.locale === 'ru'
                        const rows: TelegramFlowAction[][] = this.dispatcher.listUserDashboards(TelegramUI.UserIdFromCtx(ctx))
                            .filter(entry => entry.dashboard.isAttached).slice(-20).reverse()
                            .map(({ serviceName, dashboard }) => [{
                                kind: 'screen', to: 'job', values: { 'job-id': dashboard.runId },
                                label: `/${serviceName} · ${new Date(dashboard.startedAt).toISOString().slice(11, 19)} UTC`,
                            }])
                        rows.push([{ kind: 'back', label: ru ? 'Назад' : 'Back' }])
                        return rows
                    },
                },
                popular: {
                    text: (_answers, ctx) => ctx.manager.locale === 'ru' ? 'Популярные команды' : 'Popular tools',
                    rows: async (_answers, ctx) => {
                        const ru = ctx.manager.locale === 'ru'
                        const known = new Set((await this.dispatcher.commandsFor(ctx, this.ContextType())).map(entry => entry.command))
                        const rows: TelegramFlowAction[][] = (await this.activityRepo?.popular(activityOwner(ctx)[0], 25) ?? [])
                            .filter(entry => known.has(entry.command)).slice(0, 5)
                            .map(({ command }) => [{ kind: 'form', command, label: `/${command}` }])
                        rows.push([{ kind: 'back', label: ru ? 'Назад' : 'Back' }])
                        return rows
                    },
                },
                job: {
                    text: (_answers, ctx) => ctx.manager.locale === 'ru' ? 'Прогресс задачи' : 'Job progress',
                    rows: (_answers, ctx) => [[{
                        kind: 'screen-task', name: 'show', label: ctx.manager.locale === 'ru' ? 'Показать прогресс' : 'Show progress',
                    }], [{ kind: 'back', label: ctx.manager.locale === 'ru' ? 'Назад' : 'Back' }]],
                    tasks: {
                        show: async (answers, ctx) => {
                            const target = this.dispatcher.listUserDashboards(TelegramUI.UserIdFromCtx(ctx))
                                .find(({ dashboard }) => dashboard.isAttached && dashboard.runId === answers.get('job-id'))
                            if (target && !await this.dispatcher.checkAccess(target.serviceName, ctx, this.ContextType(), false)
                                && target.dashboard.isAttached) {
                                await target.dashboard.reattach()
                            } else {
                                await ctx.reply(ctx.manager.locale === 'ru' ? 'Задача больше недоступна.' : 'This job is no longer available.')
                            }
                            return 'jobs'
                        },
                    },
                },
                ...(this.activityRepo ? activityScreens(this.activityRepo) : {}),
            },
        })
    }

    private async runFlowCommand(
        ctx: TgContext,
        action: Extract<TelegramFlowAction, { kind: 'run' }>,
        answers: ReadonlyMap<string, string>,
        batch = false,
    ): Promise<TelegramFlowRunResult> {
        const files: InputFileUse[] = []
        let outcome: Parameters<InputFileUse['release']>[0] = 'retry'
        try {
            return await this.runFlowWithInputFiles(ctx, action, answers, files, state => { outcome = state }, batch)
        } finally {
            for (const file of files) {
                await file.release(outcome).catch(() => log.warn('Telegram input document cleanup deferred to expiry'))
            }
        }
    }

    private async runFlowWithInputFiles(
        ctx: TgContext,
        action: Extract<TelegramFlowAction, { kind: 'run' }>,
        answers: ReadonlyMap<string, string>,
        files: InputFileUse[],
        setOutcome: (outcome: Parameters<InputFileUse['release']>[0]) => void,
        batch: boolean,
    ): Promise<TelegramFlowRunResult> {
        const command = action.command
        const denied = await this.dispatcher.checkAccess(command, ctx, this.ContextType())
        if (denied) return batch ? { success: false, outputText: denied.markup?.text } : this.replyByCommandResult(ctx, denied)
        const userId = TelegramUI.UserIdFromCtx(ctx)
        const { tree, slice } = await this.descriptorCompiler.compile(command, userId, this.dispatcher, ctx)
        const leaves = new Map(Array.from(walkArgLeaves(tree), entry => [entry.pathKey, entry.leaf]))
        const listFields = this.listFields(command, tree)
        const values = new Map<string, string>()
        const inputFiles = new Map<string, FileHandle>()
        const executor = this.dispatcher.tryGetInvokable(command)
        const local = executor && isOneShot(executor.invokable)
        const ru = ctx.manager.locale === 'ru'
        const invalidValue = ru ? 'Проверьте введённое значение.' : 'Check the value you entered.'
        const missingValue = ru ? 'Заполните обязательное поле.' : 'Fill in the required field.'
        const correct = async (path: string, message: string): Promise<void | TelegramFlowCorrection> => {
            const source = action.args && Object.hasOwn(action.args, path) ? action.args[path] : undefined
            if (source && 'answer' in source) return { answerKey: source.answer, message }
            if (batch) return { answerKey: path, message }
            await ctx.reply(message)
        }
        for (const [path, source] of Object.entries(action.args ?? {})) {
            const leaf = leaves.get(path)
            if (!leaf) {
                return correct(path, ru ? 'Параметры команды изменились. Откройте /menu.' : 'The command parameters changed. Open /menu.')
            }
            const value = 'answer' in source ? answers.get(source.answer) : source.value
            if (value === undefined) continue
            if (!acceptsFlowValue(leaf, value)) {
                return correct(path, invalidValue)
            }
            if (leaf.displayHint === 'telegram:document') {
                const use = await this.inputFiles?.acquire(ctx, command, path, value)
                if (!use) {
                    return correct(path, ru ? 'Файл недоступен. Прикрепите его снова.' : 'The file is unavailable. Attach it again.')
                }
                files.push(use)
                const file = use.handle
                if (!local) {
                    inputFiles.set(slice ? `${slice}/${path}` : path, file)
                    values.set(path, file.name)
                    continue
                }
            }
            values.set(path, value)
        }
        const saved = await this.readFlowSavedValues(ctx, command, tree, slice)
        for (const [path, value] of saved) {
            if (!values.has(path)) values.set(path, value)
        }
        for (const [path, leaf] of leaves) {
            const choices = listFields.get(path)
            const value = values.get(path)
            if (choices && value !== undefined && !readListField(value, choices, leaf.required)) return correct(path, invalidValue)
            if (leaf.required && !values.get(path) && (leaf.default === undefined || leaf.displayHint === 'telegram:document')) {
                return correct(path, missingValue)
            }
        }
        for (const plugin of this.plugins) {
            if (plugin.onBeforeCommand && !await plugin.onBeforeCommand(command, `/${command}`, ctx)) return
        }
        const raw = slice
            ? new Map(Array.from(values, ([path, value]) => [`${slice}/${path}`, value]))
            : values
        const startedAt = performance.now()
        setOutcome('uncertain')
        let response = await this.dispatcher.executeCompiled(userId, {
            command, raw, proxy: new CmdArgumentProxy(values, tree),
            ...(inputFiles.size ? { inputFiles } : {}),
            ...(batch ? { showRunPanel: false } : {}),
        }, ctx, this)
        const outcome = response.uncertain ? 'uncertain' : !response.validationFailed && (response.success || response.completed)
            ? 'completed' : 'retry'
        for (const file of files.splice(0)) {
            await file.release(outcome).catch(() => log.warn('Telegram input document cleanup deferred to expiry'))
        }
        const durationMs = Math.round(performance.now() - startedAt)
        for (const plugin of this.plugins) {
            if (plugin.onAfterCommand) response = await plugin.onAfterCommand(command, response, ctx)
        }
        const failure = response.validationFailed
        if (failure) {
            const path = slice && failure.argPath.startsWith(`${slice}/`)
                ? failure.argPath.slice(slice.length + 1)
                : failure.argPath
            return correct(path, invalidValue)
        }
        let activity: { id: string; command: string } | undefined
        if (this.activityRepo) {
            const allowed = this.restorablePaths(command)
            const id = crypto.randomUUID()
            try {
                await this.activityRepo.recordRun(...activityOwner(ctx), {
                    id, command, kind: 'run', createdAt: Date.now(),
                    outcome: response.success ? 'success' : 'failed',
                    contract: flowContract(tree, slice), durationMs,
                    answers: Array.from(values).filter(([path, value]) => allowed.has(path) && value.length <= 2048
                        && leaves.get(path)?.displayHint !== 'telegram:document'),
                })
                if (!response.uncertain) activity = { id, command }
            } catch {
                log.warn('Telegram could not save the run history')
            }
        }
        const outputText = response.markup?.text
        if (batch) return { success: response.success, activity, outputText }
        if (response.success && activity && outputText && chunkForTelegram(outputText).length === 1) {
            return { success: true, activity, outputText }
        }
        try {
            await this.replyByCommandResult(ctx, response)
            return { success: response.success, activity }
        } catch {
            log.warn('Telegram could not deliver the run result')
            const text = response.markup?.text
            return { success: response.success, activity, undeliveredText: text && text.length <= 16_384 ? text : undefined }
        }
    }

    setAuthGate(gate: IAuthGate<TgContext, TgContext>): this {
        this.authGate = gate
        return this
    }

    private requireAuthGate(callerName: string) {
        return this.requireSlice(this.authGate, callerName, 'authGate')
    }

    readonly federationRequires: UIFederationRequires = {
        // Telegram account and draft storage belongs to the hub.
        // Node commands declare their own storage dependencies.
        essential: [],
        supported: [],
    }

    readonly namespace = 'telegram' as const
    readonly schema = z.object({
        botToken: z.string().min(1),
        botName: z.string().min(1).default('CmdHub'),
        welcomeBanner: TelegramWelcomeBannerSchema.optional(),
        billingBatchMode: z.enum(['full', 'partial']).default('full'),
        starsReconcileIntervalMs: z.number().int().min(0).max(86_400_000)
            .refine(interval => interval === 0 || interval >= 30_000).default(60_000),
        starsPackages: z.record(z.string().regex(/^[A-Za-z0-9_-]{1,36}$/), z.object({ stars: z.number().int().positive().safe(), credits: z.number().int().positive().safe() })).default({}),
        draftFields: z.record(z.array(z.string())).default({}),
        listFields: z.record(z.record(z.array(z.string().trim().min(1)).min(1)
            .refine(values => new Set(values).size === values.length, 'List choices must be unique'))).default({}),
    })

    private tgConfig: z.infer<TelegramUI['schema']> | null = null

    public requireTgConfig(callerName: string): z.infer<TelegramUI['schema']> {
        return this.requireSlice(this.tgConfig, callerName, 'tgConfig')
    }

    /** Parameterless form is preferred; the back-compat constructor lets you
     *  bootstrap without CmdHubApp by passing token + dispatcher. */
    constructor(
        botToken?: string,
        dispatcher?: CmdDispatcher<TgContext>,
        telegramOptions?: { testEnv?: boolean },
    ) {
        super()
        if (botToken) {
            this.bot = new telegraf.Telegraf<TgContext>(botToken, { handlerTimeout: TELEGRAF_HANDLER_TIMEOUT_MS, telegram: telegramOptions })
        }
        if (dispatcher) {
            this.dispatcher = dispatcher
        }
    }

    async onAppAttach(app: AppLike): Promise<void> {
        const cfg = readConfigSlice(app, this)
        this.tgConfig = cfg
        this.billingLedger = app.get(CAP_BillingLedger)
        this.systemConfigRepo = app.get(CAP_SystemConfigRepo)
        const draftRepo = app.get(CAP_GuidedDraftRepo)
        if (typeof draftRepo?.load === 'function') this.draftRepo = draftRepo
        const activityRepo = app.get(CAP_GuidedActivityRepo)
        if (typeof activityRepo?.recordRun === 'function') this.activityRepo = activityRepo
        const fileBackend = app.get(CAP_FileBackend)
        const agent = app.get(CAP_HttpAgent) as Agent | undefined
        if (typeof fileBackend?.writeInput === 'function') {
            this.inputFiles = new TelegramInputFiles(fileBackend, agent)
        }
        // Register Telegram-HTML renderers for every framework builtin so
        // text/markdown/code/list/kv/link arrive as styled HTML rather
        // than the framework's plain-text fallback. Replaces the
        // `text`/`code` defaults seeded at useUI() time.
        if (app instanceof CmdHubApp) {
            registerTelegramRenderers(app.uiMessageRegistryFor(this))
        }
        if (!this.bot) {
            // If a ProxyMiddleware published an HTTP agent, route api.telegram.org through it.
            const tgOpts: Partial<telegraf.Telegraf.Options<TgContext>> = {
                handlerTimeout: TELEGRAF_HANDLER_TIMEOUT_MS,
                ...(agent ? { telegram: { agent } } : {}),
            }
            this.bot = new telegraf.Telegraf<TgContext>(cfg.botToken, tgOpts)
        }
        if (!this.dispatcher) {
            this.dispatcher = new CmdDispatcher<TgContext>()
        }
        const repos = this.attachReposFromApp(app)
        this.historyRecorder = new HistoryRecorder(repos)
        if (!this.authGate) {
            this.authGate = new TelegramAuthGate()
        }
        this.publisher = new CommandPublisher<TgContext>(
            this.dispatcher,
            undefined,
            TELEGRAM_COMMAND_CONSTRAINTS,
        )
        // Plugins register their commands while the dispatcher is still mutable.
        await this.dispatcherSetupPlugins()
        // Must finish before CmdHubApp's per-UI capability validator runs.
        if (!this.dispatcher.isInitialized()) {
            this.dispatcher.done()
        }
        this.registerTelegramCommands()
    }

    max_message_width() {
        return 72
    }

    private async telegramRecipient(userId: string | number): Promise<string | number> {
        if (!managerIdFromPrincipal(String(userId))) return userId
        const manager = await this.resolveManagerByLookup(userId)
        const recipient = manager?.identities[0]?.externalId
        if (!recipient) throw new Error('Telegram identity is unavailable')
        return recipient
    }

    protected async sendMessageImpl(user_id: string, message: string, mk_opts?: IMarkupOption[], options?: MessageOptions): Promise<string> {
        const recipient = await this.telegramRecipient(user_id)
        const extra: Partial<ExtraReplyMessage> = {}
        if (mk_opts) {
            extra.reply_markup = { inline_keyboard: this.createCommonKeyboard(mk_opts) }
        }
        if (options?.parseMode) {
            extra.parse_mode = options.parseMode
        }
        // Telegram hard-limits 4096 chars/message. Split overlong messages;
        // markup + parse mode ride the LAST chunk so subsequent edits
        // (which target the returned id) update the part with buttons.
        const chunks = chunkForTelegram(message)
        let lastId = ''
        for (let i = 0; i < chunks.length; i++) {
            const isLast = i === chunks.length - 1
            const chunkExtra = isLast ? extra : (options?.parseMode ? { parse_mode: options.parseMode } : {})
            const sent = await this.deliver(recipient, () => this.bot.telegram.sendMessage(
                recipient,
                chunks[i],
                Object.keys(chunkExtra).length > 0 ? chunkExtra : undefined,
            ))
            this.guidedFlow?.observeMessage(Number(recipient), sent.message_id)
            lastId = String(sent.message_id)
        }
        return lastId
    }

    protected async editMessageImpl(user_id: string, message_id: string, message: string, mk_opts?: IMarkupOption[], options?: MessageOptions): Promise<void> {
        const extra: Partial<ExtraEditMessageText> = {}
        if (mk_opts) {
            extra.reply_markup = { inline_keyboard: this.createCommonKeyboard(mk_opts) }
        }
        if (options?.parseMode) {
            extra.parse_mode = options.parseMode
        }
        const recipient = await this.telegramRecipient(user_id)
        await this.editChat(recipient, () => this.bot.telegram.editMessageText(
            recipient, Number(message_id), undefined, message, Object.keys(extra).length > 0 ? extra : undefined,
        ))
    }

    private async deliver<T>(chat: string | number, work: () => Promise<T>): Promise<T> {
        const key = String(chat)
        if (this.unreachable.has(key)) throw new Error('Telegram chat is unreachable')
        try {
            return await work()
        } catch (error) {
            if (telegramFailure(error)?.error_code === 403) this.unreachable.add(key)
            throw error
        }
    }

    private async editChat(chat: string | number, work: () => Promise<unknown>): Promise<void> {
        await this.edits.edit(chat, () => this.deliver(chat, work))
    }

    protected async deleteMessageImpl(user_id: string, message_id: string): Promise<void> {
        await this.bot.telegram.deleteMessage(await this.telegramRecipient(user_id), Number(message_id))
    }

    /** Deliver a file emitted by a node-side service. Buffers bytes from
     *  the hub-side `IFileBackend` (capped at the Telegram document limit
     *  to avoid OOM on accidental huge handles) and sends as a document
     *  with the original filename. */
    async onFile(userId: string, handle: FileHandle, bytes: AsyncIterable<Buffer>, delivery?: FileDeliveryContext): Promise<void> {
        const recipient = await this.telegramRecipient(userId)
        try {
            await this.sendFile(recipient, handle, bytes)
        } catch (error) {
            if (!delivery || this.unreachable.has(String(recipient))) throw error
            const now = Date.now()
            for (const [id, retry] of this.fileRetries) {
                if (retry.expires <= now) this.fileRetries.delete(id)
            }
            if (this.fileRetries.size >= 256) throw error
            const token = crypto.randomUUID()
            const message = await this.deliver(recipient, () => this.bot.telegram.sendMessage(recipient,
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
            await this.bot.telegram.sendMessage(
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
                await this.bot.telegram.sendMessage(
                    recipient,
                    `${UiUnicodeSymbols.error} File "${handle.name}" exceeded Telegram's 50MB document limit during read; not delivered.`,
                )
                return
            }
            chunks.push(chunk)
        }
        const sent = await this.deliver(recipient, () => this.bot.telegram.sendDocument(recipient, {
            source: Buffer.concat(chunks),
            filename: handle.name,
        }))
        this.guidedFlow?.observeMessage(Number(recipient), sent.message_id)
    }

    /** Fire-and-forget wrapper for slow `bot.action`/`bot.command` handlers.
     *  Telegraf wraps every middleware in `p-timeout(handlerTimeout)`. Slow
     *  work that returns a promise to that wrapper (a scrape kickoff, a
     *  dashboard render with Mongo round-trips) trips the timeout and the
     *  user sees "Promise timed out after Nms".
     *
     *  This helper takes a callback-button context, ACKs Telegram's spinner
     *  immediately so the UI snaps, then runs the slow work fully detached.
     *  Errors during the detached work post a reply directly (they can't
     *  bubble to `bot.catch` because the middleware has already returned).
     *
     *  Use only for handlers where the work is *kicking off* something async
     *  (a scrape that posts updates back via separate sends). Handlers that
     *  must reply before returning belong in the synchronous form. */
    private dispatchAsync(label: string, ctx: any, work: () => Promise<void>): void {
        // ACK the callback spinner so Telegram clears the loading state
        // within its 10s SLA. Failure to ACK is logged but not fatal.
        if (typeof ctx.answerCbQuery === 'function') {
            ctx.answerCbQuery().catch(() => {
                log.warn(`tg.${label}: could not acknowledge callback`)
            })
        }
        // Detach the work so the middleware returns immediately, releasing
        // Telegraf's `p-timeout` clock. Errors are posted to the user via a
        // direct `ctx.reply` call (also caught so the error path can't itself
        // throw and crash the whole node).
        void (async () => {
            try {
                await work()
            } catch (error) {
                const reference = reportUnexpectedError(`Telegram ${label}`, error)
                await ctx.reply(`${UiUnicodeSymbols.error} Could not complete the action. Reference ${reference}.`)
                    .catch(() => log.warn('Telegram could not send the error reply'))
            }
        })()
    }

    /** Override the BaseUI default with Telegram's chat-scoped delete (each
     *  history entry carries its `chatId`, which Telegram needs). Also drops
     *  the lifecycle-tracked messages and per-user dashboards. */
    async wipeUserMessages(userId: string): Promise<{ deleted: number; failed: number }> {
        const repos = this.requireRepos('wipeUserMessages')
        const manager = await this.resolveManagerByLookup(userId)
        if (!manager) return { deleted: 0, failed: 0 }
        const handle = await repos.manager.handleById(manager.id)
        if (!handle) return { deleted: 0, failed: 0 }

        const history = await handle.getMessagesHistory()
        let deleted = 0
        let failed = 0
        for (const msg of history) {
            if (!msg.messageId) continue
            try {
                await this.bot.telegram.deleteMessage(msg.chatId, msg.messageId)
                deleted++
            } catch {
                failed++
            }
            try { await handle.deleteMessage(msg.messageId) } catch { /* best-effort */ }
        }
        await this.lifecycle.cleanupAll(userId)
        return { deleted, failed }
    }

    private setCommandHandler(commands: IUICommandProcessed[]) {
        commands.forEach(cmd => {
            log.info(`-- Assigning command: "${chalk.bold(cmd.command)}"`)
            this.bot.command(cmd.command, async (ctx) => {
                await this.handleInput(cmd.command, ctx.text, ctx)
            })
        })
    }

    private async setupActions() {
        this.bot.action(/^file_retry:([a-f0-9-]+)$/, async ctx => {
            const token = ctx.match[1]
            const retry = this.fileRetries.get(token)
            if (!retry || retry.expires <= Date.now() || ctx.chat?.type !== 'private'
                || retry.userId !== TelegramUI.UserIdFromCtx(ctx) || retry.messageId !== ctx.callbackQuery.message?.message_id) {
                await ctx.answerCbQuery('This delivery is unavailable.')
                return
            }
            if (retry.busy) {
                await ctx.answerCbQuery()
                return
            }
            retry.busy = true
            this.dispatchAsync('file delivery', ctx, async () => {
                try {
                    if (await this.dispatcher.checkAccess(retry.delivery.command, ctx as unknown as TgContext, this.ContextType(), false)) {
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
        this.bot.action(RegExp('dashboard_*'), (ctx) => {
            this.dispatchAsync('dashboard', ctx, async () => {
                const action = String(ctx.match.input.slice('msg_bonder_'.length))
                const res = await this.dispatcher.handleCommand(action, action, ctx as any, this)
                await this.replyByCommandResult(ctx as any, res)
                await ctx.deleteMessage()
            })
        })

        this.bot.action(RegExp("calibrate_*"), async (ctx) => {
            const width = parseInt(ctx.match.input.slice("calibrate_".length))
            if (!isNaN(width)) {
                const result = await handleCalibrationCallback(this.requireRepos('calibrate').manager, ctx.manager.userId, width)
                await ctx.answerCbQuery(result)
                await ctx.deleteMessage()
            }
        })

        this.bot.action(RegExp("svc_dash_*"), (ctx) => {
            // svc_dash_* is the per-service dashboard interaction path. The
            // ACK happens inside dispatchAsync; the dashboards' callback may
            // re-render the panel which can be slow on cold-start.
            this.dispatchAsync('svc_dash', ctx, async () => {
                const action = ctx.match.input.slice("svc_dash_".length)
                const userId = TelegramUI.UserIdFromCtx(ctx)
                const messageId = ctx.callbackQuery.message?.message_id
                if (ctx.chat?.type !== 'private' || messageId === undefined) return
                const target = this.dispatcher.listUserDashboards(userId)
                    .find(({ dashboard }) => dashboard.ownsActiveMessage(String(messageId)))
                if (target && !await this.dispatcher.checkAccess(target.serviceName, ctx, this.ContextType(), false)
                    && target.dashboard.ownsActiveMessage(String(messageId))) {
                    await target.dashboard.handleCallback(action)
                }
            })
        })

        this.bot.action(RegExp("builder_*"), (ctx) => {
            // builder_* fires the scraper start path, which on cold-start can
            // run the full LLM-agent setup + dashboard render. That's the
            // handler the user reported timing out at 90s.
            this.dispatchAsync('builder', ctx, async () => {
                const action = String(ctx.match.input.slice("builder_".length))
                const res = await this.dispatcher.handleCommand(action, action, ctx as any, this)
                await this.replyByCommandResult(ctx as any, res)
            })
        })

        // Plugin actions
        for (const p of this.plugins) {
            const tp = p as ITelegramPlugin
            if (tp.setupActions) {
                tp.setupActions(this.bot)
            }
        }
    }

    private setByTextCmdHandler() {
        this.bot.on('message', async (ctx, next) => {
            const firstWord = ctx.text?.split(" ")[0]
            const fullText = ctx.text ? ctx.text : ""
            const asCommand = firstWord?.slice(1) ?? ""
            const isCommandAlike = firstWord && firstWord.startsWith("/")

            // Track user input messages for cleanup. Commands aren't tracked
            // because they produce a result the user keeps.
            const userId = TelegramUI.UserIdFromCtx(ctx)
            const userMsgId = ctx.message?.message_id
            if (ctx.chat.type === 'private' && userMsgId) {
                const isOnBuild = this.dispatcher.CommandBuilder.isUserOnBuild(userId)
                if (isOnBuild) {
                    this.lifecycle.track(userId, String(userMsgId), 'builder')
                } else if (!isCommandAlike) {
                    this.lifecycle.track(userId, String(userMsgId), 'system')
                }
            }

            await this.handleInput(isCommandAlike ? asCommand : fullText, fullText, ctx as TgContext)

            if (next) {
                return await next()
            }
        })
    }

    private async setupCommands() {
        if (this.isInitialized()) {
            throw new Error("TelegemUI::init() already inited")
        }
        if (!this.dispatcher.isInitialized()) {
            throw new Error("TelegemUI::init() command handler not inited")
        }

        const commands = this.publisher.listAndVerify()
        log.info(`Commands verified ${chalk.green("successfully")}. Total commands: ${chalk.bold(commands.length)}`)

        this.setCommandHandler(commands)
        this.setByTextCmdHandler()

        for (const p of this.plugins) {
            const tp = p as ITelegramPlugin
            if (tp.setupCommands) {
                tp.setupCommands(this.bot)
            }
        }

        await this.publishCommands(commands)

        this.setInitialized()
    }

    /** Re-pushes the merged command list when a node attaches/detaches. */
    async onFederationChange(): Promise<void> {
        if (!this.bot || !this.dispatcher.isInitialized() || !this.publisher) return
        let commands
        try {
            commands = this.publisher.listAndVerify()
        } catch (e) {
            log.warn(`onFederationChange: refusing to push invalid command list: ${(e as Error)?.message ?? e}`)
            return
        }
        try {
            await this.publishCommands(commands)
            log.info(`onFederationChange: refreshed Telegram command list (${commands.length} commands)`)
        } catch (e) {
            log.warn(`onFederationChange: setMyCommands failed: ${(e as Error)?.message ?? e}`)
        }
    }

    private async setupAuth() {
        const gate = this.requireAuthGate('setupAuth')
        this.bot.use(async (ctx, next) => {
            const identity = await gate.identify(ctx)
            const repo = this.requireRepos('setupAuth').manager
            const id = identity && telegramExternalId(identity.userIdLookup)
            let manager = id ? await repo.findByTelegramId(id) : null
            const command = ctx.text?.split(/\s+/, 1)[0]?.toLowerCase()
            const isStart = command === '/start' || command === `/start@${ctx.botInfo.username.toLowerCase()}`
            if (id && !manager?.accountId && manager?.status !== 'banned'
                && isStart && ctx.chat?.type === 'private' && ctx.from) {
                manager = await repo.signupWithTelegram({
                    externalId: id,
                    name: [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' '),
                    locale: ctx.from.language_code?.split('-')[0] === 'ru' ? 'ru' : 'en',
                })
            }
            if (manager?.status === 'banned') {
                if (ctx.callbackQuery) await ctx.answerCbQuery('This account is banned.')
                else await ctx.reply('This account is banned.')
                return
            }
            if (!manager?.accountId) {
                await gate.challenge(ctx, this)
                return
            }
            ctx.type = 'telegram'
            ctx.manager = manager
            if (ctx.chat?.type === 'private') this.unreachable.delete(String(ctx.chat.id))
            return next()
        })
    }

    private async setupHistorySave() {
        const recorder = this.historyRecorder
        this.bot.on('message', async (ctx, next) => {
            if (ctx.manager) {
                await recorder.appendForManager(ctx.manager.id, fromTgContext(ctx as TgContext))
            } else if (ctx.message.from.is_bot) {
                // chat.id used as numeric userId — bot-as-manager convention.
                await recorder.appendForUserIdLookup(ctx.chat.id, {
                    chatId: ctx.chat.id,
                    userId: ctx.chat.id,
                    messageId: ctx.message?.message_id,
                    text: ctx.text ?? "",
                    timestamp: ctx.message?.date ? ctx.message.date : undefined,
                })
            }
            return await next()
        })

        this.bot.on('edited_message', async (ctx, next) => {
            if (ctx.manager) {
                const message = ctx.editedMessage
                await recorder.appendForManager(ctx.manager.id, {
                    chatId: message.chat.id,
                    userId: message.from.id,
                    messageId: message.message_id,
                    // Private edits may refer to guided replies that bypassed
                    // history when originally submitted.
                    text: message.chat.type !== 'private' && 'text' in message ? message.text : '',
                })
            }
            if (next) return await next()
        })
    }

    private async resolveBillingAccount(telegramId: string) {
        const manager = await this.requireRepos('Telegram billing').manager.findByTelegramId(telegramId)
        return manager?.accountId ? { accountId: accountPrincipalKey(manager), active: manager.status === 'active' } : undefined
    }

    private async setup() {
        if (this.billingLedger) {
            setupTelegramBilling(this.bot, this.billingLedger, this.tgConfig?.starsPackages ?? {},
                telegramId => this.resolveBillingAccount(telegramId))
        }
        await this.setupAuth()

        // Plugin middleware (after auth, before history/commands)
        for (const p of this.plugins) {
            const tp = p as ITelegramPlugin
            if (tp.setupMiddleware) {
                tp.setupMiddleware(this.bot)
            }
        }

        const custom = this.customFlow
        const flow = this.guidedFlow ??= custom ? this.createFlow({
            ...custom,
            screens: custom.includeActivityScreens && this.activityRepo
                ? { ...activityScreens(this.activityRepo), ...custom.screens }
                : custom.screens,
        }) : this.defaultFlow()
        this.bot.use(async (ctx, next) => {
            const callback = ctx.callbackQuery
            if (ctx.chat?.type === 'private' && callback?.message) {
                flow.observeMessage(ctx.chat.id, callback.message.message_id)
            }
            if (callback && 'data' in callback && callback.data.startsWith(FLOW_CALLBACK_PREFIX)) {
                await flow.callback(ctx, callback.data)
                return
            }
            if (ctx.chat?.type === 'private' && ctx.text && /^\/(?:start|menu|help)(?:@\w+)?(?:\s|$)/i.test(ctx.text)) {
                await this.refreshPrivateCommands(ctx)
            }
            if (!ctx.message || !await flow.message(ctx)) return next()
        })
        await this.setupHistorySave()
        await this.setupCommands()
        await this.setupActions()

        // Plugin lifecycle init
        await this.initPlugins()
    }

    private readonly menuCommand = { command: 'menu', description: 'Open the main menu' }

    localHelpCommands(ctx: TgContext) {
        return ctx.chat?.type === 'private' ? [this.menuCommand] : []
    }

    private orderSlashCommands(commands: readonly { command: string; description: string }[], privateChat = false) {
        const start = commands.find(entry => entry.command === 'start')
        return [
            ...(start ? [start] : []),
            ...(privateChat ? [this.menuCommand] : []),
            ...commands.filter(entry => entry.command !== 'start' && (!privateChat || entry.command !== 'menu')),
        ].slice(0, 100)
    }

    private async publishCommands(commands: IUICommandProcessed[]): Promise<void> {
        const defaults = commands.filter(command => !this.dispatcher.isAdministrativeCommand(command.command)
            && (command.roles?.includes('user') ?? true))
        await this.bot.telegram.setMyCommands(this.orderSlashCommands(defaults))
        await this.bot.telegram.setMyCommands(this.orderSlashCommands(defaults, true), { scope: { type: 'all_private_chats' } })
    }

    private async refreshPrivateCommands(ctx: TgContext): Promise<void> {
        const chatId = ctx.chat!.id
        try {
            const allowed = new Set((await this.dispatcher.commandsFor(ctx, this.ContextType())).map(entry => entry.command))
            const commands = this.publisher.listAndVerify()
                .filter(entry => allowed.has(entry.command))
                .map(({ command, description }) => ({ command, description }))
            const privateCommands = this.orderSlashCommands(commands, true)
            const key = JSON.stringify(privateCommands)
            if (this.chatCommandLists.get(chatId) === key) return
            await ctx.telegram.setMyCommands(privateCommands, { scope: { type: 'chat', chat_id: chatId } })
            if (this.chatCommandLists.size >= 1000) this.chatCommandLists.clear()
            this.chatCommandLists.set(chatId, key)
        } catch {
            log.warn('Telegram could not refresh the private slash-command list')
        }
    }

    async run() {
        await this.setup()

        if (!super.isInitialized()) {
            throw new Error("TelegemUI::run() not inited")
        }

        if (this.isActive) {
            throw new Error("TelegemUI::run() already running")
        }

        const repos = this.requireRepos('run')
        try {
            log.info("Starting Telegram-bot service...")
            const banner = this.tgConfig?.welcomeBanner
            if (banner) {
                await syncTelegramWelcomeBanner(this.bot.telegram, banner).catch(() => {
                    log.warn('Telegram could not sync the welcome banner')
                })
            }
            this.bot.launch(() => {
                log.info("Telegram-bot service launched!")
            })
            for (const manager of await repos.manager.list()) {
                const telegramId = manager.identities[0]?.externalId
                if (!telegramId || !manager.useGreeting || manager.status === 'banned') continue
                try {
                    await this.notifyManagers(accountPrincipalKey(manager), `${UiUnicodeSymbols.info} Service now online`)
                } catch (e: unknown) {
                    const message = (e as Error)?.message ?? String(e)
                    log.warn(`Failed to send startup greeting to manager ${manager.id}: ${message}`)
                }
            }
            log.info("** Telegram-bot service started")
        } catch(e) {
            throw new Error("TelegemUI::run() " + e)
        }

        const self = this
        this.bot.catch(async function(error, ctx) {
            const reference = reportUnexpectedError('Telegram update handling', error)
            const errorText = ctx.manager?.locale === 'ru'
                ? `Не удалось обработать сообщение. Код ошибки ${reference}.`
                : `Could not handle that update. Reference ${reference}.`
            void ctx.reply(errorText).then(sent => {
                if (ctx.manager) self.lifecycle.track(TelegramUI.UserIdFromCtx(ctx), String(sent.message_id), 'system')
            }).catch(() => log.warn('tg.bot.catch: could not send error reply'))
        })

        // Restore and cleanup messages from previous session
        await this.lifecycle.restoreAndCleanup()

        this.isActive = true
        const interval = this.tgConfig?.starsReconcileIntervalMs
        if (interval && this.billingLedger && this.systemConfigRepo) {
            this.stopStarsReconciliation = startStarsReconciliation(
                this.bot, this.billingLedger, this.systemConfigRepo, telegramId => this.resolveBillingAccount(telegramId), interval,
            )
        }
    }

    async terminate() {
        if (!this.isRunning()) {
            throw new Error("TelegemUI::terminate() not running")
        }

        this.isActive = false

        await this.stopStarsReconciliation?.()
        this.stopStarsReconciliation = undefined

        // Persist pending deletes for next startup
        await this.lifecycle.persistAll()
        const repos = this.requireRepos('terminate')
        await repos.manager.setAllOffline()
        const managers = await repos.manager.list()
        for (const manager of managers) {
            const telegramId = manager.identities[0]?.externalId
            if (!telegramId || !manager.useGreeting || manager.status === 'banned') continue
            try {
                await this.notifyManagers(accountPrincipalKey(manager), `${UiUnicodeSymbols.info} Service going offline`)
            } catch (e: any) {
                log.warn(`Failed to send shutdown greeting to manager ${manager.userId}: ${e.message ?? e}`)
            }
        }
        await this.terminatePlugins()
        await this.dispatcher.stopAllServices()
        this.bot.stop()
        log.info("** Telegram ui stopped")
    }

    // Append builtin telegram command to command handler

    private registerTelegramCommands() {
        const commands = TelegramUI_BuiltIns.map(toRegister)
        commands.forEach(command => this.dispatcher.unBoundRegister(command))
        return commands
    }

    // VV UTILITY VV

    /**
     * Send a message through the bot API with lifecycle tracking.
     * Use this instead of direct ctx.reply() for tracked message sends.
     */
    async trackedSend(userId: string | number, text: string, type: MessageType = 'system'): Promise<string> {
        // Returns the LAST chunk's id; every chunk is tracked so wipe/cleanup
        // deletes the whole thing.
        const recipient = await this.telegramRecipient(userId)
        const chunks = chunkForTelegram(text)
        let lastId = ''
        for (const chunk of chunks) {
            const sent = await this.bot.telegram.sendMessage(recipient, chunk)
            this.guidedFlow?.observeMessage(Number(recipient), sent.message_id)
            lastId = String(sent.message_id)
            this.lifecycle.track(String(userId), lastId, type)
        }
        return lastId
    }

    private async notifyManagers(id: string|number, msg: string, stiker?: string) {
        await this.trackedSend(id, msg, 'system')
        if (stiker) {
            try {
                await this.bot.telegram.sendSticker(await this.telegramRecipient(id), stiker)
            } catch (e: any) {
                log.debug(`Failed to send sticker to ${id}: ${e.message ?? e}`)
            }
        }
    }

    private createCommonKeyboard(btns: IMarkupOption[], perLine = 3): InlineKeyboardButton[][] {
        return layoutCommonKeyboard(btns, perLine, m => telegraf.Markup.button.callback(m.text, m.data))
    }

    private createCommandBuilderKeyboard(markup: IBaseMarkup, perLine = 3): InlineKeyboardButton.CallbackButton[][] {
        return layoutBuilderKeyboard(markup, perLine, (m, kind) =>
            kind === 'aux'
                ? telegraf.Markup.button.callback(`${UiUnicodeSymbols.gear} ${m.text}`, 'builder_' + m.data)
                : telegraf.Markup.button.callback(m.text, 'builder_' + m.data),
        )
    }

    private async replyByCommandResult(ctx: TgContext, response: IHandleResult) {
        log.trace(`replyByCommandResult buttons: ${JSON.stringify(response.markup?.buttons?.map(b => ({text: b.text, type: b.type, data: b.data})))}`)
        const layout = response.markup ? this.createCommandBuilderKeyboard(response.markup) : []
        log.trace(`replyByCommandResult layout rows: ${layout.length}, buttons per row: ${layout.map(r => r.length)}`)
        const hasButtons = layout.some(row => row.length > 0)
        let keyboard = telegraf.Markup.inlineKeyboard(layout)
        const sendText = response.markup?.text
        const userId = TelegramUI.UserIdFromCtx(ctx)

        const msgType = response.messageType ?? (hasButtons ? 'builder' : 'result')

        // Delete previous builder messages before sending new builder message
        if (msgType === 'builder') {
            await this.lifecycle.cleanupByType(userId, 'builder')
        }

        if (sendText && sendText.length) {
            // Telegram hard-limits messages at 4096 chars; long replies (e.g.
            // dashboards or full args echoes for nested branches) get split.
            // Inline keyboard rides on the LAST chunk so users see buttons at
            // the bottom; lifecycle tracks every chunk so cleanup deletes the
            // whole reply, not just its tail.
            const chunks = chunkForTelegram(sendText)
            for (let i = 0; i < chunks.length; i++) {
                const isLast = i === chunks.length - 1
                const sent = await ctx.reply(
                    chunks[i],
                    isLast && hasButtons ? keyboard : undefined,
                )
                if (ctx.chat) this.guidedFlow?.observeMessage(ctx.chat.id, sent.message_id)
                this.lifecycle.track(userId, String(sent.message_id), msgType)
            }
        } else {
            log.debug(`Command "NOT IMPLEMENTED" "${userId}" has no text to send`)
        }
    }

    private async handleInput(input: string, userText: string, ctx: TgContext) {
        // Plugin command interceptors
        for (const p of this.plugins) {
            if (p.onBeforeCommand) {
                const allowed = await p.onBeforeCommand(input, userText, ctx)
                if (!allowed) return
            }
        }

        try {
            let response = await this.dispatcher.handleCommand(input, userText, ctx, this)

            // Plugin post-command interceptors
            for (const p of this.plugins) {
                if (p.onAfterCommand) {
                    response = await p.onAfterCommand(input, response, ctx)
                }
            }

            await this.replyByCommandResult(ctx, response)
        } catch (error) {
            const reference = reportUnexpectedError('Telegram command reply', error)
            const sent = await ctx.reply(`Could not complete the command. Reference ${reference}.`)
            this.lifecycle.track(TelegramUI.UserIdFromCtx(ctx), String(sent.message_id), 'system')
        }
    }

    // VV Specials VV

    ContextType(): string {
        return 'telegram'
    }

    public lock(lockManager: LockManager): boolean {
        return typeof lockManager.createLockFile(
            crypto.hash("sha256", this.requireTgConfig('lock').botToken)
        ) === 'string'
    }

    public unlock(lockManager: LockManager): boolean {
        return lockManager.deleteLockFile(
            LockManager.createLockFileName(
                crypto.hash("sha256", this.requireTgConfig('unlock').botToken)
            )
        )
    }

    isRunning(): boolean {
        return this.isActive
    }

    consolePrintCommands(): void {
        let cmdString = ''
        for (const cmd of this.dispatcher.toUICommands()) {
            cmdString += ` -- ${cmd.command} - ${cmd.description}\n`
        }
        log.info(cmdString)
    }

}
