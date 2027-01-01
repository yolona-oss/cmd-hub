# Roadmap after cmd-hub v2.0.0

The [v2.0.0 release notes](v2.0.0-release-notes.md) describe the SDK release. The backlog below preserves proposals from the v1 design for later releases. Check each proposal against the current implementation and preserve compatibility for plugin authors.

## Telegram starter template

The combined [Telegram example](../examples/telegram/README.md) now has its own hub and node entry points, application catalog, starter commands, and isolated smoke scenarios. The [cmd-hub boilerplate](https://github.com/yolona-oss/cmd-hub-boilerplate) supplied the model for its small command and stateful counter.

After the example is usable against the published v2.0.0 SDK from a clean checkout, decide whether to maintain a separate GitHub template or point the existing boilerplate repository here.

## Authentication hardening

**External PKI via `ICertVerifier`.** v1 generates its own CA and signs node certificates with `node-forge`. Evaluate an alternative verifier for certificates signed by an external CA such as Vault PKI, step-ca or AWS Private CA.

- Code: `packages/transport/src/auth/types.ts`

**Pluggable `ITokenVerifier`.** v1 uses bcrypt against a MongoDB allowlist. Support external authentication backends such as OIDC or Vault by injecting a verifier when configuring the registry.

**HSM/TPM-backed node tokens.** Node-side credential storage should support hardware-backed keystores so a stolen filesystem snapshot doesn't compromise the token. Add a node-side `ITokenStore` interface mirroring the hub's `ITokenVerifier`.

**Signed audit log** of every `/config`, `/sargs`, `/node` mutation. v1 logs to stderr. Persist a tamper-evident log to Mongo or an append-only store.

## Storage

**S3-compatible file backend.** Add an [`IFileBackend`](../packages/common/src/files/types.ts) implementation alongside [`GridFsBackend`](../plugins/storage/mongo/src/files/gridfs-backend.ts). Use presigned PUT URLs for direct uploads to S3 and keep file handles opaque to plugins.

**Client-side encryption for user secrets.** `SystemConfig` and `AccountModule` documents contain API keys (SerpAPI, Google Sheets credentials, …) in plaintext today. Evaluate MongoDB CSFLE so the hub never sees secret plaintext, gated by an `ISecretStore` seam.

## Routing + capacity

**Metric-aware routing.** v1 round-robins across pool peers. Nodes already publish metrics (CPU, RAM, event-loop lag) via the Heartbeat stream and the hub stores them in `MetricStore`. Add a `NodeScorer` that consumes recent samples and biases `CommandPool.pick()` toward under-loaded peers.

- Code: `packages/transport/src/pool/command-pool.ts`
- Code: `packages/transport/src/metrics/metric-store.ts`

**Rate-limiting on `/upload`.** A valid but malicious node could open many parallel uploads and exhaust gateway memory. Add `express-rate-limit` and per-node connection caps.

**Multi-gateway HA.** v1 is single-gateway by design (see spec § 2.2). Add shared session affinity (Redis / Mongo change-streams) so multiple gateways can serve one bot without the "events stream to gateway A but user is pinned to gateway B" problem. Dispatcher gains a `SessionAffinity` seam.

## UI plugins

**`SessionIndex` wiring into the dispatcher.** v1's `HubDispatcher.handle` discards the `InvocationHandle` internally, which means `/service-ctrl pause|resume|stop` works only when a separate code path owns the handle (like the direct `CmdNodeServiceClient.invoke()` used in the golden test). Expose `dispatcher.handleWithSession(...)` to persist the handle in `SessionIndex` so intercom routing works end-to-end through the dispatcher.

- See the [current dispatcher](../packages/core/src/ui/command-processor/dispatcher.ts).

**Rich dashboard renderer.** v1's example Telegram UI (`plugins/ui/telegram/src/telegram-ui.ts`, mounted from `examples/ui-app`) streams events as flat text. Reuse the `ServiceDashboard` still present in `packages/core/src/ui/command-processor/dashboard/` to render progress bars, intercom buttons, and in-place message edits.

## Developer ergonomics

**CLI distribution.** The [v2.0.0 SDK](sdk.md) includes `@cmd-hub/core`. Schedule CLI publication and the `create-cmd-node` scaffolder separately so `npx create-cmd-node` works outside the monorepo.

**Package coverage.** The [v2.0.0 coverage checks](package-coverage.md) already enforce per-package thresholds in CI.

## Documentation

**Writing your first cmd-node.** Once the scaffolder is available, document each step from `npx create-cmd-node` to production deployment.
