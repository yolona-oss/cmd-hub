import { readFile } from 'node:fs/promises'
import path from 'node:path'

const header = 'period,channel,category,orders,revenue,refunds'
const label = /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,59}$/u
const integer = /^\d{1,9}$/
const period = /^\d{4}-(0[1-9]|1[0-2])$/
const maxInputBytes = 1024 * 1024

type Sales = { orders: number; revenue: number; refunds: number }
type SalesRow = Sales & { period: string; channel: string; category: string }
type Dimension = 'channel' | 'category'
type Change = { name: string; before: Sales; after: Sales }

export class CsvInputError extends Error {}

export async function readSampleSales(): Promise<Buffer> {
    return readFile(path.resolve(__dirname, '../../../../fixtures/store.csv'))
}

export function readCsv(input: Uint8Array): { columns: string; lines: string[] } {
    if (input.byteLength > maxInputBytes) throw new CsvInputError('Загрузите CSV размером до 1 МиБ.')
    let text: string
    try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(input)
    } catch {
        throw new CsvInputError('Сохраните файл в кодировке UTF-8.')
    }
    const [columns, ...lines] = text.trim().split(/\r?\n/)
    if (!lines.length) throw new CsvInputError('В CSV нужна хотя бы одна строка данных.')
    return { columns, lines }
}

export function readSales(lines: string[]): SalesRow[] {
    return lines.map((line, index) => {
        const [month, channel, category, orders, revenue, refunds, extra] = line.split(',')
        if (extra !== undefined || !period.test(month) || !label.test(channel) || !label.test(category)
            || ![orders, revenue, refunds].every(value => integer.test(value))) {
            throw new CsvInputError(`Строка ${index + 2}. Ожидаю месяц ГГГГ-ММ, канал, категорию и три целых неотрицательных числа.`)
        }
        return { period: month, channel, category, orders: Number(orders), revenue: Number(revenue), refunds: Number(refunds) }
    })
}

export function readSalesCsv(input: Uint8Array) {
    const { columns, lines } = readCsv(input)
    if (columns !== header) throw new CsvInputError(`Заголовок должен быть ${header}.`)
    return readSales(lines)
}

function emptyTotals(): Sales {
    return { orders: 0, revenue: 0, refunds: 0 }
}

function add(target: Sales, row: Sales): void {
    target.orders += row.orders
    target.revenue += row.revenue
    target.refunds += row.refunds
}

export function net(sales: Sales): number {
    return sales.revenue - sales.refunds
}

function netChange(group: Change): number {
    return net(group.after) - net(group.before)
}

export function compareSales(rows: SalesRow[], dimension: Dimension) {
    const [latest, previous] = [...new Set(rows.map(row => row.period))].sort().reverse()
    if (!previous) throw new CsvInputError('Для сравнения добавьте данные минимум за два месяца.')
    const before = emptyTotals()
    const after = emptyTotals()
    const groups = new Map<string, Change>()
    for (const row of rows) {
        if (row.period !== latest && row.period !== previous) continue
        const current = row.period === latest
        add(current ? after : before, row)
        const name = row[dimension]
        const group = groups.get(name) ?? { name, before: emptyTotals(), after: emptyTotals() }
        add(current ? group.after : group.before, row)
        groups.set(name, group)
    }
    return { latest, previous, before, after, groups: [...groups.values()].sort((a, b) => netChange(a) - netChange(b) || a.name.localeCompare(b.name, 'ru')) }
}

export type SalesComparison = ReturnType<typeof compareSales>

const number = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })
const delta = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1, signDisplay: 'exceptZero' })

export function changeReport(report: SalesComparison): string[] {
    const { previous, latest, before, after, groups } = report
    const metrics = [
        ['Заказы', before.orders, after.orders],
        ['Выручка', before.revenue, after.revenue],
        ['Возвраты', before.refunds, after.refunds],
        ['После возвратов', net(before), net(after)],
    ] as const
    const breakdown = groups.slice(0, 6).map(group => {
        const refundChange = group.after.refunds - group.before.refunds
        return `${group.name}: ${delta.format(netChange(group))} после возвратов · возвраты ${delta.format(refundChange)}`
    })
    const largestDrop = groups[0]
    return [
        `Продажи · ${previous} → ${latest}`,
        '',
        ...metrics.map(([name, first, last]) => `${name}: ${number.format(first)} → ${number.format(last)} (${delta.format(last - first)})`),
        '',
        'Вклад в изменение результата',
        ...breakdown,
        ...(groups.length > breakdown.length ? [`Других групп: ${groups.length - breakdown.length}`] : []),
        ...(largestDrop && netChange(largestDrop) < 0
            ? ['', `Начните с «${largestDrop.name}»: здесь самое большое снижение результата после возвратов.`]
            : []),
    ]
}

export function scenario(report: SalesComparison, reduction: number): string[] {
    const target = report.groups
        .filter(group => group.before.revenue > 0 && group.after.revenue > 0)
        .map(group => ({
            group,
            excess: group.after.refunds - group.after.revenue * group.before.refunds / group.before.revenue,
        }))
        .reduce<{ group: Change; excess: number } | undefined>((top, candidate) =>
            candidate.excess > (top?.excess ?? 0) ? candidate : top, undefined)
    if (!target) return ['В сравнимых каналах нет возвратов сверх уровня предыдущего месяца.']
    const recovered = Math.round(target.excess * reduction / 100)
    return [
        `Что будет, если сократить лишние возвраты на ${reduction}%`,
        '',
        `Канал: ${target.group.name}`,
        `Возвраты сверх прежней доли при текущей выручке: ${number.format(Math.round(target.excess))}`,
        `Оценка экономии: ${number.format(recovered)}`,
        `После возвратов: ${number.format(net(report.after))} → ${number.format(net(report.after) + recovered)}`,
        '',
        'В расчёте выручка и остальные каналы остаются прежними.',
    ]
}

export function comparisonCsv(report: SalesComparison): string {
    return [
        'group,previous_period,current_period,previous_orders,current_orders,previous_revenue,current_revenue,previous_refunds,current_refunds,previous_net,current_net,net_change',
        ...report.groups.map(({ name, before, after }) => [name, report.previous, report.latest,
            before.orders, after.orders, before.revenue, after.revenue, before.refunds, after.refunds,
            net(before), net(after), net(after) - net(before)].join(',')),
    ].join('\n') + '\n'
}
