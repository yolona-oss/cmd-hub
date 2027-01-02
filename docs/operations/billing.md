# Billing and credits

[Documentation](../README.md) · [Administration](administration.md) · [Settlement and payouts](federation.md#settle-a-period)

Billing is optional. The hub prices commands, reserves funds and records purchases. A worker can report a billable checkpoint. It never needs a customer's balance or payment credentials.

> **Before enabling payments**, review the [verification limits](../releases/verification.md#provider-reconciliation). Incoming payments, refunds and Telegram Stars were simulated for v2.0.0. The YooKassa sandbox exercised outgoing payouts only.

## Price a command

Use a MongoDB replica set or sharded deployment with transaction support. Enable `storage.billingLedger` in the hub configuration. Pass pricing separately under `commandCatalog` when creating the hub. This example prices an existing `report_export` command at two credits.

```ts
import type { CommandCatalogOptions } from '@cmd-hub/core'

export const commandCatalog = {
    mode: 'merge',
    billing: { prices: { report_export: { credits: 2 } } },
} satisfies CommandCatalogOptions
```

See the [example catalog](../../examples/sales-report/src/hub/catalog.ts) and [hub settings](../../examples/sales-report/config.example.json) for the corresponding storage flag. Keep the hub's ledger and catalog settings together when deploying. A configured price alone does not enable charging.

## Follow a paid run

1. Review shows the current price. The hub rechecks permissions, provider eligibility and funding at submission.
2. An eligible prepaid allowance takes precedence over credits. Otherwise the hub reserves credits if permitted. Insufficient funding prevents execution. Guided batches require full funding by default. Set `telegram.billingBatchMode` to `partial` to run funded entries in order and leave others for confirmation.
3. Success captures the reservation. An interrupted or failed run releases it unless the hub already persisted a billable checkpoint. The remote node waits for acknowledgement of that checkpoint.
4. The hub recovers expired reservations using their stored checkpoint state. When investigating a timeout, inspect the ledger before resubmitting. A trusted caller retrying the same run can supply a stable `billingRunId`.

## Configure purchases

| Integration | Setup and recovery |
| --- | --- |
| Telegram Stars | Configure `telegram.starsPackages` with a package key and positive integer `stars` and `credits` values. Use `/credits` to see the balance and `/credits_reconcile` in private chat to check a page of transactions. |
| YooKassa checkout | Supply a host-configured `YooKassaPaymentProvider` to [YooKassaReconciliationMiddleware](../../packages/core/src/middleware/yookassa-reconciliation-middleware.ts). With WebUI, route HTTPS notifications to `POST /api/billing/yookassa/notifications`. The hub rechecks the referenced payment or refund with the provider. |
| Promotions | Use `/redeem CODE` for a grant and `/credits CODE` for a purchase discount. A prepared checkout can hold discount capacity while payment is pending. |
| Prepaid plans | Use `/renew` to review the next term. A price increase or currency change needs explicit approval. Archiving a plan blocks new renewal orders while preserving prepaid terms and outstanding orders. |

The [Telegram walkthrough](../../examples/sales-report/README.md#demo-walkthrough) shows sample credits and a paid CSV export. Keep the provider's test account, bot, callback and database separate from production.

## Reconcile a discrepancy

- **Missing receipt.** Match the payer, order, provider reference, currency and amount. Reconcile from provider history. Missing history alone cannot prove cancellation. Preserve unresolved orders for retry.
- **Refund.** Both `storage.billingRefundMode` and `storage.billingPartialRefundMode` default to `review`. Inspect `/admin_refunds` before confirming `refund-approve`. Review adjusts the ledger or access after a verified refund. It does not send money. A partial return uses the cumulative refunded proportion, rounded down to whole credits, less previous reversals.
- **Unused grant.** Optional `auto-unused` for full refunds and `proportional` for partial refunds can reverse unused, unreserved credits. Review spent or held value separately.
- **Duplicate Stars renewal.** The first verified payment secures one term. The default `telegram.starsExcessPaymentMode` is `automatic`, which requests return of the excess charge. Set it to `review` for manual handling. Verify the provider response or outgoing transaction before closing the case.
- **Chargeback.** Use `chargeback-report` with the provider case and reason after verification. Reconcile any overlapping partial refunds separately.

## Test locally

After [building the workspace](../contributing/README.md#build-and-test), run the simulated checks.

```fish
pnpm --filter @cmd-hub/telegram-example run smoke --suite billing-and-credits
pnpm --filter @cmd-hub/telegram-example run smoke --suite provider-reconciliation
```

Compare the [expected totals](../releases/verification.md#provider-reconciliation). Before rollout, repeat the [reconciliation checklist](../../tests/integration/telegram/README.md#local-provider-reconciliation) against the intended provider's test environment, including callbacks, replay, delayed payments, refunds and renewal replacement. Keep unverified integrations disabled.
