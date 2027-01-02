import { z } from 'zod'
import type { Phase } from './phase'
import type { CapabilityKey, ICapabilityRegistry } from './capability'
import type { AppManifestSnapshot } from './manifest'
import type { StartupOptions, StartupValues } from './arguments'

/**
 * Minimal app-like contract middlewares receive on install/uninstall.
 * Avoids a circular import on Application.
 */
export interface AppLike extends ICapabilityRegistry {
    readonly config: unknown
    readonly startupArguments?: StartupValues
    validatedSlice?(contributor: ConfigContributor): { value: unknown } | undefined
    /** Read-only wiring snapshot. Useful for middlewares that introspect the
     *  registered cap set (e.g. `FederationCapsMiddleware` auto-fills its
     *  `supported` list from this). */
    manifestSnapshot(): AppManifestSnapshot
}

export interface ApplicationPlugin {
    readonly startupOptions?: StartupOptions
    readonly requires?: readonly CapabilityKey<unknown>[]
}

export interface IAppMiddleware extends ApplicationPlugin {
    readonly name?: string
    readonly phase: Phase
    install(app: AppLike): Promise<void> | void
    uninstall?(app: AppLike): Promise<void> | void
}

export type AppMiddleware =
    | IAppMiddleware
    | ((app: AppLike) => Promise<void | (() => Promise<void> | void)> | void | (() => Promise<void> | void))

export interface ConfigContributor {
    readonly namespace: string
    readonly schema: z.ZodType<unknown>
}

export function isConfigContributor(x: unknown): x is ConfigContributor {
    if (typeof x !== 'object' || x === null) return false
    const rec = x as Record<string, unknown>
    return typeof rec.namespace === 'string' &&
        typeof rec.schema === 'object' &&
        rec.schema !== null
}

/**
 * Read a ConfigContributor's own slice off the validated `app.config`.
 * Consumers typed as `Schema extends z.ZodType<unknown>` get `z.infer<Schema>`
 * back — no hand-maintained inline `{ foo: string }` type, no `as any`.
 *
 * Middlewares call this inside `install(app)`:
 *
 *     async install(app: AppLike) {
 *         const cfg = readConfigSlice(app, this)
 *         cfg.url // fully typed from the contributor's own zod schema
 *     }
 *
 * The application already ran registered transforms. Parse only for
 * standalone hosts or a schema that was not part of the merged config.
 */
export function readConfigSlice<C extends ConfigContributor>(
    app: AppLike,
    contributor: C,
): z.infer<C['schema']> {
    const rawConfig = app.config
    if (typeof rawConfig !== 'object' || rawConfig === null) {
        throw new Error(
            `readConfigSlice: app.config is not an object; cannot read slice ` +
            `"${contributor.namespace}" (got ${typeof rawConfig})`,
        )
    }
    const validated = app.validatedSlice?.(contributor)
    if (validated) return validated.value as z.infer<C['schema']>
    const slice = (rawConfig as Record<string, unknown>)[contributor.namespace]
    return contributor.schema.parse(slice) as z.infer<C['schema']>
}
