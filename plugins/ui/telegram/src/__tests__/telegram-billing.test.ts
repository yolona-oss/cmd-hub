import type { BillingLedger } from '@cmd-hub/common'
import type { Telegraf } from 'telegraf'
import { setupTelegramBilling } from '../telegram-billing'
import type { TgContext } from '../types'

it('authorizes checkout by account and validates amount before fulfilling an authenticated receipt', async () => {
    const handlers = new Map<string, (ctx: any, next: () => void) => Promise<void>>()
    const bot = {
        telegram: { createInvoiceLink: jest.fn() },
        on: (event: string, handler: never) => handlers.set(event, handler),
        command: jest.fn(),
        action: jest.fn(),
    } as unknown as Telegraf<TgContext>
    const pendingPurchase = jest.fn(async () => ({
        id: 'order', accountId: 'account:owner', provider: 'telegram-stars',
        amount: { units: 10, currency: 'XTR' }, credits: 5,
    }))
    const claimCheckout = jest.fn(async (_id: string, account: string, provider: string, amount: { units: number; currency: string }) =>
        account === 'account:owner' && provider === 'telegram-stars' && amount.units === 10 && amount.currency === 'XTR')
    const fulfillPurchase = jest.fn(async () => 'fulfilled')
    setupTelegramBilling(bot, { pendingPurchase, claimCheckout, fulfillPurchase } as unknown as BillingLedger, {}, async id => ({
        accountId: id === '1' ? 'account:owner' : 'account:other', active: true,
    }))
    const checkout = handlers.get('pre_checkout_query')!
    const reply = jest.fn(async (_value: string | boolean) => {})
    const query = { id: 'query', from: { id: 1 }, currency: 'XTR', total_amount: 10, invoice_payload: 'order' }
    await checkout({ preCheckoutQuery: { ...query, from: { id: 2 } }, answerPreCheckoutQuery: reply }, () => {})
    expect(reply.mock.lastCall?.[0]).toBe(false)
    await checkout({ preCheckoutQuery: { ...query, total_amount: 11 }, answerPreCheckoutQuery: reply }, () => {})
    expect(reply.mock.lastCall?.[0]).toBe(false)
    await checkout({ preCheckoutQuery: query, answerPreCheckoutQuery: reply }, () => {})
    expect(reply.mock.lastCall?.[0]).toBe(true)
    const message = handlers.get('message')!
    const receipt = { currency: 'XTR', total_amount: 10, invoice_payload: 'order', telegram_payment_charge_id: 'charge' }
    await message({ from: { id: 1 }, message: { successful_payment: receipt }, reply }, () => {})
    expect(fulfillPurchase).toHaveBeenCalledWith({
        orderId: 'order', provider: 'telegram-stars', paymentId: 'charge', amount: { units: 10, currency: 'XTR' },
    })
})
