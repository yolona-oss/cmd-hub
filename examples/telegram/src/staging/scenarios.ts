import { strict as assert } from 'node:assert'
import { setTimeout as delay } from 'node:timers/promises'
import type { FileHandle, IHandleResult } from '@cmd-hub/common'
import { CAP_BillingLedger, CAP_FileBackend, CAP_ManagerRepo, CAP_ServiceStore, DEFAULT_ACCOUNT_SESSION_NAME, DEFAULT_SESSION_EXPIRITY_MS, CAP_OperatorApplications, CAP_OperatorStatements, CAP_StorageConnection, accountPrincipalKey, requireCap } from '@cmd-hub/common'
import { BillingPaymentIntake, CAP_OperatorAutoPayout, TestPaymentProvider, type CmdHubApp, type CommandCatalogOptions, type RemoteInvokeResult } from '@cmd-hub/core'
import type { CmdRegistrable } from '@cmd-hub/node'
import { CAP_CmdNodeRegistry, CAP_ManifestAggregator } from '@cmd-hub/transport'
import { narrowToMongo } from '@cmd-hub/storage-mongo'
import { applicationProfile } from '../hub/catalog'
import { commands } from '../node/commands'
import { telegramWorkflows } from './telegram-workflows'
import { BaseCommandService, CmdOneShot, CmdService, CmdServiceData, GlobalServiceArgs, GlobalServiceIntercom } from '@cmd-hub/common'

export interface StagingSuite {
    billingSmoke?: boolean
    federationSmoke?: boolean
    reportBot?: boolean
    commands: readonly CmdRegistrable[]
    commandCatalog?: CommandCatalogOptions
    smoke?(context: {
        hub: CmdHubApp
        managerId?: string
        output(): string
        setBillingTime(time: Date): void
        nextFile(): Promise<{ handle: FileHandle; bytes: Buffer }>
        typeCommand(text: string, managerId: string): Promise<IHandleResult>
        invoke(command: string, args: Record<string, string>, files?: ReadonlyMap<string, FileHandle>, managerId?: string): Promise<RemoteInvokeResult>
    }): Promise<void>
}

const basic: StagingSuite = {
    commands: [CmdOneShot({
        name: 'stage_ping',
        description: 'Check the connection to the staging node',
        compatibilityId: 'staging.basic.ping',
        version: '1.0.0',
        async invokable(ctx) { ctx.emit({ kind: 'message', text: 'Staging node is reachable.' }) },
    })],
    async smoke({ hub, invoke, output }) {
        const aggregator = requireCap(hub, CAP_ManifestAggregator)
        assert.deepEqual(aggregator.listCommandNames(), ['stage_ping'])
        const result = await invoke('stage_ping', {})
        assert.equal(result.success, true, result.markup.text)
        assert.match(output(), /Staging node is reachable/)
        console.log('Basic smoke passed: only the selected suite is available.')
    },
}

