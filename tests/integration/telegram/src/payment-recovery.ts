import { yooKassaPayouts } from '@cmd-hub/sales-report-demo'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import type { BillingLedger, OperatorStatements, OperatorTransfer } from '@cmd-hub/common'
import { BillingPaymentIntake, OperatorAutoPayout, YooKassaPaymentProvider } from '@cmd-hub/core'

export async function verifyPaymentRecovery(ledger: BillingLedger) {
    const order = { id: 'recovery-order', provider: 'yookassa', accountId: 'recovery-owner', credits: 12, amount: { units: 100, currency: 'RUB' } }
    const payment = {
        id: 'recovery-payment', status: 'succeeded', paid: true, metadata: { order_id: order.id },
        amount: { value: '1.00', currency: 'RUB' }, confirmation: { confirmation_url: 'https://example.test/checkout' },
    }
    let unavailable = true
    const provider = new YooKassaPaymentProvider('fixture', 'fixture', 'https://example.test', async url => {
        const path = new URL(String(url)).pathname
        if (path === '/v3/payments') return Response.json(payment)
        if (path === '/v3/payments/' + payment.id) {
            if (unavailable) return new Response(null, { status: 502 })
            return Response.json(payment)
        }
        assert.equal(path, '/v3/refunds/partial')
        return Response.json({ id: 'partial', status: 'succeeded', payment_id: payment.id, amount: { value: '0.25', currency: 'RUB' } })
    })
    const intake = new BillingPaymentIntake(ledger, provider)
    await intake.openPurchase(order)
    assert.equal((await intake.reconcilePending())[0].status, 'rejected')
    assert.equal(await ledger.balance(order.accountId), 0)
    unavailable = false
    const restarted = new BillingPaymentIntake(ledger, provider)
    assert.deepEqual(await restarted.reconcilePending(), [{ status: 'fulfilled', value: 'fulfilled' }])
    assert.equal(await intake.reconcile(payment.id), 'duplicate')
    assert.equal(await ledger.balance(order.accountId), 12)
    for (const worker of [intake, restarted]) assert.equal((await worker.reconcileRefund('partial')).status, 'review')
    assert.equal((await ledger.pendingRefunds(order.id)).length, 1)
    assert.deepEqual(await ledger.approveReportedRefund(order.id, 25), { status: 'reversed', credits: 3 })
    assert.equal(await ledger.balance(order.accountId), 9)
}

const gateway = {
    account_id: '123', test: true, status: 'enabled', payout_balance: { currency: 'RUB' }, payout_methods: ['bank_card', 'yoo_money'],
}
const credentials = { agentId: gateway.account_id, secretKey: 'fixture', mode: 'test' as const }
const destination = { currency: 'RUB', recipient: '4100116074720387', route: 'RU-RU-wallet' }
const settled = {
    id: 'reference', test: true, status: 'succeeded', metadata: { transfer_id: 'original' }, amount: { value: '1.00', currency: 'RUB' },
}

async function verifyGatewayChecks() {
    for (const patch of [{ account_id: '456' }, { test: false }, { status: 'disabled' }, { payout_balance: { currency: 'USD' } }]) {
        await assert.rejects(yooKassaPayouts(credentials, async () => Response.json({ ...gateway, ...patch })), /gateway/)
    }
    let reply: () => Response = () => assert.fail('Unexpected payment request')
    const provider = await yooKassaPayouts(credentials, async (url, init) => {
        if (String(url).endsWith('/me')) return Response.json(gateway)
        assert.equal(init?.method, 'GET')
        assert(String(url).endsWith('/payouts/reference') || String(url).includes('/payouts/search?'))
        return reply()
    })
    const input: OperatorTransfer = { ...destination, id: 'original', managerId: 'fixture', provider: provider.id, minorUnits: '100' }
    const signal = AbortSignal.timeout(5000)
    for (const [route, valid, invalid, minimum] of [
        ['RU-RU-wallet', destination.recipient, '123', 100n],
        ['RU-RU-card', 'fixtureToken.SC.001.202106', '1234567890123456', 500n],
    ] as const) {
        const method = provider.routes!.find(r => route.endsWith(r.method))!
        assert(!method.accepts(invalid))
        assert(!method.accepts(valid, minimum - 1n))
        assert(method.accepts(valid, minimum))
        assert(method.accepts(valid, 50_000_000n))
        assert(!method.accepts(valid, 50_000_001n))
    }
    await assert.rejects(provider.transfer({ ...input, provider: 'other' }, signal), /Unsupported/)
    for (const data of [{ items: [] }, { items: [settled, settled] }, { items: [settled], next_cursor: 'more' }]) {
        reply = () => Response.json(data)
        await assert.rejects(provider.transfer({ ...input, reservedAt: new Date(0) }, signal), /manual reconciliation/)
    }
    for (const patch of [{ test: false }, { metadata: { transfer_id: 'other' } }, { id: 'other' },
        { amount: { value: '1.01', currency: 'RUB' } }, { status: 'unknown' }]) {
        reply = () => Response.json({ ...settled, ...patch })
        await assert.rejects(provider.transfer({ ...input, providerReference: settled.id }, signal), /Unverified/)
    }
    const card = { ...input, route: 'RU-RU-card', recipient: 'fixtureToken.SC.001.202106', minorUnits: '500',
        reservedAt: new Date(0), providerReference: settled.id }
    const cardResult = { ...settled, amount: { value: '5.00', currency: 'RUB' } }
    reply = () => Response.json({ ...cardResult, status: 'pending' })
    for (let poll = 0; poll < 3; poll++) {
        assert.deepEqual(await provider.transfer(card, signal), { status: 'pending', reference: settled.id })
    }
    reply = () => Response.json({ ...cardResult, status: 'canceled', cancellation_details: { reason: 'invalid_token' } })
    assert.deepEqual(await provider.transfer(card, signal), { status: 'rejected' })
    reply = () => Response.json({ items: [settled] })
    assert.deepEqual(await provider.transfer(input, signal), { status: 'paid', reference: settled.id })
}

