import type { BillingLedger, ConfirmedPayment } from '@cmd-hub/common'

interface InvoicePartner {
    type?: string
    transaction_type?: string
    user?: { id?: number }
    invoice_payload?: string
}

export interface StarsTransactionPage {
    transactions: Array<{
        id: string
        amount: number
        nanostar_amount?: number
        source?: InvoicePartner
        receiver?: InvoicePartner
    }>
}

type ReconciliationLedger = Pick<BillingLedger, 'pendingPurchase' | 'pendingRenewal' | 'fulfillPurchase' | 'fulfillRenewal'>
type ResolveAccount = (telegramId: string) => Promise<{ accountId: string } | undefined>

export const STARS_PAGE_SIZE = 100

export async function reconcileStarsPage(
    ledger: ReconciliationLedger,
    page: StarsTransactionPage,
    resolveAccount: ResolveAccount,
): Promise<number> {
    let recovered = 0
    for (const transaction of page.transactions) {
        const { source, receiver, amount, nanostar_amount, id } = transaction
        if (receiver || source?.type !== 'user' || source.transaction_type !== 'invoice_payment' ||
            !Number.isSafeInteger(source.user?.id) || !source.invoice_payload || !id ||
            nanostar_amount || !Number.isSafeInteger(amount) || amount < 1) continue
        const orderId = source.invoice_payload
        const order = await ledger.pendingPurchase(orderId) ?? await ledger.pendingRenewal(orderId)
        if (!order || order.provider !== 'telegram-stars' ||
            order.amount.currency !== 'XTR' || order.amount.units !== amount) continue
        const owner = await resolveAccount(String(source.user?.id))
        if (owner?.accountId !== order.accountId) continue
        const receipt: ConfirmedPayment = { orderId, provider: order.provider, paymentId: id, amount: order.amount }
        const result = 'credits' in order ? await ledger.fulfillPurchase(receipt) : await ledger.fulfillRenewal(receipt)
        if (result === 'fulfilled') recovered++
    }
    return recovered
}

export async function verifyUnpaidRenewal(
    orderId: string, ledger: ReconciliationLedger, resolveAccount: ResolveAccount,
    readPage: (offset: number, signal: AbortSignal) => Promise<StarsTransactionPage>,
): Promise<boolean> {
    const signal = AbortSignal.timeout(15_000)
    for (let offset = 0; ; offset += STARS_PAGE_SIZE) {
        signal.throwIfAborted()
        const page = await readPage(offset, signal)
        const matches = page.transactions.filter(item => item.source?.invoice_payload === orderId)
        if (matches.length) {
            await reconcileStarsPage(ledger, { transactions: matches }, resolveAccount)
            return false
        }
        if (page.transactions.length < STARS_PAGE_SIZE) return true
    }
}

/** Sweep the history in bounded batches. Revisit the first page every cycle
 *  and repeat the sweep after reaching the end to tolerate shifting offsets. */
export async function reconcileStarsHistory(
    ledger: ReconciliationLedger,
    resolveAccount: ResolveAccount,
    history: {
        loadOffset(): Promise<number>
        saveOffset(offset: number): Promise<void>
        readPage(offset: number, signal: AbortSignal): Promise<StarsTransactionPage>
    },
    signal: AbortSignal,
): Promise<number> {
    let offset = await history.loadOffset()
    let recovered = 0
    const read = async (position: number) => {
        signal.throwIfAborted()
        const page = await history.readPage(position, signal)
        signal.throwIfAborted()
        recovered += await reconcileStarsPage(ledger, page, resolveAccount)
        return page.transactions.length
    }
    if (offset > 0) await read(0)
    for (let page = 0; page < 4; page++) {
        const count = await read(offset)
        const nextOffset = count === STARS_PAGE_SIZE ? offset + count : 0
        if (nextOffset !== offset) await history.saveOffset(nextOffset)
        offset = nextOffset
        if (!offset) break
    }
    return recovered
}
