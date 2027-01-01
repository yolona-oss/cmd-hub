import { z } from 'zod'

export const NodeIdentity = z.object({
    nodeId: z.string().uuid(),
    token: z.string().regex(/^[a-f0-9]{64}$/),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    address: z.string().regex(/^127\.0\.0\.1:\d+$/),
})

export type NodeIdentity = z.infer<typeof NodeIdentity>

export const identityFile = '.local/node.json'
