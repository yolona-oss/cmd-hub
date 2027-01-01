# Administration and Operator Tools design

Status: shared operator commands, audit, node lifecycle, campaigns, and availability are implemented. Verified with the isolated staging preset.

## Goal and scope

Give the hub master auditable Telegram controls for account, billing, and node administration. Reuse guided forms and the account and role rules in [Identity and Access](2026-12-29-identity-and-access-design.md). Billing controls require the optional [Billing and Credits capability](2026-12-30-billing-and-credits-design.md). Expose grant and campaign setup, plans, prices, promos, refund and chargeback review, and billing statistics through master-only controls. Operator ownership, applications, revenue, statements, and payouts require Node Federation. Design the operator menu against that capability boundary and enable its actual actions when the capability exists.

## Current integration points

- `packages/core/src/ui/command-processor/dispatcher.ts` enforces roles on invocation. Administrative mutations must also resolve current privileges before writing.
- `plugins/ui/telegram/src/telegram-ui.ts` builds the private menu and generated forms. Additional administration screens should use the existing typed command route and review step.
- `packages/common/src/types/node-record.ts` and `packages/transport/src/registry/cmd-node-registry.ts` represent node registration and live state. The provisioning CLI already approves nodes. Telegram approval should use the same domain rules, regardless of entry point.
- `docs/superpowers/specs/2026-12-29-identity-and-access-design.md` describes the command catalog and access boundaries for the availability overview.

## Decisions for approval

| ID | Topic | Proposed default |
|---|---|---|
| A1 | First delivery | Confirmed: provide equivalent master operations in Telegram guided forms and the trusted local CLI, backed by shared authorization and domain operations. Cover account search, ban and unban, credit adjustments, campaigns, plans, prices, promos, refund and chargeback review, node status and approvals, and hub statistics. |
| A2 | Privilege and mutation controls | Confirmed: require confirmation for every administrative mutation in Telegram and the local CLI. Require a reason for bans, credit corrections, and node disablement. Reject bans of accounts on the master allowlist through administrative commands. Use the existing master and trusted local CLI authorization paths. Commit audit records with mutations where storage supports the same transaction. |
| A3 | Node operations | Confirmed: allow approval, disablement, and re-enablement of nodes provisioned for the current hub. Keep certificate issuance in the CLI. Both disable modes stop new assignments. The default allows current invocations to finish. Forced disable requests cancellation of current invocations and applies the billing interruption and checkpoint rules. |
| A4 | Availability | Confirmed: provide a read-only master view of the current hub, its nodes' registration and connectivity, eligible serving nodes per catalog command, and reasons a command cannot run. Include reachability checks for an explicitly configured list of other hubs. These checks are observational and do not register nodes or route work across hubs. |
| A5 | Operator and federation actions | Confirmed: this stage implements master tools and the availability overview. The operator cabinet, applications, earnings, and payouts belong to Node Federation. Use ownership-scoped reads and actions at that boundary. |
| A6 | Statistics and audit data | Confirmed: show fulfilled purchases and refunds grouped by currency, active subscriptions, and captured credits. Audit actor, action, target, time, reason, and safe before and after values. Exclude secrets and raw payment payloads. Audit retention defaults to one year and is configurable. |

## Confirmed campaign requirements

The master can create time-limited credit campaigns in the admin menu and target configurable user groups. Supported audience criteria include all accounts, account age (for example, under seven days), active subscription, and command usage frequency. Implementation defaults: count completed runs of selected commands over a configured lookback window. Show the audience size before confirmation and grant at most once per campaign and account.

## Implementation sequence

1. Add role rechecks and audited mutation boundaries. Verify attempts from users, operators, banned accounts, and expired or replayed confirmations.
2. Add guided account and billing forms. Verify grant and reversal behavior through the ledger and plan edits through version creation.
3. Reuse the node lifecycle operations and add the current-hub availability screen. Verify that disabled nodes stop receiving new work and that active providers remain eligible.
4. Add statistics and optional capability visibility checks. Run the full build, tests, and an isolated staging scenario covering a master mutation and its audit record.

