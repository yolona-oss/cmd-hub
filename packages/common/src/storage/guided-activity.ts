import { defineCapability } from '../application/capability'

export interface GuidedActivity {
    id: string
    command: string
    answers: [path: string, value: string][]
    createdAt: number
    kind: 'run' | 'preset'
    name?: string
    outcome?: 'success' | 'failed'
    contract?: string
    durationMs?: number
}

export interface IGuidedActivityRepo {
    list(scope: string, accountId: string, kind: GuidedActivity['kind'], limit: number): Promise<GuidedActivity[]>
    find(scope: string, accountId: string, id: string): Promise<GuidedActivity | null>
    recordRun(scope: string, accountId: string, activity: GuidedActivity): Promise<void>
    createPreset(scope: string, accountId: string, activity: GuidedActivity): Promise<boolean>
    replacePreset(scope: string, accountId: string, name: string, activity: GuidedActivity): Promise<boolean>
    renamePreset(scope: string, accountId: string, id: string, name: string): Promise<boolean>
    removePreset(scope: string, accountId: string, id: string): Promise<void>
    clearRuns(scope: string, accountId: string): Promise<void>
    popular(scope: string, limit: number): Promise<Array<{ command: string; count: number }>>
}

export const CAP_GuidedActivityRepo = defineCapability<IGuidedActivityRepo>('common.guidedActivityRepo')
