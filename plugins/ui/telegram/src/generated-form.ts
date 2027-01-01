import { walkArgLeaves, type ArgLeaf, type ArgTree } from '@cmd-hub/common'
import type { TelegramFlowAction, TelegramFlowPrompt, TelegramFlowScreen, TelegramGeneratedForm } from './guided-flow'
import type { TgContext } from './types/context'
import { readListField } from './list-field'

export function acceptsFlowValue(leaf: ArgLeaf, value: string): boolean {
    if (leaf.choices.length && !leaf.choices.includes(value)) return false
    if (leaf.type === 'number' && (!value.trim() || !Number.isFinite(Number(value)))) return false
    if (leaf.type === 'bool' && value !== 'true' && value !== 'false') return false
    return !leaf.validator || leaf.validator(value) === true
}

export const GENERATED_REVIEW = 'generated:review'
const PAGE_SIZE = 8
type Answers = ReadonlyMap<string, string>

function shorten(value: string, limit: number): string {
    const units = Array.from(value.replace(/\s+/g, ' '))
    return units.length <= limit ? units.join('') : units.slice(0, limit - 1).join('') + '…'
}

export function generateTelegramForm(
    command: string,
    description: string,
    tree: ArgTree,
    saved: ReadonlyMap<string, string>,
    ru: boolean,
    input?: { arg: string; value: string },
    restored?: ReadonlyMap<string, string>,
    availability?: () => Promise<boolean>,
    estimateMs?: number,
    documentPrompt?: (path: string) => TelegramFlowPrompt['document'],
    listFields?: ReadonlyMap<string, readonly string[]>,
    funding?: () => Promise<{ text: string; covered: boolean } | undefined>,
    validation?: {
        slice?: string
        check(ctx: TgContext, values: Answers, documents: string[], signal: AbortSignal): Promise<string[] | undefined>
    },
): TelegramGeneratedForm {
    const fields = Array.from(walkArgLeaves(tree), ({ path, pathKey, leaf }, index) => {
        const label = path.map(part => part.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ')).join(' › ')
        const choices = listFields?.get(pathKey)
        const valid = (value: string) => acceptsFlowValue(leaf, value)
            && (!choices || readListField(value, choices, leaf.required) !== undefined)
        return { id: `generated:field:${index}`, pathKey, leaf, choices, valid, label: shorten(label || command, 45) }
    })
    const screens = new Map<string, TelegramFlowScreen>()
    const initial = new Map<string, string>()
    const needsCorrection = new Set<string>()
    const review = GENERATED_REVIEW
    const title = shorten(description || `/${command}`, 140)
    const back = ru ? 'Назад' : 'Back'
    const settings = ru ? 'Настройки' : 'Settings'

    for (const { pathKey, leaf, valid } of fields) {
        if (leaf.displayHint === 'telegram:document') continue
        const stored = input?.arg === pathKey ? input.value : saved.get(pathKey)
        if (stored?.trim() && valid(stored)) initial.set(pathKey, stored)
        else if (leaf.default?.trim() && valid(leaf.default)) initial.set(pathKey, leaf.default)
    }

    const recovered = new Map(initial)
    for (const { pathKey, leaf, valid } of fields) {
        if (leaf.displayHint === 'telegram:document') continue
        const value = restored?.get(pathKey)
        if (value === undefined) continue
        if (value.trim() && valid(value)) {
            recovered.set(pathKey, value)
        } else {
            recovered.delete(pathKey)
            needsCorrection.add(pathKey)
        }
    }
    const entry = (answers: Answers) =>
        fields.find(({ pathKey, leaf }) =>
            (leaf.required || needsCorrection.has(pathKey)) && !answers.get(pathKey)?.trim(),
        )?.id ?? review

    for (const { id, pathKey, label, leaf, choices: list, valid } of fields) {
        const name = label.charAt(0).toUpperCase() + label.slice(1)
        const heading = ru ? `Параметр · ${name}` : `Parameter · ${name}`
        const describe = (instruction: string) => [shorten(leaf.description, 250).trim(), instruction]
            .filter(Boolean).join('\n\n')
        if (list) {
            screens.set(id, {
                heading,
                text: describe(ru ? 'Выберите варианты и нажмите «Готово».' : 'Select options, then tap Done.'),
                prompt: {
                    key: pathKey, mode: 'multi-select', next: entry, selection: { choices: list, required: leaf.required },
                    validate: value => valid(value) ? undefined : (ru ? 'Проверьте выбранные значения.' : 'Check the selected values.'),
                },
                rows: [[{ kind: 'back', label: back }]],
            })
            continue
        }
        const document = leaf.displayHint === 'telegram:document'
        const choices = document ? [] : leaf.choices.length ? Array.from(leaf.choices) : leaf.type === 'bool' ? ['true', 'false'] : []
        const suggestion = initial.get(pathKey)
        const options = choices.length ? choices : suggestion === undefined ? [] : [suggestion]
        const pageCount = Math.max(1, Math.ceil(options.length / PAGE_SIZE))
        const pageId = (page: number) => page ? `${id}:${page}` : id
        const prompt = {
            key: pathKey,
            mode: document ? 'document' as const
                : choices.length ? 'choice' as const : options.length ? 'suggestions' as const : 'text' as const,
            next: entry,
            document: document ? documentPrompt?.(pathKey) : undefined,
            validate: (value: string) => value.trim() && acceptsFlowValue(leaf, value)
                ? undefined
                : (ru ? 'Проверьте введённое значение.' : 'Check the value you entered.'),
            picker: leaf.type === 'string' && !choices.length
                ? (leaf.displayHint === 'telegram:contact' ? 'contact' as const
                    : leaf.displayHint === 'telegram:location' ? 'location' as const
                        : leaf.displayHint === 'telegram:chat' ? 'chat' as const : undefined)
                : undefined,
        }
        const choose = ru ? 'Нажмите кнопку с нужным вариантом.' : 'Tap the option you want.'
        const instruction = document
            ? (ru ? 'Прикрепите документ до 20 МБ.' : 'Attach a document up to 20 MB.')
            : choices.length ? choose
                : prompt.picker
                    ? (ru ? 'Воспользуйтесь кнопкой на клавиатуре или отправьте значение сообщением.'
                        : 'Use the keyboard button or send the value as a message.')
                    : options.length
                        ? (ru ? 'Выберите предложенное значение или отправьте своё сообщением.'
                            : 'Tap the suggested value or send your own as a message.')
                        : (ru ? 'Введите значение и отправьте его сообщением.' : 'Type the value and send it as a message.')
        const answerButton = (value: string): TelegramFlowAction => ({
            kind: 'answer',
            label: leaf.type === 'bool' && ru ? (value === 'true' ? 'Да' : 'Нет') : shorten(value, 55),
            value,
        })
        if (choices.length > 12) {
            const search = `${id}:search`
            const results = `${id}:results`
            const queryKey = `flow-search:${pathKey}`
            const pageKey = `flow-page:${pathKey}`
            const matching = (answers: Answers) =>
                choices.filter(choice => choice.toLowerCase().includes(answers.get(queryKey)?.trim().toLowerCase() ?? ''))
            screens.set(search, {
                heading,
                text: describe(ru ? 'Отправьте часть названия варианта.' : 'Send part of the option name.'),
                prompt: { key: queryKey, mode: 'text', next: results, validate: value =>
                    value.trim() && value.length <= 100 ? undefined : (ru ? 'Введите до 100 символов.' : 'Enter up to 100 characters.') },
                rows: [[{ kind: 'back', label: back }]],
            })
            screens.set(results, {
                heading,
                text: answers => describe(matching(answers).length ? choose
                    : (ru ? 'Варианты не найдены. Нажмите «Показать все».' : 'No matching options. Tap Show all.')),
                prompt,
                rows: answers => {
                    const matches = matching(answers)
                    const page = Math.min(Number(answers.get(pageKey) ?? 0), Math.max(0, Math.ceil(matches.length / PAGE_SIZE) - 1))
                    const rows = matches.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map(value => [answerButton(value)])
                    const buttons: TelegramFlowAction[] = []
                    if (page > 0) buttons.push({ kind: 'screen', to: results, label: '‹', replace: true, values: { [pageKey]: String(page - 1) } })
                    if ((page + 1) * PAGE_SIZE < matches.length) {
                        buttons.push({ kind: 'screen', to: results, label: '›', replace: true, values: { [pageKey]: String(page + 1) } })
                    }
                    if (buttons.length) rows.push(buttons)
                    rows.push([{ kind: 'screen', label: ru ? 'Показать все' : 'Show all', to: id, replace: true }])
                    return rows
                },
            })
        }
        for (let page = 0; page < pageCount; page++) {
            const rows: TelegramFlowAction[][] = options.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)
                .map(value => [answerButton(value)])
            const navigation: TelegramFlowAction[] = []
            if (page > 0) navigation.push({ kind: 'screen', label: '‹', to: pageId(page - 1) })
            if (page + 1 < pageCount) navigation.push({ kind: 'screen', label: '›', to: pageId(page + 1) })
            if (navigation.length) rows.push(navigation)
            if (choices.length > 12) rows.push([{
                kind: 'screen', label: ru ? 'Поиск вариантов' : 'Search options',
                to: `${id}:search`, values: { [`flow-page:${pathKey}`]: '0' },
            }])
            rows.push([{ kind: 'back', label: back }])
            screens.set(pageId(page), {
                heading,
                text: describe(instruction),
                rows,
                prompt,
            })
        }
    }

    const args = Object.fromEntries(fields.map(({ pathKey }) => [pathKey, { answer: pathKey }]))
    const submission = {
        kind: 'run' as const, label: ru ? 'Запустить' : 'Run', command, args,
    }
    const fieldButton = (field: typeof fields[number], answers: Answers): TelegramFlowAction => {
        const value = answers.get(field.pathKey)
        const display = field.choices && value !== undefined
            ? readListField(value, field.choices, false)?.join(', ') || (ru ? 'Пусто' : 'Empty')
            : value
        return {
            kind: 'screen', to: field.id,
            label: display === undefined ? field.label : `${field.label} · ${field.leaf.displayHint === 'telegram:document'
                ? (ru ? 'Файл прикреплён' : 'File attached') : shorten(display, 36)}`,
        }
    }
    const settingsId = (page: number) => `generated:settings:${page}`
    const pageCount = Math.ceil(fields.length / PAGE_SIZE)
    for (let page = 0; page < pageCount; page++) {
        screens.set(settingsId(page), {
            text: `${settings}\n${title}`,
            rows: answers => {
                const rows = fields.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map(field => [fieldButton(field, answers)])
                const navigation: TelegramFlowAction[] = []
                if (page > 0) navigation.push({ kind: 'screen', label: '‹', to: settingsId(page - 1) })
                if (page + 1 < pageCount) navigation.push({ kind: 'screen', label: '›', to: settingsId(page + 1) })
                if (navigation.length) rows.push(navigation)
                rows.push([{ kind: 'screen', label: back, to: review }])
                return rows
            },
        })
    }

    screens.set(review, {
        text: async () => [
            title,
            ru ? 'Проверьте параметры перед запуском.' : 'Review your settings before running.',
            estimateMs && estimateMs >= 1000
                ? (ru ? `Обычно около ${Math.round(estimateMs / 1000)} с.` : `Usually about ${Math.round(estimateMs / 1000)} s.`)
                : undefined,
            (await funding?.())?.text,
        ].filter(Boolean).join('\n'),
        rows: async answers => {
            const rows: TelegramFlowAction[][] = fields
                .filter(({ pathKey, leaf }) => pathKey === input?.arg || leaf.required || answers.get(pathKey) !== initial.get(pathKey))
                .slice(0, PAGE_SIZE)
                .map(field => [fieldButton(field, answers)])
            if (fields.length) rows.push([{ kind: 'screen', label: settings, to: settingsId(0) }])
            const price = await funding?.()
            if (price && !price.covered) rows.push([{
                kind: 'screen', to: review, replace: true, label: ru ? 'Обновить расчёт' : 'Refresh quote',
            }])
            else if (!availability || await availability()) rows.push([submission])
            else rows.push([{
                kind: 'screen', to: review, replace: true,
                label: ru ? 'Команда недоступна · обновить' : 'Tool unavailable · refresh',
            }])
            rows.push([{ kind: 'leave-form', label: back }])
            return rows
        },
    })
    const preflight: TelegramGeneratedForm['preflight'] = validation && (async (ctx, answers, signal) => {
        const values = new Map<string, string>()
        const documents: string[] = []
        const labels = new Map<string, string>()
        for (const { pathKey, leaf, label } of fields) {
            const value = answers.get(pathKey)
            if (value === undefined) continue
            const path = validation.slice ? `${validation.slice}/${pathKey}` : pathKey
            if (leaf.displayHint === 'telegram:document') documents.push(path)
            else {
                values.set(path, value)
                labels.set(path, label)
            }
        }
        if (!values.size) return []
        const invalid = new Set(await validation.check(ctx, values, documents, signal))
        return Array.from(labels).filter(([path]) => invalid.has(path)).map(([, label]) => label)
    })
    return { command, screens, answers: recovered, entry, submission, preflight, ready: answers => entry(answers) === review }
}
