import mongoose from 'mongoose'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { MongoBillingLedger } from '../repos/billing-ledger'

let mongo: MongoMemoryReplSet | undefined
let time = Date.UTC(2027, 0, 1)
let ledger: MongoBillingLedger
const provider = 'telegram-stars'
const amount = { currency: 'XTR', units: 12 }
const price = { command: 'report', credits: 2, creditsEnabled: false }

beforeAll(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
    await mongoose.connect(mongo.getUri('renewals'))
    ledger = new MongoBillingLedger(mongoose.connection, () => new Date(time), 'auto-unused')
    await ledger.initialize()
    await ledger.publishPlan({ id: 'basic', version: 1, allowance: 1, amount, durationDays: 30, rolloverCap: 1 })
}, 60_000)

afterAll(async () => {
    await mongoose.disconnect()
    await mongo?.stop()
})

async function prepare(accountId: string) {
    await ledger.activateSubscription({
        id: 'old', accountId, planId: 'basic', planVersion: 1, allowance: 1, paidAmount: amount,
        startsAt: new Date(time), expiresAt: new Date(time + 1000),
    })
    const quote = (await ledger.quoteRenewal(accountId, 'old'))!
    const order = await ledger.prepareRenewal(accountId, accountId + '-order', provider, quote)
    return { order, quote, receipt: { provider, orderId: order.id, paymentId: accountId + '-charge', amount } }
}

it('deducts a verified renewal refund once and revokes only the reviewed term', async () => {
    const account = 'refund'
    const { receipt, order } = await prepare(account)
    const start = new Date(time)
    expect(await ledger.fulfillRenewal(receipt)).toBe('fulfilled')
    time += 1000
    expect(await ledger.reportRefund({ ...receipt, paymentId: 'unknown' })).toEqual({ status: 'missing' })
    await Promise.all([ledger.reportRefund(receipt), ledger.reportRefund(receipt)])
    expect(await ledger.periodRevenue(start, new Date(time + 1))).toEqual([{ currency: 'XTR', netMinorUnits: '0' }])
    expect(await ledger.periodRevenue(new Date(time), new Date(time + 1))).toEqual([{ currency: 'XTR', netMinorUnits: '-12' }])
    expect(await ledger.pendingRefunds(order.id)).toEqual([{ renewal: true, orderId: order.id, provider, amount, kind: 'refund' }])
    expect(await ledger.approveReportedRefund(order.id, 11)).toEqual({ status: 'missing' })
    expect((await ledger.quote(account, [price])).items[0].covered).toBe(true)
    expect(await ledger.approveReportedRefund(order.id, 12)).toMatchObject({ renewal: 'revoked' })
    expect(await ledger.reportRefund(receipt)).toMatchObject({ renewal: 'revoked' })
    expect(await ledger.pendingRefunds(order.id)).toEqual([])
    expect(await ledger.activeSubscribers()).not.toContain(account)
    expect((await ledger.latestSubscription(account))?.id).toBe('old')
    expect((await ledger.quote(account, [price])).items[0].covered).toBe(false)
    expect(await ledger.reserve(account, 'r', 2, price)).toBe('credits-disabled')
    expect(await ledger.quoteRenewal(account, order.id)).toBeUndefined()
    const quote = (await ledger.quoteRenewal(account, 'old'))!
    expect((await ledger.prepareRenewal(account, 'replacement', provider, quote)).id).toBe('replacement')
})

it('preserves access after partial review and accounts for the remaining refund exactly once', async () => {
    time += 1000
    const { receipt, order } = await prepare('partial')
    const start = new Date(time)
    await ledger.fulfillRenewal(receipt)
    const partial = { payment: receipt, amount: { ...amount, units: 4 }, refundId: 'partial-1' }
    await ledger.reportPaymentRefund(partial)
    await ledger.reportPaymentRefund(partial)
    expect(await ledger.approveReportedRefund(order.id, 4)).toMatchObject({ renewal: 'retained' })
    expect((await ledger.latestSubscription('partial'))?.id).toBe(order.id)
    expect(await ledger.periodRevenue(start, new Date(time + 1))).toEqual([{ currency: 'XTR', netMinorUnits: '8' }])
    await ledger.reportPaymentRefund({ ...partial, amount: { ...amount, units: 8 }, refundId: 'partial-2' })
    expect(await ledger.approveReportedRefund(order.id, 4)).toEqual({ status: 'missing' })
    await ledger.reportRefund(receipt)
    expect(await ledger.periodRevenue(start, new Date(time + 1))).toEqual([{ currency: 'XTR', netMinorUnits: '0' }])
    expect(await ledger.approveReportedRefund(order.id, 12)).toMatchObject({ renewal: 'revoked' })
    expect((await ledger.quote('partial', [price])).items[0].covered).toBe(true)
})

it('replaces an abandoned Stars checkout only after successful reconciliation', async () => {
    const account = 'retry'
    const { order, quote } = await prepare(account)
    const verify = jest.fn(async () => true)
    const retry = () => ledger.recoverRenewalCheckout(account, 'old', provider, verify)
    expect(await ledger.claimCheckout(order.id, account, provider, amount, 'first')).toBe(true)
    expect(await retry()).toBe('pending')
    expect(verify).not.toHaveBeenCalled()
    time += 7_200_000
    verify.mockRejectedValueOnce(new Error('offline'))
    await expect(retry()).rejects.toThrow('offline')
    expect(await ledger.claimCheckout(order.id, account, provider, amount, 'second')).toBe(false)
    expect(await retry()).toBe('ready')
    expect(await ledger.pendingRenewal(order.id)).toBeUndefined()
    const next = await ledger.prepareRenewal(account, 'next', provider, quote)
    expect(next.id).toBe('next')
    expect(await ledger.claimCheckout(next.id, account, provider, amount, 'second')).toBe(true)
    expect(await ledger.claimCheckout(order.id, account, provider, amount, 'first')).toBe(false)
})

it('preserves a payment that arrives during the checkout history check', async () => {
    const account = 'late'
    const { order, receipt } = await prepare(account)
    await ledger.claimCheckout(order.id, account, provider, amount, 'first')
    time += 7_200_000
    expect(await ledger.recoverRenewalCheckout(account, 'old', provider, async () => {
        expect(await ledger.fulfillRenewal(receipt)).toBe('fulfilled')
        return true
    })).toBe('pending')
    expect(await ledger.fulfillRenewal(receipt)).toBe('duplicate')
    expect((await ledger.latestSubscription(account))?.id).toBe(order.id)
})

it('quotes the same rollover allowance that reservations consume', async () => {
    const accountId = 'rollover'
    const { receipt } = await prepare(accountId)
    await ledger.fulfillRenewal(receipt)
    time += 1000
    const prices = [price, price, price]
    const { items } = await ledger.quote(accountId, prices)
    expect(items.map(item => item.covered)).toEqual([true, true, false])
    for (const [index, item] of items.entries()) {
        expect(await ledger.reserve(accountId, String(index), price.credits, price))
            .toBe(item.covered ? 'reserved' : 'credits-disabled')
    }
})
