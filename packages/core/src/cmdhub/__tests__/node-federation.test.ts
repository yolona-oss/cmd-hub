import { CAP_NodeRecordRepo, type AppLike } from '@cmd-hub/common'
import { CAP_OperatorAccess } from '../access-policy'
import { CAP_OperatorNodes, NodeFederationMiddleware } from '../../middleware/node-federation-middleware'

it('scopes operators to their own nodes and returns only safe node fields', async () => {
    const node = {
        nodeId: 'n1', nodeName: 'First', operatorManagerId: 'one', state: 'ACTIVE', lastSeen: null,
        tokenHash: 'fixture', certFingerprint: 'fixture',
    }
    const caps = new Map<string, unknown>([[CAP_NodeRecordRepo, {
        list: async () => [node, { ...node, nodeId: 'n2', operatorManagerId: 'two' }],
    }]])
    const app = {
        config: {},
        get: (key: string) => caps.get(key),
        has: (key: string) => caps.has(key),
        provide: (key: string, value: unknown) => caps.set(key, value),
        revoke: (key: string) => caps.delete(key),
    } as unknown as AppLike
    const middleware = new NodeFederationMiddleware()
    await middleware.install(app)
    await expect(app.get(CAP_OperatorNodes)?.listOwnedNodes('one')).resolves.toEqual([
        { id: 'n1', name: 'First', state: 'ACTIVE', lastSeen: null },
    ])
    await expect(app.get(CAP_OperatorAccess)?.isOperator('other')).resolves.toBe(false)
    expect(app.get(CAP_OperatorNodes)?.settlement.operatorSharePercent).toBe(30)
    await middleware.uninstall(app)
    expect(app.has(CAP_OperatorNodes)).toBe(false)
})
