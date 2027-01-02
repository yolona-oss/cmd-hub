import { parseArgs, type ParseArgsConfig } from 'node:util'
import type { AppLike } from './middleware-types'

/** One script-owned value. Leave unrelated options to the host process. */
export function argument(flag: string, argv: readonly string[] = process.argv.slice(2)): string | undefined {
    if (!/^--[a-zA-Z][\w-]*$/.test(flag)) throw new Error('Expected a long option such as --config')
    let value: string | undefined
    for (let i = 0; i < argv.length; i++) {
        const token = argv[i]
        if (token === '--') break
        if (token !== flag && !token.startsWith(flag + '=')) continue
        if (value !== undefined) throw new Error(`Duplicate option ${flag}`)
        const inline = token !== flag
        value = inline ? token.slice(flag.length + 1) : argv[++i]
        if (!value || (!inline && value.startsWith('-'))) throw new Error(`Missing value for ${flag}`)
    }
    return value
}

export type StartupOptions = NonNullable<ParseArgsConfig['options']>

export interface ApplicationArguments {
    /** Application tokens only, without the executable and script paths. */
    argv?: readonly string[]
    /** An additional long name for --config, e.g. "identity". */
    configAlias?: string
    /** Application-specific options, alongside the registered plugins' options. */
    options?: StartupOptions
}

type Values<T extends StartupOptions> = ReturnType<typeof parseArgs<{ options: T }>>['values']
export type StartupValues = Pick<WeakMap<StartupOptions, object>, 'get'>

/** Use the same declaration object the application or plugin registered. */
export function readArguments<const T extends StartupOptions>(app: AppLike, options: T): Values<T> {
    const values = app.startupArguments?.get(options)
    if (!values) throw new Error('Declare startup options on the application or plugin before loading configuration')
    // Copy repeated values as well, so callers cannot mutate the application's snapshot.
    return structuredClone(values) as Values<T>
}

/** Collect declarations before reading the configuration file or installing any middleware. */
export function parseStartupArguments(
    settings: ApplicationArguments | boolean | undefined,
    plugins: readonly { readonly startupOptions?: StartupOptions }[],
): { startupArguments: StartupValues; configPath?: string } {
    const config = typeof settings === 'object' ? settings : {}
    const groups = plugins.flatMap(({ startupOptions }) => startupOptions ? [startupOptions] : [])
    const startupArguments = new WeakMap<StartupOptions, object>()
    if (!settings) {
        // Embedded apps have no shared command line. Each plugin gets only its defaults.
        for (const options of groups) startupArguments.set(options, parseArgs({ options, args: [] }).values)
        return { startupArguments }
    }
    if (config.options) groups.unshift(config.options)

    const options: StartupOptions = Object.create(null)
    const shorts = new Set<string>()
    function declare(name: string, spec: StartupOptions[string]) {
        if (!/^[a-zA-Z][\w-]*$/.test(name)) throw new Error(`Invalid startup option name "${name}"`)
        if (Object.hasOwn(options, name)) throw new Error(`Duplicate startup option --${name}`)
        if (spec.short !== undefined) {
            if (shorts.has(spec.short)) throw new Error(`Duplicate startup option -${spec.short}`)
            shorts.add(spec.short)
        }
        options[name] = spec
    }

    declare('config', { type: 'string', short: 'c' })
    if (config.configAlias !== undefined) declare(config.configAlias, { type: 'string' })
    for (const group of groups) {
        for (const [name, spec] of Object.entries(group)) declare(name, spec)
    }

    const argv = config.argv ?? process.argv.slice(2)
    const end = argv.indexOf('--')
    const { values, tokens, positionals } = parseArgs({
        options, args: end < 0 ? argv : argv.slice(0, end), tokens: true, allowPositionals: true,
    })
    if (positionals.length) throw new Error('Unexpected positional startup argument')
    const seen = new Set<string>()
    for (const token of tokens) {
        if (token.kind !== 'option') continue
        const name = token.name === config.configAlias ? 'config' : token.name
        if (token.value === '') throw new Error(`Missing value for --${name}`)
        if (seen.has(name) && !options[name].multiple) throw new Error(`Duplicate option --${name}`)
        seen.add(name)
    }

    for (const group of groups) {
        const entries = Object.keys(group).filter(key => Object.hasOwn(values, key)).map(key => [key, values[key]])
        startupArguments.set(group, Object.fromEntries(entries))
    }
    const path = values.config ?? (config.configAlias && values[config.configAlias])
    return { startupArguments, configPath: typeof path === 'string' ? path : undefined }
}
