import type { OperatorStatements, OperatorTransferProvider } from '@cmd-hub/common'
import { operatorSettlementSchema } from '../../middleware/node-federation-middleware'
import { acceptsRecipient, configurePayouts, OperatorAutoPayout } from '../operator-auto-payout'

const token = { senderCountry: 'DE', recipientCountry: 'FR', currency: 'EUR', method: 'account', opaque: true,
    accepts: (value: string) => value.startsWith('acct_') }
const provider: OperatorTransferProvider = {
    id: 'fixture', currencies: ['EUR', 'USD'], transfer: jest.fn(),
    routes: [token, { ...token, method: 'email', opaque: false }, { ...token, recipientCountry: 'US', currency: 'USD' }],
}
const policy = { provider: provider.id, senderCountry: 'DE', recipients: { FR: ['account', 'email'] } }
function settings(payoutPolicy: unknown = policy, settlementCurrency = 'EUR') {
    return operatorSettlementSchema.parse({ settlementCurrency, minimumPayoutMinorUnits: 1, payoutPolicy })
}

it('limits the selected service by country pair, currency, privacy and method', () => {
    const active = configurePayouts(provider, settings())
    expect(active.currencies).toEqual(['EUR'])
    expect(active.routes).toEqual([token])
    expect(acceptsRecipient(active, 'EUR', 'DE-FR-account', 'acct_test')).toBe(true)
    expect(acceptsRecipient(active, 'EUR', 'DE-FR-account', 'invalid')).toBe(false)
    expect(acceptsRecipient(active, 'EUR', 'DE-FR-email', 'acct_test')).toBe(false)
    expect(acceptsRecipient(active, 'USD', 'DE-US-account', 'acct_test')).toBe(false)
    expect(configurePayouts(provider, settings({ ...policy, opaqueOnly: false })).routes).toHaveLength(2)
    expect(configurePayouts(provider, settings({ ...policy, recipients: { US: ['account'] } }, 'USD')).routes).toHaveLength(1)
    expect(() => configurePayouts(provider, settings(policy, 'RUB'))).toThrow('currency')
    for (const change of [{ provider: 'another' }, { senderCountry: 'GB' }, { recipients: { FR: ['email'] } },
        { recipients: { US: ['account'] } }, { recipients: { FR: ['unknown'] } }, { recipients: {} }]) {
        expect(() => configurePayouts(provider, settings({ ...policy, ...change }))).toThrow()
    }
    expect(() => configurePayouts(provider, operatorSettlementSchema.parse({ settlementCurrency: 'USD' }))).toThrow('policy')
})

it('checks reservations, binds a pending reference and finishes the same transfer', async () => {
    const input = { id: 'id', provider: provider.id, managerId: 'owner', recipient: 'acct_one', minorUnits: '50', currency: 'EUR' }
    const store = {
        reserveTransfer: jest.fn().mockResolvedValueOnce({ ...input, route: 'DE-FR-email' })
            .mockResolvedValueOnce({ ...input, route: 'DE-FR-account' })
            .mockResolvedValue({ ...input, route: 'DE-FR-account', providerReference: 'ref' }),
        rememberTransferReference: jest.fn(), finishTransfer: jest.fn(),
        automaticCandidates: jest.fn().mockResolvedValue([input]),
    }
    const transfer = jest.fn().mockResolvedValueOnce({ status: 'pending', reference: 'ref' })
        .mockResolvedValue({ status: 'paid', reference: 'ref' })
    const payouts = new OperatorAutoPayout(store as unknown as OperatorStatements, configurePayouts({ ...provider, transfer }, settings()))
    expect(await payouts.processApproved('owner', 'USD')).toBe('unavailable')
    expect(await payouts.processApproved('owner', 'EUR')).toBe('unavailable')
    expect(transfer).not.toHaveBeenCalled()
    await payouts.processPending()
    expect(store.rememberTransferReference).toHaveBeenCalledWith('id', 'ref')
    expect(store.finishTransfer).not.toHaveBeenCalled()
    await payouts.processPending()
    expect(store.finishTransfer).toHaveBeenCalledWith('id', { status: 'paid', reference: 'ref' })
})
