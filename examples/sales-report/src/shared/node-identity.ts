import { z } from 'zod'

export const identityFile = '.local/node.json'

export const localNodeConfig = z.object({
    hub: z.object({
        nodeId: z.string().uuid(),
        nodeName: z.literal('telegram-example-node'),
        version: z.literal('1.0.0'),
        token: z.string().regex(/^[a-f0-9]{64}$/),
        certFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
        address: z.string().regex(/^127\.0\.0\.1:\d+$/),
    }),
    invokeServer: z.object({ bindAddress: z.literal('127.0.0.1:0') }),
})
