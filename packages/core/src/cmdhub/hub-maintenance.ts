import { BILLING_LEASE_RENEWAL_MS, log, type BillingLedger } from '@cmd-hub/common'
import type { OperatorAutoPayout } from './operator-auto-payout'

/** One task per interval. Shutdown stops new work before awaiting the last tick. */
function schedule(interval: number, work: () => Promise<void>, failure: string) {
    let pending: Promise<void> | undefined
    const timer = setInterval(() => {
        pending ??= Promise.resolve().then(work)
            .catch(() => { log.warn(failure) })
            .finally(() => { pending = undefined })
    }, interval)
    timer.unref()
    return async () => {
        clearInterval(timer)
        await pending
    }
}

export class HubMaintenance {
    private stopBilling?: () => Promise<void>
    private stopPayouts?: () => Promise<void>
    creditIntegrityWarning?: string

    startBilling(ledger: Pick<BillingLedger, 'recoverExpiredReservations' | 'creditIntegrity'>, notify: (warning: string) => void): void {
        if (this.stopBilling) return
        let nextCheck = 0
        this.stopBilling = schedule(BILLING_LEASE_RENEWAL_MS, async () => {
            try {
                await ledger.recoverExpiredReservations()
            } catch {
                log.warn('Could not recover expired billing reservations')
            }
            if (Date.now() < nextCheck) return
            nextCheck = Date.now() + 86_400_000
            const report = await ledger.creditIntegrity()
            this.creditIntegrityWarning = report.mismatchedGrants || report.orphanedGrantReferences
                ? `Credit ledger: ${report.mismatchedGrants} balance mismatches and ${report.orphanedGrantReferences} missing grant references. Use /admin_billing_reconcile.`
                : undefined
            if (this.creditIntegrityWarning) {
                log.error(this.creditIntegrityWarning)
                notify(this.creditIntegrityWarning)
            }
        }, 'Could not check credit ledger integrity')
    }

    startPayouts(payouts: Pick<OperatorAutoPayout, 'processPending'>): void {
        this.stopPayouts ??= schedule(60_000, () => payouts.processPending(), 'Could not scan automatic operator payouts')
    }

    async stop(): Promise<void> {
        await Promise.all([this.stopPayouts?.(), this.stopBilling?.()])
        this.stopPayouts = undefined
        this.stopBilling = undefined
        this.creditIntegrityWarning = undefined
    }
}
