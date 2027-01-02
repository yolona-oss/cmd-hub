# Contribute to cmd-hub

[Documentation](../README.md) · [Architecture](../architecture/README.md) · [Roadmap](../roadmap.md)

## Build and test

Use Node.js 24 and pnpm 10.33.0 from the repository root. The following Fish commands reproduce the [workspace checks](../../.github/workflows/ci.yml).

```fish
pnpm install --frozen-lockfile
pnpm run build
pnpm run test:coverage
pnpm --filter @cmd-hub/telegram-example run smoke --suite all
```

Tests and smoke scenarios open local ports for MongoDB and gRPC. A cold cache may require a MongoDB binary download. The smoke suites run with temporary data and simulated Telegram and payment events. Keep live provider checks separate. See [verification results](../releases/verification.md) for what the release covered.

## Find the implementation

| Area | Workspace |
| --- | --- |
| Command decorators, contracts, capabilities and lifecycle | [common](../../packages/common) |
| Hub application, catalog, access policy, dispatcher and billing integration | [core](../../packages/core) |
| Registry, command pools, gRPC and file transfer | [transport](../../packages/transport) |
| Registration client, invocation server and execution | [node](../../packages/node) |
| Accounts, sessions, ledger, migrations and GridFS | [MongoDB storage](../../plugins/storage/mongo) |
| User interfaces | [Telegram](../../plugins/ui/telegram) · [web](../../plugins/ui/web) · [local CLI](../../plugins/ui/cli) |
| Certificate and registry commands | [provisioning CLI](../../packages/cli) |
| Runnable lessons | [Tutorial](../tutorial/README.md) |
| Sales Report Bot | [Demo](../../examples/sales-report/README.md) |
| Simulated providers and smoke cases | [Telegram integration](../../tests/integration/telegram/README.md) |

Use package imports across workspaces. Keep app-specific handlers and credentials in the host application. When changing a wire contract, edit the [proto sources](../../packages/transport/src/grpc/protos) and regenerate the bindings with `pnpm --filter @cmd-hub/transport run gen-proto`. Check behavior with a peer that lacks the new capability.

## Run focused checks

Build dependencies first. Each package has its own Jest configuration. For example, to check a change to Telegram forms, run the focused suite and the matching local scenario.

```fish
pnpm --filter @cmd-hub/ui-telegram exec jest --runInBand src/__tests__/guided-flow.test.ts
pnpm --filter @cmd-hub/telegram-example run smoke --suite telegram-workflows
```

Use `pnpm run test` for the uninstrumented workspace suite and dependency checks. Use `pnpm run check:deps` to check dependency declarations alone.

## Maintain the guides

Keep examples runnable from the directory stated in the guide. Check relative links and heading anchors after moving pages. Published package READMEs link to `sdk.md`, `identity-migration.md`, `node-deployment.md` and `telegram-flows.md` at the documentation root. Preserve those entry points.

Document current behavior in the relevant guide, release evidence in the version's verification record and deferred ideas in the roadmap. The [v2.0.0 design archive](https://github.com/yolona-oss/cmd-hub/tree/6baf37bea0bdd533b2f1876f8d21266466805b9a/docs/superpowers) preserves the original proposals, mockup and implementation plans for historical context.

For changes to release checks, see [coverage thresholds](coverage.md) and [package verification and publication](publishing.md).
