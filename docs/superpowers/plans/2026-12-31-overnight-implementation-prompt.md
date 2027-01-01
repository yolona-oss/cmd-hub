# Overnight implementation prompt

Paste the prompt below into `codex exec` from the repository root after the usage reset.

---

Continue cmd-hub v2.0.0 implementation in this repository. Read `AGENTS.md` first, then inspect `git status`, recent commits, and the current code. Preserve all existing user changes. Do not reset, discard, or overwrite unrelated work.

Use these approved sources of truth:

- `docs/superpowers/specs/2026-11-19-cmd-hub-v2.0.0-overview-design.md`
- `docs/superpowers/specs/2026-12-29-identity-and-access-design.md`
- `docs/superpowers/specs/2026-12-30-billing-and-credits-design.md`
- `docs/superpowers/specs/2026-12-30-administration-and-operator-tools-design.md`

The two 2026-12-30 specs contain the user's confirmed decisions. Treat those decisions as approved. Do not ask the user to repeat them. Resolve ordinary implementation choices from repository conventions and record any assumption in the relevant spec. Pause only for a material conflict or an action that requires user approval.

## Work order

1. Inspect actual repository state and identify which approved workstreams and implementation steps are already complete. Continue from the first incomplete step. Do not redo completed work.
2. Finish Billing and Credits end to end, including tests and build checks.
3. Finish Administration and Operator Tools after billing integration is verified.
4. Update both specs with implementation progress, exact checks run, and unresolved limitations. Keep the staging README and user-facing docs aligned with behavior.
5. Finish with a concise report of changes, checks, and any blocked work.

## Billing requirements

- Billing is optional and disabled by default. Existing applications without the billing capability must keep working.
- Support subscription allowances, unlimited subscriptions, and credit-funded runs. Credit execution may be disabled at application, service, or command level. A disable at any level blocks the credit path.
- Purchased credits are non-expiring. Coupon, trial, and campaign credits are time-limited. Always spend usable time-limited credits first.
- Reserve allowance or credits atomically at dispatch. On failure, cancellation, interruption, or hub/node/server shutdown, restore the reservation by default. A command may report an idempotent billable checkpoint. After it, the charge stands for both credits and subscription allowance.
- Preserve prepaid subscription terms. At renewal, show any increased price and require explicit consent before charging. If consent is absent, expire the subscription at the end of its paid term.
- Support one promo per purchase. Refund/chargeback handling is configurable. Default requires master review for every case. The alternative auto-processes cases whose affected credits remain unused and sends cases involving spent credits for master review.
- Batch execution supports full-funding and partial modes. Default waits for full shortfall funding, refreshes the quote, and requires explicit confirmation of the whole batch. Partial mode runs covered items in selection order and offers remaining items for top-up and reconfirmation. Reserve and settle per item.
- Implement a deterministic test provider, Telegram Stars adapter, YooKassa adapter, and shared crypto provider interface. Do not add a concrete crypto adapter.
- Use temporary MongoDB and simulated provider responses. Do not use production credentials or deploy live payments.

## Administration requirements

- Implement equivalent master operations in Telegram guided forms and the trusted local CLI, using shared authorization and domain operations.
- Require confirmation for every administrative mutation. Require reasons for bans, credit corrections, and node disablement. Administrative commands must not ban master accounts.
- Support node approve, disable, and re-enable for nodes provisioned to this hub. Soft disable is default and lets current runs finish. Forced disable requests cancellation and applies billing checkpoint rules. Keep certificate issuance in the CLI.
- Provide a read-only availability overview for this hub, including nodes, per-command eligible serving nodes, and unavailability reasons. Also check reachability of an explicitly configured list of other hubs. These checks do not register nodes or route work across hubs.
- Operator cabinet, applications, earnings, and payouts belong to Node Federation and are out of scope here.
- Include purchases and refunds grouped by currency, active subscriptions, and captured credits in statistics. Audit actor, action, target, time, reason, and safe before/after values. Exclude secrets and raw payment payloads. Audit retention defaults to one year and is configurable.
- Campaigns grant time-limited credits to configurable audiences such as all users, accounts under a configured age, active subscribers, and users selected by completed command-run frequency over a lookback period. Preview audience size and grant at most once per campaign per account.

## Execution rules

Work in small verified increments. Add or update tests for domain invariants, concurrent and idempotent settlement, provider callback replay, opt-out compatibility, access control, and admin mutations. Run focused tests during each increment, then the full repository build, full tests, dependency checks, and relevant staging smoke tests. Network or local server permissions may be needed for MongoDB and gRPC tests. If a command is blocked by sandbox permissions, report the exact failure and use an available approved route or continue independent checks.

Never put secrets in files, logs, test snapshots, or the final report. Do not deploy, use live payment credentials, send external messages, or modify production systems.

Persist progress in the specs after each meaningful verified increment so a later Codex invocation can resume without chat history.
