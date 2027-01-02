import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { BaseCommandService, CmdArg, CmdOneShot, CmdService, CmdServiceData, GlobalServiceArgs, GlobalServiceIntercom } from '@cmd-hub/common'
import { changeReport, compareSales, comparisonCsv, CsvInputError, readCsv, readSales, readSalesCsv, readSampleSales, scenario } from './analysis'

class ReportInput extends GlobalServiceArgs {
    @CmdArg({ description: 'Загрузите CSV или оставьте поле пустым, чтобы взять выгрузку магазина «Север».', displayHint: 'telegram:document' })
    document?: string

    @CmdArg({ description: 'В каком разрезе сравнить месяцы.', choices: ['Каналы', 'Категории'], default: 'Каналы' })
    breakdown?: string

    @CmdArg({ description: 'Сортировка для файлов с двумя колонками category,amount.', choices: ['Category', 'Total'] })
    order?: string
}

class ReportIntercom extends GlobalServiceIntercom {}
type ReportData = CmdServiceData<ReportInput, ReportIntercom>

function summarize(lines: string[], order: string) {
    const groups = new Map<string, { category: string; count: number; total: number }>()
    for (const [index, line] of lines.entries()) {
        const match = /^([\p{L}\p{N}][\p{L}\p{N} _-]{0,59}),(\d{1,9})$/u.exec(line)
        if (!match) throw new CsvInputError(`Line ${index + 2} needs a category and a non-negative integer amount.`)
        const [, category, amount] = match
        const group = groups.get(category) ?? { category, count: 0, total: 0 }
        group.count++
        group.total += Number(amount)
        groups.set(category, group)
    }
    const rows = [...groups.values()].sort((a, b) => {
        const byName = a.category.localeCompare(b.category)
        return order === 'Total' ? b.total - a.total || byName : byName
    })
    return { rows, count: lines.length, total: rows.reduce((sum, row) => sum + row.total, 0) }
}

export const reportPreview = CmdOneShot({
    name: 'report_preview',
    description: 'Почему у магазина «Север» упал результат',
    compatibilityId: 'cmd-hub.example.report-preview',
    version: '1.0.0',
    async invokable(ctx) {
        const report = compareSales(readSalesCsv(await readSampleSales()), 'channel')
        ctx.emit({ kind: 'message', text: changeReport(report).join('\n') })
    },
})

class CompareInput {
    @CmdArg({ required: true, description: 'Загрузите CSV с продажами минимум за два месяца.', displayHint: 'telegram:document' })
    document!: string

    @CmdArg({ description: 'В каком разрезе сравнить месяцы.', choices: ['Каналы', 'Категории'], default: 'Каналы' })
    breakdown?: string

    @CmdArg({ description: 'На сколько процентов сократить возвраты сверх прежней доли.', choices: ['25', '50', '75'], default: '50' })
    reduction?: string
}

export const compareReport = CmdOneShot<Record<string, string>>({
    name: 'report_compare',
    description: 'Где выросли возвраты в вашей выгрузке',
    compatibilityId: 'cmd-hub.example.report-compare',
    version: '1.0.0',
    argsClass: CompareInput,
    async invokable(ctx) {
        const document = ctx.inputFiles?.get('document')
        if (!document) {
            ctx.emit({ kind: 'error', text: 'Приложите CSV с продажами.' })
            return
        }
        try {
            const rows = readSalesCsv(document.data)
            const channels = compareSales(rows, 'channel')
            const report = ctx.args.breakdown === 'Категории' ? compareSales(rows, 'category') : channels
            const reduction = Number(ctx.args.reduction ?? '50')
            ctx.emit({ kind: 'message', text: [...changeReport(report), '', ...scenario(channels, reduction)].join('\n') })
        } catch (error) {
            if (!(error instanceof CsvInputError)) throw error
            ctx.emit({ kind: 'error', text: error.message })
        }
    },
})

class ScenarioInput {
    @CmdArg({ required: true, description: 'На сколько процентов сократить избыточные возвраты.', choices: ['25', '50', '75'] })
    reduction!: string
}

export const reportScenario = CmdOneShot<Record<string, string>>({
    name: 'report_scenario',
    description: 'Оценить эффект снижения возвратов на примере магазина «Север»',
    compatibilityId: 'cmd-hub.example.report-scenario',
    version: '1.0.0',
    argsClass: ScenarioInput,
    async invokable(ctx) {
        const report = compareSales(readSalesCsv(await readSampleSales()), 'channel')
        ctx.emit({ kind: 'message', text: scenario(report, Number(ctx.args.reduction)).join('\n') })
    },
})

function exportReport(input: Uint8Array, args: ReportInput): { name: string; content: string; summary: string } {
    const { columns, lines } = readCsv(input)
    if (columns === 'category,amount') {
        const report = summarize(lines, args.order ?? 'Total')
        const csv = ['category,count,total', ...report.rows.map(row => `${row.category},${row.count},${row.total}`)]
        return {
            name: 'report.csv',
            content: csv.join('\n') + '\n',
            summary: `${report.count} transactions · ${report.rows.length} categories · ${report.total} total`,
        }
    }
    if (columns !== 'period,channel,category,orders,revenue,refunds') {
        throw new CsvInputError('Используйте формат продаж period,channel,category,orders,revenue,refunds или формат category,amount.')
    }
    const report = compareSales(readSales(lines), args.breakdown === 'Категории' ? 'category' : 'channel')
    return {
        name: `sales-${report.previous}_${report.latest}.csv`,
        content: comparisonCsv(report),
        summary: changeReport(report).slice(0, 6).join('\n'),
    }
}

@CmdService({
    name: 'report_export',
    description: 'Скачать сравнение продаж в CSV',
    compatibilityId: 'cmd-hub.example.report-export',
    version: '1.0.0',
    args: ReportInput,
    intercom: ReportIntercom,
})
export class ReportExport extends BaseCommandService<ReportData> {
    private cancelled = false

    constructor(userId: string, input: Partial<ReportData>, command: string) {
        super(userId, new CmdServiceData(new ReportInput(), new ReportIntercom()), input, command)
    }

    clone(userId: string, input: Partial<ReportData> = {}) {
        return new ReportExport(userId, input, this.name)
    }

    async receiveMsg(action: string): Promise<void> {
        if (action === 'stop') await this.terminate()
    }

    protected async terminateWrapper(): Promise<void> {
        this.cancelled = true
    }

    protected async runWrapper(): Promise<void> {
        this.emit('progress', 'CSV report', 0, 3)
        const document = this.getInputFile('document')
        const input = document?.data ?? await readSampleSales()
        let report: ReturnType<typeof exportReport>
        try {
            report = exportReport(input, this.data.args)
        } catch (error) {
            if (!(error instanceof CsvInputError)) throw error
            this.sendToError(error.message)
            return
        }
        if (this.cancelled) return
        this.emit('progress', 'CSV report', 1, 3)
        const directory = await mkdtemp(path.join(tmpdir(), 'cmdhub-report-'))
        try {
            const localPath = path.join(directory, report.name)
            await writeFile(localPath, report.content)
            if (this.cancelled) return
            this.emit('progress', 'CSV report', 2, 3)
            await this.sendFile({ localPath, mime: 'text/csv' })
            if (this.cancelled) return
            this.emit('progress', 'CSV report', 3, 3)
            this.sendToWorld(report.summary)
        } finally {
            await rm(directory, { recursive: true, force: true })
        }
    }
}

export const reportCommands = [reportPreview, compareReport, reportScenario, ReportExport] as const
