import { randomUUID } from 'node:crypto'
import { BILLING_LEASE_RENEWAL_MS, type BillingLedger, type BillingSettlement } from '@cmd-hub/common'
import log from '../../application/logger'
import type { RemoteInvokeResult } from './remote-invoker'

export interface BillingHooks {
    checkpoint(): Promise<void>
    bindServingNode(nodeId: string, managerId?: string, retryFrom?: string): Promise<void>
}

export class BillableExecution {
    private acceptingPaidRuns = true
    private readonly activeBillingReleases = new Set<() => Promise<void>>()

    get accepting(): boolean { return this.acceptingPaidRuns }

    resume(): void { this.acceptingPaidRuns = true }

    async execute(
        ledger: BillingLedger, accountId: string, command: string, billingRunId: string | undefined,
        price: { credits: number; creditsEnabled: boolean } | undefined,
        invoke: (hooks?: BillingHooks) => Promise<RemoteInvokeResult>,
    ): Promise<RemoteInvokeResult> {
        const runId = billingRunId ?? randomUUID()
        if (!price) {
            const result = await invoke()
            await this.recordBillingCompletion(ledger, accountId, runId, command, result)
            return result
        }

        const rejected = (text: string): RemoteInvokeResult => ({ success: false, markup: { text }, messageType: 'system' })
        if (!this.acceptingPaidRuns) return rejected('Billing is shutting down.')
        const reservation = ledger.reserve(accountId, runId, price.credits, {
            command,
            creditsEnabled: price.creditsEnabled,
        })
        let settlement: Promise<BillingSettlement> | undefined
        const settle = (outcome: BillingSettlement) => {
            settlement ??= ledger.settle(accountId, runId, outcome)
            return settlement
        }
        let heartbeat: NodeJS.Timeout | undefined
        const release = async () => {
            if (heartbeat) clearInterval(heartbeat)
            if (await reservation === 'reserved') await settle('release')
        }
        this.activeBillingReleases.add(release)
        try {
            const funding = await reservation
            if (funding === 'credits-disabled') return rejected('Credit-funded execution is disabled for this command.')
            if (funding === 'duplicate') return rejected('This run has already been submitted.')
            if (funding === 'insufficient') return rejected(`This run requires ${price.credits} credits.`)

            let result: RemoteInvokeResult | undefined
            heartbeat = setInterval(() => {
                void ledger.renewReservation(accountId, runId).catch(() => log.warn('Could not renew billing reservation'))
            }, BILLING_LEASE_RENEWAL_MS)
            heartbeat.unref()
            try {
                if (!this.acceptingPaidRuns) return rejected('Billing is shutting down.')
                result = await invoke({
                    checkpoint: () => ledger.checkpoint(accountId, runId),
                    bindServingNode: (nodeId, managerId, retryFrom) => ledger.bindServingNode(accountId, runId, nodeId, managerId, retryFrom),
                })
                return result
            } finally {
                clearInterval(heartbeat)
                await settle(result?.success ? 'capture' : 'release')
                if (result) await this.recordBillingCompletion(ledger, accountId, runId, command, result)
            }
        } finally {
            this.activeBillingReleases.delete(release)
        }
    }

    private async recordBillingCompletion(
        ledger: BillingLedger, accountId: string, runId: string, command: string, result: RemoteInvokeResult,
    ): Promise<void> {
        if (!result.success && !result.completed) return
        try {
            await ledger.recordCompletion(accountId, runId, command)
        } catch {
            log.warn('Could not record completed command for billing statistics')
        }
    }

    async releaseBillingReservations(): Promise<void> {
        this.acceptingPaidRuns = false
        const outcomes = await Promise.allSettled([...this.activeBillingReleases].map(release => release()))
        if (outcomes.some(outcome => outcome.status === 'rejected')) {
            throw new Error('Some billing reservations could not be released during shutdown')
        }
    }
}
