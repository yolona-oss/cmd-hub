import { randomUUID } from 'node:crypto'
import { log, type BillingLedger, type ConfirmedPayment, type ISystemConfigRepo, type RenewalQuote } from '@cmd-hub/common'
import { Markup, type Telegraf } from 'telegraf'
import { reconcileStarsHistory, reconcileStarsPage, verifyUnpaidRenewal, STARS_PAGE_SIZE, type StarsTransactionPage } from './stars-reconciliation'
import { TelegramStarsPaymentProvider } from './stars-payment-provider'
import type { TgContext } from './types'

type ResolveAccount = (telegramId: string) => Promise<{ accountId: string; active: boolean } | undefined>

function readStarsPage(bot: Telegraf<TgContext>, offset: number, signal?: AbortSignal): Promise<StarsTransactionPage> {
    // The installed Telegraf typings predate this Bot API method.
    const telegram = bot.telegram as unknown as {
        callApi(method: 'getStarTransactions', params: { offset: number; limit: number }, options?: { signal: AbortSignal }): Promise<StarsTransactionPage>
    }
    return telegram.callApi('getStarTransactions', { offset, limit: STARS_PAGE_SIZE }, signal ? { signal } : undefined)
}

type ExcessMode = 'automatic' | 'review'

function excessRefundHandler(bot: Telegraf<TgContext>, ledger: BillingLedger, mode: ExcessMode) {
    return async (userId: number, accountId: string, payment: ConfirmedPayment): Promise<boolean> => {
        if (mode === 'review' || !ledger.reportStarsRefund || !await ledger.claimExcessRefund?.(accountId, payment)) return false
        const telegram = bot.telegram as unknown as {
            callApi(method: 'refundStarPayment', params: { user_id: number; telegram_payment_charge_id: string },
                options: { signal: AbortSignal }): Promise<boolean>
        }
        try {
            const confirmed = await telegram.callApi('refundStarPayment', {
                user_id: userId, telegram_payment_charge_id: payment.paymentId,
            }, { signal: AbortSignal.timeout(15_000) })
            if (confirmed !== true) return false
            await ledger.reportStarsRefund(accountId, payment.paymentId, payment.amount.units, payment.orderId)
            return true
        } catch {
            // An uncertain response can still be resolved by outgoing transaction history.
            log.warn('Telegram Stars could not confirm an excess renewal refund')
            return false
        }
    }
}

export function startStarsReconciliation(
    bot: Telegraf<TgContext>, ledger: BillingLedger, repo: ISystemConfigRepo, resolveAccount: ResolveAccount, intervalMs: number,
    excessMode: ExcessMode = 'automatic',
): () => Promise<void> {
    const controller = new AbortController()
    let pending: Promise<void> | undefined
    const timer = setInterval(() => {
        if (pending || !bot.botInfo) return
        const module = `telegram-stars-history-${bot.botInfo.id}`
        pending = reconcileStarsHistory(ledger, resolveAccount, {
            async loadOffset() {
                const offset = (await repo.findByModule(module))?.data.offset
                return typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 ? offset : 0
            },
            saveOffset: offset => repo.setPath(module, 'offset', offset),
            readPage: (offset, signal) => readStarsPage(bot, offset, AbortSignal.any([signal, AbortSignal.timeout(15_000)])),
        }, controller.signal, excessRefundHandler(bot, ledger, excessMode)).then(recovered => {
            if (recovered) log.info(`Telegram Stars reconciliation recovered ${recovered} orders`)
        }).catch(() => {
            if (!controller.signal.aborted) log.warn('Telegram Stars background reconciliation could not complete')
        }).finally(() => { pending = undefined })
    }, intervalMs)
    timer.unref()
    return async () => {
        clearInterval(timer)
        controller.abort()
        await pending
    }
}

