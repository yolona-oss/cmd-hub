import { randomUUID } from 'node:crypto'
import type { GuidedActivity, IGuidedActivityRepo } from '@cmd-hub/common'
import type { TelegramFlowAction, TelegramFlowScreen } from './guided-flow'
import type { TgContext } from './types/context'

const ACTIVITY_ID = 'activity-id'
const PRESET_NAME = 'preset-name'

export function activityOwner(ctx: TgContext): [scope: string, accountId: string] {
    return [`telegram:${ctx.botInfo.id}`, ctx.manager.accountId!]
}

function language(ctx: TgContext, en: string, ru: string): string {
    return ctx.manager.locale === 'ru' ? ru : en
}

function back(ctx: TgContext): TelegramFlowAction {
    return { kind: 'back', label: language(ctx, 'Back', 'Назад') }
}

export function activityScreens(repo: IGuidedActivityRepo): Record<string, TelegramFlowScreen> {
    async function selected(answers: ReadonlyMap<string, string>, ctx: TgContext) {
        const id = answers.get(ACTIVITY_ID)
        return id ? repo.find(...activityOwner(ctx), id) : null
    }

    function list(kind: GuidedActivity['kind']): TelegramFlowScreen {
        return {
            text: (_answers, ctx) => kind === 'run'
                ? language(ctx, 'Recent runs', 'Последние запуски')
                : language(ctx, 'Presets', 'Пресеты'),
            rows: async (_answers, ctx) => {
                const records = await repo.list(...activityOwner(ctx), kind, 20)
                const rows: TelegramFlowAction[][] = records.map(record => [{
                    kind: 'screen', to: 'activity-details',
                    label: record.name ?? `${record.outcome === 'success' ? '✓' : '×'} /${record.command} · ${new Date(record.createdAt).toISOString().slice(0, 16).replace('T', ' ')}`,
                    values: { [ACTIVITY_ID]: record.id },
                }])
                if (kind === 'run' && rows.length) rows.push([{
                    kind: 'screen', to: 'history-clear', label: language(ctx, 'Clear history', 'Очистить историю'),
                }])
                rows.push([back(ctx)])
                return rows
            },
        }
    }

    return {
        history: list('run'),
        presets: list('preset'),
        'activity-details': {
            text: async (answers, ctx) => {
                const record = await selected(answers, ctx)
                return record ? [record.name, `/${record.command}`].filter(Boolean).join('\n')
                    : language(ctx, 'This entry is unavailable.', 'Эта запись недоступна.')
            },
            rows: async (answers, ctx) => {
                const record = await selected(answers, ctx)
                const rows: TelegramFlowAction[][] = []
                if (record) {
                    rows.push([{
                        kind: 'form', command: record.command, activityId: record.id,
                        label: record.kind === 'run' ? language(ctx, 'Run again', 'Повторить') : language(ctx, 'Open form', 'Открыть форму'),
                    }])
                    rows.push(record.kind === 'run'
                        ? [{ kind: 'screen', to: 'preset-name', label: language(ctx, 'Save preset', 'Сохранить пресет') }]
                        : [
                            { kind: 'screen', to: 'preset-name', label: language(ctx, 'Rename', 'Переименовать') },
                            { kind: 'screen', to: 'preset-delete', label: language(ctx, 'Delete', 'Удалить') },
                        ])
                }
                rows.push([back(ctx)])
                return rows
            },
        },
        'preset-name': {
            text: (_answers, ctx) => language(ctx, 'Send a name for this preset.', 'Отправьте название пресета.'),
            prompt: {
                key: PRESET_NAME, mode: 'text', next: 'preset-confirm',
                validate: (value, _answers, ctx) => value.trim() && value.length <= 40
                    ? undefined : language(ctx, 'Use 1–40 characters.', 'Введите от 1 до 40 символов.'),
            },
            rows: (_answers, ctx) => [[back(ctx)]],
        },
        'preset-confirm': {
            text: (answers, ctx) => [language(ctx, 'Save this preset?', 'Сохранить пресет?'), answers.get(PRESET_NAME)].join('\n'),
            rows: (_answers, ctx) => [[{ kind: 'screen-task', name: 'save', label: language(ctx, 'Save preset', 'Сохранить пресет') }], [back(ctx)]],
            tasks: {
                save: async (answers, ctx) => {
                    const source = await selected(answers, ctx)
                    const name = answers.get(PRESET_NAME)?.trim()
                    if (!source || !name) return 'history'
                    if (source.kind === 'preset') {
                        if (await repo.renamePreset(...activityOwner(ctx), source.id, name)) return 'presets'
                        await ctx.reply(language(ctx, 'That name is already in use.', 'Такое название уже занято.'))
                        return 'preset-name'
                    }
                    const created = await repo.createPreset(...activityOwner(ctx), {
                        id: randomUUID(), kind: 'preset', command: source.command,
                        answers: source.answers, createdAt: Date.now(), name,
                    })
                    return created ? 'presets' : 'preset-replace'
                },
            },
        },
        'preset-replace': {
            text: (answers, ctx) => [
                language(ctx, 'Replace the preset with this name?', 'Заменить пресет с этим названием?'),
                answers.get(PRESET_NAME),
            ].join('\n'),
            rows: (_answers, ctx) => [
                [{ kind: 'screen-task', name: 'replace', label: language(ctx, 'Replace preset', 'Заменить пресет') }],
                [{ kind: 'screen', to: 'preset-name', label: language(ctx, 'Choose another name', 'Другое название') }],
                [back(ctx)],
            ],
            tasks: {
                replace: async (answers, ctx) => {
                    const source = await selected(answers, ctx)
                    const name = answers.get(PRESET_NAME)?.trim()
                    if (!source || source.kind !== 'run' || !name) return 'history'
                    if (await repo.replacePreset(...activityOwner(ctx), name, source)) return 'presets'
                    await ctx.reply(language(ctx, 'That preset has changed. Choose a name again.', 'Пресет изменился. Выберите название заново.'))
                    return 'preset-name'
                },
            },
        },
        'preset-delete': {
            text: (_answers, ctx) => language(ctx, 'Delete this preset?', 'Удалить этот пресет?'),
            rows: (_answers, ctx) => [[{ kind: 'screen-task', name: 'delete', label: language(ctx, 'Delete', 'Удалить') }], [back(ctx)]],
            tasks: {
                delete: async (answers, ctx) => {
                    const source = await selected(answers, ctx)
                    if (source?.kind === 'preset') await repo.removePreset(...activityOwner(ctx), source.id)
                    return 'presets'
                },
            },
        },
        'history-clear': {
            text: (_answers, ctx) => language(ctx, 'Clear your run history?', 'Очистить историю запусков?'),
            rows: (_answers, ctx) => [[{ kind: 'screen-task', name: 'clear', label: language(ctx, 'Clear history', 'Очистить историю') }], [back(ctx)]],
            tasks: {
                clear: async (_answers, ctx) => {
                    await repo.clearRuns(...activityOwner(ctx))
                    return 'history'
                },
            },
        },
    }
}
