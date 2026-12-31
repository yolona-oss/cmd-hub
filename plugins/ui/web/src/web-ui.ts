import express from 'express'
import http from 'http'
import path from 'path'
import { Server as SocketIOServer, Socket } from 'socket.io'
import { z } from 'zod'
import { verifyTelegramLogin } from './telegram-login'

import { WebContext } from './types/context'
import { IWebUIPlugin } from './types/plugin'
import { BaseUI } from '@cmd-hub/core'
import { CmdDispatcher } from '@cmd-hub/core'
import { IMarkupOption } from '@cmd-hub/core'
import { CBDescriptorCompiler } from '@cmd-hub/core'
import { CAP_YooKassaNotifications, CmdHubApp, type YooKassaNotifications } from '@cmd-hub/core'
import {
    LockManager,
    log,
    registerBuiltinRenderers,
    walkArgLeaves,
    type ArgTree,
    BUILTIN_COMPAT_PREFIX,
    BUILTIN_VERSION,
    type MessageOptions,
    type ManagerRecord,
    type AppLike,
    type UiUiMessageKindPlugin,
    readConfigSlice,
    accountPrincipalKey,
} from '@cmd-hub/common'

/** Serialized leaf descriptor shipped to the browser. Keys are the
 *  full slash-delimited dot-paths so the browser can ship them straight
 *  back as form-submission keys. */
interface SerializedLeaf {
    path: string
    type: 'positional' | 'standalone' | 'pair'
    position?: number
    required: boolean
    description: string
    default?: string
    choices: string[]
}

function flattenTree(tree: ArgTree): SerializedLeaf[] {
    const out: SerializedLeaf[] = []
    for (const { pathKey, leaf } of walkArgLeaves(tree)) {
        out.push({
            path: pathKey,
            type: leaf.position > 0 ? 'positional' : leaf.standalone ? 'standalone' : 'pair',
            position: leaf.position > 0 ? leaf.position : undefined,
            required: leaf.required,
            description: leaf.description,
            default: leaf.default,
            choices: [...leaf.choices],
        })
    }
    return out
}
import crypto from 'crypto'

/** Web text renderer: emit JSON so the browser can apply CSS classes by
 *  severity. Plain text without severity stays plain text — no JSON
 *  envelope — so test harnesses and curl users keep readable output. */
const WebTextKind: UiUiMessageKindPlugin<{ text: string }, string> = {
    kind: 'text',
    compatibilityId: `${BUILTIN_COMPAT_PREFIX}.text`,
    version: BUILTIN_VERSION,
    render: (payload, ctx) => {
        if (!ctx.severity) return payload.text
        return JSON.stringify({ kind: 'text', severity: ctx.severity, text: payload.text })
    },
}

const SESSION_COOKIE = '__Host-cmdhub-session'
const LOGIN_COOKIE = '__Host-cmdhub-login'
const SESSION_TTL_MS = 24 * 60 * 60 * 1000
const LOGIN_TTL_MS = 5 * 60 * 1000
const cookieOptions = { httpOnly: true, secure: true, sameSite: 'strict', path: '/' } as const

function readCookie(header: string | undefined, name: string): string | undefined {
    const value = header?.split(';').map(part => part.trim())
        .find(part => part.startsWith(name + '='))?.slice(name.length + 1)
    return value && /^[a-f0-9]{64}$/.test(value) ? value : undefined
}

interface AuthenticatedSocket extends Socket {
    manager?: ManagerRecord
    sessionToken?: string
}

export class WebUI extends BaseUI<WebContext> {
    private app: express.Express
    private server: http.Server
    private io: SocketIOServer
    private port: number
    private isActive = false
    private sockets = new Map<string, AuthenticatedSocket>()
    private userSockets = new Map<string, Set<string>>()

    readonly namespace = 'web'
    readonly schema = z.object({
        origin: z.string().url().refine(value => {
            const url = new URL(value)
            return url.protocol === 'https:' && url.origin === value
        }, 'Origin must be an HTTPS origin without a trailing slash'),
        botUsername: z.string().regex(/^[A-Za-z0-9_]+$/),
        botToken: z.string().min(1).optional(),
    })

