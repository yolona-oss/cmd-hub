import mongoose from 'mongoose'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { adminTransaction } from '../admin-transaction'
import { MongoOperatorApplications } from '../repos/operator-applications'
import { MongoOperatorStatements } from '../repos/operator-statements'
import { MongoBillingLedger } from '../repos/billing-ledger'

describe('Mongo billing ledger', () => {
    let mongo: MongoMemoryReplSet | undefined
    let time = Date.UTC(2026, 11, 31)
    let ledger: MongoBillingLedger

    beforeAll(async () => {
        mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
        await mongoose.connect(mongo.getUri('billing-tests'))
        ledger = new MongoBillingLedger(mongoose.connection, () => new Date(time))
    }, 60_000)

    afterAll(async () => {
        await mongoose.disconnect()
        await mongo?.stop()
    })

    it('conserves a finite balance under payment redelivery, concurrent reservations and competing settlements', async () => {
        const accountId = 'burst'
        const amount = { currency: 'XTR', units: 10 }
        const receipt = { orderId: 'burst-pack', paymentId: 'burst-charge', provider: 'telegram-stars', amount }
        await ledger.createPurchase({ id: receipt.orderId, provider: receipt.provider, accountId, amount, credits: 24 })
        const runs = Array.from({ length: 32 }, (_, i) => 'burst-' + i)
        const payments = await Promise.all(runs.map(() => ledger.fulfillPurchase(receipt)))
        expect(payments.filter(value => value === 'fulfilled')).toHaveLength(1)
        expect(payments.filter(value => value === 'duplicate')).toHaveLength(31)
        const outcomes = await Promise.all(runs.map(run => ledger.reserve(accountId, run, 2)))
        const reserved = runs.filter((_, i) => outcomes[i] === 'reserved')
        expect(reserved).toHaveLength(12)
        expect(outcomes.filter(value => value === 'insufficient')).toHaveLength(20)
        expect(await ledger.balance(accountId)).toBe(0)
        const settled = await Promise.all(reserved.map(async (run, i) => {
            if (i % 2) await ledger.checkpoint(accountId, run)
            const [release, capture] = await Promise.all([
                ledger.settle(accountId, run, 'release'), ledger.settle(accountId, run, 'capture'),
            ])
            expect(release).toBe(capture)
            if (i % 2) expect(release).toBe('capture')
            return capture
        }))
        const spent = settled.filter(value => value === 'capture').length * 2
        expect(await ledger.balance(accountId)).toBe(24 - spent)
    }, 30_000)

    it('serializes competing reservations and releases only once', async () => {
        const grant = { accountId: 'concurrent', id: 'purchase', credits: 5 }
        await Promise.all([ledger.grant(grant), ledger.grant(grant)])
        const runs = ['first', 'second']
        const outcomes = await Promise.all(runs.map(run => ledger.reserve(grant.accountId, run, 5)))
        expect(outcomes.filter(outcome => outcome === 'reserved')).toHaveLength(1)
        expect(outcomes.filter(outcome => outcome === 'insufficient')).toHaveLength(1)
        const winner = runs[outcomes.indexOf('reserved')]
        expect(await ledger.reserve(grant.accountId, winner, 5)).toBe('duplicate')
        await Promise.all(runs.map(() => ledger.settle(grant.accountId, winner, 'release')))
        expect(await ledger.balance(grant.accountId)).toBe(5)
    })

    it('spends the earliest expiry first and preserves checkpoints on release', async () => {
        const accountId = 'expiry'
        await ledger.grant({ accountId, id: 'purchase', credits: 3 })
        await ledger.grant({ accountId, id: 'later', credits: 2, expiresAt: new Date(time + 2000) })
        await ledger.grant({ accountId, id: 'sooner', credits: 1, expiresAt: new Date(time + 1000) })
        expect(await ledger.reserve(accountId, 'run', 1)).toBe('reserved')
        time += 1000
        expect(await ledger.balance(accountId)).toBe(5)
        await ledger.checkpoint(accountId, 'run')
        await ledger.checkpoint(accountId, 'run')
        expect(await ledger.settle(accountId, 'run', 'release')).toBe('capture')
        expect(await ledger.settle(accountId, 'run', 'release')).toBe('capture')
        time += 1000
        expect(await ledger.balance(accountId)).toBe(3)
    })

    it('reserves one finite allowance atomically and restores it before a checkpoint', async () => {
        const accountId = 'subscriber'
        const term = {
            accountId, id: 'term', planId: 'basic', planVersion: 1, allowance: 1,
            eligibleCommands: ['report'], startsAt: new Date(time), expiresAt: new Date(time + 1000),
        }
        await Promise.all([ledger.activateSubscription(term), ledger.activateSubscription(term)])
        await expect(ledger.activateSubscription({ ...term, id: 'overlapping' })).rejects.toThrow('overlaps')
        const price = { command: 'report', creditsEnabled: false }
        expect(await ledger.reserve(accountId, 'ineligible', 3, { ...price, command: 'other' })).toBe('credits-disabled')
        const runs = ['first', 'second']
        const outcomes = await Promise.all(runs.map(run => ledger.reserve(accountId, run, 3, price)))
        expect(outcomes.filter(outcome => outcome === 'reserved')).toHaveLength(1)
        expect(outcomes.filter(outcome => outcome === 'credits-disabled')).toHaveLength(1)
        await ledger.settle(accountId, runs[outcomes.indexOf('reserved')], 'release')
        expect(await ledger.reserve(accountId, 'third', 3, price)).toBe('reserved')
        await ledger.checkpoint(accountId, 'third')
        expect(await ledger.settle(accountId, 'third', 'release')).toBe('capture')
        expect(await ledger.reserve(accountId, 'fourth', 3, price)).toBe('credits-disabled')
    })

    it('preserves prepaid terms and switches to an unlimited term at the UTC boundary', async () => {
        const accountId = 'unlimited'
        const start = time
        const base = {
            accountId, id: 'first', planId: 'basic', planVersion: 1, allowance: 0,
            startsAt: new Date(start), expiresAt: new Date(start + 1000),
        }
        await ledger.activateSubscription(base)
        await ledger.activateSubscription({
            ...base, id: 'renewal', planVersion: 2, allowance: null,
            startsAt: new Date(start + 1000), expiresAt: new Date(start + 2000),
        })
        await ledger.grant({ accountId, id: 'purchase', credits: 5 })
        const price = { command: 'report', creditsEnabled: true }
        expect(await ledger.reserve(accountId, 'before', 3, price)).toBe('reserved')
        expect(await ledger.settle(accountId, 'before', 'capture')).toBe('capture')
        expect(await ledger.balance(accountId)).toBe(2)
        time = start + 1000
        for (const run of ['first', 'second']) {
            expect(await ledger.reserve(accountId, run, 3, price)).toBe('reserved')
            expect(await ledger.settle(accountId, run, 'capture')).toBe('capture')
        }
        expect(await ledger.balance(accountId)).toBe(2)
        time = start + 2000
        expect(await ledger.reserve(accountId, 'expired', 3, price)).toBe('insufficient')
    })


    it('reverses an unused grant once and prevents released holds from replenishing a reversed grant', async () => {
        const accountId = 'refund'
        await ledger.grant({ accountId, id: 'unused', credits: 5 })
        await expect(ledger.reverseGrant(accountId, 'unused')).resolves.toEqual({ status: 'reversed', credits: 5 })
        await expect(ledger.reverseGrant(accountId, 'unused')).resolves.toEqual({ status: 'reversed', credits: 5 })
        await ledger.grant({ accountId, id: 'held', credits: 7 })
        expect(await ledger.reserve(accountId, 'run', 3)).toBe('reserved')
        await expect(ledger.reverseGrant(accountId, 'held')).resolves.toEqual({ status: 'review' })
        await expect(ledger.reverseGrant(accountId, 'held', true)).resolves.toEqual({ status: 'reversed', credits: 4 })
        await ledger.settle(accountId, 'run', 'release')
        expect(await ledger.balance(accountId)).toBe(0)
    })


    it('fulfills a provider payment once and refuses mismatched amounts and replay across orders', async () => {
        const purchase = {
            id: 'first', provider: 'test', accountId: 'customer',
            amount: { units: 700, currency: 'XTS' }, credits: 9,
        }
        await Promise.all([ledger.createPurchase(purchase), ledger.createPurchase(purchase)])
        const payment = { provider: purchase.provider, paymentId: 'receipt', orderId: purchase.id, amount: purchase.amount }
        await expect(ledger.fulfillPurchase({ ...payment, amount: { ...payment.amount, units: 701 } })).resolves.toBe('mismatch')
        expect(await ledger.balance(purchase.accountId)).toBe(0)
        const outcomes = await Promise.all([ledger.fulfillPurchase(payment), ledger.fulfillPurchase(payment)])
        expect(outcomes.sort()).toEqual(['duplicate', 'fulfilled'])
        await ledger.createPurchase({ ...purchase, id: 'second', accountId: 'other' })
        await expect(ledger.fulfillPurchase({ ...payment, orderId: 'second' })).resolves.toBe('mismatch')
        expect(await ledger.balance(purchase.accountId)).toBe(9)
        await expect(ledger.reversePurchase(purchase.id, 'review')).resolves.toEqual({ status: 'review' })
        await expect(ledger.reversePurchase(purchase.id, 'auto-unused')).resolves.toEqual({ status: 'reversed', credits: 9 })
        await expect(ledger.fulfillPurchase(payment)).resolves.toBe('duplicate')
        expect(await ledger.balance(purchase.accountId)).toBe(0)
    })


    it('requires consent for increases, preserves the paid term and rolls over the capped allowance', async () => {
        const accountId = 'renewing'
        const start = time
        await ledger.activateSubscription({
            id: 'old', accountId, planId: 'basic', planVersion: 1, allowance: 5, paidAmount: { currency: 'XTR', units: 10 },
            startsAt: new Date(start), expiresAt: new Date(start + 1000),
        })
        await ledger.publishPlan({
            id: 'basic', version: 2, allowance: 1, amount: { currency: 'XTR', units: 12 }, durationDays: 30, rolloverCap: 2,
        })
        const quote = await ledger.quoteRenewal(accountId, 'old')
        expect(quote?.requiresConsent).toBe(true)
        await expect(ledger.prepareRenewal(accountId, 'attempt', 'test', quote!)).rejects.toThrow('consent')
        const order = await ledger.prepareRenewal(accountId, 'renewal-order', 'test', quote!, quote!.plan.amount)
        const payment = { provider: order.provider, paymentId: 'renewal-receipt', orderId: order.id, amount: order.amount }
        expect(await ledger.fulfillRenewal(payment)).toBe('fulfilled')
        expect(await ledger.fulfillRenewal(payment)).toBe('duplicate')
        const price = { command: 'report', credits: 3, creditsEnabled: false }
        expect((await ledger.quote(accountId, [price, price, price, price])).items.every(item => item.covered)).toBe(true)
        time = start + 1000
        expect((await ledger.quote(accountId, [price, price, price, price])).items.map(item => item.covered)).toEqual([true, true, true, false])
        for (let i = 0; i < 3; i++) expect(await ledger.reserve(accountId, `renewed-${i}`, 3, price)).toBe('reserved')
        expect(await ledger.reserve(accountId, 'exhausted', 3, price)).toBe('credits-disabled')
    })

    it('archives renewals by plan ID and honors an order prepared before archiving', async () => {
        const plan = {
            id: 'legacy', version: 1, allowance: 1, amount: { currency: 'XTR', units: 10 },
            durationDays: 30, rolloverCap: 0,
        }
        await ledger.publishPlan(plan)
        await ledger.activateSubscription({
            id: 'old', accountId: 'legacy-user', planId: plan.id, planVersion: 1, allowance: 1,
            startsAt: new Date(time), expiresAt: new Date(time + 1000), paidAmount: plan.amount,
        })
        const quote = (await ledger.quoteRenewal('legacy-user', 'old'))!
        const order = await ledger.prepareRenewal('legacy-user', 'existing', 'test', quote)
        expect(await ledger.setPlanArchived(plan.id, true)).toBe(true)
        await ledger.publishPlan({ ...plan, version: 2 })
        expect(await ledger.planStatus(plan.id)).toBe('archived')
        expect(await ledger.quoteRenewal('legacy-user', 'old')).toBeUndefined()
        await expect(ledger.prepareRenewal('legacy-user', 'new', 'test', quote)).rejects.toThrow('quote has changed')
        await expect(ledger.fulfillRenewal({
            provider: order.provider, paymentId: 'legacy-receipt', orderId: order.id, amount: order.amount,
        })).resolves.toBe('fulfilled')
        expect(await ledger.setPlanArchived(plan.id, false)).toBe(true)
        expect((await ledger.quoteRenewal('legacy-user', 'old'))?.plan.version).toBe(2)
    })

    it('serializes a limited promo and applies one discount exactly once', async () => {
        await ledger.publishPromo({
            code: 'TRIAL', kind: 'grant', credits: 4, lifetimeDays: 1, maximumUses: 1, expiresAt: new Date(time + 1000),
        })
        const accounts = ['trial-one', 'trial-two']
        const outcomes = await Promise.all(accounts.map(account => ledger.redeemPromo(account, 'TRIAL')))
        expect(outcomes.filter(result => result === 'redeemed')).toHaveLength(1)
        const winner = accounts[outcomes.indexOf('redeemed')]
        expect(await ledger.redeemPromo(winner, 'TRIAL')).toBe('duplicate')
        expect(await ledger.balance(winner)).toBe(4)
        await ledger.publishPromo({
            code: 'OFF', kind: 'discount', percent: 20, maximumUses: 1, expiresAt: new Date(time + 1000),
        })
        const order = {
            id: 'discounted', accountId: winner, provider: 'test', amount: { currency: 'XTS', units: 10 }, credits: 5, promoCode: 'OFF',
        }
        const purchase = await ledger.createPurchase(order)
        expect(purchase.amount.units).toBe(8)
        expect(await ledger.createPurchase(order)).toEqual(purchase)
        await expect(ledger.createPurchase({ ...order, id: 'too-many' })).rejects.toThrow('unavailable')
        const payment = { orderId: order.id, provider: 'test', paymentId: 'discount-charge', amount: purchase.amount }
        expect(await ledger.fulfillPurchase(payment)).toBe('fulfilled')
        expect(await ledger.fulfillPurchase(payment)).toBe('duplicate')
        expect(await ledger.balance(winner)).toBe(9)
    })

    it('recovers expired leases without reversing a checkpoint or touching an extended lease', async () => {
        const accountId = 'recovery'
        await ledger.grant({ id: 'initial', accountId, credits: 9 })
        for (const id of ['interrupted', 'checkpoint', 'live']) {
            expect(await ledger.reserve(accountId, id, 3)).toBe('reserved')
        }
        await ledger.checkpoint(accountId, 'checkpoint')
        time += 90_000
        await ledger.renewReservation(accountId, 'live')
        time += 31_000
        expect(await ledger.recoverExpiredReservations()).toBeGreaterThanOrEqual(2)
        expect(await ledger.balance(accountId)).toBe(3)
        expect(await ledger.settle(accountId, 'checkpoint', 'release')).toBe('capture')
        expect(await ledger.settle(accountId, 'live', 'release')).toBe('release')
        expect(await ledger.balance(accountId)).toBe(6)
    })


    it('binds a checkout attempt and queues verified refunds for master review by default', async () => {
        const purchase = {
            id: 'checked-out', provider: 'test', accountId: 'owner',
            amount: { units: 12, currency: 'XTS' }, credits: 6,
        }
        await ledger.createPurchase(purchase)
        const { id, accountId, provider, amount } = purchase
        expect(await ledger.claimCheckout(id, 'other', provider, amount, 'query')).toBe(false)
        expect(await ledger.claimCheckout(id, accountId, provider, amount, 'query')).toBe(true)
        expect(await ledger.claimCheckout(id, accountId, provider, amount, 'query')).toBe(true)
        expect(await ledger.claimCheckout(id, accountId, provider, amount, 'different-query')).toBe(false)
        await ledger.rememberPaymentReference(id, provider, 'test-payment')
        expect(await ledger.pendingPaymentReferences(provider, 50)).toContain('test-payment')
        const receipt = { orderId: id, paymentId: 'test-payment', provider, amount }
        expect(await ledger.fulfillPurchase({ ...receipt, paymentId: 'other-payment' })).toBe('mismatch')
        expect(await ledger.fulfillPurchase(receipt)).toBe('fulfilled')
        expect(await ledger.pendingPaymentReferences(provider, 50)).not.toContain('test-payment')
        await expect(ledger.approveReportedRefund(id)).resolves.toEqual({ status: 'missing' })
        await expect(ledger.reportRefund(receipt)).resolves.toEqual({ status: 'review' })
        expect(await ledger.pendingRefunds()).toContainEqual({ orderId: id, provider, amount, kind: 'refund' })
        expect(await ledger.balance(accountId)).toBe(6)
        const before = (await ledger.statistics()).currencies.find(row => row.currency === amount.currency)
        await expect(ledger.approveReportedRefund(id)).resolves.toEqual({ status: 'reversed', credits: 6 })
        expect(await ledger.balance(accountId)).toBe(0)
        expect((await ledger.statistics()).currencies).toContainEqual(expect.objectContaining({
            currency: amount.currency, refundCount: (before?.refundCount ?? 0) + 1, refunded: (before?.refunded ?? 0) + amount.units,
        }))
    })


    it('releases promo capacity for an expired Stars order that never entered checkout', async () => {
        await ledger.publishPromo({
            code: 'ABANDONED', kind: 'discount', percent: 25, maximumUses: 1, expiresAt: new Date(time + 7_200_000),
        })
        const order = {
            id: 'expired-stars-order', accountId: 'expiring-promo', provider: 'telegram-stars',
            amount: { units: 12, currency: 'XTR' }, credits: 5, promoCode: 'ABANDONED',
        }
        const original = await ledger.createPurchase(order)
        expect(original.amount.units).toBe(9)
        time += 3_600_001
        await ledger.recoverExpiredReservations()
        expect(await ledger.pendingPurchase(order.id)).toBeUndefined()
        expect(await ledger.claimCheckout(order.id, order.accountId, order.provider, original.amount, 'late')).toBe(false)
        const replacement = await ledger.createPurchase({ ...order, id: 'replacement-stars-order' })
        expect(replacement.amount.units).toBe(9)
    })


    it('attributes captured credits once and excludes an operator’s own runs', async () => {
        for (const accountId of ['account:operator', 'account:customer']) {
            await ledger.grant({ id: 'initial', accountId, credits: 5 })
            expect(await ledger.reserve(accountId, 'served', 2)).toBe('reserved')
            await ledger.bindServingNode(accountId, 'served', 'own-node', 'operator')
            await expect(ledger.bindServingNode(accountId, 'served', 'another-node', 'other')).rejects.toThrow('could not be bound')
            await ledger.settle(accountId, 'served', 'capture')
            await ledger.settle(accountId, 'served', 'capture')
        }
        expect(await ledger.servedCredits(new Date(time), new Date(time + 1))).toEqual([
            { nodeId: 'own-node', operatorManagerId: 'operator', credits: 2 },
        ])
    })


    it('records one application per account and prevents duplicate final decisions', async () => {
        const applications = new MongoOperatorApplications(mongoose.connection)
        const outcomes = await Promise.all([
            applications.submit('candidate', 'Two worker nodes'),
            applications.submit('candidate', 'Two worker nodes'),
        ])
        expect(outcomes.sort()).toEqual([false, true])
        expect(await applications.pending()).toMatchObject([{ managerId: 'candidate', state: 'pending' }])
        expect(await applications.review('candidate', 'approved')).toBe(true)
        expect(await applications.review('candidate', 'rejected')).toBe(false)
        expect(await applications.pending()).toEqual([])
    })


    it('closes monthly statements once and carries approved balances to a manual payout', async () => {
        const statements = new MongoOperatorStatements(mongoose.connection)
        const period = {
            id: '2026-01-01', startsAt: new Date('2026-01-01'), endsAt: new Date('2026-02-01'),
            currency: 'RUB', operatorSharePercent: 30, minimumPayoutMinorUnits: 100_000,
            netMinorUnits: '200000', poolMinorUnits: '60000', undistributedMinorUnits: '0',
            rates: [], revenue: [], allocations: [{ operatorManagerId: 'owner', minorUnits: '60000' }],
        }
        expect(await statements.closePeriod(period)).toBe(true)
        expect(await statements.closePeriod(period)).toBe(false)
        expect(await statements.approve(period.id, 'owner')).toBe(true)
        expect(await statements.approve(period.id, 'owner')).toBe(false)
        expect(await statements.recordManualPayout('owner', 'RUB', 'transfer-1', '60000')).toBeUndefined()
        const next = { ...period, id: '2026-02-01', startsAt: period.endsAt, endsAt: new Date('2026-03-01') }
        expect(await statements.closePeriod(next)).toBe(true)
        expect(await statements.approve(next.id, 'owner')).toBe(true)
        expect(await statements.payoutBalance('owner', 'RUB')).toEqual({ minorUnits: '120000', minimum: 100_000 })
        expect(await statements.recordManualPayout('owner', 'RUB', 'transfer-1', '100000')).toBeUndefined()
        expect(await statements.recordManualPayout('owner', 'RUB', 'transfer-1', '120000')).toBe('120000')
        expect(await statements.recordManualPayout('owner', 'RUB', 'transfer-1', '120000')).toBe('120000')
        expect((await statements.listForOperator('owner')).map(item => item.state)).toEqual(['paid', 'paid'])
        expect(await statements.listForOperator('other')).toEqual([])
    })

    it('reports verified period revenue in exact minor units and subtracts a reported refund before review', async () => {
        const order = {
            id: 'period-revenue', accountId: 'period-account', provider: 'test',
            amount: { units: 87, currency: 'RUB' }, credits: 5,
        }
        await ledger.createPurchase(order)
        const payment = { provider: order.provider, paymentId: 'period-charge', orderId: order.id, amount: order.amount }
        await ledger.fulfillPurchase(payment)
        const paidAt = time
        time += 1000
        await ledger.reportRefund(payment)
        expect(await ledger.periodRevenue(new Date(paidAt), new Date(paidAt + 1))).toContainEqual({ currency: 'RUB', netMinorUnits: '87' })
        expect(await ledger.periodRevenue(new Date(time), new Date(time + 1))).toContainEqual({ currency: 'RUB', netMinorUnits: '-87' })
    })


    it('enforces the automatic cap, keeps a pending transfer id stable and safely releases a rejected transfer', async () => {
        const statements = new MongoOperatorStatements(mongoose.connection)
        const managerId = 'auto-owner'
        const period = {
            id: '2026-03-01', startsAt: new Date('2026-03-01'), endsAt: new Date('2026-04-01'),
            currency: 'RUB', operatorSharePercent: 30, minimumPayoutMinorUnits: 100_000,
            netMinorUnits: '400000', poolMinorUnits: '120000', undistributedMinorUnits: '0',
            rates: [], revenue: [], allocations: [{ operatorManagerId: managerId, minorUnits: '120000' }],
        }
        await statements.closePeriod(period)
        await statements.approve(period.id, managerId)
        const preference = { method: 'automatic' as const, currency: 'RUB', provider: 'fixture', recipient: 'recipient-one' }
        await statements.setPreference(managerId, { ...preference, capMinorUnits: 119_999 })
        expect(await statements.reserveTransfer(managerId, 'RUB', 'fixture')).toBeUndefined()
        await statements.setPreference(managerId, { ...preference, capMinorUnits: 120_000 })
        expect(await statements.reserveTransfer(managerId, 'RUB', 'fixture', () => false)).toBeUndefined()
        const transfer = await statements.reserveTransfer(managerId, 'RUB', 'fixture')
        expect(transfer?.minorUnits).toBe('120000')
        expect(await statements.reserveTransfer(managerId, 'RUB', 'fixture')).toEqual(transfer)
        await expect(statements.reserveTransfer(managerId, 'RUB', 'different')).rejects.toThrow('original provider')
        expect(await statements.recordManualPayout(managerId, 'RUB', 'manual', '120000')).toBeUndefined()
        await statements.rememberTransferReference(transfer!.id, 'payout-id')
        await statements.rememberTransferReference(transfer!.id, 'payout-id')
        await expect(statements.rememberTransferReference(transfer!.id, 'other')).rejects.toThrow('bind')
        expect((await statements.reserveTransfer(managerId, 'RUB', 'fixture'))?.providerReference).toBe('payout-id')
        await expect(statements.finishTransfer(transfer!.id, { status: 'paid', reference: 'other' })).rejects.toThrow('changed')
        await statements.finishTransfer(transfer!.id, { status: 'rejected' })
        expect(await statements.getPreference(managerId, 'RUB')).toEqual({ currency: 'RUB', method: 'manual' })
        expect(await statements.recordManualPayout(managerId, 'RUB', 'manual', '120000')).toBe('120000')
    })


    it('recovers the original payout after a settlement transaction aborts before commit', async () => {
        const owner = 'rollback-owner'
        const store = new MongoOperatorStatements(mongoose.connection)
        await store.closePeriod({
            id: 'rollback', startsAt: new Date('2026-04-01'), endsAt: new Date('2026-05-01'),
            currency: 'RUB', operatorSharePercent: 100, minimumPayoutMinorUnits: 100,
            netMinorUnits: '100', poolMinorUnits: '100', undistributedMinorUnits: '0',
            rates: [], revenue: [], allocations: [{ operatorManagerId: owner, minorUnits: '100' }],
        })
        await store.approve('rollback', owner)
        await store.setPreference(owner, {
            currency: 'RUB', method: 'automatic', provider: 'fixture', recipient: 'token', capMinorUnits: 100,
        })
        const reserve = () => store.reserveTransfer(owner, 'RUB', 'fixture')
        const [first, second] = await Promise.all([reserve(), reserve()])
        expect(first).toBeDefined()
        expect(second).toEqual(first)
        const id = first!.id
        const paid = { status: 'paid' as const, reference: 'settled' }
        await store.rememberTransferReference(id, paid.reference)
        const session = await mongoose.connection.startSession()
        try {
            await expect(session.withTransaction(() => adminTransaction.run(session, async () => {
                await store.finishTransfer(id, paid)
                throw new Error('Abort before commit')
            }))).rejects.toThrow('Abort before commit')
        } finally {
            await session.endSession()
        }
        const restarted = new MongoOperatorStatements(mongoose.connection)
        expect((await restarted.listForOperator(owner))[0].state).toBe('processing')
        expect(await restarted.recordManualPayout(owner, 'RUB', 'duplicate', '100')).toBeUndefined()
        expect(await restarted.reserveTransfer(owner, 'RUB', 'fixture')).toEqual({ ...first, providerReference: 'settled' })
        await restarted.finishTransfer(id, paid)
        await restarted.finishTransfer(id, paid)
        expect(await restarted.listForOperator(owner)).toEqual([expect.objectContaining({ state: 'paid', payoutReference: 'settled' })])
        expect(await reserve()).toBeUndefined()
    })

    it('releases promo capacity once after a matching confirmed cancellation', async () => {
        await ledger.publishPromo({
            code: 'CANCELLED', kind: 'discount', percent: 25, maximumUses: 1, expiresAt: new Date(time + 7_200_000),
        })
        const order = {
            id: 'cancel-yookassa', accountId: 'cancel-owner', provider: 'yookassa',
            amount: { units: 100, currency: 'RUB' }, credits: 5, promoCode: 'CANCELLED',
        }
        const original = await ledger.createPurchase(order)
        await ledger.rememberPaymentReference(order.id, order.provider, 'known-ref')
        const payment = { orderId: order.id, provider: order.provider, paymentId: 'known-ref', amount: original.amount }
        expect(await ledger.cancelPendingPayment({ ...payment, paymentId: 'fake-ref' })).toBe('mismatch')
        expect(await ledger.cancelPendingPayment(payment)).toBe('canceled')
        expect(await ledger.cancelPendingPayment(payment)).toBe('duplicate')
        expect(await ledger.pendingPaymentReferences(order.provider, 50)).not.toContain('known-ref')
        expect(await ledger.fulfillPurchase(payment)).toBe('mismatch')
        expect((await ledger.createPurchase({ ...order, id: 'cancel-replacement' })).amount.units).toBe(75)
    })


    it('records partial provider refunds once and avoids a second revenue deduction at full reversal', async () => {
        const order = {
            id: 'partial-refund-order', accountId: 'partial-refund-owner', provider: 'yookassa',
            amount: { units: 100, currency: 'RUB' }, credits: 12,
        }
        await ledger.createPurchase(order)
        const payment = { orderId: order.id, provider: order.provider, paymentId: 'partial-payment', amount: order.amount }
        await ledger.fulfillPurchase(payment)
        time += 1000
        const first = { refundId: 'first-refund', payment, amount: { units: 25, currency: 'RUB' } }
        const start = new Date(time)
        expect(await ledger.reportPaymentRefund(first)).toEqual({ status: 'review' })
        expect(await ledger.reportPaymentRefund(first)).toEqual({ status: 'review' })
        expect(await ledger.pendingRefunds()).toContainEqual({
            orderId: order.id, provider: order.provider, kind: 'refund', amount: first.amount, partial: true,
        })
        expect(await ledger.balance(order.accountId)).toBe(12)
        expect(await ledger.approveReportedRefund(order.id, 26)).toEqual({ status: 'missing' })
        expect(await ledger.approveReportedRefund(order.id, 25)).toEqual({ status: 'reversed', credits: 3 })
        expect(await ledger.balance(order.accountId)).toBe(9)
        expect(await ledger.periodRevenue(start, new Date(time + 1))).toContainEqual({ currency: 'RUB', netMinorUnits: '-25' })
        await ledger.reportPaymentRefund({ refundId: 'remaining-refund', payment, amount: { units: 75, currency: 'RUB' } })
        await ledger.approveReportedRefund(order.id)
        expect(await ledger.balance(order.accountId)).toBe(0)
        expect(await ledger.periodRevenue(start, new Date(time + 1))).toContainEqual({ currency: 'RUB', netMinorUnits: '-100' })
    })


    it('automatically reverses the cumulative rounded amount for unused credits only', async () => {
        const automatic = new MongoBillingLedger(mongoose.connection, () => new Date(time), 'review', 'proportional')
        const order = {
            id: 'proportional-order', accountId: 'proportional-owner', provider: 'yookassa',
            amount: { units: 100, currency: 'RUB' }, credits: 10,
        }
        await automatic.createPurchase(order)
        const payment = { orderId: order.id, provider: order.provider, paymentId: 'proportional-payment', amount: order.amount }
        await automatic.fulfillPurchase(payment)
        const first = { refundId: 'proportional-1', payment, amount: { units: 15, currency: 'RUB' } }
        expect(await automatic.reportPaymentRefund(first)).toEqual({ status: 'reversed', credits: 1 })
        expect(await automatic.reportPaymentRefund(first)).toEqual({ status: 'reversed', credits: 0 })
        expect(await automatic.reportPaymentRefund({ refundId: 'proportional-2', payment, amount: { units: 5, currency: 'RUB' } }))
            .toEqual({ status: 'reversed', credits: 1 })
        expect(await automatic.balance(order.accountId)).toBe(8)
        expect(await automatic.pendingRefunds(order.id)).toEqual([])
        await automatic.reserve(order.accountId, 'open-run', 1)
        expect(await automatic.reportPaymentRefund({ refundId: 'proportional-3', payment, amount: { units: 10, currency: 'RUB' } }))
            .toEqual({ status: 'review' })
        expect(await automatic.pendingRefunds(order.id)).toHaveLength(1)
    })

    it('queues a master-confirmed full chargeback against a fulfilled purchase', async () => {
        const order = {
            id: 'chargeback-order', accountId: 'chargeback-owner', provider: 'yookassa',
            amount: { units: 70, currency: 'RUB' }, credits: 6,
        }
        await ledger.createPurchase(order)
        expect(await ledger.reportChargeback(order.id, 'case-fixture')).toEqual({ status: 'missing' })
        await ledger.fulfillPurchase({ orderId: order.id, provider: order.provider, paymentId: 'chargeback-payment', amount: order.amount })
        expect(await ledger.reportChargeback(order.id, 'case-fixture')).toEqual({ status: 'review' })
        expect(await ledger.reportChargeback(order.id, 'different-case')).toEqual({ status: 'missing' })
        expect(await ledger.pendingRefunds(order.id)).toMatchObject([{ kind: 'chargeback', amount: order.amount }])
        expect(await ledger.balance(order.accountId)).toBe(6)
        await ledger.approveReportedRefund(order.id, order.amount.units)
        expect(await ledger.balance(order.accountId)).toBe(0)
    })


    it('checks balances against active and captured allocations without changing storage', async () => {
        const accountId = 'integrity-fixture'
        const id = 'grant'
        await ledger.grant({ id, accountId, credits: 5 })
        await ledger.reserve(accountId, 'open-run', 2)
        await ledger.reserve(accountId, 'paid-run', 1)
        await ledger.settle(accountId, 'paid-run', 'capture')
        const before = await ledger.creditIntegrity()
        expect(before.mismatchedGrants).toBe(0)
        const grants = mongoose.connection.db!.collection<{ _id: string; remaining: number }>('billing_credit_grants')
        await grants.updateOne({ _id: JSON.stringify([accountId, id]) }, { $inc: { remaining: 1 } })
        try {
            const result = await ledger.creditIntegrity()
            expect(result.mismatchedGrants).toBe(1)
            expect(await ledger.balance(accountId)).toBe(3)
        } finally {
            await grants.updateOne({ _id: JSON.stringify([accountId, id]) }, { $inc: { remaining: -1 } })
        }
    })

    it('can rebind an eligible interrupted reservation once without losing its funding', async () => {
        const accountId = 'retry-fixture'
        await ledger.grant({ id: 'grant', accountId, credits: 5 })
        expect(await ledger.reserve(accountId, 'run', 2)).toBe('reserved')
        await ledger.bindServingNode(accountId, 'run', 'first', 'old-owner')
        await ledger.bindServingNode(accountId, 'run', 'next', 'new-owner', 'first')
        await ledger.checkpoint(accountId, 'run')
        await expect(ledger.bindServingNode(accountId, 'run', 'last', 'last-owner', 'next')).rejects.toThrow('could not be bound')
        expect(await ledger.settle(accountId, 'run', 'capture')).toBe('capture')
        expect(await ledger.balance(accountId)).toBe(3)
        expect(await ledger.servedCredits(new Date(time), new Date(time + 1))).toContainEqual({
            nodeId: 'next', operatorManagerId: 'new-owner', credits: 2,
        })
    })

})
