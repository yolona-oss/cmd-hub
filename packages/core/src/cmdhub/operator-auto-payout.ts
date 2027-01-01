import { defineCapability, log, type OperatorPayoutRoute, type OperatorStatements, type OperatorTransfer, type OperatorTransferOutcome, type OperatorTransferProvider } from '@cmd-hub/common'
import type { operatorSettlementSchema } from '../middleware/node-federation-middleware'

type Settlement = ReturnType<typeof operatorSettlementSchema.parse>

export function payoutRouteId(route: OperatorPayoutRoute): string {
    return [route.senderCountry, route.recipientCountry, route.method].join('-')
}

export function configurePayouts(provider: OperatorTransferProvider, settlement: Settlement): OperatorTransferProvider {
    const { settlementCurrency: currency, payoutPolicy: policy } = settlement
    if (!provider.currencies.includes(currency)) throw new Error('Unsupported automatic settlement currency')
    // Existing providers without route metadata can still handle their original opaque IDs.
    if (!provider.routes && !policy) return { id: provider.id, currencies: [currency], transfer: provider.transfer.bind(provider) }
    if (!provider.routes || !policy || policy.provider !== provider.id) throw new Error('A matching payout policy and provider are required')
    const routes: OperatorPayoutRoute[] = []
    for (const [country, methods] of Object.entries(policy.recipients)) {
        for (const method of methods) {
            const matches = provider.routes.filter(r => r.currency === currency && r.senderCountry === policy.senderCountry &&
                r.recipientCountry === country && r.method === method)
            if (matches.length !== 1) throw new Error('Unsupported or ambiguous payout route')
            if (!policy.opaqueOnly || matches[0].opaque) routes.push(matches[0])
        }
    }
    if (!routes.length) throw new Error('No eligible payout routes')
    return { id: provider.id, currencies: [currency], routes, transfer: provider.transfer.bind(provider) }
}

export function acceptsRecipient(provider: OperatorTransferProvider, currency: string, route: string | undefined, recipient: string, amount?: bigint): boolean {
    if (!provider.currencies.includes(currency)) return false
    if (!provider.routes) return route === undefined
    return provider.routes.some(r => r.currency === currency && payoutRouteId(r) === route && r.accepts(recipient, amount))
}

export const CAP_OperatorAutoPayout = defineCapability<OperatorAutoPayout>('hub.operatorAutoPayout')

export class OperatorAutoPayout {
    constructor(private readonly store: OperatorStatements, private readonly provider: OperatorTransferProvider) {}

    async processPending(): Promise<void> {
        for (const { managerId, currency } of await this.store.automaticCandidates(this.provider.id)) {
            try {
                await this.processApproved(managerId, currency)
            } catch {
                log.warn('Automatic operator payout requires reconciliation')
            }
        }
    }

    async processApproved(managerId: string, currency: string): Promise<OperatorTransferOutcome['status'] | 'unavailable'> {
        if (!this.provider.currencies.includes(currency)) return 'unavailable'
        const allowed = (t: OperatorTransfer) =>
            acceptsRecipient(this.provider, currency, t.route, t.recipient, BigInt(t.minorUnits))
        const transfer = await this.store.reserveTransfer(managerId, currency, this.provider.id, allowed)
        if (!transfer || transfer.provider !== this.provider.id || transfer.currency !== currency ||
            (!transfer.providerReference && !allowed(transfer))) return 'unavailable'
        const outcome = await this.provider.transfer(transfer, AbortSignal.timeout(20_000))
        if (outcome.status === 'pending' && outcome.reference && !transfer.providerReference) {
            if (!this.store.rememberTransferReference) throw new Error('Durable payout references require storage support')
            await this.store.rememberTransferReference(transfer.id, outcome.reference)
        }
        if (outcome.status !== 'pending') await this.store.finishTransfer(transfer.id, outcome)
        return outcome.status
    }
}
