# Sales Report Bot

This example runs a cmd-hub gateway with the Telegram UI and a separate cmd-node. Try a greeting command with typed arguments, a counter with live controls and session persistence, or the Sales Review Bot with CSV uploads and credit billing.

For a token-free first run, follow the [local quickstart](../../docs/README.md#run-a-local-command). See [guided flows](../../docs/telegram-flows.md) to adapt the bot and [billing](../../docs/operations/billing.md) to understand the credit ledger.

## Start the application

Run these commands from the repository root.

```fish
pnpm install --frozen-lockfile
pnpm --filter @cmd-hub/sales-report-demo... run build
cp -n examples/sales-report/config.example.json examples/sales-report/config.json
docker compose -f examples/sales-report/compose.yaml up -d --wait
```

Edit the private `config.json` in `examples/sales-report`. Start with two settings.

| Setting | Value |
| --- | --- |
| `telegram.botToken` | Token for a dedicated test bot |
| `telegram.privateChatUserIds` | Your Telegram user ID as a string inside an array, such as `["123456789"]` |

Optionally put an allowed ID in `access.masterTelegramIds` for administration. To assign the node to an operator, set `demo.operatorTelegramId` to an allowed ID before the first launch.

```fish
pnpm --filter @cmd-hub/sales-report-demo run start
```

Open the bot in a private chat and send `/start`. The hub and node use local loopback connections. Ctrl+C shuts them down. You can also run the processes in separate terminals.

```fish
# Terminal 1
pnpm --filter @cmd-hub/sales-report-demo run start:hub

# Terminal 2, after the hub is ready
pnpm --filter @cmd-hub/sales-report-demo run start:node
```

The [hub](src/hub/app.ts) reads `config.json` and provisions a private `.local/node.json` with only the worker's `hub` and `invokeServer` sections. Both startup modes use the [same worker](src/node/app.ts). The worker has no need for the Telegram token or database URI. Both applications handle Ctrl+C through `start()`.

All pnpm scripts above run in `examples/sales-report`. Use `--config` on the hub, banner or node command to select another file. The node also accepts `--identity` as an alias. The [SalesWorker plugin](src/local/sales-worker.ts) declares the `--hub-only` flag used by `start:hub`. See [startup arguments](../../docs/reference/startup-arguments.md) to add your own.

### Upgrade an earlier checkout

Keep a backup of your private files. Compare your existing settings with [config.example.json](config.example.json). The hub expects the SDK's configuration sections. Existing files in `examples/telegram/` stay in place.

| Previous entry | Current entry |
| --- | --- |
| `telegramBotToken`, `telegramTestEnvironment` | `telegram.botToken`, `telegram.testEnvironment` |
| `testerTelegramIds`, `masterTelegramIds` | `telegram.privateChatUserIds`, `access.masterTelegramIds` |
| `operatorTelegramId` | `demo.operatorTelegramId` |
| `welcomeBanner`, `starsPackages`, `starsExcessPaymentMode` | Move these keys under `telegram` |
| `mongoUrl` | `storage.url` |
| `hubPort` | `grpc.bindAddress` with loopback host and port |
| `uploadPort` | `gridfs.bindAddress` and the matching `gridfs.publicBaseUrl` |

Keep the identity paired with its original database. Start the hub first. It checks the saved node's status and owner, then rewrites a recognized flat node identity in the new format. The sample database is `cmdhub_telegram_example_sales`. Use a fresh database and identity for a new bot.

## Starter commands

Open the command examples from the Telegram home screen. `/greet` asks for a name and a style. `/counter` shows progress and offers Pause, Resume, and Saved count buttons on its run panel. Stop the run or let it finish, then open a new run to see the last count. The node writes the counter to the account session on the hub.

## Project layout

- [src/hub](src/hub) owns the hub entry point, configuration, command catalog, and Telegram home.
- [src/node](src/node) owns the worker entry points, command registration, and the starter and sales handlers.
- [src/local](src/local) handles local node provisioning and process startup for both the app and smoke checks.
- [src/shared](src/shared) defines the node identity contract.
- The [integration harness](../../tests/integration/telegram/README.md) runs separate smoke scenarios with temporary storage.

## Customize the welcome banner

The demo config includes a default description and a Russian translation under `telegram.welcomeBanner`. Edit it once in `config.json`. The adapter syncs changed descriptions at startup. Omit the field to leave the existing description alone.

To publish while the bot is offline, run the following command. It loads the same validated hub configuration without starting the database, worker, listeners or polling.

```fish
pnpm --filter @cmd-hub/sales-report-demo run banner
```

The description appears in an empty private chat before the user presses Start. To display an image above it, select the bot in BotFather, open **Edit Description Picture**, and upload the [sample banner](assets/welcome-banner.jpg) or your own image. [Telegram bot description and media](https://core.telegram.org/bots/features#about-text-description-and-profile-media)

## Demo walkthrough

The report menus are displayed in Russian. The walkthrough below describes the actions in English.

1. **Review the Sever store.** Open the sample case and compare May with June. Revenue rose from 1,000,000 to 1,050,000, while revenue after refunds fell from 945,000 to 920,000. Marketplace refunds rose by 73,000, and marketplace revenue after refunds fell by 53,000.
2. **Estimate the effect of fewer refunds.** Open the refund scenario and select 50%. The scenario cuts the portion of refunds above the previous month's rate by half. Estimated savings are about 35,813, assuming revenue stays the same.
3. **Analyze your own data.** Open the upload form, attach the [sample CSV](fixtures/store.csv) or your own file, and group the results by channel or category. The bot compares the latest two months in the file and recalculates the result using the selected refund reduction. The review and the scenario are free.
4. **Export the report.** Open the export form and attach your own file in the form settings, or leave the document field empty to use the Sever example. Confirm the two-credit charge. The node returns a CSV with both months' figures, the change in revenue after refunds, and refunds for each group.
5. **Repeat the analysis.** Open the run history, save a configuration as a preset, and reopen it for the next export. The preset retains the grouping choice. Attach the new CSV when you run it again.
6. **Show the admin and operator controls.** A master can issue demo credits with `/admin_promo REPORTDEMO grant 10 5 1 1` and confirm the operation. The tester redeems the credits with `/redeem REPORTDEMO`. The master can inspect nodes and billing with `/admin_availability` and `/admin_billing_stats`. The operator opens their dashboard with `/mynode`.

The input file is a UTF-8 CSV with the columns `period,channel,category,orders,revenue,refunds` and at least two distinct months. Use `YYYY-MM` for the period and non-negative integers for the three numeric fields. Record revenue and refunds in the same currency and units. The file size limit is 1 MiB. The export also supports the two-column `category,amount` format for simple totals by category.

To try checkout in the Telegram test environment, enable `telegram.testEnvironment`, enter the test bot token and add a package under `telegram` such as `"starsPackages": {"report": {"stars": 5, "credits": 10}}`. Open `/credits` in the chat. The sample config leaves the store empty. [Telegram test environment instructions](https://core.telegram.org/bots/webapps#using-bots-in-the-test-environment)

If a customer pays both a delayed Stars renewal and its replacement, the first confirmed payment secures one term. The bot automatically requests a refund of the extra charge. Set `telegram.starsExcessPaymentMode` to `review` in `config.json` for manual handling. A master can check `/admin_refunds` in a private chat, verify the charge and payer with Telegram and refund through the provider. The extra charge stays visible until Telegram confirms the refund.

## Operator payouts

Automatic payouts default to off. Each hub selects one transfer provider, sender country and settlement currency. Enable only the recipient countries and methods the provider advertises for that combination. The SDK rejects unsupported combinations when automatic processing starts. Incoming purchases have separate provider settings.

The demo host exposes [a YooKassa adapter](src/hub/yookassa-payouts.ts) for RU to RU in RUB. To enable it, call the following function from your startup code in `src/hub/index.ts` in place of `hub.start()`. Keep credentials in the host process. Use a separate database because a successful test payout marks test statements paid.

```ts
import { CAP_OperatorTransferProvider } from '@cmd-hub/common'
import { hub } from './app'
import { yooKassaPayouts } from './yookassa-payouts'

async function startWithPayouts(agentId: string, secretKey: string) {
    const provider = await yooKassaPayouts({ agentId, secretKey, mode: 'test' })
    hub.provide(CAP_OperatorTransferProvider, provider)
    await hub.start()
}
```

Merge the following into the existing `federation` section. Replace `<provider-id>` with `provider.id`. Automatic payouts remain off until you enable them.

```json
{
    "automaticPayouts": false,
    "settlementCurrency": "RUB",
    "payoutPolicy": {
        "provider": "<provider-id>",
        "senderCountry": "RU",
        "recipients": { "RU": ["card", "wallet"] },
        "opaqueOnly": true
    }
}
```

With automatic processing enabled, `opaqueOnly` defaults to true. This limits what the hub collects. The provider can still identify the recipient. The hub stores the selected ID with the preference and transfer. Protect access to the database and private chat history.

| Route | Recipient input | Setup |
| --- | --- | --- |
| `RU-RU-card` | Reusable payout token from the [YooKassa widget](https://yookassa.ru/developers/payouts/making-payouts/bank-card/using-payout-widget/implementing-widget) | Recommended for data minimization. Host the widget separately. Never submit card numbers to the hub. |
| `RU-RU-wallet` | [YooMoney wallet number](https://yookassa.ru/developers/payouts/making-payouts/yoo-money) | Include `wallet` and set `opaqueOnly: false`. Simpler onboarding for wallet holders. |

In private chat use `/my_payout RUB automatic <recipient> <cap-in-kopecks> RU-RU-card` and confirm the masked preview within five minutes. Omit the recipient and cap to see available routes. The route expresses the configured destination. The host must verify recipient eligibility during onboarding.

For another service implement `OperatorTransferProvider` in the application. Give each account and environment a stable, distinct ID. Advertise the supported currencies and routes, including the identifier validator and whether it uses an opaque token. For example, a future Stripe adapter could offer a connected account ID for eligible countries. Set the hub currency and a minimum in minor units for currencies without defaults. No Stripe integration is bundled.


See [sandbox verification](../../tests/integration/telegram/README.md#sandbox-verification) for testing and recovery.
