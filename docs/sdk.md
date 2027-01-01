# Install and verify the cmd-hub SDK

The seven SDK packages ship CommonJS entry points and TypeScript declarations. Use Node.js 24, pnpm 10.33.0 and TypeScript 5.9. [Install from npm](#install-from-npm) or verify the `2.0.0-rc.2` candidate from a checkout. See the [release notes](v2-release-notes.md) before upgrading.

## Try the packages from a checkout

From the repository root, with Git, Bash and tar available, run the following in Fish.

```fish
pnpm install --frozen-lockfile
pnpm run check:sdk
```

The check cleans the seven SDK build directories and rebuilds them. Avoid running it alongside another build. It packs with pnpm, compares each archive with tracked sources and checks package versions, dependencies, public entry points and declarations. Each archive must include a root README that names the package. The transport package needs both generated gRPC bindings. The web package needs its HTML page. Unexpected files, stale output and common embedded credential patterns fail the check. Review the release diff for sensitive material as well.

The check installs the archives in a temporary project outside the workspace. It redirects internal dependencies to the same tarballs after verifying their packed versions. It disables hoisting, compiles the Telegram example with strict declaration checks and runs the `telegram-release` scenario against a local hub, node and MongoDB replica set. The test uses simulated Telegram input. It exercises typed dispatch, permissions, pagination and concurrent service sessions.

Successful runs print a new `.local/sdk-*` directory containing only the seven verified archives. Keep that exact set together. The check needs temporary loopback ports. On a cold machine pnpm and MongoDB may download dependencies and a database binary. With populated caches, `pnpm run check:sdk --offline` uses pnpm's offline mode. MongoDB maintains a separate binary cache.

## Install from npm

Install the same version across components. Follow the links for individual package examples.

| Package | Use |
| --- | --- |
| [`@cmd-hub/common`](../packages/common/README.md) | Command decorators, service contracts, capabilities and shared utilities |
| [`@cmd-hub/transport`](../packages/transport/README.md) | gRPC bindings, mTLS, discovery and file transfer |
| [`@cmd-hub/node`](../packages/node/README.md) | Command registration and execution |
| [`@cmd-hub/core`](../packages/core/README.md) | Hub, catalog, access policy, dispatcher and billing integration |
| [`@cmd-hub/storage-mongo`](../plugins/storage/mongo/README.md) | Accounts, saved sessions, GridFS and optional billing ledger |
| [`@cmd-hub/ui-telegram`](../plugins/ui/telegram/README.md) | Telegram bot, guided workflows and payment integration |
| [`@cmd-hub/ui-web`](../plugins/ui/web/README.md) | Browser UI and Telegram-backed sign-in |

For an application with a hub, node and both UIs, start in an empty project directory. The example resolves the `next` tag once and pins every component to that version. To select a specific candidate after publication, replace the `set` line with `set -l sdk_version 2.0.0-rc.2`.

```fish
pnpm init
set -l sdk_version (pnpm view @cmd-hub/common@next version)
pnpm add --save-exact @cmd-hub/common@$sdk_version @cmd-hub/transport@$sdk_version @cmd-hub/core@$sdk_version @cmd-hub/node@$sdk_version @cmd-hub/storage-mongo@$sdk_version @cmd-hub/ui-telegram@$sdk_version @cmd-hub/ui-web@$sdk_version reflect-metadata@0.2 zod@3
pnpm add -D typescript@5.9 @types/node@24
```

For a standalone command node, start with `@cmd-hub/common`, `@cmd-hub/node`, `reflect-metadata` and `zod`. Install `socks-proxy-agent@10` or `https-proxy-agent@9` alongside common only when using the corresponding proxy configuration.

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

Compile and load the command in the project directory.

```fish
pnpm exec tsc greet.ts --strict --target ES2022 --module commonjs --esModuleInterop --experimentalDecorators --emitDecoratorMetadata --outDir build
node build/greet.js
```

Call `register(node)` before initializing the node. See the [node entry point](../examples/telegram/src/node/app.ts) and [hub setup](../examples/telegram/src/hub/app.ts) for the application lifecycle. Use `/greet name=Ada` once the hub admits the command and a provider is online. Keep the example's insecure transport limited to loopback tests. Use mTLS in production and keep account records and billing decisions on the hub.

## Release verification

1. Confirm the npm scope owner, publishing account, package access, versions and tag. Check the registry for existing versions and record the current tags. Obtain separate publication approval after release review.
2. Run `pnpm run check:sdk` on the approved commit. Stop on any failure. Publish only verified archives, in dependency order. Start with common, then transport, core, node, storage-mongo, ui-telegram and ui-web. Explicitly select the approved candidate tag. Exclude both CLI packages and the private example.
3. After publication, run `pnpm run check:sdk --published` from the same commit with read access to the intended registry. This installs the exact manifest versions without local overrides. Verify all seven tag targets independently. Repeat the checks for the final stable versions before promoting `latest`.
4. If any package fails, stop promotion. Preserve the previous stable tag or restore its recorded target with authorization. Correct the package, issue a new version and rerun the checks.
