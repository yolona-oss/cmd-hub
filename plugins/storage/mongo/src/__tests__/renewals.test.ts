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

async function prepare(accountId: string, planId = 'basic') {
    await ledger.activateSubscription({
        id: 'old', accountId, planId, planVersion: 1, allowance: 1, paidAmount: amount,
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

it('replaces only an unclaimed Stars invoice after consent to a new plan price', async () => {
    const plan = { id: 'repriced', version: 1, allowance: 1, amount, durationDays: 30, rolloverCap: 1 }
    await ledger.publishPlan(plan)
    const account = 'unclaimed'
    const { order, quote } = await prepare(account, plan.id)
    const claimed = await prepare('claimed', plan.id)
    const referenced = await prepare('referenced', plan.id)
    await ledger.rememberPaymentReference(referenced.order.id, provider, 'reference', true)
    expect(await ledger.claimCheckout(claimed.order.id, 'claimed', provider, amount, 'query')).toBe(true)
    const newPrice = { ...amount, units: 15 }
    await ledger.publishPlan({ ...plan, version: 2, amount: newPrice })
    const updated = (await ledger.quoteRenewal(account, 'old'))!
    await expect(ledger.prepareRenewal(account, 'fresh', provider, quote)).rejects.toThrow('quote has changed')
    await expect(ledger.prepareRenewal(account, 'fresh', provider, updated)).rejects.toThrow('consent')
    expect(await ledger.pendingRenewal(order.id)).toEqual(order)
    const replacement = await ledger.prepareRenewal(account, 'fresh', provider, updated, newPrice)
    expect(replacement).toMatchObject({ id: 'fresh', planVersion: 2, amount: newPrice })
    expect(await ledger.prepareRenewal(account, 'retry-fresh', provider, updated, newPrice)).toEqual(replacement)
    expect(await ledger.claimCheckout(order.id, account, provider, amount, 'late')).toBe(false)
    expect(await ledger.claimCheckout(replacement.id, account, provider, newPrice, 'current')).toBe(true)
    await expect(ledger.prepareRenewal('claimed', 'blocked', provider, updated, newPrice)).rejects.toThrow('already has')
    expect(await ledger.fulfillRenewal(claimed.receipt)).toBe('fulfilled')
    await expect(ledger.prepareRenewal('referenced', 'blocked-ref', provider, updated, newPrice)).rejects.toThrow('already has')
    expect(await ledger.pendingRenewal(referenced.order.id)).toEqual(referenced.order)
})

it('allows exactly one winner when checkout races a new plan version', async () => {
    const account = 'racing'
    const plan = { id: 'revised', version: 1, allowance: 1, amount, durationDays: 30, rolloverCap: 1 }
    await ledger.publishPlan(plan)
    const { order, receipt } = await prepare(account, plan.id)
    await ledger.publishPlan({ ...plan, version: 2, allowance: 2 })
    const quote = (await ledger.quoteRenewal(account, 'old'))!
    const [claimed, replacement] = await Promise.allSettled([
        ledger.claimCheckout(order.id, account, provider, amount, 'racing-query'),
        ledger.prepareRenewal(account, 'revised-order', provider, quote),
    ])
    if (replacement.status === 'fulfilled') {
        expect(claimed).toEqual({ status: 'fulfilled', value: false })
        expect(await ledger.pendingRenewal(order.id)).toBeUndefined()
        expect(await ledger.pendingRenewal('revised-order')).toEqual(replacement.value)
    } else {
        expect(replacement.reason.message).toMatch(/already has/)
        expect(claimed).toEqual({ status: 'fulfilled', value: true })
        expect(await ledger.pendingRenewal('revised-order')).toBeUndefined()
        expect(await ledger.fulfillRenewal(receipt)).toBe('fulfilled')
    }
})

it('does not extend the recovery wait when Telegram repeats a checkout query', async () => {
    const account = 'redelivery'
    const { order } = await prepare(account)
    const claim = () => ledger.claimCheckout(order.id, account, provider, amount, 'same-attempt')
    expect(await claim()).toBe(true)
    time += 3_599_000
    expect(await claim()).toBe(true)
    const verify = jest.fn(async () => true)
    expect(await ledger.recoverRenewalCheckout(account, 'old', provider, verify)).toBe('pending')
    time += 1000
    expect(await ledger.recoverRenewalCheckout(account, 'old', provider, verify)).toBe('ready')
    expect(verify).toHaveBeenCalledTimes(1)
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

it('records a renewal chargeback once, preserves the case and revokes only after review', async () => {
    time += 1000
    const start = new Date(time)
    const { order, receipt } = await prepare('dispute')
    expect(await ledger.reportChargeback(order.id, 'case-1')).toEqual({ status: 'missing' })
    await ledger.fulfillRenewal(receipt)
    expect(await ledger.reportChargeback(order.id, 'case-1')).toEqual({ status: 'review' })
    expect(await ledger.reportChargeback(order.id, 'case-1')).toEqual({ status: 'review' })
    expect(await ledger.reportChargeback(order.id, 'case-2')).toEqual({ status: 'missing' })
    expect(await ledger.reportRefund(receipt)).toEqual({ status: 'review' })
    expect(await ledger.pendingRefunds(order.id)).toMatchObject([{ kind: 'chargeback', renewal: true, amount }])
    expect((await ledger.latestSubscription('dispute'))?.id).toBe(order.id)
    expect(await ledger.periodRevenue(start, new Date(time + 1))).toEqual([{ currency: 'XTR', netMinorUnits: '0' }])
    expect(await ledger.approveReportedRefund(order.id, 12)).toMatchObject({ renewal: 'revoked' })
    expect(await ledger.reportChargeback(order.id, 'case-1')).toMatchObject({ renewal: 'revoked' })
})

it('serializes competing chargeback claims across purchases and renewals', async () => {
    const { order, receipt } = await prepare('chargeback-race')
    await ledger.fulfillRenewal(receipt)
    await ledger.createPurchase({ id: 'purchase-race', accountId: 'other', provider, amount, credits: 10 })
    await ledger.fulfillPurchase({ orderId: 'purchase-race', paymentId: 'purchase-charge', provider, amount })
    const outcomes = await Promise.all([order.id, 'purchase-race'].map(id => ledger.reportChargeback(id, 'shared-case')))
    expect(outcomes.filter(item => item.status === 'missing')).toHaveLength(1)
})

it('matches missing-payload Stars refunds to the charge owner and books a replay only once', async () => {
    const { order, receipt } = await prepare('missed')
    time += 1000
    const start = new Date(time)
    await ledger.fulfillRenewal(receipt)
    await ledger.reportStarsRefund('other', receipt.paymentId, 12)
    await ledger.reportStarsRefund('missed', receipt.paymentId, 10)
    await ledger.reportStarsRefund('missed', receipt.paymentId, 12, 'other-order')
    expect(await ledger.pendingRefunds(order.id)).toEqual([])
    await Promise.all([undefined, order.id].map(id => ledger.reportStarsRefund('missed', receipt.paymentId, 12, id)))
    expect(await ledger.pendingRefunds(order.id)).toHaveLength(1)
    expect(await ledger.periodRevenue(start, new Date(time + 1))).toEqual([{ currency: 'XTR', netMinorUnits: '0' }])
})

it('persists refund-first events across restarts without making credits or a term available', async () => {
    time += 1000
    const accountId = 'returned'
    const { order, receipt } = await prepare(accountId)
    await ledger.createPurchase({ id: 'returned-pack', accountId, provider, amount, credits: 10 })
    await ledger.reportStarsRefund(accountId, receipt.paymentId, 12)
    await ledger.reportStarsRefund(accountId, 'pack-charge', 12, 'returned-pack')
    const restarted = new MongoBillingLedger(mongoose.connection, () => new Date(time))
    expect(await restarted.fulfillRenewal(receipt)).toBe('refunded')
    expect(await restarted.fulfillPurchase({ ...receipt, orderId: 'returned-pack', paymentId: 'pack-charge' })).toBe('refunded')
    expect(await ledger.balance(accountId)).toBe(0)
    expect((await ledger.latestSubscription(accountId))?.id).toBe('old')
    expect(await ledger.pendingExcessPayments(accountId)).toEqual([])
    expect(await ledger.pendingRefunds(order.id)).toEqual([])
    expect(await ledger.periodRevenue(new Date(time), new Date(time + 1))).toEqual([{ currency: 'XTR', netMinorUnits: '0' }])
})

async function replaceClaim(accountId: string) {
    const { order, receipt, quote } = await prepare(accountId)
    await ledger.claimCheckout(order.id, accountId, provider, amount, 'first')
    time += 3_600_000
    expect(await ledger.recoverRenewalCheckout(accountId, 'old', provider, async () => true)).toBe('ready')
    const next = await ledger.prepareRenewal(accountId, accountId + '-next', provider, quote)
    expect(await ledger.pendingRenewal(order.id)).toBeUndefined()
    expect(await ledger.pendingRenewal(order.id, true)).toEqual(order)
    return [receipt, { ...receipt, orderId: next.id, paymentId: accountId + '-next-charge' }]
}

it('accepts a delayed payment and closes the unused replacement invoice', async () => {
    const [old, next] = await replaceClaim('recovered')
    expect(await ledger.fulfillRenewal(old)).toBe('fulfilled')
    expect(await ledger.claimCheckout(next.orderId, 'recovered', provider, amount, 'other')).toBe(false)
    expect(await ledger.fulfillRenewal(next)).toBe('mismatch')
    expect((await ledger.latestSubscription('recovered'))?.id).toBe(old.orderId)
})

it('keeps one term and leases one refund for racing paid invoices, including timeout and replay', async () => {
    const accountId = 'both'
    const payments = await replaceClaim(accountId)
    const start = new Date(time)
    await ledger.claimCheckout(payments[1].orderId, accountId, provider, amount, 'second')
    const outcomes = await Promise.all(payments.map(payment => ledger.fulfillRenewal(payment)))
    expect(outcomes.slice().sort()).toEqual(['excess', 'fulfilled'])
    const extra = payments[outcomes.indexOf('excess')]
    const winner = payments[outcomes.indexOf('fulfilled')]
    expect(await ledger.pendingExcessPayments(accountId)).toEqual([extra])
    expect(await ledger.pendingExcessPayments('other')).toEqual([])
    expect(await ledger.fulfillRenewal(extra)).toBe('excess')
    expect(await ledger.claimExcessRefund(accountId, winner)).toBe(false)
    const leases = await Promise.all(payments.map(() => ledger.claimExcessRefund(accountId, extra)))
    expect(leases.sort()).toEqual([false, true])
    time += 300_000
    expect(await ledger.claimExcessRefund(accountId, extra)).toBe(true)
    await ledger.reportStarsRefund(accountId, extra.paymentId, 12)
    await ledger.reportStarsRefund(accountId, extra.paymentId, 12, extra.orderId)
    expect(await ledger.pendingExcessPayments(accountId)).toEqual([])
    expect(await ledger.fulfillRenewal(extra)).toBe('duplicate')
    expect(await ledger.pendingRenewal(extra.orderId, true)).toBeUndefined()
    expect((await ledger.latestSubscription(accountId))?.id).toBe(winner.orderId)
    expect(await ledger.periodRevenue(start, new Date(time + 1))).toEqual([{ currency: 'XTR', netMinorUnits: '12' }])
})

it.each(['purchase', 'renewal'])('records a verified merchant refund before the %s notification atomically', async kind => {
    time += 1000
    const accountId = 'returned-' + kind
    const orderId = accountId + '-order'
    const amount = { currency: 'RUB', units: 1200 }
    const payment = { provider: 'yookassa', paymentId: accountId + '-payment', orderId, amount }
    if (kind === 'purchase') {
        await ledger.createPurchase({ id: orderId, provider: payment.provider, accountId, amount, credits: 12 })
    } else {
        const plan = { id: 'rub', version: 1, allowance: 1, amount, durationDays: 30, rolloverCap: 0 }
        await ledger.publishPlan(plan)
        await ledger.activateSubscription({
            id: 'prior', accountId, planId: plan.id, planVersion: 1, allowance: 1, paidAmount: amount,
            startsAt: new Date(time), expiresAt: new Date(time + 1000),
        })
        await ledger.prepareRenewal(accountId, orderId, payment.provider, (await ledger.quoteRenewal(accountId, 'prior'))!)
    }
    await ledger.rememberPaymentReference(orderId, payment.provider, payment.paymentId, kind === 'renewal')
    const refund = { refundId: accountId + '-refund', amount, payment }
    const review = new MongoBillingLedger(mongoose.connection, () => new Date(time))
    expect(await review.reportPaymentRefund({ ...refund, payment: { ...payment, paymentId: 'other' } })).toEqual({ status: 'missing' })
    expect(await review.reportPaymentRefund(refund)).toMatchObject({ status: 'reversed' })
    const reopened = new MongoBillingLedger(mongoose.connection, () => new Date(time))
    expect(await reopened.reportPaymentRefund(refund)).toMatchObject({ status: 'reversed' })
    expect(await (kind === 'purchase' ? reopened.fulfillPurchase(payment) : reopened.fulfillRenewal(payment))).toBe('duplicate')
    expect(await reopened.balance(accountId)).toBe(0)
    expect((await reopened.latestSubscription(accountId))?.id).toBe(kind === 'purchase' ? undefined : 'prior')
    expect(await reopened.pendingRefunds(orderId)).toEqual([])
    expect(await reopened.periodRevenue(new Date(time), new Date(time + 1))).toEqual([{ currency: 'RUB', netMinorUnits: '0' }])
})

it('keeps early partial refunds under review and rejects a conflicting receipt before issuing credits', async () => {
    time += 1000
    const accountId = 'partial-first'
    const amount = { currency: 'RUB', units: 400 }
    const provider = 'yookassa'
    const review = new MongoBillingLedger(mongoose.connection, () => new Date(time))
    const preparePack = async (id: string) => {
        await review.createPurchase({ id, provider, amount, accountId, credits: 8 })
        const paymentId = id + '-payment'
        await review.rememberPaymentReference(id, provider, paymentId)
        return { orderId: id, paymentId, provider, amount }
    }
    const payment = await preparePack('partial-first-order')
    const refund = { payment, amount: { ...amount, units: 100 }, refundId: 'partial-first-refund' }
    expect(await review.reportPaymentRefund({ ...refund, amount: { ...amount, units: 401 } })).toEqual({ status: 'missing' })
    expect(await review.balance(accountId)).toBe(0)
    const results = await Promise.all([review.reportPaymentRefund(refund), review.reportPaymentRefund(refund)])
    expect(results).toEqual([{ status: 'review' }, { status: 'review' }])
    expect(await review.fulfillPurchase(payment)).toBe('duplicate')
    expect(await review.pendingRefunds(payment.orderId)).toHaveLength(1)
    expect(await review.approveReportedRefund(payment.orderId, 100)).toEqual({ status: 'reversed', credits: 2 })
    const other = await preparePack('unrelated-pack')
    expect(await review.reportPaymentRefund({ ...refund, payment: other })).toEqual({ status: 'missing' })
    expect(await review.pendingPurchase(other.orderId)).toBeDefined()
    expect(await review.balance(accountId)).toBe(6)
    expect(await review.periodRevenue(new Date(time), new Date(time + 1))).toEqual([{ currency: 'RUB', netMinorUnits: '300' }])
})
