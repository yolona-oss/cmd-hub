# cmd-hub v2.0.0

cmd-hub runs bot commands across a hub and connected execution nodes. The hub owns the command catalog, checks access and serves UI plugins. Nodes advertise commands and execute eligible requests over gRPC with mTLS.

## Try it locally

Use Node.js 24 and pnpm 10.33.0 from a checkout. This local smoke test starts a hub, a node and a temporary MongoDB instance. It uses simulated Telegram updates and needs no bot token.

```fish
pnpm install --frozen-lockfile
pnpm --filter @cmd-hub/telegram-example... run build
pnpm --filter @cmd-hub/telegram-example run smoke --suite telegram-release
```

See the [SDK guide](docs/sdk.md) to install the seven packages, the [v2.0.0 release notes](docs/v2.0.0-release-notes.md) for compatibility changes and the [migration runbook](docs/identity-migration.md) before upgrading an existing deployment.

## Architecture

```
┌──────────────────────────────────────────────────────────────┐
│                    cmd-hub (gateway)                         │
│                                                              │
│   UI plugin ──▶  CmdDispatcher  ──▶  built-ins               │
│   (Telegram,                │                                │
│    web, CLI...)             └──▶  node router                │
│                                     │                        │
│                                     │   gRPC + mTLS          │
│                                     ▼                        │
│                         ┌──────────────────────┐             │
│                         │  CmdNodeRegistry +   │             │
│                         │  ManifestAggregator  │             │
│                         └──────────┬───────────┘             │
└────────────────────────────────────┼─────────────────────────┘
                                     │
                     ┌───────────────┼───────────────┐
                     ▼               ▼               ▼
               ┌───────────┐   ┌───────────┐   ┌────────────┐
               │ scraper-  │   │ other-    │   │ MongoDB    │
               │ node      │   │ node      │   │ (+ GridFS) │
               └───────────┘   └───────────┘   └────────────┘
```

Two tiers: a **cmd-hub** process hosting UI plugins, and N **cmd-node** processes running commands. Every command declares `{name, compatibility_id, version}` in its manifest; the hub forms routing pools from compatible declarations and round-robins across peers.

See [`AGENTS.md`](AGENTS.md) for the repository layout and [`docs/roadmap.md`](docs/roadmap.md) for deferred work.

## Repository layout

```
packages/
  common/      Shared primitives: Application, Phase, capabilities, decorators.
  core/        CmdHubApp, dispatcher, command processor and built-ins.
  transport/   gRPC bindings, ManifestAggregator, CommandPool, FileService.
  node/        Node-side: CmdNodeApp, HubClient, InvokeServer.

plugins/
  storage/mongo/   MongoDB middleware: connection, repos, GridFS file backend.
  ui/telegram/     Telegram UI plugin (Telegraf, proxy support).
  ui/cli/          CLI UI plugin.
  ui/web/          Web UI plugin.

examples/
  telegram/       Telegram starter with hub, node, sample services, and smoke scenarios.

docs/
  sdk.md          Installation and release verification.
  roadmap.md        Deferred work (external PKI, CSFLE, S3, metric-aware routing).
```

## Getting started (operator)

Start the [Telegram example](examples/telegram/README.md) to try the hub, node, and sample services together. Use the [node deployment guide](docs/node-deployment.md) to provision your own node.

## Getting started (plugin author)

Use the [typed command example](docs/sdk.md#write-a-command) and the [Telegram hub composition](examples/telegram/src/hub/app.ts) to connect commands and UI plugins. The [core package overview](packages/core/README.md) lists the available SDK components.

## Running the tests

```fish
pnpm run build
pnpm run test
pnpm run check:sdk
```

## License

ISC (see individual `package.json` files).