const billing: StagingSuite = {
    billingSmoke: true,
    commandCatalog: { mode: 'merge', billing: { prices: { billing_probe: { credits: 2 } } } },
    commands: [CmdOneShot({
        name: 'billing_probe', description: 'Check paid dispatch and checkpoint settlement',
        compatibilityId: 'staging.billing.probe', version: '1.0.0',
        async invokable(ctx) {
            if (ctx.args.checkpoint === 'yes') {
                if (!ctx.billableCheckpoint) throw new Error('Billing checkpoint is unavailable')
                await ctx.billableCheckpoint()
            }
            if (ctx.args.linger === 'yes') {
                ctx.emit({ kind: 'message', text: 'Staging invocation is running.' })
                await delay(3000)
            }
            if (ctx.args.fail === 'yes') throw new Error('Staging command failed')
            ctx.emit({ kind: 'message', text: 'Staging paid command completed.' })
        },
    })],
    async smoke({ hub, invoke, managerId, output }) {
        assert.ok(managerId)
        const accountId = accountPrincipalKey({ id: managerId })
        const ledger = requireCap(hub, CAP_BillingLedger)
        const provider = new TestPaymentProvider()
        const purchase = { id: 'billing-smoke', accountId, provider: provider.id, amount: { units: 10, currency: 'XTS' }, credits: 5 }
        await ledger.createPurchase(purchase)
        const { paymentId } = await provider.createPayment(purchase)
        provider.markPaid(paymentId)
        const confirmation = await provider.confirm(paymentId)
        assert.ok(confirmation)
        assert.equal(await ledger.fulfillPurchase(confirmation), 'fulfilled')
        assert.equal(await ledger.fulfillPurchase(confirmation), 'duplicate')
        const failed = await invoke('billing_probe', { fail: 'yes' })
        assert.equal(failed.success, false)
        assert.match(failed.markup.text, /Command failed\. Reference [a-f0-9]{12}\./)
        assert.equal(await ledger.balance(accountId), 5)
        assert.equal((await invoke('billing_probe', { checkpoint: 'yes', fail: 'yes' })).success, false)
        assert.equal(await ledger.balance(accountId), 3)
        assert.equal((await invoke('billing_probe', {})).success, true)
        assert.equal(await ledger.balance(accountId), 1)
        assert.equal((await invoke('billing_probe', {})).success, false)
        console.log('Billing smoke passed: simulated purchase, remote capture, release, checkpoint, and insufficient balance.')
        const managers = requireCap(hub, CAP_ManagerRepo)
        const member = await managers.signupWithTelegram({ externalId: '12346', name: 'Staging target' })
        await invoke('admin_prepare', { action: 'ban', target: member.id, reason: 'Staging verification' })
        const code = output().match(/\/admin_confirm ([a-f0-9-]+)/)?.[1]
        assert.ok(code)
        assert.equal((await managers.findById(member.id))?.status, 'active')
        await invoke('admin_confirm', { code })
        assert.equal((await managers.findById(member.id))?.status, 'banned')
        await invoke('admin_confirm', { code })
        const db = narrowToMongo(requireCap(hub, CAP_StorageConnection)).connection.db
        const entries = await db!.collection('admin_audit').find({ action: 'ban', target: member.id }).toArray()
        assert.equal(entries.length, 1)
        assert.equal(entries[0].actor, managerId)
        assert.equal(entries[0].before, 'active')
        assert.equal(entries[0].after, 'banned')
        const registry = requireCap(hub, CAP_CmdNodeRegistry)
        const [node] = await registry.list()
        const changeNode = async (action: string) => {
            const start = output().length
            await invoke('admin_prepare', { action, target: node.nodeId, reason: 'Staging node lifecycle check' })
            const confirmation = output().slice(start).match(/\/admin_confirm ([a-f0-9-]+)/)?.[1]
            assert.ok(confirmation)
            await invoke('admin_confirm', { code: confirmation })
        }
        await ledger.grant({ id: 'node-test', accountId, credits: 5 })
        await changeNode('node-disable')
        assert.equal((await registry.get(node.nodeId))?.state, 'DISABLED')
        assert.equal((await invoke('billing_probe', {})).success, false)
        assert.equal(await ledger.balance(accountId), 6)
        await changeNode('node-enable')
        assert.equal((await registry.get(node.nodeId))?.state, 'ACTIVE')
        const run = invoke('billing_probe', { linger: 'yes', checkpoint: 'yes' })
        const holds = db!.collection('billing_reservations')
        const deadline = Date.now() + 2000
        let checkpoint = null
        while (!checkpoint && Date.now() < deadline) {
            checkpoint = await holds.findOne({ accountId, checkpoint: true, settlement: { $exists: false } })
            if (!checkpoint) await delay(25)
        }
        assert.ok(checkpoint, 'Remote invocation should persist its checkpoint before forced cancellation')
        await changeNode('node-force-disable')
        assert.equal((await run).success, false)
        assert.equal(await ledger.balance(accountId), 4)
        console.log('Operator smoke passed: confirmed mutation, replay rejection, audit, node disable and re-enable, and forced cancellation after checkpoint.')

    },
}

