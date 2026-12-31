import { randomUUID } from 'node:crypto'
import { accountPrincipalKey, CmdArg, type AdminAudit, type BaseUIContext, type BillingLedger, type BillingPlan, type CreditPromo, type RunPrice, type IManagerRepo, type OperatorApplications, type OperatorPeriod } from '@cmd-hub/common'
import type { CmdNodeRegistry, ManifestAggregator } from '@cmd-hub/transport'
import type { CmdDispatcher } from '../ui/command-processor/dispatcher'
import type { CommandCatalog } from './command-catalog'
import type { OperatorStatementsService } from './operator-statements-service'
import type { SettlementRate } from './operator-settlement'
import type { RemoteCmdInvoker } from '../ui/command-processor/remote-invoker'

const actions = ['ban', 'unban', 'node-approve', 'node-disable', 'node-force-disable', 'node-enable', 'node-commands', 'credit-correct', 'refund-approve', 'chargeback-report', 'plan-archive', 'plan-restore', 'operator-approve', 'operator-reject'] as const
type Action = (typeof actions)[number]

class AdminChangeArgs {
    @CmdArg({ description: 'Operation', required: true, position: 1, choices: [...actions] })
    action!: string

    @CmdArg({ description: 'Account, node, order, or plan ID for this operation', required: true, position: 2 })
    target!: string

    @CmdArg({ description: 'Reason for this change', position: 3 })
    reason?: string

    @CmdArg({ description: 'Signed credit correction', position: 4 })
    credits?: number

    @CmdArg({ description: 'For node-commands, enter all, none, or comma-separated command names', position: 5 })
    commandList?: string

    @CmdArg({ description: 'Provider case reference for a confirmed full chargeback', position: 6 })
    providerCase?: string
}

class ConfirmArgs {
    @CmdArg({ description: 'Confirmation code shown in the review', required: true, position: 1 })
    code!: string
}

class SearchArgs {
    @CmdArg({ description: 'Account name, manager ID, or Telegram ID', position: 1 })
    query?: string
}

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

interface AdminConfirmation {
    oper: Action | 'campaign' | 'price' | 'plan' | 'promo' | 'close-period' | 'approve-statement' | 'record-payout'
    target: string
    reason?: string
    credits?: number
    expires: number
    actor: string
    ui: string
    period?: OperatorPeriod
    statementPeriodId?: string
    payout?: { currency: string; reference: string; minorUnits: string }
    allowedCommands?: string[]
    refundUnits?: number
    providerCase?: string
    price?: RunPrice
    plan?: BillingPlan
    promo?: CreditPromo
    campaign?: { accounts: string[]; lifetime: number; credits: number }
}

interface AdminDeps {
    managers: IManagerRepo
    audit: AdminAudit
    masters(): readonly string[]
    registry?: CmdNodeRegistry
    manifests?: ManifestAggregator
    catalog: CommandCatalog
    remote?: RemoteCmdInvoker
    ledger?: BillingLedger
    hubs: readonly string[]
    applications?: OperatorApplications
    statements?: OperatorStatementsService
    creditIntegrityWarning?(): string | undefined
}

export class OperatorTools {
    private readonly pending = new Map<string, AdminConfirmation>()

    private stage(entry: Omit<AdminConfirmation, 'expires'>): string {
        const now = Date.now()
        for (const [code, existing] of this.pending) {
            if (existing.expires <= now) this.pending.delete(code)
        }
        const code = randomUUID()
        this.pending.set(code, { ...entry, expires: now + 300_000 })
        return code
    }

    constructor(private deps: AdminDeps) {}

    reconnect(deps: AdminDeps): void {
        this.deps = deps
        this.pending.clear()
    }

