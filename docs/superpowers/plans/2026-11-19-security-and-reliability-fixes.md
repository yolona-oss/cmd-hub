# Security and Reliability Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix the verified review findings in code that survives cmd-hub v2: hub ↔ node authentication and encryption, node reconnect, and core correctness bugs, plus dependency cleanup.

**Architecture:** Register now issues a per-node session token that every later node → hub call must present; hub → node calls use mTLS with fingerprint pinning in both directions; core bugs are fixed in place with a regression test each. No new packages.

**Tech Stack:** TypeScript 5.7, pnpm workspaces, `@grpc/grpc-js` 1.14, `node-forge`, mongoose 8 + GridFS, Jest 30 + ts-jest, mongodb-memory-server.

**Spec:** `docs/superpowers/specs/2026-11-19-security-and-reliability-fixes-design.md`

## Global Constraints

- Work on the current branch (`main`); the user declined a feature branch. Commit after every task.
- Every fix lands with a test that fails before the fix and passes after it.
- Do **not** touch: web UI login/sessions/invite routes (`plugins/ui/web/src/web-ui.ts` auth code), the Telegram auth gate (`plugins/ui/telegram/src/auth-gate.ts`), the invite command and invitation-link storage. Identity and Access replaces them.
- Do **not** delete anything exported from a package's public `index.ts` — notably `OPQBuilder` and `Sequalizer` in `@cmd-hub/common` are public API.
- Packages import each other by npm name (`@cmd-hub/common`, `@cmd-hub/transport`, …); no `paths` aliases.
- Match surrounding style: 4-space indent, no semicolons, single quotes in most files (keep a file's existing quote style).
- Defaults copied from the spec: `grpc.maxGrantBytes` = 100 MiB (`104857600`); `gridfs.grantTtlSeconds` = 600; reconnect backoff 1 s doubling to max 60 s with ±20 % jitter; `stopAllServices` per-service timeout 30 s.
- Run a package's tests with `cd <package dir> && pnpm exec jest <path>`. The first cold run can time out (mongodb-memory-server download); rerun once before debugging.
- Existing suites must stay green: 375 tests at the start (common 109, core 153, node 54, transport 27, storage-mongo 23, plugins 9).

## Review Focus

- A node that restarts while the hub still holds its old heartbeat stream must end up routable, with exactly one live session (Task 3 stale-stream test, Task 4 replace test).
- A PENDING node that is approved while running must become routable without a restart (Task 5 PENDING → ACTIVE test).
- An upload that starts just before its grant expires must still complete (Task 6 started-grant test).
- A node configured for TLS but missing one of the cert paths must fail at startup with a message naming the missing keys, not later at first call (Task 9 config tests).
- Values typed after a command that contain `=` but aren't argument names (URLs with query strings) must reach the command unchanged (Task 11 tokenizer tests).

---

## File map

| File | Change |
|---|---|
| `packages/transport/src/grpc-server/node-session-table.ts` | **new** — in-memory node session table |
| `packages/transport/src/grpc-server/cmd-hub-service-impl.ts` | session issue/auth, Register validation, PENDING handling, write-grant cap, stale-stream guard |
| `packages/transport/src/grpc-server/tls.ts` | `fingerprintFromDer`, `loadHubClientTls`, `hubToNodeCredentials` |
| `packages/transport/src/ca.ts` | `signHubCert`, shared `signLeafCert` |
| `packages/transport/src/client/grpc-cmd-node-client.ts` | resolver passes `nodeId` to `makeClient` |
| `packages/transport/src/index.ts` | export session table |
| `packages/cli/src/index.ts` | `hub-cert` subcommand |
| `packages/core/src/cmdhub/cmd-hub-app.ts` | forward all `attach` args |
| `packages/core/src/middleware/grpc-server-middleware.ts` | `maxGrantBytes`, hub → node mTLS |
| `packages/core/src/ui/command-processor/dispatcher.ts` | duplicate names, `stopAllServices`, tokenizer, cleanups |
| `packages/core/src/ui/command-processor/arg-tokens.ts` | **new** — `tokenizeCommandArgs` |
| `packages/core/src/ui/command-processor/built-in-cmd/index.ts` | typed `toRegister` |
| `packages/core/src/ui/command-processor/remote-invoker.ts` | cleanup on every exit path |
| `packages/core/src/ui/command-processor/builder/interpreter/parser.ts` | required leaf with default counts as read |
| `packages/node/src/runtime/hub-client.ts` | session metadata, `connect`, reconnect loop, explicit credentials |
| `packages/node/src/runtime/invoke-server.ts` | `authorizeCall`, early cancel |
| `packages/node/src/middleware/hub-client-middleware.ts` | TLS config, `insecure`, `connect` |
| `packages/node/src/middleware/invoke-server-middleware.ts` | TLS config, `insecure`, hub fingerprint check |
| `packages/common/src/command/tree.ts` | `leafDefaults`, `unflattenArgs` `applyDefaults` |
| `packages/common/src/command/cmd-one-shot.ts` | apply defaults |
| `packages/common/src/command/metadata.ts` | `readOwnDecoratorMeta` |
| `packages/common/src/command/arg-decorator.ts` | own-metadata reads |
| `packages/common/src/service/base-command-service.ts` | leaf defaults as lowest layer |
| `packages/common/src/service/session-log-writer.ts` | flush loop |
| `plugins/storage/mongo/src/files/gridfs-backend.ts` | configurable TTL, `markStarted`, sweep, `close` |
| `plugins/storage/mongo/src/files/upload-endpoint.ts` | call `markStarted` |
| `plugins/storage/mongo/src/middleware/gridfs-storage-middleware.ts` | `grantTtlSeconds` config |
| package manifests, `scripts/check-deps.sh`, `package.json`, `CLAUDE.md`, `plugins/ui/web/package.json` | packaging + docs |

---

### Task 1: Node session table

**Files:**
- Create: `packages/transport/src/grpc-server/node-session-table.ts`
- Modify: `packages/transport/src/index.ts`
- Test: `packages/transport/src/grpc-server/__tests__/node-session-table.test.ts`

**Interfaces:**
- Produces: `NodeSession { token: string; nodeId: string; fingerprint: string; generation: number }`, `class NodeSessionTable { issue(nodeId, fingerprint): NodeSession; resolve(token): NodeSession | null; isCurrent(session): boolean; revoke(session): boolean }`, `SESSION_METADATA_KEY = 'x-cmdhub-session'`.

- [ ] **Step 1: Write the failing test**

```ts
import { NodeSessionTable, SESSION_METADATA_KEY } from '../node-session-table'

describe('NodeSessionTable', () => {
    it('issues a resolvable session per node', () => {
        const t = new NodeSessionTable()
        const s = t.issue('n1', 'fp1')
        expect(s.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
        expect(t.resolve(s.token)).toEqual({ token: s.token, nodeId: 'n1', fingerprint: 'fp1', generation: 1 })
        expect(t.isCurrent(s)).toBe(true)
    })

    it('a new issue for the same node supersedes the old token', () => {
        const t = new NodeSessionTable()
        const first = t.issue('n1', 'fp1')
        const second = t.issue('n1', 'fp1')
        expect(second.generation).toBe(2)
        expect(t.resolve(first.token)).toBeNull()
        expect(t.isCurrent(first)).toBe(false)
        expect(t.isCurrent(second)).toBe(true)
    })

    it('revoke only removes the current session', () => {
        const t = new NodeSessionTable()
        const first = t.issue('n1', 'fp1')
        const second = t.issue('n1', 'fp1')
        expect(t.revoke(first)).toBe(false)
        expect(t.resolve(second.token)).not.toBeNull()
        expect(t.revoke(second)).toBe(true)
        expect(t.resolve(second.token)).toBeNull()
    })

    it('exports the metadata key nodes send the token under', () => {
        expect(SESSION_METADATA_KEY).toBe('x-cmdhub-session')
    })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/transport && pnpm exec jest src/grpc-server/__tests__/node-session-table.test.ts`
Expected: FAIL — `Cannot find module '../node-session-table'`.

- [ ] **Step 3: Implement**

`packages/transport/src/grpc-server/node-session-table.ts`:

```ts
import { randomBytes } from 'crypto'

/** gRPC metadata key a node sends its session token under on every call
 *  after Register. */
export const SESSION_METADATA_KEY = 'x-cmdhub-session'

export interface NodeSession {
    readonly token: string
    readonly nodeId: string
    readonly fingerprint: string
    readonly generation: number
}

/** In-memory table of live node sessions. One current session per node:
 *  issuing a new one supersedes the previous token, so a late event from
 *  an old heartbeat stream can be told apart from the live one. */
export class NodeSessionTable {
    private readonly byToken = new Map<string, NodeSession>()
    private readonly currentByNode = new Map<string, NodeSession>()
    private readonly generations = new Map<string, number>()

    issue(nodeId: string, fingerprint: string): NodeSession {
        const generation = (this.generations.get(nodeId) ?? 0) + 1
        this.generations.set(nodeId, generation)
        const prev = this.currentByNode.get(nodeId)
        if (prev) this.byToken.delete(prev.token)
        const session: NodeSession = {
            token: randomBytes(32).toString('base64url'),
            nodeId,
            fingerprint,
            generation,
        }
        this.byToken.set(session.token, session)
        this.currentByNode.set(nodeId, session)
        return session
    }

    resolve(token: string): NodeSession | null {
        return this.byToken.get(token) ?? null
    }

    isCurrent(session: NodeSession): boolean {
        return this.currentByNode.get(session.nodeId)?.token === session.token
    }

    /** Drops the node's session only if `session` is still the current one.
     *  Returns whether anything was removed. */
    revoke(session: NodeSession): boolean {
        if (!this.isCurrent(session)) return false
        this.byToken.delete(session.token)
        this.currentByNode.delete(session.nodeId)
        return true
    }
}
```

In `packages/transport/src/index.ts`, after the `cmd-hub-service-impl` export line add:

```ts
export * from './grpc-server/node-session-table'
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd packages/transport && pnpm exec jest src/grpc-server/__tests__/node-session-table.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add packages/transport/src/grpc-server/node-session-table.ts packages/transport/src/grpc-server/__tests__/node-session-table.test.ts packages/transport/src/index.ts
git commit -m "feat(transport): add per-node session table"
```

---

### Task 2: Register validates identity and state, issues a session

**Files:**
- Modify: `packages/transport/src/grpc-server/cmd-hub-service-impl.ts` (register handler, `CmdHubServiceDeps`)
- Test: `plugins/storage/mongo/src/__tests__/integration/cmd-hub-service.test.ts`

**Interfaces:**
- Consumes: `NodeSessionTable`, `NodeSession` (Task 1).
- Produces: `CmdHubServiceDeps.sessions?: NodeSessionTable`; `CmdHubServiceDeps.onNodeRegistered?: (nodeId: string, listenAddress: string, fingerprint: string) => void` (third arg is new); `RegisterResponse.sessionToken` is non-empty for ACTIVE nodes and `''` otherwise.

- [ ] **Step 1: Write the failing tests**

In `cmd-hub-service.test.ts`, add a shared session table so later tests can inspect it. In the `describe` block's variable list add `let sessions: NodeSessionTable` and import `NodeSessionTable` from `@cmd-hub/transport`. In `beforeAll`, before `startHubGrpcServer`, add `sessions = new NodeSessionTable()` and pass `sessions,` in the server options.

Add these tests inside the `describe`:

```ts
    it('returns a session token for an ACTIVE node', async () => {
        const { nodeId, token } = await registry.provision({
            nodeName: 'sess', certFingerprint: FP, createdVia: 'manual', autoActivate: true,
        })
        const res: RegisterResponse = await callUnary(client.register.bind(client), {
            nodeId, token, listenAddress: '', manifest: blankManifest(nodeId, 'cmd-sess'),
        }, metaWithFingerprint(FP))
        expect(res.assignedState).toBe(1)
        expect(res.sessionToken).not.toBe('')
        expect(sessions.resolve(res.sessionToken)?.nodeId).toBe(nodeId)
    })

    it('rejects Register when manifest.nodeId differs from nodeId', async () => {
        const { nodeId, token } = await registry.provision({
            nodeName: 'mismatch', certFingerprint: FP, createdVia: 'manual', autoActivate: true,
        })
        await expect(callUnary(client.register.bind(client), {
            nodeId, token, listenAddress: '', manifest: blankManifest('someone-else', 'cmd-mm'),
        }, metaWithFingerprint(FP))).rejects.toMatchObject({ code: grpc.status.INVALID_ARGUMENT })
        expect(aggregator.getManifest(nodeId)).toBeUndefined()
        expect(aggregator.getManifest('someone-else')).toBeUndefined()
    })

    it('does not route a PENDING node until it is approved and re-registers', async () => {
        const { nodeId, token } = await registry.provision({
            nodeName: 'pending', certFingerprint: FP, createdVia: 'manual', autoActivate: false,
        })
        const req: RegisterRequest = {
            nodeId, token, listenAddress: '127.0.0.1:50099', manifest: blankManifest(nodeId, 'cmd-pending'),
        }
        const pending: RegisterResponse = await callUnary(client.register.bind(client), req, metaWithFingerprint(FP))
        expect(pending.assignedState).toBe(0)
        expect(pending.sessionToken).toBe('')
        expect(aggregator.getManifest(nodeId)).toBeUndefined()
        expect(registrationCallbacks.map(c => c.nodeId)).not.toContain(nodeId)

        await registry.approve(nodeId)
        const active: RegisterResponse = await callUnary(client.register.bind(client), req, metaWithFingerprint(FP))
        expect(active.assignedState).toBe(1)
        expect(active.sessionToken).not.toBe('')
        expect(aggregator.getManifest(nodeId)?.commands[0].name).toBe('cmd-pending')
    })
```

In the existing test `rejects Register with a conflicting manifest (compatibility_id mismatch)`, after the final `expect`, add:

```ts
        // A bad manifest must not permanently disable the node.
        expect((await registry.get(second.nodeId))?.state).toBe('ACTIVE')
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd plugins/storage/mongo && pnpm exec jest src/__tests__/integration/cmd-hub-service.test.ts`
Expected: FAIL — TypeScript error that `sessions` is not a known option, then (after Step 3 types exist) assertion failures: empty `sessionToken`, mismatched manifest attached, PENDING node attached, conflicting node state `DISABLED`.

- [ ] **Step 3: Implement**

In `cmd-hub-service-impl.ts`:

1. Add the import: `import { NodeSessionTable } from './node-session-table'`.
2. In `CmdHubServiceDeps` replace the `onNodeRegistered` line and add `sessions`:

```ts
    onNodeRegistered?: (nodeId: string, listenAddress: string, fingerprint: string) => void
    onNodeDisconnected?: (nodeId: string) => void
    /** Live node sessions. Defaults to a fresh in-memory table. */
    sessions?: NodeSessionTable
```

3. At the top of `makeCmdHubServiceImpl`, after `resolveFingerprint`, add `const sessions = deps.sessions ?? new NodeSessionTable()`.
4. Replace the body of the `register` handler's `try` block (from `const req = call.request` through `callback(null, response)`) with:

```ts
                    const req = call.request
                    if (!req.manifest) {
                        callback({
                            code: grpc.status.INVALID_ARGUMENT,
                            message: 'RegisterRequest.manifest is required',
                        } as grpc.ServiceError, null)
                        return
                    }
                    if (req.manifest.nodeId !== req.nodeId) {
                        callback({
                            code: grpc.status.INVALID_ARGUMENT,
                            message: `manifest.nodeId "${req.manifest.nodeId}" does not match nodeId "${req.nodeId}"`,
                        } as grpc.ServiceError, null)
                        return
                    }
                    const fp = resolveFingerprint(call)
                    if (!fp) {
                        callback({
                            code: grpc.status.UNAUTHENTICATED,
                            message: 'no client certificate fingerprint available',
                        } as grpc.ServiceError, null)
                        return
                    }

                    let rec
                    try {
                        rec = await deps.registry.markRegistered(req.nodeId, {
                            presentedToken: req.token,
                            presentedFingerprint: fp,
                            manifestSnapshotId: `${req.nodeId}@${Date.now()}`,
                        })
                    } catch (err) {
                        callback({
                            code: grpc.status.UNAUTHENTICATED,
                            message: (err as Error).message,
                        } as grpc.ServiceError, null)
                        return
                    }

                    // Only ACTIVE nodes enter routing. A PENDING node learns its
                    // state and retries Register until an operator approves it.
                    if (rec.state !== 'ACTIVE') {
                        log.info(`CmdHubService: node "${req.nodeId}" registered but is ${rec.state}; not routable`)
                        callback(null, {
                            sessionToken: '',
                            pollIntervalMs: HEARTBEAT_INTERVAL_MS,
                            assignedState: rec.state === 'PENDING' ? 0 : 2,
                        })
                        return
                    }

                    // `replace: true` swaps any stale prior session in-place
                    // so reconnects emit `onChange` once, not twice.
                    const attach = deps.aggregator.attach(
                        toAggregated(req.manifest),
                        undefined,
                        { replace: true },
                    )
                    if (!attach.ok) {
                        // The node keeps its state; the operator fixes the
                        // manifest and restarts it.
                        callback({
                            code: grpc.status.FAILED_PRECONDITION,
                            message: 'manifest rejected: ' + attach.rejected
                                .map((r) => `${r.command}: ${r.reason}`).join('; '),
                        } as grpc.ServiceError, null)
                        return
                    }

                    const session = sessions.issue(req.nodeId, fp)
                    if (req.listenAddress) {
                        deps.onNodeRegistered?.(req.nodeId, req.listenAddress, fp)
                    }

                    log.info(`CmdHubService: registered node "${req.nodeId}" (generation=${session.generation}, listen=${req.listenAddress || '(none)'})`)
                    callback(null, {
                        sessionToken: session.token,
                        pollIntervalMs: HEARTBEAT_INTERVAL_MS,
                        assignedState: 1,
                    })
```

`RegisterResponse` stays imported as a type; the object literals above satisfy it.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd plugins/storage/mongo && pnpm exec jest src/__tests__/integration/cmd-hub-service.test.ts`
Expected: the new Register tests PASS. The existing `Heartbeat records metric samples` and `CreateWriteGrant` tests still pass at this point (they are tightened in Task 3).

Run: `cd packages/transport && pnpm run build`
Expected: build succeeds.

- [ ] **Step 5: Commit**

```bash
git add packages/transport/src/grpc-server/cmd-hub-service-impl.ts plugins/storage/mongo/src/__tests__/integration/cmd-hub-service.test.ts
git commit -m "fix(transport): validate Register identity, keep PENDING nodes out of routing"
```

---

### Task 3: Authenticate heartbeat and write grants by session; cap grant size

**Files:**
- Modify: `packages/transport/src/grpc-server/cmd-hub-service-impl.ts` (heartbeat, createWriteGrant, deps)
- Modify: `packages/core/src/middleware/grpc-server-middleware.ts` (schema + wiring)
- Test: `plugins/storage/mongo/src/__tests__/integration/cmd-hub-service.test.ts`

**Interfaces:**
- Consumes: `NodeSessionTable`, `SESSION_METADATA_KEY` (Task 1); Register issuing sessions (Task 2).
- Produces: `CmdHubServiceDeps.maxGrantBytes?: number` (default `DEFAULT_MAX_GRANT_BYTES = 104857600`, exported); config key `grpc.maxGrantBytes`.

- [ ] **Step 1: Write the failing tests**

In `cmd-hub-service.test.ts`:

Add `let disconnects: string[]` to the variables; in `beforeAll` set `disconnects = []` and pass to the server:

```ts
            onNodeDisconnected: (nodeId) => { disconnects.push(nodeId); aggregator.detach(nodeId) },
            maxGrantBytes: 1_000_000,
```

Add helpers after `blankManifest`:

```ts
function sessionMeta(sessionToken: string): grpc.Metadata {
    const md = metaWithFingerprint(FP)
    md.set('x-cmdhub-session', sessionToken)
    return md
}

function heartbeatError(client: CmdHubServiceClient, md: grpc.Metadata): Promise<grpc.ServiceError> {
    return new Promise((resolve) => {
        const hb = client.heartbeat(md)
        hb.on('data', () => { /* ignore */ })
        hb.on('error', (e: grpc.ServiceError) => resolve(e))
    })
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
```

Add a `registerActive` helper inside the `describe` (it needs `registry` and `client`):

```ts
    async function registerActive(name: string, cmd: string) {
        const { nodeId, token } = await registry.provision({
            nodeName: name, certFingerprint: FP, createdVia: 'manual', autoActivate: true,
        })
        const req: RegisterRequest = { nodeId, token, listenAddress: '', manifest: blankManifest(nodeId, cmd) }
        const res: RegisterResponse = await callUnary(client.register.bind(client), req, metaWithFingerprint(FP))
        return { nodeId, token, req, sessionToken: res.sessionToken }
    }
```

Replace the existing `CreateWriteGrant returns a usable grant pointing at the hub` test with:

```ts
    it('CreateWriteGrant returns a usable grant pointing at the hub', async () => {
        const { nodeId, sessionToken } = await registerActive('wg', 'cmd-wg')
        const spy = jest.spyOn(fileService, 'issueWriteGrant')
        const req: WriteGrantRequest = {
            sessionId: 's1', nodeId: 'spoofed-node', name: 'report.csv',
            mime: 'text/csv', ttlSeconds: 3600, permanent: false, maxBytes: 10_000,
        }
        const grant: WriteGrant = await callUnary(
            client.createWriteGrant.bind(client), req, sessionMeta(sessionToken),
        )
        expect(grant.uploadUrl).toContain('http://hub.test')
        expect(grant.prospectiveHandle?.backend).toBe('gridfs')
        expect(grant.prospectiveHandle?.name).toBe('report.csv')
        // The node id comes from the session, never from the request.
        expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ nodeId }))
        spy.mockRestore()
    })

    it('CreateWriteGrant without a session is UNAUTHENTICATED', async () => {
        const req: WriteGrantRequest = {
            sessionId: 's1', nodeId: 'n1', name: 'x', mime: 'text/plain',
            ttlSeconds: 60, permanent: false, maxBytes: 10,
        }
        await expect(callUnary(client.createWriteGrant.bind(client), req, metaWithFingerprint(FP)))
            .rejects.toMatchObject({ code: grpc.status.UNAUTHENTICATED })
    })

    it('CreateWriteGrant above maxGrantBytes is INVALID_ARGUMENT', async () => {
        const { sessionToken } = await registerActive('wg-big', 'cmd-wg-big')
        const req: WriteGrantRequest = {
            sessionId: 's1', nodeId: '', name: 'big.bin', mime: 'application/octet-stream',
            ttlSeconds: 60, permanent: false, maxBytes: 1_000_001,
        }
        await expect(callUnary(client.createWriteGrant.bind(client), req, sessionMeta(sessionToken)))
            .rejects.toMatchObject({ code: grpc.status.INVALID_ARGUMENT })
    })