class CounterArgs extends GlobalServiceArgs {}
class CounterIntercom extends GlobalServiceIntercom {}
type CounterData = CmdServiceData<CounterArgs, CounterIntercom, { count?: number }>

@CmdService({
    name: 'federation_counter', description: 'Persist a counter on the hub',
    compatibilityId: 'staging.federation.counter', version: '1.0.0', args: CounterArgs, intercom: CounterIntercom,
})
class StagingCounter extends BaseCommandService<CounterData> {
    constructor(userId: string, input: Partial<CounterData>, command: string) {
        super(userId, new CmdServiceData(new CounterArgs(), new CounterIntercom()), input, command)
    }

    clone(userId: string, input: Partial<CounterData> = {}) {
        return new StagingCounter(userId, input, this.name)
    }

    async receiveMsg(): Promise<void> {}
    protected async terminateWrapper(): Promise<void> {}

    protected async runWrapper(): Promise<void> {
        const count = (this.data.state.count ?? 0) + 1
        await this.setState({ count, privateMarker: 'must not be persisted' })
        this.sendToWorld(`Managed count: ${count}`)
    }
}

const federation: StagingSuite = {
    billingSmoke: true,
    federationSmoke: true,
    commandCatalog: { mode: 'merge', billing: { prices: { federation_probe: { credits: 2 } } } },
    commands: [CmdOneShot({
        name: 'federation_probe', description: 'Check the federation session seed',
        compatibilityId: 'staging.federation.probe', version: '1.0.0',
        async invokable(ctx) {
            if (ctx.sessionSeed?.locale !== 'ru') throw new Error('Missing federation session seed')
            ctx.emit({ kind: 'message', text: 'Federation seed received.' })
        },
    }), StagingCounter],
    async smoke({ hub, invoke, output, managerId, setBillingTime }) {
        assert.ok(managerId)
        const managers = requireCap(hub, CAP_ManagerRepo)
        const owner = await managers.findByTelegramId('12347')
        assert.ok(owner)
        const [node] = await requireCap(hub, CAP_CmdNodeRegistry).list()
        assert.equal(node.operatorManagerId, owner.id)
        const ledger = requireCap(hub, CAP_BillingLedger)
        const accountId = accountPrincipalKey({ id: managerId })
        for (const count of [1, 2]) {
            const result = await invoke('federation_counter', {})
            assert.equal(result.success, true, result.markup.text)
            assert.match(result.markup.text, new RegExp(`Managed count: ${count}`))
        }
        const { sessionLayer } = await requireCap(hub, CAP_ServiceStore).load({
            userId: '12345', serviceName: 'federation_counter', desiredSessionId: DEFAULT_ACCOUNT_SESSION_NAME,
            incrementalExpirity: true, defaultExpirityMs: DEFAULT_SESSION_EXPIRITY_MS,
        })
        assert.deepEqual(sessionLayer.data.state, { count: 2 })
        const confirm = async (command: string, args: Record<string, string>) => {
            const before = output().length
            assert.equal((await invoke(command, args)).success, true)
            const code = output().slice(before).match(/\/admin_confirm ([a-f0-9-]+)/)?.[1]
            assert.ok(code, output().slice(before))
            assert.equal((await invoke('admin_confirm', { code })).success, true)
        }
        await confirm('admin_plan', { plan: 'staging-plan', version: '1', currency: 'XTR', units: '10', days: '30', allowance: '1' })
        await confirm('admin_prepare', { action: 'plan-archive', target: 'staging-plan' })
        assert.equal(await ledger.planStatus('staging-plan'), 'archived')
        await confirm('admin_prepare', { action: 'plan-restore', target: 'staging-plan' })
        assert.equal(await ledger.planStatus('staging-plan'), 'active')
        const candidate = await managers.signupWithTelegram({ externalId: '12348', name: 'Staging candidate' })
        await invoke('become_operator', { note: 'One staging node' }, undefined, candidate.id)
        const applications = requireCap(hub, CAP_OperatorApplications)
        assert.equal((await applications.pending())[0]?.managerId, candidate.id)
        await confirm('admin_prepare', { action: 'operator-approve', target: candidate.id })
        assert.equal((await applications.pending()).length, 0)

        const provider = new TestPaymentProvider()
        const intake = new BillingPaymentIntake(ledger, provider)
        const runPaid = async (id: string, day: string) => {
            const start = new Date(`${day}T00:00:00Z`)
            setBillingTime(start)
            const checkout = await intake.openPurchase({
                id, accountId, provider: provider.id, amount: { units: 400_000, currency: 'RUB' }, credits: 2,
            })
            assert.ok(checkout.paymentId)
            provider.markPaid(checkout.paymentId)
            assert.equal(await intake.reconcile(checkout.paymentId), 'fulfilled')
            assert.equal((await invoke('federation_probe', {})).success, true)
            assert.equal(await ledger.balance(accountId), 0)
            assert.deepEqual(await ledger.servedCredits(start, new Date(start.getTime() + 1)), [
                { nodeId: node.nodeId, operatorManagerId: owner.id, credits: 2 },
            ])
            await confirm('admin_period', { day, fees: 'RUB=0' })
        }
        await runPaid('federation-period-fixture', '2025-01-15')
        const store = requireCap(hub, CAP_OperatorStatements)
        assert.equal((await store.drafts())[0]?.minorUnits, '120000')
        await confirm('admin_statement', { operation: 'approve', operator: owner.id, reference: '2025-01-01' })
        await confirm('admin_statement', { operation: 'record-paid', operator: owner.id, reference: 'staging-ref', currency: 'RUB' })
        assert.equal((await store.listForOperator(owner.id))[0]?.state, 'paid')
        await invoke('mynode', {}, undefined, owner.id)
        assert.match(output(), /2025-01-01 · 120000 RUB minor units · paid/)
        const settings = { currency: 'RUB', method: 'automatic', recipient: 'fixture-recipient', cap: '120000' }
        await invoke('my_payout', { ...settings, route: 'RU-RU-disabled' }, undefined, owner.id)
        assert.match(output(), /route after the cap: RU-RU-token/)
        const beforeSettings = output().length
        await invoke('my_payout', { ...settings, route: 'RU-RU-token' }, undefined, owner.id)
        assert.doesNotMatch(output().slice(beforeSettings), /fixture-recipient/)
        const settingsCode = output().slice(beforeSettings).match(/\/my_payout_confirm ([a-f0-9-]+)/)?.[1]
        assert.ok(settingsCode, output().slice(beforeSettings))
        await invoke('my_payout_confirm', { code: settingsCode }, undefined, candidate.id)
        assert.equal(await store.getPreference(owner.id, 'RUB'), undefined)
        await invoke('my_payout_confirm', { code: settingsCode }, undefined, owner.id)
        assert.equal((await store.getPreference(owner.id, 'RUB'))?.method, 'automatic')
        await runPaid('federation-auto-period-fixture', '2025-02-15')
        const auto = requireCap(hub, CAP_OperatorAutoPayout)
        assert.equal(await auto.processApproved(owner.id, 'RUB'), 'unavailable')
        await confirm('admin_statement', { operation: 'approve', operator: owner.id, reference: '2025-02-01' })
        assert.equal(await auto.processApproved(owner.id, 'RUB'), 'pending')
        assert.equal((await store.listForOperator(owner.id))[0]?.state, 'processing')
        assert.equal(await store.recordManualPayout(owner.id, 'RUB', 'duplicate-fixture', '120000'), undefined)
        assert.equal(await auto.processApproved(owner.id, 'RUB'), 'paid')
        assert.equal((await store.listForOperator(owner.id))[0]?.state, 'paid')
        assert.equal(await auto.processApproved(owner.id, 'RUB'), 'unavailable')
        await ledger.grant({ id: 'federation-allowlist', accountId, credits: 2 })
        await confirm('admin_prepare', { action: 'node-commands', target: node.nodeId, commandList: 'none' })
        assert.equal((await invoke('federation_probe', {})).success, false)
        assert.equal(await ledger.balance(accountId), 2)
        await confirm('admin_prepare', { action: 'node-commands', target: node.nodeId, commandList: 'federation_probe' })
        assert.equal((await invoke('federation_probe', {})).success, true)
        console.log('Federation smoke passed: owned node, private application, session seed and hub write-back, attribution, manual and simulated automatic payouts, and command restrictions.')
    },
}

