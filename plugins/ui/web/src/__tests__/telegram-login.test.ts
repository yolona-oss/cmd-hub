import { createHash, createHmac } from 'node:crypto'
import { TELEGRAM_LOGIN_MAX_AGE_MS, verifyTelegramLogin } from '../telegram-login'

const token = 'widget-test-token'
const now = 1_800_000_000_000
function sign(fields: { id: number; auth_date: number; first_name: string }) {
    const data = Object.entries(fields).sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => `${key}=${value}`).join('\n')
    const key = createHash('sha256').update(token).digest()
    return { ...fields, hash: createHmac('sha256', key).update(data).digest('hex') }
}

describe('Telegram Login Widget verification', () => {
    const fields = { id: 101, auth_date: now / 1000, first_name: 'First' }

    it('uses the verified Telegram ID and rejects an altered identity', () => {
        const assertion = sign(fields)
        expect(verifyTelegramLogin(assertion, token, now)).toMatchObject({ externalId: '101', displayName: 'First' })
        expect(verifyTelegramLogin({ ...assertion, id: 102 }, token, now)).toBeNull()
        expect(verifyTelegramLogin(assertion, 'other-bot', now)).toBeNull()
    })

    it('rejects stale, future, malformed, and ambiguous payloads', () => {
        expect(verifyTelegramLogin(sign(fields), token, now + TELEGRAM_LOGIN_MAX_AGE_MS)).toBeNull()
        expect(verifyTelegramLogin(sign(fields), token, now - 61_000)).toBeNull()
        expect(verifyTelegramLogin({ ...sign(fields), hash: 'ab' }, token, now)).toBeNull()
        expect(verifyTelegramLogin(sign({ ...fields, first_name: 'First\nusername=other' }), token, now)).toBeNull()
    })
})
