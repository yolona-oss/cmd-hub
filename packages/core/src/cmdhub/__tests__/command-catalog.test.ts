import { argBranch, argLeaf } from '@cmd-hub/common'
import { ManifestAggregator, type AggregatedManifest } from '@cmd-hub/transport'
import { CommandCatalog } from '../command-catalog'
import { CmdDispatcher, type DispatcherRepos } from '../../ui/command-processor'

const argsTree = argBranch({ value: argLeaf({ type: 'string' }) })
const echo = { name: 'echo', description: 'Hub echo', compatibilityId: 'example.echo', majorVersion: 1, argsTree }

function manifest(nodeId: string): AggregatedManifest {
    const commands = ['echo', 'extra', 'help'].map(name => ({
        name, description: 'Node description', compatibilityId: 'example.echo', version: '1.2.0',
        args: argsTree, aliases: [],
    }))
    return { nodeId, nodeName: nodeId, version: '1.0.0', commands, services: [], configs: [], hardware: {}, metrics: {} }
}

describe('hub command catalog', () => {
    it('serves the same localized and role-filtered menu to every adapter', async () => {
        const catalog = new CommandCatalog({
            mode: 'explicit',
            commands: [{
                ...echo, menu: { label: { en: 'Echo a message', ru: 'Повторить сообщение' }, section: { id: 'text', label: { en: 'Text', ru: 'Текст' } } },
            }, {
                ...echo, name: 'operator_tool', roles: ['master'],
                menu: { section: { id: 'private', label: 'Private' } },
            }],
        })
        const dispatcher = new CmdDispatcher()
        dispatcher.attachCommandCatalog(catalog)
        const listByOwner = jest.fn(async () => [{ command: 'echo', alias: 'my-note' }])
        dispatcher.attachRepos({ cmdAlias: { listByOwner } } as unknown as DispatcherRepos)
        const ctx = { type: 'telegram', manager: { id: 'owner', userId: 7 }, reply: async () => {} }
        const result = await dispatcher.commandMenuFor(ctx, 'telegram', { locale: 'ru', query: 'my-note', section: 'text' })
        expect(listByOwner).toHaveBeenCalledWith('owner')
        expect(result.entries).toMatchObject([{ command: 'echo', label: 'Повторить сообщение' }])
        expect(result.sections).toEqual([{ id: 'text', label: 'Текст' }])
        expect((await dispatcher.commandMenuFor(ctx, 'web')).entries.map(entry => entry.label)).toEqual(['Echo a message'])
    })

    it('matches whole web links using exact hostnames and path segment prefixes', () => {
        const catalog = new CommandCatalog({
            mode: 'explicit',
            commands: [{
                ...echo, accepts: [{ arg: 'value', pattern: { hostname: 'Example.org', pathPrefix: '/docs' } }],
            }],
        })
        expect(catalog.matchLinkInputs('  https://example.org/docs/start?mode=1  ')).toEqual([
            { command: 'echo', arg: 'value', value: 'https://example.org/docs/start?mode=1' },
        ])
        for (const text of [
            'https://example.org/docs2', 'https://example.org.evil/docs', 'https://user@example.org/docs',
            'See https://example.org/docs', '/echo https://example.org/docs', 'ftp://example.org/docs',
            'https://example.org/docs/' + 'x'.repeat(2048),
        ]) {
            expect(catalog.matchLinkInputs(text)).toEqual([])
        }
        expect(() => new CommandCatalog({
            mode: 'explicit',
            commands: [{ ...echo, accepts: [{ arg: 'missing', pattern: {} }] }],
        })).toThrow('Invalid link input rule')
    })

    it('merges compatible node offerings and reserves built-in names', () => {
        const catalog = new CommandCatalog()
        const aggregator = new ManifestAggregator(catalog.admission.bind(catalog))
        expect(aggregator.attach(manifest('one')).ok).toBe(true)
        expect(aggregator.attach(manifest('two')).ok).toBe(true)
        expect(aggregator.listCommandNames()).toEqual(['echo', 'extra'])
        expect(aggregator.getPool().members('echo').map(member => member.nodeId)).toEqual(['one', 'two'])
    })

    it('uses the explicit contract for discovery and excludes unlisted or incompatible providers', () => {
        const catalog = new CommandCatalog({ mode: 'explicit', commands: [echo] })
        const aggregator = new ManifestAggregator(catalog.admission.bind(catalog))
        const dispatcher = new CmdDispatcher()
        dispatcher.attachCommandCatalog(catalog)
        dispatcher.attachManifestAggregator(aggregator)
        expect(dispatcher.toUICommands().map(command => command.description)).toEqual(['Hub echo'])
        expect(aggregator.attach(manifest('one')).ok).toBe(true)

        const incompatible = manifest('two')
        incompatible.commands[0].version = '2.0.0'
        expect(aggregator.attach(incompatible).ok).toBe(true)
        expect(aggregator.listCommandNames()).toEqual(['echo'])
        expect(aggregator.getPool().members('echo').map(member => member.nodeId)).toEqual(['one'])
        aggregator.detach('one')
        expect(dispatcher.toUICommands().map(command => command.command)).toEqual(['echo'])
    })
})
