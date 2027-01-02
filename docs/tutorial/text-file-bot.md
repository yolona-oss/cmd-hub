# 08 · Text File Bot

[01–04 · Terminal](README.md) · [05–07 · Telegram](telegram.md)

Send a text document to a private Telegram bot and get a word count and estimated reading time. The hub handles the chat and temporary file storage. A separate process receives the file bytes and returns the result over gRPC.

Use the [project setup](README.md#set-up-once) and [private chat setup](telegram.md#prepare-a-private-chat), including `src/start.ts`. Stop any previous bot using the same token. Keep this exercise on one machine with nonsensitive test files. The loopback connections use insecure transport. See [mutual TLS](../node-deployment.md) before deploying across hosts.

```fish
mkdir -p src/node src/hub
echo 'One short story takes six words.' > sample.txt
```

## Count words on the worker

The field name `document` connects the form to the input file map. The worker checks the filename, size and UTF-8 content **after transfer**. It counts runs of non-whitespace characters, so punctuation stays with the word.

```ts
// src/node/count-words.ts
import { CmdArg, CmdOneShot } from '@cmd-hub/common'

class Document {
    @CmdArg({ description: 'Attach a UTF-8 .txt file up to 256 KiB', required: true,
        displayHint: 'telegram:document' })
    document!: string
}

export const countWords = CmdOneShot({
    name: 'count_words',
    description: 'Count words and estimate reading time',
    compatibilityId: 'lesson.count-words',
    version: '1.0.0',
    argsClass: Document,
    async invokable(ctx) {
        const file = ctx.inputFiles?.get('document')
        if (!file || !/\.txt$/i.test(file.name) || file.data.byteLength > 256 * 1024) {
            ctx.emit({ kind: 'error', text: 'Attach a .txt file up to 256 KiB.' })
            return
        }

        let text: string
        try {
            text = new TextDecoder('utf-8', { fatal: true }).decode(file.data)
        } catch {
            ctx.emit({ kind: 'error', text: 'Save the file as UTF-8 and try again.' })
            return
        }

        const words = text.match(/\S+/gu)?.length ?? 0
        if (!words || text.includes('\0')) {
            ctx.emit({ kind: 'error', text: 'Send a nonempty plain text file.' })
            return
        }
        ctx.emit({ kind: 'message', text: `${words} ${words === 1 ? 'word' : 'words'} · ${Math.ceil(words / 200)} min at 200 wpm` })
    },
})
```

## Register one command

The worker receives a temporary identity from its parent over a Node.js IPC channel. It listens on an available loopback port and tells the parent when registration completes.

```ts
// src/node/app.ts
import 'reflect-metadata'
import { CmdNodeApp, HubClientMiddleware, InvokeServerMiddleware } from '@cmd-hub/node'
import { countWords } from './count-words'

interface Connection {
    nodeId: string
    token: string
    address: string
    fingerprint: string
}

process.once('message', async ({ nodeId, token, address, fingerprint }: Connection) => {
    const identity = { nodeId, nodeName: 'text-reader', version: '1.0.0' }
    const node = new CmdNodeApp({
        ...identity, configPath: '',
        inlineConfig: {
            hub: { ...identity, address, token, certFingerprint: fingerprint },
            invokeServer: { bindAddress: '127.0.0.1:0' },
        },
    }).use(new InvokeServerMiddleware({ insecure: true }))
        .use(new HubClientMiddleware({ insecure: true }))
        .useCommand(countWords)

    await node.Initialize()
    if (!process.connected) return node.terminate()
    process.once('disconnect', () => void node.terminate())
    process.send?.('ready')
})
```

## Tie the worker to the hub

Provision a worker allowed to run only `count_words`. Starting the child with an empty environment and no inherited Node.js flags keeps the bot token and the `.env` loader in the parent. On shutdown the hub disconnects the worker and removes the temporary identity.

```ts
// src/hub/local-worker.ts
import { fork, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { Phase, requireCap, type IAppMiddleware } from '@cmd-hub/common'
import { CAP_CmdNodeRegistry, CAP_GrpcBoundAddress } from '@cmd-hub/transport'

// Tie one disposable worker to the lifetime of this local hub.
export function localWorker(): IAppMiddleware {
    let child: ChildProcess
    let nodeId: string
    return {
        phase: Phase.Services,
        async install(app) {
            const registry = requireCap(app, CAP_CmdNodeRegistry)
            const address = requireCap(app, CAP_GrpcBoundAddress)
            const fingerprint = randomBytes(32).toString('hex')
            const identity = await registry.provision({
                nodeName: 'text-reader', certFingerprint: fingerprint, createdVia: 'manual',
                autoActivate: true, allowedCommands: ['count_words'],
            })
            nodeId = identity.nodeId
            let timer: NodeJS.Timeout | undefined
            try {
                // Keep the bot token and .env loader out of the child process.
                child = fork(require.resolve('../node/app'), { env: {}, execArgv: [] })
                await new Promise<void>((resolve, reject) => {
                    timer = setTimeout(() => reject(new Error('Worker startup timed out')), 15_000)
                    child.once('message', () => resolve())
                    child.once('error', reject)
                    child.once('exit', () => reject(new Error('Worker exited')))
                    child.send({ ...identity, address, fingerprint }, error => { if (error) reject(error) })
                })
            } catch (error) {
                child?.kill()
                await registry.forget(nodeId)
                throw error
            } finally {
                clearTimeout(timer)
            }
        },
        async uninstall(app) {
            if (child.exitCode === null && child.signalCode === null) {
                const stopped = once(child, 'exit')
                if (child.connected) child.disconnect()
                const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
                try { await stopped } finally { clearTimeout(timer) }
            }
            await requireCap(app, CAP_CmdNodeRegistry).forget(nodeId)
        },
    }
}
```

## Connect storage and transport

The hub stages the document in GridFS. It accepts registrations and calls the worker through the node client. The operating system chooses the local ports.

```ts
// src/hub/app.ts
import { CmdHubApp, CmdNodeClientMiddleware, GrpcServerMiddleware } from '@cmd-hub/core'
import { GridFsStorageMiddleware, MongoStorageMiddleware } from '@cmd-hub/storage-mongo'
import { z } from 'zod'
import { localWorker } from './local-worker'

export function createHub(url: string, botToken: string) {
    // Loopback only. Each listener gets a free port from the operating system.
    const bindAddress = '127.0.0.1:0'
    return new CmdHubApp({
        name: 'text-file-hub',
        configPath: '', baseSchema: z.object({}),
        inlineConfig: {
            storage: { url },
            telegram: { botToken },
            grpc: { bindAddress },
            gridfs: { bindAddress, publicBaseUrl: 'http://127.0.0.1:0' },
        },
    }).use(new MongoStorageMiddleware())
        .use(new GridFsStorageMiddleware())
        .use(new GrpcServerMiddleware({ insecure: true }))
        .use(new CmdNodeClientMiddleware())
        .use(localWorker())
}
```

## Open the document form

The worker advertises its field metadata. The Telegram menu needs only the command name to open the form.

```ts
// src/file-bot.ts
import { privateChat, start } from './start'
import { createHub } from './hub/app'

export function createBot(token: string, readerId: string, url: string) {
    const telegram = privateChat(token, readerId).useFlow({
        home: 'home',
        screens: {
            home: {
                text: 'How long will it take to read? Choose a UTF-8 .txt file up to 256 KiB.',
                rows: [[{ kind: 'form', label: 'Count words', command: 'count_words' }]],
            },
        },
    })
    return createHub(url, token).useUI(telegram)
}

if (require.main === module) void start(createBot, 'cmdhub_lesson_08')
```

```fish
pnpm exec tsc
node --env-file=.env build/file-bot.js
```

Send `/start`, choose **Count words**, attach `sample.txt` as a document, review and run. Expect the following result.

```text
6 words · 1 min at 200 wpm
```

Try 201 words, a blank file and a file with the wrong extension. Which inputs reach the worker? Change the reading speed to 250 in both the calculation and its label. Stop the bot with Ctrl+C.

To explore a larger app with CSV reports, billing and separate hub and node entry points, open the [sales report example](../../examples/sales-report/README.md).
