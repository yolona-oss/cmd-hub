import { NodeSessionTable, SESSION_METADATA_KEY } from '../node-session-table'

describe('NodeSessionTable', () => {
    it('issues a resolvable session per node', () => {
        const t = new NodeSessionTable()
        const s = t.issue('n1', 'fp1')
        expect(s.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
        expect(t.resolve(s.token)).toEqual({ token: s.token, nodeId: 'n1', fingerprint: 'fp1', generation: 1 })
        expect(t.isCurrent(s)).toBe(true)
    })

    it('a new issue for the same node supersedes the old token', () => {
        const t = new NodeSessionTable()
        const first = t.issue('n1', 'fp1')
        const second = t.issue('n1', 'fp1')
        expect(second.generation).toBe(2)
        expect(t.resolve(first.token)).toBeNull()
        expect(t.isCurrent(first)).toBe(false)
        expect(t.isCurrent(second)).toBe(true)
    })

    it('revoke only removes the current session', () => {
        const t = new NodeSessionTable()
        const first = t.issue('n1', 'fp1')
        const second = t.issue('n1', 'fp1')
        expect(t.revoke(first)).toBe(false)
        expect(t.resolve(second.token)).not.toBeNull()
        expect(t.revoke(second)).toBe(true)
        expect(t.resolve(second.token)).toBeNull()
    })

    it('exports the metadata key nodes send the token under', () => {
        expect(SESSION_METADATA_KEY).toBe('x-cmdhub-session')
    })
})
