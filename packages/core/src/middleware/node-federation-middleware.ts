import { z } from 'zod'
import {
    CAP_NodeRecordRepo, Phase, defineCapability, readConfigSlice, requireCap,
    type AppLike, type IAppMiddleware, type NodeState,
} from '@cmd-hub/common'
import { CAP_OperatorAccess } from '../cmdhub/access-policy'

export interface OwnedNode {
    id: string
    name: string
    state: NodeState
    lastSeen: number | null
}

const country = z.string().regex(/^[A-Z]{2}$/)
const federationConfigSchema = z.object({
    managedSessions: z.record(z.array(z.string())).default({}),
    automaticPayouts: z.boolean().default(false),
    payoutPolicy: z.object({
        provider: z.string().min(1),
        senderCountry: country,
        recipients: z.record(country, z.array(z.string().min(1)).nonempty()),
        opaqueOnly: z.boolean().default(true),
    }).strict().optional(),
    applicationsOpen: z.boolean().default(false),
    operatorSharePercent: z.number().int().min(0).max(100).default(30),
    payoutPeriod: z.enum(['monthly', 'twice-monthly', 'weekly']).default('monthly'),
    settlementCurrency: z.string().regex(/^[A-Z][A-Z0-9]{2,9}$/).default('RUB'),
    minimumPayoutMinorUnits: z.number().int().positive().safe().optional(),
})

export const operatorSettlementSchema = federationConfigSchema.default({}).transform((config, ctx) => {
    const minimums = new Map([['RUB', 100_000], ['USD', 1_000], ['USDT', 10_000_000]])
    const minimumPayoutMinorUnits = config.minimumPayoutMinorUnits ?? minimums.get(config.settlementCurrency)
    if (minimumPayoutMinorUnits === undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['minimumPayoutMinorUnits'], message: 'Set a minimum for this settlement currency' })
        return z.NEVER
    }
    return { ...config, minimumPayoutMinorUnits }
})

export const CAP_OperatorNodes = defineCapability<{
    listOwnedNodes(managerId: string): Promise<OwnedNode[]>
    settlement: z.output<typeof operatorSettlementSchema>
}>('hub.operatorNodes')

export class NodeFederationMiddleware implements IAppMiddleware {
    readonly name = 'NodeFederationMiddleware'
    readonly phase = Phase.BeforeServices

    async install(app: AppLike): Promise<void> {
        const nodes = requireCap(app, CAP_NodeRecordRepo)
        const settlement = readConfigSlice(app, { namespace: 'federation', schema: operatorSettlementSchema })
        const listOwnedNodes = async (managerId: string): Promise<OwnedNode[]> => {
            if (!managerId) return []
            const records = nodes.listByOperator ? await nodes.listByOperator(managerId) : await nodes.list()
            return records.filter(node => node.operatorManagerId === managerId)
                .map(node => ({ id: node.nodeId, name: node.nodeName, state: node.state, lastSeen: node.lastSeen }))
        }
        app.provide(CAP_OperatorNodes, { listOwnedNodes, settlement })
        app.provide(CAP_OperatorAccess, {
            isOperator: async managerId => (await listOwnedNodes(managerId)).length > 0,
        })
    }

    async uninstall(app: AppLike): Promise<void> {
        app.revoke(CAP_OperatorAccess)
        app.revoke(CAP_OperatorNodes)
    }
}
