# Build around one application

[Documentation](../README.md) · [How a command runs](README.md) · [Startup arguments](../reference/startup-arguments.md)

Write a service once. Choose how people reach it, where it stores data and how you charge for it when you assemble the application. A change to the checkout provider should leave the service and its inputs unchanged.

## Keep setup visible

Give each process one application instance. Read the setup from top to bottom to see its dependencies and which commands or interfaces it exposes. These snippets show the workspace API. For published 2.0.0, use the [tutorial](../tutorial/README.md).

The hub owns storage, access, routing and the user interface. This example accepts compatible commands from connected nodes in merge mode. Use an [explicit catalog](access.md#choose-a-catalog-mode) to limit the set of commands.

```ts
import 'reflect-metadata'
import { CmdHubApp, CmdNodeClientMiddleware, GrpcServerMiddleware } from '@cmd-hub/core'
import { MongoStorageMiddleware } from '@cmd-hub/storage-mongo'
import { TelegramUI } from '@cmd-hub/ui-telegram'

const hub = new CmdHubApp({ arguments: true, commandCatalog: { mode: 'merge' } })
    .use(new MongoStorageMiddleware())
    .use(new GrpcServerMiddleware())
    .use(new CmdNodeClientMiddleware())
    .useUI(new TelegramUI())

void hub.start()
```

The node owns execution. Here `commands` is the application's list of service classes and one-shot commands.

```ts
import 'reflect-metadata'
import { CmdNodeApp, HubClientMiddleware, InvokeServerMiddleware } from '@cmd-hub/node'
import { commands } from './commands'

const node = new CmdNodeApp({ arguments: true })
    .use(new InvokeServerMiddleware())
    .use(new HubClientMiddleware())
    .useCommands(commands)

void node.start()
```

Give each process its own `config.json` or pass `--config`. The plugins contribute their section schemas. Supply transport credentials for both directions as described in [node deployment](../node-deployment.md). See the [sales hub](../../examples/sales-report/src/hub/app.ts) and [worker](../../examples/sales-report/src/node/app.ts) for a loopback setup with file uploads and startup error handling.

## Choose or write a plugin

1. **Look for an official implementation.** Start with [the SDK packages](../sdk.md#choose-packages). For example, `MongoStorageMiddleware` supplies the hub's account repositories.
2. **Evaluate a community implementation.** Check the public interfaces it implements, compatible SDK versions, configuration keys, required permissions and behavior on shutdown. Install it as a dependency and register it explicitly. Plugins run in the application process.
3. **Write a local plugin.** A plugin can start as a single file. Give it a phase, declare its settings and read the capabilities it needs. If it opens resources, release them in `uninstall`. Publish a typed capability when another component needs its service.

For example, this middleware publishes an application-specific setting to later plugins. A consumer can call `requireCap(app, CAP_ReportLocale)` without knowing the configuration format.

```ts
import { defineCapability, Phase, readConfigSlice, type AppLike } from '@cmd-hub/common'
import { z } from 'zod'

export const CAP_ReportLocale = defineCapability<string>('reports.locale')

export class ReportSettings {
    readonly phase = Phase.BeforeServices
    readonly namespace = 'reports'
    readonly schema = z.object({ locale: z.enum(['en', 'ru']) })

    install(app: AppLike) {
        const { locale } = readConfigSlice(app, this)
        app.provide(CAP_ReportLocale, locale)
    }

    uninstall(app: AppLike) {
        app.revoke(CAP_ReportLocale)
    }
}
```

Register `.use(new ReportSettings())` on the process that needs it and add `"reports": { "locale": "en" }` to that process's configuration. Use [startup options](../reference/startup-arguments.md#let-a-plugin-own-a-flag) for choices that apply to one launch.

## Change an integration

**Interfaces.** Attach Telegram, web or a local CLI through `useUI`. The workspace CLI adapter currently takes a dispatcher, as in `new CLIUI(new CmdDispatcher<CLIContext>())`. Keep chat-specific menus and buttons in the adapter. A service can emit shared messages and declare requirements for features such as file input. Test routing with each target UI and its access policy. The local CLI uses a trusted local principal.

**Payments.** The hub controls purchases, prices and payouts. A node may report a billable checkpoint. Keep payment credentials on the hub.

| Change | Where it belongs |
| --- | --- |
| Offer or remove Telegram Stars credit packages | Set `telegram.starsPackages` on the hub. An empty object offers no packages. |
| Restrict credit spending | Set `creditsEnabled` on the [catalog](../../packages/core/src/cmdhub/command-catalog.ts) billing policy, service or command price. An eligible prepaid allowance can still apply. |
| Turn off automatic operator payouts | Set `federation.automaticPayouts` to `false`. Incoming payments have their own settings. |
| Change checkout provider | Implement [`PaymentProvider`](../../packages/common/src/storage/payment-provider.ts) and wire its checkout, confirmation and recovery paths on the hub. Operator transfers use a separate [contract](../../packages/common/src/storage/operator-statements.ts). |

The design goal is to select among installed providers in application configuration. Today the host wires [YooKassa checkout and reconciliation](../operations/billing.md#configure-purchases) explicitly. Stripe is a possible future adapter. A provider switch must preserve the original provider on existing orders so late confirmations, retries and refunds still reach the right account. See the [verification limits](../releases/verification.md) before enabling real payments.
