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

const paid = {
    id: 'payment', status: 'succeeded', paid: true,
    amount: { value: '12.03', currency: 'RUB' }, metadata: { order_id: 'order' },
}

function fixture(...responses: unknown[]) {
    const request = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
    for (const data of responses) request.mockResolvedValueOnce(data instanceof Response ? data : Response.json(data))
    return new YooKassaPaymentProvider('fixture-shop', 'fixture-key', 'https://example.test/return', request)
}

it.each([
    { id: 'other' }, { metadata: {} }, { metadata: { order_id: 123 } }, { paid: false },
    { status: 'canceled', paid: true }, { status: 'waiting_for_capture' },
    ...['0.00', '1.001', '-5.00', '90071992547409.92', 12.03].map(value => ({ amount: { currency: 'RUB', value } })),
    { amount: { currency: 'EUR', value: '12.03' } },
])('leaves unverified provider data pending for %j', async patch => {
    await expect(fixture({ ...paid, ...patch }).inspectPayment('payment')).resolves.toEqual({ status: 'pending' })
})

it('accepts a verified cancellation without crediting it', async () => {
    const canceled = { ...paid, status: 'canceled', paid: false }
    const provider = fixture(canceled, canceled)
    expect(await provider.inspectPayment('payment')).toMatchObject({ status: 'canceled', payment: { paymentId: 'payment' } })
    expect(await provider.confirm('payment')).toBeUndefined()
})

it.each([401, 429, 500, 502])('keeps a failed lookup retryable after HTTP %i', async status => {
    const provider = fixture(new Response('private response', { status }), paid)
    await expect(provider.confirm('payment')).rejects.toThrow(new Error(`YooKassa request failed (${status})`))
    expect(await provider.confirm('payment')).toMatchObject({ orderId: 'order' })
})

it.each([
    { id: 'other' }, { status: 'pending' }, { payment_id: 'other' },
    ...['0.00', '12.04', '0.001', 12.03].map(value => ({ amount: { value, currency: 'RUB' } })),
    { amount: { value: '1.00', currency: 'USD' } },
])('refuses an unverifiable refund for %j', async patch => {
    const refund = { id: 'refund', status: 'succeeded', payment_id: 'payment', amount: paid.amount, ...patch }
    await expect(fixture(refund, paid).readRefund('refund')).resolves.toBeUndefined()
})

it.each([null, { id: 123 }, { id: 'bad/path' }, { confirmation: { confirmation_url: 'http://example.test' } }])(
    'rejects malformed or insecure checkout data for %j', async patch => {
        const response = patch && { id: 'payment', confirmation: { confirmation_url: 'https://example.test' }, ...patch }
        await expect(fixture(response).createPayment({
            id: 'order', provider: 'yookassa', accountId: 'owner', amount: { units: 100, currency: 'RUB' }, credits: 1,
        })).rejects.toThrow('no usable checkout')
    },
)

it('rejects invalid local inputs before contacting the merchant gateway', async () => {
    const request = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
    const provider = new YooKassaPaymentProvider('fixture-shop', 'fixture-key', 'https://example.test/return', request)
    const order = { id: 'order', accountId: 'owner', provider: provider.id, amount: { units: 100, currency: 'RUB' }, credits: 1 }
    for (const id of ['', 'a/b', 'x'.repeat(65)]) {
        await expect(provider.createPayment({ ...order, id })).rejects.toThrow(RangeError)
        expect(await provider.inspectPayment(id)).toEqual({ status: 'pending' })
        expect(await provider.readRefund(id)).toBeUndefined()
    }
    for (const units of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
        await expect(provider.createPayment({ ...order, amount: { units, currency: 'RUB' } })).rejects.toThrow(RangeError)
    }
    expect(request).not.toHaveBeenCalled()
})
