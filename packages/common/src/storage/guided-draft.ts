import { defineCapability } from '../application/capability'

export interface GuidedDraft {
    command: string
    answers: [path: string, value: string][]
    expiresAt: number
}

export interface IGuidedDraftRepo {
    load(scope: string, accountId: string): Promise<GuidedDraft | null>
    save(scope: string, accountId: string, draft: GuidedDraft): Promise<void>
    clear(scope: string, accountId: string): Promise<void>
}

export const CAP_GuidedDraftRepo = defineCapability<IGuidedDraftRepo>('common.guidedDraftRepo')