```

Replace the existing `Heartbeat records metric samples and updates lastSeen` test's setup: delete the provision + register lines and the `md` construction, and start it with:

```ts
        const { nodeId, sessionToken } = await registerActive('hb', 'cmd-hb')
        const hb = client.heartbeat(sessionMeta(sessionToken))
```

(the rest of that test is unchanged).

Add:

```ts
    it('Heartbeat without a session is UNAUTHENTICATED', async () => {
        const md = metaWithFingerprint(FP)
        md.set('x-cmdhub-node-id', 'whatever')
        const err = await heartbeatError(client, md)
        expect(err.code).toBe(grpc.status.UNAUTHENTICATED)
    })

    it('Heartbeat with a forged session is UNAUTHENTICATED', async () => {
        const err = await heartbeatError(client, sessionMeta('forged-token'))
        expect(err.code).toBe(grpc.status.UNAUTHENTICATED)
    })

    it('ending the current heartbeat stream disconnects the node', async () => {
        const { nodeId, sessionToken } = await registerActive('hb-end', 'cmd-hb-end')
        const hb = client.heartbeat(sessionMeta(sessionToken))
        hb.on('data', () => { /* ignore */ })
        hb.on('error', () => { /* ignore */ })
        hb.write({ timestampMs: Date.now(), samples: [] })
        await sleep(50)
        hb.end()
        await sleep(100)
        expect(disconnects).toContain(nodeId)
        expect(aggregator.getManifest(nodeId)).toBeUndefined()
    })

    it('a stale heartbeat stream ending does not detach a re-registered node', async () => {
        const first = await registerActive('hb-stale', 'cmd-hb-stale')
        const oldStream = client.heartbeat(sessionMeta(first.sessionToken))
        oldStream.on('data', () => { /* ignore */ })
        oldStream.on('error', () => { /* ignore */ })
        oldStream.write({ timestampMs: Date.now(), samples: [] })
        await sleep(50)

        const again: RegisterResponse = await callUnary(
            client.register.bind(client), first.req, metaWithFingerprint(FP),
        )
        expect(again.sessionToken).not.toBe(first.sessionToken)

        oldStream.end()
        await sleep(100)
        expect(disconnects).not.toContain(first.nodeId)
        expect(aggregator.getManifest(first.nodeId)?.commands[0].name).toBe('cmd-hb-stale')
    })
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd plugins/storage/mongo && pnpm exec jest src/__tests__/integration/cmd-hub-service.test.ts`
Expected: FAIL — `maxGrantBytes` unknown option; once typed: unauthenticated heartbeat/grant calls succeed, spoofed `nodeId` reaches `issueWriteGrant`, stale stream detaches the node.

- [ ] **Step 3: Implement the hub side**

In `cmd-hub-service-impl.ts`:

1. Change the session-table import to `import { NodeSessionTable, SESSION_METADATA_KEY, type NodeSession } from './node-session-table'`.
2. Below `HEARTBEAT_INTERVAL_MS` add:

```ts
/** Default upper bound for a single write grant: 100 MiB. */
export const DEFAULT_MAX_GRANT_BYTES = 100 * 1024 * 1024

type AnyServerCall = grpc.ServerUnaryCall<unknown, unknown> | grpc.ServerDuplexStream<unknown, unknown>

function statusError(code: grpc.status, details: string): grpc.ServiceError {
    return Object.assign(new Error(details), { code, details, metadata: new grpc.Metadata() })
}
```

3. In `CmdHubServiceDeps` add:

```ts
    /** Largest `maxBytes` a node may request per write grant. */
    maxGrantBytes?: number
```

4. In `makeCmdHubServiceImpl`, after `const sessions = ...` add:

```ts
    const maxGrantBytes = deps.maxGrantBytes ?? DEFAULT_MAX_GRANT_BYTES

    /** Resolves the caller's session from metadata and checks the peer
     *  fingerprint still matches the one it registered with. */
    function authenticate(call: AnyServerCall): NodeSession | null {
        const md = call.metadata.get(SESSION_METADATA_KEY)
        const token = md.length > 0 ? String(md[0]) : ''
        if (!token) return null
        const session = sessions.resolve(token)
        if (!session) return null
        const fp = resolveFingerprint(call)
        if (!fp || fp !== session.fingerprint) return null
        return session
    }
```

5. Replace the whole `heartbeat(...)` method with:

```ts
        heartbeat(call: grpc.ServerDuplexStream<HeartbeatClient, HeartbeatServer>) {
            const session = authenticate(call as AnyServerCall)
            if (!session) {
                // grpc-js turns an 'error' emitted on a server stream into the call status.
                call.emit('error', statusError(grpc.status.UNAUTHENTICATED, 'invalid or missing node session'))
                return
            }
            const nodeId = session.nodeId
            let disconnected = false
            const disconnect = (why: string) => {
                if (disconnected) return
                disconnected = true
                if (sessions.revoke(session)) {
                    log.info(`CmdHubService: heartbeat stream ${why} for node "${nodeId}"`)
                    deps.onNodeDisconnected?.(nodeId)
                } else {
                    log.info(`CmdHubService: stale heartbeat stream ${why} for node "${nodeId}" (generation ${session.generation}); ignoring`)
                }
            }

            call.on('data', (msg: HeartbeatClient) => {
                if (!sessions.isCurrent(session)) {
                    call.emit('error', statusError(grpc.status.UNAUTHENTICATED, 'node session superseded'))
                    return
                }
                void (async () => {
                    await deps.registry.touchLastSeen(nodeId).catch(() => undefined)
                    if (msg.samples?.length) deps.metrics.push(nodeId, msg.samples)
                    call.write({ timestampMs: Date.now(), shutdown: undefined } as HeartbeatServer)
                })()
            })

            call.on('end', () => {
                disconnect('ended')
                call.end()
            })
            call.on('error', (e) => {
                log.warn(`CmdHubService: heartbeat stream errored for node "${nodeId}": ${(e as Error)?.message ?? e}`)
                disconnect('errored')
            })
        },
