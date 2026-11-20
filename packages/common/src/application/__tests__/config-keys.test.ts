import { requireConfigKeys } from '../config-keys'

describe('requireConfigKeys', () => {
    it('passes when every key has a value', () => {
        expect(() => requireConfigKeys('Mw', { 'a.b': 'x', 'a.c': 'y' }, 'hint')).not.toThrow()
    })

    it('names only the missing keys', () => {
        expect(() => requireConfigKeys('Mw', { 'a.b': 'x', 'a.c': '', 'a.d': undefined }, 'set them'))
            .toThrow('Mw: missing a.c, a.d (set them)')
    })
})
