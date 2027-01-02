import * as fs from 'fs'
import type { ISystemConfigRepo, IUserConfigRepo } from '@cmd-hub/common'
import { defineCapability, main_config_path, isValidConfigPath } from '@cmd-hub/common'
import log from './application/logger'

export type ConfigScope = 'bootstrap' | 'system' | 'user'

export interface ConfigModuleDef {
    name: string
    defaults: Record<string, unknown>
    sensitive?: string[]
    scope: ConfigScope
}

/** Definitions are registered by modules. Config values and repositories belong to one application. */
export class ConfigRegistry {
    private static readonly modules = new Map<string, ConfigModuleDef>()
    private bootstrapData: Record<string, unknown> = {}
    private bootstrapLoaded = false
    private systemRepo: ISystemConfigRepo | null = null
    private userRepo: IUserConfigRepo | null = null

    constructor(private readonly appConfig?: unknown) {
        if (appConfig !== undefined) {
            this.bootstrapData = this.coerceToRecord(appConfig) ?? {}
            this.bootstrapLoaded = true
        }
    }

    private static readonly standalone = new ConfigRegistry()
    private static readonly active = new Set<ConfigRegistry>()

    /** Keep single-app static callers working without choosing between concurrent hubs. */
    private static get current(): ConfigRegistry {
        if (this.active.size > 1) throw new Error('Multiple applications are active. Use CAP_ConfigRegistry on the application.')
        return this.active.values().next().value ?? this.standalone
    }

    static register(module: ConfigModuleDef): void {
        ConfigRegistry.modules.set(module.name, module)
    }

    attach(): void { ConfigRegistry.active.add(this) }
    detach(): void { ConfigRegistry.active.delete(this) }

    // Compatibility entry points for standalone and single-application callers.
    static attachRepos(systemRepo: ISystemConfigRepo, userRepo: IUserConfigRepo) { return ConfigRegistry.current.attachRepos(systemRepo, userRepo) }
    static seedSystemDefaults() { return ConfigRegistry.current.seedSystemDefaults() }
    static loadBootstrap() { return ConfigRegistry.current.loadBootstrap() }
    static getBootstrap<T = unknown>(moduleName: string) { return ConfigRegistry.current.getBootstrap<T>(moduleName) }
    static getSystem<T = unknown>(moduleName: string) { return ConfigRegistry.current.getSystem<T>(moduleName) }
    static setSystem(moduleName: string, path: string, value: unknown) { return ConfigRegistry.current.setSystem(moduleName, path, value) }
    static clearSystem(moduleName: string) { return ConfigRegistry.current.clearSystem(moduleName) }
    static getUser<T = unknown>(moduleName: string, userId: string) { return ConfigRegistry.current.getUser<T>(moduleName, userId) }
    static setUser(moduleName: string, userId: string, path: string, value: unknown) { return ConfigRegistry.current.setUser(moduleName, userId, path, value) }
    static clearUser(moduleName: string, userId: string) { return ConfigRegistry.current.clearUser(moduleName, userId) }
    static get<T = unknown>(moduleName: string, userId?: string) { return ConfigRegistry.current.get<T>(moduleName, userId) }
    static set(moduleName: string, path: string, value: unknown, userId?: string) { return ConfigRegistry.current.set(moduleName, path, value, userId) }
    static list() { return ConfigRegistry.current.list() }
    static has(name: string) { return ConfigRegistry.current.has(name) }
    static getModule(name: string) { return ConfigRegistry.current.getModule(name) }
    static describe(moduleName: string, userId?: string) { return ConfigRegistry.current.describe(moduleName, userId) }

    attachRepos(systemRepo: ISystemConfigRepo, userRepo: IUserConfigRepo): void {
        this.systemRepo = systemRepo
        this.userRepo = userRepo
    }

    /** Idempotent seed: rows already in the store are left alone. */
    async seedSystemDefaults(): Promise<void> {
        if (!this.bootstrapLoaded) this.loadBootstrap()
        const repo = this.requireSystemRepo('seedSystemDefaults')

        for (const [name, mod] of ConfigRegistry.modules) {
            if (mod.scope === 'bootstrap') continue

            const source = this.bootstrapData[name]
            const section = this.coerceToRecord(source)
            const seed = section && Object.keys(section).length > 0
                ? { ...mod.defaults, ...section }
                : { ...mod.defaults }

            const existing = await repo.findByModule(name)
            if (existing) continue
            await repo.insertIfAbsent(name, seed)
            const tag = section && Object.keys(section).length > 0
                ? `migrated "${name}" from application settings`
                : `created "${name}" with defaults`
            log.info(`ConfigRegistry: ${tag} in system store`)
        }
    }

