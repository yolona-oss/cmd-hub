import { syncTelegramWelcomeBanner, TelegramWelcomeBannerSchema } from '../welcome-banner'

it('updates only configured descriptions that differ, including explicit clears', async () => {
    const current: Record<string, string> = { '': 'Welcome', ru: 'Old', en: 'Old override', de: 'Unused' }
    const api = {
        getMyDescription: jest.fn(async (language = '') => ({ description: current[language] })),
        setMyDescription: jest.fn(async (description = '', language = '') => {
            current[language] = description
            return true as const
        }),
    }
    const banner = TelegramWelcomeBannerSchema.parse({
        description: 'Welcome', translations: { ru: 'Updated', en: '' },
    })

    await syncTelegramWelcomeBanner(api, banner)
    expect(api.setMyDescription.mock.calls).toEqual([['Updated', 'ru'], ['', 'en']])
    expect(api.getMyDescription.mock.calls).toEqual([[''], ['ru'], ['en']])
    expect(current.de).toBe('Unused')

    api.setMyDescription.mockClear()
    await syncTelegramWelcomeBanner(api, banner)
    expect(api.setMyDescription).not.toHaveBeenCalled()
})

it('validates Telegram description lengths and language keys', () => {
    expect(TelegramWelcomeBannerSchema.safeParse({ description: '📊'.repeat(512) }).success).toBe(true)
    expect(TelegramWelcomeBannerSchema.safeParse({ description: '📊'.repeat(513) }).success).toBe(false)
    expect(TelegramWelcomeBannerSchema.safeParse({ description: '', translations: { 'en-US': 'Welcome' } }).success).toBe(false)
})
