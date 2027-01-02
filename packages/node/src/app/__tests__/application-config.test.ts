import { Phase, readArguments } from '@cmd-hub/common'
import { CmdNodeApp } from '../cmd-node-app'
import { HubClientMiddleware } from '../../middleware/hub-client-middleware'

const hub = { address: '127.0.0.1:1', token: 'test', nodeId: 'n1', nodeName: 'one', version: '1.0.0' }

it('keeps worker startup flags local to the node', async () => {
    const startupOptions = { queue: { type: 'string' } } as const
    const node = new CmdNodeApp({ inlineConfig: { hub }, arguments: { argv: ['--queue=night'] } })
        .use({ phase: Phase.Services, startupOptions, install: jest.fn() })
    await node.loadConfig()
    expect(readArguments(node, startupOptions)).toEqual({ queue: 'night' })
    expect(node.config).toEqual({ hub })
    expect(JSON.stringify(await node.getManifest())).not.toContain('night')
})

it('uses the registered identity in the manifest and releases run on shutdown', async () => {
    const node = new CmdNodeApp({ name: 'node-config-test', inlineConfig: { hub } })
        .use(new HubClientMiddleware({ skipNetwork: true, insecure: true }))
    await node.Initialize()
    const running = node.run()
    try {
        expect(await node.getManifest()).toMatchObject({ nodeId: 'n1', nodeName: 'one', version: '1.0.0' })
    } finally {
        await node.terminate()
    }
    await running
})

it.each(['nodeId', 'nodeName', 'version'])('rejects a conflicting %s before starting listeners', async key => {
    const install = jest.fn()
    const node = new CmdNodeApp({ [key]: 'other', inlineConfig: { hub } }).use(install)
    await expect(node.Initialize()).rejects.toThrow(`hub.${key}`)
    expect(install).not.toHaveBeenCalled()
})
