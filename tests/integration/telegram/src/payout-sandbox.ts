import 'reflect-metadata'
import { yooKassaPayouts } from '@cmd-hub/sales-report-demo'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import type { OperatorTransfer } from '@cmd-hub/common'
import { configurePayouts, OperatorAutoPayout, operatorSettlementSchema } from '@cmd-hub/core'
import { MongoOperatorStatements, MongooseStorageConnection } from '@cmd-hub/storage-mongo'

async function verify(connection: MongooseStorageConnection) {
    const credentials = {
        agentId: process.env.YOOKASSA_PAYOUT_AGENT_ID ?? '',
        secretKey: process.env.YOOKASSA_PAYOUT_SECRET_KEY ?? '',
        mode: 'test' as const,
    }
    const submissions = new Map<string, string>()
    let loseResponse = true
    let polls = 0
    let delaySettlement = true
    const observed: typeof fetch = async (url, init) => {
        const response = await fetch(url, init)
        if (init?.method === 'POST' && response.ok) {
            const key = new Headers(init.headers).get('Idempotence-Key')!
            const data = await response.clone().json()
            const { id, test } = data
            assert(test === true && key && id)
            assert(!submissions.has(key) || submissions.get(key) === id)
            submissions.set(key, id)
            if (loseResponse) {
                loseResponse = false
                throw new Error('Simulated lost payout response')
            }
            // The test gateway may settle synchronously. Defer observing that result until a real GET.
            if (delaySettlement) {
                delaySettlement = false
                return Response.json({ ...data, status: 'pending' })
            }
        } else if (String(url).includes('/payouts/')) polls++
        return response
    }
    let failSettlement = true
    class FaultInjectingStore extends MongoOperatorStatements {
        override async finishTransfer(...args: Parameters<MongoOperatorStatements['finishTransfer']>) {
            if (failSettlement && args[1].status === 'paid') {
                failSettlement = false
                throw new Error('Simulated settlement write failure')
            }
            await super.finishTransfer(...args)
        }
    }
    async function restart() {
        const gateway = await yooKassaPayouts(credentials, observed)
        const provider = configurePayouts(gateway, operatorSettlementSchema.parse({
            automaticPayouts: true, settlementCurrency: 'RUB',
            payoutPolicy: { provider: gateway.id, senderCountry: 'RU', recipients: { RU: ['wallet', 'card'] }, opaqueOnly: false },
        }))
        const store = new FaultInjectingStore(connection.connection)
        return { store, provider, payouts: new OperatorAutoPayout(store, provider) }
    }
    let { store, provider, payouts } = await restart()
    const cases = [
        { manager: 'success', recipient: '4100116074720387', method: 'wallet', amount: 101 },
        { manager: 'cancel', recipient: '410011806060766', method: 'wallet', amount: 101 },
    ]
    const token = process.env.YOOKASSA_TEST_PAYOUT_TOKEN
    if (token) cases.push({ manager: 'card', recipient: token, method: 'card', amount: 500 })
    const total = String(cases.reduce((sum, item) => sum + item.amount, 0))
    await store.closePeriod({
        id: 'sandbox', startsAt: new Date(0), endsAt: new Date(1000), currency: 'RUB',
        operatorSharePercent: 100, minimumPayoutMinorUnits: 100, netMinorUnits: total, poolMinorUnits: total,
        undistributedMinorUnits: '0', rates: [], revenue: [],
        allocations: cases.map(({ manager, amount }) => ({ operatorManagerId: manager, minorUnits: String(amount) })),
    })
    let reserved: OperatorTransfer | undefined
    for (const { manager, recipient, amount, method } of cases) {
        const preference = { currency: 'RUB', provider: provider.id, method: 'automatic' as const, recipient, route: 'RU-RU-' + method }
        await store.setPreference(manager, { ...preference, capMinorUnits: amount })
        assert.equal(await payouts.processApproved(manager, 'RUB'), 'unavailable')
        await store.approve('sandbox', manager)
        await store.setPreference(manager, { ...preference, capMinorUnits: amount - 1 })
        assert.equal(await payouts.processApproved(manager, 'RUB'), 'unavailable')
        await store.setPreference(manager, { ...preference, capMinorUnits: amount })
        assert.equal(await payouts.processApproved(manager, 'USD'), 'unavailable')
        if (manager === 'success') {
            await assert.rejects(payouts.processApproved(manager, 'RUB'), /Simulated lost payout response/)
            assert.equal(await store.recordManualPayout(manager, 'RUB', 'duplicate', '101'), undefined)
            ;({ store, payouts } = await restart())
            reserved = await store.reserveTransfer(manager, 'RUB', provider.id)
        }
        let status = await payouts.processApproved(manager, 'RUB')
        if (status === 'pending') {
            assert((await store.reserveTransfer(manager, 'RUB', provider.id))?.providerReference)
            ;({ store, payouts } = await restart())
        }
        for (let n = 1; status === 'pending' && n <= 8; n++) {
            await delay(n * 1000)
            try {
                status = await payouts.processApproved(manager, 'RUB')
            } catch (error) {
                if (!(error instanceof Error && error.message === 'Simulated settlement write failure')) throw error
                assert.equal((await store.listForOperator(manager))[0].state, 'processing')
                assert.equal(await store.recordManualPayout(manager, 'RUB', 'duplicate', String(amount)), undefined)
                ;({ store, payouts } = await restart())
            }
        }
        assert.equal(status, manager === 'cancel' ? 'rejected' : 'paid')
        console.log(manager, status)
        assert.equal((await store.listForOperator(manager))[0].state, manager === 'cancel' ? 'approved' : 'paid')
        if (manager === 'cancel') assert.equal((await store.getPreference(manager, 'RUB'))?.method, 'manual')
        assert.equal(await payouts.processApproved(manager, 'RUB'), 'unavailable')
    }
    assert.equal(submissions.size, cases.length)
    assert.equal(new Set(submissions.values()).size, cases.length)
    assert(reserved)
    // The metadata search index can lag the payout response.
    for (let attempt = 0; ; attempt++) {
        try {
            const recovered = await provider.transfer({ ...reserved, reservedAt: new Date(0) }, AbortSignal.timeout(20_000))
            assert(recovered.status !== 'rejected' && recovered.reference === submissions.get(reserved.id))
            break
        } catch (error) {
            if (attempt === 5 || !(error instanceof Error && error.message === 'Payout requires manual reconciliation')) throw error
            await delay(5000)
        }
    }
    assert(!failSettlement)
    assert(polls >= 3)
    console.log(`YooKassa sandbox passed with ${cases.length} distinct payouts and ${polls} lookups`)
}

async function main() {
    const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
    const connection = new MongooseStorageConnection(mongo.getUri())
    try {
        await connection.connect()
        await verify(connection)
    } finally {
        await connection.disconnect()
        await mongo.stop()
    }
}

void main().catch(error => {
    console.error('Payout sandbox failed', error instanceof Error ? error.message : 'unknown error')
    process.exitCode = 1
})
