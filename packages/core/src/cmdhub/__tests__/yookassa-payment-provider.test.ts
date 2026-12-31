import { YooKassaPaymentProvider } from '../yookassa-payment-provider'

it('creates an idempotent checkout and independently reads confirmed payment details', async () => {
    const request = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
    request
        .mockResolvedValueOnce(Response.json({ id: 'payment', confirmation: { confirmation_url: 'https://example.test/checkout' } }))
        .mockResolvedValueOnce(Response.json({ id: 'payment', status: 'pending', paid: false }))
        .mockResolvedValueOnce(Response.json({
            id: 'payment', status: 'succeeded', paid: true,
            amount: { value: '12.03', currency: 'RUB' }, metadata: { order_id: 'order' },
        }))
    const provider = new YooKassaPaymentProvider('fixture-shop', 'fixture-key', 'https://example.test/return', request)
    const order = { id: 'order', accountId: 'owner', provider: provider.id, amount: { units: 1203, currency: 'RUB' }, credits: 5 }
    await expect(provider.createPayment(order)).resolves.toMatchObject({ paymentId: 'payment' })
    const [, params] = request.mock.calls[0]
    expect((params?.headers as Headers).get('Idempotence-Key')).toBe('order')
    expect(JSON.parse(String(params?.body))).toMatchObject({
        amount: { value: '12.03', currency: 'RUB' }, metadata: { order_id: 'order' }, capture: true,
    })
    await expect(provider.confirm('payment')).resolves.toBeUndefined()
    await expect(provider.confirm('payment')).resolves.toEqual({
        provider: provider.id, paymentId: 'payment', orderId: 'order', amount: order.amount,
    })
    expect(request.mock.calls[2][0]).toBe('https://api.yookassa.ru/v3/payments/payment')
})

it('verifies a full refund against the original provider payment', async () => {
    const request = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
    const payment = {
        id: 'payment', status: 'succeeded', paid: true,
        amount: { value: '12.03', currency: 'RUB' }, metadata: { order_id: 'order' },
    }
    const refund = { id: 'refund', status: 'succeeded', payment_id: 'payment', amount: payment.amount }
    request.mockResolvedValueOnce(Response.json(refund))
        .mockResolvedValueOnce(Response.json(payment))
        .mockResolvedValueOnce(Response.json({ ...refund, amount: { ...refund.amount, value: '1.00' } }))
        .mockResolvedValueOnce(Response.json(payment))
    const provider = new YooKassaPaymentProvider('fixture-shop', 'fixture-key', 'https://example.test/return', request)
    await expect(provider.confirmRefund('refund')).resolves.toEqual({
        provider: provider.id, paymentId: 'payment', orderId: 'order', amount: { units: 1203, currency: 'RUB' },
    })
    await expect(provider.confirmRefund('refund')).resolves.toBeUndefined()
    expect(request.mock.calls[0][0]).toBe('https://api.yookassa.ru/v3/refunds/refund')
    expect(request.mock.calls[1][0]).toBe('https://api.yookassa.ru/v3/payments/payment')
})
