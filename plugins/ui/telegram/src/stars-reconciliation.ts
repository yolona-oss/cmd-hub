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

type ReconciliationLedger = Pick<BillingLedger, 'pendingPurchase' | 'pendingRenewal' | 'fulfillPurchase' | 'fulfillRenewal' | 'reportStarsRefund'>
type RefundExcess = (userId: number, accountId: string, receipt: ConfirmedPayment) => Promise<boolean>
type ResolveAccount = (telegramId: string) => Promise<{ accountId: string } | undefined>

export const STARS_PAGE_SIZE = 100

export async function reconcileStarsPage(
    ledger: ReconciliationLedger,
    page: StarsTransactionPage,
    resolveAccount: ResolveAccount,
    refundExcess?: RefundExcess,
): Promise<number> {
    let recovered = 0
    // Apply refunds first when both sides are on this page, regardless of provider order.
    const transactions = [...page.transactions].sort((a, b) => Number(!!b.receiver) - Number(!!a.receiver))
    for (const transaction of transactions) {
        const { source, receiver, amount, nanostar_amount, id } = transaction
        if (!id || nanostar_amount || !Number.isSafeInteger(amount) || !amount) continue
        if (receiver) {
            if (source || !ledger.reportStarsRefund || receiver.type !== 'user' ||
                receiver.transaction_type !== 'invoice_payment' || !Number.isSafeInteger(receiver.user?.id)) continue
            const owner = await resolveAccount(String(receiver.user?.id))
            if (owner) await ledger.reportStarsRefund(owner.accountId, id, Math.abs(amount), receiver.invoice_payload)
            continue
        }
        const userId = source?.user?.id
        if (source?.type !== 'user' || source.transaction_type !== 'invoice_payment' ||
            !userId || !Number.isSafeInteger(userId) || !source.invoice_payload || amount < 1) continue
        const orderId = source.invoice_payload
        const order = await ledger.pendingPurchase(orderId) ?? await ledger.pendingRenewal(orderId, true)
        if (!order || order.provider !== 'telegram-stars' ||
            order.amount.currency !== 'XTR' || order.amount.units !== amount) continue
        const owner = await resolveAccount(String(userId))
        if (owner?.accountId !== order.accountId) continue
        const receipt: ConfirmedPayment = { orderId, provider: order.provider, paymentId: id, amount: order.amount }
        const result = 'credits' in order ? await ledger.fulfillPurchase(receipt) : await ledger.fulfillRenewal(receipt)
        if (result === 'excess') await refundExcess?.(userId, owner.accountId, receipt)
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
            const charges = new Set(matches.map(item => item.id))
            const transactions = page.transactions.filter(item => item.source?.invoice_payload === orderId ||
                (item.receiver && charges.has(item.id)))
            await reconcileStarsPage(ledger, { transactions }, resolveAccount)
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
    refundExcess?: RefundExcess,
): Promise<number> {
    let offset = await history.loadOffset()
    let recovered = 0
    const read = async (position: number) => {
        signal.throwIfAborted()
        const page = await history.readPage(position, signal)
        signal.throwIfAborted()
        recovered += await reconcileStarsPage(ledger, page, resolveAccount, refundExcess)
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
