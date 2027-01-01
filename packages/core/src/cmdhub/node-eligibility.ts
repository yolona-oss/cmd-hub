import type { NodeRecord } from '@cmd-hub/common'

/** Registry checks shared by live dispatch and the operator snapshot. */
export function nodeCommandBlock(node: NodeRecord | null | undefined, command: string) {
    if (!node) return 'unregistered'
    if (node.state !== 'ACTIVE') return node.state === 'DISABLED' ? 'disabled' : 'pending approval'
    if (node.allowedCommands && !node.allowedCommands.includes(command)) return 'command restricted'
    return undefined
}
