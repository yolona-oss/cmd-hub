import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { requireCap } from '@cmd-hub/common'
import type { CmdHubApp } from '@cmd-hub/core'
import { CAP_CmdNodeRegistry, CAP_GrpcBoundAddress } from '@cmd-hub/transport'
import { NodeIdentity } from '../shared/node-identity'

export async function provisionNode(hub: CmdHubApp, owner?: string, file?: string): Promise<NodeIdentity> {
    const registry = requireCap(hub, CAP_CmdNodeRegistry)
    const address = requireCap(hub, CAP_GrpcBoundAddress)
    let identity: NodeIdentity | undefined
    if (file) {
        try {
            const saved = NodeIdentity.parse({ ...JSON.parse(await readFile(file, 'utf8')), address })
            const record = await registry.get(saved.nodeId)
            if (record) {
                if (record.state !== 'ACTIVE') throw new Error('The saved node is not active.')
                if ((record.operatorManagerId ?? undefined) !== owner) throw new Error('The saved node has a different owner. Use a separate database and identity file.')
                identity = saved
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
    }

    if (!identity) {
        const fingerprint = randomBytes(32).toString('hex')
        const { nodeId, token } = await registry.provision({
            nodeName: 'telegram-example-node', certFingerprint: fingerprint, createdVia: 'manual', autoActivate: true, operatorManagerId: owner,
        })
        identity = { address, nodeId, token, fingerprint }
    }

    if (file) {
        await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
        const temporary = `${file}.${process.pid}.tmp`
        await writeFile(temporary, JSON.stringify(identity), { mode: 0o600 })
        await rename(temporary, file)
    }
    return identity
}
