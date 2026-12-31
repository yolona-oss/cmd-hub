export const SESSION_SEED_CAPABILITY = 'cmd-hub.invocation.session-seed.v1'
export const MAX_SESSION_SEED_BYTES = 64 * 1024

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
export type SessionSeed = { [key: string]: JsonValue }

const prefix = Buffer.from('cmd-hub.session.v1\n')

export function encodeSessionSeed(seed: SessionSeed): Uint8Array {
    const bytes = Buffer.concat([prefix, Buffer.from(JSON.stringify(seed))])
    if (bytes.length > MAX_SESSION_SEED_BYTES) throw new RangeError('Invocation session seed exceeds its size limit')
    return bytes
}

export function decodeSessionSeed(blob?: Uint8Array): SessionSeed | undefined {
    if (!blob?.byteLength) return undefined
    const bytes = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength)
    if (!bytes.subarray(0, prefix.length).equals(prefix)) return undefined
    if (bytes.length > MAX_SESSION_SEED_BYTES) throw new RangeError('Invocation session seed exceeds its size limit')
    try {
        const seed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(prefix.length)))
        if (seed === null || typeof seed !== 'object' || Array.isArray(seed)) throw new Error()
        return seed as SessionSeed
    } catch {
        throw new Error('Invalid invocation session seed')
    }
}
