# @cmd-hub/ui-web

Serve a browser interface for cmd-hub commands. Users sign in with Telegram and share their hub account and permissions with the Telegram UI.

## Configure browser sign-in

Use Node.js 24, a fresh MongoDB database and a Telegram bot configured for your login domain. Install matching SDK versions.

```fish
pnpm add --save-exact @cmd-hub/ui-web@2.0.0 @cmd-hub/core@2.0.0 @cmd-hub/storage-mongo@2.0.0 zod@3
```

Set these variables on the server and save the example as `web.cjs`.

| Variable | Value |
| --- | --- |
| `MONGO_URL` | MongoDB connection URI |
| `WEB_ORIGIN` | Public HTTPS origin such as `https://hub.example.org`, without a path or trailing slash |
| `TELEGRAM_BOT_USERNAME` | Bot username without the leading `@` |
| `TELEGRAM_BOT_TOKEN` | Token for that bot, kept on the server |

```js
const { CmdHubApp, CmdDispatcher } = require('@cmd-hub/core')
const { MongoStorageMiddleware } = require('@cmd-hub/storage-mongo')
const { WebUI } = require('@cmd-hub/ui-web')
const { z } = require('zod')

const hub = new CmdHubApp({
    configPath: '', baseSchema: z.object({}),
    inlineConfig: {
        storage: { url: process.env.MONGO_URL },
        web: {
            origin: process.env.WEB_ORIGIN,
            botUsername: process.env.TELEGRAM_BOT_USERNAME,
            botToken: process.env.TELEGRAM_BOT_TOKEN,
        },
    },
}).use(new MongoStorageMiddleware()).useUI(new WebUI(3000, new CmdDispatcher()))

async function start() {
    await hub.Initialize()
    await hub.run()
}

start().catch(async error => {
    await hub.terminate()
    throw error
})
```

Run `node web.cjs`. Forward HTTPS and WebSocket traffic from the configured origin to the HTTP server on port 3000. Open the public origin and sign in with Telegram. Call `await hub.terminate()` during application shutdown.

When attaching both UIs to one hub, use the same bot. You can omit `web.botToken` if `telegram.botToken` is set. See the [SDK guide](https://github.com/yolona-oss/cmd-hub/blob/main/docs/sdk.md) to add commands and the [migration runbook](https://github.com/yolona-oss/cmd-hub/blob/main/docs/identity-migration.md) before upgrading a v1 database.

## Workspace configuration

With the workspace SDK you can put `port: 3000` in `web` and attach `new WebUI()`. The adapter creates its dispatcher and reads the port from the hub. If you also supply the constructor port, both values must match. The installation example above uses the constructor supported by npm 2.0.0.

## License

ISC
