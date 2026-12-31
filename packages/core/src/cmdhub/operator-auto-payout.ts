import { defineCapability, log, type OperatorStatements, type OperatorTransferOutcome, type OperatorTransferProvider } from '@cmd-hub/common'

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
        const transfer = await this.store.reserveTransfer(managerId, currency, this.provider.id)
        if (!transfer) return 'unavailable'
        const outcome = await this.provider.transfer(transfer, AbortSignal.timeout(20_000))
        if (outcome.status !== 'pending') await this.store.finishTransfer(transfer.id, outcome)
        return outcome.status
    }
}
