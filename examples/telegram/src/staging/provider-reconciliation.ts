import assert from 'node:assert/strict'
import { accountPrincipalKey, CAP_BillingLedger, requireCap, type BillingLedger } from '@cmd-hub/common'
import { BillingPaymentIntake, YooKassaPaymentProvider } from '@cmd-hub/core'
import { TelegramStarsPaymentProvider } from '@cmd-hub/ui-telegram'
import type { StagingSuite } from './scenarios'

type Context = Parameters<NonNullable<StagingSuite['smoke']>>[0]

async function renewal(ledger: BillingLedger, accountId: string, provider: string, currency: string, now: Date) {
    const amount = { currency, units: currency === 'RUB' ? 1200 : 12 }
    const planId = 'plan-' + currency
    await ledger.publishPlan({ id: planId, version: 1, allowance: 1, amount, durationDays: 30, rolloverCap: 0 })
    await ledger.activateSubscription({
        id: 'prior', accountId, planId, planVersion: 1, allowance: 1, paidAmount: amount,
        startsAt: now, expiresAt: new Date(now.getTime() + 1000),
    })
    const quote = await ledger.quoteRenewal(accountId, 'prior')
    assert(quote)
    return ledger.prepareRenewal(accountId, accountId + '-renewal', provider, quote)
}

async function merchant(ledger: BillingLedger, now: Date) {
    const provider = new YooKassaPaymentProvider('fixture', 'fixture', 'https://example.test', async (url, init) => {
        const path = new URL(String(url)).pathname
        if (path === '/v3/payments') {
            const id = JSON.parse(String(init?.body)).metadata.order_id
            return Response.json({ id: id + '-receipt', confirmation: { confirmation_url: 'https://example.test/pay' } })
        }
        if (path.startsWith('/v3/refunds/')) {
            const id = path.slice('/v3/refunds/'.length)
            const value = id === 'partial' ? '3.00' : id === 'remaining' ? '9.00' : '12.00'
            const order = id === 'early' ? 'early' : 'merchant-renewal'
            return Response.json({ id, status: 'succeeded', payment_id: order + '-receipt', amount: { value, currency: 'RUB' } })
        }
        assert.match(path, /^\/v3\/payments\/[\w-]+-receipt$/)
        const id = path.slice('/v3/payments/'.length)
        const paid = id !== 'declined-receipt'
        return Response.json({ id, paid, status: paid ? 'succeeded' : 'canceled',
            metadata: { order_id: id.replace(/-receipt$/, '') }, amount: { value: '12.00', currency: 'RUB' } })
    })
    const intake = new BillingPaymentIntake(ledger, provider)
    const purchase = { accountId: 'buyer', provider: provider.id, amount: { currency: 'RUB', units: 1200 }, credits: 12 }
    for (const id of ['early', 'declined']) await intake.openPurchase({ ...purchase, id })
    assert.equal((await intake.reconcileRefund('early')).status, 'reversed')
    assert.equal(await intake.reconcile('early-receipt'), 'duplicate')
    assert.equal(await intake.reconcile('declined-receipt'), 'canceled')
    assert.equal(await intake.reconcile('declined-receipt'), 'duplicate')
    assert.equal(await ledger.balance('buyer'), 0)

    const order = await renewal(ledger, 'merchant', provider.id, 'RUB', now)
    await intake.openRenewal(order)
    const restarted = new BillingPaymentIntake(ledger, provider)
    assert.deepEqual(await restarted.reconcilePending(), [{ status: 'fulfilled', value: 'fulfilled' }])
    assert.equal(await intake.reconcile('merchant-renewal-receipt'), 'duplicate')
    for (const worker of [intake, restarted]) assert.equal((await worker.reconcileRefund('partial')).status, 'review')
    assert.equal((await ledger.pendingRefunds(order.id)).length, 1)
    assert.equal((await ledger.approveReportedRefund(order.id, 300)).status, 'reversed')
    assert.equal((await ledger.latestSubscription('merchant'))?.id, order.id)
    assert.equal((await intake.reconcileRefund('remaining')).status, 'review')
    assert.equal((await ledger.approveReportedRefund(order.id, 1200)).status, 'reversed')
    assert.equal((await ledger.latestSubscription('merchant'))?.id, 'prior')
    assert.deepEqual(await ledger.pendingRefunds(), [])
    assert.deepEqual(await ledger.periodRevenue(now, new Date(now.getTime() + 1)), [{ currency: 'RUB', netMinorUnits: '0' }])
}

