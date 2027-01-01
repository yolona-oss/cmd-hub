import { RemoteCmdInvoker } from '../remote-invoker'
import { ManifestAggregator, type ICmdNodeClient } from '@cmd-hub/transport'
import { SESSION_SEED_CAPABILITY, decodeSessionSeed, argBranch, argLeaf, INVOCATION_INPUT_FILES_CAP, type IFileBackend, type ISessionLogRepo, type SessionLogEntry } from '@cmd-hub/common'

function fakeManifest(nodeId: string, cmd: string): any {
    return {
        nodeId,
        nodeName: nodeId,
        version: '1.0.0',
        commands: [{
            name: cmd,
            compatibilityId: `com.ex.${cmd}`,
            version: '1.0.0',
            description: '',
            aliases: [],
            requires: [],
        }],
        services: [],
        configs: [],
        hardware: {} as any,
        metrics: {} as any,
        publishedCapabilities: [],
    }
}

function fakeRegistry() {
    const map = new Map<string, unknown>()
    const key = (u: string, s: string) => `${u}:${s}`
    return {
        map,
        setDashboard: (u: string, s: string, d: unknown) => { map.set(key(u, s), d) },
        getDashboard: (u: string, s: string) => map.get(key(u, s)) as any,
        removeDashboard: (u: string, s: string) => { map.delete(key(u, s)) },
        listUserDashboards: () => [],
    }
}

function fakeDashboard() {
    return { attach: jest.fn(async () => {}), detach: jest.fn(async () => {}), onEvent: jest.fn(), sendIntercom: async () => {} } as any
}

const textEvent = (text: string) => ({
    seq: 1,
    uiMessage: {
        kind: 'text', payloadJson: Buffer.from(JSON.stringify({ text })), severity: '',
        compatibilityId: 'cmd-hub.builtin.text', version: '1.0.0',
    },
} as any)