const reportBot: StagingSuite = {
    reportBot: true,
    commands,
    commandCatalog: applicationProfile.commandCatalog,
    async smoke({ hub, invoke, managerId, nextFile, output }) {
        assert.ok(managerId)
        const accountId = accountPrincipalKey({ id: managerId })
        const ledger = requireCap(hub, CAP_BillingLedger)
        const greeting = await invoke('greet', { name: 'Ada', style: 'Formal' })
        assert.equal(greeting.success, true)
        assert.match(greeting.markup.text, /Good day, Ada/)
        const counter = await invoke('counter', { 'args/steps': '3' })
        assert.equal(counter.success, true, counter.markup.text)
        assert.match(counter.markup.text + output(), /Saved count: 3/)
        const { sessionLayer } = await requireCap(hub, CAP_ServiceStore).load({
            userId: '12345', serviceName: 'counter', desiredSessionId: DEFAULT_ACCOUNT_SESSION_NAME,
            incrementalExpirity: true, defaultExpirityMs: DEFAULT_SESSION_EXPIRITY_MS,
        })
        assert.deepEqual(sessionLayer.data.state, { count: 3 })
        const preview = await invoke('report_preview', {})
        assert.equal(preview.success, true)
        assert.match(preview.markup.text, /После возвратов: 945[^\d]000 → 920[^\d]000/)
        assert.match(preview.markup.text, /Маркетплейс: -53[^\d]000/)
        const scenario = await invoke('report_scenario', { reduction: '50' })
        assert.equal(scenario.success, true)
        assert.match(scenario.markup.text, /Оценка экономии: 35[^\d]813/)
        assert.equal((await invoke('report_export', { 'args/order': 'Total' })).success, false)

        const provider = new TestPaymentProvider()
        const intake = new BillingPaymentIntake(ledger, provider)
        const payment = await intake.openPurchase({
            id: 'report-smoke', accountId, provider: provider.id, amount: { currency: 'RUB', units: 2000 }, credits: 2,
        })
        assert.ok(payment.paymentId)
        provider.markPaid(payment.paymentId)
        assert.equal(await intake.reconcile(payment.paymentId), 'fulfilled')

        const storage = requireCap(hub, CAP_FileBackend)
        const input = Buffer.from([
            'period,channel,category,orders,revenue,refunds',
            '2026-03,Web,Books,2,100,10',
            '2026-04,Web,Books,3,200,40',
            '2026-04,Market,Books,1,100,20',
        ].join('\n') + '\n')
        const upload = () => storage.writeInput!({
            name: 'sales.csv', mime: 'text/csv', maxBytes: input.length, ttlSeconds: 60,
        }, (async function* () { yield input })())
        const ownReport = await invoke('report_compare', { document: 'sales.csv', breakdown: 'Категории' },
            new Map([['document', await upload()]]))
        assert.equal(ownReport.success, true, ownReport.markup.text)
        assert.match(ownReport.markup.text, /Books: \+150 после возвратов/)
        assert.match(ownReport.markup.text, /Оценка экономии: 10/)
        const result = await invoke('report_export', { 'args/document': 'sales.csv', 'args/breakdown': 'Каналы' },
            new Map([['args/document', await upload()]]))
        assert.equal(result.success, true, result.markup.text)
        const file = await nextFile()
        assert.equal(file.handle.name, 'sales-2026-03_2026-04.csv')
        assert.equal(file.bytes.toString(), [
            'group,previous_period,current_period,previous_orders,current_orders,previous_revenue,current_revenue,previous_refunds,current_refunds,previous_net,current_net,net_change',
            'Web,2026-03,2026-04,2,3,100,200,10,40,90,160,70',
            'Market,2026-03,2026-04,0,1,0,100,0,20,0,80,80',
        ].join('\n') + '\n')
        assert.equal(await ledger.balance(accountId), 0)
        console.log('Report Bot smoke passed: preview, purchase, paid remote CSV export, file delivery, and credit capture.')
    },
}

