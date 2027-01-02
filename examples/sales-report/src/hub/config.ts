import { readFile } from 'node:fs/promises'
import { TelegramWelcomeBannerSchema } from '@cmd-hub/ui-telegram'
import { z } from 'zod'
import { argument } from '../shared/cli'

const telegramId = z.string().regex(/^[1-9]\d*$/)
const port = z.number().int().min(1024).max(65535)

export const TelegramSettings = z.object({
    telegramBotToken: z.string().regex(/^\d+:[A-Za-z0-9_-]+$/),
    telegramTestEnvironment: z.boolean().default(false),
    welcomeBanner: TelegramWelcomeBannerSchema.optional(),
})

export const AppSettings = TelegramSettings.extend({
    testerTelegramIds: z.array(telegramId).min(1),
    masterTelegramIds: z.array(telegramId).default([]),
    operatorTelegramId: telegramId.optional(),
    mongoUrl: z.string().regex(/^mongodb:\/\/127\.0\.0\.1:\d+\/cmdhub_telegram_(?:staging|example)(?:_[A-Za-z0-9_]+)?\?/),
    hubPort: port,
    uploadPort: port,
    starsExcessPaymentMode: z.enum(['automatic', 'review']).default('automatic'),
    starsPackages: z.record(z.string().regex(/^[A-Za-z0-9_-]{1,36}$/), z.object({
        stars: z.number().int().positive().safe(), credits: z.number().int().positive().safe(),
    })).default({}),
}).superRefine((config, ctx) => {
    const roleIds = [...config.masterTelegramIds, ...(config.operatorTelegramId ? [config.operatorTelegramId] : [])]
    if (roleIds.some(id => !config.testerTelegramIds.includes(id))) {
        ctx.addIssue({ code: 'custom', path: ['testerTelegramIds'], message: 'Include the master and operator IDs in the tester list.' })
    }
    if (config.hubPort === config.uploadPort) {
        ctx.addIssue({ code: 'custom', path: ['uploadPort'], message: 'Use a different port for uploads.' })
    }
})

export async function readConfig() {
    return JSON.parse(await readFile(argument('--config') ?? 'config.json', 'utf8')) as unknown
}
