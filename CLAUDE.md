# CLAUDE.md

This file provides guidance to Claude Code when working with code in this repository.

## Monorepo Structure

pnpm workspaces. Framework packages under `packages/`, distributed plugins under `plugins/`. Reference apps (hub gateway, scraper node) live in the separate `scrap-hub` repo.

### Framework packages (`packages/`)

| Path | npm name | Role |
|---|---|---|
| `packages/common/` | `@cmd-hub/common` | Shared primitives: `Application`, `Phase`, capability registry, command decorators (`@CmdService`, `@CmdArg`, `@CmdCommand`), logger, base service, manifest types, utils, types |
| `packages/core/` | `@cmd-hub/core` | Hub-side: `CmdHubApp`, `CmdDispatcher`, command processor, builder/interpreter, dashboard, built-in commands, `RemoteCmdInvoker`, hub CLI |
| `packages/transport/` | `@cmd-hub/transport` | gRPC bindings, `ManifestAggregator`, `CommandPool`, `FileService`, `CmdNodeRegistry`, server impl |
| `packages/node/` | `@cmd-hub/node` | Node-side: `CmdNodeApp`, `HubClientMiddleware`, `InvokeServerMiddleware`, executor |
| `packages/cli/` | `@cmd-hub/cli` | Operator CLI: CA, hub cert, node provisioning |

### Plugins (`plugins/`) — distributed with the framework, opt-in per app

| Path | npm name | Role |
|---|---|---|
| `plugins/storage/mongo/` | `@cmd-hub/storage-mongo` | MongoDB middleware: connection, repos, GridFS file backend |
| `plugins/ui/cli/` | `@cmd-hub/ui-cli` | CLI UI plugin |
| `plugins/ui/telegram/` | `@cmd-hub/ui-telegram` | Telegram UI plugin (Telegraf, proxy support) |
| `plugins/ui/web/` | `@cmd-hub/ui-web` | Web UI plugin |

## Distributed Architecture

One **cmd-hub** gateway hosts UI plugins and dispatches commands. N **cmd-nodes** execute services. They communicate over gRPC with mTLS in both directions by default: nodes present a CA-signed cert + token on Register and get a session token for later calls; the hub dials nodes with its own cert (`npx cmd-hub hub-cert`) and nodes accept only that cert's fingerprint. `{ insecure: true }` on the middlewares is for local dev and tests.

- **Storage**: shared MongoDB + GridFS in v1. v2 pivot: hub-seeded session blob; nodes never see user records (see memory note).
- **Manifest**: each node publishes a `NodeManifest` at register time. Hub aggregates via `ManifestAggregator` and routes by command name (round-robin per command, per UI eligibility).
- **Capabilities**: middlewares publish/consume typed `CapabilityKey<V>` objects. UIs declare `federationRequires.{essential,supported}` for cross-tier validation.
- **Phases**: middleware install order — `Infrastructure(10) → Storage(20) → Transport(30) → BeforeServices(39) → Services(40) → UI(50)`.

## Build & Test

```bash
pnpm install          # Install all workspaces
pnpm run build        # Build everything (tsc --build per package)
pnpm run test         # Unit tests across all workspaces + check:deps
pnpm run check:deps   # fail on imports a package doesn't declare
```

Tests live per-package: `cd packages/<name> && pnpm exec jest` (or `cd plugins/ui/<name>` for UI plugins). The first cold run can time out (jest cache + mongodb-memory-server download); rerun before debugging.

## Imports

Packages reference each other by their npm names (`@cmd-hub/core`, `@cmd-hub/common`, etc.). **No `paths` aliases** — the old `@core/*`/`@utils/*`/`@logger` shims are gone.

## Hub Bootstrap (typical app)

```typescript
import { uiFactory } from './ui'

const app = new CmdHubApp({ configPath: './config.json', baseSchema })
app.use(new MongoStorageMiddleware())
app.use(new GrpcServerMiddleware({ insecure: true }))
app.useUI(uiFactory())
await app.Initialize(); await app.run()
```