    private yookassaNotifications?: YooKassaNotifications
    private loginConfig?: { origin: string; botUsername: string; botToken: string }
    private readonly sessions = new Map<string, { managerId: string; expiresAt: number }>()
    private readonly loginAttempts = new Map<string, number>()
    private readonly usedAssertions = new Map<string, number>()
    private sweepTimer?: ReturnType<typeof setInterval>

    constructor(
        port: number,
        public readonly dispatcher: CmdDispatcher<WebContext>,
    ) {
        super()
        this.port = port
        this.app = express()
        this.server = http.createServer(this.app)
        this.io = new SocketIOServer(this.server, {
            allowRequest: (req, callback) => {
                const origin = req.headers.origin
                const allowed = origin === undefined
                    ? req.headers['sec-fetch-site'] === 'same-origin'
                    : origin === this.loginConfig?.origin
                callback(null, allowed)
            },
        })

        this.setInitialized()
    }

    async onAppAttach(app: AppLike): Promise<void> {
        this.yookassaNotifications = app.get(CAP_YooKassaNotifications)
        this.attachReposFromApp(app)
        const cfg = readConfigSlice(app, this)
        const telegram = (app.config as { telegram?: { botToken?: string } }).telegram
        const botToken = cfg.botToken ?? telegram?.botToken
        if (!botToken) throw new Error('WebUI requires web.botToken or telegram.botToken')
        if (cfg.botToken && telegram?.botToken && cfg.botToken !== telegram.botToken) {
            throw new Error('WebUI and TelegramUI must use the same bot')
        }
        this.loginConfig = { origin: cfg.origin, botUsername: cfg.botUsername, botToken }
        // Plan A: text-mode renderers identical to CLI. The Plan B
        // browser-side React runtime will register a richer renderer
        // that emits `{component, props}` JSON and let the browser dispatch
        // through its own component registry.
        if (app instanceof CmdHubApp) {
            const registry = app.uiMessageRegistryFor(this)
            registerBuiltinRenderers(registry, ['markdown', 'list', 'kv', 'link'])
            registry.register(WebTextKind)
        }
    }

    // --- BaseUI abstract implementations ---

    protected async sendMessageImpl(user_id: string, message: string, mk_opts?: IMarkupOption[], options?: MessageOptions): Promise<string> {
        const msgId = crypto.randomUUID()
        const payload: Record<string, unknown> = { id: msgId, text: message, markup: mk_opts }
        if (options?.parseMode) payload.parseMode = options.parseMode
        await this.emitToUser(user_id, 'message', payload)
        return msgId
    }

    protected async editMessageImpl(user_id: string, message_id: string, message?: string, mk_opts?: IMarkupOption[], options?: MessageOptions): Promise<void> {
        const payload: Record<string, unknown> = { id: message_id, text: message, markup: mk_opts }
        if (options?.parseMode) payload.parseMode = options.parseMode
        await this.emitToUser(user_id, 'message:edit', payload)
    }

    protected async deleteMessageImpl(user_id: string, message_id: string): Promise<void> {
        await this.emitToUser(user_id, 'message:delete', { id: message_id })
    }

    max_message_width(): number { return 80 }

    consolePrintCommands(): void {
        log.info('WebUI commands:', this.dispatcher.toUICommands().map(c => c.command))
    }

    lock(_: LockManager): boolean { return true }
    unlock(_: LockManager): boolean { return true }
    ContextType(): string { return 'web' }
    isRunning(): boolean { return this.isActive }

    // --- Lifecycle ---

    async run(): Promise<void> {
        if (this.isActive) throw new Error('WebUI already running')

        this.requireSlice(this.loginConfig, 'run', 'web login configuration')

        this.setupRoutes()
        this.setupSocketAuth()
        this.setupSocketHandlers()

        await this.initPlugins()

        for (const p of this.plugins) {
            const wp = p as IWebUIPlugin
            if (wp.setupRoutes) wp.setupRoutes(this.app)
        }

        await new Promise<void>((resolve) => {
            this.server.listen(this.port, () => {
                log.info(`WebUI listening on port ${this.port}`)
                resolve()
            })
        })

        this.sweepTimer = setInterval(() => {
            const now = Date.now()
            for (const [token, session] of this.sessions) {
                if (session.expiresAt <= now) this.revokeSession(token)
            }
            for (const store of [this.loginAttempts, this.usedAssertions]) {
                for (const [key, expiresAt] of store) {
                    if (expiresAt <= now) store.delete(key)
                }
            }
        }, 60_000)
        this.sweepTimer.unref()
        this.isActive = true
    }