    // --- Bootstrap (config.json, sync, before DB) ---

    loadBootstrap(): void {
        if (this.appConfig !== undefined) throw new Error('Bootstrap configuration is managed by the application')
        try {
            const raw = JSON.parse(fs.readFileSync(main_config_path).toString())
            this.bootstrapData = this.coerceToRecord(raw) ?? {}
            this.bootstrapLoaded = true
        } catch (e: unknown) {
            const message = e instanceof Error ? e.message : String(e)
            console.error(`ConfigRegistry: failed to load bootstrap config: ${message}`)
        }
    }

    getBootstrap<T = unknown>(moduleName: string): T {
        if (!this.bootstrapLoaded) this.loadBootstrap()
        const mod = ConfigRegistry.modules.get(moduleName)
        const defaults = mod?.defaults ?? {}
        const fileSection = this.coerceToRecord(this.bootstrapData[moduleName]) ?? {}
        return { ...defaults, ...fileSection } as T
    }

    // --- System config (repo-backed) ---

    async getSystem<T = unknown>(moduleName: string): Promise<T> {
        const mod = ConfigRegistry.modules.get(moduleName)
        const defaults = mod?.defaults ?? {}
        if (!this.systemRepo) return defaults as T
        try {
            const doc = await this.systemRepo.findByModule(moduleName)
            return { ...defaults, ...(doc?.data ?? {}) } as T
        } catch {
            return defaults as T
        }
    }

    async setSystem(moduleName: string, path: string, value: unknown): Promise<void> {
        if (!isValidConfigPath(path)) throw new Error(`Invalid config path: "${path}"`)
        const repo = this.requireSystemRepo('setSystem')
        await repo.setPath(moduleName, path, value)
        const mod = ConfigRegistry.modules.get(moduleName)
        const isSensitive = mod?.sensitive?.some(s => path.toLowerCase().includes(s.toLowerCase())) ?? false
        log.trace(`ConfigRegistry: set system ${moduleName}.${path} = ${isSensitive ? '***' : JSON.stringify(value)}`)
    }

    async clearSystem(moduleName: string): Promise<void> {
        const repo = this.requireSystemRepo('clearSystem')
        await repo.clear(moduleName)
    }

    // --- User config (repo-backed) ---

    async getUser<T = unknown>(moduleName: string, userId: string): Promise<T> {
        const mod = ConfigRegistry.modules.get(moduleName)
        const defaults = mod?.defaults ?? {}
        if (!this.systemRepo || !this.userRepo) return defaults as T
        try {
            const sysDoc = await this.systemRepo.findByModule(moduleName)
            const userDoc = await this.userRepo.findByUserAndModule(userId, moduleName)
            // Priority: user > system > defaults
            return { ...defaults, ...(sysDoc?.data ?? {}), ...(userDoc?.data ?? {}) } as T
        } catch {
            return defaults as T
        }
    }

    async setUser(moduleName: string, userId: string, path: string, value: unknown): Promise<void> {
        if (!isValidConfigPath(path)) throw new Error(`Invalid config path: "${path}"`)
        const repo = this.requireUserRepo('setUser')
        await repo.setPath(userId, moduleName, path, value)
        const mod = ConfigRegistry.modules.get(moduleName)
        const isSensitive = mod?.sensitive?.some(s => path.toLowerCase().includes(s.toLowerCase())) ?? false
        log.trace(`ConfigRegistry: set user[${userId}] ${moduleName}.${path} = ${isSensitive ? '***' : JSON.stringify(value)}`)
    }

    async clearUser(moduleName: string, userId: string): Promise<void> {
        const repo = this.requireUserRepo('clearUser')
        await repo.clear(userId, moduleName)
    }

    // --- Unified get / set (respects scope) ---

    async get<T = unknown>(moduleName: string, userId?: string): Promise<T> {
        const mod = ConfigRegistry.modules.get(moduleName)
        if (!mod) return {} as T

        switch (mod.scope) {
            case 'bootstrap':
                return this.getBootstrap<T>(moduleName)
            case 'system':
                return this.getSystem<T>(moduleName)
            case 'user':
                if (userId) return this.getUser<T>(moduleName, userId)
                return this.getSystem<T>(moduleName)
        }
    }

