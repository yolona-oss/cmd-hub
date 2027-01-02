import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { Application } from '../application'
import { argument, readArguments, type StartupOptions } from '../arguments'
import { Phase } from '../phase'

class TestApp extends Application {
    async run() {}
}

const baseSchema = z.object({ name: z.string() })
const inlineConfig = { name: 'test' }

describe('argument', () => {
    it('infers the output of a schema and preserves the plain string overload', () => {
        const port = z.coerce.number().int().min(1).max(65535).default(3000)
        const typed: number = argument('--port', port, ['--unrelated', '--port=4000'])
        const plain: string | undefined = argument('--port', ['--port=4000'])
        expect(typed).toBe(4000)
        expect(plain).toBe('4000')
        expect(argument('--port', port, [])).toBe(3000)
        expect(() => argument('--port', port, ['--port', '0'])).toThrow(/--port/)
        expect(argument('--port', port.optional(), [])).toBeUndefined()
    })

    it('reads switches and repeated values using the same schema conventions as apps', () => {
        const verbose = z.boolean().default(false)
        expect(argument('--verbose', verbose, [])).toBe(false)
        expect(argument('--verbose', verbose, ['--verbose'])).toBe(true)
        expect(() => argument('--verbose', verbose, ['--verbose=false'])).toThrow('--verbose')
        expect(argument('--id', z.array(z.coerce.number()), ['--id=1', '--id', '2'])).toEqual([1, 2])
    })

    it('reads one exact option from a script without consuming unrelated flags', () => {
        expect(argument('--suite', ['--suite-only', '--other', 'test', '--suite', 'one two'])).toBe('one two')
        expect(argument('--suite', ['--suite=a=b'])).toBe('a=b')
        expect(argument('--suite', ['--suite-name=other', '--', '--suite', 'b'])).toBeUndefined()
        expect(() => argument('suite', [])).toThrow('--config')
    })

    it.each([
        ['--suite'], ['--suite='], ['--suite', ''], ['--suite', '--other'], ['--suite', '-c'],
    ])('rejects a missing value in %s', (...argv) => {
        expect(() => argument('--suite', argv)).toThrow('Missing value for --suite')
    })

    it('rejects conflicting values', () => {
        expect(() => argument('--suite', ['--suite=a', '--suite', 'b'])).toThrow('Duplicate option --suite')
    })
})

