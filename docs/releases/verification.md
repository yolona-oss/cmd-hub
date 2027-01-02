# What we verified for v2.0.0

[Documentation](../README.md) · [Release notes](v2.0.0.md)

[PR #19](https://github.com/yolona-oss/cmd-hub/pull/19) promoted `00bb5bd` to `main` at `6baf37b` on 2027-01-02. [Main CI](https://github.com/yolona-oss/cmd-hub/actions/runs/53209533442) passed. Local release checks covered the build, 638 tests, package coverage thresholds, dependency declarations and nine smoke checks.

All seven published `2.0.0` archives matched the reviewed builds byte for byte, including their package READMEs. The [isolated consumer](../contributing/publishing.md) compiled with strict TypeScript checks and passed the simulated Telegram scenario. At release, both `latest` and `next` resolved to `2.0.0`. A fresh unversioned installation selected that version for all seven packages.

**Deployment checks remain open.** No live Telegram walkthrough, real payments, production payouts or deployment restore took place during release verification. The results below distinguish local simulations from the outgoing payout sandbox.

## Telegram walkthrough

**No live Telegram bot or client was tested for this release walkthrough.** On 2027-01-01, the local walkthrough used `97ccfdb`. Telegram updates, downloads and Bot API calls were simulated. The smoke scenarios used a local hub, node, gRPC and temporary MongoDB. See the [reproduction checklist](../../tests/integration/telegram/README.md#local-telegram-release-checklist).

| Local exercise | Expected | Observed |
| --- | --- | --- |
| English and Russian generated forms | Show the localized file review and release the staged document after execution | Both locales accepted the attachment and cleaned it up once. A separate GridFS smoke delivered all 18 bytes to the node. |
| Batch correction and duplicate confirmation | Discard an edit, accept the correction and run each command once | Both locales produced one summary, retained the preset and reopened the original draft. |
| Draft recovery | Keep only allowed answers and isolate drafts by account and bot | A new flow restored the allowed answer. A separate storage test disconnected MongoDB and reopened the draft with a fresh repository. |
| Typed commands and concurrent jobs | Dispatch named arguments and isolate each account's saved count | The dispatcher greeted Ada and Анна. Both concurrent counters saved three steps. |
| Master pagination | Preserve rows across pages and handle an invalid page | All ten probe commands appeared once across two pages. Page 999 returned the first page. |
| Forbidden actions | Deny a regular tester access to availability and ban preparation | Neither command succeeded. No report or confirmation appeared and the target remained active. |

Client rendering, real update delivery, live file transfers, panel behavior on devices and a full bot process restart remain unverified.

## Outgoing payout sandbox

The YooKassa test gateway covered domestic RUB payouts to card tokens and wallet numbers. It did not process incoming purchases. The following checks combined gateway calls and local failure injection.

| Exercise | Environment | Observed result |
|---|---|---|
| Concurrent initial reservations and an aborted settlement transaction | Temporary MongoDB replica set | Both workers reserved the same ID. Rollback preserved the provider reference and blocked manual duplication. The retry settled once. |
| Two payout workers, rotated credentials, gateway replacement and HTTP failures | Simulated payout responses, temporary MongoDB | Retries used the original body and key. Changing the gateway could not take over a reservation. |
| Wallet settlement and cancellation | YooKassa test gateway, temporary MongoDB | After a simulated lost response, delayed status and failed settlement write, polling the original payout recovered payment. A separate canceled payout returned to manual mode. |

Run the [federation smoke and payout sandbox](../../tests/integration/telegram/README.md#sandbox-verification) separately. The merchant test shop and isolated HTTPS callback remain unverified. The test payout gateway exercises outgoing transfers only.

## Provider reconciliation

**Local testing only.** The [reconciliation fixtures](../../tests/integration/telegram/src/provider-reconciliation.ts) use simulated provider responses with the SDK payment adapters, a temporary MongoDB replica set and a local gRPC node. No live Telegram client, Stars account, YooKassa merchant shop or HTTPS callback was exercised. The earlier payout gateway results above cover outgoing transfers separately.

| Exercise | Environment | Observed result |
| --- | --- | --- |
| Incoming checkout, interrupted lookup, recovery poll and payment replay | Simulated merchant responses, temporary MongoDB | The failed lookup granted nothing. Polling granted 12 credits once. |
| Partial refund replay and review | Simulated merchant responses, temporary MongoDB | A 25-kopeck refund on a 100-kopeck order produced one review. Approval reversed three credits and left nine. |
| Malformed identifiers, numeric amounts, contradictory cancellation and paid flags | Simulated merchant responses | Unverified payment details stay pending. Invalid refunds cannot reverse credits. |

The full reconciliation scenario produced the following totals.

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

Before enabling a deployment, repeat the [local checklist](../../tests/integration/telegram/README.md#local-provider-reconciliation) against the intended provider test environments with isolated callbacks. Compare receipts, grants, subscription terms, review queues, net revenue and settlement references. Keep unresolved cases open and unverified integrations disabled. Never retry a transfer manually until the original settlement is known.

## Migration rehearsal

The [MongoDB rehearsal](../../plugins/storage/mongo/src/migrations/__tests__/migration-rehearsal.test.ts) at `70b4a39` used Node 24.24.0, pnpm 10.33.0 and MongoDB 7.0.24 on loopback. It copied a stopped synthetic standalone database and restored separate upgrade and rollback copies. The [operator runbook](../identity-migration.md) includes the reproduction steps.

| Stage | Expected and observed result |
| --- | --- |
| v1 inventory | 41 documents across nine collections. Five managers each had an account, module, session, alias, configuration, history entry and pending deletion. There was one invitation. |
| Blocked plans | Missing classifications, ambiguous account ownership, shared modules and shared sessions each blocked apply before any document or index changed. The shared-module case originally deleted data still referenced by a retained account. The migration now rejects that plan. |
| Upgrade | 24 documents remained. Both Telegram managers and the local CLI retained their account IDs, settings, aliases, history and sessions. One missing account link was repaired. The web admin, invite signup and their data were removed. The unique user ID, Telegram identity and account owner indexes passed inspection. |
| Repeat | The second apply found zero legacy managers. Documents and indexes matched the first result. Each retained account loaded its own saved service data. |
| Rollback | **815 ms** from copying the untouched backup through database startup, inventory comparison, v1 storage checks and a final comparison. All 41 documents and original indexes matched. Upgrading this copy again reproduced the first upgrade. |

The separate v1 process used the storage package built from `9b7906b` with automatic collection and index creation disabled. Before backup and after restore, it loaded all five managers, checked the legacy administrator and read settings and saved sessions for all four linked accounts. The intentionally missing link remained absent on v1.

**Deployment verification remains open.** No deployment snapshot, deployment configuration or live bot was used. This small local timing excludes writer shutdown, traffic switching and transaction reconciliation. Require a timed isolated restore using the deployment's own backup, matching v1 build and configuration, and application smoke checks before cutover. A failed restore blocks that deployment.