const telegramRelease: StagingSuite = {
    reportBot: true,
    commandCatalog: applicationProfile.commandCatalog,
    commands: [
        ...commands, ...telegramWorkflows.commands,
        // Force pagination with ordinary eligible commands on a single local node.
        ...Array.from({ length: 10 }, (_, index) => CmdOneShot({
            name: 'release_probe_' + index, description: 'Release pagination fixture',
            compatibilityId: 'staging.release.probe.' + index, version: '1.0.0',
            async invokable(ctx) { ctx.emit({ kind: 'message', text: 'Ready' }) },
        })),
    ],
    async smoke({ hub, managerId, output, typeCommand, invoke }) {
        assert.ok(managerId)
        const member = await requireCap(hub, CAP_ManagerRepo).signupWithTelegram({
            externalId: '12346', name: 'Regular tester', locale: 'ru',
        })
        for (const [id, name] of [[managerId, 'Ada'], [member.id, 'Анна']]) {
            const greeting = await typeCommand('/greet name=' + name + ' style=Formal', id)
            assert.ok(greeting.success, greeting.markup.text)
            assert.ok((greeting.markup.text + output()).includes('Good day, ' + name))
        }
        const start = output().length
        for (const command of ['/admin_availability 2', '/admin_prepare ban ' + managerId]) {
            const denied = await typeCommand(command, member.id)
            assert.equal(denied.success, false)
        }
        assert.doesNotMatch(output().slice(start), /Availability|admin_confirm|release_probe/)
        assert.equal((await requireCap(hub, CAP_ManagerRepo).findById(managerId))?.status, 'active')
        const page = async (number: number) => {
            const offset = output().length
            const result = await typeCommand('/admin_availability ' + number, managerId)
            assert.ok(result.success, result.markup.text)
            return output().slice(offset)
        }
        const first = await page(1)
        const second = await page(2)
        assert.match(first, /Next \/admin_availability 2/)
        assert.match(second, /Previous \/admin_availability 1/)
        const probes = (first + second).match(/\/release_probe_\d+/g) ?? []
        assert.deepEqual(probes.sort(), Array.from({ length: 10 }, (_, i) => '/release_probe_' + i))
        assert.equal(await page(999), first)

        const results = await Promise.all([managerId, member.id].map(id =>
            invoke('counter', { 'args/steps': '3' }, undefined, id)))
        for (const result of results) assert.ok(result.success, result.markup.text)
        for (const userId of ['12345', '12346']) {
            const { sessionLayer } = await requireCap(hub, CAP_ServiceStore).load({
                userId, serviceName: 'counter', desiredSessionId: DEFAULT_ACCOUNT_SESSION_NAME,
                incrementalExpirity: true, defaultExpirityMs: DEFAULT_SESSION_EXPIRITY_MS,
            })
            assert.deepEqual(sessionLayer.data.state, { count: 3 })
        }
        console.log('Telegram release smoke passed: typed dispatch, role checks, pagination and concurrent counters.')
    },
}

const builtins = new Map<string, StagingSuite>([
    ['telegram-workflows', telegramWorkflows],
    ['telegram-release', telegramRelease],
    ['basic', basic],
    ['report-bot', reportBot],
    ['billing-and-credits', billing],
    ['node-federation', federation],
])

export function loadScenario(name: string): StagingSuite {
    const scenario = builtins.get(name)
    if (!scenario) throw new Error(`Unknown smoke scenario "${name}". Choose ${[...builtins.keys()].join(', ')}.`)
    return scenario
}

export const scenarioNames = [...builtins.keys()]
