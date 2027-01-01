import { accountPrincipalKey, CmdArg, type BillingPlan, type CreditPromo } from '@cmd-hub/common'
import type { AdminCommands } from '../operator-tools'

const audiences = ['all', 'new', 'subscribers', 'frequent'] as const

class CampaignArgs {
    @CmdArg({ description: 'Audience', required: true, position: 1, choices: [...audiences] })
    audience!: string

    @CmdArg({ description: 'Credits per account', required: true, position: 2 })
    credits!: number

    @CmdArg({ description: 'Grant lifetime in days', required: true, position: 3 })
    lifetime!: number

    @CmdArg({ description: 'Account age or command activity lookback in days', position: 4 })
    days?: number

    @CmdArg({ description: 'Command to count for a frequent audience', position: 5 })
    command?: string

    @CmdArg({ description: 'Minimum completed runs for a frequent audience', position: 6 })
    minimum?: number
}

class PriceArgs {
    @CmdArg({ description: 'Command to price', required: true, position: 1 })
    command!: string
    @CmdArg({ description: 'Credits per run', required: true, position: 2 })
    credits!: number
    @CmdArg({ description: 'Enable credit execution or restrict it to subscriptions', required: true, position: 3, choices: ['credits', 'subscription'] })
    funding!: string
}

class PlanArgs {
    @CmdArg({ description: 'Plan ID', required: true, position: 1 })
    plan!: string
    @CmdArg({ description: 'New plan version number', required: true, position: 2 })
    version!: number
    @CmdArg({ description: 'Currency (XTR or RUB)', required: true, position: 3, choices: ['XTR', 'RUB'] })
    currency!: string
    @CmdArg({ description: 'Price in currency minor units', required: true, position: 4 })
    units!: number
    @CmdArg({ description: 'Term length in days', required: true, position: 5 })
    days!: number
    @CmdArg({ description: 'Run allowance, or unlimited', required: true, position: 6 })
    allowance!: string
    @CmdArg({ description: 'Maximum unused allowance to roll over', position: 7 })
    rollover?: number
}

class PromoArgs {
    @CmdArg({ description: 'Promo code', required: true, position: 1 })
    code!: string
    @CmdArg({ description: 'Grant credits or discount a purchase', required: true, position: 2, choices: ['grant', 'discount'] })
    kind!: string
    @CmdArg({ description: 'Credit amount or discount percent', required: true, position: 3 })
    value!: number
    @CmdArg({ description: 'Maximum redemptions', required: true, position: 4 })
    uses!: number
    @CmdArg({ description: 'Days until promo expiration', required: true, position: 5 })
    days!: number
    @CmdArg({ description: 'Lifetime in days for granted credits', position: 6 })
    lifetime?: number
}

