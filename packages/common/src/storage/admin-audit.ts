import { defineCapability } from '../application/capability'

export interface AdminAuditRecord {
    id: string
    actor: string
    action: string
    target: string
    at: Date
    reason?: string
    before: string | number | null
    after: string | number | null
}

export interface AdminAudit {
    transaction?<T>(work: () => Promise<T>): Promise<T>
    append(entry: AdminAuditRecord): Promise<void>
}

export const CAP_AdminAudit = defineCapability<AdminAudit>('common.adminAudit')
