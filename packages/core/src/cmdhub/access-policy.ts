import { z } from 'zod'
import { defineCapability, telegramExternalId, type ManagerRecord, type Role } from '@cmd-hub/common'
import { CLI_USER_ID } from '../ui/command-processor/constants'

export function observedHubUrl(value: string): URL | undefined {
    if (!URL.canParse(value)) return
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return
    return url
}

export const accessConfig = {
    namespace: 'access',
    schema: z.object({
        observedHubs: z.array(z.string().url().refine(value => !!observedHubUrl(value))).max(20).default([]),
        masterTelegramIds: z.array(z.union([z.string(), z.number()]).transform((value, ctx) => {
            const id = telegramExternalId(value)
            if (id) return id
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid Telegram user ID' })
            return z.NEVER
        })).default([]),
    }).default({}),
}

export const CAP_OperatorAccess = defineCapability<{
    isOperator(managerId: string): Promise<boolean>
}>('hub.operatorAccess')

export interface AccessPrincipal {
    role: Role
    administer: boolean
}

export type AccessResolver = (manager: ManagerRecord, ui: string) => Promise<AccessPrincipal | null>

export async function resolveAccessPrincipal(
    manager: ManagerRecord,
    ui: string,
    masterTelegramIds: readonly string[],
    operators?: { isOperator(managerId: string): Promise<boolean> },
): Promise<AccessPrincipal | null> {
    if (manager.status !== 'active') return null
    if (ui === 'cli' && manager.userId === CLI_USER_ID && manager.identities.length === 0) {
        return { role: 'user', administer: true }
    }
    if (!manager.identities.length && (ui === 'web' || ui === 'telegram')) return null
    if (manager.identities.some(identity => masterTelegramIds.includes(identity.externalId))) {
        return { role: 'master', administer: ui === 'telegram' }
    }
    const role = await operators?.isOperator(manager.id) ? 'operator' : 'user'
    return { role, administer: false }
}
