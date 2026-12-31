export interface CurrencyNetRevenue {
    currency: string
    /** Fulfilled receipts less verified refunds and fees, in source minor units. */
    netMinorUnits: bigint
}

export interface SettlementRate {
    /** One source minor unit converts to numerator / denominator settlement minor units. */
    numerator: bigint
    denominator: bigint
}

export interface OperatorServedCredits {
    nodeId: string
    operatorManagerId: string | null
    credits: number
}

export function allocateOperatorRevenue(input: {
    currency: string
    operatorSharePercent: number
    revenue: readonly CurrencyNetRevenue[]
    rates: ReadonlyMap<string, SettlementRate>
    served: readonly OperatorServedCredits[]
}) {
    const { operatorSharePercent } = input
    if (!Number.isInteger(operatorSharePercent) || operatorSharePercent < 0 || operatorSharePercent > 100) {
        throw new RangeError('Operator share must be an integer from 0 to 100')
    }
    const byCurrency = new Map<string, bigint>()
    for (const { currency, netMinorUnits } of input.revenue) {
        byCurrency.set(currency, (byCurrency.get(currency) ?? 0n) + netMinorUnits)
    }

    let netMinorUnits = 0n
    for (const [currency, amount] of byCurrency) {
        if (amount === 0n) continue
        if (currency === input.currency) {
            netMinorUnits += amount
            continue
        }
        const rate = input.rates.get(currency)
        if (!rate || rate.numerator <= 0n || rate.denominator <= 0n) {
            throw new RangeError(`Missing or invalid settlement rate for ${currency}`)
        }
        const scaled = amount * rate.numerator
        const quotient = scaled / rate.denominator
        netMinorUnits += quotient - (scaled % rate.denominator < 0n ? 1n : 0n)
    }
    const grossPool = netMinorUnits > 0n ? netMinorUnits * BigInt(operatorSharePercent) / 100n : 0n
    const served = new Map<string, { nodeId: string; operatorManagerId: string | null; weight: bigint }>()
    for (const { nodeId, operatorManagerId, credits } of input.served) {
        if (!nodeId || !Number.isSafeInteger(credits) || credits < 0) throw new RangeError('Invalid served credit total')
        if (!credits) continue
        const key = JSON.stringify([nodeId, operatorManagerId])
        served.set(key, { nodeId, operatorManagerId, weight: (served.get(key)?.weight ?? 0n) + BigInt(credits) })
    }

    const total = [...served.values()].reduce((sum, item) => sum + item.weight, 0n)
    if (!total) return { netMinorUnits, poolMinorUnits: grossPool, undistributedMinorUnits: grossPool, allocations: [] }
    const fractions = [...served.entries()].map(([key, { nodeId, operatorManagerId, weight }]) => ({
        key, nodeId, operatorManagerId,
        minorUnits: grossPool * weight / total,
        remainder: grossPool * weight % total,
    })).sort((a, b) => a.remainder === b.remainder ? (a.key < b.key ? -1 : 1) : a.remainder > b.remainder ? -1 : 1)
    let remainder = grossPool - fractions.reduce((sum, item) => sum + item.minorUnits, 0n)
    for (const item of fractions) {
        if (remainder === 0n) break
        item.minorUnits++
        remainder--
    }
    return {
        netMinorUnits,
        poolMinorUnits: grossPool,
        undistributedMinorUnits: fractions.filter(item => !item.operatorManagerId).reduce((sum, item) => sum + item.minorUnits, 0n),
        allocations: fractions.map(({ nodeId, operatorManagerId, minorUnits }) => ({ nodeId, operatorManagerId, minorUnits })),
    }
}

export function operatorPeriodFor(date: Date, schedule: 'monthly' | 'twice-monthly' | 'weekly') {
    if (!Number.isFinite(date.getTime())) throw new RangeError('Invalid settlement date')
    const startsAt = new Date(date)
    startsAt.setUTCHours(0, 0, 0, 0)
    if (schedule === 'weekly') {
        startsAt.setUTCDate(startsAt.getUTCDate() - (startsAt.getUTCDay() + 6) % 7)
        const endsAt = new Date(startsAt)
        endsAt.setUTCDate(endsAt.getUTCDate() + 7)
        return { startsAt, endsAt }
    }
    startsAt.setUTCDate(schedule === 'twice-monthly' && startsAt.getUTCDate() >= 16 ? 16 : 1)
    const endsAt = new Date(startsAt)
    if (schedule === 'twice-monthly' && startsAt.getUTCDate() === 1) endsAt.setUTCDate(16)
    else endsAt.setUTCMonth(endsAt.getUTCMonth() + 1, 1)
    return { startsAt, endsAt }
}
