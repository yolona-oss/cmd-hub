# Telegram staging

**Status:** This is a temporary v2 implementation. The example and staging setup need a redesign before they can serve as the supported starter. The replacement should follow the [cmd-hub boilerplate](https://github.com/yolona-oss/cmd-hub-boilerplate) layout.

This workspace starts cmd-hub and one real cmd-node as separate local processes. It includes a dedicated MongoDB replica set for GridFS, drafts, history, and presets. The staging bot accepts private updates from the configured tester accounts.

## Configure and run

The examples below start from the repository root.

```bash
pnpm install --frozen-lockfile
pnpm --filter @cmd-hub/telegram-staging... run build
cp staging/telegram/config.example.json staging/telegram/config.json
```

Edit `staging/telegram/config.json`:

| Setting | Value |
|---|---|
| `telegramBotToken` | Token for a dedicated staging bot created with BotFather. |
| `testerTelegramIds` | Numeric Telegram user IDs as strings, such as `["123456789"]`. |
| `mongoUrl` | Keep the sample value for the included Compose service. |
| `hubPort`, `uploadPort` | Local ports for gRPC and the upload endpoint. Change them if occupied. |
| `suite` | `telegram-workflows` for the interaction scenarios below or `basic` for a single node ping command. |
| `suiteModule` | Optional path to a trusted local CommonJS module exporting `suite`. Relative paths are resolved from this directory. |
| `customHome` | Enable the custom menu supplied by the selected suite, if it has one. |

`config.json` and generated node credentials in `.local/` are ignored by Git. Use a bot dedicated to staging. Telegraf uses long polling and removes the configured webhook at startup. The hub, upload endpoint, and node listen on loopback with local development credentials.

```bash
docker compose -f staging/telegram/compose.yaml up -d --wait
pnpm --filter @cmd-hub/telegram-staging run start
```

Wait for the Telegram launch message. Open the bot in a private chat and send `/start` from an allowlisted account. Ctrl+C stops the hub and node. MongoDB retains test data across restarts. Stop it with `docker compose -f staging/telegram/compose.yaml stop`.

## Sales Review Bot

Open the Sever store scenario in Telegram or upload your own CSV to compare months and estimate the impact of reducing refunds. Save a preset in the chat or export the full comparison for two credits. Run `pnpm --filter @cmd-hub/telegram-staging run smoke --suite report-bot` to check the calculations, credit capture, and file delivery from a separate node. [Setup and walkthrough](../../examples/report-bot/README.md)

## Publish an empty-chat banner

Add a `welcomeBanner` object to the staging config with a `description` and optional `translations`. The stand syncs the configured descriptions when it starts. To publish them while the bot process is offline, run the publisher with the same config after building the workspace.

```fish
pnpm --filter @cmd-hub/telegram-staging run banner --config .local/report-bot.json
```

The publisher uses the configured bot token and Telegram environment. It does not start MongoDB, the hub, the node, or bot polling. Configure optional banner media through **Edit Description Picture** in BotFather. [Telegram bot description and media](https://core.telegram.org/bots/features#about-text-description-and-profile-media)

## Add a test suite

The shared launcher owns MongoDB, the hub, node registration, and the tester allowlist. A suite supplies commands and can also configure catalog metadata, Telegram fields, a custom flow, and an autonomous smoke check. See [the suite contract](src/suite.ts) and [the Telegram Workflows suite](src/telegram-workflows.ts).

To supply a local CommonJS module, export an object as `exports.suite` and set `suiteModule` to its path. This code runs on the hub and node. Use only modules you trust. To isolate live data between suites, give each configuration its own Mongo database name with the prefix `cmdhub_telegram_staging_`.

## Telegram Workflows live test checklist

| Feature | What to try |
|---|---|
| Document sent to a node | Open **Tools → Read document**, attach [sample.txt](fixtures/sample.txt), review, and run. The job reports `sample.txt: 34 bytes`. |
| Paste and batch | Send `https://example.org/docs`. Choose **Select several**, select both tools, then review. Open **Summarize link** and enter its missing title. Confirm once and check both outcomes. The fixture only parses the URL. |
| Forms and retained drafts | Open **Try input options**, select a format and several sections, then open `/menu`. Restart the stand and use **Continue form**. Open an optional location picker from **Settings**. |
| Active jobs | Start **Watch progress**, switch to `/menu`, and reopen the run from **Active jobs**. Try Pause, Resume, and the Stop confirmation. Start two jobs to check that their controls are independent. |
| History and presets | Complete a form, choose **Save preset**, and open the preset from Home. Check that the run still shows a review before submission. |
| Custom flow | Set `customHome` to `true` and restart. Open **Try buttons and text** and try both a suggestion and a typed title. |

## Run without a Telegram token

```bash
pnpm --filter @cmd-hub/telegram-staging run smoke
pnpm --filter @cmd-hub/telegram-staging run smoke --suite basic
pnpm --filter @cmd-hub/telegram-staging run smoke --suite billing-and-credits
pnpm --filter @cmd-hub/telegram-staging run smoke --suite node-federation
```

The smoke check starts a temporary MongoDB replica set, hub, and node on free ports. Telegram Workflows checks a GridFS document sent to the node over gRPC. The basic suite checks command isolation and a node ping. The Billing and Credits suite uses a simulated payment and checks receipt replay, paid remote dispatch, release on failure, capture after a checkpoint, and insufficient balance. It also checks a confirmed account ban and audit entry, confirmation replay, node disable and re-enable, and forced cancellation after a checkpoint. It runs in smoke mode without Telegram or payment credentials. Node Federation checks ownership, operator applications, seeded gRPC calls with hub-side service state persistence, attribution, command restrictions, and the audited statement and manual payout workflow. It also checks operator payout settings and automatic transfer reconciliation with a simulated provider. It uses synthetic receipts. Pass `--suite-module ./my-suite.cjs` to run a local suite. The check can use the MongoDB binary cached by the repository tests.
