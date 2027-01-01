import { CmdArg } from '@cmd-hub/common'
import type { SettlementRate } from '../operator-settlement'
import type { AdminCommands } from '../operator-tools'

class PeriodArgs {
    @CmdArg({ description: 'UTC date within the period, YYYY-MM-DD', required: true, position: 1 })
    day!: string

    @CmdArg({ description: 'Rates as comma-separated CUR=numerator/denominator ratios in minor units', position: 2 })
    rates?: string

    @CmdArg({ description: 'Verified provider fees as comma-separated CUR=minorUnits', position: 3 })
    fees?: string
}

class StatementArgs {
    @CmdArg({ description: 'Approve a statement or record an already-sent manual payout', required: true, position: 1, choices: ['approve', 'record-paid'] })
    operation!: string

    @CmdArg({ description: 'Operator manager ID', required: true, position: 2 })
    operator!: string

    @CmdArg({ description: 'Statement period start date or manual payment reference', required: true, position: 3 })
    reference!: string

    @CmdArg({ description: 'Currency for a manual payout', position: 4 })
    currency?: string
}

export function registerSettlementCommands({ dispatcher, authorized, deps, stage }: AdminCommands): void {
    dispatcher.registerAdministrative({
        command: { command: 'admin_period', description: 'Preview an operator settlement period', args: PeriodArgs },
        invokable: async (args, ctx, ui) => {
            if (!await authorized(ctx, ui.ContextType())) return
            if (ui.ContextType() === 'telegram' && (ctx as { chat?: { type?: string } }).chat?.type !== 'private') return
            const settlements = deps().statements
            if (!settlements) return
            const day = args.getOrThrow('day')
            const date = new Date(`${day}T00:00:00Z`)
            const rates = new Map<string, SettlementRate>()
            const fees = new Map<string, bigint>()
            try {
                if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || date.toISOString().slice(0, 10) !== day) throw new Error('Invalid UTC date')
                for (const entry of (args.get('rates') ?? '').split(',').filter(Boolean)) {
                    const match = /^([A-Z][A-Z0-9]{2,9})=([1-9]\d{0,15})\/([1-9]\d{0,15})$/.exec(entry.trim())
                    if (!match || rates.has(match[1])) throw new Error('Invalid or duplicate rate')
                    rates.set(match[1], { numerator: BigInt(match[2]), denominator: BigInt(match[3]) })
                }
                for (const entry of (args.get('fees') ?? '').split(',').filter(Boolean)) {
                    const match = /^([A-Z][A-Z0-9]{2,9})=(\d{1,16})$/.exec(entry.trim())
                    if (!match || fees.has(match[1])) throw new Error('Invalid or duplicate provider fee')
                    fees.set(match[1], BigInt(match[2]))
                }
                const period = await settlements.preview(date, rates, fees)
                const code = stage({ oper: 'close-period', target: period.id, actor: ctx.manager.id, ui: ui.ContextType(), period })
                await ctx.reply([
                    `${period.id} through ${period.endsAt.toISOString().slice(0, 10)} (exclusive UTC)`,
                    `Net ${period.netMinorUnits} · pool ${period.poolMinorUnits} · unassigned ${period.undistributedMinorUnits} (${period.currency} minor units)`,
                    `${period.allocations.length} draft statements`,
                    `Confirm with /admin_confirm ${code}`,
                ].join('\n'))
            } catch (error) {
                if (!(error instanceof RangeError) && !(error instanceof Error && /^(Invalid UTC date|Invalid or duplicate|The settlement period)/.test(error.message))) throw error
                await ctx.reply(error instanceof Error ? error.message : 'Settlement quote is unavailable.')
            }
        },
    })
    dispatcher.registerAdministrative({
        command: { command: 'admin_statements', description: 'View draft operator statements' },
        invokable: async (_args, ctx, ui) => {
            if (!await authorized(ctx, ui.ContextType())) return
            if (ui.ContextType() === 'telegram' && (ctx as { chat?: { type?: string } }).chat?.type !== 'private') return
            const drafts = await deps().statements?.store.drafts() ?? []
            await ctx.reply(drafts.slice(0, 20).map(item =>
                `${item.periodId} · ${item.operatorManagerId} · ${item.minorUnits} ${item.currency} minor units`,
            ).join('\n') || 'No draft operator statements.')
        },
    })
    dispatcher.registerAdministrative({
        command: { command: 'admin_statement', description: 'Review a statement approval or payment record', args: StatementArgs },
        invokable: async (args, ctx, ui) => {
            if (!await authorized(ctx, ui.ContextType())) return
            if (ui.ContextType() === 'telegram' && (ctx as { chat?: { type?: string } }).chat?.type !== 'private') return
            const store = deps().statements?.store
            if (!store) return
            const target = args.getOrThrow('operator')
            const operation = args.getOrThrow('operation')
            const reference = args.getOrThrow('reference')
            const identity = { target, actor: ctx.manager.id, ui: ui.ContextType() }
            if (operation === 'approve') {
                const statement = (await store.listForOperator(target, reference)).find(item => item.periodId === reference && item.state === 'draft')
                if (!statement) { await ctx.reply('Draft statement is unavailable.'); return }
                const code = stage({ ...identity, oper: 'approve-statement', statementPeriodId: reference })
                await ctx.reply(`Approve ${statement.periodId} · ${target} · ${statement.minorUnits} ${statement.currency} minor units. Confirm with /admin_confirm ${code}`)
                return
            }
            const currency = args.get('currency')?.toUpperCase()
            if (operation !== 'record-paid' || !currency || !/^[A-Z][A-Z0-9]{2,9}$/.test(currency) ||
                !/^[a-zA-Z0-9._:/-]{1,120}$/.test(reference)) {
                await ctx.reply('Enter the settlement currency and the manual transfer reference.')
                return
            }
            const balance = await store.payoutBalance(target, currency)
            if (BigInt(balance.minorUnits) === 0n || BigInt(balance.minorUnits) < BigInt(balance.minimum)) {
                await ctx.reply('The approved amount is below the payout minimum.')
                return
            }
            const code = stage({ ...identity, oper: 'record-payout', payout: { currency, reference, minorUnits: balance.minorUnits } })
            await ctx.reply(`Record payment ${reference} · ${target} · ${balance.minorUnits} ${currency} minor units. Confirm with /admin_confirm ${code}`)
        },
    })
}