```

6. In `createWriteGrant`, replace `const req = call.request` and the `issueWriteGrant` call with:

```ts
                    const session = authenticate(call as AnyServerCall)
                    if (!session) {
                        callback(statusError(grpc.status.UNAUTHENTICATED, 'invalid or missing node session'), null)
                        return
                    }
                    const req = call.request
                    const requested = Number(req.maxBytes)
                    if (requested > maxGrantBytes) {
                        callback(statusError(
                            grpc.status.INVALID_ARGUMENT,
                            `maxBytes ${requested} exceeds the hub limit of ${maxGrantBytes}`,
                        ), null)
                        return
                    }
                    const grant = await deps.fileService.issueWriteGrant({
                        sessionId: req.sessionId || null,
                        nodeId: session.nodeId,
                        name: req.name,
                        mime: req.mime,
                        ttlSeconds: req.ttlSeconds,
                        permanent: req.permanent,
                        maxBytes: requested > 0 ? requested : maxGrantBytes,
                    })
```

- [ ] **Step 4: Wire the config in core**

In `packages/core/src/middleware/grpc-server-middleware.ts`:

- Add `DEFAULT_MAX_GRANT_BYTES` to the `@cmd-hub/transport` import list.
- In the schema, after `bindAddress`, add `maxGrantBytes: z.number().int().positive().default(DEFAULT_MAX_GRANT_BYTES),`.
- In the `startHubGrpcServer({...})` options add `maxGrantBytes: cfg.maxGrantBytes,`.

- [ ] **Step 5: Run tests to verify they pass**

Run: `cd plugins/storage/mongo && pnpm exec jest src/__tests__/integration/cmd-hub-service.test.ts src/__tests__/integration/mtls.test.ts`
Expected: PASS.

Run: `pnpm run build && cd packages/core && pnpm exec jest`
Expected: build succeeds; core suite PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/transport/src/grpc-server/cmd-hub-service-impl.ts packages/core/src/middleware/grpc-server-middleware.ts plugins/storage/mongo/src/__tests__/integration/cmd-hub-service.test.ts
git commit -m "fix(transport): authenticate heartbeat and write grants by node session"
```

---

### Task 4: `CmdHubApp` forwards `replace` to the aggregator

**Files:**
- Modify: `packages/core/src/cmdhub/cmd-hub-app.ts` (`_wrapAggregatorWarnings`)
- Test: `packages/core/src/cmdhub/__tests__/cmd-hub-app-attach-replace.test.ts`

**Interfaces:** none new.

- [ ] **Step 1: Write the failing test**

```ts
import { z } from 'zod'
import { ManifestAggregator } from '@cmd-hub/transport'
import { CmdHubApp } from '../cmd-hub-app'

function manifest(nodeId: string): any {
    return {
        nodeId, nodeName: nodeId, version: '1.0.0',
        commands: [{
            name: 'echo', compatibilityId: 'com.ex.echo', version: '1.0.0',
            description: '', aliases: [], requires: [],
        }],
        services: [], configs: [], hardware: {}, metrics: {}, publishedCapabilities: [],
    }
}

describe('CmdHubApp aggregator wrapper', () => {
    it('passes { replace: true } through so re-registering nodes are accepted', () => {
        const app = new CmdHubApp<any>({
            configPath: '', baseSchema: z.object({}), inlineConfig: {}, name: 'attach-replace-test',
        })
        const agg = new ManifestAggregator()
        ;(app as unknown as { _wrapAggregatorWarnings(a: ManifestAggregator): void })._wrapAggregatorWarnings(agg)

        expect(agg.attach(manifest('n1')).ok).toBe(true)
        expect(agg.attach(manifest('n1'), undefined, { replace: true }).ok).toBe(true)
    })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/core && pnpm exec jest src/cmdhub/__tests__/cmd-hub-app-attach-replace.test.ts`
Expected: FAIL — second `attach` returns `ok: false` ("already attached").

- [ ] **Step 3: Implement**

In `_wrapAggregatorWarnings`, replace

```ts
        aggregator.attach = (m, uiReqs) => {
            const result = original(m, uiReqs)
```

with

```ts
        aggregator.attach = (...args: Parameters<ManifestAggregator['attach']>) => {
            const result = original(...args)
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd packages/core && pnpm exec jest src/cmdhub/__tests__/cmd-hub-app-attach-replace.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/cmdhub/cmd-hub-app.ts packages/core/src/cmdhub/__tests__/cmd-hub-app-attach-replace.test.ts
git commit -m "fix(core): forward attach options through the aggregator warning wrapper"
```

---

### Task 5: Node sends its session and reconnects

**Files:**
- Modify: `packages/node/src/runtime/hub-client.ts`
- Modify: `packages/node/src/middleware/hub-client-middleware.ts` (`install` uses `connect`)
- Test: `packages/node/src/runtime/__tests__/hub-client.test.ts`

**Interfaces:**
- Consumes: hub behaviour from Tasks 2–3 (`sessionToken`, `assignedState` 1 = ACTIVE, 0 = PENDING).
- Produces: `HubClient.connect(manifest: NodeManifest, metrics: MetricsCollector): Promise<RegisterResponse>`; `HubClientOptions.reconnectInitialMs?: number` (default 1000), `HubClientOptions.reconnectMaxMs?: number` (default 60000). `HubClient` now requires `credentials` when no `client` is injected (Task 9 relies on this).

- [ ] **Step 1: Write the failing tests**

`packages/node/src/runtime/__tests__/hub-client.test.ts`:

```ts
import * as grpc from '@grpc/grpc-js'
import { EventEmitter } from 'events'
import { CmdHubProto } from '@cmd-hub/transport'
import { HubClient, type IHubServiceClient } from '../hub-client'
import { MetricsCollector } from '../../manifest/metrics-collector'

type RegisterRequest = CmdHubProto.RegisterRequest
type RegisterResponse = CmdHubProto.RegisterResponse
type HeartbeatClient = CmdHubProto.HeartbeatClient
type HeartbeatServer = CmdHubProto.HeartbeatServer
type WriteGrantRequest = CmdHubProto.WriteGrantRequest
type WriteGrantResponse = CmdHubProto.WriteGrant

const ACTIVE: RegisterResponse = { sessionToken: 'sess-1', pollIntervalMs: 10_000, assignedState: 1 }
const PENDING: RegisterResponse = { sessionToken: '', pollIntervalMs: 10_000, assignedState: 0 }

class ScriptedHub implements IHubServiceClient {
    registerCalls = 0
    heartbeatMetadata: grpc.Metadata[] = []
    grantMetadata: grpc.Metadata[] = []
    streams: EventEmitter[] = []
    constructor(private readonly responses: RegisterResponse[]) {}

    register(_req: RegisterRequest, _md: grpc.Metadata, cb: (e: grpc.ServiceError | null, r: RegisterResponse) => void) {
        const resp = this.responses[Math.min(this.registerCalls, this.responses.length - 1)]
        this.registerCalls += 1
        setImmediate(() => cb(null, resp))
        return {} as grpc.ClientUnaryCall
    }
    heartbeat(md: grpc.Metadata) {
        this.heartbeatMetadata.push(md)
        const s = new EventEmitter() as EventEmitter & { write: (m: HeartbeatClient) => boolean; end: () => void }
        s.write = () => true
        s.end = () => { s.emit('end') }
        this.streams.push(s)
        return s as unknown as grpc.ClientDuplexStream<HeartbeatClient, HeartbeatServer>
    }
    createWriteGrant(_req: WriteGrantRequest, md: grpc.Metadata, cb: (e: grpc.ServiceError | null, r: WriteGrantResponse) => void) {
        this.grantMetadata.push(md)
        setImmediate(() => cb(null, { grantId: 'g', uploadUrl: 'u', token: 't', expiresAtMs: 0, prospectiveHandle: undefined }))
        return {} as grpc.ClientUnaryCall
    }
    close() { /* noop */ }
}

const manifest: CmdHubProto.NodeManifest = {
    nodeId: 'n-1', nodeName: 'n1', version: '0.0.1',
    commands: [], services: [], configs: [],
    hardware: { cpuCores: 1, totalMemoryBytes: 1, os: 'x', arch: 'x', hostname: 'h' },
    metrics: { gauges: [], counters: [], histograms: [] },
    publishedCapabilities: [],
}

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
    const start = Date.now()
    while (!cond()) {
        if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out')
        await new Promise((r) => setTimeout(r, 5))
    }
}

function makeClient(hub: ScriptedHub) {
    return new HubClient({
        address: 'hub:1', token: 't', nodeId: 'n-1', listenAddress: '', certFingerprint: 'fp',
        client: hub, reconnectInitialMs: 5, reconnectMaxMs: 20, heartbeatIntervalMs: 60_000,
    })
}

describe('HubClient', () => {
    it('sends the session token on heartbeat and write-grant calls', async () => {
        const hub = new ScriptedHub([ACTIVE])
        const c = makeClient(hub)
        await c.connect(manifest, new MetricsCollector())
        await c.createWriteGrant({
            sessionId: '', nodeId: '', name: 'a', mime: 'text/plain', ttlSeconds: 1, permanent: false, maxBytes: 1,
        })
        expect(hub.heartbeatMetadata[0].get('x-cmdhub-session')).toEqual(['sess-1'])
        expect(hub.grantMetadata[0].get('x-cmdhub-session')).toEqual(['sess-1'])
        await c.close()
    })

    it('re-registers and restarts the heartbeat after the stream errors', async () => {
        const hub = new ScriptedHub([ACTIVE])
        const c = makeClient(hub)
        await c.connect(manifest, new MetricsCollector())
        hub.streams[0].emit('error', new Error('boom'))
        await waitFor(() => hub.registerCalls === 2 && hub.heartbeatMetadata.length === 2)
        await c.close()
    })

    it('keeps retrying while PENDING and starts the heartbeat once ACTIVE', async () => {
        const hub = new ScriptedHub([PENDING, PENDING, ACTIVE])
        const c = makeClient(hub)
        const first = await c.connect(manifest, new MetricsCollector())
        expect(first.assignedState).toBe(0)
        expect(hub.heartbeatMetadata).toHaveLength(0)
        await waitFor(() => hub.heartbeatMetadata.length === 1)
        expect(hub.registerCalls).toBe(3)
        await c.close()
    })

    it('stops retrying after close()', async () => {
        const hub = new ScriptedHub([PENDING])
        const c = makeClient(hub)
        await c.connect(manifest, new MetricsCollector())
        await c.close()
        const calls = hub.registerCalls
        await new Promise((r) => setTimeout(r, 60))
        expect(hub.registerCalls).toBe(calls)
    })

    it('requires explicit credentials when no client is injected', () => {
        expect(() => new HubClient({ address: 'hub:1', token: 't', nodeId: 'n', listenAddress: '' }))
            .toThrow(/credentials are required/)
    })
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd packages/node && pnpm exec jest src/runtime/__tests__/hub-client.test.ts`
Expected: FAIL — `connect` is not a function / unknown options `reconnectInitialMs`.

- [ ] **Step 3: Implement**

In `hub-client.ts`:

1. Add `/** Register responses use 1 for ACTIVE. */ const ASSIGNED_ACTIVE = 1` below the type aliases.
2. In `HubClientOptions` add:

```ts
    /** First reconnect delay after the heartbeat drops or Register says PENDING. Default 1000. */
    reconnectInitialMs?: number
    /** Upper bound for the doubling reconnect delay. Default 60000. */
    reconnectMaxMs?: number
```

3. Add fields to `HubClient`:

```ts
    private sessionToken = ''
    private manifest: NodeManifest | null = null
    private metrics: MetricsCollector | null = null
    private reconnectTimer: NodeJS.Timeout | null = null
    private closing = false
    private backoffMs: number
```

4. In the constructor, replace `const creds = opts.credentials ?? grpc.credentials.createInsecure()` with:

```ts
            if (!opts.credentials) {
                throw new Error('HubClient: credentials are required (pass grpc.credentials.createInsecure() explicitly for insecure mode)')
            }
            const creds = opts.credentials
```

and at the end of the constructor add `this.backoffMs = opts.reconnectInitialMs ?? 1000`.

5. Add a metadata helper and use it everywhere a call builds metadata:

```ts
    private callMetadata(): grpc.Metadata {
        const md = new grpc.Metadata()
        md.set('x-cmdhub-node-id', this.opts.nodeId)
        if (this.opts.certFingerprint) {
            md.set('x-cmdhub-node-fingerprint', this.opts.certFingerprint)
        }
        if (this.sessionToken) md.set('x-cmdhub-session', this.sessionToken)
        return md
    }
```

In `register`, replace the metadata block with `const md = this.callMetadata()`, and after `this._registerResponse = resp` add `this.sessionToken = resp.sessionToken`. In `startHeartbeat` and `createWriteGrant` replace their metadata blocks with `const md = this.callMetadata()`.

6. In `startHeartbeat`, replace the `error` and `end` handlers with:

```ts
        stream.on('error', (e) => {
            log.warn(`HubClient: heartbeat errored: ${(e as Error)?.message ?? e}`)
            this.stopHeartbeat()
            this.scheduleReconnect()
        })
        stream.on('end', () => {
            log.info('HubClient: heartbeat ended')
            this.stopHeartbeat()
            this.scheduleReconnect()
        })
```

7. Add `connect`, `afterRegister`, `scheduleReconnect` after `register`:

```ts
    /** Register, then heartbeat while ACTIVE. Keeps the node connected:
     *  a dropped heartbeat or a PENDING answer schedules a re-register
     *  with exponential backoff until `close()`. Throws only if the first
     *  Register call itself fails. */
    async connect(manifest: NodeManifest, metrics: MetricsCollector): Promise<RegisterResponse> {
        this.manifest = manifest
        this.metrics = metrics
        this.closing = false
        const resp = await this.register(manifest)
        this.afterRegister(resp)
        return resp
    }

    private afterRegister(resp: RegisterResponse): void {
        if (resp.assignedState === ASSIGNED_ACTIVE) {
            this.backoffMs = this.opts.reconnectInitialMs ?? 1000
            this.startHeartbeat(this.metrics!)
            return
        }
        log.info(`HubClient: node is not active yet (assignedState=${resp.assignedState}); retrying registration`)
        this.scheduleReconnect()
    }

    private scheduleReconnect(): void {
        if (this.closing || this.reconnectTimer || !this.manifest) return
        const jitter = 0.8 + Math.random() * 0.4
        const delay = Math.round(this.backoffMs * jitter)
        this.backoffMs = Math.min(this.backoffMs * 2, this.opts.reconnectMaxMs ?? 60_000)
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null
            if (this.closing) return
            this.register(this.manifest!).then(
                (resp) => this.afterRegister(resp),
                (err) => {
                    log.warn(`HubClient: re-register failed: ${(err as Error)?.message ?? err}`)
                    this.scheduleReconnect()
                },
            )
        }, delay)
        this.reconnectTimer.unref?.()
    }
```

