import 'reflect-metadata'
import { EventEmitter } from 'events'
import { credentials, ServerCredentials, status } from '@grpc/grpc-js'
import { argBranch, argLeaf, CmdArg, CmdOneShot, CmdService } from '@cmd-hub/common'
import { CmdHubProto, GrpcCmdNodeClient, NODE_PREFLIGHT_CAPABILITY } from '@cmd-hub/transport'
import { CmdNodeApp } from '../../app/cmd-node-app'
import { CAP_NodeExecutor } from '../../capabilities'
import { makeInvokeServerImpl, startNodeGrpcServer } from '../invoke-server'
import { runLeafValidators, ValidationFailedError } from '../validate-args'

describe('runLeafValidators', () => {
    it('passes when no leaf has a validator', () => {
        const tree = argBranch({ name: argLeaf({}) })
        expect(() => runLeafValidators(tree, { name: 'anything' })).not.toThrow()
    })

    it('passes when validator returns true', () => {
        const tree = argBranch({
            limit: argLeaf({ validator: (v: string) => /^\d+$/.test(v) }),
        })
        expect(() => runLeafValidators(tree, { limit: '42' })).not.toThrow()
    })

    it('throws ValidationFailedError with the failing leaf path', () => {
        const tree = argBranch({
            limit: argLeaf({ validator: (v: string) => /^\d+$/.test(v) }),
        })
        let caught: unknown
        try { runLeafValidators(tree, { limit: 'oops' }) } catch (e) { caught = e }
        expect(caught).toBeInstanceOf(ValidationFailedError)
        const e = caught as ValidationFailedError
        expect(e.argPath).toBe('limit')
        expect(e.rawValue).toBe('oops')
        // `false` failures get the generic message.
        expect(e.reason).toBe('validation failed')
    })

    it('uses the validator-returned string as the human-readable reason', () => {
        const tree = argBranch({
            limit: argLeaf({ validator: (v: string) => v === 'ok' ? true : `expected "ok", got "${v}"` }),
        })
        let caught: unknown
        try { runLeafValidators(tree, { limit: 'nope' }) } catch (e) { caught = e }
        expect((caught as ValidationFailedError).reason).toBe('expected "ok", got "nope"')
    })

    it('prefixes the failure path with the slice prefix', () => {
        const tree = argBranch({
            aiAgent: argBranch({
                model: argLeaf({ validator: (v: string) => v.length > 0 || 'must be non-empty' }),
            }),
        })
        let caught: unknown
        try {
            runLeafValidators(tree, { 'args/aiAgent/model': '' }, 'args/')
        } catch (e) { caught = e }
        expect((caught as ValidationFailedError).argPath).toBe('args/aiAgent/model')
    })

    it('skips leaves whose value is missing from the wire map', () => {
        const tree = argBranch({
            optional: argLeaf({ validator: () => 'should not run' }),
        })
        expect(() => runLeafValidators(tree, {})).not.toThrow()
    })

    it('stops at the first failure (subsequent validators are not called)', () => {
        let secondCalled = false
        const tree = argBranch({
            a: argLeaf({ validator: () => 'first failure' }),
            b: argLeaf({
                validator: () => { secondCalled = true; return true },
            }),
        })
        expect(() => runLeafValidators(tree, { a: 'x', b: 'y' })).toThrow(ValidationFailedError)
        expect(secondCalled).toBe(false)
    })
})

describe('node preflight RPC', () => {
    it('returns only schema paths and never enters execution or binds required files', async () => {
        const construct = jest.fn()
        const run = jest.fn(async () => {})
        class Fields {
            @CmdArg({ validator: raw => {
                if (raw === 'throw') throw new Error('private details')
                return raw === 'ok' || 'unexpected value ' + raw
            } })
            value!: string

            @CmdArg({ required: true, displayHint: 'telegram:document' })
            file!: string
        }
        class Controls {
            @CmdArg({ validator: raw => raw === 'yes' })
            pause!: string
        }
        @CmdService({
            name: 'service', description: 'Service', compatibilityId: 'test.service',
            version: '1.0.0', args: Fields, intercom: Controls,
        })
        class Service extends EventEmitter {
            constructor() { super(); construct() }
            async receiveMsg() {}
            run = run
        }
        const app = new CmdNodeApp({
            configPath: '', inlineConfig: {}, name: 'test-preflight',
            nodeId: 'n', nodeName: 'node', version: '1.0.0',
        })
        app.useCommand(Service)
        app.useCommand(CmdOneShot({
            name: 'once', description: 'Once', compatibilityId: 'test.once',
            version: '1.0.0', argsClass: Fields, invokable: run,
        }))
        await app.Initialize()
        const executor = app.get(CAP_NodeExecutor)!
        expect(executor.getManifest().publishedCapabilities).toContain(NODE_PREFLIGHT_CAPABILITY)
        expect(executor.getManifest().commands.map(command => command.preflightFields?.paths))
            .toEqual([['args/value', 'intercom/pause'], ['value']])
        const create = jest.spyOn(executor, 'createService')
        let authorized = true
        const server = await startNodeGrpcServer({
            bindAddress: '127.0.0.1:0',
            credentials: ServerCredentials.createInsecure(),
            impl: makeInvokeServerImpl({
                executor, nodeUiMessageRegistry: app.nodeUiMessageRegistry,
                authorizeCall: () => authorized,
            }),
        })
        const stub = new CmdHubProto.CmdNodeServiceClient(server.boundAddress, credentials.createInsecure())
        const client = new GrpcCmdNodeClient({ getChannelFor: () => stub })
        const check = (commandName: string, args: Record<string, string>) =>
            client.preflight('n', { commandName, args })
        try {
            await expect(check('once', { value: 'ok' })).resolves.toEqual({ invalidPaths: [] })
            await expect(check('once', { value: 'private' })).resolves.toEqual({ invalidPaths: ['value'] })
            await expect(check('service', { 'args/value': 'ok', 'intercom/pause': 'yes' }))
                .resolves.toEqual({ invalidPaths: [] })
            await expect(check('service', { 'args/value': 'private', 'intercom/pause': 'no' }))
                .resolves.toEqual({ invalidPaths: ['args/value', 'intercom/pause'] })
            await expect(check('once', { value: 'throw' }))
                .rejects.toMatchObject({ code: status.INTERNAL, details: 'Preflight failed' })
            await expect(check('missing', {})).rejects.toMatchObject({ code: status.NOT_FOUND })
            authorized = false
            await expect(check('once', {})).rejects.toMatchObject({ code: status.PERMISSION_DENIED })
            expect(create).not.toHaveBeenCalled()
            expect(construct).not.toHaveBeenCalled()
            expect(run).not.toHaveBeenCalled()
        } finally {
            stub.close()
            await server.shutdown()
        }
    })
})
