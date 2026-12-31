# Sales Review Bot

**Status:** This is a temporary v2 implementation. The example and staging setup need a redesign before they can serve as the supported starter. The replacement should follow the [cmd-hub boilerplate](https://github.com/yolona-oss/cmd-hub-boilerplate) layout.

Sales Review Bot is a cmd-hub v2 app for monthly sales reviews in Telegram. It compares two months, shows how each channel or category contributed to the change, and estimates the impact of reducing refunds. The hub manages accounts and credits. A separate node processes the files and generates the report.

## Start the bot

From the repository root, install the dependencies, build the stand, and create a local config.

```fish
pnpm install --frozen-lockfile
pnpm --filter @cmd-hub/telegram-staging... run build
mkdir -p staging/telegram/.local
cp -n examples/report-bot/config.example.json staging/telegram/.local/report-bot.json
```

Set `telegramBotToken` to a dedicated bot token and list the allowed tester IDs in `testerTelegramIds`. Add the administrator's ID to `masterTelegramIds`. To demonstrate the operator dashboard with a node already assigned, set `operatorTelegramId` to a tester's ID before the first launch.

```fish
docker compose -f staging/telegram/compose.yaml up -d --wait
pnpm --filter @cmd-hub/telegram-staging run start --config .local/report-bot.json
```

Open the bot in a private chat and send `/start`. The profile uses a dedicated MongoDB database and its own node credentials. Ctrl+C stops the hub and node.

## Customize the welcome banner

The example config includes a default description and a Russian translation under `welcomeBanner`. Edit the text in your local config. The stand syncs it on startup, or you can publish it separately while the bot process is offline.

```fish
pnpm --filter @cmd-hub/telegram-staging run banner --config .local/report-bot.json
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

## End-to-end check

```fish
pnpm --filter @cmd-hub/telegram-staging run smoke --suite report-bot
```

The check covers the free sample review, refund scenario, file upload, simulated purchase, paid run on a separate node, and the contents of the returned CSV. It uses a temporary MongoDB instance and a simulated payment provider.

The node commands live in [src/index.ts](src/index.ts). The [staging profile](../../staging/telegram/src/suite.ts) brings together the menu, roles, and smoke scenario.
