/* Unit tests for the message-chunker that wraps every Telegram send.
 * Telegram errors with "message is too long" past 4096 chars, so this is
 * the load-bearing boundary for /scraper-shaped commands that emit dashboard
 * echoes longer than that. */

import { chunkForTelegram, TG_MAX_MESSAGE_CHARS } from '../chunk'

describe('chunkForTelegram', () => {
    it('returns the original message as a single chunk when under the limit', () => {
        const text = 'hello world\nline 2\nline 3'
        expect(chunkForTelegram(text)).toEqual([text])
    })

    it('returns a single chunk for a message exactly at the limit', () => {
        const text = 'a'.repeat(TG_MAX_MESSAGE_CHARS)
        expect(chunkForTelegram(text)).toEqual([text])
    })

    it('splits at a newline when one falls in the soft-break window (last 10%)', () => {
        // Build a message where a newline lands ~95% through the first window.
        const max = 100
        const head = 'x'.repeat(94)
        const tail = 'y'.repeat(50)
        const text = head + '\n' + tail
        const chunks = chunkForTelegram(text, max)
        expect(chunks.length).toBe(2)
        // First chunk should end with the newline.
        expect(chunks[0].endsWith('\n')).toBe(true)
        expect(chunks[0]).toBe(head + '\n')
        expect(chunks[1]).toBe(tail)
    })

    it('hard-splits when no newline falls within the soft-break window', () => {
        const max = 100
        // Newline at char 50 — too early to soft-break (out of last 10%).
        const text = 'a'.repeat(50) + '\n' + 'b'.repeat(150)
        const chunks = chunkForTelegram(text, max)
        // Hard-cut at 100, so chunk[0] is 'a'*50 + '\n' + 'b'*49.
        expect(chunks[0].length).toBe(max)
        expect(chunks.reduce((sum: number, c: string) => sum + c.length, 0)).toBe(text.length)
    })

    it('handles a long message with no newlines at all (worst case)', () => {
        const max = 100
        const text = 'z'.repeat(350)
        const chunks = chunkForTelegram(text, max)
        expect(chunks.length).toBe(4)  // 100 + 100 + 100 + 50
        expect(chunks[0].length).toBe(max)
        expect(chunks[3].length).toBe(50)
        expect(chunks.join('')).toBe(text)
    })

    it('preserves total content across chunks', () => {
        const max = 50
        // Realistic: many short lines plus one giant unbroken span.
        const text = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n')
            + '\n' + 'X'.repeat(200)
        const chunks = chunkForTelegram(text, max)
        expect(chunks.join('')).toBe(text)
        for (const c of chunks) {
            expect(c.length).toBeLessThanOrEqual(max)
        }
    })

    it('returns an empty array for an empty input', () => {
        expect(chunkForTelegram('')).toEqual([''])
    })

    it('default limit is 4000 (margin under Telegram\'s 4096 hard cap)', () => {
        expect(TG_MAX_MESSAGE_CHARS).toBe(4000)
        const text = 'a'.repeat(4500)
        const chunks = chunkForTelegram(text)
        for (const c of chunks) {
            expect(c.length).toBeLessThanOrEqual(TG_MAX_MESSAGE_CHARS)
        }
    })

    it('splits a realistic dashboard-shaped message at line boundaries', () => {
        // 200 lines of 30 chars each = ~6000 chars; should split into ~2 chunks.
        const lines = Array.from({ length: 200 }, (_, i) => `field-${i}: some-value-here`)
        const text = lines.join('\n')
        const chunks = chunkForTelegram(text)
        expect(chunks.length).toBeGreaterThan(1)
        // Reassembly must match.
        expect(chunks.join('')).toBe(text)
        // Most chunks should end on a newline (we picked soft breaks).
        const softBreaks = chunks.slice(0, -1).filter((c: string) => c.endsWith('\n')).length
        expect(softBreaks).toBeGreaterThan(0)
    })
})
