# Build around one application

[Documentation](../README.md) · [How a command runs](README.md) · [Startup arguments](../reference/startup-arguments.md)

Write a service once. Choose how people reach it, where it stores data and how you charge for it when you assemble the application. A change to the checkout provider should leave the service and its inputs unchanged.

## Keep setup visible

Give each process one application instance. Read the setup from top to bottom to see its dependencies and which commands or interfaces it exposes. These snippets show the 2.1.0 workspace API. For published 2.0.0, use the [tutorial](../tutorial/README.md).

The hub owns storage, access, routing and the user interface. This example accepts compatible commands from connected nodes in merge mode. Use an [explicit catalog](access.md#choose-a-catalog-mode) to limit the set of commands.

```ts
import 'reflect-metadata'
import { CmdHubApp, CmdNodeClientMiddleware, GrpcServerMiddleware } from '@cmd-hub/core'
import { GridFsStorageMiddleware, MongoStorageMiddleware } from '@cmd-hub/storage-mongo'
import { TelegramUI } from '@cmd-hub/ui-telegram'

const hub = new CmdHubApp({ arguments: true, commandCatalog: { mode: 'merge' } })
    .use(new MongoStorageMiddleware())
    .use(new GridFsStorageMiddleware())
    .use(new GrpcServerMiddleware())
    .use(new CmdNodeClientMiddleware())
    .use(new TelegramUI())

void hub.start()
```

The gRPC server needs both a node repository and a file backend. MongoDB storage provides the repository, and GridFS supplies the backend. The node owns execution. Here `commands` is the application's list of service classes and one-shot commands.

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

## Declare dependencies and cleanup

The hub accepts middleware and interfaces through `use()`. The existing `useUI()` entry point also works. Use `useCommand()` or `useCommands()` for node handlers. An interface's own `use()` registers extensions for that interface.

Both middleware and UIs can contribute a configuration section, [startup options](../reference/startup-arguments.md) and a list of required local capabilities. A consumer of the report settings could look like this.

```ts
import { Phase, requireCap, type AppLike } from '@cmd-hub/common'
import { CAP_ReportLocale } from './report-settings'

export class ReportWorker {
    readonly name = 'ReportWorker'
    readonly phase = Phase.Services
    readonly requires = [CAP_ReportLocale]

    install(app: AppLike) {
        const locale = requireCap(app, CAP_ReportLocale)
        console.log('Report language', locale)
    }
}
```

The application checks each requirement immediately before installation or UI attachment. A missing capability reports the consumer and the missing keys. Middleware runs in [phase order](README.md#compose-an-application), then in registration order within a phase. A required provider must be installed earlier. Use `app.get(key)` for optional integrations. Keep remote worker requirements in `federationRequires`.

With `app.start()`, a failed startup unwinds completed work. On shutdown the hub stops running UIs, calls `onAppDetach(app)` on attached UIs in reverse order, then uninstalls middleware in reverse installation order. If a plugin throws partway through its own installation or attachment, it must clean up anything it opened before throwing. For embedded use, call `app.terminate()` in a `finally` block.

## Check plugin compatibility

- Document the tested SDK versions, required configuration, startup options, capabilities, phase and external services. Import contracts from public packages.
- Test missing configuration, missing or late providers and shutdown after partial startup. Start two application instances to check that options and resources stay separate.
- Exercise the same service with the old and new implementations. Check access decisions, outputs and error handling. For wire changes, also run a peer that lacks the new capability.

## Change an integration

**Interfaces.** Attach Telegram, web or a local CLI through `hub.use()`. The workspace CLI adapter currently takes a dispatcher, as in `new CLIUI(new CmdDispatcher<CLIContext>())`. Keep chat-specific menus and buttons in the adapter. A service can emit shared messages and declare requirements for features such as file input. Test routing with each target UI and its access policy. The local CLI uses a trusted local principal.

**Payments.** The hub controls purchases, prices and payouts. A node may report a billable checkpoint. Keep payment credentials on the hub.

| Change | Where it belongs |
| --- | --- |
| Offer or remove Telegram Stars credit packages | Set `telegram.starsPackages` on the hub. An empty object offers no packages. |
| Restrict credit spending | Set `creditsEnabled` on the [catalog](../../packages/core/src/cmdhub/command-catalog.ts) billing policy, service or command price. An eligible prepaid allowance can still apply. |
| Turn off automatic operator payouts | Set `federation.automaticPayouts` to `false`. Incoming payments have their own settings. |
| Change checkout provider | Implement [`PaymentProvider`](../../packages/common/src/storage/payment-provider.ts) and wire its checkout, confirmation and recovery paths on the hub. Operator transfers use a separate [contract](../../packages/common/src/storage/operator-statements.ts). |

The design goal is to select among installed providers in application configuration. Today the host wires [YooKassa checkout and reconciliation](../operations/billing.md#configure-purchases) explicitly. Stripe is a possible future adapter. A provider switch must preserve the original provider on existing orders so late confirmations, retries and refunds still reach the right account. See the [verification limits](../releases/verification.md) before enabling real payments.