## Node Bootstrap (typical app)

```typescript
const app = new CmdNodeApp({ configPath: './config.json', baseSchema })
app.useCommand(OrgScraperService)
app.use(new MongoStorageMiddleware())
app.use(new InvokeServerMiddleware())
app.use(new HubClientMiddleware())
await app.Initialize(); await app.run()
```

`CmdNodeApp.Initialize()` provides `CAP_NodeExecutor` early; `CAP_NodeManifest` is built once at `Phase.BeforeServices` (after Storage/Transport caps are published) so `publishedCapabilities` is complete before HubClient registers.

## Config

Each app has a `config.json` at its root. Schemas are zod-validated and merged from middleware/UI `ConfigContributor`s. Namespaces are flat (`storage.*`, `hub.*`, `invokeServer.*`, `scraper.*`, etc.).

Per-user / per-service runtime config is persisted via `MongoServiceStore` (account modules collection).

## CLI

Hub provisioning: `npx cmd-hub <subcommand>`. See `docs/cli.md` and `docs/node-deployment.md`.

```bash
npx cmd-hub ca-init                       # generate hub CA
npx cmd-hub hub-cert --host <host>        # sign the hub's TLS cert
npx cmd-hub node-add <name>               # provision a node (issues token + fingerprint)
npx cmd-hub node-list / node-approve / node-remove
```

## Command argument model

Commands declare arguments via `@CmdArg` properties on a data class. The decorator desugars each property into a node of an `ArgTree`:

- a property whose `design:type` is a constructable class becomes a **branch**, walked recursively;
- everything else becomes a **leaf** carrying `type` / `required` / `position` / `standalone` / `default` / `choices[]` / `validator` / `displayHint` / `persistent`.

The same tree feeds the hub-side builder UI, the wire (`treeToProto` in transport, `protoToTree` on the way back), and node-side `unflattenArgs` (which reconstructs the typed nested object from the flat dot-path map). Wire keys are slash-delimited: services use two slice prefixes (`args/aiAgent/model`, `intercom/pause`); one-shots use bare paths. The `args` slice is a real tree; the `intercom` slice is flat by construction (no nested branches).

Static `choices: string[]` is the only declarative way to constrain values — runtime resolvers can't ride the wire. Validators run **node-side** after `unflattenArgs`; on failure the node emits a `ValidationFailed` envelope and the hub re-prompts only the failed leaf via `CBParser.focusLeaf`.

Per-leaf `persistent: true` opts a leaf into the layered account/session store (the framework reads it during `initSession()` and writes it back to the session layer). Without the flag (default), the leaf is per-invocation only — it's read from input and never persisted. `/sargs` filters its render and write paths by this flag.

## Testing notes

- Test mocks for ESM-only deps live under `packages/common/src/__mocks__/` (e.g. `chalk`).
- `jest.config.js` in each package wires `moduleNameMapper` for those mocks.
- ~449 unit tests: common 122, core 172, node 73, transport 36, storage-mongo 37, plugins 9. Counts drift.

## Telegram UI quirks

- Telegraf wraps every middleware handler in `p-timeout(handlerTimeout)`. Default 90s. We override to 5 minutes via `TELEGRAF_HANDLER_TIMEOUT_MS` in `plugins/ui/telegram/src/telegram-ui.ts`.
- Slow handlers (`builder_*`, `dashboard_*`, `svc_dash_*`) use `dispatchAsync(label, ctx, work)` — ACKs the callback spinner immediately, runs work detached, posts errors to the user via direct `ctx.reply` (since the middleware has already returned, errors can't bubble to `bot.catch`).
- The global `bot.catch` logs `userId`, the triggering message text or callback data, and the full error. So when timeouts fire, the log tells you which user did what right before.

## Documentation

- `docs/README.md` — index
- `docs/cli.md` — CLI reference
- `docs/node-deployment.md` — node deployment + security model
- `docs/roadmap.md` — v2 commitments and seam locations
