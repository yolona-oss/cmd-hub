# cmd-hub

Write a service once in TypeScript and expose it through Telegram, the web or a local CLI. The hub checks access and routes commands. The node validates the inputs and runs your code.

[Set up one application per process](docs/architecture/plugins.md). Choose your interfaces, storage and optional billing when you assemble the app. Start with an official plugin, use a compatible community plugin or write your own.

**[Documentation](docs/README.md)** · [Install the SDK](docs/sdk.md) · [Tutorial](docs/tutorial/README.md) · [Examples](examples/README.md) · [v2.0.0 release notes](docs/releases/v2.0.0.md)

## Try it locally

Start with [a greeting in the terminal](docs/tutorial/README.md). The first four steps need only Node.js 24 and pnpm 10.33.0. Continue with a [reading-time bot](docs/tutorial/telegram.md) and a [worker that reads text files](docs/tutorial/text-file-bot.md).

For a larger application, explore the [Sales Report Bot](examples/sales-report/README.md). To run a hub and worker without a bot token, use the [local integration check](docs/README.md#run-a-local-command).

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
