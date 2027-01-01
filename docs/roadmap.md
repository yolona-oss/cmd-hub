# Roadmap after v2.0.0

[Documentation](README.md) · [Released features](releases/v2.0.0.md) · [Verification limits](releases/verification.md)

**Developer Experience is the current focus. Infrastructure comes next.** Individual features have no assigned release dates.

## Developer Experience

Start with the [Telegram example](../examples/telegram/README.md). Separate the learning projects from the sales demo, integration tests and payment sandbox. A newcomer should be able to pick one folder, run it and change one thing to see the effect.

- Begin with tiny projects that teach one or two concepts. Let readers run the first lessons without a bot token or database.
- Give each lesson a short explanation, a runnable example, expected output and a small exercise.
- Finish with small, complete applications that readers can copy and adapt independently.

## Infrastructure

After the examples, prioritize infrastructure work against deployment needs. For each change, identify how existing installations can adopt it and how to roll back.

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
