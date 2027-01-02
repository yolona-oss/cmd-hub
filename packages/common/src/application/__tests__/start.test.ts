import { z } from 'zod'
import { Application } from '../application'
import { readConfigSlice } from '../middleware-types'
import { Phase } from '../phase'

class TestApp extends Application {
    run = jest.fn(async () => {})
}

function testApp() {
    return new TestApp({
        name: `test-start-${process.pid}`, baseSchema: z.object({}),
        inlineConfig: { network: { port: '1234' } },
    })
}

it('loads config without installing anything and never transforms a validated slice twice', async () => {
    const install = jest.fn()
    const network = {
        phase: Phase.Transport, namespace: 'network', install,
        schema: z.object({ port: z.string().transform(Number) }),
    }
    const app = testApp().use(network)
    await app.loadConfig()
    expect(readConfigSlice(app, network)).toEqual({ port: 1234 })
    expect(install).not.toHaveBeenCalled()
    expect(app.isInitialized()).toBe(false)
})

it('stops during installation without leaking middleware or entering run', async () => {
    let entered!: () => void
    const installing = new Promise<void>(resolve => { entered = resolve })
    let finish!: () => void
    const ready = new Promise<void>(resolve => { finish = resolve })
    const uninstall = jest.fn()
    const app = testApp().use({ phase: Phase.Services, async install() { entered(); await ready }, uninstall })
    const running = app.start()
    await installing
    const stopping = app.terminate()
    finish()
    await Promise.all([running, stopping, app.terminate()])
    expect(uninstall).toHaveBeenCalledTimes(1)
    expect(app.run).not.toHaveBeenCalled()
    expect(app.isRunning()).toBe(false)
})

it('cleans up a failed run and removes signal handlers', async () => {
    const count = process.listenerCount('SIGTERM')
    const uninstall = jest.fn()
    const app = testApp().use(() => uninstall)
    app.run.mockRejectedValue(new Error('run failed'))
    await expect(app.start()).rejects.toThrow('run failed')
    expect(uninstall).toHaveBeenCalledTimes(1)
    expect(process.listenerCount('SIGTERM')).toBe(count)
})