8. Replace `close()` with:

```ts
    async close(): Promise<void> {
        this.closing = true
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer)
            this.reconnectTimer = null
        }
        this.stopHeartbeat()
        if (this.ownsClient) {
            try { this.client.close() } catch { /* ignore */ }
        }
    }
```

In `hub-client-middleware.ts` `install`, replace

```ts
        await this.client.register(manifest)
        log.info(`HubClient: registered; starting heartbeat (interval ${cfg.heartbeatIntervalMs ?? 'default'} ms)`)
        this.client.startHeartbeat(this.metrics)
```

with

```ts
        await this.client.connect(manifest, this.metrics)
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd packages/node && pnpm exec jest`
Expected: PASS, including the existing `hub-client-middleware.test.ts` (its fake returns `assignedState: 1`).

- [ ] **Step 5: Commit**

```bash
git add packages/node/src/runtime/hub-client.ts packages/node/src/middleware/hub-client-middleware.ts packages/node/src/runtime/__tests__/hub-client.test.ts
git commit -m "fix(node): send node session and reconnect after heartbeat loss or PENDING"
```

---

### Task 6: Upload grant lifetime and cleanup

**Files:**
- Modify: `plugins/storage/mongo/src/files/gridfs-backend.ts`
- Modify: `plugins/storage/mongo/src/files/upload-endpoint.ts`
- Modify: `plugins/storage/mongo/src/middleware/gridfs-storage-middleware.ts`
- Test: `plugins/storage/mongo/src/__tests__/gridfs-grant-lifecycle.test.ts`

**Interfaces:**
- Produces: `GridFsBackendOptions.grantTtlMs?: number` (default 600000); `GridFsBackend.markStarted(grantId: string): void`; `GridFsBackend.sweepExpired(now?: number): number`; `GridFsBackend.close(): void`; config `gridfs.grantTtlSeconds` (default 600).

- [ ] **Step 1: Write the failing test**

```ts
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import mongoose from 'mongoose'
import { GridFsBackend } from '../files/gridfs-backend'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const input = { sessionId: null, nodeId: 'n1', name: 'a.txt', mime: 'text/plain', ttlSeconds: 60, permanent: false, maxBytes: 10 }

describe('GridFsBackend grant lifecycle', () => {
    let rs: MongoMemoryReplSet
    const backends: GridFsBackend[] = []
    const make = (grantTtlMs?: number) => {
        const b = new GridFsBackend({ conn: mongoose.connection, hubPublicBaseUrl: 'http://hub.test', grantTtlMs })
        backends.push(b)
        return b
    }

    beforeAll(async () => {
        rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
        await mongoose.connect(rs.getUri('gridfs-grant-lifecycle'))
    }, 180_000)
    afterEach(() => { for (const b of backends.splice(0)) b.close() })
    afterAll(async () => {
        await mongoose.disconnect()
        await rs.stop()
    })

    it('defaults to a 10-minute grant', async () => {
        const before = Date.now()
        const g = await make().issueWriteGrant(input)
        expect(g.expiresAt - before).toBeGreaterThanOrEqual(600_000)
        expect(g.expiresAt - before).toBeLessThan(601_000)
    })

    it('completes a grant whose upload started before expiry', async () => {
        const b = make(1)
        const g = await b.issueWriteGrant(input)
        b.markStarted(g.grantId)
        await sleep(5)
        await expect(b.completeWrite(g.grantId, 3)).resolves.toMatchObject({ size: 3 })
    })

    it('rejects an expired grant that never started', async () => {
        const b = make(1)
        const g = await b.issueWriteGrant(input)
        await sleep(5)
        await expect(b.completeWrite(g.grantId, 3)).rejects.toThrow(/expired/)
    })

    it('sweeps expired grants that never started', async () => {
        const b = make(1)
        const g = await b.issueWriteGrant(input)
        await sleep(5)
        expect(b.sweepExpired()).toBe(1)
        expect(b.peekGrant(g.grantId)).toBeNull()
    })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd plugins/storage/mongo && pnpm exec jest src/__tests__/gridfs-grant-lifecycle.test.ts`
Expected: FAIL — `grantTtlMs`, `markStarted`, `sweepExpired`, `close` don't exist; default TTL is 60 s.

- [ ] **Step 3: Implement**

In `gridfs-backend.ts`:

1. Replace `const GRANT_TTL_MS = 60_000` with:

```ts
const DEFAULT_GRANT_TTL_MS = 10 * 60 * 1000
const SWEEP_INTERVAL_MS = 60_000
/** A started upload is dropped from memory if it never completes within this window. */
const STARTED_GRANT_GRACE_MS = 24 * 60 * 60 * 1000
```

2. In `PendingGrant`, add `started: boolean` (not readonly).
3. In `GridFsBackendOptions` add:

```ts
    /** How long a grant stays valid for an upload to start. Default 10 minutes. */
    grantTtlMs?: number
```

4. Add a field `private readonly sweepTimer: NodeJS.Timeout` and at the end of the constructor:

```ts
        this.sweepTimer = setInterval(() => { this.sweepExpired() }, SWEEP_INTERVAL_MS)
        this.sweepTimer.unref?.()
```

5. In `issueWriteGrant`, use `const expiresAt = Date.now() + (this.opts.grantTtlMs ?? DEFAULT_GRANT_TTL_MS)` and store `started: false` in the grant object.
6. In `completeWrite`, change the expiry check to `if (grant.expiresAt < Date.now() && !grant.started) {`.
7. Add methods after `peekGrant`:

```ts
    /** Called by the upload endpoint once bytes start arriving; a started
     *  upload may finish after the grant's expiry. */
    markStarted(grantId: string): void {
        const g = this.grants.get(grantId)
        if (g) g.started = true
    }

    /** Drops grants nobody can use any more. Returns how many were removed. */
    sweepExpired(now = Date.now()): number {
        let removed = 0
        for (const [id, g] of this.grants) {
            const dead = g.started
                ? g.expiresAt + STARTED_GRANT_GRACE_MS < now
                : g.expiresAt < now
            if (dead) {
                this.grants.delete(id)
                removed++
            }
        }
        return removed
    }

    close(): void {
        clearInterval(this.sweepTimer)
    }
```

In `upload-endpoint.ts`, right after the `grant.expiresAt < Date.now()` check returns, add:

```ts
        deps.grantSource.markStarted(grantId)
```

In `gridfs-storage-middleware.ts`:

- Schema: after `bindAddress` add
  ```ts
      /** Seconds a write grant stays valid for an upload to start. */
      grantTtlSeconds: z.number().int().positive().default(600),
  ```
- Add a field `private backend: GridFsBackend | null = null`.
- Construct with `grantTtlMs: cfg.grantTtlSeconds * 1000` and assign `this.backend = backend`.
- In `uninstall`, before the method returns, add `this.backend?.close(); this.backend = null`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd plugins/storage/mongo && pnpm exec jest`
Expected: PASS (new file plus existing `gridfs-backend`, `upload-endpoint`, integration suites).

- [ ] **Step 5: Commit**

```bash
git add plugins/storage/mongo/src
git commit -m "fix(storage-mongo): 10-minute upload grants, started uploads may finish, sweep stale grants"
```

---

### Task 7: Hub certificate and fingerprint helper

**Files:**
- Modify: `packages/transport/src/ca.ts`
- Modify: `packages/transport/src/grpc-server/tls.ts`
- Modify: `packages/cli/src/index.ts`
- Test: `packages/transport/src/auth/__tests__/hub-cert.test.ts`

**Interfaces:**
- Produces: `signHubCert(ca: CAMaterial, hosts: readonly string[]): NodeCertMaterial`; `fingerprintFromDer(raw: Buffer): string | null` (lowercase hex SHA-256, same format as `fingerprint256`); CLI `npx cmd-hub hub-cert --ca-key <path> --ca-cert <path> --out-dir <dir> --host <host...>`.

- [ ] **Step 1: Write the failing test**

```ts
import * as forge from 'node-forge'
import { createCA, signHubCert, fingerprint256 } from '../../ca'
import { fingerprintFromDer } from '../../grpc-server/tls'

