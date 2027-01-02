# @cmd-hub/ui-telegram

Attach a Telegram bot to a cmd-hub hub. Users can run typed commands, fill in guided forms and interact with running services.

## Connect a bot

Use Node.js 24, a fresh MongoDB database and a dedicated development bot. Install matching SDK versions.

```fish
pnpm add --save-exact @cmd-hub/ui-telegram@2.0.0 @cmd-hub/core@2.0.0 @cmd-hub/storage-mongo@2.0.0 zod@3
```

Set `MONGO_URL` to the database URI and `TELEGRAM_BOT_TOKEN` to the bot token in the server environment. Keep the token out of source control. Save this as `bot.cjs`.

```js
const { CmdHubApp } = require('@cmd-hub/core')
const { MongoStorageMiddleware } = require('@cmd-hub/storage-mongo')
const { TelegramUI } = require('@cmd-hub/ui-telegram')
const { z } = require('zod')

const hub = new CmdHubApp({
    configPath: '', baseSchema: z.object({}),
    inlineConfig: {
        storage: { url: process.env.MONGO_URL },
        telegram: { botToken: process.env.TELEGRAM_BOT_TOKEN },
    },
}).use(new MongoStorageMiddleware()).useUI(new TelegramUI())

async function start() {
    await hub.Initialize()
    await hub.run()
}

start().catch(async error => {
    await hub.terminate()
    throw error
})
```

Run `node bot.cjs` to start polling Telegram. Send `/start` in a private chat with the bot. Call `await hub.terminate()` during application shutdown.

To try a remote command, follow the [Sales Report Bot](https://github.com/yolona-oss/cmd-hub/tree/main/examples/sales-report) to connect a node. The [tutorial](https://github.com/yolona-oss/cmd-hub/blob/main/docs/tutorial/README.md) starts with four terminal exercises that need no bot token. The [guided flow guide](https://github.com/yolona-oss/cmd-hub/blob/main/docs/telegram-flows.md) covers field choices, drafts and result actions.

## License

ISC
