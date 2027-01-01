import type { CmdHubProto } from '@cmd-hub/transport'
import type { DashboardEvent } from './service-dashboard'

export function protoToDashboardEvent(e: CmdHubProto.InvokeServer): DashboardEvent | null {
    if (e.progress !== undefined) {
        return {
            kind: 'progress',
            name: e.progress.name,
            current: Number(e.progress.current),
            total: Number(e.progress.total),
        }
    }
    if (e.progressStatus !== undefined) {
        return {
            kind: 'progressStatus',
            name: e.progressStatus.name,
            status: e.progressStatus.status as 'active' | 'done' | 'failed' | 'skipped' | 'removed',
        }
    }
    if (e.intercom !== undefined) {
        return {
            kind: 'intercom',
            actions: e.intercom.actions.map((a) => ({
                id: a.id, label: a.label, icon: a.icon,
            })),
        }
    }
    if (e.file !== undefined && e.file.handle) {
        return { kind: 'file', handle: e.file.handle }
    }
    if (e.done !== undefined) {
        return { kind: 'done', finalMessage: e.done.finalMessage ?? '' }
    }
    if (e.uiMessage !== undefined) {
        const env = e.uiMessage
        let payload: Record<string, unknown> = {}
        try {
            const text = Buffer.from(env.payloadJson).toString('utf8')
            payload = text ? JSON.parse(text) : {}
        } catch {
            // Malformed payload — surface as text fallback.
            return {
                kind: 'uiMessage',
                message: { kind: 'text', text: `[malformed UiMessage envelope: kind=${env.kind}]`, severity: 'error' } as import('@cmd-hub/common').UiMessage,
                compatibilityId: env.compatibilityId,
                version: env.version,
            }
        }
        const severity = env.severity ? (env.severity as import('@cmd-hub/common').UiSeverity) : undefined
        const message = { kind: env.kind, severity, ...payload } as unknown as import('@cmd-hub/common').UiMessage
        return {
            kind: 'uiMessage',
            message,
            compatibilityId: env.compatibilityId,
            version: env.version,
        }
    }
    if (e.liveLog !== undefined) {
        return { kind: 'liveLog', lines: e.liveLog.lines ?? [] }
    }
    return null
}
