import { safeCall, makeSafeCall } from '../hook'
import { log } from '../../application/logger'

describe('safeCall', () => {
    let warnSpy: jest.SpyInstance
    beforeEach(() => { warnSpy = jest.spyOn(log, 'warn').mockImplementation(() => {}) })
    afterEach(() => { warnSpy.mockRestore() })

    it('is a no-op when fn is undefined', () => {
        expect(() => safeCall(undefined, 'x', 1, 2)).not.toThrow()
        expect(warnSpy).not.toHaveBeenCalled()
    })

    it('forwards args to fn and returns void', () => {
        const fn: (a: string, b: string, c: number) => void = jest.fn()
        safeCall(fn, 'kind', 'a', 'b', 3)
        expect(fn).toHaveBeenCalledWith('a', 'b', 3)
    })

    it('swallows thrown errors and logs at warn', () => {
        const fn: (n: number) => void = () => { throw new Error('boom') }
        expect(() => safeCall(fn, 'progress hook', 1)).not.toThrow()
        expect(warnSpy).toHaveBeenCalledTimes(1)
        expect(warnSpy.mock.calls[0][0]).toMatch(/^safeCall: progress hook threw: boom$/)
    })
})

describe('makeSafeCall', () => {
    let warnSpy: jest.SpyInstance
    beforeEach(() => { warnSpy = jest.spyOn(log, 'warn').mockImplementation(() => {}) })
    afterEach(() => { warnSpy.mockRestore() })

    it('returns a safeCall bound with the given prefix', () => {
        const fn: (s: string) => void = () => { throw new Error('nope') }
        const sc = makeSafeCall('my-module')
        sc(fn, 'tool-call hook', 'arg')
        expect(warnSpy.mock.calls[0][0]).toMatch(/^my-module: tool-call hook threw: nope$/)
    })

    it('still no-ops on undefined fn', () => {
        const sc = makeSafeCall('p')
        expect(() => sc(undefined, 'kind')).not.toThrow()
        expect(warnSpy).not.toHaveBeenCalled()
    })
})
