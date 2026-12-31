import type { Telegram } from 'telegraf'
import { z } from 'zod'

const description = z.string().refine(value => [...value].length <= 512, 'Use at most 512 characters')

export const TelegramWelcomeBannerSchema = z.object({
    description,
    translations: z.record(z.string().regex(/^[a-z]{2}$/), description).optional(),
}).strict()

export async function syncTelegramWelcomeBanner(
    api: Pick<Telegram, 'getMyDescription' | 'setMyDescription'>,
    banner: z.infer<typeof TelegramWelcomeBannerSchema>,
): Promise<void> {
    const descriptions = [['', banner.description], ...Object.entries(banner.translations ?? {})] as const
    for (const [language, desired] of descriptions) {
        const current = await api.getMyDescription(language)
        if (current.description !== desired) await api.setMyDescription(desired, language)
    }
}
