import { randomBytes } from 'node:crypto'
import type { IManagerRepo, ManagerRecord } from '@cmd-hub/common'

export const SESSION_TTL_MS = 24 * 60 * 60 * 1000
export const LOGIN_TTL_MS = 5 * 60 * 1000

export class WebSessions {
    private readonly sessions = new Map<string, { managerId: string; expiresAt: number }>()
    private readonly loginAttempts = new Map<string, number>()
    private readonly usedAssertions = new Map<string, number>()
    private sweepTimer?: ReturnType<typeof setInterval>

    constructor(
        private readonly findManager: IManagerRepo['findById'],
        private readonly disconnect: (token: string) => void,
    ) {}

    start(): void {
        if (this.sweepTimer) return
        this.sweepTimer = setInterval(() => {
            const now = Date.now()
            for (const [token, session] of this.sessions) {
                if (session.expiresAt <= now) this.revoke(token)
            }
            for (const store of [this.loginAttempts, this.usedAssertions]) {
                for (const [key, expiresAt] of store) {
                    if (expiresAt <= now) store.delete(key)
                }
            }
        }, 60_000)
        this.sweepTimer.unref()
    }

    stop(): void {
        clearInterval(this.sweepTimer)
        this.sessions.clear()
        this.loginAttempts.clear()
        this.usedAssertions.clear()
        this.sweepTimer = undefined
    }

    beginLogin(previous?: string): string {
        if (previous) this.loginAttempts.delete(previous)
        const attempt = randomBytes(32).toString('hex')
        this.loginAttempts.set(attempt, Date.now() + LOGIN_TTL_MS)
        return attempt
    }

    isPending(attempt: string, now: number): boolean {
        return (this.loginAttempts.get(attempt) ?? 0) > now
    }

    consume(attempt: string, identity: { assertion: string; expiresAt: number }, now: number): boolean {
        if (!this.isPending(attempt, now) || (this.usedAssertions.get(identity.assertion) ?? 0) > now) return false
        this.loginAttempts.delete(attempt)
        this.usedAssertions.set(identity.assertion, identity.expiresAt)
        return true
    }

    create(managerId: string, previous?: string): string {
        if (previous) this.revoke(previous)
        const token = randomBytes(32).toString('hex')
        this.sessions.set(token, { managerId, expiresAt: Date.now() + SESSION_TTL_MS })
        return token
    }

    async resolve(token: string | undefined): Promise<ManagerRecord | null> {
        if (!token) return null
        const session = this.sessions.get(token)
        if (!session) return null
        if (session.expiresAt <= Date.now()) {
            this.revoke(token)
            return null
        }
        const manager = await this.findManager(session.managerId)
        if (manager?.status !== 'active' || session.expiresAt <= Date.now()) {
            this.revoke(token)
            return null
        }
        return this.sessions.has(token) ? manager : null
    }

    revoke(token: string): void {
        this.sessions.delete(token)
        this.disconnect(token)
    }
}
