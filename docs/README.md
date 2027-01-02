# cmd-hub documentation

Write the service once and [choose plugins when you assemble the application](architecture/plugins.md). A **hub** accepts commands from Telegram, the web or a local CLI, checks permissions and chooses where to run them. A **node** executes commands and streams results back.

## Run a local command

Follow the [eight-step tutorial](tutorial/README.md) to print a greeting, bind arguments, inspect a manifest and check a catalog. The first four steps need only Node.js 24 and pnpm 10.33.0. Continue with the [Reading Time Bot](tutorial/telegram.md) and [Text File Bot](tutorial/text-file-bot.md).

### Run a local integration check

To exercise a hub and a worker from a checkout, run these commands from the repository root in Fish. The first run may download a MongoDB binary. The test needs free loopback ports and uses simulated Telegram updates.

```fish
pnpm install --frozen-lockfile
pnpm --filter @cmd-hub/telegram-example... run build
pnpm --filter @cmd-hub/telegram-example run smoke --suite telegram-release
```

Look for `Telegram release smoke passed`. The test sends typed commands through the dispatcher, checks a master's availability pages, denies a regular user administrative access and runs two independent counters. To interact with the app yourself, [start the Sales Report Bot](../examples/sales-report/README.md#start-the-application).

## Build with the SDK

| I want to… | Start here |
| --- | --- |
| Pick packages and write a command | [SDK installation and first command](sdk.md) |
| Assemble a hub or node and choose or write plugins | [Application setup](architecture/plugins.md) |
| Read a launch flag or declare plugin options | [Startup arguments](reference/startup-arguments.md) |
| Add progress controls and resume a job | [Commands, arguments and service state](architecture/commands.md) |
| Understand how the hub chooses a node | [Architecture](architecture/README.md) · [Catalog and access](architecture/access.md) |
| Build a form, accept documents or save presets | [Telegram guided flows](telegram-flows.md) |
| Sign in from a browser | [Web UI setup](../plugins/ui/web/README.md) |
| Trace command execution and replies | [Command and message flow](architecture/message-flow.md) |

## Operate a hub

| Task | Guide |
| --- | --- |
| Upgrade an existing database | [Identity migration and rollback](identity-migration.md) |
| Connect a worker using mutual TLS | [Node deployment](node-deployment.md) · [Provisioning CLI](reference/cli.md) |
| Inspect routing or change an account | [Administration and availability](operations/administration.md) |
| Charge for commands and reconcile payments | [Billing and credits](operations/billing.md) |
| Assign operators, share session fields and settle earnings | [Node federation](operations/federation.md) |

## Contribute and upgrade

- [Contributor guide](contributing/README.md) · [Coverage thresholds](contributing/coverage.md) · [SDK publication](contributing/publishing.md)
- [Changelog](../CHANGELOG.md) · [v2.0.0 release notes](releases/v2.0.0.md) · [Verification results and live testing limits](releases/verification.md)
- [Roadmap](roadmap.md)
