# Telegram example

This example runs a cmd-hub gateway with the Telegram UI and a separate cmd-node. Try a greeting command with typed arguments, a counter with live controls and session persistence, or the Sales Review Bot with CSV uploads and credit billing.

## Start the application

Run these commands from the repository root.

```fish
pnpm install --frozen-lockfile
pnpm --filter @cmd-hub/telegram-example... run build
cp -n examples/telegram/config.example.json examples/telegram/config.json
docker compose -f examples/telegram/compose.yaml up -d --wait
```

Set `telegramBotToken` to a dedicated bot token and list the allowed tester IDs in `testerTelegramIds`. Add the administrator's ID to `masterTelegramIds`. To demonstrate the operator dashboard with a node already assigned, set `operatorTelegramId` to a tester's ID before the first launch.

```fish
pnpm --filter @cmd-hub/telegram-example run start
```

Open the bot in a private chat and send `/start`. The hub and node use local loopback connections. Ctrl+C shuts them down. You can also run the processes in separate terminals.

```fish
# Terminal 1
pnpm --filter @cmd-hub/telegram-example run start:hub

# Terminal 2, after the hub is ready
pnpm --filter @cmd-hub/telegram-example run start:node
```

The hub writes the local node identity to `.local/node.json`. The standalone node reads that identity without loading the Telegram token. All npm scripts above run in `examples/telegram`. Pass `--config` to select another application config or `--identity` to select another node identity for `start:node`. Use a separate bot token for staging to avoid conflicting pollers.

If you already ran the Report Bot profile, copy `staging/telegram/.local/report-bot.json` into `examples/telegram/config.json`. Copy the matching `.local/report-bot-node.json` to `examples/telegram/.local/node.json` to keep its identity. The Compose project name and database settings are compatible with the earlier profile.

## Starter commands

Open the command examples from the Telegram home screen. `/greet` asks for a name and a style. `/counter` shows progress and offers Pause, Resume, and Saved count buttons on its run panel. Stop the run or let it finish, then open a new run to see the last count. The node writes the counter to the account session on the hub.

## Project layout

- [src/hub](src/hub) owns the hub entry point, configuration, command catalog, and Telegram home.
- [src/node](src/node) owns the worker entry points, command registration, and the starter and sales handlers.
- [src/local](src/local) handles local node provisioning and process startup for both the app and smoke checks.
- [src/shared](src/shared) holds CLI parsing and the node identity contract.
- [src/staging](src/staging) runs the app with temporary storage and contains focused regression scenarios.

## Customize the welcome banner

The example config includes a default description and a Russian translation under `welcomeBanner`. Edit the text in your local config. The stand syncs it on startup, or you can publish it separately while the bot process is offline.

```fish
pnpm --filter @cmd-hub/telegram-example run banner
```

