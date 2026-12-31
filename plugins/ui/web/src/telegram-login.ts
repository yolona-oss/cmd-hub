import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { telegramExternalId } from '@cmd-hub/common'

const fieldNames = new Set(['id', 'auth_date', 'first_name', 'last_name', 'username', 'photo_url'])
export const TELEGRAM_LOGIN_MAX_AGE_MS = 24 * 60 * 60 * 1000

export interface VerifiedTelegramLogin {
    externalId: string
    displayName: string
    assertion: string
    expiresAt: number
}

export function verifyTelegramLogin(
    input: unknown,
    botToken: string,
    now = Date.now(),
): VerifiedTelegramLogin | null {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null
    const { hash, ...fields } = input as Record<string, unknown>
    if (typeof hash !== 'string' || !/^[\da-f]{64}$/i.test(hash)) return null
    const externalId = telegramExternalId(fields.id)
    const authDate = fields.auth_date
    if (!externalId || !/^[1-9]\d*$/.test(String(authDate))) return null
    const issuedAt = Number(authDate) * 1000
    const expiresAt = issuedAt + TELEGRAM_LOGIN_MAX_AGE_MS
    if (!Number.isSafeInteger(issuedAt) || issuedAt > now + 60_000 || expiresAt <= now) return null

    const lines: string[] = []
    for (const key of Object.keys(fields).sort()) {
        const value = fields[key]
        if (!fieldNames.has(key) || (typeof value !== 'string' && typeof value !== 'number')
            || /[\r\n]/.test(String(value))) return null
        lines.push(`${key}=${value}`)
    }
    const key = createHash('sha256').update(botToken).digest()
    const expected = createHmac('sha256', key).update(lines.join('\n')).digest()
    if (!timingSafeEqual(expected, Buffer.from(hash, 'hex'))) return null

    const displayName = [fields.first_name, fields.last_name]
        .filter((name): name is string => typeof name === 'string')
        .join(' ').trim()
    return { externalId, displayName: displayName || 'Telegram user', assertion: hash.toLowerCase(), expiresAt }
}
