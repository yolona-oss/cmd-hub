# Install the SDK and write your first command

[Documentation](README.md) · [Architecture](architecture/README.md) · [v2.0.0 release notes](releases/v2.0.0.md)

Build a small `greet` command and call its handler in a local project. You need Node.js 24 and pnpm 10.33.0. This example uses TypeScript 5.9 with CommonJS and decorator metadata. For a guided introduction, try the [tutorial](tutorial/README.md). For an end-to-end run with a hub, node and temporary database, use the [local quickstart](README.md#run-a-local-command).

## Install from npm

In an empty directory, install the packages for a standalone node. Use matching SDK versions throughout the application.

```fish
pnpm init
pnpm add --save-exact @cmd-hub/common@2.0.0 @cmd-hub/node@2.0.0 reflect-metadata@0.2 zod@3
pnpm add -D typescript@5.9 @types/node@24
```

## Write a command

Save this as `greet.ts`. Import decorator metadata before loading command classes. The command version describes the wire contract independently of the SDK version.

```ts
import 'reflect-metadata'
import { CmdArg, CmdOneShot } from '@cmd-hub/common'
import type { CmdNodeApp } from '@cmd-hub/node'

class GreetArgs {
    @CmdArg({ description: 'Name to greet', required: true })
    name!: string
}

export const greet = CmdOneShot<Record<string, string>>({
    name: 'greet',
    description: 'Greet someone by name',
    compatibilityId: 'example.greet',
    version: '1.0.0',
    argsClass: GreetArgs,
    async invokable(ctx) {
        ctx.emit({ kind: 'message', text: 'Hello, ' + ctx.args.name + '!' })
    },
})

export function register(node: CmdNodeApp) {
    node.useCommand(greet)
}
```

Compile the file and call the handler with a small test context.

```fish
pnpm exec tsc greet.ts --strict --target ES2022 --module commonjs --esModuleInterop --experimentalDecorators --emitDecoratorMetadata --outDir build
node -e "require('./build/greet.js').greet.invokable({ args: { name: 'Ada' }, emit: event => console.log(event.text) })"
```

Expect `Hello, Ada!`. The direct call checks your handler. A real invocation also checks the user's permissions, selects an eligible provider and validates the input.

## Connect the command to a hub

1. Create a [node](../packages/node/README.md) and call `register(node)` before initialization. With npm 2.0.0, use `await node.Initialize()`. The workspace uses the newer [`start()` method](architecture/README.md#configuration-and-shutdown). The [node entry point](../examples/sales-report/src/node/app.ts) shows how to install the server and registration client.
2. On the [hub](../examples/sales-report/src/hub/app.ts), use merge mode or add a [matching explicit declaration](architecture/access.md#choose-a-catalog-mode) with compatibility ID `example.greet`, major version `1` and the same argument tree. The sales example already defines [its own greet command](../examples/sales-report/src/node/starter/greet.ts). Replace it if adapting that app.
3. [Provision the node](node-deployment.md) and start both applications. Send `/greet name=Ada` from an authorized account. If it is unavailable, [check the provider list](operations/administration.md#checking-availability).

For a longer task with pause, resume and saved progress, follow the [counter service](architecture/commands.md).

## Choose packages

| Package | Use |
| --- | --- |
| [`@cmd-hub/common`](../packages/common/README.md) | Command decorators, service contracts, capabilities and shared utilities |
| [`@cmd-hub/transport`](../packages/transport/README.md) | gRPC bindings, mTLS, discovery and file transfer |
| [`@cmd-hub/node`](../packages/node/README.md) | Command registration and execution |
| [`@cmd-hub/core`](../packages/core/README.md) | Hub, catalog, access policy, dispatcher and billing integration |
| [`@cmd-hub/storage-mongo`](../plugins/storage/mongo/README.md) | Accounts, saved sessions, GridFS and optional billing ledger |
| [`@cmd-hub/ui-telegram`](../plugins/ui/telegram/README.md) | Telegram bot, guided workflows and payment integration |
| [`@cmd-hub/ui-web`](../plugins/ui/web/README.md) | Browser UI and Telegram-backed sign-in |

For a hub with both UIs in the same project, add the other five packages.

```fish
pnpm add --save-exact @cmd-hub/transport@2.0.0 @cmd-hub/core@2.0.0 @cmd-hub/storage-mongo@2.0.0 @cmd-hub/ui-telegram@2.0.0 @cmd-hub/ui-web@2.0.0
```

Install `socks-proxy-agent@10` or `https-proxy-agent@9` if you configure the corresponding proxy. The provisioning CLI runs from a checkout. For archive checks and publication, see the [maintainer guide](contributing/publishing.md).
