# Billing and Credits design

Status: opt-in billing, Telegram Stars checkout and renewals, promos, batch funding, and reservation recovery are implemented with local verification. See the remaining integration boundaries below.

## Goal and scope

An application can opt into credit billing for hub commands. Accounts can inspect balances, acquire credits through supported providers, and run paid commands under plan and balance limits. An application without billing continues to use the framework's existing dispatch path. This workstream follows [the v2.0.0 overview](2026-11-19-cmd-hub-v2.0.0-overview-design.md) and [Identity and Access](2026-12-29-identity-and-access-design.md). The full administration menus, federation revenue distribution, statements, and payouts have their own workstreams.

## Current integration points

- `packages/core/src/cmdhub/command-catalog.ts` owns command declarations and provider eligibility. Pricing belongs to the hub.
- `packages/core/src/ui/command-processor/dispatcher.ts` checks access before local or remote invocation. Billing needs one reservation at the actual execution boundary, shared by Telegram, web, and other eligible entry points. Listing commands, opening forms, and editing arguments must have no billing side effects.
- `packages/core/src/ui/command-processor/remote-invoker.ts` distinguishes a confirmed completion from an uncertain stream. A run identifier must survive provider retries and bind settlement to the node that completed the run.
- `plugins/storage/mongo/src/middleware/mongo-storage-middleware.ts` publishes the storage connection. The billing plugin can use that connection for ledger, order, and subscription transactions.
- `plugins/ui/telegram/src/telegram-ui.ts` owns guided form submission and batch execution. Each batch item uses the underlying dispatch path. Telegram can render the charge quote, balance, and top-up actions from billing capability results.

## Decisions for approval

| ID | Topic | Proposed default |
|---|---|---|
| 1 | Night scope and payment providers | Confirmed: implement ledger, plans, subscriptions, purchases, promo redemption, provider ports, a deterministic test provider, Telegram billing screens, and adapters for Telegram Stars and YooKassa. Define a shared interface for crypto payments and defer the concrete crypto adapter. Use fixtures or sandbox checks for provider verification. |
| 2 | Pricing and plan eligibility | Confirmed: eligible commands consume the subscription allowance while it is available. Unlimited subscriptions have no usage allowance to exhaust. When there is no subscription or its allowance is exhausted, a command can run on credits if credit execution is enabled at the application, service, and command levels. A disable at any level blocks the credit path. The current proposed price unit is whole credits per run. |
| 3 | Balance and spending | Confirmed: credits have two types. Ordinary purchases are non-expiring. Coupon and campaign grants, including trials for new users, are time-limited. Always spend unexpired time-limited credits before non-expiring credits. Use earliest expiry first within the time-limited group and oldest grant first within the non-expiring group as implementation defaults. Campaign audiences are configured in Administration and Operator Tools. |
| 4 | Run limits and settlement | Confirmed: by default, release reserved credits and restore the subscription allowance on failure, cancellation, or interruption, including execution server, node, or hub shutdown. A command may declare a billable execution checkpoint. Once reached, the charge stands even if the run later fails, is cancelled, or is interrupted. Apply the same rule to credit charges and subscription allowance usage. Keep the reservation across an eligible retry. Make checkpoint and terminal settlement idempotent. |
| 5 | Subscription changes | Confirmed: plan changes take effect at renewal. Keep plan versions and enforce rollover rules at renewal. Use UTC for billing timestamps and windows. Preserve prepaid terms until expiry. Show the new price at renewal and require explicit consent before charging any price increase. Without consent the subscription expires at the end of the prepaid term. |
| 6 | Promocodes, refunds, and chargebacks | Confirmed: allow one promo code per purchase. Consume a purchase discount on fulfillment and consume direct grants on redemption, atomically with usage limits. Offer two configurable refund and chargeback review modes. By default, the master reviews every case. The alternative automatically processes cases when all affected credits remain unused and sends cases involving any spent credits to the master. Reverse unused credited value through ledger entries. Review controls the hub's response to a provider-confirmed chargeback. |
| 7 | Top-up and batch behavior | Confirmed: show item-level quotes and a batch total after applying available subscription allowance. Offer both configurable modes. By default, wait for the full shortfall to be funded, refresh the quote, and require explicit confirmation of the whole batch. In partial mode, execute the covered items in selection order and offer top-up for the remaining items. Recheck access, prices, allowance, and balance before executing the remaining items and require explicit confirmation. Each item reserves and settles independently. |
| 8 | Rollout and operator access | Confirmed: billing is disabled by default. When enabled it requires a transaction-capable Mongo deployment. Overnight checks use temporary MongoDB, the deterministic test provider, and simulated Stars and YooKassa responses. Production credentials and deployment are deferred. |