    async set(moduleName: string, path: string, value: unknown, userId?: string): Promise<void> {
        const mod = ConfigRegistry.modules.get(moduleName)
        if (!mod) throw new Error(`Config module "${moduleName}" not registered`)

        switch (mod.scope) {
            case 'bootstrap':
                if (this.appConfig !== undefined) throw new Error('Change bootstrap settings at the application source and restart')
                if (!isValidConfigPath(moduleName) || !isValidConfigPath(path)) throw new Error('Invalid bootstrap path')
                if (!this.bootstrapLoaded) this.loadBootstrap()
                setNestedValue(this.bootstrapData, `${moduleName}.${path}`, value)
                fs.writeFileSync(main_config_path, JSON.stringify(this.bootstrapData, null, '    '))
                break
            case 'system':
                await this.setSystem(moduleName, path, value)
                break
            case 'user':
                if (userId) {
                    await this.setUser(moduleName, userId, path, value)
                } else {
                    await this.setSystem(moduleName, path, value)
                }
                break
        }
    }

    // --- Query helpers ---

    list(): string[] {
        return Array.from(ConfigRegistry.modules.keys())
    }

    has(name: string): boolean {
        return ConfigRegistry.modules.has(name)
    }

    getModule(name: string): ConfigModuleDef | undefined {
        return ConfigRegistry.modules.get(name)
    }

    async describe(
        moduleName: string,
        userId?: string,
    ): Promise<{ key: string, value: unknown, sensitive: boolean }[]> {
        const data = await this.get<Record<string, unknown>>(moduleName, userId)
        const mod = ConfigRegistry.modules.get(moduleName)
        const sensitiveKeys = mod?.sensitive ?? []
        return flattenForDisplay(data, '', sensitiveKeys)
    }

    // --- Internals ---

    private requireSystemRepo(callerName: string): ISystemConfigRepo {
        if (!this.systemRepo) {
            throw new Error(
                `ConfigRegistry.${callerName}: no system-config repo attached — ` +
                `register a storage middleware that provides CAP_SystemConfigRepo + CAP_UserConfigRepo, and ConfigBootMiddleware, before this call`,
            )
        }
        return this.systemRepo
    }

    private requireUserRepo(callerName: string): IUserConfigRepo {
        if (!this.userRepo) {
            throw new Error(
                `ConfigRegistry.${callerName}: no user-config repo attached — ` +
                `register a storage middleware that provides CAP_SystemConfigRepo + CAP_UserConfigRepo, and ConfigBootMiddleware, before this call`,
            )
        }
        return this.userRepo
    }

    private coerceToRecord(value: unknown): Record<string, unknown> | null {
        return value !== null && typeof value === 'object' && !Array.isArray(value)
            ? value as Record<string, unknown>
            : null
    }
}

export const CAP_ConfigRegistry = defineCapability<ConfigRegistry>('hub.configRegistry')

function setNestedValue(obj: Record<string, unknown>, path: string, value: unknown): void {
    const parts = path.split('.')
    let target = obj
    for (let i = 0; i < parts.length - 1; i++) {
        const next = target[parts[i]]
        if (next !== null && typeof next === 'object' && !Array.isArray(next)) {
            target = next as Record<string, unknown>
        } else {
            const fresh: Record<string, unknown> = {}
            target[parts[i]] = fresh
            target = fresh
        }
    }
    target[parts[parts.length - 1]] = value
}

function flattenForDisplay(
    obj: Record<string, unknown>, prefix: string, sensitiveKeys: string[],
): { key: string, value: unknown, sensitive: boolean }[] {
    const result: { key: string, value: unknown, sensitive: boolean }[] = []
    for (const key of Object.keys(obj)) {
        const fullKey = prefix ? `${prefix}.${key}` : key
        const val = obj[key]
        if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
            result.push(...flattenForDisplay(val as Record<string, unknown>, fullKey, sensitiveKeys))
        } else {
            const isSensitive = sensitiveKeys.some(s => fullKey.toLowerCase().includes(s.toLowerCase()))
                || ['token', 'key', 'secret', 'password', 'apikey', 'authtoken', 'credentials'].some(s => fullKey.toLowerCase().includes(s))
            result.push({ key: fullKey, value: val, sensitive: isSensitive })
        }
    }
    return result
}