export async function verifyProviders({ hub, managerId, setBillingTime, invoke }: Context) {
    assert(managerId)
    const ledger = requireCap(hub, CAP_BillingLedger)
    const now = new Date('2026-03-01T00:00:00Z')
    setBillingTime(now)
    await merchant(ledger, now)
    const provider = new TelegramStarsPaymentProvider({ createInvoiceLink: async invoice => {
        assert.equal(invoice.currency, 'XTR')
        return 'https://example.test/' + invoice.payload
    } })
    const intake = new BillingPaymentIntake(ledger, provider)
    const accountId = accountPrincipalKey({ id: managerId })
    const amount = { units: 12, currency: 'XTR' }
    const receipt = (id: string) => ({
        currency: 'XTR', total_amount: 12, invoice_payload: id, telegram_payment_charge_id: id + '-charge',
    })
    await intake.openPurchase({ id: 'pack', amount, provider: provider.id, accountId, credits: 5 })
    assert.equal(await intake.reconcile({ ...receipt('pack'), total_amount: 10 }), 'mismatch')
    assert.deepEqual((await Promise.all([intake.reconcile(receipt('pack')), intake.reconcile(receipt('pack'))])).sort(),
        ['duplicate', 'fulfilled'])
    assert.equal(await ledger.balance(accountId), 5)
    assert((await invoke('billing_probe', {})).success)
    assert.equal(await ledger.balance(accountId), 3)
    const returned = await renewal(ledger, 'returned', provider.id, 'XTR', now)
    await intake.openRenewal(returned)
    assert(ledger.reportStarsRefund)
    await ledger.reportStarsRefund('returned', receipt(returned.id).telegram_payment_charge_id, 12)
    assert.equal(await intake.reconcile(receipt(returned.id)), 'refunded')
    assert.equal((await ledger.latestSubscription('returned'))?.id, 'prior')

    const first = await renewal(ledger, 'delayed', provider.id, 'XTR', now)
    await intake.openRenewal(first)
    assert(await ledger.claimCheckout(first.id, 'delayed', provider.id, amount, 'attempt'))
    const later = new Date(now.getTime() + 3_600_000)
    setBillingTime(later)
    assert.equal(await ledger.recoverRenewalCheckout?.('delayed', 'prior', provider.id, async () => true), 'ready')
    const quote = await ledger.quoteRenewal('delayed', 'prior')
    assert(quote)
    const next = await ledger.prepareRenewal('delayed', 'replacement', provider.id, quote)
    await intake.openRenewal(next)
    assert(await ledger.claimCheckout(next.id, 'delayed', provider.id, amount, 'second'))
    assert.equal(await intake.reconcile(receipt(next.id)), 'fulfilled')
    assert.equal(await intake.reconcile(receipt(first.id)), 'excess')
    assert.equal((await ledger.pendingExcessPayments?.('delayed'))?.length, 1)
    await ledger.reportStarsRefund('delayed', receipt(first.id).telegram_payment_charge_id, 12)
    assert.equal(await intake.reconcile(receipt(first.id)), 'duplicate')
    assert.deepEqual(await ledger.pendingExcessPayments?.(), [])
    assert.equal((await ledger.latestSubscription('delayed'))?.id, next.id)
    const stats = await ledger.statistics()
    assert.equal(stats.capturedCredits, 2)
    assert.deepEqual(stats.currencies.sort((a, b) => a.currency.localeCompare(b.currency)), [
        { currency: 'RUB', purchaseCount: 2, purchased: 2400, refundCount: 3, refunded: 2400 },
        { currency: 'XTR', purchaseCount: 4, purchased: 48, refundCount: 2, refunded: 24 },
    ])
    assert.deepEqual(await ledger.periodRevenue(now, new Date(later.getTime() + 1)), [
        { currency: 'RUB', netMinorUnits: '0' }, { currency: 'XTR', netMinorUnits: '24' },
    ])
    console.log('Provider reconciliation smoke passed with simulated merchant and Stars events.')
}

/** One credit per provider. The federation scenario spends both on the same operator's node. */
export async function fundOperatorRun(ledger: BillingLedger, accountId: string, id: string) {
    const stars = new TelegramStarsPaymentProvider({ createInvoiceLink: async () => 'https://example.test/pack' })
    const pack = new BillingPaymentIntake(ledger, stars)
    const orderId = id + '-stars'
    await pack.openPurchase({ id: orderId, accountId, provider: stars.id, credits: 1, amount: { units: 1000, currency: 'XTR' } })
    const receipt = { currency: 'XTR', total_amount: 1000, invoice_payload: orderId, telegram_payment_charge_id: orderId + '-charge' }
    assert.equal(await pack.reconcile(receipt), 'fulfilled')
    assert.equal(await pack.reconcile(receipt), 'duplicate')

    const paymentId = id + '-payment'
    const merchant = new YooKassaPaymentProvider('fixture', 'fixture', 'https://example.test', async url => {
        if (String(url).endsWith('/refunds/' + id)) return Response.json({
            id, payment_id: paymentId, status: 'succeeded', amount: { currency: 'RUB', value: '100.00' },
        })
        return Response.json({
            id: paymentId, status: 'succeeded', paid: true, metadata: { order_id: id },
            amount: { currency: 'RUB', value: '3100.00' }, confirmation: { confirmation_url: 'https://example.test/pay' },
        })
    })
    const intake = new BillingPaymentIntake(ledger, merchant)
    await intake.openPurchase({ id, accountId, provider: merchant.id, credits: 1, amount: { units: 310_000, currency: 'RUB' } })
    assert.equal(await intake.reconcile(paymentId), 'fulfilled')
    assert.equal((await intake.reconcileRefund(id)).status, 'review')
    assert.equal((await ledger.approveReportedRefund(id, 10_000)).status, 'reversed')
    assert.equal(await ledger.balance(accountId), 2)
}