    async terminate(): Promise<void> {
        if (!this.isActive) return
        clearInterval(this.sweepTimer)
        this.sessions.clear()
        this.loginAttempts.clear()
        this.usedAssertions.clear()
        this.io.close()
        this.server.close()
        await this.terminatePlugins()
        await this.dispatcher.stopAllServices()
        this.isActive = false
        log.info('WebUI stopped')
    }

    // --- Routes ---

    private setupRoutes(): void {
        this.app.post('/api/billing/yookassa/notifications',
            (_req: express.Request, res: express.Response, next: express.NextFunction) => {
                if (!this.yookassaNotifications) {
                    res.status(404).end()
                    return
                }
                next()
            },
            express.json({ limit: '16kb' }),
            async (req: express.Request, res: express.Response) => {
                res.status(await this.yookassaNotifications!.accept(req.body)).end()
            },
            (error: { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
                res.status(error.status === 413 ? 413 : error.status === 400 ? 400 : 503).end()
            },
        )
        this.app.use(express.json({ limit: '16kb' }))

        const publicDir = path.join(__dirname, 'public')
        this.app.use(express.static(publicDir))
        const config = this.requireSlice(this.loginConfig, 'setupRoutes', 'web login configuration')

        this.app.use('/api/auth', (_req, res, next) => {
            res.set('Cache-Control', 'no-store')
            next()
        })

        this.app.get('/api/auth/session', async (req, res) => {
            const manager = await this.resolveSession(readCookie(req.headers.cookie, SESSION_COOKIE))
            if (!manager) {
                res.sendStatus(401)
                return
            }
            res.json({ name: manager.name })
        })

        this.app.post('/api/auth/attempt', (req, res) => {
            if (req.headers.origin !== config.origin) {
                res.sendStatus(403)
                return
            }
            const previous = readCookie(req.headers.cookie, LOGIN_COOKIE)
            if (previous) this.loginAttempts.delete(previous)
            const attempt = crypto.randomBytes(32).toString('hex')
            this.loginAttempts.set(attempt, Date.now() + LOGIN_TTL_MS)
            res.cookie(LOGIN_COOKIE, attempt, { ...cookieOptions, maxAge: LOGIN_TTL_MS })
            res.json({ attempt, botUsername: config.botUsername })
        })

        this.app.post('/api/auth/telegram', async (req, res) => {
            if (req.headers.origin !== config.origin) {
                res.sendStatus(403)
                return
            }
            const attempt = readCookie(req.headers.cookie, LOGIN_COOKIE)
            const now = Date.now()
            if (!attempt || req.body?.attempt !== attempt || (this.loginAttempts.get(attempt) ?? 0) <= now) {
                res.status(401).json({ error: 'Your login attempt expired. Reload the page and try again.' })
                return
            }
            const identity = verifyTelegramLogin(req.body?.user, config.botToken, now)
            if (!identity || (this.usedAssertions.get(identity.assertion) ?? 0) > now) {
                res.status(401).json({ error: 'Telegram sign-in could not be verified.' })
                return
            }
            this.loginAttempts.delete(attempt)
            this.usedAssertions.set(identity.assertion, identity.expiresAt)
            res.clearCookie(LOGIN_COOKIE, cookieOptions)

            const manager = await this.requireRepos('Telegram sign-in').manager.signupWithTelegram({
                externalId: identity.externalId,
                name: identity.displayName,
            })
            if (manager.status !== 'active') {
                res.status(403).json({ error: 'This account is banned.' })
                return
            }
            const previous = readCookie(req.headers.cookie, SESSION_COOKIE)
            if (previous) this.revokeSession(previous)

            const token = crypto.randomBytes(32).toString('hex')
            this.sessions.set(token, { managerId: manager.id, expiresAt: Date.now() + SESSION_TTL_MS })
            res.cookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge: SESSION_TTL_MS })
            res.json({ ok: true })
        })

