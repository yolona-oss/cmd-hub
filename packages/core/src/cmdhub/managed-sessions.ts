import {
    assignToCustomPath, DEFAULT_ACCOUNT_SESSION_NAME, DEFAULT_SESSION_EXPIRITY_MS, isManagedSessionPath,
    type IManagerRepo, type IServiceStore, type SessionSeed,
} from '@cmd-hub/common'

export interface ManagedInvocationSession {
    seed: SessionSeed
    write(updates: SessionSeed): Promise<void>
}

export type ManagedInvocationSessionFactory = (request: {
    managerId?: string
    command: string
    args: Readonly<Record<string, string>>
}) => Promise<ManagedInvocationSession | undefined>

function getPath(source: unknown, parts: readonly string[]): unknown {
    let value = source
    for (const part of parts) {
        if (!value || typeof value !== 'object' || !Object.hasOwn(value, part)) return undefined
        value = (value as Record<string, unknown>)[part]
    }
    return value
}

function validateValue(value: unknown): void {
    if (Array.isArray(value)) {
        for (const item of value) validateValue(item)
    } else if (value && typeof value === 'object') {
        for (const [key, nested] of Object.entries(value)) {
            if (key.startsWith('$') || key.includes('.') || ['__proto__', 'constructor', 'prototype'].includes(key)) {
                throw new Error('Invalid managed session value')
            }
            validateValue(nested)
        }
    }
}

export function managedSessionFactory(
    services: Readonly<Record<string, readonly string[]>>,
    managers: IManagerRepo,
    store: IServiceStore,
): ManagedInvocationSessionFactory {
    const allowlists = new Map(Object.entries(services).map(([command, paths]) => {
        if (paths.some(path => !isManagedSessionPath(path) || !path.includes('.'))) {
            throw new Error(`Invalid managed session paths for /${command}`)
        }
        const sorted = [...new Set(paths)].sort()
        if (sorted.some((path, index) => sorted[index + 1]?.startsWith(path + '.'))) {
            throw new Error(`Overlapping managed session paths for /${command}`)
        }
        return [command, sorted]
    }))
    return async ({ managerId, command, args }) => {
        const paths = allowlists.get(command)
        if (!paths) return undefined
        if (!managerId) throw new Error('Managed session requires an authenticated account')
        const manager = await managers.findById(managerId)
        if (!manager?.accountId || manager.status !== 'active') throw new Error('Managed session account is unavailable')
        const sessionName = args['args/s'] || args['args/sessionId'] || args.s || args.sessionId || DEFAULT_ACCOUNT_SESSION_NAME
        if (sessionName.length > 128) throw new Error('Invalid managed session name')
        const { accountLayer, sessionLayer } = await store.load({
            userId: String(manager.userId), serviceName: command, desiredSessionId: sessionName,
            defaultExpirityMs: DEFAULT_SESSION_EXPIRITY_MS, incrementalExpirity: true,
        })
        const project = (layer: Record<string, unknown>) => {
            const projection = {}
            for (const path of paths) {
                const value = getPath(layer, path.split('.'))
                if (value !== undefined) assignToCustomPath(projection, path, value)
            }
            return projection as SessionSeed
        }
        return {
            seed: { name: sessionLayer.name, account: project(accountLayer.data), session: project(sessionLayer.data) },
            async write(updates) {
                const accepted: Record<string, unknown> = {}
                for (const [source, value] of Object.entries(updates)) {
                    if (!isManagedSessionPath(source)) throw new Error('Invalid managed session field')
                    for (const path of paths) {
                        if (path === source) accepted[path] = value
                        else if (path.startsWith(source + '.')) {
                            const projected = getPath(value, path.slice(source.length + 1).split('.'))
                            if (projected !== undefined) accepted[path] = projected
                        }
                    }
                }
                for (const value of Object.values(accepted)) validateValue(value)
                if (Object.keys(accepted).length) await sessionLayer.setFields(accepted)
            },
        }
    }
}
