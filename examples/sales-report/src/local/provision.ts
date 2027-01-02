import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { requireCap, type AppLike } from '@cmd-hub/common'
import { CAP_CmdNodeRegistry, CAP_GrpcBoundAddress } from '@cmd-hub/transport'
import { localNodeConfig } from '../shared/node-identity'

async function savedIdentity(file: string) {
    try {
        const saved = JSON.parse(await readFile(file, 'utf8'))
        // The previous demo stored the four identity fields at the top level.
        if (saved.hub) return localNodeConfig.parse(saved).hub
        return localNodeConfig.shape.hub.parse({
            ...saved, nodeName: 'telegram-example-node', version: '1.0.0', certFingerprint: saved.fingerprint,
        })
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        return undefined
    }
}

export async function provisionNode(app: AppLike, file: string, owner?: string) {
    const registry = requireCap(app, CAP_CmdNodeRegistry)
    const address = requireCap(app, CAP_GrpcBoundAddress)
    let identity = await savedIdentity(file)
    const record = identity && await registry.get(identity.nodeId)
    if (identity && record) {
        if (record.state !== 'ACTIVE') throw new Error('The saved node is not active.')
        if ((record.operatorManagerId ?? undefined) !== owner) throw new Error('The saved node has a different owner. Use a separate database and identity file.')
    } else {
        const certFingerprint = randomBytes(32).toString('hex')
        const nodeName = 'telegram-example-node'
        const { nodeId, token } = await registry.provision({
            nodeName, certFingerprint, createdVia: 'manual', autoActivate: true, operatorManagerId: owner,
        })
        identity = { address, nodeId, token, certFingerprint, nodeName, version: '1.0.0' }
    }

    const config = localNodeConfig.parse({
        hub: { ...identity, address },
        invokeServer: { bindAddress: '127.0.0.1:0' },
    })
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    const temporary = `${file}.${process.pid}.tmp`
    await writeFile(temporary, JSON.stringify(config, null, 4), { mode: 0o600, flag: 'wx' })
    await rename(temporary, file)
}
