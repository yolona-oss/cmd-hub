# @cmd-hub/core

Build a command hub with `CmdHubApp`. The hub owns its command catalog, resolves account permissions and dispatches to eligible nodes. A UI attaches to the hub and submits commands through `CmdDispatcher`.

## Declare a remote command

Use Node.js 24 and install the same SDK version for each component.

```fish
pnpm add --save-exact @cmd-hub/core@2.0.0 @cmd-hub/common@2.0.0 zod@3
```

Save this as `hub.cjs`. The explicit catalog admits a `ping` command with no arguments, matching the [node example](https://www.npmjs.com/package/@cmd-hub/node).

```js
const { CmdHubApp } = require('@cmd-hub/core')
const { argBranch } = require('@cmd-hub/common')
const { z } = require('zod')

const hub = new CmdHubApp({
    configPath: '', baseSchema: z.object({}), inlineConfig: {},
    commandCatalog: {
        mode: 'explicit',
        commands: [{
            name: 'ping',
            description: 'Check whether the node responds',
            compatibilityId: 'example.ping',
            majorVersion: 1,
            argsTree: argBranch({}),
        }],
    },
})

console.log(hub.commandCatalog.find('ping').compatibilityId)
```

Run `node hub.cjs`. Expect `example.ping`. This checks the catalog locally. Dispatch also requires a connected, eligible node and an authorized user.

## Start a hub

Attach storage, gRPC and a UI to the same `CmdHubApp` instance. With the 2.0.0 packages above, call `await hub.Initialize()` and `await hub.run()`. Call `await hub.terminate()` on shutdown.

The [workspace example](https://github.com/yolona-oss/cmd-hub/blob/main/examples/sales-report/src/hub/app.ts) uses the newer [application lifecycle](https://github.com/yolona-oss/cmd-hub/blob/main/docs/architecture/README.md#configuration-and-shutdown). Its entry point calls `await hub.start()` to handle startup and shutdown together.

| Package | Use |
| --- | --- |
| `@cmd-hub/common` | Declare arguments, commands, services, middleware and typed capabilities. |
| `@cmd-hub/transport` | Connect nodes over gRPC and mTLS and transfer files. |
| `@cmd-hub/core` | Configure the hub, command catalog, dispatcher and access policy. |
| `@cmd-hub/node` | Register commands with a node and execute invocations. |
| `@cmd-hub/storage-mongo` | Add MongoDB account storage, service sessions and GridFS. |
| `@cmd-hub/ui-telegram` | Attach Telegram and configure guided flows. |
| `@cmd-hub/ui-web` | Serve the web interface with Telegram-backed login. |

The [SDK installation guide](https://github.com/yolona-oss/cmd-hub/blob/main/docs/sdk.md) includes a typed command and local verification steps. See the [Sales Report Bot](https://github.com/yolona-oss/cmd-hub/tree/main/examples/sales-report) for separate hub and node entry points. Its loopback settings are for development. Configure mTLS for production. Billing and federation are opt-in.

Before starting v2.0.0 on v1 data, follow the [identity migration and rollback runbook](https://github.com/yolona-oss/cmd-hub/blob/main/docs/identity-migration.md).

## License

ISC