        this.app.post('/api/auth/logout', (req, res) => {
            if (req.headers.origin !== config.origin) {
                res.sendStatus(403)
                return
            }
            const token = readCookie(req.headers.cookie, SESSION_COOKIE)
            if (token) this.revokeSession(token)
            res.clearCookie(SESSION_COOKIE, cookieOptions)
            res.json({ ok: true })
        })

        this.app.get('/api/commands', async (req, res) => {
            const manager = await this.resolveSession(readCookie(req.headers.cookie, SESSION_COOKIE))
            if (!manager) {
                res.sendStatus(401)
                return
            }
            res.set('Cache-Control', 'no-store')
            res.json(await this.serializeCommandsForUser(manager))
        })

        this.app.use('/api', (error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
            log.error(`WebUI API error: ${error instanceof Error ? error.message : 'unknown error'}`)
            res.status(500).json({ error: 'Request could not be completed.' })
        })

        // SPA fallback
        this.app.get('{*path}', (_req, res) => {
            res.sendFile(path.join(publicDir, 'index.html'))
        })
    }

    // --- Socket.IO authentication ---

    private setupSocketAuth(): void {
        this.io.use(async (socket: AuthenticatedSocket, next) => {
            try {
                const sessionToken = readCookie(socket.request.headers.cookie, SESSION_COOKIE)
                const manager = await this.resolveSession(sessionToken)
                if (!manager) return next(new Error('Invalid or expired session'))
                socket.sessionToken = sessionToken
                socket.manager = manager
                next()
            } catch {
                next(new Error('Authentication unavailable'))
            }

        })
    }

    // --- Socket.IO Handlers ---

    private setupSocketHandlers(): void {
        this.io.on('connection', async (rawSocket: Socket) => {
            const socket = rawSocket as AuthenticatedSocket
            const manager = socket.manager!
            const userId = accountPrincipalKey(manager)

            this.sockets.set(socket.id, socket)
            if (!this.userSockets.has(userId)) {
                this.userSockets.set(userId, new Set())
            }
            this.userSockets.get(userId)!.add(socket.id)

            socket.on('disconnect', () => {
                this.sockets.delete(socket.id)
                const userSet = this.userSockets.get(userId)
                if (userSet) {
                    userSet.delete(socket.id)
                    if (userSet.size === 0) this.userSockets.delete(userId)
                }
                log.info(`WebUI: user "${manager.name}" disconnected`)
            })

            log.info(`WebUI: user "${manager.name}" connected (socket ${socket.id})`)

            socket.use((_packet, next) => {
                void this.refreshSocket(socket).then(valid => {
                    if (valid) next()
                }).catch(() => socket.disconnect(true))
            })

            const commands = await this.serializeCommandsForUser(manager)
            if (!await this.refreshSocket(socket)) return
            socket.emit('connected', {
                userId,
                name: manager.name,
                commands,
            })

            socket.on('command', async (data: { text: string }) => {
                if (typeof data?.text !== 'string' || !data.text.trim()) return

                const ctx = this.createContext(socket, data.text)
                const [command] = data.text.split(' ')

                try {
                    for (const p of this.plugins) {
                        if (p.onBeforeCommand) {
                            const allowed = await p.onBeforeCommand(command, data.text, ctx)
                            if (!allowed) return
                        }
                    }

                    let response = await this.dispatcher.handleCommand(command, data.text, ctx, this)

                    for (const p of this.plugins) {
                        if (p.onAfterCommand) {
                            response = await p.onAfterCommand(command, response, ctx)
                        }
                    }

                    if (response.markup?.text) {
                        await this.emitToSocket(socket, 'message', {
                            id: crypto.randomUUID(),
                            text: response.markup.text,
                            type: 'command-result',
                        })
                    }
                } catch (e: unknown) {
                    await this.emitToSocket(socket, 'message', {
                        id: crypto.randomUUID(),
                        text: `Error: ${(e as Error)?.message ?? e}`,
                        type: 'error',
                    })
                }
            })

            socket.on('callback', async (data: { action: string }) => {
                if (typeof data?.action !== 'string') return
                try {
                    for (const { dashboard, serviceName } of this.dispatcher.listUserDashboards(userId)) {
                        const ctx = this.createContext(socket, '')
                        if (!await this.dispatcher.checkAccess(serviceName, ctx, this.ContextType(), false)) {
                            await dashboard.handleCallback(data.action)
                        }
                    }
                } catch (error) {
                    log.warn(`WebUI dashboard action failed: ${error instanceof Error ? error.message : 'unknown error'}`)
                }
            })

            // Builder: resolve full descriptors + saved config for a command
            socket.on('builder:open', async (data: { command: string }) => {
                if (typeof data?.command !== 'string' || !data.command) return
                try {
                    const repos = this.requireRepos('builder:open')
                    const isService = this.dispatcher.isService(data.command)
                    const ctx = this.createContext(socket, data.command)
                    const denied = await this.dispatcher.checkAccess(data.command, ctx, this.ContextType(), false)
                    if (denied) {
                        await this.emitToSocket(socket, 'builder:data', { command: data.command, error: denied.markup.text })
                        return
                    }
                    const compiler = new CBDescriptorCompiler()
                    const descriptor = await compiler.compile(data.command, userId, this.dispatcher, ctx)

                    const fields = flattenTree(descriptor.tree)

                    let savedConfig: Record<string, unknown> = {}
                    if (isService) {
                        try {
                            const owner = await repos.manager.findById(manager.id)
                            if (owner?.accountId) {
                                const account = await repos.account.handleById(owner.accountId)
                                if (account) {
                                    const module = await account.getModuleByName(data.command)
                                    savedConfig = (module?.record.data.args ?? {}) as Record<string, unknown>
                                }
                            }
                        } catch (_) {}
                    }

                    await this.emitToSocket(socket, 'builder:data', {
                        command: data.command,
                        isService,
                        fields,
                        savedConfig,
                    })
                } catch (e: unknown) {
                    await this.emitToSocket(socket, 'builder:data', { command: data.command, error: (e as Error)?.message })
                }
            })


        })
    }

    // --- Helpers ---

    private createContext(socket: AuthenticatedSocket, text: string): WebContext {
        return {
            type: 'web',
            manager: socket.manager!,
            text,
            socketId: socket.id,
            reply: async (message: string, extra?: { parse_mode?: string }) => {
                await this.emitToSocket(socket, 'message', {
                    id: crypto.randomUUID(),
                    text: message,
                    parseMode: extra?.parse_mode,
                    type: 'reply',
                })
            },
        }
    }

    private async emitToSocket(socket: AuthenticatedSocket, event: string, data: unknown): Promise<void> {
        if (await this.refreshSocket(socket)) socket.emit(event, data)
    }

    private async emitToUser(userId: string, event: string, data: unknown): Promise<void> {
        const socketIds = this.userSockets.get(userId)
        if (!socketIds) return
        await Promise.all(Array.from(socketIds, async sid => {
            const socket = this.sockets.get(sid)
            if (socket) await this.emitToSocket(socket, event, data)
        }))
    }

    private async refreshSocket(socket: AuthenticatedSocket): Promise<boolean> {
        const manager = await this.resolveSession(socket.sessionToken)
        if (!manager || manager.id !== socket.manager?.id) {
            socket.disconnect(true)
            return false
        }
        socket.manager = manager
        return socket.connected
    }

    private async serializeCommandsForUser(manager: ManagerRecord) {
        const { entries: cmds } = await this.dispatcher.commandMenuFor(
            { manager, type: 'web', reply: async () => {} }, 'web', { locale: manager.locale },
        )
        return cmds.map(c => ({
            command: c.command,
            description: c.description,
            ...(c.label !== `/${c.command}` || c.section ? { label: c.label, section: c.section } : {}),
            isService: this.dispatcher.isService(c.command),
            args: flattenTree(c.argsTree),
        }))
    }

    private async resolveSession(token: string | undefined): Promise<ManagerRecord | null> {
        if (!token) return null
        const session = this.sessions.get(token)
        if (!session) return null
        if (session.expiresAt <= Date.now()) {
            this.revokeSession(token)
            return null
        }
        const manager = await this.requireRepos('resolveSession').manager.findById(session.managerId)
        if (manager?.status !== 'active' || session.expiresAt <= Date.now()) {
            this.revokeSession(token)
            return null
        }
        return this.sessions.has(token) ? manager : null
    }

    private revokeSession(token: string): void {
        this.sessions.delete(token)
        for (const socket of this.sockets.values()) {
            if (socket.sessionToken === token) socket.disconnect(true)
        }
    }
}
