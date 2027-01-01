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

it('recovers a paid renewal from history without sending a second invoice', async () => {
    const command = jest.fn()
    const action = jest.fn()
    const createInvoiceLink = jest.fn()
    const amount = { units: 12, currency: 'XTR' }
    const source = { type: 'user', transaction_type: 'invoice_payment', invoice_payload: 'prior', user: { id: 7 } }
    const callApi = jest.fn(async () => ({ transactions: [{ id: 'charge', amount: 12, source }] }))
    const bot = { command, action, on: jest.fn(), telegram: { callApi, createInvoiceLink } } as unknown as Telegraf<TgContext>
    const accountId = 'account:owner'
    const provider = 'telegram-stars'
    const ledger = {
        latestSubscription: jest.fn(async () => ({ id: 'term', expiresAt: new Date('2027-01-01') })),
        quoteRenewal: jest.fn(async () => ({ termId: 'term', plan: { amount, durationDays: 30 } })),
        recoverRenewalCheckout: async (_account: string, _term: string, _provider: string, verify: (id: string) => Promise<boolean>) =>
            await verify('prior') ? 'ready' : 'paid',
        pendingPurchase: jest.fn(),
        pendingRenewal: jest.fn(async () => ({ accountId, provider, amount })),
        fulfillRenewal: jest.fn(async () => 'fulfilled'),
        prepareRenewal: jest.fn(),
    }
    setupTelegramBilling(bot, ledger as unknown as BillingLedger, {}, async id =>
        id === '7' ? { accountId, active: true } : undefined)
    const reply = jest.fn()
    const ctx = { chat: { type: 'private' }, from: { id: 7 }, reply, answerCbQuery: jest.fn() }
    const [, renew] = command.mock.calls.find(([name]) => name === 'renew')!
    await renew(ctx)
    const token = reply.mock.calls[0][1].reply_markup.inline_keyboard[0][0].callback_data
    const [pattern, confirm] = action.mock.calls.find(([pattern]) => pattern.test(token))!
    await confirm({ ...ctx, match: token.match(pattern) })
    expect(ledger.fulfillRenewal).toHaveBeenCalledWith({ orderId: 'prior', paymentId: 'charge', provider, amount })
    expect(ledger.prepareRenewal).not.toHaveBeenCalled()
    expect(createInvoiceLink).not.toHaveBeenCalled()
    expect(reply).toHaveBeenLastCalledWith(expect.stringContaining('payment was found'))
})
