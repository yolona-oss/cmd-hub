import type { OperatorPayoutRoute, OperatorTransferProvider } from '@cmd-hub/common'
import { payoutRouteId } from '@cmd-hub/core'
import { z } from 'zod'

const domestic = { senderCountry: 'RU', recipientCountry: 'RU', currency: 'RUB' }
const routes: OperatorPayoutRoute[] = [
    {
        ...domestic, method: 'card', opaque: true,
        accepts: (token, amount) => /^[\w-]{8,}\.SC\.[\w.-]+$/.test(token) &&
            (amount === undefined || (amount >= 500n && amount <= 50_000_000n)),
    },
    {
        ...domestic, method: 'wallet', opaque: false,
        accepts: (wallet, amount) => /^41001\d{7,11}$/.test(wallet) &&
            (amount === undefined || (amount >= 100n && amount <= 50_000_000n)),
    },
]

const payout = z.object({
    id: z.string().regex(/^[\w-]{1,120}$/),
    test: z.boolean(),
    metadata: z.object({ transfer_id: z.string() }),
    amount: z.object({ value: z.string(), currency: z.literal('RUB') }),
    status: z.enum(['pending', 'succeeded', 'canceled']),
})

/** Construct in the host, keeping credentials outside hub configuration and storage. */
export async function yooKassaPayouts(
    credentials: { agentId: string; secretKey: string; mode: 'test' | 'live' },
    request = fetch,
): Promise<OperatorTransferProvider> {
    const { agentId, secretKey, mode } = credentials
    if (!/^\d+$/.test(agentId) || !secretKey || !['test', 'live'].includes(mode)) throw new Error('Invalid payout credentials or mode')
    const authorization = 'Basic ' + Buffer.from(agentId + ':' + secretKey).toString('base64')
    async function api(path: string, signal: AbortSignal, create?: { key: string; data: object }): Promise<unknown> {
        const response = await request('https://api.yookassa.ru/v3/' + path, {
            method: create ? 'POST' : 'GET', signal, redirect: 'error',
            headers: { authorization, ...(create && { 'Content-Type': 'application/json', 'Idempotence-Key': create.key }) },
            body: create && JSON.stringify(create.data),
        })
        if (!response.ok) throw new Error(`YooKassa payout HTTP ${response.status}`)
        return response.json()
    }
    const test = mode === 'test'
    const gateway = z.object({
        account_id: z.literal(agentId), test: z.literal(test), status: z.literal('enabled'),
        payout_methods: z.array(z.string()), payout_balance: z.object({ currency: z.literal('RUB') }),
    }).safeParse(await api('me', AbortSignal.timeout(20_000)))
    if (!gateway.success) throw new Error('Payout gateway identity, mode, currency or status mismatch')
    const enabled = routes.filter(r => gateway.data.payout_methods.includes(r.method === 'card' ? 'bank_card' : 'yoo_money'))
    const id = `yookassa-${mode}-${agentId}`
    return {
        id, currencies: ['RUB'], routes: enabled,
        async transfer(input, signal) {
            const route = enabled.find(r => payoutRouteId(r) === input.route)
            const amount = BigInt(input.minorUnits)
            if (input.provider !== id || input.currency !== 'RUB' || !route?.accepts(input.recipient, amount)) {
                throw new Error('Unsupported payout destination or amount')
            }
            const value = `${amount / 100n}.${String(amount % 100n).padStart(2, '0')}`
            const age = Date.now() - (input.reservedAt?.getTime() ?? NaN)
            let result: unknown
            if (input.providerReference) {
                if (!/^[\w-]{1,120}$/.test(input.providerReference)) throw new Error('Invalid payout reference')
                result = await api('payouts/' + input.providerReference, signal)
            } else if (age >= 0 && age < 23 * 3_600_000) {
                // Leave a margin inside the gateway's 24-hour idempotency window.
                const destination = route.method === 'card' ? { payout_token: input.recipient }
                    : { payout_destination_data: { type: 'yoo_money', account_number: input.recipient } }
                result = await api('payouts', signal, { key: input.id, data: {
                    ...destination, amount: { value, currency: 'RUB' },
                    description: 'Operator payout ' + input.id, metadata: { transfer_id: input.id },
                } })
            } else {
                const query = new URLSearchParams({ 'metadata[transfer_id]': input.id })
                const found = z.object({ items: z.array(z.unknown()).length(1), next_cursor: z.null().optional() })
                    .safeParse(await api('payouts/search?' + query, signal))
                if (!found.success) throw new Error('Payout requires manual reconciliation')
                result = found.data.items[0]
            }
            const parsed = payout.safeParse(result)
            if (!parsed.success || parsed.data.test !== test || parsed.data.metadata.transfer_id !== input.id ||
                parsed.data.amount.value !== value || (input.providerReference && parsed.data.id !== input.providerReference)) {
                throw new Error('Unverified payout response')
            }
            const { status, id: reference } = parsed.data
            if (status === 'canceled') return { status: 'rejected' }
            return { status: status === 'succeeded' ? 'paid' : 'pending', reference }
        },
    }
}
