import { defineCapability } from '../application/capability'

export type OperatorApplicationState = 'pending' | 'approved' | 'rejected'

export interface OperatorApplication {
    managerId: string
    note: string
    state: OperatorApplicationState
    submittedAt: Date
    reviewedAt?: Date
}

export interface OperatorApplications {
    submit(managerId: string, note: string): Promise<boolean>
    pending(): Promise<OperatorApplication[]>
    review(managerId: string, state: Exclude<OperatorApplicationState, 'pending'>): Promise<boolean>
}

export const CAP_OperatorApplications = defineCapability<OperatorApplications>('common.operatorApplications')