describe('application startup arguments', () => {
    const appOptions = { region: { type: 'string', short: 'r' } } as const
    const workerOptions = {
        'hub-only': { type: 'boolean', default: false },
        tag: { type: 'string', multiple: true },
    } as const

    it('mixes required enums, numbers, switches, optional and native options with inferred output types', async () => {
        const options = {
            port: z.coerce.number().int().min(1).max(65535).default(3000),
            environment: z.enum(['development', 'production']),
            verbose: z.boolean().default(false),
            label: z.string().optional(),
            region: { type: 'string', short: 'r' },
        } as const
        const argv = ['--environment=production', '--verbose', '-r', 'west']
        const app = new TestApp({ baseSchema, inlineConfig, arguments: { options, argv } })
        await app.loadConfig()
        const args = readArguments(app, options)
        const env: 'development' | 'production' = args.environment
        const port: number = args.port
        const enabled: boolean = args.verbose
        const region: string | undefined = args.region
        // @ts-expect-error A coerced port cannot be used as a string.
        const invalid: string = args.port
        // @ts-expect-error The label may be absent.
        const label: string = args.label
        expect({ env, port, enabled, region }).toEqual({ env: 'production', port: 3000, enabled: true, region: 'west' })
        expect(args.label).toBeUndefined()
        expect(app.config).toEqual(inlineConfig)
    })

    it('runs plugin refinements and transformations once, preserving the transformed types', async () => {
        const transform = jest.fn((value: string) => new URL(value))
        const startupOptions = {
            endpoint: z.string().url().transform(transform),
            id: z.array(z.coerce.number().int().positive()).refine(ids => ids.length <= 2).optional(),
            debug: z.boolean().optional(),
        }
        const argv = ['--endpoint=https://example.com', '--id=1', '--id=2', '--debug']
        const app = new TestApp({ baseSchema, inlineConfig, arguments: { argv } })
            .use({ phase: Phase.Services, startupOptions, install: jest.fn() })
        await app.loadConfig()
        const args = readArguments(app, startupOptions)
        const ids: number[] | undefined = args.id
        expect(args.endpoint.hostname).toBe('example.com')
        expect(args.debug).toBe(true)
        expect(ids).toEqual([1, 2])
        ids?.push(3)
        expect(readArguments(app, startupOptions).id).toEqual([1, 2])
        expect(transform).toHaveBeenCalledTimes(1)
    })

    it.each([
        [[], /Missing required option --environment/],
        [['--environment=test'], /--environment.*development, production/],
        [['--environment=production', '--port=65536'], /--port/],
        [['--environment=production', '--port=2.5'], /--port/],
        [['--environment=production', '--port=oops'], /--port/],
        [['--environment=production', '--port=3001'], /--port.*even/],
        [['--environment=production', '--port=3000', '--port=3002'], /Duplicate option --port/],
    ] as [string[], RegExp][])('rejects invalid schema input %j before config I/O or plugin installation', async (argv, error) => {
        const startupOptions = {
            environment: z.enum(['development', 'production']),
            port: z.coerce.number().int().positive().max(65535).refine(n => n % 2 === 0, 'use an even port'),
        }
        const install = jest.fn()
        const app = new TestApp({ baseSchema, configPath: '/missing.json', arguments: { argv } })
            .use({ phase: Phase.Services, startupOptions, install })
        await expect(app.start()).rejects.toThrow(error)
        expect(install).not.toHaveBeenCalled()
    })

    it('validates plugin defaults without reading the embedding process arguments', async () => {
        const startupOptions = { port: z.coerce.number().default(3000), verbose: z.boolean().default(false) }
        const app = new TestApp({ baseSchema, inlineConfig })
            .use({ phase: Phase.Services, startupOptions, install: jest.fn() })
        await app.loadConfig()
        expect(readArguments(app, startupOptions)).toEqual({ port: 3000, verbose: false })
    })

    it('loads one file for all registered options before installing any plugins', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'cmdhub-args-'))
        const file = join(dir, 'config with spaces.json')
        try {
            await writeFile(file, JSON.stringify(inlineConfig))
            for (const flags of [['--config', file], ['-c', file], [`--identity=${file}`], []]) {
                const install = jest.fn()
                const app = new TestApp({
                    baseSchema, configPath: flags.length ? '/missing' : file,
                    arguments: {
                        configAlias: 'identity', options: appOptions,
                        argv: [...flags, '-r', 'local', '--tag=a', '--tag', 'b', '--hub-only', '--', '--ignored'],
                    },
                }).use({ phase: Phase.Services, startupOptions: workerOptions, install })
                await expect(app.loadConfig()).resolves.toEqual(inlineConfig)
                expect(install).not.toHaveBeenCalled()
                expect(readArguments(app, appOptions)).toEqual({ region: 'local' })
                const worker = readArguments(app, workerOptions)
                expect(worker).toEqual({ 'hub-only': true, tag: ['a', 'b'] })
                worker.tag?.push('mutated')
                expect(readArguments(app, workerOptions).tag).toEqual(['a', 'b'])
                expect(() => readArguments(app, { ...workerOptions })).toThrow(/Declare startup options/)
            }
        } finally {
            await rm(dir, { recursive: true, force: true })
        }
    })

    it('uses the host argv only for opted-in apps and never shares parsed values across apps', async () => {
        const original = process.argv
        const plugin = { phase: Phase.UI, startupOptions: workerOptions, install: jest.fn() }
        const embedded = new TestApp({ baseSchema, inlineConfig }).use(plugin)
        const standalone = new TestApp({ baseSchema, inlineConfig, arguments: true }).use(plugin)
        try {
            process.argv = ['node', 'test.js', '--hub-only']
            await Promise.all([standalone.loadConfig(), embedded.loadConfig()])
            expect(readArguments(embedded, workerOptions)).toEqual({ 'hub-only': false })
            expect(readArguments(standalone, workerOptions)).toEqual({ 'hub-only': true })
        } finally {
            process.argv = original
        }
    })

    it.each([
        [['--typo'], /--typo/],
        [['--config'], /--config/],
        [['--config='], /Missing value/],
        [['--config', '--hub-only'], /--config/],
        [['--hub-only=false'], /--hub-only/],
        [['--hub-only', '--hub-only'], /Duplicate option/],
        [['--identity=a', '-c', 'b'], /Duplicate option --config/],
        [['--identity=a'], /inlineConfig/],
        [['unexpected'], /positional/i],
    ] as [string[], RegExp][])('rejects invalid input %j before installing services', async (argv, error) => {
        const install = jest.fn()
        const app = new TestApp({ baseSchema, inlineConfig, arguments: { argv, configAlias: 'identity' } })
            .use({ phase: Phase.Infrastructure, startupOptions: workerOptions, install })
        await expect(app.start()).rejects.toThrow(error)
        expect(install).not.toHaveBeenCalled()
    })

    it.each([
        [{ region: { type: 'boolean' } }, '--region'],
        [{ config: { type: 'boolean' } }, '--config'],
        [{ name: { type: 'string', short: 'r' } }, '-r'],
        [{ name: { type: 'string', short: 'c' } }, '-c'],
        [{ '--name': { type: 'string' } }, '--name'],
    ] as [StartupOptions, string][])('rejects option declaration collisions and invalid names', async (startupOptions, key) => {
        const app = new TestApp({ baseSchema, inlineConfig, arguments: { argv: [], options: appOptions } })
            .use({ phase: Phase.UI, startupOptions, install: jest.fn() })
        await expect(app.loadConfig()).rejects.toThrow(key)
    })
})
