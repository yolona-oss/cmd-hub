import { z } from 'zod'
import { CAP_SystemConfigRepo, CAP_UserConfigRepo, requireCap } from '@cmd-hub/common'
import { CmdHubApp } from '../../cmdhub/cmd-hub-app'
import { CAP_ConfigRegistry, ConfigRegistry } from '../../config-registry'
import { ConfigBootMiddleware } from '../config-boot-middleware'

it('seeds each registry from its own validated application without changing bootstrap config', async () => {
    ConfigRegistry.register({ name: 'display', scope: 'system', defaults: { theme: 'default' } })
    ConfigRegistry.register({ name: 'site', scope: 'bootstrap', defaults: {} })
    const makeHub = (name: string) => {
        const insert = jest.fn()
        const hub = new CmdHubApp({
            name, baseSchema: z.object({
                display: z.object({ theme: z.string().transform(t => t.toUpperCase()) }),
                site: z.object({ name: z.string() }),
            }),
            inlineConfig: { display: { theme: name }, site: { name } },
        }).use(new ConfigBootMiddleware())
        hub.provide(CAP_SystemConfigRepo, { findByModule: jest.fn(), insertIfAbsent: insert } as never)
        hub.provide(CAP_UserConfigRepo, {} as never)
        return { hub, insert }
    }
    const a = makeHub('registry-a')
    const b = makeHub('registry-b')
    try {
        await a.hub.Initialize()
        expect(ConfigRegistry.getBootstrap('site')).toEqual({ name: 'registry-a' })
        await b.hub.Initialize()
        expect(a.insert).toHaveBeenCalledWith('display', { theme: 'REGISTRY-A' })
        expect(b.insert).toHaveBeenCalledWith('display', { theme: 'REGISTRY-B' })
        expect(() => ConfigRegistry.getBootstrap('site')).toThrow('Multiple applications')
        const registry = requireCap(a.hub, CAP_ConfigRegistry)
        await expect(registry.get('site')).resolves.toEqual({ name: 'registry-a' })
        await expect(registry.set('site', 'name', 'other')).rejects.toThrow('application source')
        expect(a.hub.config.site.name).toBe('registry-a')
        await a.hub.terminate()
        expect(ConfigRegistry.getBootstrap('site')).toEqual({ name: 'registry-b' })
    } finally {
        await Promise.all([a.hub.terminate(), b.hub.terminate()])
    }
})
