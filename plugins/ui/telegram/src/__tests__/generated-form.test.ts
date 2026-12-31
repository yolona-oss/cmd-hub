import { argBranch, argLeaf } from '@cmd-hub/common'
import { generateTelegramForm } from '../generated-form'
import type { TgContext } from '../types'

it('uses valid saved values ahead of defaults and asks for the first missing required field', async () => {
    const tree = argBranch({
        options: argBranch({
            format: argLeaf({ required: true, persistent: true, choices: ['Text', 'CSV'], default: 'Text' }),
            page: argLeaf({ type: 'number', required: true, persistent: true }),
            includeLinks: argLeaf({ type: 'bool', default: 'false' }),
        }),
    })
    const form = generateTelegramForm('report', 'Report', tree, new Map([
        ['options/format', 'CSV'],
        ['options/page', 'bad value'],
    ]), false)
    const ctx = {} as TgContext
    expect(form.answers).toEqual(new Map([
        ['options/format', 'CSV'],
        ['options/includeLinks', 'false'],
    ]))
    const prompt = form.screens.get(form.entry(form.answers))?.prompt
    expect(prompt?.key).toBe('options/page')
    expect(prompt?.validate?.('bad value', form.answers, ctx)).toBeTruthy()
    expect(prompt?.validate?.('0', form.answers, ctx)).toBeUndefined()
    form.answers.set('options/page', '0')
    const summary = form.screens.get(form.entry(form.answers))
    expect(summary?.prompt).toBeUndefined()
    const rows = typeof summary?.rows === 'function' && await summary.rows(form.answers, ctx)
    expect(rows).toContainEqual([expect.objectContaining({ kind: 'run', args: {
        'options/format': { answer: 'options/format' },
        'options/page': { answer: 'options/page' },
        'options/includeLinks': { answer: 'options/includeLinks' },
    } })])
})

it('offers a saved text value as a suggestion while accepting arbitrary valid text', () => {
    const form = generateTelegramForm('report', 'Report', argBranch({
        title: argLeaf({ required: true, default: 'Link report' }),
    }), new Map(), false)
    const screen = Array.from(form.screens.values()).find(item => item.prompt?.key === 'title')
    expect(screen?.prompt?.mode).toBe('suggestions')
    expect(screen?.rows).toContainEqual([{ kind: 'answer', label: 'Link report', value: 'Link report' }])
    expect(screen?.prompt?.validate?.('Release notes', form.answers, {} as TgContext)).toBeUndefined()
})
