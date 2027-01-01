import type { BaseCommandIdentity, ArgTree } from '@cmd-hub/common'

export interface PoolCommand extends BaseCommandIdentity {
    /** Single root tree describing the command's arguments. May be a leaf
     *  (single-arg commands) or a branch (multi-argument commands). */
    args: ArgTree
    aliases: string[]
    preflightPaths?: readonly string[]
    /** Capability keys this command needs at run time. Carried through from
     *  the node's manifest for operator tooling and Phase C eligibility. */
    requires?: readonly string[]
}

export interface PoolMember {
    nodeId: string
    version: string
    command: PoolCommand
    /** Undefined admits every UI. An empty set admits none. */
    eligibleUIs?: ReadonlySet<string>
}

export function eligibleForUI(member: PoolMember, uiName: string): boolean {
    return !member.eligibleUIs || member.eligibleUIs.has(uiName)
}

export type PoolJoinResult =
    | { ok: true }
    | { ok: false; reason: string }

interface PoolEntry {
    compatibilityId: string
    major: number
    members: PoolMember[]
    rrIndex: number
}

function majorOf(version: string): number | null {
    const m = version.match(/^(\d+)\./)
    return m ? Number(m[1]) : null
}

export class CommandPool {
    private readonly pools = new Map<string, PoolEntry>()

    checkJoin(cmd: PoolCommand, replacing?: string): PoolJoinResult {
        if (!cmd.name) return { ok: false, reason: 'missing command name' }
        if (!cmd.compatibilityId) return { ok: false, reason: 'missing compatibility_id' }
        if (!cmd.version) return { ok: false, reason: 'missing version' }
        const major = majorOf(cmd.version)
        if (major === null) return { ok: false, reason: `invalid semver version: ${cmd.version}` }

        const existing = this.pools.get(cmd.name)
        if (!existing || (replacing && existing.members.every(member => member.nodeId === replacing))) return { ok: true }
        if (existing.compatibilityId !== cmd.compatibilityId) {
            return {
                ok: false,
                reason:
                    `compatibility_id mismatch: pool has "${existing.compatibilityId}", ` +
                    `this node declares "${cmd.compatibilityId}"`,
            }
        }
        if (existing.major !== major) {
            return {
                ok: false,
                reason: `incompatible major version: pool is ${existing.major}.x, this node is ${major}.x`,
            }
        }
        return { ok: true }
    }

    join(nodeId: string, cmd: PoolCommand, eligibleUIs?: ReadonlySet<string>): PoolJoinResult {
        const result = this.checkJoin(cmd)
        if (!result.ok) return result
        const member = { nodeId, version: cmd.version, command: cmd, eligibleUIs }
        const existing = this.pools.get(cmd.name)
        if (existing) {
            existing.members.push(member)
        } else {
            this.pools.set(cmd.name, {
                compatibilityId: cmd.compatibilityId,
                major: majorOf(cmd.version)!,
                members: [member],
                rrIndex: 0,
            })
        }
        return result
    }

    removeNode(nodeId: string): void {
        for (const [name, entry] of this.pools) {
            entry.members = entry.members.filter((m) => m.nodeId !== nodeId)
            if (entry.members.length === 0) this.pools.delete(name)
        }
    }

    members(name: string): PoolMember[] {
        return this.pools.get(name)?.members ?? []
    }

    names(): string[] {
        return [...this.pools.keys()]
    }

    hasProvider(name: string, uiName: string): boolean {
        return this.members(name).some(m => eligibleForUI(m, uiName))
    }

    /** Round-robin over providers matching the optional node and UI. */
    pick(name: string, opts?: { nodeId?: string; uiName?: string; excluded?: ReadonlySet<string> }): PoolMember | null {
        const entry = this.pools.get(name)
        if (!entry || entry.members.length === 0) return null
        const eligible = entry.members.filter(m => !opts?.excluded?.has(m.nodeId)
            && (opts?.uiName === undefined || eligibleForUI(m, opts.uiName)))
        if (eligible.length === 0) return null
        if (opts?.nodeId) return eligible.find(m => m.nodeId === opts.nodeId) ?? null
        const pick = eligible[entry.rrIndex % eligible.length]
        entry.rrIndex = (entry.rrIndex + 1) % eligible.length
        return pick
    }
}
