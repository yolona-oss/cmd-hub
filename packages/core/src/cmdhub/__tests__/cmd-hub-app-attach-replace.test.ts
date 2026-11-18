import { z } from 'zod'
import { ManifestAggregator } from '@cmd-hub/transport'
import { CmdHubApp } from '../cmd-hub-app'

function manifest(nodeId: string): any {
    return {
        nodeId, nodeName: nodeId, version: '1.0.0',
        commands: [{
            name: 'echo', compatibilityId: 'com.ex.echo', version: '1.0.0',
            description: '', aliases: [], requires: [],
        }],
        services: [], configs: [], hardware: {}, metrics: {}, publishedCapabilities: [],
    }
}

describe('CmdHubApp aggregator wrapper', () => {
    it('passes { replace: true } through so re-registering nodes are accepted', () => {
        const app = new CmdHubApp<any>({
            configPath: '', baseSchema: z.object({}), inlineConfig: {}, name: 'attach-replace-test',
        })
        const agg = new ManifestAggregator()
        ;(app as unknown as { _wrapAggregatorWarnings(a: ManifestAggregator): void })._wrapAggregatorWarnings(agg)

        expect(agg.attach(manifest('n1')).ok).toBe(true)
        expect(agg.attach(manifest('n1'), undefined, { replace: true }).ok).toBe(true)
    })
})
