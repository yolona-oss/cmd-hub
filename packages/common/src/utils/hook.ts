import { log } from '../application/logger'

/** Bind a log prefix once and get back a `safeCall` that prepends it to
 *  every warning. Reduces boilerplate at the call sites — the prefix is a
 *  single source of truth instead of repeating the namespace 20+ times. */
export function makeSafeCall(prefix: string) {
    return <A extends unknown[]>(
        fn: ((...a: A) => void) | undefined,
        kind: string,
        ...args: A
    ): void => {
        if (!fn) return
        try { fn(...args) }
        catch (e: any) { log.warn(`${prefix}: ${kind} threw: ${e?.message ?? e}`) }
    }
}

/** Invoke an optional hook callback, swallowing any thrown error so a
 *  buggy consumer can't kill the caller. Errors are logged at warn so an
 *  operator can see them. The `kind` arg names the hook for the warning
 *  line (e.g. "progress hook", "tool-call hook").
 *
 *  Use directly when a generic warning prefix is fine, or call
 *  {@link makeSafeCall} to bind a caller-specific prefix once. */
export const safeCall = makeSafeCall('safeCall')
