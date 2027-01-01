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

it.each([undefined, 'review'] as const)('handles a second renewal receipt in %s mode', async mode => {
    const on = jest.fn()
    const callApi = jest.fn(async () => true)
    const bot = { command: jest.fn(), action: jest.fn(), on, telegram: { callApi } } as unknown as Telegraf<TgContext>
    const accountId = 'account:payer'
    const reportStarsRefund = jest.fn()
    const claimExcessRefund = jest.fn(async () => true)
    const ledger = {
        pendingPurchase: jest.fn(), pendingRenewal: async () => ({ accountId }),
        fulfillRenewal: async () => 'excess', claimExcessRefund, reportStarsRefund,
    } as unknown as BillingLedger
    setupTelegramBilling(bot, ledger, {}, async () => ({ accountId, active: true }), mode)
    const handler = on.mock.calls.find(([event]) => event === 'message')![1]
    const receipt = { currency: 'XTR', total_amount: 12, invoice_payload: 'second', telegram_payment_charge_id: 'charge' }
    const reply = jest.fn()
    await handler({ from: { id: 7 }, message: { successful_payment: receipt }, reply })
    if (mode === 'review') {
        expect(claimExcessRefund).not.toHaveBeenCalled()
        expect(callApi).not.toHaveBeenCalled()
        expect(reportStarsRefund).not.toHaveBeenCalled()
        expect(reply).toHaveBeenCalledWith(expect.stringContaining('pending'))
    } else {
        expect(callApi).toHaveBeenCalledWith('refundStarPayment', {
            user_id: 7, telegram_payment_charge_id: 'charge',
        }, expect.anything())
        expect(reply).toHaveBeenCalledWith(expect.stringContaining('refunded'))
        expect(reportStarsRefund).toHaveBeenCalledWith(accountId, 'charge', 12, 'second')
    }
    await handler({ from: { id: 7 }, message: { refunded_payment: { ...receipt, invoice_payload: undefined } } })
    expect(reportStarsRefund).toHaveBeenLastCalledWith(accountId, 'charge', 12, undefined)
})

it('keeps an uncertain refund open and accepts a later provider confirmation from history', async () => {
    const command = jest.fn()
    const source = { type: 'user', transaction_type: 'invoice_payment', invoice_payload: 'extra', user: { id: 8 } }
    const callApi = jest.fn()
        .mockResolvedValueOnce({ transactions: [{ id: 'charge', amount: 12, source }] })
        .mockRejectedValueOnce(new Error('timeout'))
        .mockResolvedValueOnce({ transactions: [{ id: 'charge', amount: -12, receiver: source }] })
    const bot = { command, action: jest.fn(), on: jest.fn(), telegram: { callApi } } as unknown as Telegraf<TgContext>
    const reportStarsRefund = jest.fn()
    const accountId = 'account:payer'
    const ledger = {
        pendingPurchase: jest.fn(), pendingRenewal: async () => ({
            accountId, provider: 'telegram-stars', amount: { units: 12, currency: 'XTR' },
        }),
        fulfillRenewal: async () => 'excess', claimExcessRefund: async () => true, reportStarsRefund,
    } as unknown as BillingLedger
    setupTelegramBilling(bot, ledger, {}, async () => ({ accountId, active: true }))
    const reconcile = command.mock.calls.find(([name]) => name === 'credits_reconcile')![1]
    const ctx = { chat: { type: 'private' }, from: { id: 8 }, payload: '', reply: jest.fn() }
    await reconcile(ctx)
    expect(callApi.mock.calls[1][0]).toBe('refundStarPayment')
    expect(reportStarsRefund).not.toHaveBeenCalled()
    await reconcile(ctx)
    expect(reportStarsRefund).toHaveBeenCalledWith(accountId, 'charge', 12, 'extra')
})

it.each(['automatic', 'review'] as const)('reconciles delayed Stars receipts and a refused refund in %s mode', async mode => {
    const accountId = 'account:delayed'
    const source = { type: 'user', transaction_type: 'invoice_payment', invoice_payload: 'prior', user: { id: 8 } }
    const incoming = { id: 'extra', amount: 12, source }
    const outgoing = { id: 'extra', amount: -12, receiver: source }
    const command = jest.fn()
    const callApi = jest.fn()
    const bot = { command, action: jest.fn(), on: jest.fn(), telegram: { callApi } } as unknown as Telegraf<TgContext>
    let closed = false
    const reportStarsRefund = jest.fn(async () => { closed = true })
    const claimExcessRefund = jest.fn().mockResolvedValueOnce(true).mockResolvedValue(false)
    const ledger = {
        pendingPurchase: jest.fn(), pendingRenewal: async () => closed ? undefined : {
            accountId, provider: 'telegram-stars', amount: { currency: 'XTR', units: 12 },
        },
        fulfillRenewal: jest.fn(async () => 'excess'), reportStarsRefund, claimExcessRefund,
    } as unknown as BillingLedger
    setupTelegramBilling(bot, ledger, {}, async () => ({ accountId, active: true }), mode)
    const reconcile = command.mock.calls.find(([name]) => name === 'credits_reconcile')![1]
    const ctx = { chat: { type: 'private' }, from: { id: 8 }, payload: '', reply: jest.fn() }
    callApi.mockResolvedValueOnce({ transactions: [incoming, incoming] })
    if (mode === 'automatic') callApi.mockResolvedValueOnce(false)
    await reconcile(ctx)
    expect(reportStarsRefund).not.toHaveBeenCalled()
    expect(ledger.fulfillRenewal).toHaveBeenCalledTimes(2)
    expect(callApi.mock.calls.filter(([name]) => name === 'refundStarPayment')).toHaveLength(mode === 'automatic' ? 1 : 0)
    // An outgoing reversal in the same page must close the charge before replay.
    callApi.mockResolvedValueOnce({ transactions: [incoming, outgoing] })
    await reconcile(ctx)
    expect(reportStarsRefund).toHaveBeenCalledWith(accountId, 'extra', 12, 'prior')
    expect(ledger.fulfillRenewal).toHaveBeenCalledTimes(2)
    expect(callApi.mock.calls.filter(([name]) => name === 'refundStarPayment')).toHaveLength(mode === 'automatic' ? 1 : 0)
})