## Confirmed credit rules

- An eligible subscription covers execution within its allowance. Unlimited subscriptions have no usage allowance to exhaust.
- Credits can fund a run without a subscription or after a subscription allowance is exhausted. An application, service, or command can disable credit-funded execution. A disable at any of the three levels blocks payment with credits.
- Ordinary purchases grant non-expiring credits. Coupon activation, trials for new users, and campaigns grant time-limited credits.
- Spend usable time-limited credits before non-expiring credits.
- The master configures campaigns in the admin menu and can issue time-limited credits to groups. Examples include all accounts, accounts younger than one week, users with an active subscription, and groups based on command usage frequency. See [campaign requirements](2026-12-30-administration-and-operator-tools-design.md#confirmed-campaign-requirements).


## Implementation sequence

1. Add the optional capability contract and a Mongo ledger. Verify concurrent reservations, expiry and reversal, and idempotent replay against a replica set.
2. Connect one dispatcher execution path across local and remote commands. Verify a successful paid run, a failed run, a duplicate request, interruption, and unchanged execution with billing disabled.
3. Add versioned plans, entitlements, limits, and subscription transitions. Verify rollover, expiry, renewal, proration, and caps with a controlled clock.
4. Add orders, provider confirmation, reconciliation, and promos. Verify replayed and mismatched confirmations with the deterministic provider, and concurrent promo redemption.
5. Connect Telegram price display, balance, and purchase and top-up review. Verify the guide flow end to end using fake Telegram updates and a local hub and node.
6. Implement and verify the explicitly selected real provider adapters with documented sandbox or fixture checks. Run the full build, test suite, dependency check, and staging smoke test.

## Night implementation boundary

Use the agreed overnight scope and test environments in decisions 1 and 8. Any separate billing workstream after the five current workstreams remains a future planning item.

## Integration within the current workstreams

- Administration and Operator Tools exposes master controls for billing, including grants, campaigns, plans, prices, promos, refund and chargeback review, billing statistics, and audit records. Authenticate each action and perform adjustments through the billing capability.
- Node Federation consumes captured credits attributed to the serving node and fulfilled and refunded order facts. Revenue pools, settlements, operator statements, and payouts remain federation responsibilities. Billing remains usable without federation.


## Rollout and recovery

Billing is explicitly enabled per application. Quiesce paid dispatch and provider fulfillment before a rollback. Preserve ledger and order records for reconciliation. Contract tests must cover retries across process restarts and the incomplete orders and holds left by a crash.

## Overnight progress

- Added `CAP_BillingLedger` and the Mongo implementation for replay-safe grants, available balance, atomic reservations, checkpoints, and terminal settlement. Reservations preserve each source grant's expiry on release. Mongo serializes ledger mutations per account.
- The storage setting `storage.billingLedger` defaults to false. Enabling it publishes the ledger and checks Mongo topology and session support at startup.
- Verified with pnpm 10.33.0. `pnpm run build` passed. The focused Jest suite `pnpm --filter @cmd-hub/storage-mongo exec jest --runInBand src/__tests__/billing-ledger.test.ts` passed using the cached MongoDB 7.0.24 binary and approved local port access. The ordinary sandbox attempt failed with `listen EPERM: operation not permitted 0.0.0.0`.
- The shared dispatcher reserves only after access and provider checks. Pricing lives in `commandCatalog.billing.prices` and applies when `storage.billingLedger` is enabled. Service-level credit rules use the service key on each priced command. A trusted caller may provide a stable `billingRunId` when resubmitting the same run. Otherwise the dispatcher generates a UUID. Successful runs capture and failed or interrupted runs request release. Paid hub one-shots may await the optional fourth argument's checkpoint method.
- Hub shutdown stops admitting paid runs and requests release of pending and active reservations before disconnecting storage. The ledger honors any persisted checkpoint when releasing. The remote node waits for a gRPC acknowledgement sent after durable checkpoint persistence. Expired lease recovery is described below.
- The ledger stores immutable prepaid terms with plan IDs, versions, UTC boundaries, optional command eligibility, and finite or unlimited allowance. A finite reservation uses one allowance unit. Eligible allowance takes precedence over credits, including when credit execution is disabled. Prepaid terms can be scheduled next to one another and overlapping terms are rejected.
- `pnpm run test` and `pnpm --filter @cmd-hub/telegram-example run smoke` passed using the cached MongoDB 7.0.24 binary and approved local ports. The focused replica-set suite passed four tests. The final focused dispatcher and identity suite passed eight tests, including shutdown as a reservation is acquired. The staging smoke exercises the existing remote document path.
- Purchase fulfillment validates provider, currency, and amount. It records the unique provider charge and grants non-expiring credits in one transaction. Refund review can preview the result without reversing credits, or automatically reverse unused grants. A grant with a pending reservation is treated as used for automatic review. A reversed grant cannot regain credits during reservation release.
- The deterministic test provider operates in memory. The Telegram Stars adapter prepares an XTR invoice and maps a successful payment received through the authenticated Bot API update path to payment facts. The YooKassa adapter handles RUB redirect checkout and re-reads payment status from YooKassa before reporting a confirmation. These adapters passed fixture tests. No production credentials were used. The shared crypto provider interface has no concrete adapter. Provider references are the [Telegram Stars documentation](https://core.telegram.org/bots/payments-stars) and [YooKassa payment process](https://yookassa.ru/developers/payment-acceptance/getting-started/payment-process).
- The full workspace build and `pnpm run test` passed again after adding the remote checkpoint protocol and the provider and Mongo fulfillment tests. The bundled gRPC compiler was absent, so the node binding was regenerated with the installed system protoc and workspace ts-proto. The gRPC checkpoint test verifies that the node waits for the acknowledgement.
- The new `pnpm --filter @cmd-hub/telegram-example run smoke --suite billing-and-credits` passed against a temporary MongoDB replica set and a real local gRPC node. It checks simulated purchase replay, failure before and after the checkpoint, a successful paid run, and insufficient balance.
- The dispatcher renews paid reservations every 30 seconds. On startup and every 30 seconds, the hub settles reservations whose two-minute lease has expired. A persisted checkpoint captures the charge. Other expired holds are released. A remote invocation uses one bound provider, with eligibility checked before opening the stream.
- Plans are immutable by ID and version. Renewal quotes show the latest applicable version and require an explicit matching approval for a price increase or currency change. Verified payments schedule a contiguous next term, or a new term at payment time after expiry. Finite plans can roll unused allowance into a renewed term up to the configured cap. Existing paid windows are kept intact, so renewal applies no mid-term proration.
- Telegram provides `/credits`, `/redeem`, `/renew`, and `/paysupport`. The hub verifies the current account and checkout amount before claiming a Stars checkout. Each order accepts one distinct pre-checkout attempt. The ledger checks the successful payment receipt and prevents replay. A promo can grant expiring credits or apply one purchase discount. Discount capacity is held when a checkout order is prepared and counted as used when fulfilled.
- The guided review shows the current single-run price and per-item batch pricing, applies allowances in selection order, and refreshes the quote before confirmation. `telegram.billingBatchMode` defaults to `full`. In `partial` mode funded entries run in selection order and unfinished entries remain available for top-up and reconfirmation.
- Applications can use `BillingPaymentIntake` for YooKassa purchase and renewal links. The optional `YooKassaReconciliationMiddleware` publishes that intake under `CAP_YooKassaIntake` and polls persisted payment references. Only verified provider cancellations release promo holds.
- Telegram Stars receipt and refund updates feed the ledger directly. `storage.billingRefundMode` defaults to `review`. In `auto-unused` mode a verified full refund automatically reverses unused credit. Spent or held value goes to master review.
- A Stars payer can run `/credits_reconcile` in a private chat to recover verified incoming receipts for their own orders. The command accepts a page offset and checks at most 100 records. Missing entries never cancel a claimed order. See [Telegram Bot API transaction history](https://core.telegram.org/bots/api#getstartransactions). Unclaimed Stars orders expire after one hour and release their promo capacity. The application still supplies hosted payment credentials and registers its HTTPS callback in the provider account.
- Telegram runs background Stars receipt recovery when billing and the system config repository are available. `telegram.starsReconcileIntervalMs` defaults to 60000. Set it to 0 to disable the scan. Each cycle processes up to five pages, keeps its position per bot in storage, and revisits the first page when continuing an older sweep. It verifies the Telegram purchaser, pending order, currency and amount before fulfillment. A failed page is retried in a later cycle. Refund updates retain the existing review path.

## YooKassa notifications and adjustments

Install `new YooKassaReconciliationMiddleware(provider)` on the same hub as the billing ledger, using a host-configured `YooKassaPaymentProvider`. With WebUI installed, the hub accepts `POST /api/billing/yookassa/notifications`. Register the HTTPS URL for payment success, payment cancellation, and refund success. The endpoint trusts only the object ID and verifies it against the provider API before changing billing state. Temporary failures may be retried. See [YooKassa HTTP notifications](https://yookassa.ru/developers/using-api/webhooks).

Verified partial refund receipts are recorded once by provider refund ID, and their monetary amounts reduce period revenue. The default `storage.billingPartialRefundMode=review` leaves the credit adjustment pending for master review. Approval uses the proportion of cumulative refunded money, rounded down to whole credits, and subtracts earlier reversals. In `proportional` mode this calculation applies automatically while the affected grant is unused and unreserved. A review whose amount changed requires a fresh confirmation. When the remaining affected credits cannot cover the proportional debit, the case stays in review.

YooKassa documents disputes in its merchant cabinet. A master uses the confirmed `chargeback-report` operation to record a verified full chargeback against a fulfilled order, with the provider case reference and a reason. The ordinary refund review policy applies. A chargeback overlapping previously recorded partial refunds needs separate reconciliation. See [YooKassa disputed payments](https://yookassa.ru/docs/support/merchant/payments/disputes).

### Final staging verification

- `pnpm run build`, `pnpm run test` (including dependency checks), and `git diff --check` passed during the overnight implementation.
- Both `pnpm --filter @cmd-hub/telegram-example run smoke` and the same command with `--suite billing-and-credits` passed. The billing preset also verified audited account changes, confirmation replay, node disable and re-enable, and forced cancellation after a captured checkpoint.
- YooKassa refund verification re-reads the refund and its original payment. The ledger can classify a provider-confirmed full reversal as a chargeback for review. Sources are the [YooKassa refunds API guide](https://yookassa.ru/developers/payment-acceptance/after-the-payment/refunds) and the [Telegram Bot API](https://core.telegram.org/bots/api#refundedpayment).

### YooKassa integration verification

- The workspace build and test run passed with 541 tests and dependency checks. The default Telegram Workflows, Billing and Credits, and Node Federation staging presets passed.
- HTTP route tests exercise the opt-in endpoint with the real WebUI server. Provider fixtures cover successful and canceled payments, delayed verification, polling, partial refund replay, both partial credit modes, and confirmed chargeback review. No live provider credentials were used.

### Ledger and interruption checks

- The hub checks the credit ledger during the first recovery cycle after startup and every 24 hours thereafter. It reads a consistent snapshot of grants, partial reversals, active reservations, and captures. The check is read-only. Discrepancies appear in the hub log and master billing statistics. A running Telegram adapter also sends the discrepancy counts to the configured master accounts. `/admin_billing_reconcile` runs the check on demand.
- A remote command explicitly declared `retryable: true` in the hub catalog can retry once on a different eligible node after an interrupted stream. The retry keeps the invocation ID and billing reservation, rechecks current access, and binds captured credits to the serving node. Validation failures, operator stops, forced cancellations, checkpoints, managed sessions, and file output prevent replay. Use the flag only for operations safe to repeat.
- Final v2.0.0 regression passed with 546 tests, dependency checks, and all three staging smoke presets. Added coverage for scoped Stars receipt recovery, detection of credit balance discrepancies, and a single eligible retry with the same invocation ID and reservation. Production payment and payout integrations remain host deployment steps.

### cmd-hub v2.0.0 release candidate verification

- The workspace build, dependency check, 548 tests, and all three local Telegram staging presets passed. The added coverage exercises archived renewals and Stars history pagination across a failed provider request.
- Billing and Credits smoke verifies a user-facing reference for a thrown remote command. Node Federation smoke verifies archived and restored plan state, actual paid dispatch, and payout statements for the serving operator.
- Live rollout requires the customer-specific identity migration, configured provider credentials and HTTPS callback, and a production smoke with the selected hub and nodes.

## Renewal recovery and refunds, 2027-01-01

The Mongo ledger delegates to modules under `plugins/storage/mongo/src/repos/billing/`. They share the account lock and transaction in `BillingStore`. Quotes and reservations use the same eligibility, rollover and remaining allowance calculation. The dispatcher checks access before calling `BillableExecution`. Hub maintenance stops new billing and payout ticks and drains work in progress before shutdown.

A verified refund on a fulfilled renewal reduces period revenue when recorded. The original payment remains intact. Replayed notifications do not deduct money twice. The master reviews renewals even in automatic credit refund mode. A partial refund leaves the term active. Approval of a full refund revokes that term, excludes its remaining allowance from future rollover calculations and preserves other paid terms. The approval amount must still match the cumulative refund. Previously captured runs remain recorded.

A new Stars renewal confirmation can replace an interrupted checkout after one hour. For an existing claim with no timestamp, the first retry starts the hour. The bot checks transaction history through the last page before closing the old unpaid order. A matching receipt blocks replacement and triggers reconciliation. A failed or timed-out scan leaves the claim in place. The ordinary single-page `/credits_reconcile` command cannot cancel an order. If payment arrives during the scan, the conditional MongoDB update preserves the paid order.

Repeated delivery of the same Stars pre-checkout query preserves the original claim time. If the plan changes before checkout begins, the customer can confirm a fresh quote. MongoDB retires the obsolete invoice and inserts the replacement in one transaction. This requires a new order ID and an old Stars order with no checkout claim, payment reference or recorded payment. An unchanged quote reuses the pending order. MongoDB regression tests cover price consent, duplicate delivery at the one-hour boundary and a checkout racing replacement.

Operational limits remain. A full history scan has a 15-second deadline. If the scan times out, use `/paysupport` before making another payment. Recovery records corrections when matched and leaves closed statements intact. Keep older hub writers stopped after recording a revocation because they cannot interpret the new field.

## Renewal disputes, 2027-01-01

The confirmed master operation `chargeback-report` accepts a fulfilled subscription renewal. A provider case can belong to only one purchase or renewal. A verified full dispute reduces period revenue once and enters the renewal review queue. Master approval revokes the affected term. Existing partial refunds still require separate reconciliation. The MongoDB renewal and ledger suites passed, including concurrent claims to one case.

## Stars receipt recovery, 2027-01-01

The MongoDB ledger matches authenticated refund messages and outgoing [Stars transactions](https://core.telegram.org/bots/api#startransaction) by account, provider charge, whole XTR amount and invoice payload when available. It stores unmatched refunds until the payment arrives. A previously returned payment creates no usable credits or term. Refunds on a fulfilled order follow the usual review policy.

The first verified payment for a renewal wins, including a delayed receipt for an earlier claimed invoice. An extra payment remains visible in gross totals and stays outside distributable revenue. The original term is unaffected. The bot defaults to `telegram.starsExcessPaymentMode: automatic` and requests [refundStarPayment](https://core.telegram.org/bots/api#refundstarpayment) for the extra charge. A five-minute claim prevents simultaneous requests. Only a positive provider response or verified reversal closes the balance. After a timeout, history reconciliation can retry the same charge. Keep background scans enabled or use `/credits_reconcile` with the appropriate page offset.

Set `telegram.starsExcessPaymentMode` to `review` to suppress automatic requests. A master uses `/admin_refunds` privately to identify the order and charge, checks the payer in Telegram transaction history and issues the refund through the provider. The bot reconciles the outgoing transaction. The usual refund approval command only adjusts access on fulfilled orders. Customers can see outstanding extra payments in `/credits`.

The workspace build and focused MongoDB, Telegram and core checks passed. Tests used local MongoDB and simulated Telegram responses, including an uncertain response followed by history confirmation. No real transfers were attempted.

## Stabilization checks, 2027-01-01

The concurrency tests sent 32 deliveries of one payment, raced 32 reservations against a finite balance and competed capture against release. Another test interrupted 48 simultaneous remote runs and verified that only runs before their billing checkpoint retried on a second provider. These are deterministic regression scenarios with simulated failures.

A clean local install with pnpm 10.33.0 passed the workspace build, 578 tests across 107 suites, dependency checks and six isolated Telegram smoke scenarios. The [workspace workflow](../../../.github/workflows/ci.yml) runs the same commands for pushes and pull requests targeting `dev` and `main`.

## YooKassa recovery checks, 2027-01-01

| Exercise | Environment | Observed result |
|---|---|---|
| Incoming checkout, interrupted lookup, recovery poll and payment replay | Simulated merchant responses, temporary MongoDB | The failed lookup granted nothing. Polling granted 12 credits once. |
| Partial refund replay and review | Simulated merchant responses, temporary MongoDB | A 25-kopeck refund on a 100-kopeck order produced one review. Approval reversed three credits and left nine. |
| Malformed identifiers, numeric amounts, contradictory cancellation and paid flags | Simulated merchant responses | Unverified payment details stay pending. Invalid refunds cannot reverse credits. |
| Concurrent initial reservations and an aborted settlement transaction | Temporary MongoDB replica set | Both workers reserved the same ID. Rollback preserved the provider reference and blocked manual duplication. The retry settled once. |
| Two payout workers, rotated credentials, gateway replacement and HTTP failures | Simulated payout responses, temporary MongoDB | Retries used the original body and key. Changing the gateway could not take over a reservation. |
| Wallet settlement and cancellation | YooKassa test gateway, temporary MongoDB | After a simulated lost response, delayed status and failed settlement write, polling the original payout recovered payment. A separate canceled payout returned to manual mode. |

Run the [federation smoke and payout sandbox](../../../examples/telegram/README.md#sandbox-verification) separately. The merchant test shop and isolated HTTPS callback remain unverified. The test payout gateway exercises outgoing transfers only.

## Local provider reconciliation, 2027-01-01

**Local testing only.** The [reconciliation fixtures](../../../examples/telegram/src/staging/provider-reconciliation.ts) use simulated provider responses with the SDK payment adapters, a temporary MongoDB replica set and a local gRPC node. No live Telegram client, Stars account, YooKassa merchant shop or HTTPS callback was exercised. The earlier payout gateway results above cover outgoing transfers separately.

| Scenario | Expected | Observed |
|---|---|---|
| Incoming YooKassa payments | Two successful receipts totaling 2,400 kopecks, one declined checkout excluded | Three refunds totaling 2,400 kopecks. Net revenue was zero. Replaying the decline changed nothing. |
| Full refund before payment | No spendable credits or new subscription term | Both order types initially returned `missing`. After the fix the payment and refund committed together. Replaying the payment after reopening the ledger returned `duplicate`. |
| Renewal recovery | Recover the missed payment once and keep access after a partial refund | Polling fulfilled one term. Reviewing 300 kopecks retained it. Reviewing the cumulative 1,200 kopecks revoked it and left the prior term intact. |
| Telegram Stars | Four receipts totaling 48 XTR, two returns totaling 24 XTR | Net revenue was 24 XTR. A replayed purchase issued five credits once. The remote command spent two, leaving three. |
| Late Stars renewal | Only one replacement term, with the extra charge excluded from revenue | The original charge stayed open until its return was recorded. Replay left the replacement term unchanged. |
| Stars reconciliation modes | Review mode never requests a refund. Automatic mode requires confirmation. | Simulated history with duplicate receipts triggered zero requests in review mode and one in automatic mode. A negative API response left the case pending. Outgoing history resolved it. |
| Operator settlement, separate federation fixture | A 30% share of 400,000 settlement minor units per period | After a 10,000-kopeck refund the ledger retained 300,000 kopecks and 1,000 XTR. The fixture converts each XTR to 100 kopecks with zero fees. Both the manual and simulated automatic paths settled 120,000 kopecks per period. |

The refund ordering fix requires a verified payment and a matching stored checkout reference. An unmatched refund needs reconciliation and redelivery. A partial return follows the configured review policy. A full return observed before delivery closes the new grant or term within the same transaction. Existing grants and terms remain subject to normal review.

Before enabling a deployment, repeat the [local checklist](../../../examples/telegram/README.md#local-provider-reconciliation) against the intended provider test environments with isolated callbacks. Compare receipts, grants, subscription terms, review queues, net revenue and settlement references. Keep unresolved cases open and unverified integrations disabled. Never retry a transfer manually until the original settlement is known.