    install(dispatcher: CmdDispatcher<BaseUIContext>): void {
        const authorized = async (ctx: BaseUIContext, ui: string) => {
            if (await dispatcher.canAdminister(ctx, ui)) return true
            await ctx.reply('Administrator access is required.')
            return false
        }
        dispatcher.registerAdministrative({
            command: { command: 'admin_prepare', description: 'Review an administrative change', args: AdminChangeArgs },
            invokable: async (args, ctx, ui) => {
                if (!await authorized(ctx, ui.ContextType())) return
                const oper = args.getOrThrow('action') as Action
                const target = args.getOrThrow('target')
                const reason = args.get('reason')?.trim()
                const credits = Number(args.get('credits'))
                if (!actions.includes(oper) || (oper.startsWith('operator-') && !this.deps.applications) || !target || target.length > 128 ||
                    (reason && reason.length > 500) || (['ban', 'node-disable', 'node-force-disable', 'credit-correct'].includes(oper) && !reason) ||
                    (oper === 'credit-correct' && (!Number.isSafeInteger(credits) || credits === 0))) {
                    await ctx.reply('Review the operation, target, reason, and credit amount.')
                    return
                }
                const list = args.get('commandList')?.trim()
                const allowedCommands = list === 'all' ? undefined : list === 'none' ? [] : list?.split(',').map(name => name.trim())
                if (oper === 'node-commands' && (!list || allowedCommands?.some(name => !/^[a-zA-Z0-9_-]{1,64}$/.test(name)))) {
                    await ctx.reply('Enter all, none, or comma-separated command names.')
                    return
                }
                const providerCase = args.get('providerCase')?.trim()
                if (oper === 'chargeback-report' && (!this.deps.ledger || !reason ||
                    !providerCase || !/^[a-zA-Z0-9._:/-]{1,120}$/.test(providerCase))) {
                    await ctx.reply('Enter the confirmed full chargeback reference and a reason.')
                    return
                }
                if (oper === 'plan-archive' || oper === 'plan-restore') {
                    const status = await this.deps.ledger?.planStatus(target)
                    const expected = oper === 'plan-archive' ? 'active' : 'archived'
                    if (status !== expected) {
                        await ctx.reply(`This operation requires an existing ${expected} plan.`)
                        return
                    }
                }
                const refund = oper === 'refund-approve'
                    ? (await this.deps.ledger?.pendingRefunds(target))?.[0]
                    : undefined
                if (oper === 'refund-approve' && !refund) {
                    await ctx.reply('This refund is unavailable for review.')
                    return
                }
                const code = this.stage({ oper, target, reason, credits, allowedCommands, refundUnits: refund?.amount.units, providerCase, actor: ctx.manager.id, ui: ui.ContextType() })
                await ctx.reply([oper, target, reason, oper === 'credit-correct' ? `Credits: ${credits}` : undefined,
                    oper === 'node-commands' ? `Allowed commands: ${list}` : undefined,
                    oper === 'chargeback-report' ? `Verified provider case: ${providerCase}` : undefined,
                    refund ? `Confirmed refund amount: ${refund.amount.units} ${refund.amount.currency} minor units` : undefined,
                    `Confirm within five minutes with /admin_confirm ${code}`].filter(Boolean).join('\n'))
            },
        })
        dispatcher.registerAdministrative({
            command: { command: 'admin_confirm', description: 'Confirm a reviewed administrative change', args: ConfirmArgs },
            invokable: async (args, ctx, ui) => {
                if (!await authorized(ctx, ui.ContextType())) return
                const code = args.getOrThrow('code')
                const entry = this.pending.get(code)
                if (!entry || entry.actor !== ctx.manager.id || entry.ui !== ui.ContextType() || entry.expires <= Date.now()) {
                    await ctx.reply('This confirmation is unavailable.')
                    return
                }
                this.pending.delete(code)
                const change = async () => {
                    if (!await dispatcher.canAdminister(ctx, ui.ContextType())) return false
                    const values = await this.mutate(code, entry)
                    if (!values) return false
                    await this.deps.audit.append({
                        id: code, actor: entry.actor, action: entry.oper, target: entry.target,
                        reason: entry.reason, at: new Date(), ...values,
                    })
                    return true
                }
                const audit = this.deps.audit
                const changed = await (audit.transaction ? audit.transaction(change) : change())
                if (changed && entry.price && this.deps.ledger) {
                    this.deps.catalog.replacePriceOverrides(await this.deps.ledger.prices())
                }
                if (changed && entry.oper === 'node-force-disable') await this.deps.remote?.cancelNode(entry.target)
                await ctx.reply(changed ? 'Change applied.' : 'This change is unavailable.')
            },
        })
        if (this.deps.ledger) {
            dispatcher.registerAdministrative({
                command: { command: 'admin_billing_reconcile', description: 'Check the credit ledger for discrepancies' },
                invokable: async (_args, ctx, ui) => {
                    if (!await authorized(ctx, ui.ContextType())) return
                    const result = await this.deps.ledger?.creditIntegrity()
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
                    const stats = await this.deps.ledger?.statistics()
                    if (!stats) return
                    await ctx.reply([
                        this.deps.creditIntegrityWarning?.(),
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
                    const cases = await this.deps.ledger?.pendingRefunds() ?? []
                    await ctx.reply(cases.slice(0, 20).map(item =>
                        `${item.orderId} · ${item.partial ? 'partial refund' : item.kind} · ${item.provider} · ${item.amount.units} ${item.amount.currency}`,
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
                    const code = this.stage({ oper: 'price', target, actor: ctx.manager.id, ui: ui.ContextType(), price })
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
                    const code = this.stage({ oper: 'plan', target, actor: ctx.manager.id, ui: ui.ContextType(), plan })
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
                    const code = this.stage({ oper: 'promo', target, actor: ctx.manager.id, ui: ui.ContextType(), promo })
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
                    const ledger = this.deps.ledger
                    if (!ledger) return
                    const cutoff = Date.now() - days * 86400_000
                    const filter = audience === 'subscribers' ? new Set(await ledger.activeSubscribers())
                        : audience === 'frequent' ? new Set(await ledger.frequentAccounts(command!, new Date(cutoff), minimum))
                        : undefined
                    const accounts = (await this.deps.managers.list())
                        .filter(manager => manager.status === 'active' && manager.accountId &&
                            (audience !== 'new' || (manager.createdAt ?? 0) >= cutoff) &&
                            (!filter || filter.has(accountPrincipalKey(manager))))
                        .map(manager => manager.id)
                    const code = this.stage({ oper: 'campaign', target: audience, actor: ctx.manager.id, ui: ui.ContextType(),
                        campaign: { accounts, lifetime, credits } })
                    await ctx.reply(`${accounts.length} eligible accounts · ${credits} credits each · ${lifetime} days. Confirm with /admin_confirm ${code}`)
                },
            })
        }
        if (this.deps.statements) {
            dispatcher.registerAdministrative({
                command: { command: 'admin_period', description: 'Preview an operator settlement period', args: PeriodArgs },
                invokable: async (args, ctx, ui) => {
                    if (!await authorized(ctx, ui.ContextType())) return
                    if (ui.ContextType() === 'telegram' && (ctx as { chat?: { type?: string } }).chat?.type !== 'private') return
                    const settlements = this.deps.statements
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
                        const code = this.stage({ oper: 'close-period', target: period.id, actor: ctx.manager.id, ui: ui.ContextType(), period })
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
                    const drafts = await this.deps.statements?.store.drafts() ?? []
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
                    const store = this.deps.statements?.store
                    if (!store) return
                    const target = args.getOrThrow('operator')
                    const operation = args.getOrThrow('operation')
                    const reference = args.getOrThrow('reference')
                    const identity = { target, actor: ctx.manager.id, ui: ui.ContextType() }
                    if (operation === 'approve') {
                        const statement = (await store.listForOperator(target)).find(item => item.periodId === reference && item.state === 'draft')
                        if (!statement) { await ctx.reply('Draft statement is unavailable.'); return }
                        const code = this.stage({ ...identity, oper: 'approve-statement', statementPeriodId: reference })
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
                    const code = this.stage({ ...identity, oper: 'record-payout', payout: { currency, reference, minorUnits: balance.minorUnits } })
                    await ctx.reply(`Record payment ${reference} · ${target} · ${balance.minorUnits} ${currency} minor units. Confirm with /admin_confirm ${code}`)
                },
            })
        }
        if (this.deps.applications) {
            dispatcher.registerAdministrative({
                command: { command: 'admin_operator_applications', description: 'Review pending operator applications' },
                invokable: async (_args, ctx, ui) => {
                    if (!await authorized(ctx, ui.ContextType())) return
                    if (ui.ContextType() === 'telegram' && (ctx as { chat?: { type?: string } }).chat?.type !== 'private') return
                    const applications = await this.deps.applications?.pending() ?? []
                    if (!applications.length) await ctx.reply('No operator applications await review.')
                    for (const application of applications.slice(0, 20)) {
                        await ctx.reply(`${application.managerId} · ${application.submittedAt.toISOString()}\n${application.note}`)
                    }
                },
            })
        }
        dispatcher.registerAdministrative({
            command: { command: 'admin_accounts', description: 'Search hub accounts', args: SearchArgs },
            invokable: async (args, ctx, ui) => {
                if (!await authorized(ctx, ui.ContextType())) return
                const query = args.get('query')?.toLowerCase() ?? ''
                const managers = (await this.deps.managers.list()).filter(manager =>
                    [manager.id, manager.name, ...manager.identities.map(identity => identity.externalId)]
                        .some(value => value.toLowerCase().includes(query)),
                )
                await ctx.reply(managers.slice(0, 20).map(manager => `${manager.id} · ${manager.name} · ${manager.status}`).join('\n')
                    || 'No matching accounts.')
            },
        })
        dispatcher.registerAdministrative({
            command: { command: 'admin_availability', description: 'Check hub and command availability' },
            invokable: async (_args, ctx, ui) => {
                if (!await authorized(ctx, ui.ContextType())) return
                const nodes = await this.deps.registry?.list() ?? []
                const manifests = this.deps.manifests
                const attached = new Set(manifests?.listManifests().map(manifest => manifest.nodeId))
                const active = new Map(nodes.filter(node => node.state === 'ACTIVE').map(node => [node.nodeId, node]))
                const lines = nodes.map(node => `${node.nodeName} · ${node.nodeId} · ${node.state} · ${attached.has(node.nodeId) ? 'connected' : 'offline'}`)
                const commands = new Set([...manifests?.listCommandNames() ?? [], ...Array.from(this.deps.catalog.list(), cmd => cmd.name)])
                for (const command of commands) {
                    const members = manifests?.getPool().members(command) ?? []
                    const eligible = members.filter(member => active.has(member.nodeId) && (active.get(member.nodeId)?.allowedCommands?.includes(command) ?? true) && (!member.eligibleUIs || member.eligibleUIs.has(ui.ContextType())))
                    lines.push(`/${command}: ${eligible.map(member => member.nodeId).join(', ') || (members.length
                        ? 'no active eligible provider for this interface' : 'no connected provider')}`)
                }
                const hubs = await Promise.all(this.deps.hubs.map(async url => {
                    try {
                        const response = await fetch(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(3000) })
                        return `${url} · reachable (${response.status})`
                    } catch { return `${url} · unreachable` }
                }))
                for (const line of [...lines, ...hubs].slice(0, 50)) await ctx.reply(line)
                if (!lines.length && !hubs.length) await ctx.reply('No nodes or hubs configured.')
            },
        })
    }

    private async mutate(id: string, entry: AdminConfirmation) {
        const { target, oper } = entry
        const statements = this.deps.statements?.store
        if (entry.period && statements) {
            return await statements.closePeriod(entry.period) ? { before: 'open', after: 'closed' } : undefined
        }
        if (entry.statementPeriodId && statements) {
            return await statements.approve(entry.statementPeriodId, target) ? { before: entry.statementPeriodId, after: 'approved' } : undefined
        }
        if (entry.payout && statements) {
            const { currency, reference, minorUnits } = entry.payout
            const amount = await statements.recordManualPayout(target, currency, reference, minorUnits)
            return amount ? { before: 'approved', after: `${amount} ${currency}` } : undefined
        }
        if (entry.price && this.deps.ledger) {
            const before = this.deps.catalog.priceFor(target)?.credits ?? null
            await this.deps.ledger.setPrice(entry.price)
            return { before, after: entry.price.credits }
        }
        if (oper === 'plan-archive' || oper === 'plan-restore') {
            const archived = oper === 'plan-archive'
            if (!await this.deps.ledger?.setPlanArchived(target, archived)) return
            return archived ? { before: 'active', after: 'archived' } : { before: 'archived', after: 'active' }
        }
        if (entry.plan && this.deps.ledger) {
            await this.deps.ledger.publishPlan(entry.plan)
            return { before: null, after: `v${entry.plan.version} ${entry.plan.amount.units} ${entry.plan.amount.currency}` }
        }
        if (entry.promo && this.deps.ledger) {
            await this.deps.ledger.publishPromo(entry.promo)
            return { before: null, after: entry.promo.kind }
        }
        if (oper === 'campaign') {
            const { ledger } = this.deps
            if (!ledger || !entry.campaign) return
            const { accounts, credits, lifetime } = entry.campaign
            const eligible = new Set(accounts)
            const expiresAt = new Date(Date.now() + lifetime * 86400_000)
            let granted = 0
            for (const manager of await this.deps.managers.list()) {
                if (!eligible.has(manager.id) || manager.status !== 'active' || !manager.accountId) continue
                await ledger.grant({ id, accountId: accountPrincipalKey(manager), credits, expiresAt })
                granted++
            }
            return { before: 0, after: granted }
        }
        if (oper === 'chargeback-report') {
            if (!entry.providerCase) return
            const result = await this.deps.ledger?.reportChargeback(target, entry.providerCase)
            if (result?.status === 'review') return { before: 'paid', after: 'chargeback awaiting review' }
            return result?.status === 'reversed' ? { before: 'paid', after: result.credits } : undefined
        }
        if (oper === 'refund-approve') {
            const result = await this.deps.ledger?.approveReportedRefund(target, entry.refundUnits)
            return result?.status === 'reversed' ? { before: null, after: result.credits } : undefined
        }
        if (oper === 'operator-approve' || oper === 'operator-reject') {
            const after = oper === 'operator-approve' ? 'approved' : 'rejected'
            const changed = await this.deps.applications?.review(target, after)
            return changed ? { before: 'pending', after } : undefined
        }
        if (oper.startsWith('node-')) {
            const registry = this.deps.registry
            const node = await registry?.get(target)
            if (!registry || !node) return
            if (oper === 'node-commands') {
                await registry.restrictCommands(target, entry.allowedCommands)
                const next = entry.allowedCommands
                return {
                    before: node.allowedCommands ? node.allowedCommands.join(',') || 'none' : 'all',
                    after: next ? [...new Set(next)].join(',') || 'none' : 'all',
                }
            }
            if (oper === 'node-approve') await registry.approve(target)
            if (oper === 'node-enable') await registry.reenable(target)
            if (oper === 'node-disable' || oper === 'node-force-disable') await registry.disable(target)
            return { before: node.state, after: (await registry.get(target))?.state ?? null }
        }
        const manager = await this.deps.managers.findById(target)
        if (!manager?.accountId) return
        if (oper === 'credit-correct') {
            const ledger = this.deps.ledger
            if (!ledger || !entry.credits) return
            const accountId = accountPrincipalKey(manager)
            const before = await ledger.balance(accountId)
            if (!await ledger.adjustCredits(accountId, id, entry.credits)) return
            return { before, after: await ledger.balance(accountId) }
        }
        if (oper === 'ban' && manager.identities.some(identity => this.deps.masters().includes(identity.externalId))) return
        const after = oper === 'ban' ? 'banned' : 'active'
        await this.deps.managers.updateById(target, { status: after })
        return { before: manager.status, after }
    }
}
