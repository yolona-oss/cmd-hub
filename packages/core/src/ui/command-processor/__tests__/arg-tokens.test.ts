import { argBranch, argLeaf } from '@cmd-hub/common'
import { tokenizeCommandArgs } from '../arg-tokens'

const tree = argBranch({
    url: argLeaf(),
    limit: argLeaf({ type: 'number' }),
    ai: argBranch({ model: argLeaf() }),
})

describe('tokenizeCommandArgs', () => {
    it.each([
        ['limit=10', ['--limit', '10']],
        ['ai/model=gpt', ['--ai/model', 'gpt']],
        ['model=gpt', ['--model', 'gpt']],
        ['https://example.com/?a=b', ['https://example.com/?a=b']],
        ['foo=bar', ['foo=bar']],
        ['--limit 5', ['--limit', '5']],
        ['a   b', ['a', 'b']],
        ['', []],
    ])('%s', (input, expected) => {
        expect(tokenizeCommandArgs(input, tree)).toEqual(expected)
    })

    it('passes everything through when the command has no tree', () => {
        expect(tokenizeCommandArgs('limit=10', undefined)).toEqual(['limit=10'])
    })
})
