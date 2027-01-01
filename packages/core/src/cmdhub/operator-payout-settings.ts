import { randomUUID } from 'node:crypto'
import { CmdArg, type BaseUIContext, type OperatorPayoutPreference, type OperatorStatements, type OperatorTransferProvider } from '@cmd-hub/common'
import type { CmdDispatcher } from '../ui/command-processor/dispatcher'
import { acceptsRecipient, payoutRouteId } from './operator-auto-payout'

class PayoutSettingsArgs {
    @CmdArg({ description: 'Settlement currency', required: true, position: 1 })
    currency!: string

    @CmdArg({ description: 'Payout method', choices: ['manual', 'automatic'], required: true, position: 2 })
    method!: string

    @CmdArg({ description: 'Provider token or wallet ID. Never enter card numbers', position: 3 })
    recipient?: string

    @CmdArg({ description: 'Maximum per automatic transfer in minor units', position: 4 })
    cap?: string

    @CmdArg({ description: 'Payout route selected from the configured provider', position: 5 })
    route?: string
}

class ConfirmPayoutSettingsArgs {
    @CmdArg({ description: 'Payout settings confirmation code', required: true, position: 1 })
    code!: string
}

export function registerOperatorPayoutSettings(
    dispatcher: CmdDispatcher<BaseUIContext>,
    getStore: () => OperatorStatements | undefined,
    getProvider: () => OperatorTransferProvider | undefined,
): void {
    const pending = new Map<string, { code: string; settings: OperatorPayoutPreference; expires: number }>()
    const privateChat = (ctx: BaseUIContext) => (ctx as { chat?: { type?: string } }).chat?.type === 'private'
    dispatcher.unBoundRegister({
        command: { command: 'my_payout', description: 'Review your payout settings', args: PayoutSettingsArgs, roles: ['operator', 'master'] },
        invokable: async (args, ctx) => {
            if (!privateChat(ctx) || !getStore()) return
            const currency = args.getOrThrow('currency').toUpperCase()
            const method = args.getOrThrow('method')
            const recipient = args.get('recipient')?.trim()
            const rawCap = args.get('cap')
            const cap = Number(rawCap)
            const provider = getProvider()
            const route = args.get('route')?.trim() || undefined
            if (!/^[A-Z][A-Z0-9]{2,9}$/.test(currency) || (method !== 'manual' && method !== 'automatic')) {
                await ctx.reply('Enter a currency and payout method.')
                return
            }
            if (method === 'automatic' && provider?.routes && (!recipient || !acceptsRecipient(provider, currency, route, recipient))) {
                await ctx.reply(`Choose a valid recipient and route after the cap: ${provider.routes.map(payoutRouteId).join(', ')}. Never enter card numbers.`)
                return
            }
            if (method === 'automatic' && (!provider?.currencies.includes(currency) || !recipient || (!provider.routes && route) ||
                !/^[A-Za-z0-9._:-]{1,128}$/.test(recipient) || !rawCap || !/^\d+$/.test(rawCap) || !Number.isSafeInteger(cap) || cap < 1)) {
                await ctx.reply('Automatic payouts require a configured provider, its recipient ID, and a positive cap in minor units.')
                return
            }
            const now = Date.now()
            for (const [id, entry] of pending) if (entry.expires <= now) pending.delete(id)
            const settings: OperatorPayoutPreference = method === 'manual' ? { currency, method }
                : { currency, method, recipient, ...(route && { route }), capMinorUnits: cap, provider: provider!.id }
            const code = randomUUID()
            pending.set(ctx.manager.id, { code, settings, expires: now + 300_000 })
            await ctx.reply([
                `${currency} payouts: ${method}`,
                method === 'automatic' && `Provider: ${provider!.id} ${route ?? ''} · recipient: ${recipient!.length > 4 ? `…${recipient!.slice(-4)}` : 'set'} · maximum: ${cap} minor units`,
                `Confirm within five minutes with /my_payout_confirm ${code}`,
            ].filter(Boolean).join('\n'))
        },
    })
    dispatcher.unBoundRegister({
        command: { command: 'my_payout_confirm', description: 'Confirm your payout settings', args: ConfirmPayoutSettingsArgs, roles: ['operator', 'master'] },
        invokable: async (args, ctx) => {
            if (!privateChat(ctx)) return
            const store = getStore()
            const change = pending.get(ctx.manager.id)
            if (!store || !change || change.expires <= Date.now() || change.code !== args.getOrThrow('code')) {
                await ctx.reply('This payout settings confirmation is unavailable.')
                return
            }
            const provider = getProvider()
            const { settings } = change
            if (settings.method === 'automatic' && (!provider || provider.id !== settings.provider ||
                !acceptsRecipient(provider, settings.currency, settings.route, settings.recipient!))) {
                await ctx.reply('The transfer provider has changed. Review your settings again.')
                return
            }
            pending.delete(ctx.manager.id)
            await store.setPreference(ctx.manager.id, change.settings)
            await ctx.reply('Payout settings saved.')
        },
    })
}
