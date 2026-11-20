/** Throws at startup naming exactly the config keys that are empty, so an
 *  operator sees what to fill in instead of a generic list or a later
 *  low-level error (ENOENT, UNAVAILABLE). Keys are full dotted names. */
export function requireConfigKeys(
    owner: string,
    values: Record<string, string | undefined>,
    hint: string,
): void {
    const missing = Object.entries(values).filter(([, v]) => !v).map(([k]) => k)
    if (missing.length > 0) {
        throw new Error(`${owner}: missing ${missing.join(', ')} (${hint})`)
    }
}
