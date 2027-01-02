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
