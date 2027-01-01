import { argBranch, CmdArgumentProxy, type BaseUIContext, type IManagerRepo, type NodeRecord } from '@cmd-hub/common'
import { ManifestAggregator, type CmdNodeRegistry } from '@cmd-hub/transport'
import { CmdDispatcher, type DispatcherRepos } from '../../ui/command-processor/dispatcher'
import type { IUI } from '../../ui'
import { CommandCatalog } from '../command-catalog'
import { OperatorTools } from '../operator-tools'

it('requires a current administrator, binds confirmations to their actor, and rejects bans of masters', async () => {
    const dispatcher = new CmdDispatcher<BaseUIContext>()
    const updateById = jest.fn(async () => {})
    const append = jest.fn(async () => {})
    let allowed = true
    let master = false
    const tools = new OperatorTools({
        managers: {
            findById: jest.fn(async () => ({ id: 'target', accountId: 'target-account', status: 'active',
                identities: [{ kind: 'telegram', externalId: master ? '7' : '8' }] })),
            updateById,
        } as unknown as IManagerRepo,
        audit: { append }, masters: () => ['7'], catalog: new CommandCatalog(), hubs: [],
    })
    tools.install(dispatcher)
    jest.spyOn(dispatcher, 'canAdminister').mockImplementation(async () => allowed)
    const reply = jest.fn(async (_text: string) => {})
    const ui = { ContextType: () => 'telegram' } as IUI<BaseUIContext>
    const ctx = { type: 'telegram', manager: { id: 'admin', userId: 7 }, reply }
    const invoke = async (command: string, values: Record<string, string>, actor = ctx) => {
        const entry = dispatcher.tryGetInvokable(command)
        if (!entry || typeof entry.invokable !== 'function') throw new Error('Missing operator command')
        await entry.invokable(new CmdArgumentProxy(new Map(Object.entries(values)), argBranch({})), actor, ui)
    }
    const prepare = async () => {
        await invoke('admin_prepare', { action: 'ban', target: 'target', reason: 'Abuse' })
        return reply.mock.lastCall?.[0].match(/\/admin_confirm ([a-f0-9-]+)/)?.[1] ?? ''
    }
    const code = await prepare()
    expect(code).toBeTruthy()
    allowed = false
    await invoke('admin_confirm', { code })
    allowed = true
    await invoke('admin_confirm', { code }, { ...ctx, manager: { ...ctx.manager, id: 'other' } })
    expect(updateById).not.toHaveBeenCalled()
    await invoke('admin_confirm', { code })
    await invoke('admin_confirm', { code })
    expect(updateById).toHaveBeenCalledTimes(1)
    expect(append).toHaveBeenCalledWith(expect.objectContaining({ actor: 'admin', action: 'ban', target: 'target', reason: 'Abuse', before: 'active', after: 'banned' }))
    master = true
    await invoke('admin_confirm', { code: await prepare() })
    expect(updateById).toHaveBeenCalledTimes(1)
})