## Rollout

Exercise mutations against temporary staging accounts, plans, balances, and nodes. Enable the menus only when their required capabilities are present. Preserve audit and domain records across a rollback.


## Overnight progress

- The trusted local CLI and Telegram dispatcher register shared administrative commands when the audit capability is available. The access policy rechecks current privileges at confirmation. Confirmation is bound to the actor and interface, lasts five minutes, and is consumed once. Bans, signed credit corrections, and node disablement require a reason. Administrative bans reject accounts on the master allowlist.
- Account search, versioned plans, prices, promos, refund review, billing statistics, and campaign preview use the normal typed command route. Campaign audiences support all active accounts, account age, active subscription, and completed-command frequency. The preview snapshots candidate account IDs. Each grant uses the confirmation ID and account key for replay safety.
- Approve, disable, and re-enable use the registry's guarded lifecycle transitions. A disabled node becomes ineligible for new work. Forced disable asks its active invocations to cancel after the state and audit transaction commits. Reservation settlement honors stored checkpoints.
- Mongo replica-set and sharded deployments commit audit records with domain changes. Standalone Mongo supports administrative account and node changes with separate audit writes. `storage.adminAuditRetentionDays` defaults to 365 days. Operator availability reports current nodes and providers, and uses bounded HTTP HEAD checks for `access.observedHubs`.
- The focused operator test verifies current authorization, actor binding, replay, and master protection. The Billing and Credits staging preset uses temporary accounts to verify confirmation, replay rejection, and one persisted audit record without production credentials. Federation administration remains scoped to the Node Federation workstream.

- The staging scenario also disabled an active node, observed rejection of new work without losing credits, re-enabled the node, then forcibly cancelled a paid run after a persisted checkpoint. The checkpoint charge remained captured.
- Verification passed with `pnpm run build`, `pnpm run test` (including dependency checks), and `pnpm --filter @cmd-hub/telegram-example run smoke --suite billing-and-credits`.


## Plan lifecycle and failure references

The master can archive or restore a plan with `/admin_prepare plan-archive <plan>` or `/admin_prepare plan-restore <plan>`, followed by `/admin_confirm`. The plan's versions and prepaid terms remain intact. Archive blocks new renewal quotes and orders across all versions. Payments on orders prepared before archive can still complete. Publishing a newer version leaves the plan archived until a master restores it. Both changes use the ordinary administrative audit transaction.

Unexpected command and Telegram handling failures display a short reference also present in the process log. Remote execution failures log their reference on the serving node. Expected validation and explicit service messages keep their normal display.

## Statement review and command registration, 2027-01-01

Billing and settlement commands now register separately. OperatorTools owns authorization, confirmation expiry, actor and UI binding, and the audit transaction. The refund preview identifies renewals and explains whether approval will revoke the term.

Statement approval looks up the requested operator and period directly. The recent earnings view still returns at most 24 periods. A MongoDB regression test creates 25 periods, checks ownership and approves the oldest draft exactly once.

## Availability pages, 2027-01-01

The [availability command](../../telegram-flows.md#checking-availability) returns a single bounded page. The bare command remains the first-page entry point after rollback. Telegram limits the report to private chats. Authorization runs before reading the registry and again before replying after any configured hub probes.

The report shares registry state, command allowlist and interface eligibility checks with dispatch. It also compares advertised commands with admitted pool members to explain catalog mismatches. It reads the pool without advancing round-robin selection. Each page reflects current data.

The [operator tests](../../../packages/core/src/cmdhub/__tests__/operator-tools.test.ts) exercise the typed dispatcher with a simulated Telegram context. They reach 61 nodes and 52 providers of one command across pages, cover empty and unavailable commands, compare provider selection, revoke access between requests and during a probe, and simulate reachability failures. Live Telegram client verification remains open.
