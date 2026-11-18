import { randomBytes } from 'crypto'

/** gRPC metadata key a node sends its session token under on every call
 *  after Register. */
export const SESSION_METADATA_KEY = 'x-cmdhub-session'

export interface NodeSession {
    readonly token: string
    readonly nodeId: string
    readonly fingerprint: string
    readonly generation: number
}

/** In-memory table of live node sessions. One current session per node:
 *  issuing a new one supersedes the previous token, so a late event from
 *  an old heartbeat stream can be told apart from the live one. */
export class NodeSessionTable {
    private readonly byToken = new Map<string, NodeSession>()
    private readonly currentByNode = new Map<string, NodeSession>()
    private readonly generations = new Map<string, number>()

    issue(nodeId: string, fingerprint: string): NodeSession {
        const generation = (this.generations.get(nodeId) ?? 0) + 1
        this.generations.set(nodeId, generation)
        const prev = this.currentByNode.get(nodeId)
        if (prev) this.byToken.delete(prev.token)
        const session: NodeSession = {
            token: randomBytes(32).toString('base64url'),
            nodeId,
            fingerprint,
            generation,
        }
        this.byToken.set(session.token, session)
        this.currentByNode.set(nodeId, session)
        return session
    }

    resolve(token: string): NodeSession | null {
        return this.byToken.get(token) ?? null
    }

    isCurrent(session: NodeSession): boolean {
        return this.currentByNode.get(session.nodeId)?.token === session.token
    }

    /** Drops the node's session only if `session` is still the current one.
     *  Returns whether anything was removed. */
    revoke(session: NodeSession): boolean {
        if (!this.isCurrent(session)) return false
        this.byToken.delete(session.token)
        this.currentByNode.delete(session.nodeId)
        return true
    }
}
