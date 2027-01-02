# Roadmap after v2.0.0

[Documentation](README.md) · [Released features](releases/v2.0.0.md) · [Verification limits](releases/verification.md)

**Framework architecture and developer experience are in progress.** Infrastructure follows this workstream. Individual features have no assigned release dates.

## Developer Experience

The [tutorial](tutorial/README.md) covers eight steps from a terminal greeting to two working Telegram bots. Keep short exercises in the guides. Reserve [examples](../examples/README.md) for larger applications and [integration tests](../tests/integration/telegram/README.md) for simulated updates and payment checks.

### Framework architecture plan

The acceptance test is to run the same service with different interfaces, storage and payment providers while changing only application setup and configuration. Use the existing [application and plugin contracts](architecture/plugins.md). Keep private settings on the process that owns them.

Work through three PRs in order. Each targets `dev` and includes its own examples, compatibility notes, tests and SDK version update.

#### PR 1 · Application and plugin setup

Implemented for SDK 2.1.0. [Application](../packages/common/src/application/application.ts) and [CmdHubApp](../packages/core/src/cmdhub/cmd-hub-app.ts) share plugin discovery, configuration, startup options and local capability checks. The [sales example](../examples/sales-report/README.md) shows one setup chain. The [plugin guide](architecture/plugins.md) covers implementation, dependency order and cleanup. Local tests cover rollback, missing providers, UI attachment, shutdown and both sales startup modes.

#### PR 2 · Portable services and isolated state

- Introduce a UI-independent file argument in [command contracts](../packages/common/src/command), [remote invocation](../packages/core/src/ui/command-processor/remote-invoker.ts) and [node validation](../packages/node/src/app/cmd-node-app.ts). Keep legacy Telegram document hints readable and test mixed-version peers before changing what new peers send.
- Scope the [service store](../packages/common/src/service/base-command-service.ts) to its application. Verify two simultaneous apps with distinct stores and run one unchanged command through different UI adapters. Keep channel-specific rendering in the adapter and preserve account and role checks.

#### PR 3 · Payment provider selection and recovery

- Move provider-specific setup behind the hub's [payment contract](../packages/common/src/storage/payment-provider.ts). Separate checkout, credit spending and [operator transfers](../packages/common/src/storage/operator-statements.ts). Select installed adapters in hub settings and validate supported features and currencies before starting.
- Verify switching and disabling new purchases with simulated providers, including pending and duplicate events, late confirmations, refunds and restart recovery in [payment intake](../packages/core/src/cmdhub/billing-payment-intake.ts). Keep the original provider on existing orders. A live Stripe integration needs separate provider setup and verification.

#### Rollback and scope

For rollback, retain the previous registration API, file representation and provider adapters until their replacement passes its compatibility checks. Revert one group at a time. Never redirect existing orders to a different provider or discard ledger history. No registry publication, live payment operations, new operator CLI commands or infrastructure rollout are part of these PRs.

## Infrastructure

Prioritize infrastructure work against deployment needs. For each change, identify how existing installations can adopt it and how to roll back.

### Authentication and storage

- Evaluate external certificate and token verifiers, hardware-backed node credentials and rotation procedures.
- Extend audit coverage to configuration, saved arguments and node mutations. Evaluate tamper-evident storage alongside the [administrative audit](operations/administration.md#review-a-change).
- Add an S3-compatible [file backend](../packages/common/src/files/types.ts) alongside [GridFS](../plugins/storage/mongo/src/files/gridfs-backend.ts). Keep file handles opaque to plugins.
- Assess client-side encryption for sensitive settings and a secret-store interface for host applications.

### Routing and reliability

- Evaluate recent node metrics as an input to [provider selection](../packages/transport/src/pool/command-pool.ts). Preserve eligibility and compatibility checks.
- Review upload concurrency and per-node rate limits alongside existing write grants.
- Design shared session affinity, browser session revocation and event delivery for multiple hub instances.
- Review control routing across adapters and recovery of active panels after a restart. The current [service dashboard](architecture/message-flow.md#execution-and-service-dashboards) already supports live controls.

## Other proposals

- Decide whether to maintain a standalone template or point the existing [boilerplate](https://github.com/yolona-oss/cmd-hub-boilerplate) to a completed lesson.
- Plan remote CLI access, credential issuance, [CLI distribution](reference/cli.md) and scaffolding separately.

### Integrations

- Verify live Telegram delivery, incoming payments, refunds and deployment-specific restore procedures before using those integrations in production.
- Additional payout providers and countries require host adapters with explicit currency, recipient and recovery rules. See [federation](operations/federation.md#payouts-and-recovery) for the current boundary.
