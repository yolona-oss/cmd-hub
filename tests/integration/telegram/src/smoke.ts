import 'reflect-metadata'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { provisionNode, launchNode } from '@cmd-hub/sales-report-demo'
import { setTimeout as delay } from 'node:timers/promises'
import { CAP_BillingLedger, CAP_OperatorStatements, CAP_OperatorTransferProvider, CAP_ManagerRepo, CmdArgumentProxy, accountPrincipalKey, argBranch, argument, requireCap, type BaseUIContext, type FileHandle, type IUI, type ManagerRecord } from '@cmd-hub/common'
import { CAP_InvocationSessionSeeder, CAP_RemoteCmdInvoker, CmdDispatcher, CmdHubApp, CmdNodeClientMiddleware, GrpcServerMiddleware, NodeFederationMiddleware } from '@cmd-hub/core'
import { GridFsStorageMiddleware, MongoStorageMiddleware } from '@cmd-hub/storage-mongo'
import { z } from 'zod'
import { TelegramUI } from '@cmd-hub/ui-telegram'
import { verifyPaymentRecovery, verifyPayoutRecovery } from './payment-recovery'
import { loadScenario, scenarioNames } from './scenarios'

function installFederationFixtures(hub: CmdHubApp) {
    const transfers = new Set<string>()
    hub.provide(CAP_OperatorTransferProvider, {
        id: 'staging-transfer', currencies: ['RUB'],
        routes: [{
            senderCountry: 'RU', recipientCountry: 'RU', currency: 'RUB', method: 'token', opaque: true,
            accepts: value => value === 'fixture-recipient',
        }],
        async transfer(input) {
            if (!transfers.has(input.id)) {
                transfers.add(input.id)
                return { status: 'pending' }
            }
            return { status: 'paid', reference: `fixture-${input.id}` }
        },
    })
    hub.provide(CAP_InvocationSessionSeeder, async ({ command }) =>
        command === 'federation_probe' ? { locale: 'ru' } : undefined,
    )
}

