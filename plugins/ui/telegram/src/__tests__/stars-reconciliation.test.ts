import type { BillingLedger } from '@cmd-hub/common'
import { reconcileStarsHistory, reconcileStarsPage, verifyUnpaidRenewal, STARS_PAGE_SIZE } from '../stars-reconciliation'

it('recovers only matching incoming transactions for the authenticated purchaser', async () => {
    const fulfillPurchase = jest.fn()
        .mockResolvedValueOnce('fulfilled')
        .mockResolvedValueOnce('duplicate')
    const ledger = {
        pendingPurchase: jest.fn(async () => ({
            id: 'order', accountId: 'account:one', provider: 'telegram-stars',
            credits: 12, amount: { units: 10, currency: 'XTR' },
        })),
        pendingRenewal: jest.fn(async () => undefined),
        fulfillPurchase,
        fulfillRenewal: jest.fn(),
    }
    const source = { type: 'user', transaction_type: 'invoice_payment', user: { id: 123 }, invoice_payload: 'order' }
    const valid = { id: 'receipt', amount: 10, source }
    const otherOwner = { ...valid, source: { ...source, user: { id: 234 } } }
    const outgoing = { ...valid, receiver: source }
    const mismatched = { ...valid, amount: 9 }
    const input = ledger as unknown as BillingLedger
    await expect(reconcileStarsPage(input, { transactions: [otherOwner, outgoing, mismatched, valid, valid] },
        async id => id === '123' ? { accountId: 'account:one' } : undefined)).resolves.toBe(1)
    await expect(reconcileStarsPage(input, { transactions: [valid] },
        async () => ({ accountId: 'account:other' }))).resolves.toBe(0)
    expect(fulfillPurchase).toHaveBeenCalledTimes(2)
    expect(fulfillPurchase).toHaveBeenCalledWith({
        orderId: 'order', paymentId: 'receipt', provider: 'telegram-stars', amount: { units: 10, currency: 'XTR' },
    })
})

it('saves only processed pages, retries failed pages and revisits the first page', async () => {
    const ledger: Parameters<typeof reconcileStarsHistory>[0] = {
        pendingPurchase: jest.fn(), pendingRenewal: jest.fn(), fulfillPurchase: jest.fn(), fulfillRenewal: jest.fn(),
    }
    const empty = { transactions: [] }
    const full = { transactions: Array.from({ length: STARS_PAGE_SIZE }, () => ({ id: 'outgoing', amount: 1 })) }
    const readPage = jest.fn()
        .mockResolvedValueOnce(full)
        .mockRejectedValueOnce(new Error('Telegram unavailable'))
        .mockResolvedValueOnce(full)
        .mockResolvedValueOnce(empty)
    let offset = 0
    const history = {
        loadOffset: async () => offset,
        saveOffset: jest.fn(async next => { offset = next }),
        readPage,
    }
    const { signal } = new AbortController()
    await expect(reconcileStarsHistory(ledger, async () => undefined, history, signal)).rejects.toThrow('Telegram unavailable')
    expect(offset).toBe(STARS_PAGE_SIZE)
    await expect(reconcileStarsHistory(ledger, async () => undefined, history, signal)).resolves.toBe(0)
    expect(readPage.mock.calls.map(([position]) => position)).toEqual([0, STARS_PAGE_SIZE, 0, STARS_PAGE_SIZE])
    expect(offset).toBe(0)
})

it('blocks checkout replacement when an older history page contains the renewal', async () => {
    const ledger = {
        pendingPurchase: jest.fn(), pendingRenewal: jest.fn(), fulfillPurchase: jest.fn(), fulfillRenewal: jest.fn(),
    }
    const page = jest.fn().mockResolvedValueOnce({ transactions: Array(100).fill({}) })
        .mockResolvedValueOnce({ transactions: [{ source: { invoice_payload: 'order' } }] })
    await expect(verifyUnpaidRenewal('order', ledger, jest.fn(), page)).resolves.toBe(false)
    expect(page).toHaveBeenCalledTimes(2)
})

it('matches outgoing whole Stars invoice refunds even without the original invoice payload', async () => {
    const reportStarsRefund = jest.fn()
    const ledger = { reportStarsRefund } as unknown as BillingLedger
    const receiver = { type: 'user', transaction_type: 'invoice_payment', user: { id: 21 } }
    const refund = { id: 'charge', amount: -12, receiver }
    await reconcileStarsPage(ledger, { transactions: [
        refund, { ...refund, receiver: { ...receiver, user: { id: 22 } } },
        { ...refund, receiver: { ...receiver, transaction_type: 'gift_purchase' } },
        { ...refund, nanostar_amount: 1 }, { ...refund, source: receiver },
        { ...refund, amount: 12, receiver: { ...receiver, invoice_payload: 'order' } },
    ] }, async id => id === '21' ? { accountId: 'owner' } : undefined)
    expect(reportStarsRefund.mock.calls).toEqual([['owner', 'charge', 12, undefined], ['owner', 'charge', 12, 'order']])
})
