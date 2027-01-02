# How a command runs

[Documentation](../README.md) · [First command](../sdk.md#write-a-command) · [Catalog and access](access.md)

A node registers with one hub. A hub can use several nodes. The hub owns the public command catalog, account data and billing decisions. A node advertises its implementation and available capabilities in a manifest.

```mermaid
flowchart LR
    UI[Telegram or web] -->|Command| Hub[Hub dispatcher]
    Hub -->|Account and session| DB[(Hub storage)]
    Hub -->|Built-in| Local[Local handler]
    Node[Execution node] -->|Register and heartbeat| Hub
    Hub -->|Invoke| Node
    Node -->|Progress and result| Hub
    Hub -->|Reply| UI
```

## Follow a request

1. **Register.** The node builds a manifest from its commands and opens an invocation server. The hub checks the node identity and registration state. It admits compatible commands to routing pools according to the [catalog](access.md#choose-a-catalog-mode).
2. **Collect inputs.** A user types a command or fills in a [Telegram form](../telegram-flows.md). The hub can ask a compatible node to check fields during Review. This check is advisory. It never starts the command or reserves credits.
3. **Dispatch.** The hub checks the current account, command roles and eligible providers. A compatible node must be active, connected and allowed to serve the command for this interface. The hub can execute local commands directly. [Paid commands](../operations/billing.md) also need an allowance or enough credits.
4. **Execute.** The selected node rebuilds typed inputs, validates them and invokes the handler. A one-shot emits a result. A [running service](commands.md#follow-the-counter-through-two-runs) can also report progress and accept controls.
5. **Deliver.** The hub renders events for the UI, manages the dashboard and settles any reservation. See [message flow](message-flow.md) for callback handling, cleanup and restarts.

## Where state lives

| State | Owner | Example |
| --- | --- | --- |
| Account, role and balance | Hub | Telegram and web resolve the same account |
| Form draft, history and presets | Telegram adapter with optional repositories | [Allowlisted answers](../telegram-flows.md#drafts-history-and-presets) |
| Saved service fields | Hub for a managed service | The [counter](../operations/federation.md#share-service-state) receives only `state.count` |
| Temporary files | Hub file backend | [Declared inputs](../telegram-flows.md#accept-documents-in-a-generated-form) go to the selected node |
| Handler and running process | Node for a remote command | The hub relays progress and control messages |

A worker can run without the hub database. A legacy service that opens its own store still needs that store until you migrate it. Adding more workers does not share browser sessions or running dashboards across hubs.

## Compose an application

[Build around one application](plugins.md) shows how to register official and custom plugins, connect a UI and keep service code independent of payment providers.

The [hub entry point](../../examples/sales-report/src/hub/app.ts) attaches storage, a file backend, the gRPC server, a node client and optional features. The [node entry point](../../examples/sales-report/src/node/app.ts) installs the invocation server and registration client and the [worker startup script](../../examples/sales-report/src/node/index.ts) adds commands before initialization. Both examples use loopback settings. Follow [node deployment](../node-deployment.md) for networked use.

Middleware provides typed capabilities through the application registry. Initialization runs in phase order from Infrastructure through Storage, Transport, BeforeServices, Services and UI. The node builds its manifest at BeforeServices. When a capability is missing, check both the installed middleware and its phase.

## Configuration and shutdown

The following APIs describe this checkout. The [tutorial](../tutorial/README.md) runs with published 2.0.0 packages.

1. Construct one `CmdHubApp` or `CmdNodeApp` per process. Choose `configPath` (default `./config.json`) or `inlineConfig`. To accept [startup arguments](../reference/startup-arguments.md), enable `arguments: true`. An explicit `--config` replaces the default path and conflicts with `inlineConfig`. Keep commands, middleware and the catalog in code.
2. Register middleware and UIs. They contribute their configuration schemas. Keep `baseSchema` for application fields. The hub already defines `access` and `federation`. Middleware sharing a section must declare distinct keys. Use `validateConfig` to enforce constraints across sections before listeners or storage start. See the [sales demo settings](../../examples/sales-report/config.example.json).
3. Call `await app.start()` from a process entry point. The application loads and validates the settings, initializes providers, runs the app and waits for shutdown. `SIGINT`, `SIGTERM` and `app.terminate()` use the same teardown path. Wait for `app.stopped` to observe completion.
4. For embedded use, call `Initialize()` and `run()` separately. Hub `run()` returns once the interfaces have started. Node `run()` resolves after shutdown. For configuration-only operations, `await app.loadConfig()` validates the file without installing middleware or starting interfaces. See the [banner command](../../examples/sales-report/src/hub/banner.ts).

With `ConfigBootMiddleware`, obtain `CAP_ConfigRegistry` from the application. Bootstrap values come from the validated application configuration. Change them at their source and restart. System and user values remain editable in their repositories. When multiple registries are active, select the application's capability explicitly.
