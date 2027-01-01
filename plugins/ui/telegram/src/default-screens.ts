import { accountPrincipalKey, type IGuidedActivityRepo } from '@cmd-hub/common'
import type { CmdDispatcher } from '@cmd-hub/core'
import { activityOwner, activityScreens } from './activity-screens'
import type { TelegramFlowAction, TelegramFlowConfig } from './guided-flow'
import type { TgContext } from './types'

interface DefaultScreenOptions {
    dispatcher: Pick<CmdDispatcher<TgContext>, 'commandsFor' | 'commandMenuFor' | 'listUserDashboards' | 'checkAccess'>
    activityRepo?: IGuidedActivityRepo
    botName?: string
    saveLocale(managerId: string, locale: 'ru' | 'en'): Promise<void>
}

export function defaultScreens({ dispatcher, activityRepo, botName, saveLocale }: DefaultScreenOptions): TelegramFlowConfig['screens'] {
    return {
        home: {
            text: (_answers, ctx) => botName ?? ctx.botInfo.first_name,
            rows: async (_answers, ctx) => {
                const ru = ctx.manager.locale === 'ru'
                const rows: TelegramFlowAction[][] = [
                    [{ kind: 'screen', label: ru ? 'Команды' : 'Tools', to: 'tools' }],
                    [{ kind: 'screen', label: ru ? 'Профиль' : 'Profile', to: 'profile' }],
                    [{ kind: 'command', label: ru ? 'Помощь' : 'Help', command: 'help' }],
                ]
                if (activityRepo) rows.splice(1, 0,
                    [{ kind: 'screen', label: ru ? 'История' : 'History', to: 'history' },
                     { kind: 'screen', label: ru ? 'Пресеты' : 'Presets', to: 'presets' }],
                )
                if (activityRepo) {
                    rows.push([{ kind: 'screen', to: 'popular', label: ru ? 'Популярные' : 'Popular' }])
                    const runs = await activityRepo.list(...activityOwner(ctx), 'run', 20)
                    const known = new Set((await dispatcher.commandsFor(ctx, 'telegram'))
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
                const jobs = dispatcher.listUserDashboards(accountPrincipalKey(ctx.manager)).filter(entry => entry.dashboard.isAttached)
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
                const { entries: commands, sections } = await dispatcher.commandMenuFor(ctx, 'telegram', {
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
                    await saveLocale(ctx.manager.id, locale)
                    ctx.manager.locale = locale
                },
            },
        },
        jobs: {
            text: (_answers, ctx) => ctx.manager.locale === 'ru' ? 'Активные задачи' : 'Active jobs',
            rows: (_answers, ctx) => {
                const ru = ctx.manager.locale === 'ru'
                const rows: TelegramFlowAction[][] = dispatcher.listUserDashboards(accountPrincipalKey(ctx.manager))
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
                const known = new Set((await dispatcher.commandsFor(ctx, 'telegram')).map(entry => entry.command))
                const rows: TelegramFlowAction[][] = (await activityRepo?.popular(activityOwner(ctx)[0], 25) ?? [])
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
                    const target = dispatcher.listUserDashboards(accountPrincipalKey(ctx.manager))
                        .find(({ dashboard }) => dashboard.isAttached && dashboard.runId === answers.get('job-id'))
                    if (target && !await dispatcher.checkAccess(target.serviceName, ctx, 'telegram', false)
                        && target.dashboard.isAttached) {
                        await target.dashboard.reattach()
                    } else {
                        await ctx.reply(ctx.manager.locale === 'ru' ? 'Задача больше недоступна.' : 'This job is no longer available.')
                    }
                    return 'jobs'
                },
            },
        },
        ...(activityRepo ? activityScreens(activityRepo) : {}),
    }
}