export function registerBillingCommands({ dispatcher, authorized, deps, stage }: AdminCommands): void {
    dispatcher.registerAdministrative({
        command: { command: 'admin_billing_reconcile', description: 'Check the credit ledger for discrepancies' },
        invokable: async (_args, ctx, ui) => {
            if (!await authorized(ctx, ui.ContextType())) return
            const result = await deps().ledger?.creditIntegrity()
            if (!result) return
            await ctx.reply([
                `Grants checked: ${result.checkedGrants}`,
                `Balance mismatches: ${result.mismatchedGrants}`,
                `Missing grant references: ${result.orphanedGrantReferences}`,
            ].join('\n'))
        },
    })
    dispatcher.registerAdministrative({
        command: { command: 'admin_billing_stats', description: 'Read billing statistics' },
        invokable: async (_args, ctx, ui) => {
            if (!await authorized(ctx, ui.ContextType())) return
            const stats = await deps().ledger?.statistics()
            if (!stats) return
            await ctx.reply([
                deps().creditIntegrityWarning?.(),
                `Active subscriptions: ${stats.activeSubscriptions}`,
                `Captured credits: ${stats.capturedCredits}`,
                ...stats.currencies.map(row => `${row.currency} (minor units): ${row.purchaseCount} purchases totaling ${row.purchased}, ${row.refundCount} refunds totaling ${row.refunded}`),
            ].filter(Boolean).join('\n'))
        },
    })
    dispatcher.registerAdministrative({
        command: { command: 'admin_refunds', description: 'Read refunds awaiting review' },
        invokable: async (_args, ctx, ui) => {
            if (!await authorized(ctx, ui.ContextType())) return
            if (ui.ContextType() === 'telegram' && (ctx as { chat?: { type?: string } }).chat?.type !== 'private') return
            const cases = await deps().ledger?.pendingRefunds() ?? []
            const extra = await deps().ledger?.pendingExcessPayments?.() ?? []
            for (let i = 0; i < extra.length; i += 8) {
                await ctx.reply(extra.slice(i, i + 8).map(item =>
                    `${item.orderId} · extra renewal payment awaiting provider refund · ${item.amount.units} XTR · ${item.paymentId}`,
                ).join('\n'))
            }
            if (!cases.length && extra.length) return
            await ctx.reply(cases.slice(0, 20).map(item =>
                `${item.orderId} · ${item.renewal ? 'renewal ' : ''}${item.partial ? 'partial refund' : item.kind} · ${item.provider} · ${item.amount.units} ${item.amount.currency}`,
            ).join('\n') || 'No refunds awaiting review.')
        },
    })
    dispatcher.registerAdministrative({
        command: { command: 'admin_price', description: 'Review a command price change', args: PriceArgs },
        invokable: async (args, ctx, ui) => {
            if (!await authorized(ctx, ui.ContextType())) return
            const target = args.getOrThrow('command')
            const credits = Number(args.getOrThrow('credits'))
            const funding = args.getOrThrow('funding')
            if (!dispatcher.getCommandTree(target) || dispatcher.isBuiltInCommand(target) ||
                dispatcher.isAdministrativeCommand(target) || !Number.isSafeInteger(credits) || credits < 1 ||
                !['credits', 'subscription'].includes(funding)) {
                await ctx.reply('Invalid command price.')
                return
            }
            const price = { command: target, credits, creditsEnabled: funding === 'credits' }
            const code = stage({ oper: 'price', target, actor: ctx.manager.id, ui: ui.ContextType(), price })
            await ctx.reply(`/${target} · ${credits} credits · ${funding}. Confirm with /admin_confirm ${code}`)
        },
    })
    dispatcher.registerAdministrative({
        command: { command: 'admin_plan', description: 'Review a new subscription plan version', args: PlanArgs },
        invokable: async (args, ctx, ui) => {
            if (!await authorized(ctx, ui.ContextType())) return
            const target = args.getOrThrow('plan')
            const allowance = args.getOrThrow('allowance')
            const plan: BillingPlan = {
                id: target, version: Number(args.getOrThrow('version')),
                amount: { units: Number(args.getOrThrow('units')), currency: args.getOrThrow('currency') },
                durationDays: Number(args.getOrThrow('days')), allowance: allowance === 'unlimited' ? null : Number(allowance),
                rolloverCap: Number(args.get('rollover') ?? 0),
            }
            const code = stage({ oper: 'plan', target, actor: ctx.manager.id, ui: ui.ContextType(), plan })
            await ctx.reply(`${target} v${plan.version} · ${plan.amount.units} ${plan.amount.currency} minor units · ${plan.durationDays} days · allowance ${allowance} · rollover cap ${plan.rolloverCap}. Confirm with /admin_confirm ${code}`)
        },
    })
    dispatcher.registerAdministrative({
        command: { command: 'admin_promo', description: 'Review a grant or purchase discount promo', args: PromoArgs },
        invokable: async (args, ctx, ui) => {
            if (!await authorized(ctx, ui.ContextType())) return
            const target = args.getOrThrow('code').toUpperCase()
            const kind = args.getOrThrow('kind')
            const value = Number(args.getOrThrow('value'))
            const days = Number(args.getOrThrow('days'))
            const maximumUses = Number(args.getOrThrow('uses'))
            const lifetimeDays = Number(args.get('lifetime') ?? 7)
            if (![value, days, maximumUses, lifetimeDays].every(number => Number.isSafeInteger(number) && number > 0) ||
                days > 3650 || !['grant', 'discount'].includes(kind)) {
                await ctx.reply('Invalid promo settings.')
                return
            }
            const base = { code: target, maximumUses, expiresAt: new Date(Date.now() + days * 86400_000) }
            const promo: CreditPromo = kind === 'discount'
                ? { ...base, kind, percent: value }
                : { ...base, kind: 'grant', credits: value, lifetimeDays }
            const code = stage({ oper: 'promo', target, actor: ctx.manager.id, ui: ui.ContextType(), promo })
            await ctx.reply(`${target} · ${kind} ${value} · ${maximumUses} uses · ${days} days. Confirm with /admin_confirm ${code}`)
        },
    })
    dispatcher.registerAdministrative({
        command: { command: 'admin_campaign', description: 'Preview an expiring-credit campaign', args: CampaignArgs },
        invokable: async (args, ctx, ui) => {
            if (!await authorized(ctx, ui.ContextType())) return
            const audience = args.getOrThrow('audience')
            const credits = Number(args.getOrThrow('credits'))
            const lifetime = Number(args.getOrThrow('lifetime'))
            const days = Number(args.get('days') ?? 7)
            const minimum = Number(args.get('minimum') ?? 1)
            const command = args.get('command')
            if (!audiences.some(value => value === audience) ||
                ![credits, lifetime, days, minimum].every(value => Number.isSafeInteger(value) && value > 0) ||
                lifetime > 3650 || days > 3650 || (audience === 'frequent' && !command)) {
                await ctx.reply('Invalid campaign settings.')
                return
            }
            const ledger = deps().ledger
            if (!ledger) return
            const cutoff = Date.now() - days * 86400_000
            const filter = audience === 'subscribers' ? new Set(await ledger.activeSubscribers())
                : audience === 'frequent' ? new Set(await ledger.frequentAccounts(command!, new Date(cutoff), minimum))
                : undefined
            const accounts = (await deps().managers.list())
                .filter(manager => manager.status === 'active' && manager.accountId &&
                    (audience !== 'new' || (manager.createdAt ?? 0) >= cutoff) &&
                    (!filter || filter.has(accountPrincipalKey(manager))))
                .map(manager => manager.id)
            const code = stage({ oper: 'campaign', target: audience, actor: ctx.manager.id, ui: ui.ContextType(),
                campaign: { accounts, lifetime, credits } })
            await ctx.reply(`${accounts.length} eligible accounts · ${credits} credits each · ${lifetime} days. Confirm with /admin_confirm ${code}`)
        },
    })
}