async function smoke(name: string) {
    const suite = loadScenario(name)
    const telegramContext = suite.billingSmoke || suite.reportBot
    const federation = suite.reportBot
        ? { applicationsOpen: true, managedSessions: { report_export: [], counter: ['state.count'] } }
        : suite.federationSmoke ? {
            automaticPayouts: true, applicationsOpen: true, managedSessions: { federation_counter: ['state.count'] },
            payoutPolicy: { provider: 'staging-transfer', senderCountry: 'RU', recipients: { RU: ['token'] } },
        } : undefined
    const { MongoMemoryReplSet } = await import('mongodb-memory-server')
    const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
    const dir = await mkdtemp(join(tmpdir(), 'cmdhub-smoke-'))
    const file = join(dir, 'node.json')
    try {
        let output = ''
        let receiveFile!: (file: { handle: FileHandle; bytes: Buffer }) => void
        const returnedFile = new Promise<{ handle: FileHandle; bytes: Buffer }>(resolve => { receiveFile = resolve })
        const dispatcher = new CmdDispatcher<BaseUIContext>()
        const ui: IUI<BaseUIContext, CmdDispatcher<BaseUIContext>> & {
            federationRequires: TelegramUI['federationRequires']
            onAppAttach(): Promise<void>
        } = {
            ContextType: () => telegramContext ? 'telegram' : 'staging-smoke',
            federationRequires: new TelegramUI().federationRequires,
            dispatcher,
            async onAppAttach() { dispatcher.done() },
            isRunning: () => true,
            isInitialized: () => true,
            lock: () => true,
            unlock: () => true,
            max_message_width: () => 80,
            consolePrintCommands() {},
            async run() {},
            async terminate() {},
            async sendMessage(_user, text) { output += text; return '1' },
            async editMessage(_user, _message, text) { output += text },
            async deleteMessage() {},
            async onFile(_user, handle, bytes) {
                const chunks: Buffer[] = []
                for await (const chunk of bytes) chunks.push(chunk)
                receiveFile({ handle, bytes: Buffer.concat(chunks) })
            },
        }
        let billingTime: Date | undefined
        const bindAddress = '127.0.0.1:0'
        const hub = new CmdHubApp({
            name: 'cmdhub-telegram-smoke',
            configPath: '', baseSchema: z.object({}),
            commandCatalog: suite.commandCatalog,
            inlineConfig: {
                storage: { url: mongo.getUri('cmdhub_telegram_example_smoke'), billingLedger: !!telegramContext },
                access: { masterTelegramIds: ['12345'] },
                federation,
                grpc: { bindAddress },
                gridfs: { bindAddress, publicBaseUrl: 'http://127.0.0.1:0' },
            },
        }).use(new MongoStorageMiddleware(() => billingTime ?? new Date()))
            .use(new GridFsStorageMiddleware())
            .use(new GrpcServerMiddleware({ insecure: true }))
            .use(new CmdNodeClientMiddleware())
            .useUI(ui)
        if (federation) hub.use(new NodeFederationMiddleware())
        if (suite.federationSmoke) installFederationFixtures(hub)
        // Exercise the demo's normal worker on the default run.
        const worker = name === 'report-bot' ? undefined : require.resolve('./worker')
        let stopNode: (() => Promise<void>) | undefined
        try {
            await hub.Initialize()
            const owner = suite.federationSmoke
                ? await requireCap(hub, CAP_ManagerRepo).signupWithTelegram({ externalId: '12347', name: 'Staging operator' })
                : undefined
            await provisionNode(hub, file, owner?.id)
            stopNode = await launchNode(hub, file, worker, worker ? ['--suite', name] : [])
            await hub.run()
            if (suite.smoke) {
                const manager = telegramContext && await requireCap(hub, CAP_ManagerRepo).signupWithTelegram({
                    externalId: '12345', name: 'Billing tester', locale: 'en',
                })
                const privateChat = (actor: ManagerRecord) => ({
                    type: 'telegram', manager: actor, chat: { type: 'private' },
                    reply: async (message: string) => { output += message },
                })
                await suite.smoke({
                    hub,
                    output: () => output,
                    setBillingTime: time => { billingTime = time },
                    nextFile: () => Promise.race([
                        returnedFile,
                        delay(5000, undefined, { ref: false }).then(() => { throw new Error('The UI did not receive an output file') }),
                    ]),
                    managerId: manager ? manager.id : undefined,
                    typeCommand: async (text, id) => {
                        const actor = await requireCap(hub, CAP_ManagerRepo).findById(id)
                        if (!actor) throw new Error('Unknown staging tester')
                        return dispatcher.handleCommand(text.slice(1).split(' ')[0], text, privateChat(actor), ui)
                    },
                    invoke: async (command, args, inputFiles, otherManagerId) => {
                        const actor = otherManagerId ? await requireCap(hub, CAP_ManagerRepo).findById(otherManagerId) : manager
                        if (!actor) return requireCap(hub, CAP_RemoteCmdInvoker).invoke({
                            command, args, inputFiles, userId: 'staging-smoke', uiName: ui.ContextType(),
                            uiHandle: { ctx: {}, uiImpl: ui },
                        })
                        const raw = new Map(Object.entries(args))
                        return dispatcher.executeCompiled(accountPrincipalKey(actor), {
                            command, proxy: new CmdArgumentProxy(raw, dispatcher.getCommandTree(command) ?? argBranch({})), raw, inputFiles,
                        }, privateChat(actor), ui)
                    },
                })
                if (suite.federationSmoke) {
                    await verifyPaymentRecovery(requireCap(hub, CAP_BillingLedger))
                    await verifyPayoutRecovery(requireCap(hub, CAP_OperatorStatements))
                    console.log('Payment recovery passed with simulated YooKassa responses.')
                }
            } else {
                console.log('Staging smoke passed: the hub and node started and registered.')
            }
        } finally {
            try { await stopNode?.() } finally { await hub.terminate() }
        }
    } finally {
        await rm(dir, { recursive: true, force: true })
        await mongo.stop()
    }
}

async function main() {
    const name = argument('--suite', z.enum(['all', ...scenarioNames]).default('report-bot'))
    for (const scenario of name === 'all' ? scenarioNames : [name]) await smoke(scenario)
}

void main().catch(error => {
    console.error('Smoke failed:', error instanceof Error ? error.message : 'unknown error')
    process.exitCode = 1
})
