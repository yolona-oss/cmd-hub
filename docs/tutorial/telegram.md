# Build a reading-time bot

[01–04 · Terminal](README.md) · [08 · Text File Bot](text-file-bot.md)

Connect a Telegram chat to a hub, turn two fields into a form and give the finished bot a home screen. These handlers run on the hub. You can start here after [setting up the project](README.md#set-up-once).

## Prepare a private chat

Use a dedicated bot from BotFather, your own numeric Telegram user ID and a local MongoDB instance listening on `127.0.0.1:27017`. Install the adapters from the directory containing `tsconfig.json`.

```fish
pnpm add --save-exact @cmd-hub/ui-telegram@2.0.0 @cmd-hub/storage-mongo@2.0.0 zod@3
echo config.json >> .gitignore
```

Create a private `config.json` beside `package.json`. Set your own Telegram ID and bot token. Use a disposable database. Keep the file out of Git and run only one polling process per bot.

```json
{
    "readerId": "123456789",
    "storage": { "url": "mongodb://127.0.0.1:27017/cmdhub_tutorial" },
    "telegram": { "botToken": "replace-with-test-token" }
}
```

`CmdHubApp` reads the file when it initializes. The MongoDB and Telegram adapters contribute the schemas for `storage` and `telegram`. Our project adds just one setting, `readerId`. This tutorial targets the published 2.0.0 packages. The [workspace example](../../examples/sales-report/README.md) uses the newer built-in Telegram allowlist and `start()`.

```ts
// src/start.ts
import 'reflect-metadata'
import type { AppLike } from '@cmd-hub/common'
import type { CmdHubApp } from '@cmd-hub/core'
import { TelegramUI } from '@cmd-hub/ui-telegram'
import { z } from 'zod'

export const settings = {
    configPath: 'config.json',
    baseSchema: z.object({ readerId: z.string().regex(/^[1-9]\d*$/) }),
}

// In 2.0.0 the adapter creates the bot on attachment, before polling starts.
export class PrivateChat extends TelegramUI {
    override async onAppAttach(app: AppLike) {
        await super.onAppAttach(app)
        const { readerId } = settings.baseSchema.parse(app.config)
        this.bot.use(async (ctx, next) => {
            if (ctx.chat?.type === 'private' && String(ctx.from?.id) === readerId) await next()
        })
    }
}

export async function start(hub: CmdHubApp) {
    try {
        await hub.Initialize()
        await hub.run()
    } catch (error) {
        await hub.terminate()
        throw error
    }
}
```

## 05 · Reply to a command

Register `hello` before the dispatcher starts. Here the handler can reply directly through its Telegram context.

```ts
// src/chat.ts
import { PrivateChat, settings, start } from './start'
import { MongoStorageMiddleware } from '@cmd-hub/storage-mongo'
import { CmdDispatcher, CmdHubApp } from '@cmd-hub/core'
import type { TgContext } from '@cmd-hub/ui-telegram'

const dispatcher = new CmdDispatcher<TgContext>()
dispatcher.register({
    command: { command: 'hello', description: 'Say hello' },
    async invokable(_args, ctx) {
        await ctx.reply('Hello from cmd-hub!')
    },
})

export const hub = new CmdHubApp(settings)
    .use(new MongoStorageMiddleware())
    .useUI(new PrivateChat(undefined, dispatcher))

if (require.main === module) void start(hub)
```

```fish
pnpm exec tsc
node build/chat.js
```

Send `/start` in a private chat, then `/hello`. Expect `Hello from cmd-hub!`. Stop with Ctrl+C before starting another step. Try adding a second command named `ping` that replies `pong`.

## 06 · Generate a form

A word count and a reading speed determine the time in minutes. Describe the fields once with `@CmdArg`. The form offers choices, and the handler checks values again because typed commands can supply arbitrary strings.

```ts
// src/reading-commands.ts
import 'reflect-metadata'
import { CmdArg } from '@cmd-hub/common'
import { CmdDispatcher } from '@cmd-hub/core'
import type { TgContext } from '@cmd-hub/ui-telegram'

const speeds = ['150', '200', '250']
const validWords = (value: string) => /^[1-9]\d{0,5}$/.test(value)

class Reading {
    @CmdArg({ description: 'Number of words (1 to 999999)', required: true,
        validator: validWords })
    words!: string

    @CmdArg({ description: 'Words per minute', choices: speeds, default: '200' })
    speed!: string
}

export function readingCommands() {
    const dispatcher = new CmdDispatcher<TgContext>()
    dispatcher.register({
        command: { command: 'readtime', description: 'Estimate reading time', args: Reading },
        async invokable(args, ctx) {
            // Typed commands can supply values outside the form choices.
            const words = args.getOrThrow('words')
            const speed = args.get('speed') ?? '200'
            if (!validWords(words) || !speeds.includes(speed)) {
                await ctx.reply(`Enter 1 to 999999 words and a speed of ${speeds.join(', ')} wpm.`)
                return
            }
            const minutes = Math.ceil(Number(words) / Number(speed))
            await ctx.reply(`${words} ${words === '1' ? 'word' : 'words'} at ${speed} wpm: ${minutes} min`)
        },
    })

    return dispatcher
}
```

Attach this command to a fresh dispatcher. The hub reads the same configuration as before.

```ts
// src/reading.ts
import { PrivateChat, settings, start } from './start'
import { CmdHubApp } from '@cmd-hub/core'
import { MongoStorageMiddleware } from '@cmd-hub/storage-mongo'
import { readingCommands } from './reading-commands'

export const hub = new CmdHubApp(settings)
    .use(new MongoStorageMiddleware())
    .useUI(new PrivateChat(undefined, readingCommands()))

if (require.main === module) void start(hub)
```

```fish
pnpm exec tsc
node build/reading.js
```

Open `/start` → **Tools**, select `readtime`, enter 600 words and run the form. Now send the typed command.

```text
/readtime words=600 speed=200
600 words at 200 wpm: 3 min
```

Omit the speed, then try `speed=0`. Why does one use the default and the other ask for a correction? Add 300 to `speeds` and check both routes.

## 07 · Finish the Reading Time Bot

People can now try a sample in one tap or estimate their own article. Both buttons use the same command. The sample supplies all answers and the form lets the reader supply them.

```ts
// src/reading-bot.ts
import { PrivateChat, settings, start } from './start'
import { MongoStorageMiddleware } from '@cmd-hub/storage-mongo'
import { CmdHubApp } from '@cmd-hub/core'
import { readingCommands } from './reading-commands'

const telegram = new PrivateChat(undefined, readingCommands()).useFlow({
    home: 'home',
    screens: {
        home: {
            text: 'Reading time · How long will your next article take?',
            rows: [
                [{ kind: 'form', label: 'Estimate a reading time', command: 'readtime' }],
                [{ kind: 'run', label: 'Try 600 words', command: 'readtime',
                    args: { words: { value: '600' }, speed: { value: '200' } } }],
            ],
        },
    },
})

export const hub = new CmdHubApp(settings)
    .use(new MongoStorageMiddleware())
    .useUI(telegram)

if (require.main === module) void start(hub)
```

```fish
pnpm exec tsc
node build/reading-bot.js
```

Send `/start` and choose **Try 600 words**. Expect three minutes. Return with `/menu`, choose **Estimate a reading time** and try 601 words at 200 wpm. The result rounds up to four minutes. Run it twice, then try submitting without a word count.

Add a button for 1,200 words at 150 wpm. Predict the result before you tap it. For more options, see [custom flows](../telegram-flows.md#custom-flows).

Continue with [08 · Text File Bot](text-file-bot.md) to let a worker count the words.