describe('admin_availability', () => {
    afterEach(() => jest.restoreAllMocks())

    function node(nodeId: string, state: NodeRecord['state'] = 'ACTIVE', allowedCommands?: string[]): NodeRecord {
        return {
            nodeId, nodeName: 'Name ' + nodeId, state, allowedCommands, certFingerprint: 'fingerprint',
            tokenHash: 'secret', createdVia: 'manual', registeredAt: null, lastSeen: null, manifestSnapshotId: null,
        }
    }

    function setup(nodes: NodeRecord[], hubs: string[] = [], catalog = new CommandCatalog()) {
        const dispatcher = new CmdDispatcher<BaseUIContext>()
        const manifests = new ManifestAggregator()
        const list = jest.fn(async () => nodes)
        const tools = new OperatorTools({
            managers: {} as IManagerRepo, audit: { append: jest.fn() }, masters: () => ['7'],
            registry: { list } as unknown as CmdNodeRegistry, manifests, catalog, hubs,
        })
        tools.install(dispatcher)
        const allowed = jest.fn(async () => true)
        dispatcher.attachRepos({
            manager: { findById: async () => ({ id: 'admin' }) },
            cmdAlias: { findByOwnerAndAlias: async () => null },
        } as unknown as DispatcherRepos)
        dispatcher.attachAccessPolicy(async () => await allowed()
            ? { role: 'master', administer: true } : { role: 'user', administer: false })
        const reply = jest.fn(async (_text: string) => {})
        const ui = { ContextType: () => 'telegram' } as IUI<BaseUIContext>
        const ctx = { type: 'telegram', chat: { type: 'private' }, manager: { id: 'admin', userId: 7 }, reply }
        const page = async (value = '', type = 'private') => {
            ctx.chat.type = type
            reply.mockClear()
            const result = await dispatcher.handleCommand('admin_availability', '/admin_availability ' + value, ctx, ui)
            if (!result.success) return result.markup.text
            expect(reply).toHaveBeenCalledTimes(1)
            return reply.mock.calls[0][0]
        }
        const attach = (nodeId: string, compatible = true) => manifests.attach({
            nodeId, nodeName: nodeId, version: '1.0.0', configs: [], services: [], hardware: {}, metrics: {},
            commands: [{
                name: 'report', version: '1.0.0', compatibilityId: 'test.report', description: 'Report',
                args: argBranch({}), aliases: [],
            }],
        }, [{ uiName: 'telegram', essential: compatible ? [] : ['missing'], supported: [] }])
        return { allowed, page, list, manifests, attach }
    }

    it('reaches every entry through the Telegram command path and bounds each reply', async () => {
        const nodes = Array.from({ length: 61 }, (_, i) => ({ ...node('n-' + i), nodeName: 'long\n'.repeat(1000) }))
        const { page } = setup(nodes.reverse())
        let message = await page()
        const ids: string[] = []
        for (let index = 1; index <= 5; index++) {
            expect(message).toContain(`page ${index}/5`)
            expect(message.length).toBeLessThan(4000)
            expect(message).not.toMatch(/secret|fingerprint/)
            ids.push(...message.match(/n-\d+/g) ?? [])
            if (index > 1) expect(message).toContain(`Previous /admin_availability ${index - 1}`)
            const next = message.match(/Next \/admin_availability (\d+)/)
            if (index === 5) expect(next).toBeNull()
            else message = await page(next![1])
        }
        expect(ids).toEqual(nodes.map(item => item.nodeId).sort())
        expect(await page('999')).toContain('page 1/5')
    })

    it('lists every provider of one command across page boundaries', async () => {
        const nodes = Array.from({ length: 52 }, (_, i) => node('worker-' + i))
        const { attach, page } = setup(nodes)
        for (const { nodeId } of nodes) attach(nodeId)
        const report = []
        for (let i = 1; i <= 7; i++) report.push(await page(String(i)))
        const providers = report.join('\n').match(/worker-\d+ · eligible/g)
        expect(providers).toEqual(nodes.map(n => n.nodeId).sort().map(id => id + ' · eligible'))
    })

    it('keeps the report private and handles an empty hub', async () => {
        const { page, list } = setup([])
        expect(await page('', 'group')).toContain('private chat')
        expect(list).not.toHaveBeenCalled()
        expect(await page()).toContain('No nodes or hubs configured.')
    })

    it('reports the same eligible providers as dispatch and includes rejected offers', async () => {
        const nodes = [node('offline'), node('disabled', 'DISABLED'), node('limited', 'ACTIVE', []),
            node('wrong-ui'), node('wrong-contract'), node('live')]
        const catalog = new CommandCatalog({ mode: 'explicit', commands: ['empty', 'report'].map(name => ({
            name, description: name, argsTree: argBranch({}), compatibilityId: 'test.' + name, majorVersion: 1,
        })) })
        const { page, manifests, attach } = setup(nodes, [], catalog)
        manifests.setCommandAdmission((_command, manifest) => manifest.nodeId === 'wrong-contract' ? 'mismatch' : undefined)
        for (const { nodeId } of nodes.slice(1)) attach(nodeId, nodeId !== 'wrong-ui')
        const report = await page()
        expect(report).toContain('offline · ACTIVE · offline')
        expect(report).toContain('/empty · no eligible provider')
        expect(report).toContain('/report · disabled · disabled')
        expect(report).toContain('/report · limited · command restricted')
        expect(report).toContain('/report · wrong-ui · incompatible with interface')
        expect(report).toContain('/report · wrong-contract · incompatible with catalog')
        const excluded = new Set(nodes.filter(n => n.state !== 'ACTIVE' || n.allowedCommands?.length === 0).map(n => n.nodeId))
        const provider = manifests.getPool().pick('report', { uiName: 'telegram', excluded })
        expect(report).toContain(`/report · ${provider!.nodeId} · eligible`)
        manifests.detach('live')
        expect(await page()).toContain('/report · no eligible provider')
    })

    it('checks access before reading each page and again after a slow probe', async () => {
        const { page, allowed, list } = setup(Array.from({ length: 15 }, (_, i) => node(String(i))), ['https://hub.example/status'])
        const probe = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
            allowed.mockResolvedValue(false)
            return new Response()
        })
        allowed.mockResolvedValue(false)
        expect(await page()).toBe('Administrator access is required.')
        expect(list).not.toHaveBeenCalled()
        allowed.mockResolvedValue(true)
        expect(await page()).toContain('page 1/2')
        allowed.mockResolvedValue(false)
        expect(await page('2')).toBe('Administrator access is required.')
        expect(probe).not.toHaveBeenCalled()
        allowed.mockResolvedValue(true)
        expect(await page('2')).toBe('Administrator access is required.')
        expect(probe).toHaveBeenCalledTimes(1)
    })

    it('only probes configured endpoints and keeps credentials, paths and probe errors private', async () => {
        const { page } = setup([], ['https://hub.example/private', 'https://down.example', 'https://user:secret@invalid.example'])
        const probe = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 302 }))
            .mockRejectedValueOnce(new Error('secret'))
        const message = await page('https://untrusted.example')
        expect(probe.mock.calls.map(([url]) => url)).toEqual(['https://hub.example/private', 'https://down.example'])
        expect(probe).toHaveBeenCalledWith('https://hub.example/private',
            expect.objectContaining({ method: 'HEAD', redirect: 'manual', signal: expect.anything() }))
        expect(message).toContain('https://hub.example · reachable (302)')
        expect(message).toContain('https://down.example · unreachable')
        expect(message).not.toMatch(/secret|private|invalid.example|untrusted/)
    })
})
