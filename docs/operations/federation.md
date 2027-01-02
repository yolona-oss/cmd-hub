# Node federation

[Documentation](../README.md) · [Provisioning](../node-deployment.md) · [Billing](billing.md)

Basic node registration works independently of federation. Install `NodeFederationMiddleware` from `@cmd-hub/core` on the hub to resolve operators and configure managed service sessions. Operator settlement also needs the billing ledger. See the [example hub](../../examples/sales-report/src/hub/app.ts).

## Assign an operator

1. Have the intended operator sign in with Telegram. If `federation.applicationsOpen` is enabled, users can apply privately with `/become_operator`. A master reviews `/admin_operator_applications` and confirms `operator-approve` or `operator-reject`.
2. Use [node-add](../reference/cli.md#node-add) with `--operator <telegramId>` for an existing active account. Provision the node separately from application review. Restrict its commands with `--allow-command`.
3. Verify ownership in a private chat with `/mynode`. Operators see their own nodes and statements. Master status takes precedence when an account has both roles.

## Share service state

Use `federation.managedSessions` to give a service selected fields from the account and session layers. For example, the [demo configuration](../../examples/sales-report/config.example.json) persists the counter value and gives the export service run-local state only.

```json
{
  "federation": {
    "managedSessions": {
      "counter": ["state.count"],
      "report_export": []
    },
    "automaticPayouts": false
  }
}
```

Use exact dot paths for stored state. Telegram argument paths use slashes. The hub sends a filtered snapshot, applies allowed writes to the selected session and acknowledges each write after storage succeeds. Account-layer writes are unavailable. Concurrent changes to the same field use the last committed write. Each snapshot or patch is limited to 64 KiB.

A managed call requires a compatible node. A transmission failure fails the call. Services omitted from the map keep their existing storage behavior. Test repeated runs and excluded fields before removing a legacy store.

For read-only initialization data, an application can provide `CAP_InvocationSessionSeeder`. A compatible node receives a scoped JSON seed of up to 64 KiB as `sessionSeed` for one-shots or `sessionData` for service constructors. Keep account records and billing data on the hub.

## Settle a period

The [federation settings](../../packages/core/src/middleware/node-federation-middleware.ts) default to a 30% operator share, monthly periods, RUB and a minimum payout of 100,000 kopecks. You can choose weekly or twice-monthly periods. USD and USDT also have built-in minimums. Set `minimumPayoutMinorUnits` explicitly for other currencies. A settlement currency alone does not add provider support.

1. Reconcile fulfilled orders, verified refunds and fees. Use `/admin_period` with a UTC date in a completed period. Supply verified fee totals per revenue currency, including explicit zeros, and conversion ratios in minor units. For example, the synthetic ratio `XTR=200/1` means 200 settlement minor units per Star.
2. Check the preview's net amount, operator pool, unassigned amount and draft count. The hub allocates shares by captured credits served, excluding operator self-runs. An unowned node's allocation remains undistributed. Confirm the period with `/admin_confirm`.
3. Review drafts with `/admin_statements`. Prepare `/admin_statement approve` with the operator manager ID and period start date, then confirm. Approved balances carry forward until they meet the payout minimum.
4. For a manual transfer, verify the payment externally before using `/admin_statement record-paid` with the operator ID, payment reference and currency. Check the reviewed amount before confirming.

## Payouts and recovery

**Manual payout is the default.** Automatic processing requires `federation.automaticPayouts`, an application-provided `CAP_OperatorTransferProvider` and compatible recipient settings. Review the [example adapter and route configuration](../../examples/sales-report/README.md#operator-payouts). The example supports domestic Russian RUB payouts using card tokens or wallet numbers. Other countries need a provider advertising those routes.

The operator previews a preference with `/my_payout` and saves it with `/my_payout_confirm` in private chat. A positive cap limits each automatic transfer. Balances above it stay available for manual payment. The default `opaqueOnly` policy filters out identifiers such as wallet numbers.

Each transfer reserves approved statements under a durable ID. A timeout or pending response leaves the reservation open. Reconcile with the original provider and ID. **Do not pay the same statements manually while the outcome is uncertain.** A confirmed rejection releases the statements and resets the recipient configuration to manual. Disabling automatic processing stops new transfers. Reconcile outstanding reservations separately.

Run `pnpm --filter @cmd-hub/telegram-example run smoke --suite node-federation` after building to exercise simulated settlement. The [sandbox check](../../tests/integration/telegram/README.md#sandbox-verification) requires separate test credentials. Review the [release evidence](../releases/verification.md#outgoing-payout-sandbox) before planning live checks.
