import { allocateOperatorRevenue, operatorPeriodFor } from '../operator-settlement'
import { operatorSettlementSchema } from '../../middleware/node-federation-middleware'

it('uses the approved configurable defaults', () => {
    expect(operatorSettlementSchema.parse(undefined)).toEqual({
        managedSessions: {}, automaticPayouts: false, applicationsOpen: false, operatorSharePercent: 30, payoutPeriod: 'monthly', settlementCurrency: 'RUB', minimumPayoutMinorUnits: 100_000,
    })
    expect(operatorSettlementSchema.parse({ settlementCurrency: 'USD' }).minimumPayoutMinorUnits).toBe(1000)
    expect(operatorSettlementSchema.safeParse({ settlementCurrency: 'EUR' }).success).toBe(false)
})

it('converts period net amounts and splits every pool unit by credits served', () => {
    const input = {
        currency: 'RUB', operatorSharePercent: 30,
        revenue: [{ currency: 'XTR', netMinorUnits: 21n }, { currency: 'RUB', netMinorUnits: 2n }],
        rates: new Map([['XTR', { numerator: 7n, denominator: 2n }]]),
        served: [
            { nodeId: 'n2', operatorManagerId: 'second', credits: 1 },
            { nodeId: 'n1', operatorManagerId: 'first', credits: 1 },
            { nodeId: 'unassigned', operatorManagerId: null, credits: 1 },
        ],
    }
    expect(allocateOperatorRevenue(input)).toMatchObject({
        netMinorUnits: 75n, poolMinorUnits: 22n, undistributedMinorUnits: 7n,
        allocations: [
            { nodeId: 'n1', minorUnits: 8n },
            { nodeId: 'n2', minorUnits: 7n },
            { nodeId: 'unassigned', minorUnits: 7n },
        ],
    })
    expect(() => allocateOperatorRevenue({ ...input, rates: new Map() })).toThrow('XTR')
})

it('aligns closed payout windows to UTC calendar boundaries', () => {
    const day = new Date('2026-12-31T23:59:59Z')
    expect(operatorPeriodFor(day, 'monthly')).toEqual({ startsAt: new Date('2026-12-01'), endsAt: new Date('2027-01-01') })
    expect(operatorPeriodFor(day, 'twice-monthly')).toEqual({ startsAt: new Date('2026-12-16'), endsAt: new Date('2027-01-01') })
    expect(operatorPeriodFor(day, 'weekly')).toEqual({ startsAt: new Date('2026-12-28'), endsAt: new Date('2027-01-04') })
})
