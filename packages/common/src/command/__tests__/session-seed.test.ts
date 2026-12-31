import { decodeSessionSeed, encodeSessionSeed, MAX_SESSION_SEED_BYTES } from '../session-seed'

it('round trips a session seed and preserves the legacy empty and opaque payload behavior', () => {
    const seed = { locale: 'ru', preferences: { limit: 3, flags: [true, null] } }
    expect(decodeSessionSeed(encodeSessionSeed(seed))).toEqual(seed)
    expect(decodeSessionSeed()).toBeUndefined()
    expect(decodeSessionSeed(new Uint8Array())).toBeUndefined()
    expect(decodeSessionSeed(Buffer.from('existing opaque blob'))).toBeUndefined()
})

it('rejects oversized or malformed tagged data without echoing the payload', () => {
    expect(() => encodeSessionSeed({ data: 'a'.repeat(MAX_SESSION_SEED_BYTES) })).toThrow('size limit')
    expect(() => decodeSessionSeed(Buffer.from('cmd-hub.session.v1\n["private"]'))).toThrow('Invalid invocation session seed')
})
