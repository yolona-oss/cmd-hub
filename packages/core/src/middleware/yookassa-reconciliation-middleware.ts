import { CAP_BillingLedger, Phase, defineCapability, log, requireCap, type AppLike, type IAppMiddleware } from '@cmd-hub/common'
import { BillingPaymentIntake } from '../cmdhub/billing-payment-intake'
import type { YooKassaPaymentProvider } from '../cmdhub/yookassa-payment-provider'

export const CAP_YooKassaIntake = defineCapability<BillingPaymentIntake<string>>('hub.yookassaIntake')
export const CAP_YooKassaNotifications = defineCapability<YooKassaNotifications>('hub.yookassaNotifications')

export class YooKassaNotifications {
    private active = 0

    constructor(private readonly intake: Pick<BillingPaymentIntake<string>, 'reconcile' | 'reconcileRefund'>) {}

    async accept(payload: unknown): Promise<200 | 400 | 503> {
        if (!payload || typeof payload !== 'object') return 400
        const { type, event, object } = payload as { type?: unknown; event?: unknown; object?: { id?: unknown } }
        if (type !== 'notification' || typeof event !== 'string' || typeof object?.id !== 'string' ||
            !/^[a-zA-Z0-9_-]{1,64}$/.test(object.id)) return 400
        if (!['payment.succeeded', 'payment.canceled', 'refund.succeeded'].includes(event)) return 200
        if (this.active >= 8) return 503
        this.active++
        try {
            if (event === 'refund.succeeded') {
                const outcome = await this.intake.reconcileRefund(object.id)
                return outcome.status === 'missing' ? 503 : 200
            }
            return await this.intake.reconcile(object.id) === 'pending' ? 503 : 200
        } catch {
            log.warn('YooKassa notification could not be reconciled')
            return 503
        } finally {
            this.active--
        }
    }
}

export class YooKassaReconciliationMiddleware implements IAppMiddleware {
    readonly name = 'YooKassaReconciliationMiddleware'
    readonly phase = Phase.BeforeServices
    private timer?: ReturnType<typeof setInterval>
    private pending?: Promise<void>

    constructor(
        private readonly provider: YooKassaPaymentProvider,
        private readonly pollIntervalMs = 60_000,
    ) {
        if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 5_000 || pollIntervalMs > 3_600_000) {
            throw new RangeError('YooKassa polling interval must be between five seconds and one hour')
        }
    }

    install(app: AppLike): void {
        const intake = new BillingPaymentIntake(requireCap(app, CAP_BillingLedger), this.provider)
        app.provide(CAP_YooKassaIntake, intake)
        app.provide(CAP_YooKassaNotifications, new YooKassaNotifications(intake))
        this.timer = setInterval(() => {
            this.pending ??= intake.reconcilePending(10)
                .then(results => {
                    if (results.some(result => result.status === 'rejected')) log.warn('A YooKassa payment could not be reconciled')
                })
                .catch(() => { log.warn('YooKassa polling failed') })
                .finally(() => { this.pending = undefined })
        }, this.pollIntervalMs)
        this.timer.unref()
    }

    async uninstall(app: AppLike): Promise<void> {
        if (this.timer) clearInterval(this.timer)
        this.timer = undefined
        await this.pending
        app.revoke(CAP_YooKassaNotifications)
        app.revoke(CAP_YooKassaIntake)
    }
}
