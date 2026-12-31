import { assignToCustomPath } from '../utils/object'
import { isValidConfigPath } from '../utils/validation'
import type { SessionSeed } from '../command/session-seed'
import type { IServiceStore } from './service-store'

export const MANAGED_SESSION_CAPABILITY = 'cmd-hub.invocation.managed-session.v1'

export function isManagedSessionPath(path: string): boolean {
    return path.length <= 256 && /^(args|state)(\.[a-zA-Z0-9_]+)*$/.test(path) && isValidConfigPath(path)
}

export function invocationServiceStore(
    seed: SessionSeed,
    write: (updates: Record<string, unknown>) => Promise<void>,
): IServiceStore {
    const { account, session, name } = seed
    if (!account || typeof account !== 'object' || Array.isArray(account) ||
        !session || typeof session !== 'object' || Array.isArray(session) ||
        typeof name !== 'string' || !name) {
        throw new Error('Invalid managed session snapshot')
    }
    const sessionData: Record<string, unknown> = structuredClone(session)
    const accountData: Record<string, unknown> = structuredClone(account)
    const readonlyLayer = async () => { throw new Error('Managed session account layer is read-only') }
    const setFields = async (updates: Record<string, unknown>) => {
        if (Object.keys(updates).some(path => !isManagedSessionPath(path))) throw new Error('Invalid managed session field')
        await write(updates)
        for (const [path, value] of Object.entries(updates)) assignToCustomPath(sessionData, path, value)
    }
    return {
        load: async () => ({
            accountLayer: { data: accountData, setField: readonlyLayer, replaceArgs: readonlyLayer },
            sessionLayer: {
                name, data: sessionData, setFields,
                setField: (path, value) => setFields({ [path]: value }),
                replaceData: readonlyLayer,
            },
        }),
    }
}
