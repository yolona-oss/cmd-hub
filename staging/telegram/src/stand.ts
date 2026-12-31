import 'reflect-metadata'
import { fork, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { CAP_OperatorTransferProvider, CAP_ManagerRepo, CmdArgumentProxy, accountPrincipalKey, argBranch, requireCap, type BaseUIContext, type FileHandle, type IUI } from '@cmd-hub/common'
import { CAP_InvocationSessionSeeder, NodeFederationMiddleware, CAP_RemoteCmdInvoker, CmdDispatcher, CmdHubApp, CmdNodeClientMiddleware, GrpcServerMiddleware } from '@cmd-hub/core'
import { GridFsStorageMiddleware, MongoStorageMiddleware } from '@cmd-hub/storage-mongo'
import { CAP_CmdNodeRegistry, CAP_GrpcBoundAddress } from '@cmd-hub/transport'
import { syncTelegramWelcomeBanner, TelegramUI, TelegramWelcomeBannerSchema } from '@cmd-hub/ui-telegram'
import { z } from 'zod'
import type { NodeLaunch } from './node'
import { loadSuite, type SuiteSelection, type StagingSuite } from './suite'

const Settings = z.object({
    telegramBotToken: z.string().regex(/^\d+:[A-Za-z0-9_-]+$/),
    testerTelegramIds: z.array(z.string().regex(/^[1-9]\d*$/)).min(1),
    mongoUrl: z.string().regex(/^mongodb:\/\/127\.0\.0\.1:\d+\/cmdhub_telegram_staging(?:_[A-Za-z0-9_]+)?\?/),
    hubPort: z.number().int().min(1024).max(65535),
    uploadPort: z.number().int().min(1024).max(65535),
    suite: z.string().default('telegram-workflows'),
    suiteModule: z.string().optional(),
    customHome: z.boolean().optional(),
    telegramTestEnvironment: z.boolean().default(false),
    welcomeBanner: TelegramWelcomeBannerSchema.optional(),
    masterTelegramIds: z.array(z.string().regex(/^[1-9]\d*$/)).default([]),
    operatorTelegramId: z.string().regex(/^[1-9]\d*$/).optional(),
    starsPackages: z.record(z.string().regex(/^[A-Za-z0-9_-]{1,36}$/), z.object({
        stars: z.number().int().positive().safe(), credits: z.number().int().positive().safe(),
    })).default({}),
})

const SavedNode = z.object({
    nodeId: z.string().uuid(),
    token: z.string().regex(/^[a-f0-9]{64}$/),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
})

type Settings = z.infer<typeof Settings>

function makeHub(settings: Pick<Settings, 'mongoUrl' | 'hubPort' | 'uploadPort'>, suite: StagingSuite, live?: Settings, billingClock?: () => Date) {
    const billing = suite.billingSmoke || !!suite.reportBot
    if (live && suite.billingSmoke) throw new Error('The billing suite uses simulated payments in smoke mode')
    const hub = new CmdHubApp({
        name: live ? 'cmdhub-telegram-staging-hub' : 'cmdhub-telegram-staging-smoke',
        configPath: '',
        baseSchema: z.object({}),
        inlineConfig: {
            storage: { url: settings.mongoUrl, billingLedger: billing },
            ...(billing ? { access: { masterTelegramIds: live?.masterTelegramIds ?? ['12345'] } } : {}),
            ...(suite.reportBot ? { federation: { applicationsOpen: true, managedSessions: { report_export: [] } } } : {}),
            ...(suite.federationSmoke ? { federation: { automaticPayouts: true, applicationsOpen: true, managedSessions: { federation_counter: ['state.count'] } } } : {}),
            grpc: { bindAddress: `127.0.0.1:${settings.hubPort}` },
            gridfs: {
                bindAddress: `127.0.0.1:${settings.uploadPort}`,
                publicBaseUrl: `http://127.0.0.1:${settings.uploadPort}`,
            },
            ...(live ? { telegram: {
                botToken: live.telegramBotToken,
                botName: suite.reportBot ? 'Разбор продаж' : 'cmd-hub Telegram staging',
                ...(suite.reportBot ? { starsPackages: live.starsPackages } : {}),
                ...suite.telegram,
                welcomeBanner: live.welcomeBanner,
            } } : {}),
        },
        commandCatalog: suite.commandCatalog,
    }).use(new MongoStorageMiddleware(billingClock))
        .use(new GridFsStorageMiddleware())
        .use(new GrpcServerMiddleware({ insecure: true }))
        .use(new CmdNodeClientMiddleware())

    if (suite.reportBot || suite.federationSmoke) hub.use(new NodeFederationMiddleware())
    if (suite.federationSmoke) {
        const transfers = new Set<string>()
        hub.provide(CAP_OperatorTransferProvider, {
            id: 'staging-transfer', currencies: ['RUB'],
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
    if (!live) return hub
    const telegram = new TelegramUI(live.telegramBotToken, undefined, { testEnv: live.telegramTestEnvironment }).hideRunPanelFor(...(suite.hiddenRunPanels ?? []))
    const testers = new Set(live.testerTelegramIds)
    telegram.bot.use(async (ctx, next) => {
        if (ctx.chat?.type === 'private' && ctx.from && testers.has(String(ctx.from.id))) await next()
    })
    if ((live.customHome ?? suite.reportBot) && suite.customFlow) telegram.useFlow(suite.customFlow)
    return hub.useUI(telegram)
}

async function provision(hub: CmdHubApp, keepIdentity: boolean, operatorManagerId?: string, file = '.local/node.json'): Promise<Omit<NodeLaunch, 'selection'>> {
    const registry = requireCap(hub, CAP_CmdNodeRegistry)
    const address = requireCap(hub, CAP_GrpcBoundAddress)
    if (keepIdentity) {
        try {
            const saved = SavedNode.parse(JSON.parse(await readFile(file, 'utf8')))
            const existing = await registry.get(saved.nodeId)
            if (existing) {
                if (existing.state !== 'ACTIVE') throw new Error('The saved staging node is not active')
                if ((existing.operatorManagerId ?? undefined) !== operatorManagerId) {
                    throw new Error('Configured operator differs from the saved staging node owner. Use a fresh staging configuration.')
                }
                return { ...saved, address }
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
    }

    const fingerprint = randomBytes(32).toString('hex')
    const { nodeId, token } = await registry.provision({
        nodeName: 'telegram-staging-node', certFingerprint: fingerprint, createdVia: 'manual', autoActivate: true, operatorManagerId,
    })
    if (keepIdentity) {
        await mkdir('.local', { recursive: true, mode: 0o700 })
        await writeFile(file, JSON.stringify({ nodeId, token, fingerprint }), { mode: 0o600 })
    }
    return { address, nodeId, token, fingerprint }
}

async function waitForNode(child: ChildProcess, launch: NodeLaunch): Promise<void> {
    let timer: NodeJS.Timeout | undefined
    try {
        await new Promise<void>((resolve, reject) => {
            timer = setTimeout(() => reject(new Error('The staging node did not register in time')), 20_000)
            child.once('message', message => { if (message === 'ready') resolve() })
            child.once('error', reject)
            child.once('exit', () => reject(new Error('The staging node exited before registration')))
            child.send(launch, error => { if (error) reject(error) })
        })
    } finally {
        clearTimeout(timer)
    }
}

async function stopNode(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return
    const done = once(child, 'exit')
    if (child.connected) child.disconnect()
    const timer = setTimeout(() => child.kill('SIGTERM'), 4000)
    try { await done } finally { clearTimeout(timer) }
}

async function withStand(
    hub: CmdHubApp, keepIdentity: boolean, selection: SuiteSelection, work: (child: ChildProcess) => Promise<void>,
    provisionOwner?: () => Promise<string>, identityFile?: string,
): Promise<void> {
    let child: ChildProcess | undefined
    try {
        await hub.Initialize()
        const launch = await provision(hub, keepIdentity, await provisionOwner?.(), identityFile)
        child = fork(path.join(__dirname, 'node.js'))
        await waitForNode(child, { ...launch, selection })
        await hub.run()
        await work(child)
    } finally {
        try { if (child) await stopNode(child) } finally { await hub.terminate() }
    }
}

function argument(flag: string) {
    const index = process.argv.indexOf(flag)
    if (index < 0) return undefined
    const value = process.argv[index + 1]
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`)
    return value
}

async function smoke(): Promise<void> {
    const modulePath = argument('--suite-module')
    const selection = { name: argument('--suite') ?? 'telegram-workflows', modulePath: modulePath ? path.resolve(modulePath) : undefined }
    const suite = loadSuite(selection)
    const { MongoMemoryReplSet } = await import('mongodb-memory-server')
    const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
    try {
        let output = ''
        let receiveFile!: (file: { handle: FileHandle; bytes: Buffer }) => void
        const returnedFile = new Promise<{ handle: FileHandle; bytes: Buffer }>(resolve => { receiveFile = resolve })
        const dispatcher = new CmdDispatcher<BaseUIContext>()
        const ui: IUI<BaseUIContext, CmdDispatcher<BaseUIContext>> & {
            federationRequires: TelegramUI['federationRequires']
            onAppAttach(): Promise<void>
        } = {
            ContextType: () => suite.billingSmoke || suite.reportBot ? 'telegram' : 'staging-smoke',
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
        const hub = makeHub({ mongoUrl: mongo.getUri('cmdhub_telegram_staging'), hubPort: 0, uploadPort: 0 }, suite,
            undefined, () => billingTime ?? new Date()).useUI(ui)
        await withStand(hub, false, selection, async () => {
            if (suite.smoke) {
                const manager = (suite.billingSmoke || suite.reportBot) && await requireCap(hub, CAP_ManagerRepo).signupWithTelegram({
                    externalId: '12345', name: 'Billing tester', locale: 'en',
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
                    invoke: async (command, args, inputFiles, otherManagerId) => {
                        const actor = otherManagerId ? await requireCap(hub, CAP_ManagerRepo).findById(otherManagerId) : manager
                        if (!actor) return requireCap(hub, CAP_RemoteCmdInvoker).invoke({
                            command, args, inputFiles, userId: 'staging-smoke', uiName: ui.ContextType(),
                            uiHandle: { ctx: {}, uiImpl: ui },
                        })
                        const ctx = {
                            type: 'telegram', manager: actor, chat: { type: 'private' },
                            reply: async (text: string) => { output += text },
                        }
                        const raw = new Map(Object.entries(args))
                        return dispatcher.executeCompiled(accountPrincipalKey(actor), {
                            command, proxy: new CmdArgumentProxy(raw, dispatcher.getCommandTree(command) ?? argBranch({})), raw, inputFiles,
                        }, ctx, ui)
                    },
                })
            } else {
                console.log('Staging smoke passed: the hub and node started and registered.')
            }
        }, suite.federationSmoke ? async () => {
            const owner = await requireCap(hub, CAP_ManagerRepo).signupWithTelegram({ externalId: '12347', name: 'Staging operator' })
            return owner.id
        } : undefined)
    } finally {
        await mongo.stop()
    }
}

async function readConfig(): Promise<unknown> {
    const configFile = argument('--config') ?? 'config.json'
    return JSON.parse(await readFile(configFile, 'utf8'))
}

async function publishWelcomeBanner(): Promise<void> {
    const settings = Settings.pick({
        telegramBotToken: true, telegramTestEnvironment: true, welcomeBanner: true,
    }).parse(await readConfig())
    if (!settings.welcomeBanner) throw new Error('Set welcomeBanner in the staging config before publishing')
    const telegram = new TelegramUI(settings.telegramBotToken, undefined, { testEnv: settings.telegramTestEnvironment })
    await syncTelegramWelcomeBanner(telegram.bot.telegram, settings.welcomeBanner)
    console.log('Telegram welcome banner is up to date.')
}

async function live(): Promise<void> {
    const parsed = Settings.safeParse(await readConfig())
    if (!parsed.success) {
        throw new Error(`Invalid staging config fields: ${parsed.error.issues.map(issue => issue.path.join('.')).join(', ')}`)
    }
    const settings = parsed.data
    const selection = {
        name: settings.suite,
        modulePath: settings.suiteModule ? path.resolve(settings.suiteModule) : undefined,
    }
    const suite = loadSuite(selection)
    const { operatorTelegramId, masterTelegramIds, testerTelegramIds } = settings
    if (suite.reportBot && [...masterTelegramIds, ...(operatorTelegramId ? [operatorTelegramId] : [])]
        .some(id => !testerTelegramIds.includes(id))) {
        throw new Error('Report Bot master and operator IDs must be included in testerTelegramIds')
    }
    const hub = makeHub(settings, suite, settings)
    await withStand(hub, true, selection, async child => {
        if (child.exitCode !== null || child.signalCode !== null) throw new Error('The staging node exited')
        console.log('Staging node registered. Waiting for the Telegram bot to finish connecting.')
        await new Promise<void>((resolve, reject) => {
            const stop = () => { resolve() }
            process.once('SIGINT', stop)
            process.once('SIGTERM', stop)
            child.once('exit', () => reject(new Error('The staging node exited')))
        })
    }, suite.reportBot && operatorTelegramId ? async () => {
        const managers = requireCap(hub, CAP_ManagerRepo)
        const owner = await managers.findByTelegramId(operatorTelegramId)
            ?? await managers.signupWithTelegram({ externalId: operatorTelegramId, name: 'Report Bot operator' })
        return owner.id
    } : undefined, suite.reportBot ? '.local/report-bot-node.json' : undefined)
}

const run = process.argv.includes('--smoke') ? smoke
    : process.argv.includes('--sync-welcome-banner') ? publishWelcomeBanner
    : live
void run().catch(error => {
    console.error('Staging failed:', error instanceof Error ? error.message : 'unknown error')
    process.exitCode = 1
})