describe('signHubCert', () => {
    const ca = createCA('test-ca')

    it('issues a cert usable for both server and client auth with SANs', () => {
        const m = signHubCert(ca, ['hub.example.com', '10.0.0.5'])
        const cert = forge.pki.certificateFromPem(m.certPem)
        const eku = cert.getExtension('extKeyUsage') as { serverAuth?: boolean; clientAuth?: boolean }
        expect(eku.serverAuth).toBe(true)
        expect(eku.clientAuth).toBe(true)
        const san = cert.getExtension('subjectAltName') as { altNames: Array<{ type: number; value?: string; ip?: string }> }
        expect(san.altNames).toEqual(expect.arrayContaining([
            expect.objectContaining({ type: 2, value: 'hub.example.com' }),
            expect.objectContaining({ type: 7, ip: '10.0.0.5' }),
        ]))
        expect(cert.subject.getField('CN').value).toBe('hub.example.com')
        expect(m.fingerprint).toBe(fingerprint256(m.certPem))
    })

    it('rejects an empty host list', () => {
        expect(() => signHubCert(ca, [])).toThrow(/at least one host/)
    })

    it('fingerprintFromDer matches fingerprint256', () => {
        const m = signHubCert(ca, ['localhost'])
        const der = Buffer.from(forge.asn1.toDer(
            forge.pki.certificateToAsn1(forge.pki.certificateFromPem(m.certPem)),
        ).getBytes(), 'binary')
        expect(fingerprintFromDer(der)).toBe(m.fingerprint)
    })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/transport && pnpm exec jest src/auth/__tests__/hub-cert.test.ts`
Expected: FAIL — `signHubCert` / `fingerprintFromDer` not exported.

- [ ] **Step 3: Implement**

In `ca.ts`, add `import { isIP } from 'net'` and replace `signNodeCert` with a shared helper plus two wrappers:

```ts
function signLeafCert(
    ca: CAMaterial,
    commonName: string,
    extraExtensions: object[] = [],
): NodeCertMaterial {
    const caKey  = forge.pki.privateKeyFromPem(ca.keyPem)
    const caCert = forge.pki.certificateFromPem(ca.certPem)

    const keys = forge.pki.rsa.generateKeyPair(DEFAULT_KEY_BITS)
    const cert = forge.pki.createCertificate()
    cert.publicKey = keys.publicKey
    // Random-looking serial; uniqueness inside one CA is enough for our purposes.
    cert.serialNumber = Buffer.from(forge.random.getBytesSync(8), 'binary').toString('hex')
    cert.validity.notBefore = new Date()
    cert.validity.notAfter  = addYears(cert.validity.notBefore, DEFAULT_VALIDITY_YEARS)
    cert.setSubject(attrsFor(commonName))
    cert.setIssuer(caCert.subject.attributes)
    cert.setExtensions([
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
        { name: 'extKeyUsage', clientAuth: true, serverAuth: true },
        ...extraExtensions,
    ])
    cert.sign(caKey, forge.md.sha256.create())

    const certPem = forge.pki.certificateToPem(cert)
    return {
        keyPem:  forge.pki.privateKeyToPem(keys.privateKey),
        certPem,
        fingerprint: fingerprint256(certPem),
    }
}

/** Sign a node cert with the CA's key. `nodeId` becomes the Common Name. */
export function signNodeCert(ca: CAMaterial, nodeId: string): NodeCertMaterial {
    return signLeafCert(ca, nodeId)
}

/** Sign the hub's cert. It serves node → hub calls and authenticates the
 *  hub on hub → node calls, so it carries both server and client auth.
 *  `hosts` are the DNS names / IPs nodes dial; the first is the CN. */
export function signHubCert(ca: CAMaterial, hosts: readonly string[]): NodeCertMaterial {
    if (hosts.length === 0) throw new Error('signHubCert: at least one host is required')
    const altNames = hosts.map((h) => (isIP(h) !== 0 ? { type: 7, ip: h } : { type: 2, value: h }))
    return signLeafCert(ca, hosts[0], [{ name: 'subjectAltName', altNames }])
}
```

In `tls.ts`, add after `mTlsFingerprintResolver`:

```ts
/** SHA-256 fingerprint (lowercase hex) of a DER certificate, or null if it
 *  can't be parsed. Same format as `fingerprint256` and the registry. */
export function fingerprintFromDer(raw: Buffer): string | null {
    try {
        return new InternalCertVerifier().fingerprint(derBufferToPem(raw))
    } catch {
        return null
    }
}
```

and inside `mTlsFingerprintResolver`, replace the last five lines (from `const pem = derBufferToPem(...)` to the closing `}` of the `try/catch`) with `return fingerprintFromDer(certInfo.raw)`. Remove the now-unused `verifier` constant in that function.

In `packages/cli/src/index.ts`, add `signHubCert` to the `@cmd-hub/transport` import and, after the `ca-init` command block, add:

```ts
/* ---- hub-cert ---- */

program
    .command('hub-cert')
    .description("Sign the hub's TLS certificate (server + client auth) with the CA.")
    .requiredOption('--ca-key <path>', 'path to CA private key')
    .requiredOption('--ca-cert <path>', 'path to CA certificate')
    .requiredOption('--out-dir <dir>', 'directory to write hub.key + hub.crt')
    .requiredOption('--host <host...>', 'DNS name(s) or IP(s) nodes use to reach the hub')
    .action((opts: { caKey: string, caCert: string, outDir: string, host: string[] }) => {
        const ca = loadCA(opts.caKey, opts.caCert)
        const material = signHubCert(ca, opts.host)
        const outDir = path.resolve(opts.outDir)
        fs.mkdirSync(outDir, { recursive: true })
        fs.writeFileSync(path.join(outDir, 'hub.key'), material.keyPem, { mode: 0o600 })
        fs.writeFileSync(path.join(outDir, 'hub.crt'), material.certPem)
        console.log(JSON.stringify({ fingerprint: material.fingerprint }, null, 2))
    })
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd packages/transport && pnpm exec jest && cd ../.. && pnpm run build`
Expected: PASS; build succeeds. Smoke-check the CLI:

```bash
D=$(mktemp -d) && node packages/cli/build/src/index.js ca-init --key $D/ca.key --cert $D/ca.crt \
  && node packages/cli/build/src/index.js hub-cert --ca-key $D/ca.key --ca-cert $D/ca.crt --out-dir $D --host localhost 127.0.0.1
```

Expected: prints `{ "fingerprint": "<64 hex chars>" }`; `$D/hub.key` has mode 600.

- [ ] **Step 5: Commit**

```bash
git add packages/transport/src/ca.ts packages/transport/src/grpc-server/tls.ts packages/transport/src/auth/__tests__/hub-cert.test.ts packages/cli/src/index.ts
git commit -m "feat(transport,cli): hub certificate signing and DER fingerprint helper"
```

---

### Task 8: Encrypted, pinned hub → node calls

**Files:**
- Modify: `packages/transport/src/grpc-server/tls.ts`
- Modify: `packages/transport/src/client/grpc-cmd-node-client.ts` (`InMemoryChannelResolver`)
- Modify: `packages/core/src/middleware/grpc-server-middleware.ts`
- Test: `packages/transport/src/auth/__tests__/hub-to-node-tls.test.ts`

**Interfaces:**
- Consumes: `fingerprintFromDer`, `signHubCert` (Task 7); `onNodeRegistered(nodeId, listenAddress, fingerprint)` (Task 2).
- Produces: `HubClientTlsMaterial { ca: Buffer; cert: Buffer; key: Buffer }`, `loadHubClientTls(paths: HubTlsPaths): HubClientTlsMaterial`, `hubToNodeCredentials(m: HubClientTlsMaterial, expectedNodeFingerprint: string): grpc.ChannelCredentials`; `InMemoryChannelResolver` constructor now takes `(addr: string, nodeId: string) => CmdNodeServiceClient` (one-arg functions still compile).

- [ ] **Step 1: Write the failing test**

```ts
import * as grpc from '@grpc/grpc-js'
import { createCA, signHubCert, signNodeCert } from '../../ca'
import { hubToNodeCredentials } from '../../grpc-server/tls'
import { CmdNodeServiceClient, CmdNodeServiceService, type CmdNodeServiceServer, type NodeManifest } from '../../grpc/generated/cmd_node'

const manifest: NodeManifest = {
    nodeId: 'n1', nodeName: 'n1', version: '1.0.0', commands: [], services: [], configs: [],
    hardware: { cpuCores: 1, totalMemoryBytes: 0, os: '', arch: '', hostname: '' },
    metrics: { gauges: [], counters: [], histograms: [] }, publishedCapabilities: [],
}

describe('hubToNodeCredentials', () => {
    const ca = createCA('test-ca')
    const hub = signHubCert(ca, ['localhost'])
    const node = signNodeCert(ca, 'node-1')
    const material = { ca: Buffer.from(ca.certPem), cert: Buffer.from(hub.certPem), key: Buffer.from(hub.keyPem) }
    let server: grpc.Server
    let addr: string

    beforeAll(async () => {
        server = new grpc.Server()
        server.addService(CmdNodeServiceService, {
            invoke: () => { /* unused */ },
            configReload: (_c, cb) => cb(null, { acknowledged: true }),
            getManifest: (_c, cb) => cb(null, manifest),
        } as CmdNodeServiceServer)
        const creds = grpc.ServerCredentials.createSsl(
            Buffer.from(ca.certPem),
            [{ cert_chain: Buffer.from(node.certPem), private_key: Buffer.from(node.keyPem) }],
            true,
        )
        const port = await new Promise<number>((resolve, reject) =>
            server.bindAsync('127.0.0.1:0', creds, (e, p) => (e ? reject(e) : resolve(p))))
        addr = `127.0.0.1:${port}`
    })
    afterAll(() => server.forceShutdown())

    const getManifest = (client: CmdNodeServiceClient) =>
        new Promise<NodeManifest>((resolve, reject) =>
            client.getManifest({ nodeId: 'n1' }, (e, r) => (e ? reject(e) : resolve(r))))

    it('connects when the node cert matches the registered fingerprint', async () => {
        const client = new CmdNodeServiceClient(addr, hubToNodeCredentials(material, node.fingerprint))
        await expect(getManifest(client)).resolves.toMatchObject({ nodeId: 'n1' })
        client.close()
    })

    it('refuses a node whose cert does not match the registered fingerprint', async () => {
        const other = signNodeCert(ca, 'other')
        const client = new CmdNodeServiceClient(addr, hubToNodeCredentials(material, other.fingerprint))
        await expect(getManifest(client)).rejects.toMatchObject({ code: grpc.status.UNAVAILABLE })
        client.close()
    })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/transport && pnpm exec jest src/auth/__tests__/hub-to-node-tls.test.ts`
Expected: FAIL — `hubToNodeCredentials` not exported.

- [ ] **Step 3: Implement**

In `tls.ts` add:

```ts
export interface HubClientTlsMaterial {
    ca: Buffer
    cert: Buffer
    key: Buffer
}

/** Reads the hub's CA + cert + key once; reused for every node channel. */
export function loadHubClientTls(paths: HubTlsPaths): HubClientTlsMaterial {
    return {
        ca: fs.readFileSync(paths.caCertPath),
        cert: fs.readFileSync(paths.hubCertPath),
        key: fs.readFileSync(paths.hubKeyPath),
    }
}

/** Channel credentials for the hub dialing a node. The node's cert must
 *  chain to the CA AND match the fingerprint it registered with; host
 *  names are not checked (node certs carry the node name, not a host). */
export function hubToNodeCredentials(
    m: HubClientTlsMaterial,
    expectedNodeFingerprint: string,
): grpc.ChannelCredentials {
    return grpc.credentials.createSsl(m.ca, m.key, m.cert, {
        checkServerIdentity: (_host, cert) => {
            const fp = fingerprintFromDer(cert.raw)
            if (!expectedNodeFingerprint || fp !== expectedNodeFingerprint) {
                return new Error(
                    `node certificate fingerprint mismatch (expected ${expectedNodeFingerprint || '<none>'}, got ${fp ?? '<unreadable>'})`,
                )
            }
            return undefined
        },
    })
}
```

In `grpc-cmd-node-client.ts`, change `InMemoryChannelResolver`:

```ts
    constructor(private readonly makeClient: (addr: string, nodeId: string) => CmdNodeServiceClient) {}
```

and in `attach`, `this.channels.set(nodeId, this.makeClient(listenAddress, nodeId))`.

In `grpc-server-middleware.ts`:

- Add `loadHubClientTls` and `hubToNodeCredentials` to the transport import.
- Replace the `resolver` construction with:

```ts
        // Fingerprint each node registered with; the hub pins it when dialing back.
        const nodeFingerprints = new Map<string, string>()
        const hubTls = this.opts.insecure ? null : loadHubClientTls({
            caCertPath: cfg.tls.caCertPath,
            hubCertPath: cfg.tls.serverCertPath,
            hubKeyPath: cfg.tls.serverKeyPath,
        })
        const resolver = new InMemoryChannelResolver((addr, nodeId) => new CmdHubProto.CmdNodeServiceClient(
            addr,
            hubTls
                ? hubToNodeCredentials(hubTls, nodeFingerprints.get(nodeId) ?? '')
                : grpc.credentials.createInsecure(),
        ))
```

- Replace `onNodeRegistered: (nodeId, addr) => resolver.attach(nodeId, addr),` with:

```ts
            onNodeRegistered: (nodeId, addr, fingerprint) => {
                nodeFingerprints.set(nodeId, fingerprint)
                resolver.attach(nodeId, addr)
            },
```

- In `onNodeDisconnected`, add `nodeFingerprints.delete(nodeId)`.
- Update the schema doc comment: TLS paths are required unless `opts.insecure`, and the same hub cert is used for hub → node calls (issue it with `npx cmd-hub hub-cert`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd packages/transport && pnpm exec jest && cd ../.. && pnpm run build && cd packages/core && pnpm exec jest`
Expected: PASS; build succeeds.

- [ ] **Step 5: Commit**

```bash
git add packages/transport/src packages/core/src/middleware/grpc-server-middleware.ts
git commit -m "fix(core,transport): mTLS with fingerprint pinning for hub-to-node calls"
```

---

### Task 9: Node middlewares default to TLS; invoke server only accepts the hub

**Files:**
- Modify: `packages/node/src/runtime/invoke-server.ts` (`authorizeCall`)
- Modify: `packages/node/src/middleware/invoke-server-middleware.ts`
- Modify: `packages/node/src/middleware/hub-client-middleware.ts`
- Test: `packages/node/src/middleware/__tests__/invoke-server-middleware.test.ts`, `packages/node/src/middleware/__tests__/hub-client-middleware.test.ts`

**Interfaces:**
- Consumes: `mTlsFingerprintResolver`, `nodeChannelCredentialsFromPaths`, `signHubCert`, `signNodeCert`, `createCA` from `@cmd-hub/transport`; `HubClient` requiring credentials (Task 5).
- Produces: `MakeInvokeServerImplOptions.authorizeCall?: (call: grpc.ServerUnaryCall<unknown, unknown> | grpc.ServerDuplexStream<unknown, unknown>) => boolean`; `InvokeServerMiddlewareOptions.insecure?: boolean`; `HubClientMiddlewareOptions.insecure?: boolean`; config `invokeServer.tls.{caCertPath,certPath,keyPath}`, `invokeServer.hubCertFingerprint`, `hub.tls.{caCertPath,certPath,keyPath}`. **Breaking:** both middlewares require TLS config unless `{ insecure: true }`.

- [ ] **Step 1: Write the failing tests**

In `invoke-server-middleware.test.ts`:

- Change every `new InvokeServerMiddleware()` that is installed into an app (`.use(new InvokeServerMiddleware())`) to `new InvokeServerMiddleware({ insecure: true })`.
- Change the schema test to:

```ts
        expect(mw.schema.parse({ bindAddress: '127.0.0.1:0' })).toEqual({
            bindAddress: '127.0.0.1:0',
            hubCertFingerprint: '',
            tls: { caCertPath: '', certPath: '', keyPath: '' },
        })
```

- Add imports `import * as fs from 'fs'`, `import * as os from 'os'`, `import * as path from 'path'`, and `createCA, signHubCert, signNodeCert` from `@cmd-hub/transport`. Add tests:

```ts
    it('refuses to start without TLS config unless insecure', async () => {
        const app = new TestApp({ invokeServer: { bindAddress: '127.0.0.1:0' } }, stubExecutor())
            .use(new InvokeServerMiddleware())
        await expect(app.Initialize()).rejects.toThrow(/invokeServer\.tls\.\{caCertPath,certPath,keyPath\} and invokeServer\.hubCertFingerprint are required/)
    })

    describe('with mTLS', () => {
        const ca = createCA('test-ca')
        const hub = signHubCert(ca, ['localhost'])
        const node = signNodeCert(ca, 'node-1')
        const stranger = signNodeCert(ca, 'stranger')
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmdhub-invoke-tls-'))
        fs.writeFileSync(path.join(dir, 'ca.crt'), ca.certPem)
        fs.writeFileSync(path.join(dir, 'node.crt'), node.certPem)
        fs.writeFileSync(path.join(dir, 'node.key'), node.keyPem)

        const clientFor = (bound: string, leaf: { certPem: string; keyPem: string }) =>
            new CmdHubProto.CmdNodeServiceClient(bound, grpc.credentials.createSsl(
                Buffer.from(ca.certPem), Buffer.from(leaf.keyPem), Buffer.from(leaf.certPem),
                { checkServerIdentity: () => undefined },
            ))
        const getManifest = (c: CmdHubProto.CmdNodeServiceClient) =>
            new Promise<CmdHubProto.NodeManifest>((resolve, reject) =>
                c.getManifest({ nodeId: 'n' }, (e, r) => (e ? reject(e) : resolve(r))))

        it('accepts the hub and rejects any other CA-signed client', async () => {
            const app = new TestApp({
                invokeServer: {
                    bindAddress: '127.0.0.1:0',
                    hubCertFingerprint: hub.fingerprint,
                    tls: {
                        caCertPath: path.join(dir, 'ca.crt'),
                        certPath: path.join(dir, 'node.crt'),
                        keyPath: path.join(dir, 'node.key'),
                    },
                },
            }, stubExecutor()).use(new InvokeServerMiddleware())
            await app.Initialize()
            const bound = app.get(CAP_NodeInvokeBoundAddress)!

            const hubClient = clientFor(bound, hub)
            await expect(getManifest(hubClient)).resolves.toMatchObject({ nodeId: 'n' })
            hubClient.close()

            const strangerClient = clientFor(bound, stranger)
            await expect(getManifest(strangerClient)).rejects.toMatchObject({ code: grpc.status.PERMISSION_DENIED })
            strangerClient.close()

            await app.terminate()
        })
    })
```

In `hub-client-middleware.test.ts`, extend the schema test:

```ts
        expect((parsed as any).tls).toEqual({ caCertPath: '', certPath: '', keyPath: '' })
```

and add:

```ts
    it('refuses to connect without TLS config unless insecure', async () => {
        const app = new TestNodeApp({
            hub: { address: 'localhost:1', token: 't', nodeId: 'n-1', nodeName: 'n1', version: '1.0.0' },
        }, manifest, '').use(new HubClientMiddleware())
        await expect(app.Initialize()).rejects.toThrow(/hub\.tls\.\{caCertPath,certPath,keyPath\} are required/)
    })
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd packages/node && pnpm exec jest src/middleware`
Expected: FAIL — schema lacks `tls`/`hubCertFingerprint`; the middleware starts insecure without complaint; the stranger client is accepted.

- [ ] **Step 3: Implement `authorizeCall` in the invoke server**

In `invoke-server.ts`:

1. Add to `MakeInvokeServerImplOptions`:

```ts
    /** When set, every call must pass this check (the node middleware uses
     *  it to accept only the hub's certificate). */
    authorizeCall?: (call: grpc.ServerUnaryCall<unknown, unknown> | grpc.ServerDuplexStream<unknown, unknown>) => boolean
```

2. In `makeInvokeServerImpl`, destructure `authorizeCall` and add helpers after it:

```ts
    const denied = (): grpc.ServiceError => Object.assign(new Error('caller is not the hub'), {
        code: grpc.status.PERMISSION_DENIED, details: 'caller is not the hub', metadata: new grpc.Metadata(),
    })
    const allowed = (call: grpc.ServerUnaryCall<any, any> | grpc.ServerDuplexStream<any, any>): boolean =>
        !authorizeCall || authorizeCall(call)
```

3. First line of `invoke(call)`: `if (!allowed(call)) { call.emit('error', denied()); return }`.
4. First line of `configReload(call, callback)` and `getManifest(call, callback)` (rename `_call` to `call`): `if (!allowed(call)) { callback(denied(), null); return }`.

- [ ] **Step 4: Implement the invoke server middleware**

Replace the schema and options in `invoke-server-middleware.ts`:

```ts
export const InvokeServerConfigSchema = z.object({
    bindAddress: z.string().min(1),
    /** SHA-256 fingerprint of the hub cert (printed by `npx cmd-hub hub-cert`).
     *  Only a caller presenting this cert may invoke commands. */
    hubCertFingerprint: z.string().default(''),
    tls: z.object({
        caCertPath: z.string().default(''),
        certPath: z.string().default(''),
        keyPath: z.string().default(''),
    }).default({}),
})

export type InvokeServerConfig = z.infer<typeof InvokeServerConfigSchema>

export interface InvokeServerMiddlewareOptions {
    /** Serve without TLS. Anyone who can reach the port can invoke
     *  commands — local development and tests only. */
    insecure?: boolean
    /** Test-only: override server credentials (skips the hub check). */
    credentials?: grpc.ServerCredentials
}
```

Add `import * as fs from 'fs'` and `import { mTlsFingerprintResolver } from '@cmd-hub/transport'`. In `install`, replace `const credentials = this.opts.credentials ?? grpc.ServerCredentials.createInsecure()` with:

```ts
        let credentials: grpc.ServerCredentials
        let authorizeCall: MakeInvokeServerImplOptions['authorizeCall']
        if (this.opts.credentials) {
            credentials = this.opts.credentials
        } else if (this.opts.insecure) {
            log.warn('InvokeServer: running WITHOUT TLS (insecure: true) — anyone who can reach this port can invoke commands')
            credentials = grpc.ServerCredentials.createInsecure()
        } else {
            const { caCertPath, certPath, keyPath } = cfg.tls
            if (!caCertPath || !certPath || !keyPath || !cfg.hubCertFingerprint) {
                throw new Error(
                    'InvokeServerMiddleware: invokeServer.tls.{caCertPath,certPath,keyPath} and invokeServer.hubCertFingerprint ' +
                    'are required unless the middleware is created with { insecure: true }',
                )
            }
            credentials = grpc.ServerCredentials.createSsl(
                fs.readFileSync(caCertPath),
                [{ cert_chain: fs.readFileSync(certPath), private_key: fs.readFileSync(keyPath) }],
                true, // require client cert
            )
            const peerFingerprint = mTlsFingerprintResolver()
            authorizeCall = (call) => peerFingerprint(call) === cfg.hubCertFingerprint
        }
```

Import `type MakeInvokeServerImplOptions` from `../runtime/invoke-server`, pass `authorizeCall` into `makeInvokeServerImpl({ executor, nodeUiMessageRegistry, authorizeCall })`, and change the log line to `(tls=${authorizeCall !== undefined})`.

- [ ] **Step 5: Implement the hub client middleware**

In `hub-client-middleware.ts`:

- Schema: add after `heartbeatIntervalMs`:

```ts
    tls: z.object({
        caCertPath: z.string().default(''),
        certPath: z.string().default(''),
        keyPath: z.string().default(''),
    }).default({}),
```

- Options: replace the `credentials` doc comment with `/** Test-only: override gRPC channel credentials. */` and add `/** Dial the hub without TLS — local development and tests only. */ insecure?: boolean`.
- Add `import { nodeChannelCredentialsFromPaths } from '@cmd-hub/transport'` and a method:

```ts
    private resolveCredentials(cfg: HubConfig): grpc.ChannelCredentials | undefined {
        if (this.opts.clientOverride || this.opts.credentials) return this.opts.credentials
        if (this.opts.insecure) {
            log.warn('HubClient: dialing the hub WITHOUT TLS (insecure: true)')
            return grpc.credentials.createInsecure()
        }
        const { caCertPath, certPath, keyPath } = cfg.tls
        if (!caCertPath || !certPath || !keyPath) {
            throw new Error(
                'HubClientMiddleware: hub.tls.{caCertPath,certPath,keyPath} are required ' +
                'unless the middleware is created with { insecure: true }',
            )
        }
        return nodeChannelCredentialsFromPaths({ caCertPath, nodeCertPath: certPath, nodeKeyPath: keyPath })
    }
```

- In `install`, pass `credentials: this.resolveCredentials(cfg),` to `new HubClient(...)` (replacing `credentials: this.opts.credentials,`).

- [ ] **Step 6: Run tests to verify they pass**

Run: `cd packages/node && pnpm exec jest && cd ../.. && pnpm run build && pnpm run test`
Expected: PASS everywhere. If any other test installs these middlewares without options, add `{ insecure: true }` to it.

- [ ] **Step 7: Update deployment docs**

In `docs/node-deployment.md`:
- Add a "Hub certificate" step after `ca-init`: `npx cmd-hub hub-cert --ca-key .local/ca.key --ca-cert .local/ca.crt --out-dir .local/hub --host <hub host>` and where its fingerprint goes (`invokeServer.hubCertFingerprint` on every node).
- In the node config example add `hub.tls.{caCertPath,certPath,keyPath}`, `invokeServer.tls.{caCertPath,certPath,keyPath}` (node.crt/node.key) and `invokeServer.hubCertFingerprint`.
- Replace the "current insecure dev setup" wording: nodes now default to TLS; insecure mode needs `new HubClientMiddleware({ insecure: true })` / `new InvokeServerMiddleware({ insecure: true })` and logs a warning. Note that apps in the `scrap-hub` repo must add `{ insecure: true }` to keep a local dev setup running.
- Update the checklist items about switching off insecure mode accordingly.

- [ ] **Step 8: Commit**

```bash
git add packages/node/src docs/node-deployment.md
git commit -m "fix(node)!: TLS by default; invoke server only accepts the hub's certificate

BREAKING CHANGE: HubClientMiddleware and InvokeServerMiddleware require TLS
config unless constructed with { insecure: true }."
```

---

### Task 10: A cancel that arrives during service startup stops the service

**Files:**
- Modify: `packages/node/src/runtime/invoke-server.ts` (`invoke` handler)
- Test: `packages/node/src/runtime/__tests__/invoke-early-cancel.test.ts`

**Interfaces:** none new.

- [ ] **Step 1: Write the failing test**

```ts
import * as grpc from '@grpc/grpc-js'
import { EventEmitter } from 'events'
import { CmdHubProto } from '@cmd-hub/transport'
import { makeInvokeServerImpl, startNodeGrpcServer, type IExecutor, type RunnableService } from '../invoke-server'

describe('invoke server — cancel during createService', () => {
    it('terminates instead of running a service whose caller already left', async () => {
        let resolveSvc!: (s: RunnableService) => void
        const executor: IExecutor = {
            createService: () => new Promise<RunnableService>((r) => { resolveSvc = r }),
            getManifest: () => { throw new Error('unused') },
        }
        const handle = await startNodeGrpcServer({
            bindAddress: '127.0.0.1:0',
            credentials: grpc.ServerCredentials.createInsecure(),
            impl: makeInvokeServerImpl({ executor, nodeUiMessageRegistry: {} as any }),
        })
        const client = new CmdHubProto.CmdNodeServiceClient(handle.boundAddress, grpc.credentials.createInsecure())
        const call = client.invoke()
        call.on('data', () => { /* ignore */ })
        call.on('error', () => { /* ignore */ })
        call.write({ start: { sessionId: 's', userId: 'u', commandName: 'svc', args: {}, serviceDataBlob: new Uint8Array() } })
        call.write({ cancel: { reason: 'user left' } })
        call.end()
        await new Promise((r) => setTimeout(r, 100))

        const svc = Object.assign(new EventEmitter(), {
            run: jest.fn(async () => {}),
            terminate: jest.fn(async () => {}),
            receiveMsg: jest.fn(async () => {}),
        })
        resolveSvc(svc as unknown as RunnableService)
        await new Promise((r) => setTimeout(r, 50))

        expect(svc.run).not.toHaveBeenCalled()
        expect(svc.terminate).toHaveBeenCalled()
        client.close()
        await handle.shutdown()
    })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/node && pnpm exec jest src/runtime/__tests__/invoke-early-cancel.test.ts`
Expected: FAIL — `run` was called, `terminate` was not.

- [ ] **Step 3: Implement**

In the `invoke` handler:

1. Next to `let started = false` add `let cancelled = false`.
2. Immediately after `svc = await executor.createService(msg.start)` succeeds (after the `try/catch` around it, before `stopAdapter = adaptService(...)`), insert:

```ts
                            if (cancelled) {
                                // The hub cancelled or hung up while we were
                                // still creating the service: never start it.
                                if (typeof svc.terminate === 'function') {
                                    try { await svc.terminate() } catch { /* ignore */ }
                                }
                                closeStream()
                                return
                            }
```

3. Replace the `if (!svc) {` block that writes `'received InvokeClient message before InvokeStart'` with:

```ts
                        if (!svc) {
                            if (started && msg.cancel !== undefined) {
                                cancelled = true
                                return
                            }
                            writer(rpcErrorEnvelope(0, 'received InvokeClient message before InvokeStart'))
                            closeStream()
                            return
                        }
```

4. In both the `call.on('end', …)` and `call.on('error', …)` handlers, add `if (!svc) cancelled = true` as the first statement inside the async IIFE.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd packages/node && pnpm exec jest`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/node/src/runtime/invoke-server.ts packages/node/src/runtime/__tests__/invoke-early-cancel.test.ts
git commit -m "fix(node): don't start a service the hub cancelled during startup"
```

---

### Task 11: Dispatcher fixes

**Files:**
- Create: `packages/core/src/ui/command-processor/arg-tokens.ts`
- Modify: `packages/core/src/ui/command-processor/dispatcher.ts`
- Modify: `packages/core/src/ui/command-processor/built-in-cmd/index.ts` (`toRegister`)
- Test: `packages/core/src/ui/command-processor/__tests__/arg-tokens.test.ts`, `packages/core/src/ui/command-processor/__tests__/dispatcher-fixes.test.ts`

**Interfaces:**
- Produces: `tokenizeCommandArgs(text: string, tree: ArgTree | undefined): string[]`; `CmdDispatcher.stopAllServices(timeoutMs?: number): Promise<void>`. Removes the `CmdDispatcher.CommandInvoker` getter (no callers; use `RemoteInvoker`).

- [ ] **Step 1: Write the failing tests**

`arg-tokens.test.ts`:

```ts
import { argBranch, argLeaf } from '@cmd-hub/common'
import { tokenizeCommandArgs } from '../arg-tokens'

const tree = argBranch({
    url: argLeaf(),
    limit: argLeaf({ type: 'number' }),
    ai: argBranch({ model: argLeaf() }),
})

describe('tokenizeCommandArgs', () => {
    it.each([
        ['limit=10', ['--limit', '10']],
        ['ai/model=gpt', ['--ai/model', 'gpt']],
        ['model=gpt', ['--model', 'gpt']],
        ['https://example.com/?a=b', ['https://example.com/?a=b']],
        ['foo=bar', ['foo=bar']],
        ['--limit 5', ['--limit', '5']],
        ['a   b', ['a', 'b']],
        ['', []],
    ])('%s', (input, expected) => {
        expect(tokenizeCommandArgs(input, tree)).toEqual(expected)
    })

    it('passes everything through when the command has no tree', () => {
        expect(tokenizeCommandArgs('limit=10', undefined)).toEqual(['limit=10'])
    })
})
```

`dispatcher-fixes.test.ts`:

```ts
import 'reflect-metadata'
import { EventEmitter } from 'events'

const mockLog = { trace: jest.fn(), debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
jest.mock('../../../application/logger', () => ({ __esModule: true, default: mockLog, log: mockLog }))
jest.mock('../../../config-registry', () => ({ ConfigRegistry: { register: jest.fn() } }))

import { CmdDispatcher } from '../dispatcher'

class FakeService extends EventEmitter {
    readonly name = 'svc'
    constructor(private readonly emitsDone: boolean) { super() }
    terminate = jest.fn(async () => { if (this.emitsDone) this.emit('done') })
}

describe('CmdDispatcher fixes', () => {
    it('rejects registering the same command name twice', () => {
        const d = new CmdDispatcher()
        const entry = { command: { command: 'dup', description: '' }, invokable: async () => {} } as any
        d.register(entry)
        expect(() => d.register(entry)).toThrow(/already registered: dup/)
    })

    it('stopAllServices resolves when terminate() emits done synchronously', async () => {
        const d = new CmdDispatcher()
        const svc = new FakeService(true)
        d.UserActiveServices('u1').push(svc as any)
        await expect(d.stopAllServices(1000)).resolves.toBeUndefined()
        expect(svc.terminate).toHaveBeenCalled()
    })

    it('stopAllServices gives up on a service that never finishes', async () => {
        const d = new CmdDispatcher()
        d.UserActiveServices('u1').push(new FakeService(false) as any)
        await expect(d.stopAllServices(20)).resolves.toBeUndefined()
        expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('did not finish'))
    })
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd packages/core && pnpm exec jest src/ui/command-processor/__tests__/arg-tokens.test.ts src/ui/command-processor/__tests__/dispatcher-fixes.test.ts`
Expected: FAIL — module `../arg-tokens` missing; duplicate register doesn't throw; `stopAllServices` never resolves (Jest timeout).

- [ ] **Step 3: Implement the tokenizer**

`packages/core/src/ui/command-processor/arg-tokens.ts`:

```ts
import { walkArgLeaves, type ArgTree } from '@cmd-hub/common'

/** Names a user may write as `name=value`: each leaf's full path and its
 *  last segment (`ai/model` and `model`). */
function leafNames(tree: ArgTree | undefined): Set<string> {
    const names = new Set<string>()
    if (!tree) return names
    for (const { path, pathKey } of walkArgLeaves(tree)) {
        if (!pathKey) continue
        names.add(pathKey)
        names.add(path[path.length - 1])
    }
    return names
}

/** Splits what the user typed after the command into tokens and rewrites
 *  `name=value` into `--name value` when `name` is one of the command's
 *  leaves, so the builder grammar stays one shape. Anything else — URLs
 *  with query strings, values that merely contain `=` — passes through. */
export function tokenizeCommandArgs(text: string, tree: ArgTree | undefined): string[] {
    const names = leafNames(tree)
    return text.trim().split(/\s+/).filter(Boolean).flatMap((tok) => {
        if (tok.startsWith('-')) return [tok]
        const eq = tok.indexOf('=')
        if (eq <= 0) return [tok]
        const name = tok.slice(0, eq)
        if (!names.has(name)) return [tok]
        return [`--${name}`, tok.slice(eq + 1)]
    })
}
```

- [ ] **Step 4: Implement the dispatcher changes**

In `dispatcher.ts`:

1. **Imports:** move every `import` to the top of the file (the `log`, `CommandSequenceHandler`, `BaseCommandService`, built-in command, `reflect-metadata`, `BuiltInCommandNames`, `RemoteCmdInvoker`, `IUI`, `HandleCommandAlias`, `ICommandHandlerChain`, `ServiceDashboard` imports currently sit between declarations). Keep `'reflect-metadata'` as the first import. Add `import { tokenizeCommandArgs } from './arg-tokens'` and `import type { ManifestAggregator } from '@cmd-hub/transport'`.
2. **Aggregator type:** add below the imports

```ts
/** The aggregator surface the dispatcher reads. `findCommand` stays optional
 *  for older test fixtures that mock only `listManifests`. */
type DispatcherAggregator =
    Pick<ManifestAggregator, 'listManifests' | 'configModuleOwners'>
    & Partial<Pick<ManifestAggregator, 'findCommand'>>
```

   and replace the inline `_manifestAggregator` type with `private _manifestAggregator: DispatcherAggregator | null = null`. `attachManifestAggregator(agg: DispatcherAggregator)`.
3. **Duplicate names:** in `validateCmdName`, `if (this.cmd_registry.has(command)) {`.
4. **Tokenizer:** replace the first lines of `handleCommand` (the `splited`/`args` block) with

```ts
        command = command.split(' ')[0]
        const rest = userText.trim().split(/\s+/).slice(1).join(' ')
        const args = tokenizeCommandArgs(rest, this.getCommandTree(command))
```

   and delete the later `command = command.split(" ")[0]` line.
5. **stopAllServices:** replace the method with

```ts
    async stopAllServices(timeoutMs = 30_000) {
        for (const [userId, services] of this.active_services) {
            log.info(` -- Stopping services for user: ${userId}`)
            await Promise.all(services.map((s) => this._stopService(s, timeoutMs)))
            log.info(`  -- All services for user: ${userId} stopped`)
        }
        log.info(' -- All services stopped')
    }

    /** Listens for `done` BEFORE terminating — `terminate()` emits it itself. */
    private async _stopService(s: BaseCommandService<any>, timeoutMs: number): Promise<void> {
        log.info(`  -- terminating service: ${s.name}`)
        let timer: NodeJS.Timeout | undefined
        const done = new Promise<void>((resolve) => { s.once('done', () => resolve()) })
        const timeout = new Promise<void>((resolve) => {
            timer = setTimeout(() => {
                log.warn(`  -- service "${s.name}" did not finish within ${timeoutMs} ms; moving on`)
                resolve()
            }, timeoutMs)
            timer.unref?.()
        })
        try {
            await s.terminate()
            await Promise.race([done, timeout])
        } catch (e) {
            log.error(`  -- service "${s.name}" failed to terminate: ${anyToString(e)}`)
        } finally {
            clearTimeout(timer)
        }
    }
```

6. Delete the `get CommandInvoker()` getter.

- [ ] **Step 5: Type `toRegister`**

In `built-in-cmd/index.ts` replace `toRegister` with:

```ts
export function toRegister<UICtx extends BaseUIContext>(
    cmd: BuiltInCommand<BaseUIContext>,
    dispatcher: CmdDispatcher<UICtx>,
): ICmdRegisterEntry<UICtx> {
    // Built-ins are written against BaseUIContext and work for every UI.
    const invokable = cmd.invokable.bind(dispatcher as unknown as CmdDispatcher<BaseUIContext>)
    return {
        command: {
            command: cmd.command,
            description: cmd.description,
            args: cmd.args,
            next: cmd.next,
            prev: cmd.prev
        },
        invokable: invokable as unknown as ICmdRegisterEntry<UICtx>['invokable'],
        requires: cmd.requires,
    }
}
```

and in `dispatcher.ts` `done()`, remove every ` as any` from the `toRegister(...)` calls.

- [ ] **Step 6: Run tests to verify they pass**

Run: `cd packages/core && pnpm run build && pnpm exec jest`
Expected: build succeeds with no `as any` in `done()`; whole core suite PASS. If `tsc` reports a built-in whose declared type is not `BuiltInCommand`, annotate that built-in's `export const` with `: BuiltInCommand` (the import is `../types/built-in-cmd`).

- [ ] **Step 7: Commit**

```bash
git add packages/core/src/ui/command-processor
git commit -m "fix(core): detect duplicate commands, stopAllServices can't hang, keep URL args intact"
```

---

### Task 12: Session log keeps its last batch

**Files:**
- Modify: `packages/common/src/service/session-log-writer.ts` (`flush`)
- Test: `packages/common/src/service/__tests__/session-log-writer.test.ts`

**Interfaces:** none new.

- [ ] **Step 1: Write the failing test**

Add to the `describe('SessionLogWriter')` block:

```ts
    it('close() during an in-flight append persists entries recorded meanwhile', async () => {
        const repo = new FakeRepo()
        let release!: () => void
        const gate = new Promise<void>((r) => { release = r })
        const realAppend = repo.append.bind(repo)
        repo.append = async (entries) => { await gate; return realAppend(entries) }

        const w = new SessionLogWriter(repo, 'sess-late')
        for (let i = 0; i < 20; i++) w.record({ kind: 'text', text: `m${i}` } as UiMessage, RECORD_OPTS)
        for (let i = 0; i < 3; i++) w.record({ kind: 'text', text: `late${i}` } as UiMessage, RECORD_OPTS)

        const closing = w.close()
        release()
        await closing
        expect(repo.appended).toHaveLength(23)
    })
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/common && pnpm exec jest src/service/__tests__/session-log-writer.test.ts`
Expected: FAIL — `appended` has length 20.

- [ ] **Step 3: Implement**

In `flush()`, replace `if (this.inFlight) { await this.inFlight; return }` with:

```ts
        // Wait out any in-flight write, then write whatever arrived meanwhile.
        while (this.inFlight) await this.inFlight
```

Update the method's doc comment: concurrent calls wait for the in-flight write and then write anything still buffered, so nothing recorded before `close()` is lost.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd packages/common && pnpm exec jest src/service/__tests__/session-log-writer.test.ts`
Expected: PASS (all tests in the file).

- [ ] **Step 5: Commit**

```bash
git add packages/common/src/service/session-log-writer.ts packages/common/src/service/__tests__/session-log-writer.test.ts
git commit -m "fix(common): SessionLogWriter.close() persists entries buffered during a write"
```

---

### Task 13: Argument defaults are applied

**Files:**
- Modify: `packages/common/src/command/tree.ts`
- Modify: `packages/common/src/command/cmd-one-shot.ts` (`bindArgsForSpec`)
- Modify: `packages/common/src/service/base-command-service.ts` (`flatDefaults`)
- Modify: `packages/core/src/ui/command-processor/dispatcher.ts` (`countRequiredLeaves`)
- Modify: `packages/core/src/ui/command-processor/builder/interpreter/parser.ts` (`_readFlagsCached`)
- Test: `packages/common/src/command/__tests__/tree.test.ts`, `packages/common/src/command/__tests__/cmd-one-shot.test.ts`, `packages/common/src/service/__tests__/base-command-service.test.ts`, `packages/core/src/ui/command-processor/__tests__/dispatcher-fixes.test.ts`, `packages/core/src/__tests__/markuper-pair-tree.test.ts`

**Interfaces:**
- Produces: `leafDefaults(tree: ArgTree): Map<string, string>`; `unflattenArgs(tree, flat, opts?: { applyDefaults?: boolean })`.

- [ ] **Step 1: Write the failing tests**

`tree.test.ts` (add; import `leafDefaults` alongside the existing imports from `../tree`):

```ts
describe('leaf defaults', () => {
    const tree = argBranch({
        limit: argLeaf({ type: 'number', default: '10' }),
        url: argLeaf(),
        ai: argBranch({ model: argLeaf({ default: 'small' }) }),
    })

    it('leafDefaults lists every leaf with a default', () => {
        expect(leafDefaults(tree)).toEqual(new Map([['limit', '10'], ['ai/model', 'small']]))
    })

    it('unflattenArgs fills missing leaves only when asked', () => {
        const flat = new Map([['url', 'x'], ['ai/model', 'big']])
        expect(unflattenArgs(tree, flat, { applyDefaults: true })).toEqual({ limit: 10, url: 'x', ai: { model: 'big' } })
        expect(unflattenArgs(tree, flat)).toEqual({ url: 'x', ai: { model: 'big' } })
    })
})
```

`cmd-one-shot.test.ts` (add; import `CmdArg` from `../arg-decorator` and `bindArgsForSpec` from `../cmd-one-shot` if not already imported):

```ts
describe('bindArgsForSpec defaults', () => {
    class LimitArgs {
        @CmdArg({ type: 'number', default: '10' })
        limit?: number
    }

    it('fills a missing leaf from its default', () => {
        expect(bindArgsForSpec({ argsClass: LimitArgs } as any, {})).toEqual({ limit: 10 })
    })

    it('keeps a value the user passed', () => {
        expect(bindArgsForSpec({ argsClass: LimitArgs } as any, { limit: '3' })).toEqual({ limit: 3 })
    })
})
```

`base-command-service.test.ts` (add near the layered-merge tests):

```ts
class DefaultsArgs extends GlobalServiceArgs {
    @CmdArg({ type: 'number', default: '10' })
    pages?: number

    @CmdArg({ type: 'number', persistent: true, default: '1' })
    depth?: number
}
type DefaultsData = CmdServiceData<DefaultsArgs, GlobalServiceIntercom, {}>

class DefaultsService extends BaseCommandService<DefaultsData> {
    constructor(userId: string, input: Partial<DefaultsData> = {}) {
        super(userId, new CmdServiceData(new DefaultsArgs(), new GlobalServiceIntercom()), input, 'defaults-svc')
    }
    clone(userId: string, inputData?: Partial<DefaultsData>) { return new DefaultsService(userId, inputData) }
    protected async runWrapper(): Promise<void> {}
    protected async terminateWrapper(): Promise<void> {}
    async receiveMsg(): Promise<void> {}
}

describe('BaseCommandService — leaf defaults', () => {
    test('a leaf with no input or saved value uses its default', async () => {
        newScenario()
        const svc = new DefaultsService('u1')
        await svc.Initialize()
        expect((svc.snapshot as any).args).toMatchObject({ pages: 10, depth: 1 })
    })

    test('a saved persistent value beats the default', async () => {
        newScenario({ sessionArgs: { depth: 5 } })
        const svc = new DefaultsService('u1')
        await svc.Initialize()
        expect((svc.snapshot as any).args.depth).toBe(5)
    })
})
```

`dispatcher-fixes.test.ts` (add; import `CmdArg` from `@cmd-hub/common`):

```ts
    it('a required leaf with a default counts as passed', () => {
        class Args {
            @CmdArg({ required: true, default: '10' })
            limit?: string
        }
        const d = new CmdDispatcher()
        d.register({ command: { command: 'one', description: '', args: Args }, invokable: async () => {} } as any)
        expect(d.isAllArgsPassed('one', [])).toBe(true)
    })
```

`markuper-pair-tree.test.ts` (add at the end; it already imports `CBParser`, `argBranch`, `argLeaf` — add any that are missing):

```ts
describe('CBParser required check with defaults', () => {
    it('a required leaf with a default does not block compilation', () => {
        const parser = new CBParser({
            command: 'svc',
            descriptor: { tree: argBranch({ limit: argLeaf({ required: true, default: '10' }) }) },
        })
        expect(parser.isRequiredArgumentsRead()).toBe(true)
    })
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd packages/common && pnpm exec jest src/command src/service` then `cd ../core && pnpm exec jest src/ui/command-processor/__tests__/dispatcher-fixes.test.ts src/__tests__/markuper-pair-tree.test.ts`
Expected: FAIL — `leafDefaults` missing; defaults not applied; required-with-default blocks.

- [ ] **Step 3: Implement**

In `tree.ts`, replace `unflattenArgs` with:

```ts
/** Every leaf that declares a `default`, keyed by its path. */
export function leafDefaults(tree: ArgTree): Map<string, string> {
    const out = new Map<string, string>()
    for (const { pathKey, leaf } of walkArgLeaves(tree)) {
        if (leaf.default !== undefined) out.set(pathKey, leaf.default)
    }
    return out
}

export interface UnflattenOptions {
    /** Fill leaves missing from `flat` with their declared `default`. */
    applyDefaults?: boolean
}

export function unflattenArgs(
    tree: ArgTree,
    flat: ReadonlyMap<string, string>,
    opts: UnflattenOptions = {},
): unknown {
    const source = opts.applyDefaults ? new Map([...leafDefaults(tree), ...flat]) : flat
    const v = rebuild(tree, [], source)
    if (v === undefined && tree.node === 'branch') return {}
    return v
}
```

In `cmd-one-shot.ts` `bindArgsForSpec`: `return unflattenArgs(tree, flat, { applyDefaults: true }) as TArgs`.

In `base-command-service.ts`: add `leafDefaults` to the `../command/tree` import and replace

```ts
        const flatDefaults = flattenArgs(tree, defaultData.args)
```

with

```ts
        // Leaf `default`s sit under the service's own defaultData.
        const flatDefaults = new Map([...leafDefaults(tree), ...flattenArgs(tree, defaultData.args)])
```

In `dispatcher.ts` `countRequiredLeaves`: `if (leaf.required && leaf.default === undefined) n++`.

In `parser.ts` `_readFlagsCached`: change `if (leaf.required) required = false` to `if (leaf.required && leaf.default === undefined) required = false`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm run build && cd packages/common && pnpm exec jest && cd ../core && pnpm exec jest && cd ../node && pnpm exec jest`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/common/src packages/core/src
git commit -m "fix: apply @CmdArg default values (lowest priority) and count them as satisfying required"
```

---

### Task 14: Subclass arguments no longer leak into the base class

**Files:**
- Modify: `packages/common/src/command/metadata.ts`
- Modify: `packages/common/src/command/arg-decorator.ts`
- Test: `packages/common/src/command/__tests__/metadata.test.ts`, `packages/common/src/command/__tests__/tree.test.ts`

**Interfaces:**
- Produces: `readOwnDecoratorMeta<T>(key: symbol, target: object): T | null`.

- [ ] **Step 1: Write the failing tests**

`metadata.test.ts` (add; import `readOwnDecoratorMeta`):

```ts
describe('readOwnDecoratorMeta', () => {
    it('ignores metadata inherited through the prototype chain', () => {
        const k = makeMetaKey('Own-Only')
        class Parent {}
        class Child extends Parent {}
        defineDecoratorMeta(k, Parent.prototype, { a: 1 })
        expect(readDecoratorMeta(k, Child.prototype)).toEqual({ a: 1 })
        expect(readOwnDecoratorMeta(k, Child.prototype)).toBeNull()
    })
})
```

`tree.test.ts` (add; import `CmdArg` and `buildArgTreeFromClass` from `../arg-decorator`):

```ts
describe('@CmdArg inheritance', () => {
    class BaseArgs {
        @CmdArg() a?: string
    }
    class ChildArgs extends BaseArgs {
        @CmdArg() b?: string
    }
    const keys = (cls: new () => object) =>
        [...walkArgLeaves(buildArgTreeFromClass(cls))].map((l) => l.pathKey).sort()

    it('the child sees its own and inherited leaves', () => {
        expect(keys(ChildArgs)).toEqual(['a', 'b'])
    })

    it('the parent does not see the child leaves', () => {
        expect(keys(BaseArgs)).toEqual(['a'])
    })
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd packages/common && pnpm exec jest src/command`
Expected: FAIL — `readOwnDecoratorMeta` missing; `keys(BaseArgs)` is `['a', 'b']`.

- [ ] **Step 3: Implement**

In `metadata.ts` add:

```ts
/** Like `readDecoratorMeta`, but ignores metadata inherited from a parent
 *  class — use when the caller mutates what it reads. */
export function readOwnDecoratorMeta<T>(key: symbol, target: object): T | null {
    return Reflect.getOwnMetadata(key, target) ?? null
}
```

In `arg-decorator.ts`:
- Import `readOwnDecoratorMeta` (keep `readDecoratorMeta` only if still used).
- Line 45: `const bag: DecoratorBag = { ...(readOwnDecoratorMeta<DecoratorBag>(CMD_ARG_META_KEY, target) ?? {}) }`.
- In `collectBag`: `const bag = readOwnDecoratorMeta<DecoratorBag>(CMD_ARG_META_KEY, proto)` (the loop already walks the prototype chain).

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd packages/common && pnpm exec jest && cd ../.. && pnpm run build && pnpm run test`
Expected: PASS everywhere.

- [ ] **Step 5: Commit**

```bash
git add packages/common/src/command
git commit -m "fix(common): @CmdArg on a subclass no longer mutates the parent's arguments"
```

---

### Task 15: `RemoteCmdInvoker` always cleans up

**Files:**
- Modify: `packages/core/src/ui/command-processor/remote-invoker.ts` (`invoke`)
- Test: `packages/core/src/ui/command-processor/__tests__/remote-invoker.test.ts`

**Interfaces:** none new.

- [ ] **Step 1: Write the failing tests**

Add to `remote-invoker.test.ts` (top-level helpers below `fakeManifest`):

```ts
function fakeRegistry() {
    const map = new Map<string, unknown>()
    const key = (u: string, s: string) => `${u}:${s}`
    return {
        map,
        setDashboard: (u: string, s: string, d: unknown) => { map.set(key(u, s), d) },
        getDashboard: (u: string, s: string) => map.get(key(u, s)) as any,
        removeDashboard: (u: string, s: string) => { map.delete(key(u, s)) },
        listUserDashboards: () => [],
    }
}

function fakeDashboard() {
    return { attach: jest.fn(async () => {}), detach: jest.fn(async () => {}), onEvent: jest.fn(), sendIntercom: async () => {} } as any
}

const textEvent = (text: string) => ({
    seq: 1,
    uiMessage: {
        kind: 'text', payloadJson: Buffer.from(JSON.stringify({ text })), severity: '',
        compatibilityId: 'cmd-hub.builtin.text', version: '1.0.0',
    },
} as any)
```

Tests inside `describe('RemoteCmdInvoker')`:

```ts
    it('closes the log, detaches and unregisters when the event stream throws', async () => {
        const agg = new ManifestAggregator()
        agg.attach(fakeManifest('A', 'echo'))
        const appended: SessionLogEntry[] = []
        const repo: ISessionLogRepo = {
            async append(entries) { appended.push(...entries) },
            async read() { return [] }, async latestSeq() { return -1 },
            async deleteBySession() { return 0 }, async listSessions() { return [] },
        }
        const registry = fakeRegistry()
        const dashboard = fakeDashboard()
        const client: ICmdNodeClient = {
            invoke: async () => ({
                sessionId: 's', send: async () => {}, cancel: async () => {},
                async *events() { yield textEvent('first'); throw new Error('stream broke') },
            }),
        }
        const invoker = new RemoteCmdInvoker({ aggregator: agg, client, createDashboard: () => dashboard, sessionLogRepo: repo })

        await expect(invoker.invoke({
            command: 'echo', args: {}, userId: 'u', uiHandle: { ctx: {}, uiImpl: {} as any },
            dashboardRegistry: registry as any,
        })).rejects.toThrow('stream broke')
        expect(appended).toHaveLength(1)
        expect(dashboard.detach).toHaveBeenCalled()
        expect(registry.map.size).toBe(0)
    })

    it('a finishing run does not remove a newer run\'s dashboard', async () => {
        const agg = new ManifestAggregator()
        agg.attach(fakeManifest('A', 'echo'))
        const registry = fakeRegistry()
        const gates: Array<() => void> = []
        const client: ICmdNodeClient = {
            invoke: async () => {
                let open!: () => void
                const gate = new Promise<void>((r) => { open = r })
                gates.push(open)
                return {
                    sessionId: 's', send: async () => {}, cancel: async () => {},
                    async *events() { await gate; yield { seq: 1, done: { finalMessage: 'ok' } } as any },
                }
            },
        }
        const dashboards = [fakeDashboard(), fakeDashboard()]
        let n = 0
        const invoker = new RemoteCmdInvoker({ aggregator: agg, client, createDashboard: () => dashboards[n++] })
        const run = () => invoker.invoke({
            command: 'echo', args: {}, userId: 'u', uiHandle: { ctx: {}, uiImpl: {} as any },
            dashboardRegistry: registry as any,
        })

        const first = run()
        await new Promise((r) => setTimeout(r, 10))
        const second = run()
        await new Promise((r) => setTimeout(r, 10))
        gates[0]()
        await first
        expect(registry.getDashboard('u', 'echo')).toBe(dashboards[1])
        gates[1]()
        await second
        expect(registry.map.size).toBe(0)
    })
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd packages/core && pnpm exec jest src/ui/command-processor/__tests__/remote-invoker.test.ts`
Expected: FAIL — on a thrown stream the log isn't flushed (`appended` empty) and the dashboard isn't detached; the first run removes the second run's dashboard.

- [ ] **Step 3: Implement**

Restructure `invoke` (everything after `const pick`/`sessionId`/`isResume` and the `log.info` stays above):

1. Keep `const dashboard = this.deps.createDashboard(...)` and `input.dashboardRegistry?.setDashboard(...)`, then create the writer (without awaiting seeding yet):

```ts
        const writer = this.deps.sessionLogRepo
            ? new SessionLogWriter(this.deps.sessionLogRepo, sessionId)
            : null
        let sawDone = false
        let detached = false
        const detachOnce = async () => {
            if (detached) return
            detached = true
            try { await dashboard.detach() } catch { /* ignore */ }
        }
```

2. Open one `try {` here. Move inside it, in order: `if (writer) await writer.seedSeqFromExisting()`, the replay block, `await dashboard.attach()`, the `client.invoke` try/catch (its failure branch calls `await detachOnce()` instead of `dashboard.detach()`), the `sendIntercom` wiring and the event loop. Delete the old inner `try { … } finally { removeDashboard }` and declare `finalText`, `errored`, `validationFailure` inside the new `try`; `sawDone` is now the outer variable (assign, don't redeclare).
3. Delete the post-loop `if (writer) { … await writer.close() … }` block. Replace `if (!sawDone) { try { await dashboard.detach() } … }` with `if (!sawDone) await detachOnce()`, and in the `validationFailure` branch call `await detachOnce()`.
4. Close the `try` with:

```ts
        } finally {
            if (writer) {
                try { await writer.close() } catch { /* logged inside */ }
            }
            if (!sawDone) await detachOnce()
            // Only remove our own entry: a newer run of the same command may
            // have registered its dashboard under the same key.
            if (input.dashboardRegistry?.getDashboard(input.userId, input.command) === dashboard) {
                input.dashboardRegistry.removeDashboard(input.userId, input.command)
            }
        }
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd packages/core && pnpm exec jest`
Expected: PASS (new tests and the existing remote-invoker / golden-scraper suites).

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/ui/command-processor/remote-invoker.ts packages/core/src/ui/command-processor/__tests__/remote-invoker.test.ts
git commit -m "fix(core): RemoteCmdInvoker cleans up on every exit path and keeps concurrent dashboards"
```

---

### Task 16: Dependencies, dead files, build and docs

**Files:**
- Modify: `packages/core/package.json`, `packages/node/package.json`, other `package.json` files flagged by depcheck
- Create: `scripts/check-deps.sh`
- Modify: root `package.json`, `plugins/ui/web/package.json`, `CLAUDE.md`
- Delete (after checks): `packages/common/src/utils/math/misc.ts`, `packages/core/src/ui/command-processor/msg-bonder/borders.ts`, `plugins/storage/mongo/src/models/session-log.model.ts`, `plugins/ui/cli/src/utils/bars.ts`

**Interfaces:** none.

- [ ] **Step 1: Add the dependency check (it fails first)**

`scripts/check-deps.sh`:

```bash
#!/usr/bin/env bash
# Fails when a workspace imports a package it doesn't declare. node-linker=hoisted
# would otherwise hide the gap until someone installs the package from npm.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

status=0
for dir in packages/* plugins/storage/* plugins/ui/*; do
    [[ -f "$dir/package.json" ]] || continue
    out=$(pnpm exec depcheck "$dir" --json --ignore-patterns=build,'**/__tests__/**' || true)
    missing=$(node -e 'const r=JSON.parse(process.argv[1]); console.log(Object.keys(r.missing||{}).join(" "))' "$out")
    if [[ -n "$missing" ]]; then
        echo "✗ $dir imports undeclared packages: $missing"
        status=1
    fi
done
exit $status
```

Run:

```bash
chmod +x scripts/check-deps.sh
pnpm add -w -D depcheck@^1.4.7
bash scripts/check-deps.sh
```

Expected: FAIL — at least `✗ packages/core imports undeclared packages: zod`.

- [ ] **Step 2: Fix declarations**

- `packages/core/package.json`:
  - add `"zod": "^3.25.76"` to `dependencies`;
  - remove from `dependencies`: `@types/async-lock`, `@types/download`, `@types/express`, `@types/mime-types`, `async-lock`, `axios`, `bcryptjs`, `cheerio`, `commander`, `download`, `events`, `express`, `find-process`, `fuzzy`, `glob`, `http-status`, `mime-types`, `ngrok`, `node-forge`, `qs`, `superstruct`, `ts-command-line-args`;
  - move `typescript` from `dependencies` to `devDependencies`.
- `packages/node/package.json`: remove `mongoose`.
- For each remaining `✗` line, add the named package to that workspace's `dependencies` at the version already used elsewhere in the repo (`grep -h '"<name>"' packages/*/package.json plugins/*/*/package.json`).

Then confirm nothing removed is still imported:

```bash
for p in async-lock axios bcryptjs cheerio commander download express find-process fuzzy glob http-status mime-types ngrok node-forge qs superstruct ts-command-line-args; do
  grep -rlE "from '$p'|require\('$p'\)" packages/core/src && echo "STILL USED: $p"
done
grep -rl "from 'mongoose'" packages/node/src && echo "STILL USED: mongoose"
```

Expected: no `STILL USED` lines.

Run: `pnpm install && bash scripts/check-deps.sh`
Expected: exit 0, no `✗` lines.

- [ ] **Step 3: Wire the check into `pnpm run test`**

Root `package.json` scripts: `"test": "bash scripts/test.sh && bash scripts/check-deps.sh"` and add `"check:deps": "bash scripts/check-deps.sh"`.

- [ ] **Step 4: Remove internal dead files**

For each file, confirm it is neither imported nor re-exported, then delete it:

```bash
for f in packages/common/src/utils/math/misc.ts \
         packages/core/src/ui/command-processor/msg-bonder/borders.ts \
         plugins/storage/mongo/src/models/session-log.model.ts \
         plugins/ui/cli/src/utils/bars.ts; do
  b=$(basename "$f" .ts)
  grep -rnE "['/]$b['\"]" packages/*/src plugins/*/*/src --include=*.ts | grep -v "^$f:" && echo "KEEP $f" || git rm -q "$f"
done
```

Expected: four files removed, no `KEEP` lines. If a `KEEP` line appears, leave that file and note it in the commit message. Do **not** touch `opq-builder.ts`, `sequalizer.ts` or anything exported from an `index.ts`.

- [ ] **Step 5: Fix the web build copy**

In `plugins/ui/web/package.json` change the build script to:

```json
"build": "tsc --build --pretty && mkdir -p build/src/public && cp -r src/public/. build/src/public/"
```

Run twice: `cd plugins/ui/web && pnpm run build && pnpm run build && test ! -d build/src/public/public && echo OK`
Expected: `OK`.

- [ ] **Step 6: Update CLAUDE.md**

- Add a row to the framework package table: `| \`packages/cli/\` | \`@cmd-hub/cli\` | Operator CLI: CA, hub cert, node provisioning |`.
- In "Distributed Architecture", replace "They communicate over gRPC (mTLS in v1)." with: "They communicate over gRPC with mTLS in both directions by default: nodes present a CA-signed cert + token on Register and get a session token for later calls; the hub dials nodes with its own cert (`npx cmd-hub hub-cert`) and nodes accept only that cert's fingerprint. `{ insecure: true }` on the middlewares is for local dev and tests."
- In the CLI block add `npx cmd-hub hub-cert --host <host>   # sign the hub's TLS cert`.
- Update the test counts line to the numbers printed by the final `pnpm run test`.

- [ ] **Step 7: Full verification**

Run: `pnpm run clean && pnpm install && pnpm run build && pnpm run test`
Expected: build succeeds; every suite passes; `check-deps` prints no `✗`. Record the new per-package test counts for CLAUDE.md.

- [ ] **Step 8: Commit**

```bash
git add -A
git commit -m "chore: declare real dependencies, add check:deps, drop dead internal files, fix web build copy, update docs"
```