export function setupTelegramBilling(
    bot: Telegraf<TgContext>,
    ledger: BillingLedger,
    packages: Readonly<Record<string, { stars: number; credits: number }>>,
    resolveAccount: ResolveAccount,
    excessMode: ExcessMode = 'automatic',
): void {
    const refundExcess = excessRefundHandler(bot, ledger, excessMode)
    const purchaseQuotes = new Map<string, { accountId: string; pack: { stars: number; credits: number }; promoCode?: string; expires: number }>()
    const renewalQuotes = new Map<string, { accountId: string; quote: RenewalQuote; expires: number }>()
    const stars = new TelegramStarsPaymentProvider({
        createInvoiceLink: invoice => bot.telegram.createInvoiceLink({ ...invoice, provider_token: '' }),
    })
    bot.on('pre_checkout_query', async ctx => {
        const query = ctx.preCheckoutQuery
        let accepted = false
        try {
            const account = await resolveAccount(String(query.from.id))
            accepted = !!account?.active && await ledger.claimCheckout(
                query.invoice_payload, account.accountId, stars.id,
                { currency: query.currency, units: query.total_amount }, query.id,
            )
        } catch {
            log.warn('Telegram billing could not verify a checkout')
        }
        await ctx.answerPreCheckoutQuery(accepted, accepted ? undefined : 'This checkout is unavailable. Open /credits for a new invoice.')
    })

    bot.on('message', async (ctx, next) => {
        if ('refunded_payment' in ctx.message) {
            const receipt = ctx.message.refunded_payment as Parameters<TelegramStarsPaymentProvider['confirm']>[0]
            try {
                if (ledger.reportStarsRefund) {
                    const payer = ctx.chat?.type === 'private' ? ctx.chat.id : ctx.from.id
                    const account = await resolveAccount(String(payer))
                    if (account && receipt.currency === 'XTR' && receipt.telegram_payment_charge_id &&
                        Number.isSafeInteger(receipt.total_amount) && receipt.total_amount > 0) {
                        await ledger.reportStarsRefund(account.accountId, receipt.telegram_payment_charge_id,
                            receipt.total_amount, receipt.invoice_payload || undefined)
                    }
                } else {
                    const confirmation = await stars.confirm(receipt)
                    if (confirmation) await ledger.reportRefund(confirmation)
                }
            } catch {
                log.warn('Telegram billing could not record a refund')
            }
            return
        }
        if (!('successful_payment' in ctx.message)) return next()
        try {
            const account = await resolveAccount(String(ctx.from.id))
            const confirmation = await stars.confirm(ctx.message.successful_payment)
            if (!account || !confirmation) return
            const purchase = await ledger.pendingPurchase(confirmation.orderId)
                ?? await ledger.pendingRenewal(confirmation.orderId, true)
            if (!purchase) {
                await ctx.reply('This payment has no open order. Check /credits and contact /paysupport if the payment is missing.')
                return
            }
            if (purchase.accountId !== account.accountId) throw new Error('Unexpected purchaser')
            const outcome = 'credits' in purchase
                ? await ledger.fulfillPurchase(confirmation)
                : await ledger.fulfillRenewal(confirmation)
            if (outcome === 'excess' || outcome === 'refunded') {
                const refunded = outcome === 'refunded' || await refundExcess(ctx.from.id, account.accountId, confirmation)
                await ctx.reply(refunded ? 'Telegram has refunded this payment.' :
                    'Your extra renewal payment is pending a refund. No extra term was added. See /paysupport for help.')
                return
            }
            if (outcome === 'mismatch') throw new Error('Payment could not be matched')
            await ctx.reply('credits' in purchase ? 'Payment received. Your credits are available.' : 'Payment received. Your renewal is scheduled.')
        } catch {
            log.warn('Telegram billing could not fulfill a payment')
            await ctx.reply('Your payment needs review. Contact support with /paysupport.')
        }
    })

    bot.command('credits', async ctx => {
        if (ctx.chat.type !== 'private') return
        const account = await resolveAccount(String(ctx.from.id))
        if (!account?.active) return
        const balance = await ledger.balance(account.accountId)
        const promoCode = ctx.payload.trim().toUpperCase()
        if (promoCode && !/^[A-Z0-9_-]{1,48}$/.test(promoCode)) {
            await ctx.reply('Invalid promo code.')
            return
        }
        const now = Date.now()
        for (const [id, entry] of purchaseQuotes) if (entry.expires <= now) purchaseQuotes.delete(id)
        const buttons = Object.values(packages).map(pack => {
            const id = randomUUID()
            purchaseQuotes.set(id, { accountId: account.accountId, pack, promoCode: promoCode || undefined, expires: now + 300_000 })
            return [Markup.button.callback(`${pack.credits} credits · ${pack.stars} Stars`, `creditbuy:${id}`)]
        })
        const extra = await ledger.pendingExcessPayments?.(account.accountId)
        const notice = extra?.length ? '\nAn extra renewal payment is pending a refund. See /paysupport for help.' : ''
        await ctx.reply(`Available credits: ${balance}${notice}`, Markup.inlineKeyboard(buttons))
    })

    bot.action(/^creditbuy:([a-f0-9-]{36})$/, async ctx => {
        const id = ctx.match[1]
        const staged = purchaseQuotes.get(id)
        if (ctx.chat?.type !== 'private' || !staged || staged.expires <= Date.now()) {
            await ctx.answerCbQuery('This package is unavailable.')
            return
        }
        await ctx.answerCbQuery()
        try {
            const account = await resolveAccount(String(ctx.from.id))
            if (!account?.active || account.accountId !== staged.accountId || !purchaseQuotes.delete(id)) return
            const { pack, promoCode } = staged
            const order = {
                id, accountId: account.accountId, provider: stars.id,
                amount: { units: pack.stars, currency: 'XTR' }, credits: pack.credits,
                ...(promoCode && { promoCode }),
            }
            const purchase = await ledger.createPurchase(order)
            const checkout = await stars.createPayment(purchase)
            await ctx.reply(`${pack.credits} credits for ${purchase.amount.units} Stars`,
                Markup.inlineKeyboard([[Markup.button.url('Open invoice', checkout.checkoutUrl)]]))
        } catch {
            log.warn('Telegram billing could not open an invoice')
            await ctx.reply('Could not open the invoice. Please try /credits again.')
        }
    })

    bot.command('renew', async ctx => {
        if (ctx.chat.type !== 'private') return
        const account = await resolveAccount(String(ctx.from.id))
        if (!account?.active) return
        const term = await ledger.latestSubscription(account.accountId)
        const quote = term && await ledger.quoteRenewal(account.accountId, term.id)
        if (!quote || quote.plan.amount.currency !== 'XTR') {
            await ctx.reply('No Telegram Stars renewal is available for this account.')
            return
        }
        const now = Date.now()
        for (const [id, entry] of renewalQuotes) if (entry.expires <= now) renewalQuotes.delete(id)
        const id = randomUUID()
        renewalQuotes.set(id, { accountId: account.accountId, quote, expires: now + 300_000 })
        await ctx.reply([
            `Paid term ends ${term.expiresAt.toISOString()}.`,
            `Renewal: ${quote.plan.amount.units} Stars for ${quote.plan.durationDays} days.`,
            quote.requiresConsent ? 'Confirm the new price to continue.' : 'Confirm to open checkout.',
        ].join('\n'), Markup.inlineKeyboard([[Markup.button.callback('Confirm renewal price', `creditrenew:${id}`)]]))
    })

    bot.action(/^creditrenew:([a-f0-9-]{36})$/, async ctx => {
        await ctx.answerCbQuery()
        if (ctx.chat?.type !== 'private') return
        const id = ctx.match[1]
        const staged = renewalQuotes.get(id)
        const account = await resolveAccount(String(ctx.from.id))
        if (!staged || !account?.active || staged.accountId !== account.accountId || staged.expires <= Date.now()) return
        try {
            const state = await ledger.recoverRenewalCheckout?.(
                account.accountId, staged.quote.termId, stars.id,
                orderId => verifyUnpaidRenewal(orderId, ledger, resolveAccount, (offset, signal) => readStarsPage(bot, offset, signal)),
            )
            if (state === 'pending') {
                await ctx.reply('A renewal checkout is still pending. If interrupted, retry /renew after one hour or contact /paysupport.')
                return
            }
            if (state === 'paid') {
                await ctx.reply('A payment was found. Check /credits or contact /paysupport before paying again.')
                return
            }
            const order = await ledger.prepareRenewal(account.accountId, id, stars.id, staged.quote, staged.quote.plan.amount)
            const checkout = await stars.createPayment(order)
            await ctx.reply(`Renew for ${order.amount.units} Stars`, Markup.inlineKeyboard([[Markup.button.url('Open renewal invoice', checkout.checkoutUrl)]]))
        } catch {
            log.warn('Telegram billing could not open a renewal invoice')
            await ctx.reply('Renewal checkout is unavailable. Retry /renew later or contact /paysupport.')
        }
    })

    bot.command('redeem', async ctx => {
        if (ctx.chat.type !== 'private') return
        const account = await resolveAccount(String(ctx.from.id))
        if (!account?.active) return
        const code = ctx.payload.trim().toUpperCase()
        if (!/^[A-Z0-9_-]{1,48}$/.test(code)) {
            await ctx.reply('Send /redeem followed by your promo code.')
            return
        }
        const result = await ledger.redeemPromo(account.accountId, code)
        await ctx.reply(result === 'redeemed' ? 'Promo credits added.' : result === 'duplicate'
            ? 'This code has already been redeemed.' : 'This code is unavailable.')
    })

    let reconciling = false
    bot.command('credits_reconcile', async ctx => {
        if (ctx.chat.type !== 'private') return
        const account = await resolveAccount(String(ctx.from.id))
        if (!account?.active) return
        const rawOffset = ctx.payload.trim() || '0'
        const offset = Number(rawOffset)
        const limit = STARS_PAGE_SIZE
        if (!/^\d+$/.test(rawOffset) || !Number.isSafeInteger(offset) || offset > Number.MAX_SAFE_INTEGER - limit) {
            await ctx.reply('Enter a nonnegative page offset.')
            return
        }
        if (reconciling) {
            await ctx.reply('A Stars reconciliation is in progress. Try again shortly.')
            return
        }
        reconciling = true
        try {
            const page = await readStarsPage(bot, offset)
            const recovered = await reconcileStarsPage(ledger, page, async id => id === String(ctx.from.id) ? account : undefined, refundExcess)
            await ctx.reply([
                `Recovered orders: ${recovered}.`,
                page.transactions.length === limit && `Check the next page with /credits_reconcile ${offset + limit}.`,
            ].filter(Boolean).join('\n'))
        } catch {
            log.warn('Telegram Stars reconciliation could not complete')
            await ctx.reply('Stars reconciliation could not complete. Try again or contact /paysupport.')
        } finally {
            reconciling = false
        }
    })

    bot.command('paysupport', async ctx => {
        if (ctx.chat.type === 'private') await ctx.reply('If a Stars payment is missing, try /credits_reconcile. For other payment issues, contact the hub operator with your receipt.')
    })
}
