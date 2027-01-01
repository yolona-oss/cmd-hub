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

The default check launches the same catalog and node commands as the live application. It runs the starter commands and checks session persistence, the sales review, a simulated payment, and a paid CSV export. Use `--suite basic`, `--suite telegram-workflows`, `--suite billing-and-credits`, or `--suite node-federation` for focused regressions. Smoke uses temporary MongoDB and local ports. Telegram credentials are only needed for the live walkthrough.
