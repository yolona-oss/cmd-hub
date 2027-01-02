# Telegram integration checks

Use Node.js 24 and pnpm 10.33.0 from the repository root. Build the [sales demo](../../../examples/sales-report/README.md) and the integration harness first. Local checks use temporary MongoDB databases and loopback ports. A cold cache may download a MongoDB binary.

```fish
pnpm install --frozen-lockfile
pnpm run build
pnpm --filter @cmd-hub/telegram-example run test
```

This private harness keeps the original `@cmd-hub/telegram-example` workspace name so existing smoke commands still work. Start the sales application with `@cmd-hub/sales-report-demo`.

The [sales app check](check-demo.mjs) selects a temporary file with `--config` and runs both startup modes with Telegram polling disabled. It checks invalid options and settings, identity file contents and permissions, and shutdown on `SIGTERM`. Both modes provision an identity. Only the combined mode should attach a worker.

The [lesson checks](check-lessons.mjs) compile the TypeScript directly from the [tutorial](../../../docs/tutorial/README.md), verify terminal output and dispatch commands with Telegram polling disabled. They stage test files in GridFS and invoke a real loopback worker. The default smoke check runs the sales demo worker. The other suites use a separate [scenario worker](src/worker.ts). They require no bot token or provider keys.

## Staging checks

```fish
pnpm --filter @cmd-hub/telegram-example run smoke
pnpm --filter @cmd-hub/telegram-example run smoke --suite all
```

The default check launches the same catalog and node commands as the live application. It runs the starter commands and checks session persistence, the sales review, a simulated payment, and a paid CSV export. Use `--suite basic`, `--suite telegram-workflows`, `--suite telegram-release`, `--suite billing-and-credits`, `--suite provider-reconciliation`, or `--suite node-federation` for focused regressions. Smoke uses temporary MongoDB and local ports. Telegram credentials are only needed for the live walkthrough.

### Local Telegram release checklist

Run these checks from the repository root. They use simulated Telegram updates, temporary MongoDB databases and a local gRPC node. They do not start a live bot or require Telegram credentials.

```fish
pnpm --filter @cmd-hub/telegram-example... run build
pnpm --filter @cmd-hub/ui-telegram exec jest --runInBand src/__tests__/guided-flow.test.ts src/__tests__/guided-flow-integration.test.ts
pnpm --filter @cmd-hub/storage-mongo exec jest --runInBand src/__tests__/guided-storage.test.ts
pnpm --filter @cmd-hub/telegram-example run smoke --suite telegram-workflows
pnpm --filter @cmd-hub/telegram-example run smoke --suite telegram-release
```

- [ ] In English and Russian, check the generated document form, attachment label, Run action and cleanup. The local node reads the 18-byte GridFS fixture.
- [ ] In both languages, discard a batch edit, correct the missing answer and submit twice. Expect each command to execute once, one summary, a saved preset and the original draft.
- [ ] Restore a draft in a fresh flow and reopen storage after disconnect. Only allowlisted fields should return to the same account and bot.
- [ ] Check typed greetings for Ada and Анна. Each tester's concurrent counter must save three steps independently.
- [ ] As master, inspect both availability pages and an out-of-range request. Each of the ten fixture commands should appear once across the first two pages. Page 999 should return page one.
- [ ] As a regular tester, request page two and attempt an administrative ban. Expect no report, confirmation code or account change.

See the [local results and live testing limits](../../../docs/releases/verification.md#telegram-walkthrough).

### Local provider reconciliation

Run from the repository root with temporary MongoDB and local gRPC ports available. All provider responses in these checks are simulated. No credentials or external callbacks are required.

```fish
pnpm --filter @cmd-hub/telegram-example... run build
pnpm --filter @cmd-hub/telegram-example run smoke --suite provider-reconciliation
pnpm --filter @cmd-hub/telegram-example run smoke --suite node-federation
pnpm --filter @cmd-hub/storage-mongo exec jest --runInBand src/__tests__/renewals.test.ts src/__tests__/billing-ledger.test.ts
pnpm --filter @cmd-hub/ui-telegram exec jest --runInBand src/__tests__/stars-reconciliation.test.ts src/__tests__/telegram-billing.test.ts
```

The first smoke checks cancellation, missed and repeated payments, refund ordering and renewal replacement. Expect zero net RUB and 24 net XTR. The federation smoke uses separate orders and a synthetic conversion rate to verify spending, attribution and operator settlement. The focused suites cover disputed payments, refund history, automatic and manual review modes and transaction recovery. See the [sanitized results](../../../docs/releases/verification.md#provider-reconciliation).

## Sandbox verification

From the repository root, store `YOOKASSA_PAYOUT_AGENT_ID` and `YOOKASSA_PAYOUT_SECRET_KEY` in the ignored file below. To include cards, add `YOOKASSA_TEST_PAYOUT_TOKEN` from the widget using a [test card](https://yookassa.ru/developers/payouts/testing-and-going-live/testing/bank-card).

```fish
pnpm --filter @cmd-hub/telegram-example... run build
node --env-file=.local/yookassa-payouts.test.env tests/integration/telegram/build/src/payout-sandbox.js
```

This opt-in check uses temporary MongoDB and requires an enabled test gateway. It exercises approval, caps, currency, successful and canceled payouts, lost responses, delayed status visibility, a failed settlement write, restart and reconciliation.

For offline recovery checks, use `pnpm --filter @cmd-hub/telegram-example run smoke --suite node-federation` after building. The smoke uses simulated YooKassa responses and temporary MongoDB. It covers duplicate purchases and partial refunds, competing payout workers, HTTP failures, malformed responses, credential rotation, gateway changes, amount limits and pending card payouts.

Before live use, verify onboarding and limits with the provider and explicitly select live credentials and mode. To roll back, disable automatic payouts, stop workers and reconcile outstanding transfers against the original gateway before any manual payment. The adapter retries the same transfer ID for less than 23 hours from reservation, within [YooKassa’s 24-hour window](https://yookassa.ru/developers/using-api/interaction-format). It polls known references and searches by transfer metadata after the retry window. Unresolved or ambiguous results stay reserved. Never issue a replacement just because a lookup is empty.
