import type { BillingLedger, OperatorPeriod, OperatorStatements } from '@cmd-hub/common'
import { allocateOperatorRevenue, operatorPeriodFor, type SettlementRate } from './operator-settlement'
import type { operatorSettlementSchema } from '../middleware/node-federation-middleware'
import type { z } from 'zod'

export class OperatorStatementsService {
    constructor(
        private readonly ledger: BillingLedger,
        readonly store: OperatorStatements,
        private readonly settings: z.output<typeof operatorSettlementSchema>,
    ) {}

    async preview(day: Date, rates: ReadonlyMap<string, SettlementRate>, fees: ReadonlyMap<string, bigint>): Promise<OperatorPeriod> {
        const { startsAt, endsAt } = operatorPeriodFor(day, this.settings.payoutPeriod)
        if (endsAt.getTime() > Date.now()) throw new Error('The settlement period is still open')
        const [recordedRevenue, served] = await Promise.all([
            this.ledger.periodRevenue(startsAt, endsAt),
            this.ledger.servedCredits(startsAt, endsAt),
        ])
        const recorded = new Map(recordedRevenue.map(item => [item.currency, BigInt(item.netMinorUnits)]))
        for (const currency of recorded.keys()) {
            if (!fees.has(currency)) throw new RangeError(`Enter verified provider fees for ${currency}, including zero when applicable`)
        }
        const sources = [...new Set([...recorded.keys(), ...fees.keys()])].sort()
        const revenue = sources.map(currency => ({
            currency, netMinorUnits: (recorded.get(currency) ?? 0n) - (fees.get(currency) ?? 0n),
        }))
        const result = allocateOperatorRevenue({
            currency: this.settings.settlementCurrency, operatorSharePercent: this.settings.operatorSharePercent,
            revenue, rates, served,
        })
        const totals = new Map<string, bigint>()
        for (const { operatorManagerId, minorUnits } of result.allocations) {
            if (operatorManagerId && minorUnits) totals.set(operatorManagerId, (totals.get(operatorManagerId) ?? 0n) + minorUnits)
        }
        return {
            id: startsAt.toISOString().slice(0, 10), startsAt, endsAt,
            currency: this.settings.settlementCurrency, operatorSharePercent: this.settings.operatorSharePercent,
            minimumPayoutMinorUnits: this.settings.minimumPayoutMinorUnits,
            netMinorUnits: result.netMinorUnits.toString(), poolMinorUnits: result.poolMinorUnits.toString(),
            undistributedMinorUnits: result.undistributedMinorUnits.toString(),
            rates: [...rates].sort(([a], [b]) => a.localeCompare(b)).map(([currency, rate]) => ({
                currency, numerator: rate.numerator.toString(), denominator: rate.denominator.toString(),
            })),
            revenue: revenue.map(item => ({
                currency: item.currency, netMinorUnits: item.netMinorUnits.toString(),
                feesMinorUnits: (fees.get(item.currency) ?? 0n).toString(),
            })),
            allocations: [...totals].sort(([a], [b]) => a.localeCompare(b)).map(([operatorManagerId, amount]) => ({
                operatorManagerId, minorUnits: amount.toString(),
            })),
        }
    }
}
