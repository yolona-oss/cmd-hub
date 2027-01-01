# cmd-hub

Build Telegram and web applications that run commands on one or more worker nodes. Define arguments once in TypeScript. The hub uses them to build forms and route requests. The node validates the arguments and runs the command.

**[Documentation](docs/README.md)** · [Install the SDK](docs/sdk.md) · [Telegram example](examples/telegram/README.md) · [v2.0.0 release notes](docs/releases/v2.0.0.md)

## Try it locally

From a checkout with Node.js 24 and pnpm 10.33.0, run the [local quickstart](docs/README.md#run-a-local-command). No bot token or external database is needed.

```fish
pnpm install --frozen-lockfile
pnpm --filter @cmd-hub/telegram-example... run build
pnpm --filter @cmd-hub/telegram-example run smoke --suite telegram-release
```

The test starts a hub, an execution node and temporary MongoDB. It dispatches greetings, checks permissions and runs two counters using simulated Telegram input.

## Build an application

- [Write a typed command](docs/sdk.md#write-a-command) and test its handler locally.
- [Choose which commands to expose](docs/architecture/access.md) and connect [Telegram](docs/telegram-flows.md) or the [web UI](plugins/ui/web/README.md).
- [Provision a node](docs/node-deployment.md) with mutual TLS. The example uses insecure loopback connections for development.
- [Review the migration runbook](docs/identity-migration.md) **before** starting v2.0.0 on v1 data. The migration removes web-only accounts.

The [architecture guide](docs/architecture/README.md) explains how the hub handles access, routing and state. Billing and operator federation are optional.

## Contribute

See the [contributor guide](docs/contributing/README.md) for workspace layout, builds and tests. The [roadmap](docs/roadmap.md) tracks possible future work.

## License

ISC. See individual package manifests.
