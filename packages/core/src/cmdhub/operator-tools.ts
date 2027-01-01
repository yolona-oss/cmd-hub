import { registerBillingCommands } from './operator-tools/billing-commands'
import { registerSettlementCommands } from './operator-tools/settlement-commands'
import { randomUUID } from 'node:crypto'
import { accountPrincipalKey, CmdArg, type AdminAudit, type BaseUIContext, type BillingLedger, type BillingPlan, type CreditPromo, type RunPrice, type IManagerRepo, type OperatorApplications, type OperatorPeriod } from '@cmd-hub/common'
import type { CmdNodeRegistry, ManifestAggregator } from '@cmd-hub/transport'
import type { CmdDispatcher } from '../ui/command-processor/dispatcher'
import type { CommandCatalog } from './command-catalog'
import type { OperatorStatementsService } from './operator-statements-service'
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

type Change =
    | { oper: Action; credits?: number; allowedCommands?: string[]; refundUnits?: number; providerCase?: string }
    | { oper: 'price'; price: RunPrice }
    | { oper: 'plan'; plan: BillingPlan }
    | { oper: 'promo'; promo: CreditPromo }
    | { oper: 'campaign'; campaign: { accounts: string[]; lifetime: number; credits: number } }
    | { oper: 'close-period'; period: OperatorPeriod }
    | { oper: 'approve-statement'; statementPeriodId: string }
    | { oper: 'record-payout'; payout: { currency: string; reference: string; minorUnits: string } }

type PendingChange = Change & { target: string; reason?: string; actor: string; ui: string }
type AdminConfirmation = PendingChange & { expires: number }

export interface AdminCommands {
    dispatcher: CmdDispatcher<BaseUIContext>
    authorized(ctx: BaseUIContext, ui: string): Promise<boolean>
    deps(): AdminDeps
    stage(entry: PendingChange): string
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

    private stage(entry: PendingChange): string {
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
                    refund?.renewal ? (refund.partial ? 'Keep the partially refunded term active.' : 'Revoke the fully refunded renewal term.') : undefined,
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
                if (changed && entry.oper === 'price' && this.deps.ledger) {
                    this.deps.catalog.replacePriceOverrides(await this.deps.ledger.prices())
                }
                if (changed && entry.oper === 'node-force-disable') await this.deps.remote?.cancelNode(entry.target)
                await ctx.reply(changed ? 'Change applied.' : 'This change is unavailable.')
            },
        })
        const commands: AdminCommands = {
            dispatcher, authorized, deps: () => this.deps, stage: entry => this.stage(entry),
        }
        if (this.deps.ledger) registerBillingCommands(commands)
        if (this.deps.statements) registerSettlementCommands(commands)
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
        if (oper === 'close-period' && statements) {
            return await statements.closePeriod(entry.period) ? { before: 'open', after: 'closed' } : undefined
        }
        if (oper === 'approve-statement' && statements) {
            return await statements.approve(entry.statementPeriodId, target) ? { before: entry.statementPeriodId, after: 'approved' } : undefined
        }
        if (oper === 'record-payout' && statements) {
            const { currency, reference, minorUnits } = entry.payout
            const amount = await statements.recordManualPayout(target, currency, reference, minorUnits)
            return amount ? { before: 'approved', after: `${amount} ${currency}` } : undefined
        }
        if (entry.oper === 'price' && this.deps.ledger) {
            const before = this.deps.catalog.priceFor(target)?.credits ?? null
            await this.deps.ledger.setPrice(entry.price)
            return { before, after: entry.price.credits }
        }
        if (oper === 'plan-archive' || oper === 'plan-restore') {
            const archived = oper === 'plan-archive'
            if (!await this.deps.ledger?.setPlanArchived(target, archived)) return
            return archived ? { before: 'active', after: 'archived' } : { before: 'archived', after: 'active' }
        }
        if (oper === 'plan' && this.deps.ledger) {
            await this.deps.ledger.publishPlan(entry.plan)
            return { before: null, after: `v${entry.plan.version} ${entry.plan.amount.units} ${entry.plan.amount.currency}` }
        }
        if (oper === 'promo' && this.deps.ledger) {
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
            if (result?.status === 'reversed' && result.renewal) return { before: 'renewal under review', after: result.renewal }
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
        if (oper !== 'ban' && oper !== 'unban' && oper !== 'credit-correct') return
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
