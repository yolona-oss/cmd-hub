import { parseArgs, type ParseArgsConfig } from 'node:util'
import type { z } from 'zod'
import type { AppLike, ApplicationPlugin } from './middleware-types'

type NativeOptions = NonNullable<ParseArgsConfig['options']>
type NativeOption = NativeOptions[string]
export type StartupOptions = Record<string, NativeOption | z.ZodTypeAny>

// Inspect the input shape without running defaults, refinements or transforms.
// The Zod 3 discriminant also works when a plugin loads a separate copy of Zod.
function tokenSpec(schema: z.ZodTypeAny): NativeOption {
    const def: z.ZodFirstPartySchemaTypes['_def'] = schema._def
    switch (def.typeName) {
        case 'ZodDefault':
        case 'ZodOptional':
        case 'ZodNullable':
        case 'ZodCatch':
        case 'ZodReadonly': return tokenSpec(def.innerType)
        case 'ZodEffects': return tokenSpec(def.schema)
        case 'ZodBranded': return tokenSpec(def.type)
        case 'ZodPipeline': return tokenSpec(def.in)
        case 'ZodArray': return { ...tokenSpec(def.type), multiple: true }
        case 'ZodBoolean': return { type: 'boolean' }
        default: return { type: 'string' }
    }
}

function validate(flag: string, schema: z.ZodTypeAny, input: unknown): unknown {
    const result = schema.safeParse(input)
    if (result.success) return result.data
    if (input === undefined) throw new Error(`Missing required option ${flag}`)
    const issue = result.error.issues[0]
    // The default enum error includes the caller's raw value.
    const reason = issue.code === 'invalid_enum_value' ? `expected one of ${issue.options.join(', ')}` : issue.message
    throw new Error(`Invalid value for ${flag}: ${reason}`)
}

/** One script-owned value. Leave unrelated options to the host process. */
export function argument(flag: string, argv?: readonly string[]): string | undefined
export function argument<S extends z.ZodTypeAny>(flag: string, schema: S, argv?: readonly string[]): z.output<S>
export function argument(flag: string, input?: readonly string[] | z.ZodTypeAny, tokens?: readonly string[]): unknown {
    if (!/^--[a-zA-Z][\w-]*$/.test(flag)) throw new Error('Expected a long option such as --config')
    const schema = input && 'safeParse' in input ? input : undefined
    const argv = input && !('safeParse' in input) ? input : tokens ?? process.argv.slice(2)
    const spec = schema && tokenSpec(schema)
    const values: (string | boolean)[] = []
    for (let i = 0; i < argv.length; i++) {
        const token = argv[i]
        if (token === '--') break
        if (token !== flag && !token.startsWith(flag + '=')) continue
        if (values.length && !spec?.multiple) throw new Error(`Duplicate option ${flag}`)
        const inline = token !== flag
        if (spec?.type === 'boolean') {
            if (inline) throw new Error(`Option ${flag} does not take a value`)
            values.push(true)
            continue
        }
        const value = inline ? token.slice(flag.length + 1) : argv[++i]
        if (!value || (!inline && value.startsWith('-'))) throw new Error(`Missing value for ${flag}`)
        values.push(value)
    }
    const raw = spec?.multiple && values.length ? values : values[0]
    return schema ? validate(flag, schema, raw) : raw
}

export interface ApplicationArguments {
    /** Application tokens only, without the executable and script paths. */
    argv?: readonly string[]
    /** An additional long name for --config, e.g. "identity". */
    configAlias?: string
    /** Application-specific options, alongside the registered plugins' options. */
    options?: StartupOptions
}

type NativeFields<T extends StartupOptions> = {
    [K in keyof T as T[K] extends NativeOption ? K : never]: Extract<T[K], NativeOption>
}
type Values<T extends StartupOptions> = ReturnType<typeof parseArgs<{ options: NativeFields<T> }>>['values'] & {
    [K in keyof T as T[K] extends z.ZodTypeAny ? K : never]: T[K] extends z.ZodTypeAny ? z.output<T[K]> : never
}
export type StartupValues = Pick<WeakMap<StartupOptions, object>, 'get'>

/** Use the same declaration object the application or plugin registered. */
export function readArguments<const T extends StartupOptions>(app: AppLike, options: T): Values<T> {
    const values = app.startupArguments?.get(options)
    if (!values) throw new Error('Declare startup options on the application or plugin before loading configuration')
    // Copy repeated values without erasing prototypes returned by schema transforms.
    return Object.fromEntries(Object.entries(values).map(([key, value]) =>
        [key, Array.isArray(value) ? [...value] : value],
    )) as Values<T>
}

function parseGroup(group: StartupOptions, values: Record<string, unknown> = {}) {
    const parsed: Record<string, unknown> = Object.create(null)
    for (const [name, spec] of Object.entries(group)) {
        const raw = Object.hasOwn(values, name) ? values[name] : undefined
        const value = 'safeParse' in spec ? validate(`--${name}`, spec, raw) : raw ?? spec.default
        if (value !== undefined) parsed[name] = value
    }
    return parsed
}

/** Collect declarations before reading the configuration file or installing any middleware. */
export function parseStartupArguments(
    settings: ApplicationArguments | boolean | undefined,
    plugins: readonly ApplicationPlugin[],
): { startupArguments: StartupValues; configPath?: string } {
    const config = typeof settings === 'object' ? settings : {}
    const groups = plugins.flatMap(({ startupOptions }) => startupOptions ? [startupOptions] : [])
    const startupArguments = new WeakMap<StartupOptions, object>()
    if (!settings) {
        // Embedded apps have no shared command line. Each plugin gets only its defaults.
        for (const group of groups) startupArguments.set(group, parseGroup(group))
        return { startupArguments }
    }
    if (config.options) groups.unshift(config.options)

    const options: NativeOptions = Object.create(null)
    const shorts = new Set<string>()
    function declare(name: string, spec: NativeOption) {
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
        for (const [name, spec] of Object.entries(group)) {
            declare(name, 'safeParse' in spec ? tokenSpec(spec) : spec)
        }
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

    for (const group of groups) startupArguments.set(group, parseGroup(group, values))
    const path = values.config ?? (config.configAlias && values[config.configAlias])
    return { startupArguments, configPath: typeof path === 'string' ? path : undefined }
}
