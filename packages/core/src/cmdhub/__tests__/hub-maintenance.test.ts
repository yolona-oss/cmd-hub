import { BILLING_LEASE_RENEWAL_MS } from '@cmd-hub/common'
import { HubMaintenance } from '../hub-maintenance'

it('drains in-flight work, skips overlapping ticks and restarts with a fresh daily check', async () => {
    jest.useFakeTimers()
    const tasks = new HubMaintenance()
    try {
        let finish!: () => void
        const processPending = jest.fn(() => new Promise<void>(resolve => { finish = resolve }))
        const ledger = {
            recoverExpiredReservations: jest.fn(async () => 0),
            creditIntegrity: jest.fn(async () => ({ mismatchedGrants: 0, orphanedGrantReferences: 0, checkedGrants: 1 })),
        }
        tasks.startBilling(ledger, jest.fn())
        tasks.startPayouts({ processPending })
        await jest.advanceTimersByTimeAsync(120_000)
        expect(processPending).toHaveBeenCalledTimes(1)
        expect(ledger.creditIntegrity).toHaveBeenCalledTimes(1)
        const stopped = jest.fn()
        const shutdown = tasks.stop().then(stopped)
        await jest.advanceTimersByTimeAsync(60_000)
        expect(stopped).not.toHaveBeenCalled()
        expect(ledger.recoverExpiredReservations).toHaveBeenCalledTimes(120_000 / BILLING_LEASE_RENEWAL_MS)
        finish()
        await shutdown
        tasks.startBilling(ledger, jest.fn())
        await jest.advanceTimersByTimeAsync(BILLING_LEASE_RENEWAL_MS)
        expect(ledger.creditIntegrity).toHaveBeenCalledTimes(2)
        await tasks.stop()
    } finally {
        jest.useRealTimers()
    }
})
