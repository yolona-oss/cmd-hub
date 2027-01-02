import { z } from 'zod'

export const demoSchema = z.object({
    demo: z.object({ operatorTelegramId: z.string().regex(/^[1-9]\d*$/).optional() }).default({}),
})

export type DemoConfig = z.infer<typeof demoSchema>

// Additional constraints specific to this local, insecure demo. Run before opening any connections.
const loopback = z.string().regex(/^127\.0\.0\.1:\d+$/).refine(address => {
    const port = Number(address.split(':')[1])
    return port === 0 || (port >= 1024 && port <= 65535)
})
const localConfig = demoSchema.extend({
    storage: z.object({
        url: z.string().regex(/^mongodb:\/\/127\.0\.0\.1:\d+\/cmdhub_telegram_(?:staging|example)(?:_[A-Za-z0-9_]+)?\?/),
        billingLedger: z.literal(true),
    }),
    access: z.object({ masterTelegramIds: z.array(z.string()) }),
    telegram: z.object({
        botToken: z.string().regex(/^\d+:[A-Za-z0-9_-]+$/),
        privateChatUserIds: z.array(z.string()).min(1),
    }),
    grpc: z.object({ bindAddress: loopback }),
    gridfs: z.object({ bindAddress: loopback, publicBaseUrl: z.string() }),
})

export function validateLocalConfig(config: unknown) {
    const { access, demo, telegram, grpc, gridfs } = localConfig.parse(config)
    const roles = [...access.masterTelegramIds, demo.operatorTelegramId]
    if (roles.some(id => id && !telegram.privateChatUserIds.includes(id))) {
        throw new Error('Include the master and operator IDs in telegram.privateChatUserIds.')
    }
    const samePort = grpc.bindAddress === gridfs.bindAddress && !grpc.bindAddress.endsWith(':0')
    if (samePort || gridfs.publicBaseUrl !== `http://${gridfs.bindAddress}`) {
        throw new Error('Use distinct loopback ports and point gridfs.publicBaseUrl at the upload listener.')
    }
}
