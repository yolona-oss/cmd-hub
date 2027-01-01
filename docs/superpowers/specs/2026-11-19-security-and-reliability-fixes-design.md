# Security and Reliability Fixes Design

Status: draft for review, 2026-11-19. Parent: [`2026-11-19-cmd-hub-v2.0.0-overview-design.md`](2026-11-19-cmd-hub-v2.0.0-overview-design.md) §10.

## Scope

Fix the verified findings of the 2026-11-18 review in code that survives v2.0.0. Every fix lands with a regression test that fails before the fix.

**Out of scope** (replaced in Identity and Access, not patched): web UI login/sessions/invite routes, Telegram auth gate and join requests, the invite command and invitation-link storage.

**Must not be removed** in the dependency/dead-code cleanup: anything exported from a package's public `index.ts`, notably `OPQBuilder` and `Sequalizer` in `@cmd-hub/common` — they are public API.

## A. Hub ↔ node transport security

### A1. Register issues a session; every later node call presents it

Today `RegisterResponse.sessionToken` is always `''`, `heartbeat` trusts the `x-cmdhub-node-id` header, and `createWriteGrant` checks nothing.

- On successful Register the hub generates a random session token (32 bytes, base64url) and stores `{nodeId, fingerprint, generation}` in an in-memory `NodeSessionTable` keyed by token. `generation` increments per Register of the same node; a new Register invalidates the node's previous token.
- `heartbeat` and `createWriteGrant` require metadata `x-cmdhub-session`. Unknown or superseded token → `UNAUTHENTICATED`. In mTLS mode the peer cert fingerprint must also equal the session's fingerprint.
- The node ID used by these calls is taken from the session, never from headers or request fields (`WriteGrantRequest.nodeId` is ignored).
- Heartbeat `end`/`error` call `onNodeDisconnected` only if the stream's session is still the current generation for that node, and at most once per stream. This fixes the race where an old stream's late `error` detaches a freshly re-registered node.
- Heartbeat rejection emits a status error on the stream (`call.emit('error', {code, details})`, which grpc-js turns into the call status) and does not also call `call.end()`.

### A2. Register validates identity and state

- `req.nodeId !== req.manifest.nodeId` → `INVALID_ARGUMENT`; nothing attached.
- Node state `PENDING` → token and fingerprint are still verified and the response carries `assignedState = PENDING`, but **no session token** is issued, the manifest is **not** attached and `onNodeRegistered` is not called. The node does not start a heartbeat; it retries Register (see B1). Only `ACTIVE` nodes enter routing.
- A manifest rejected by the aggregator no longer calls `registry.deregister` (which permanently disabled the node). Register returns `FAILED_PRECONDITION` and the node stays in its current state; the operator fixes the manifest and restarts.

### A3. `replace` reaches the aggregator

`CmdHubApp._wrapAggregatorWarnings` forwards all arguments to the original `attach` (`(...args) => original(...args)`), so `{ replace: true }` from Register is honored and reconnecting nodes are not refused as "already attached".

### A4. Encrypted, authenticated hub → node calls

Nodes already have CA-signed certs from `npx cmd-hub node-add`.

- Hub: when not `insecure`, `InMemoryChannelResolver` dials nodes with `grpc.credentials.createSsl(caCert, hubKey, hubCert)` and a `checkServerIdentity` that requires the node's cert fingerprint to equal the fingerprint the node registered with.
- Node: `InvokeServerMiddleware` reads `invokeServer.tls.{caCertPath,certPath,keyPath}` and `invokeServer.hubCertFingerprint`, serves with `ServerCredentials.createSsl(ca, [{cert,key}], true)` (client cert required), and rejects every call whose peer cert fingerprint ≠ `hubCertFingerprint` with `PERMISSION_DENIED`.
- `HubClientMiddleware` likewise uses mTLS by default.
- **Breaking:** node middlewares default to TLS. Insecure mode requires an explicit `{ insecure: true }` (renamed from "credentials omitted") and logs a warning at startup, matching the hub's existing option.
- New CLI subcommand `npx cmd-hub hub-cert --ca-key <path> --ca-cert <path> --out-dir <dir> --host <name-or-ip>...` signs a hub leaf cert (extended key usage `serverAuth` + `clientAuth`, the `--host` values as subject alternative names), writes `hub.key`/`hub.crt`, and prints the fingerprint for node configs. Today `ca-init` only creates the CA and nothing issues a hub cert.
- Node certs from `node-add` must carry `serverAuth` (the node serves InvokeServer) in addition to `clientAuth`; if `signNodeCert` doesn't set both today, it is updated and the docs explain re-issuing existing node certs.

### A5. Write-grant limits

- `createWriteGrant` caps `maxBytes` at `grpc.maxGrantBytes` (config, default 100 MiB): larger requests are rejected with `INVALID_ARGUMENT`, and `0` (unset) means the cap.
- Grant validity becomes `gridfs.grantTtlSeconds` (default 600) instead of the hard-coded 60 s. A grant is valid if the upload **started** before expiry; bytes already received are not rejected after the fact.
- Expired, unused grants are swept from memory every minute.

## B. Node lifecycle

### B1. Reconnect

`HubClient` on heartbeat `end`/`error`: stop the timer, then re-run Register → `startHeartbeat` with exponential backoff (1 s, doubling, max 60 s, ±20 % jitter) until it succeeds or the app shuts down. The same loop handles a `PENDING` response: retry Register on the backoff schedule so approval via `npx cmd-hub node-approve` takes effect without restarting the node.

