# Roadmap after v2.0.0

[Documentation](README.md) · [Released features](releases/v2.0.0.md) · [Verification limits](releases/verification.md)

**Infrastructure is the next major workstream.** Individual features have no assigned release dates.

## Developer Experience

The [tutorial](tutorial/README.md) covers eight steps from a terminal greeting to two working Telegram bots. Keep short exercises in the guides. Reserve [examples](../examples/README.md) for larger applications and [integration tests](../tests/integration/telegram/README.md) for simulated updates and payment checks.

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
