import mongoose from 'mongoose'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { MongoOperatorStatements } from '../repos/operator-statements'

it('finds an exact draft outside the most recent 24 periods for approval', async () => {
    const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
    try {
        await mongoose.connect(mongo.getUri('statement-history'))
        const store = new MongoOperatorStatements(mongoose.connection)
        for (let month = 0; month < 25; month++) {
            const startsAt = new Date(Date.UTC(2024, month, 1))
            await store.closePeriod({
                id: startsAt.toISOString().slice(0, 10), startsAt, endsAt: new Date(Date.UTC(2024, month + 1, 1)),
                currency: 'RUB', operatorSharePercent: 30, minimumPayoutMinorUnits: 100,
                netMinorUnits: '1000', poolMinorUnits: '300', undistributedMinorUnits: '0',
                rates: [], revenue: [], allocations: [{ operatorManagerId: 'owner', minorUnits: '300' }],
            })
        }
        const oldest = '2024-01-01'
        expect(await store.listForOperator('owner')).toHaveLength(24)
        expect(await store.listForOperator('other', oldest)).toEqual([])
        expect(await store.listForOperator('owner', oldest)).toMatchObject([{ periodId: oldest, state: 'draft' }])
        expect(await store.approve(oldest, 'owner')).toBe(true)
        expect(await store.approve(oldest, 'owner')).toBe(false)
    } finally {
        await mongoose.disconnect()
        await mongo.stop()
    }
}, 60_000)
