import { isDeepStrictEqual } from 'node:util'
import { walkArgLeaves, type ArgTree, type Role, type RunPrice } from '@cmd-hub/common'
import { treeToProto, type AggregatedCommand, type AggregatedManifest } from '@cmd-hub/transport'
import { BuiltInCommandNames } from '../ui/command-processor/built-in-cmd'
import type { CommandMenuMetadata } from '../ui/command-menu'

export interface RemoteCommandDeclaration {
    name: string
    description: string
    argsTree: ArgTree
    compatibilityId: string
    majorVersion: number
    service?: boolean
    roles?: readonly Role[]
    accepts?: readonly CommandLinkInput[]
    menu?: CommandMenuMetadata
    /** The hub may replay this command once after an interrupted stream. */
    retryable?: boolean
}

export interface CommandLinkInput {
    arg: string
    pattern: { hostname?: string; pathPrefix?: string }
}

export interface CommandPricing {
    credits: number
    creditsEnabled?: boolean
    service?: string
}

export type CommandCatalogOptions = {
    billing?: {
        creditsEnabled?: boolean
        services?: Readonly<Record<string, { creditsEnabled?: boolean }>>
        prices: Readonly<Record<string, CommandPricing>>
    }
    linkInputs?: readonly (CommandLinkInput & { command: string })[]
    menu?: Readonly<Record<string, CommandMenuMetadata>>
} & (
    | { mode: 'merge' }
    | { mode: 'explicit'; commands: readonly RemoteCommandDeclaration[] }
)

const MAX_LINK_LENGTH = 2048
const MAX_LINK_RULES = 256

export class CommandCatalog {
    private readonly declarations = new Map<string, RemoteCommandDeclaration>()
    private readonly reserved = new Set(BuiltInCommandNames)
    private readonly linkInputs: Array<CommandLinkInput & { command: string }> = []
    private readonly menu: ReadonlyMap<string, CommandMenuMetadata>
    private priceOverrides = new Map<string, RunPrice>()
    private readonly billing: CommandCatalogOptions['billing']
    readonly mode: CommandCatalogOptions['mode']

    constructor(options: CommandCatalogOptions = { mode: 'merge' }) {
        this.mode = options.mode
        this.billing = options.billing
        for (const [command, price] of Object.entries(options.billing?.prices ?? {})) {
            if (!Number.isSafeInteger(price.credits) || price.credits < 1 || this.reserved.has(command)) {
                throw new Error(`Invalid command price for "${command}"`)
            }
        }
        this.menu = new Map(Object.entries(options.menu ?? {}))
        for (const command of options.mode === 'explicit' ? options.commands : []) {
            if (!command.name || !command.compatibilityId || !Number.isSafeInteger(command.majorVersion) || command.majorVersion < 0) {
                throw new Error(`Invalid command catalog declaration for "${command.name}"`)
            }
            if (this.reserved.has(command.name) || this.declarations.has(command.name)) {
                throw new Error(`Duplicate or reserved command catalog name "${command.name}"`)
            }
            this.declarations.set(command.name, command)
            for (const rule of command.accepts ?? []) this.addLinkInput(command.name, rule)
        }
        for (const rule of options.linkInputs ?? []) this.addLinkInput(rule.command, rule)
    }

    private addLinkInput(command: string, { arg, pattern }: CommandLinkInput): void {
        const declaration = this.declarations.get(command)
        const target = declaration && Array.from(walkArgLeaves(declaration.argsTree)).find(entry => entry.pathKey === arg)
        const { hostname, pathPrefix } = pattern
        if (!command || this.reserved.has(command) || this.linkInputs.length >= MAX_LINK_RULES
            || (declaration && target?.leaf.type !== 'string')
            || (hostname !== undefined && !/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i.test(hostname))
            || (pathPrefix !== undefined && (pathPrefix.length > MAX_LINK_LENGTH || !/^\/[^\s?#]*$/u.test(pathPrefix)))) {
            throw new Error(`Invalid link input rule for "${command}"`)
        }
        this.linkInputs.push({ command, arg, pattern: { hostname: hostname?.toLowerCase(), pathPrefix } })
    }

    matchLinkInputs(text: string): Array<{ command: string; arg: string; value: string }> {
        if (!this.linkInputs.length || text.length > MAX_LINK_LENGTH) return []
        const value = text.trim()
        if (!/^https?:\/\/[^\s\\]+$/iu.test(value)) return []
        const url = URL.canParse(value) ? new URL(value) : undefined
        if (!url || url.username || url.password) return []
        return this.linkInputs
            .filter(({ pattern: { hostname, pathPrefix } }) => {
                if (hostname && url.hostname !== hostname) return false
                if (!pathPrefix) return true
                return url.pathname === pathPrefix || url.pathname.startsWith(pathPrefix.endsWith('/') ? pathPrefix : pathPrefix + '/')
            })
            .map(({ command, arg }) => ({ command, arg, value }))
    }

    list(): Iterable<RemoteCommandDeclaration> {
        return this.declarations.values()
    }

    find(name: string): RemoteCommandDeclaration | undefined {
        return this.declarations.get(name)
    }

    replacePriceOverrides(prices: readonly RunPrice[]): void {
        this.priceOverrides = new Map(prices.map(price => [price.command, price]))
    }

    priceFor(name: string): { credits: number; creditsEnabled: boolean } | undefined {
        if (BuiltInCommandNames.includes(name) || name.startsWith('admin_')) return undefined
        const billing = this.billing
        const configured = billing && Object.hasOwn(billing.prices, name) ? billing.prices[name] : undefined
        const override = this.priceOverrides.get(name)
        const price = override ?? configured
        if (!price) return undefined
        const serviceName = configured?.service
        const service = serviceName && billing?.services && Object.hasOwn(billing.services, serviceName)
            ? billing.services[serviceName] : undefined
        return {
            credits: price.credits,
            creditsEnabled: billing?.creditsEnabled !== false && service?.creditsEnabled !== false &&
                configured?.creditsEnabled !== false && override?.creditsEnabled !== false,
        }
    }

    menuFor(name: string): CommandMenuMetadata | undefined {
        return this.find(name)?.menu ?? this.menu.get(name)
    }

    reserveLocal(name: string): void {
        if (this.declarations.has(name)) {
            throw new Error(`Command "${name}" is declared as both a hub executor and a remote command`)
        }
        this.reserved.add(name)
    }

    admission(command: AggregatedCommand, manifest: AggregatedManifest): string | undefined {
        if (this.reserved.has(command.name)) return 'reserved command name'
        if (this.mode === 'merge') return undefined

        const declaration = this.find(command.name)
        if (!declaration) return 'command is absent from the hub catalog'
        const major = /^(\d+)\.\d+\.\d+/.exec(command.version)?.[1]
        if (major === undefined || Number(major) !== declaration.majorVersion
            || command.compatibilityId !== declaration.compatibilityId) {
            return 'command identity does not match the hub declaration'
        }
        const service = manifest.services.some(entry => (
            entry as { command?: { name?: string } } | undefined
        )?.command?.name === command.name)
        if (service !== Boolean(declaration.service)
            || !isDeepStrictEqual(treeToProto(command.args), treeToProto(declaration.argsTree))) {
            return 'argument or service contract does not match the hub declaration'
        }
        return undefined
    }
}
