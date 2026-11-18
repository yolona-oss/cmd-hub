/* Telegram message chunking. Telegram's hard message limit is 4096 chars;
 * anything longer comes back as `400: Bad Request: message is too long`.
 * Every Telegram-bound send in this plugin runs through `chunkForTelegram`
 * before it hits the wire so a 10K-char dashboard echo or a long stack
 * trace splits cleanly across multiple messages.
 *
 * Lives in its own module so unit tests don't have to drag the full plugin
 * runtime into Jest's module graph. */

/** Soft cap that leaves room for any prefix Telegraf may prepend. */
export const TG_MAX_MESSAGE_CHARS = 4000

/** Split a long message into Telegram-sized chunks. Prefers newline
 *  boundaries when one falls within the last ~10% of a chunk; otherwise
 *  hard-splits at the limit. Single-newline-free messages (rare; mostly
 *  long stack traces) still split cleanly because the hard cut is the
 *  fallback. */
export function chunkForTelegram(text: string, max: number = TG_MAX_MESSAGE_CHARS): string[] {
    if (text.length <= max) return [text]
    const out: string[] = []
    let remaining = text
    while (remaining.length > max) {
        const window = remaining.slice(0, max)
        const softStart = Math.floor(max * 0.9)
        const breakAt = window.lastIndexOf('\n', max)
        const cut = breakAt >= softStart ? breakAt + 1 : max
        out.push(remaining.slice(0, cut))
        remaining = remaining.slice(cut)
    }
    if (remaining.length > 0) out.push(remaining)
    return out
}
