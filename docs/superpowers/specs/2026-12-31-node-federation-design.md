# Node Federation

Node Federation is opt-in. The hub owns account data and determines which commands a provisioned node can serve. Operator access uses the hub’s shared account identity. See the [v2.0.0 overview](2026-11-19-cmd-hub-v2.0.0-overview-design.md#6-federation).

## Settlement decisions

- The operator pool defaults to **30%** of net period revenue, configurable via `federation.operatorSharePercent`.
- The default payout period is monthly. The configurable period also supports twice-monthly and weekly policies.
- The default settlement currency is **RUB**, with a minimum payout of **1,000 RUB**. USD and USDT each default to a minimum of 10 currency units. Other currencies require an explicit minimum in the currency’s minor units.
- Use master-confirmed exchange rates for each period, including Telegram Stars. Preserve the rates with the closed period. A missing rate prevents closing when that source currency has net activity. Round converted amounts down to settlement minor units.
- The pool uses fulfilled order revenue less verified refunds and fees, allocated by captured credits served. Operator self-runs are excluded. Remaining minor units go to the largest remainders with a stable node ID tie-break. An unowned node’s allocated amount stays undistributed.

## Implementation progress

- Applications can opt in by installing `NodeFederationMiddleware`. `node-add --operator <telegramId>` links provisioning to an existing active account. `--allow-command` restricts that node to a comma-separated list. Existing records without an allowlist retain their eligibility. Node selection and the master availability overview apply the restriction. Masters can change it with the confirmed `node-commands` operation.
- In a private Telegram chat, `/mynode` returns the authenticated operator’s own node status and identifiers. With `federation.applicationsOpen` set, `/become_operator` records a Telegram application. Master review uses the existing confirmed and audited admin operations. Provisioning credentials are issued through the trusted local CLI.
- The optional `CAP_InvocationSessionSeeder` supplies command-, node-, and manager-scoped JSON data. Tagged seeds use the existing gRPC blob and are capped at 64 KiB. One-shots receive `sessionSeed`. Service constructors receive `sessionData`. The hub verifies that the selected node advertises support before sending a seed.
- Captured credit facts store the serving node and the operator identity at dispatch. Reporting uses a half-open settlement time range, excludes self-runs, and ignores released credits and credit corrections.
- The settlement calculation converts configured rates using integer arithmetic and allocates the pool deterministically.
- `/admin_period` previews a closed UTC calendar window using verified ledger revenue, explicit fee totals by currency, and master-entered exchange rates. Confirming it persists the period and draft statements atomically. Use ratios in minor units, for example `XTR=200/1` for 200 settlement minor units per Star. Supply a fee total for each revenue currency, including explicit zero where applicable.
- `/admin_statements` lists drafts. The confirmed `/admin_statement` operation approves statements and records a manual payout by reference. Approved amounts carry across periods until they meet the minimum. The confirmation checks the reviewed payout amount against the current approved balance and retains each statement’s original currency. `/mynode` includes the operator’s own statements.


## Hub-managed service sessions

Set `federation.managedSessions` to a map from command names to exact dot paths. A service can use an empty array when it needs a run-local session with no persistent fields.

```json
{
  "federation": {
    "managedSessions": {
      "federation_counter": ["state.count"]
    }
  }
}
```

The hub resolves the active account and its selected session using the hub’s service store. It projects only declared paths from the account and session layers. An opted-in `BaseCommandService` uses that snapshot in an invocation-local store. The hub applies allowed JSON patches to the bound session layer and acknowledges each write after storage succeeds. Account-layer writes are unavailable in this mode. For concurrent runs, the last committed write to a field wins.

Each snapshot or patch is limited to 64 KiB. A managed call requires a node advertising the managed-session capability. Transmission errors fail the run without falling back to shared user storage. Legacy services retain their original storage path until enabled per command. The staging counter runs twice on a node without the user database and verifies that the excluded field stays out of the hub storage.


## Operator payout settings

In a private Telegram chat, `/my_payout` previews a change for the authenticated operator and `/my_payout_confirm` saves it. Preferences are per currency and default to manual. Automatic mode requires a supported recipient identifier and a positive per-transfer cap in minor units. The preview masks the ID.

Automatic processing requires `federation.automaticPayouts` and an application-published `CAP_OperatorTransferProvider`. It processes only master-approved statements that meet the payout minimum and fit within the operator’s cap. A balance above the cap remains available for manual payout. Each automatic transfer reserves the included statements under a durable transfer ID before calling the provider. The provider must deduplicate that ID. A pending result or timeout keeps the reservation for reconciliation with the same provider. A confirmed rejection restores the statements and returns that recipient configuration to manual. Disabling automatic mode stops new transfers, while an already reserved transfer stays eligible for reconciliation when its provider is enabled.

Production transfer credentials stay with the host adapter. Each hub can select a provider, sender country, settlement currency and recipient methods per country. The default privacy filter admits only opaque identifiers for providers with routes. The [Telegram host](../../../examples/telegram/README.md#operator-payouts) includes a YooKassa adapter for domestic RUB card tokens and wallet numbers. Other countries require a provider declaring the applicable routes. Stripe remains a possible future host adapter.

The YooKassa test gateway verified both recipient methods, rejection, approval and cap checks, currency restrictions, recovery after a simulated lost response and restart, and a real status lookup following simulated pending visibility. A metadata search recovered the same payout ID outside the simulated retry window. MongoDB retains the reservation time, route and pending provider reference.

The staging preset uses a fake provider that reports pending once and paid on retry.

## Remaining integration

- Configure the allowlists for each hosted service and migrate its deployment off shared user storage after verifying its state paths.
- Keep automatic payouts off until the deployment has verified its live gateway, recipient onboarding and applicable provider limits. No live transfer was attempted.
- CLI issuance currently provides node credentials for out-of-band delivery. Earlier remote runs and renewals without attribution or a payment timestamp have no federation history to replay.


## Verification

- `pnpm run build` and `pnpm run test`, including dependency checks.
- The default Telegram Workflows, Billing and Credits, and Node Federation staging smoke presets use temporary MongoDB and gRPC. The federation preset covers application review, ownership, a seeded invocation, attribution, statement closure and approval, and recording a simulated manual payout.
- Telegram startup regression coverage uses the real Telegram adapter through hub attachment. Only the bot launch is stubbed. Hub administrative and operator commands register outside command sequences after Telegram initializes its dispatcher.
- The workspace test run passed with 532 tests, dependency checks, and all three staging smoke presets. The simulated transfer verified approval, durable pending state, retry under the same ID, and payment reconciliation.


### End-to-end settlement check

The Node Federation smoke reconciles simulated YooKassa and Stars purchases and a partial merchant refund, spends the purchased credits through the hub dispatcher and a local gRPC node, and verifies capture attribution to the node owner. It then closes the period and checks the operator statement and payout. The scenario runs this chain for manual payout and for an automatic payout whose simulated provider reports pending before confirming payment.
