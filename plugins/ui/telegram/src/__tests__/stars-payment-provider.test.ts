import { TelegramStarsPaymentProvider } from '../stars-payment-provider'

it('creates a Stars invoice and extracts the official charge ID from the receipt', async () => {
    const createInvoiceLink = jest.fn(async () => 'https://t.me/fixture')
    const provider = new TelegramStarsPaymentProvider({ createInvoiceLink })
    const order = { id: 'order', accountId: 'owner', provider: provider.id, amount: { units: 10, currency: 'XTR' }, credits: 4 }
    await expect(provider.createPayment(order)).resolves.toEqual({ checkoutUrl: 'https://t.me/fixture' })
    expect(createInvoiceLink).toHaveBeenCalledWith(expect.objectContaining({
        currency: 'XTR', payload: 'order', prices: [{ label: 'Command credits', amount: 10 }],
    }))
    const receipt = {
        currency: 'XTR', total_amount: 10, invoice_payload: 'order', telegram_payment_charge_id: 'charge',
    }
    await expect(provider.confirm(receipt)).resolves.toEqual({
        provider: provider.id, orderId: 'order', paymentId: 'charge', amount: order.amount,
    })
    await expect(provider.confirm({ ...receipt, currency: 'RUB' })).resolves.toBeUndefined()
})