## C. Core correctness

### C1. Duplicate command names

`CmdDispatcher.validateCmdName` uses `this.cmd_registry.has(command)`. Registering a name twice throws.

### C2. `stopAllServices` hang

Attach the `"done"` listener (`once`) **before** calling `terminate()`; terminate services of a user in parallel; a 30 s per-service timeout logs and moves on so shutdown can't hang.

### C3. Session-log flush loses the last batch

`SessionLogWriter.flush()` loops: after awaiting an in-flight write, if the buffer is non-empty it writes again. `close()` therefore persists every recorded entry.

### C4. Argument defaults applied

Leaf defaults are the lowest-priority layer, below everything a user typed or saved:

- one-shots: `bindArgsForSpec` calls `unflattenArgs(tree, flat, { applyDefaults: true })`;
- services: `BaseCommandService` merges `leafDefaults(tree)` underneath `defaultData`, account, session and input layers (filling them as input would override saved values);
- hub side: a `required` leaf with a default counts as satisfied in `countRequiredLeaves`/`isAllArgsPassed` and in `CBParser`'s required-read check.

### C5. `@CmdArg` metadata leak into parent classes

The decorator reads its bag with own-metadata only (`Reflect.getOwnMetadata`) and writes a fresh object, so subclass args no longer appear on the parent. `readDecoratorMeta` gains an `own` variant; the prototype-chain merge in `buildArgTreeFromClass` already handles inheritance.

### C6. `name=value` rewrite

`handleCommand` rewrites `tok` → `--name value` only when `name` is a leaf path of the resolved command's arg tree; other tokens (e.g. URLs with `?a=b`) pass through unchanged. Tokens are split on runs of whitespace, so double spaces no longer create empty arguments.

### C7. `RemoteCmdInvoker.invoke` cleanup

- Dashboard registration, log-writer seeding and the event loop run inside one `try/finally` that always closes the log writer and detaches/removes the dashboard it registered.
- `removeDashboard` only removes the entry if it is still the same dashboard instance, so concurrent runs of the same command by one user don't remove each other's dashboard.
- Node side (`invoke-server.ts`): a cancel message or stream end/error that arrives while `executor.createService` is still pending is remembered; once the service exists it is terminated instead of started.

### C8. Small cleanups in `dispatcher.ts`

Move imports to the top; drop the duplicate `CommandInvoker` getter (keep `RemoteInvoker`); type `toRegister` so the 22 `as any` casts go away; use the transport `ManifestAggregator` type (via `Pick`) instead of the inline structural type.

## D. Packaging and dead code

- Declare what each package imports and drop what it doesn't. Verified with `depcheck` per package during implementation. Known so far:
  - `@cmd-hub/core`: add `zod`; remove unused runtime deps (`axios`, `cheerio`, `download`, `ngrok`, `express`, `qs`, `glob`, `async-lock`, `http-status`, `mime-types`, `node-forge`, `bcryptjs`, `commander`, `ts-command-line-args`, `find-process`, `fuzzy`, `superstruct`, `events`, and their `@types/*`); move `typescript` to dev.
  - `@cmd-hub/node`: remove `mongoose`.
- `.npmrc` keeps `node-linker=hoisted` for now, but a new `pnpm run check:deps` script (depcheck per workspace) fails on undeclared imports so the hoisting can't hide them again. The repo has no CI yet; the script is run as part of `pnpm run test`.
- Remove internal, unexported, unreferenced files: `packages/common/src/utils/math/misc.ts`, `packages/core/src/ui/command-processor/msg-bonder/borders.ts`, `plugins/storage/mongo/src/models/session-log.model.ts`, `plugins/ui/cli/src/utils/bars.ts` — each only after confirming it is not re-exported.
- `plugins/ui/web` build: `cp -r src/public/. build/src/public/` so rebuilds don't nest `public/public`.
- CLAUDE.md: add `packages/cli` to the package table; describe the mTLS defaults accurately.

## Testing

Each item gets a test that fails before the fix:

| Item | Test |
|---|---|
| A1 | heartbeat without/with forged session → `UNAUTHENTICATED`; superseded generation's `end` doesn't detach the new registration; write grant ignores request `nodeId` |
| A2 | mismatched manifest nodeId rejected; PENDING node not routable, becomes routable after approve + re-register; bad manifest doesn't disable node |
| A3 | re-register of an attached node succeeds through `CmdHubApp` |
| A4 | loopback with generated CA: hub → node call succeeds; call from a non-hub client cert → `PERMISSION_DENIED`; node with wrong server cert rejected by hub |
| A5 | oversized grant rejected; upload started before expiry accepted; expired grants swept |
| B1 | heartbeat drop → node re-registers and resumes; PENDING → approve → node becomes routable without restart |
| C1–C7 | unit tests per item (duplicate register throws; `stopAllServices` resolves; flush during in-flight write persists all entries; defaults applied in `unflattenArgs` and builder; subclass args absent from parent; URL with `=` untouched; dashboard cleaned up when the event loop throws, concurrent runs keep their dashboards, early cancel delivered) |
| D | `pnpm run build` and full test suite pass after dependency removal; undeclared-import check passes |

Existing suites must stay green (375 tests at the start of this project).
