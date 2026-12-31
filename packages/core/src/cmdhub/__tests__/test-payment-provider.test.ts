import { TestPaymentProvider } from '../test-payment-provider'

it('replays a simulated purchase only after the payment is marked paid', async () => {
    const provider = new TestPaymentProvider()
    const order = { id: 'one', accountId: 'owner', provider: 'test', amount: { units: 200, currency: 'XTS' }, credits: 3 }
    const { paymentId } = await provider.createPayment(order)
    await expect(provider.createPayment(order)).resolves.toEqual({ paymentId })
    await expect(provider.createPayment({ ...order, credits: 4 })).rejects.toThrow('different terms')
    await expect(provider.confirm(paymentId)).resolves.toBeUndefined()
    provider.markPaid(paymentId)
    await expect(provider.confirm(paymentId)).resolves.toEqual({
        paymentId, orderId: order.id, provider: order.provider, amount: order.amount,
    })
})