describe('RemoteCmdInvoker', () => {
    it.each([false, true])('retries an interrupted eligible run only before a billing checkpoint (%s)', async checkpoint => {
        const aggregator = new ManifestAggregator()
        aggregator.attach(fakeManifest('a', 'echo'))
        aggregator.attach(fakeManifest('b', 'echo'))
        const bindServingNode = jest.fn()
        const billableCheckpoint = jest.fn(async () => {})
        let attempts = 0
        const invoke = jest.fn<ReturnType<ICmdNodeClient['invoke']>, Parameters<ICmdNodeClient['invoke']>>(async () => {
            const attempt = ++attempts
            return {
                sessionId: 'session', send: async () => {}, cancel: async () => {},
                async *events() {
                    if (attempt === 1 && checkpoint) yield { seq: 0, billingCheckpoint: {} }
                    if (attempt === 2) yield { seq: 1, done: { finalMessage: 'recovered' } }
                },
            }
        })
        const invoker = new RemoteCmdInvoker({
            aggregator, client: { invoke }, createDashboard: fakeDashboard,
            isRetryable: () => true, readOperatorOwner: async nodeId => 'owner-' + nodeId,
        })
        const result = await invoker.invoke({
            command: 'echo', args: {}, userId: 'account:manager',
            uiHandle: { ctx: {}, uiImpl: {} as any }, billableCheckpoint, bindServingNode,
        })
        if (checkpoint) {
            expect(result.success).toBe(false)
            expect(invoke).toHaveBeenCalledTimes(1)
            expect(billableCheckpoint).toHaveBeenCalledTimes(1)
        } else {
            expect(result).toMatchObject({ success: true, markup: { text: 'recovered' } })
            const [[first, initial], [next, retried]] = invoke.mock.calls
            expect(first).not.toBe(next)
            expect(initial.sessionId).toBe(retried.sessionId)
            expect(bindServingNode).toHaveBeenNthCalledWith(2, next, 'owner-' + next, first)
        }
    })

    it('isolates concurrent interrupted sessions and retries only before their own checkpoint', async () => {
        const aggregator = new ManifestAggregator()
        for (const id of ['a', 'b']) aggregator.attach(fakeManifest(id, 'echo'))
        const attempts = new Map<string, string[]>()
        const invoke: ICmdNodeClient['invoke'] = async (nodeId, start) => {
            const sessionId = start.sessionId
            const nodes = attempts.get(sessionId) ?? []
            nodes.push(nodeId)
            attempts.set(sessionId, nodes)
            return {
                sessionId, send: async () => {}, cancel: async () => {},
                async *events() {
                    await new Promise(resolve => setImmediate(resolve))
                    if (nodes.length === 2) yield { seq: 1, done: { finalMessage: sessionId } }
                    else if (sessionId.startsWith('paid-')) yield { seq: 0, billingCheckpoint: {} }
                },
            }
        }
        const invoker = new RemoteCmdInvoker({
            aggregator, client: { invoke }, createDashboard: fakeDashboard, isRetryable: () => true,
        })
        await Promise.all(Array.from({ length: 48 }, async (_, index) => {
            const paid = index % 2 === 0
            const sessionId = (paid ? 'paid-' : 'retry-') + index
            const billableCheckpoint = jest.fn(async () => {})
            const result = await invoker.invoke({
                command: 'echo', args: { sessionId }, userId: 'account:' + index,
                uiHandle: { ctx: {}, uiImpl: {} as any }, billableCheckpoint,
            })
            expect(billableCheckpoint).toHaveBeenCalledTimes(paid ? 1 : 0)
            expect(result.success).toBe(!paid)
            const nodes = attempts.get(sessionId)!
            if (paid) expect(nodes).toHaveLength(1)
            else {
                expect(nodes.slice().sort()).toEqual(['a', 'b'])
                expect(result.markup?.text).toBe(sessionId)
            }
        }))
        expect(attempts.size).toBe(48)
    })

    it('passes a hub-generated session seed only to the selected compatible node', async () => {
        const aggregator = new ManifestAggregator()
        const manifest = fakeManifest('seeded', 'echo')
        manifest.publishedCapabilities = [SESSION_SEED_CAPABILITY]
        aggregator.attach(manifest)
        const seedSession = jest.fn(async (_context) => ({ locale: 'ru' }))
        const invoke = jest.fn<ReturnType<ICmdNodeClient['invoke']>, Parameters<ICmdNodeClient['invoke']>>(async () => ({
            sessionId: 'session', send: async () => {}, cancel: async () => {},
            async *events() { yield { seq: 1, done: { finalMessage: 'complete' } } },
        }))
        const invoker = new RemoteCmdInvoker({ aggregator, client: { invoke }, createDashboard: fakeDashboard, seedSession })
        const input = {
            command: 'echo', args: { sessionId: 'session' }, userId: 'account:manager',
            uiHandle: { ctx: {}, uiImpl: {} as any },
        }
        await expect(invoker.invoke(input)).resolves.toMatchObject({ success: true })
        expect(seedSession).toHaveBeenCalledWith({ managerId: 'manager', nodeId: 'seeded', sessionId: 'session', command: 'echo' })
        expect(decodeSessionSeed(invoke.mock.calls[0][1].serviceDataBlob)).toEqual({ locale: 'ru' })
        aggregator.attach(fakeManifest('legacy', 'echo'))
        await expect(invoker.invoke({ ...input, nodeOverride: 'legacy' })).resolves.toMatchObject({ success: false })
        expect(invoke).toHaveBeenCalledTimes(1)
    })

    it('persists a billable checkpoint before acknowledging it on the active stream', async () => {
        const aggregator = new ManifestAggregator()
        aggregator.attach(fakeManifest('A', 'echo'))
        const checkpoint = jest.fn(async () => {})
        const send = jest.fn(async () => {
            expect(checkpoint).toHaveBeenCalledTimes(1)
        })
        const invoke = jest.fn<ReturnType<ICmdNodeClient['invoke']>, Parameters<ICmdNodeClient['invoke']>>(
            async () => ({
                sessionId: 's', send, cancel: async () => {},
                async *events() {
                    yield { seq: 0, billingCheckpoint: {} }
                    yield { seq: 1, done: { finalMessage: 'finished' } }
                },
            }),
        )
        const invoker = new RemoteCmdInvoker({ aggregator, client: { invoke }, createDashboard: fakeDashboard })
        await expect(invoker.invoke({
            command: 'echo', args: {}, userId: 'u', billableCheckpoint: checkpoint,
            uiHandle: { ctx: {}, uiImpl: {} as any },
        })).resolves.toMatchObject({ success: true })
        expect(invoke.mock.calls[0][1].billingCheckpointEnabled).toBe(true)
        expect(send).toHaveBeenCalledWith({ billingCheckpointAck: {} })
    })

    it('sends an attachment only to a compatible provider and rejects an expired document before invoking', async () => {
        const aggregator = new ManifestAggregator()
        const legacy = fakeManifest('old', 'report')
        const ready = fakeManifest('new', 'report')
        for (const manifest of [legacy, ready]) {
            manifest.commands[0].args = argBranch({ document: argLeaf({ displayHint: 'telegram:document' }) })
        }
        ready.publishedCapabilities = [INVOCATION_INPUT_FILES_CAP]
        aggregator.attach(legacy)
        aggregator.attach(ready)
        const handle = { fileId: 'private-storage-id', backend: 'test', name: 'input.txt', mime: 'text/plain', size: 4, permanent: false }
        const stat = jest.fn(async () => handle)
        const backend = {
            name: 'test', stat,
            async *read() { yield Buffer.from('data') },
        } as unknown as IFileBackend
        const invoke = jest.fn<ReturnType<ICmdNodeClient['invoke']>, Parameters<ICmdNodeClient['invoke']>>(
            async () => ({ sessionId: 'run', send: async () => {}, cancel: async () => {},
                async *events() {
                    yield textEvent('input.txt: 4 bytes')
                    yield { seq: 2, done: { finalMessage: '' } }
                } }),
        )
        const invoker = new RemoteCmdInvoker({
            aggregator, client: { invoke }, fileBackend: backend, createDashboard: fakeDashboard,
        })
        const request = {
            command: 'report', userId: 'owner', uiName: 'telegram', args: { document: 'input.txt' },
            inputFiles: new Map([['document', handle]]), uiHandle: { ctx: {}, uiImpl: {} as any },
        }
        expect(await invoker.invoke(request)).toMatchObject({ success: true, markup: { text: 'input.txt: 4 bytes' } })
        expect(invoke.mock.calls[0][0]).toBe('new')
        expect(invoke.mock.calls[0][1].inputFiles?.files).toEqual([
            { path: 'document', name: 'input.txt', mime: 'text/plain', data: Buffer.from('data') },
        ])
        stat.mockRejectedValueOnce(new Error('private-storage-id'))
        expect(await invoker.invoke(request)).toMatchObject({
            success: false, validationFailed: { argPath: 'document', rawValue: '' },
        })
        expect(invoke).toHaveBeenCalledTimes(1)
    })

    it('closes the log, detaches and unregisters when the event stream throws', async () => {
        const agg = new ManifestAggregator()
        agg.attach(fakeManifest('A', 'echo'))
        const appended: SessionLogEntry[] = []
        const repo: ISessionLogRepo = {
            async append(entries) { appended.push(...entries) },
            async read() { return [] }, async latestSeq() { return -1 },
            async deleteBySession() { return 0 }, async listSessions() { return [] },
        }
        const registry = fakeRegistry()
        const dashboard = fakeDashboard()
        const client: ICmdNodeClient = {
            invoke: async () => ({
                sessionId: 's', send: async () => {}, cancel: async () => {},
                async *events() { yield textEvent('first'); throw new Error('stream broke') },
            }),
        }
        const invoker = new RemoteCmdInvoker({ aggregator: agg, client, createDashboard: () => dashboard, sessionLogRepo: repo })

        await expect(invoker.invoke({
            command: 'echo', args: {}, userId: 'u', uiHandle: { ctx: {}, uiImpl: {} as any },
            dashboardRegistry: registry as any,
        })).rejects.toThrow('stream broke')
        expect(appended).toHaveLength(1)
        expect(dashboard.detach).toHaveBeenCalled()
        expect(registry.map.size).toBe(0)
    })

    it('a finishing run does not remove a newer run\'s dashboard', async () => {
        const agg = new ManifestAggregator()
        agg.attach(fakeManifest('A', 'echo'))
        const registry = fakeRegistry()
        const gates: Array<() => void> = []
        const client: ICmdNodeClient = {
            invoke: async () => {
                let open!: () => void
                const gate = new Promise<void>((r) => { open = r })
                gates.push(open)
                return {
                    sessionId: 's', send: async () => {}, cancel: async () => {},
                    async *events() { await gate; yield { seq: 1, done: { finalMessage: 'ok' } } as any },
                }
            },
        }
        const dashboards = [fakeDashboard(), fakeDashboard()]
        let n = 0
        const invoker = new RemoteCmdInvoker({ aggregator: agg, client, createDashboard: () => dashboards[n++] })
        const run = () => invoker.invoke({
            command: 'echo', args: {}, userId: 'u', uiHandle: { ctx: {}, uiImpl: {} as any },
            dashboardRegistry: registry as any,
        })

        const first = run()
        await new Promise((r) => setTimeout(r, 10))
        const second = run()
        await new Promise((r) => setTimeout(r, 10))
        gates[0]()
        await first
        expect(registry.getDashboard('u', 'echo')).toBe(dashboards[1])
        gates[1]()
        await second
        expect(registry.map.size).toBe(0)
    })

    it('fails fast when no pool member exists', async () => {
        const agg = new ManifestAggregator()
        const client: ICmdNodeClient = {
            invoke: async () => { throw new Error('should not be called') },
        }
        const invoker = new RemoteCmdInvoker({
            aggregator: agg,
            client,
            createDashboard: () => ({
                attach: async () => {},
                detach: async () => {},
                onEvent: jest.fn(),
                sendIntercom: async () => {},
            } as any),
        })
        const r = await invoker.invoke({ command: 'missing', args: {}, userId: 'u', uiHandle: { ctx: {}, uiImpl: {} as any } })
        expect(r.success).toBe(false)
        expect(r.markup.text).toMatch(/no nodes available/)
    })

    it('streams events through the dashboard and resolves with done text', async () => {
        const agg = new ManifestAggregator()
        agg.attach(fakeManifest('A', 'echo'))

        const dashEvents: any[] = []
        const dashboard: any = {
            attach: async () => {},
            detach: async () => {},
            onEvent: (e: any) => { dashEvents.push(e) },
            sendIntercom: async () => {},
        }

        const client: ICmdNodeClient = {
            invoke: async () => ({
                sessionId: 's1',
                send: async () => {},
                cancel: async () => {},
                async *events() {
                    yield {
                        seq: 1,
                        uiMessage: {
                            kind: 'text',
                            payloadJson: Buffer.from(JSON.stringify({ text: 'hi' })),
                            severity: '',
                            compatibilityId: 'cmd-hub.builtin.text',
                            version: '1.0.0',
                        },
                    } as any
                    yield { seq: 2, done: { finalMessage: 'bye' } } as any
                },
            }),
        }

        const invoker = new RemoteCmdInvoker({
            aggregator: agg,
            client,
            createDashboard: () => dashboard,
        })

        const r = await invoker.invoke({ command: 'echo', args: {}, userId: 'u', uiHandle: { ctx: {}, uiImpl: {} as any } })
        expect(r.success).toBe(true)
        expect(r.markup.text).toBe('bye')
        expect(dashEvents.map((e) => e.kind)).toEqual(['uiMessage', 'done'])
    })

    it('replays existing log entries before live events when resuming a session', async () => {
        const agg = new ManifestAggregator()
        agg.attach(fakeManifest('A', 'echo'))

        const existing: SessionLogEntry[] = [
            { sessionId: 'r1', seq: 0, ts: 1, kind: 'text', payload: { text: 'old-1' }, compatibilityId: 'x', version: '1.0.0' },
            { sessionId: 'r1', seq: 1, ts: 2, kind: 'text', payload: { text: 'old-2' }, compatibilityId: 'x', version: '1.0.0' },
        ]
        const appended: SessionLogEntry[] = []
        const repo: ISessionLogRepo = {
            async append(entries) { appended.push(...entries) },
            async read() { return existing },
            async latestSeq() { return 1 },
            async deleteBySession() { return 0 },
            async listSessions() { return [] },
        }

        const dashEvents: any[] = []
        const dashboard: any = {
            attach: async () => {},
            detach: async () => {},
            onEvent: (e: any) => { dashEvents.push(e) },
            sendIntercom: async () => {},
        }

        const client: ICmdNodeClient = {
            invoke: async () => ({
                sessionId: 'r1',
                send: async () => {},
                cancel: async () => {},
                async *events() {
                    yield {
                        seq: 1,
                        uiMessage: {
                            kind: 'text',
                            payloadJson: Buffer.from(JSON.stringify({ text: 'live-1' })),
                            severity: '',
                            compatibilityId: 'cmd-hub.builtin.text',
                            version: '1.0.0',
                        },
                    } as any
                    yield { seq: 2, done: { finalMessage: 'ok' } } as any
                },
            }),
        }

        const invoker = new RemoteCmdInvoker({
            aggregator: agg,
            client,
            createDashboard: () => dashboard,
            sessionLogRepo: repo,
        })

        // s='r1' makes the invoker treat this as a resume of session r1.
        const r = await invoker.invoke({
            command: 'echo',
            args: { s: 'r1' },
            userId: 'u',
            uiHandle: { ctx: {}, uiImpl: {} as any },
        })
        expect(r.success).toBe(true)
        // Dashboard saw the two replayed entries first, then the live one,
        // then done.
        expect(dashEvents.map(e => e.kind)).toEqual(['uiMessage', 'uiMessage', 'uiMessage', 'done'])
        const texts = dashEvents.slice(0, 3).map(e => (e.message as { text: string }).text)
        expect(texts).toEqual(['old-1', 'old-2', 'live-1'])
        // The live event's text was also written back through the writer
        // (resumed seq starts at 2 = latestSeq+1).
        expect(appended.length).toBe(1)
        expect(appended[0].seq).toBe(2)
        expect(appended[0].payload).toEqual({ text: 'live-1' })
    })

    it('registers the dashboard with the registry and removes it on success', async () => {
        const agg = new ManifestAggregator()
        agg.attach(fakeManifest('A', 'echo'))

        const dashboard: any = {
            attach: async () => {},
            detach: async () => {},
            onEvent: jest.fn(),
            sendIntercom: async () => {},
        }
        const client: ICmdNodeClient = {
            invoke: async () => ({
                sessionId: 's1',
                send: async () => {},
                cancel: async () => {},
                async *events() {
                    yield { seq: 1, done: { finalMessage: 'ok' } } as any
                },
            }),
        }
        const invoker = new RemoteCmdInvoker({
            aggregator: agg, client, createDashboard: () => dashboard,
        })
        const setSpy = jest.fn()
        const removeSpy = jest.fn()
        const registry = {
            setDashboard: setSpy,
            getDashboard: () => dashboard,
            removeDashboard: removeSpy,
            listUserDashboards: () => [],
        }

        await invoker.invoke({
            command: 'echo', args: {}, userId: 'u',
            uiHandle: { ctx: {}, uiImpl: {} as any },
            dashboardRegistry: registry,
        })

        expect(setSpy).toHaveBeenCalledWith('u', 'echo', dashboard)
        expect(removeSpy).toHaveBeenCalledWith('u', 'echo')
        // setDashboard must come strictly before removeDashboard.
        expect(setSpy.mock.invocationCallOrder[0])
            .toBeLessThan(removeSpy.mock.invocationCallOrder[0])
    })

    it('removes the dashboard from the registry when the node throws on invoke', async () => {
        const agg = new ManifestAggregator()
        agg.attach(fakeManifest('A', 'echo'))

        const dashboard: any = {
            attach: async () => {},
            detach: async () => {},
            onEvent: jest.fn(),
            sendIntercom: async () => {},
        }
        const client: ICmdNodeClient = {
            invoke: async () => { throw new Error('node down') },
        }
        const invoker = new RemoteCmdInvoker({
            aggregator: agg, client, createDashboard: () => dashboard,
        })
        const removeSpy = jest.fn()
        const registry = {
            setDashboard: jest.fn(),
            getDashboard: () => dashboard,
            removeDashboard: removeSpy,
            listUserDashboards: () => [],
        }

        const r = await invoker.invoke({
            command: 'echo', args: {}, userId: 'u',
            uiHandle: { ctx: {}, uiImpl: {} as any },
            dashboardRegistry: registry,
        })
        expect(r.success).toBe(false)
        expect(removeSpy).toHaveBeenCalledWith('u', 'echo')
    })

    it('surfaces validation_failed envelopes through validationFailed without dashboard error events', async () => {
        const agg = new ManifestAggregator()
        agg.attach(fakeManifest('A', 'doit'))

        const dashEvents: any[] = []
        const dashboard: any = {
            attach: async () => {},
            detach: async () => {},
            onEvent: (e: any) => { dashEvents.push(e) },
            sendIntercom: async () => {},
        }

        const client: ICmdNodeClient = {
            invoke: async () => ({
                sessionId: 's1',
                send: async () => {},
                cancel: async () => {},
                async *events() {
                    yield {
                        seq: 1,
                        validationFailed: {
                            argPath: 'config/limit',
                            message: 'must be a positive integer',
                            rawValue: '-3',
                        },
                    } as any
                },
            }),
        }

        const invoker = new RemoteCmdInvoker({
            aggregator: agg,
            client,
            createDashboard: () => dashboard,
        })

        const r = await invoker.invoke({ command: 'doit', args: { 'config/limit': '-3' }, userId: 'u', uiHandle: { ctx: {}, uiImpl: {} as any } })
        expect(r.success).toBe(false)
        expect(r.validationFailed).toEqual({
            argPath: 'config/limit',
            message: 'must be a positive integer',
            rawValue: '-3',
        })
        // The dashboard never sees the validation event — it's terminal-without-run.
        expect(dashEvents).toHaveLength(0)
    })
})