The description appears in an empty private chat before the user presses Start. To display an image above it, select the bot in BotFather, open **Edit Description Picture**, and upload the [sample banner](assets/welcome-banner.jpg) or your own image. [Telegram bot description and media](https://core.telegram.org/bots/features#about-text-description-and-profile-media)

The sample illustration was created with the built-in ImageGen tool using this prompt.

> Create a wide landscape 16:9 Russian-language-neutral Telegram empty-chat description image for a sales review bot. Text-free editorial illustration: two contrasting monthly sales columns, a subtle orange return arrow, and a clean CSV report sheet. Deep midnight navy, cream and warm orange, generous margins for cropping, recognizable at small chat size. No letters, numerals, logos, pseudo-text, or watermark.

## Demo walkthrough

The report menus are displayed in Russian. The walkthrough below describes the actions in English.

1. **Review the Sever store.** Open the sample case and compare May with June. Revenue rose from 1,000,000 to 1,050,000, while revenue after refunds fell from 945,000 to 920,000. Marketplace refunds rose by 73,000, and marketplace revenue after refunds fell by 53,000.
2. **Estimate the effect of fewer refunds.** Open the refund scenario and select 50%. The scenario cuts the portion of refunds above the previous month's rate by half. Estimated savings are about 35,813, assuming revenue stays the same.
3. **Analyze your own data.** Open the upload form, attach the [sample CSV](fixtures/store.csv) or your own file, and group the results by channel or category. The bot compares the latest two months in the file and recalculates the result using the selected refund reduction. The review and the scenario are free.
4. **Export the report.** Open the export form and attach your own file in the form settings, or leave the document field empty to use the Sever example. Confirm the two-credit charge. The node returns a CSV with both months' figures, the change in revenue after refunds, and refunds for each group.
5. **Repeat the analysis.** Open the run history, save a configuration as a preset, and reopen it for the next export. The preset retains the grouping choice. Attach the new CSV when you run it again.
6. **Show the admin and operator controls.** A master can issue demo credits with `/admin_promo REPORTDEMO grant 10 5 1 1` and confirm the operation. The tester redeems the credits with `/redeem REPORTDEMO`. The master can inspect nodes and billing with `/admin_availability` and `/admin_billing_stats`. The operator opens their dashboard with `/mynode`.

The input file is a UTF-8 CSV with the columns `period,channel,category,orders,revenue,refunds` and at least two distinct months. Use `YYYY-MM` for the period and non-negative integers for the three numeric fields. Record revenue and refunds in the same currency and units. The file size limit is 1 MiB. The export also supports the two-column `category,amount` format for simple totals by category.

To try checkout in the Telegram test environment, enable `telegramTestEnvironment`, enter the test bot token, and add a package such as `"starsPackages": {"report": {"stars": 5, "credits": 10}}`. Open `/credits` in the chat. The sample config leaves the store empty. [Telegram test environment instructions](https://core.telegram.org/bots/webapps#using-bots-in-the-test-environment)

If a customer pays both a delayed Stars renewal and its replacement, the first confirmed payment secures one term. The bot automatically requests a refund of the extra charge. Set `starsExcessPaymentMode` to `review` in `config.json` for manual handling. A master can check `/admin_refunds` in a private chat, verify the charge and payer with Telegram and refund through the provider. The extra charge stays visible until Telegram confirms the refund.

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

See the [local results and live testing limits](../../docs/telegram-workflows-report.md#local-release-verification).

### Local provider reconciliation

Run from the repository root with temporary MongoDB and local gRPC ports available. All provider responses in these checks are simulated. No credentials or external callbacks are required.

```fish
pnpm --filter @cmd-hub/telegram-example... run build
pnpm --filter @cmd-hub/telegram-example run smoke --suite provider-reconciliation
pnpm --filter @cmd-hub/telegram-example run smoke --suite node-federation
pnpm --filter @cmd-hub/storage-mongo exec jest --runInBand src/__tests__/renewals.test.ts src/__tests__/billing-ledger.test.ts
pnpm --filter @cmd-hub/ui-telegram exec jest --runInBand src/__tests__/stars-reconciliation.test.ts src/__tests__/telegram-billing.test.ts
```

The first smoke checks cancellation, missed and repeated payments, refund ordering and renewal replacement. Expect zero net RUB and 24 net XTR. The federation smoke uses separate orders and a synthetic conversion rate to verify spending, attribution and operator settlement. The focused suites cover disputed payments, refund history, automatic and manual review modes and transaction recovery. See the [sanitized results](../../docs/superpowers/specs/2026-12-30-billing-and-credits-design.md#local-provider-reconciliation-2027-01-01).

## Operator payouts

Automatic payouts default to off. Each hub selects one transfer provider, sender country and settlement currency. Enable only the recipient countries and methods the provider advertises for that combination. The SDK rejects unsupported combinations when automatic processing starts. Incoming purchases have separate provider settings.

The example host exposes [a YooKassa adapter](src/hub/yookassa-payouts.ts) for RU to RU in RUB. Pass the adapter to `createHub` in the profile. Read the credentials in the host process and keep them out of hub configuration. Use a separate database for test payments because a successful test payout marks test statements paid.

```ts
const transferProvider = await yooKassaPayouts({ agentId, secretKey, mode: 'test' })
const profile: HubProfile = {
    billing: true,
    transferProvider,
    federation: {
        automaticPayouts: false,
        settlementCurrency: 'RUB',
        payoutPolicy: {
            provider: transferProvider.id,
            senderCountry: 'RU',
            recipients: { RU: ['card', 'wallet'] },
            opaqueOnly: true,
        },
    },
}
```

With automatic processing enabled, `opaqueOnly` defaults to true. This limits what the hub collects. The provider can still identify the recipient. The hub stores the selected ID with the preference and transfer. Protect access to the database and private chat history.

| Route | Recipient input | Setup |
| --- | --- | --- |
| `RU-RU-card` | Reusable payout token from the [YooKassa widget](https://yookassa.ru/developers/payouts/making-payouts/bank-card/using-payout-widget/implementing-widget) | Recommended for data minimization. Host the widget separately. Never submit card numbers to the hub. |
| `RU-RU-wallet` | [YooMoney wallet number](https://yookassa.ru/developers/payouts/making-payouts/yoo-money) | Include `wallet` and set `opaqueOnly: false`. Simpler onboarding for wallet holders. |

In private chat use `/my_payout RUB automatic <recipient> <cap-in-kopecks> RU-RU-card` and confirm the masked preview within five minutes. Omit the recipient and cap to see available routes. The route expresses the configured destination. The host must verify recipient eligibility during onboarding.

For another service implement `OperatorTransferProvider` in the application. Give each account and environment a stable, distinct ID. Advertise the supported currencies and routes, including the identifier validator and whether it uses an opaque token. For example, a future Stripe adapter could offer a connected account ID for eligible countries. Set the hub currency and a minimum in minor units for currencies without defaults. No Stripe integration is bundled.

### Sandbox verification

From the repository root, store `YOOKASSA_PAYOUT_AGENT_ID` and `YOOKASSA_PAYOUT_SECRET_KEY` in the ignored file below. To include cards, add `YOOKASSA_TEST_PAYOUT_TOKEN` from the widget using a [test card](https://yookassa.ru/developers/payouts/testing-and-going-live/testing/bank-card).

```fish
pnpm --filter @cmd-hub/telegram-example... run build
node --env-file=.local/yookassa-payouts.test.env examples/telegram/build/src/staging/payout-sandbox.js
```

This opt-in check uses temporary MongoDB and requires an enabled test gateway. It exercises approval, caps, currency, successful and canceled payouts, lost responses, delayed status visibility, a failed settlement write, restart and reconciliation.

For offline recovery checks, use `pnpm --filter @cmd-hub/telegram-example run smoke --suite node-federation` after building. The smoke uses simulated YooKassa responses and temporary MongoDB. It covers duplicate purchases and partial refunds, competing payout workers, HTTP failures, malformed responses, credential rotation, gateway changes, amount limits and pending card payouts.

Before live use, verify onboarding and limits with the provider and explicitly select live credentials and mode. To roll back, disable automatic payouts, stop workers and reconcile outstanding transfers against the original gateway before any manual payment. The adapter retries the same transfer ID for less than 23 hours from reservation, within [YooKassa’s 24-hour window](https://yookassa.ru/developers/using-api/interaction-format). It polls known references and searches by transfer metadata after the retry window. Unresolved or ambiguous results stay reserved. Never issue a replacement just because a lookup is empty.