export async function verifyPayoutRecovery(store: OperatorStatements) {
    await verifyGatewayChecks()
    const manager = 'recovery'
    const keys = new Set<string>()
    let reply = () => new Response(null, { status: 429 })
    let originalBody: string | undefined
    const request: typeof fetch = async (url, init) => {
        if (String(url).endsWith('/me')) return Response.json(gateway)
        assert.equal(init?.method, 'POST')
        const key = new Headers(init.headers).get('Idempotence-Key')
        assert(key)
        keys.add(key)
        originalBody ??= String(init.body)
        assert.equal(init.body, originalBody)
        assert.equal(JSON.parse(originalBody).metadata.transfer_id, key)
        return reply()
    }
    const provider = await yooKassaPayouts(credentials, request)
    const worker = new OperatorAutoPayout(store, provider)
    await store.closePeriod({
        id: 'recovery', startsAt: new Date(0), endsAt: new Date(1000), currency: 'RUB', operatorSharePercent: 100,
        minimumPayoutMinorUnits: 100, netMinorUnits: '100', poolMinorUnits: '100', undistributedMinorUnits: '0',
        revenue: [], rates: [], allocations: [{ operatorManagerId: manager, minorUnits: '100' }],
    })
    await store.approve('recovery', manager)
    await store.setPreference(manager, { ...destination, provider: provider.id, method: 'automatic', capMinorUnits: 100 })
    for (const status of [429, 500, 502, 400]) {
        reply = () => new Response('private recipient details', { status })
        await assert.rejects(worker.processApproved(manager, 'RUB'), new Error('YooKassa payout HTTP ' + status))
        assert.equal((await store.listForOperator(manager))[0].state, 'processing')
        assert.equal(await store.recordManualPayout(manager, 'RUB', 'duplicate', '100'), undefined)
    }
    reply = () => new Response('{')
    await assert.rejects(worker.processApproved(manager, 'RUB'), SyntaxError)
    const replacement = await yooKassaPayouts({ ...credentials, agentId: '456' }, async () => Response.json({ ...gateway, account_id: '456' }))
    await assert.rejects(new OperatorAutoPayout(store, replacement).processApproved(manager, 'RUB'), /original provider/)

    // Hold the first response until both workers have submitted the same durable reservation.
    let release!: () => void
    const ready = new Promise<void>(resolve => { release = resolve })
    let attempts = 0
    const concurrent: typeof fetch = async (url, init) => {
        const response = await request(url, init)
        if (init?.method === 'POST') {
            if (++attempts === 2) release()
            await Promise.race([ready, delay(5000, undefined, { ref: false }).then(() => assert.fail('Second worker never submitted'))])
        }
        return response
    }
    reply = () => Response.json({ ...settled, metadata: { transfer_id: [...keys][0] } })
    const workers = await Promise.all([credentials, { ...credentials, secretKey: 'rotated' }].map(async auth =>
        new OperatorAutoPayout(store, await yooKassaPayouts(auth, concurrent))))
    assert.deepEqual(await Promise.all(workers.map(w => w.processApproved(manager, 'RUB'))), ['paid', 'paid'])
    assert.equal(keys.size, 1)
    assert.equal((await store.listForOperator(manager))[0].payoutReference, settled.id)
    assert.equal(await worker.processApproved(manager, 'RUB'), 'unavailable')
}
