import type { BillingLedger } from '@cmd-hub/common'
import { BillingPaymentIntake } from '../billing-payment-intake'
import { YooKassaPaymentProvider } from '../yookassa-payment-provider'
import { YooKassaNotifications, YooKassaReconciliationMiddleware } from '../../middleware/yookassa-reconciliation-middleware'
import { CAP_BillingLedger, type AppLike } from '@cmd-hub/common'

const notification = (event: string, id = 'receipt') => ({
    type: 'notification', event, object: { id, amount: { value: '999.99', currency: 'RUB' } },
})
const payment = {
    id: 'receipt', status: 'succeeded', paid: true,
    amount: { value: '12.03', currency: 'RUB' }, metadata: { order_id: 'order' },
}

it('re-reads each notification and uses the amount returned by YooKassa', async () => {
    const request = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
        .mockResolvedValueOnce(Response.json(payment))
        .mockResolvedValueOnce(Response.json({ ...payment, status: 'canceled', paid: false }))
        .mockResolvedValueOnce(Response.json({ ...payment, status: 'waiting_for_capture' }))
    const fulfillPurchase = jest.fn(async () => 'fulfilled')
    const cancelPendingPayment = jest.fn(async () => 'canceled')
    const ledger = { fulfillPurchase, cancelPendingPayment } as unknown as BillingLedger
    const provider = new YooKassaPaymentProvider('fixture-shop', 'fixture-key', 'https://example.test/return', request)
    const endpoint = new YooKassaNotifications(new BillingPaymentIntake(ledger, provider))
    await expect(endpoint.accept(notification('payment.succeeded', '../../other'))).resolves.toBe(400)
    expect(request).not.toHaveBeenCalled()
    await expect(endpoint.accept(notification('payment.succeeded'))).resolves.toBe(200)
    expect(fulfillPurchase).toHaveBeenCalledWith(expect.objectContaining({ amount: { units: 1203, currency: 'RUB' } }))
    await expect(endpoint.accept(notification('payment.canceled'))).resolves.toBe(200)
    expect(cancelPendingPayment).toHaveBeenCalledWith(expect.objectContaining({ paymentId: 'receipt' }))
    await expect(endpoint.accept(notification('payment.succeeded'))).resolves.toBe(503)
})

it('polls persisted references and stops on uninstall', async () => {
    jest.useFakeTimers()
    const request = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
        .mockImplementation(async () => Response.json(payment))
    const pendingPaymentReferences = jest.fn(async () => ['receipt'])
    const fulfillPurchase = jest.fn(async () => 'fulfilled')
    const app = {
        get: (key: string) => key === CAP_BillingLedger ? { pendingPaymentReferences, fulfillPurchase } : undefined,
        provide: jest.fn(), revoke: jest.fn(),
    } as unknown as AppLike
    const middleware = new YooKassaReconciliationMiddleware(
        new YooKassaPaymentProvider('fixture-shop', 'fixture-key', 'https://example.test/return', request), 5000,
    )
    try {
        middleware.install(app)
        await jest.advanceTimersByTimeAsync(5000)
        expect(pendingPaymentReferences).toHaveBeenCalledWith('yookassa', 10)
        expect(fulfillPurchase).toHaveBeenCalledTimes(1)
        await middleware.uninstall(app)
        await jest.advanceTimersByTimeAsync(10000)
        expect(pendingPaymentReferences).toHaveBeenCalledTimes(1)
    } finally {
        jest.useRealTimers()
    }
})

it('forwards partial refunds using the verified refund ID, currency and amount', async () => {
    const request = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
        .mockResolvedValueOnce(Response.json({
            id: 'refund-id', payment_id: 'receipt', status: 'succeeded', amount: { value: '2.03', currency: 'RUB' },
        }))
        .mockResolvedValueOnce(Response.json(payment))
    const reportPaymentRefund = jest.fn(async () => ({ status: 'review' }))
    const ledger = { reportPaymentRefund } as unknown as BillingLedger
    const provider = new YooKassaPaymentProvider('fixture-shop', 'fixture-key', 'https://example.test/return', request)
    const endpoint = new YooKassaNotifications(new BillingPaymentIntake(ledger, provider))
    await expect(endpoint.accept(notification('refund.succeeded', 'refund-id'))).resolves.toBe(200)
    expect(reportPaymentRefund).toHaveBeenCalledWith({
        refundId: 'refund-id',
        payment: { provider: 'yookassa', paymentId: 'receipt', orderId: 'order', amount: { units: 1203, currency: 'RUB' } },
        amount: { units: 203, currency: 'RUB' },
    })
})
