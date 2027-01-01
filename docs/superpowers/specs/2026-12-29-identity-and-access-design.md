# cmd-hub v2.0.0 — Identity and Access

**Status** — Design decisions recorded, 2026-12-29. Section 2 records the decisions from the overview and the Identity and Access design review. Implementation details and follow-ups are described below.

## 1. Scope and current behavior

Identity and Access follows [the approved v2.0.0 overview, section 10](2026-11-19-cmd-hub-v2.0.0-overview-design.md#10-workstreams-and-dependencies). Security and Reliability Fixes is implemented on main (`d54946b` through `5339086`, with follow-ups through `9b7906b`). Its plan checkboxes are stale. Once Identity and Access is complete, the Billing and Credits workstream can proceed in parallel with Telegram Workflows.

| Area | Current behavior |
|---|---|
| Accounts | `ManagerRecord` has a numeric `userId`, `isAdmin`, and `passwordHash`. Mongo links each manager to an `Account` for modules and saved sessions. Aliases use manager IDs. Other paths, including user config and runtime dispatch, use numeric user IDs. Manager creation writes the manager and account separately. |
| Telegram | `TelegramAuthGate` resolves `ctx.from.id` to a manager, challenges unknown users with a join request, and registers approval callbacks. Telegram startup can seed the configured primary admin. |
| Web | Name/password login, invitation acceptance, and first-login password setup issue server-side sessions. Invite acceptance creates synthetic numeric IDs. Web startup seeds a synthetic admin. The browser stores bearer tokens and Socket.IO authenticates at handshake. |
| Commands | The dispatcher owns local registrations. Remote discovery and argument descriptors come from active manifests and `CommandPool`. The dispatcher has separate alias, builder, sequence, and invocation handlers. Aliases, builder completion, and the service-run built-in can reach the invoker independently. Web builder and dashboard events also take separate paths. |
| CLI | The local CLI creates a synthetic manager with `isAdmin`. It also uses the dispatcher. |

## 2. Approved decisions carried forward

- `ManagerRecord` remains the account-facing contract and gains linked Telegram identities, `status: 'active' | 'banned'`, and `locale`. Remove persisted `passwordHash` and `isAdmin`, invitation links, and user join approval. Telegram users sign up on first `/start`.
- Web login uses Telegram and server-side sessions.
- Master is computed per request from `access.masterTelegramIds`. Operator comes from a hub-scoped federation record and is limited to resources they own. Other users have the user role.
- The hub owns the command catalog. Remote execution requires an eligible ACTIVE node serving a catalog command. Access checks run before invocation.
- cmd-hub remains a framework. Billing and federation are opt-in. A base hub has free commands and works without either plugin. Preserve public utilities including `OPQBuilder` and `Sequalizer`, and preserve the bootstrap pattern, capability registry, middleware phases, and argument model.

### Confirmed in design review

- A node may be registered with only one hub at a time. That hub owns its command catalog and approves the node connection through its own provisioning flow.
- Remove legacy web-only accounts during migration, including the seeded web admin. A former web-only user can sign in with Telegram and receive a new account. Preserve Telegram-backed accounts, including those that previously used a web password.
- The first web release uses the signed Telegram Login Widget to start sign-in from the browser.
- The hub supports two catalog modes, `merge` and `explicit`. In `merge`, commands offered by eligible nodes enter a shared pool automatically. In `explicit`, the hub declares the commands its nodes can serve. This refines the overview's hub-defined catalog decision.
- Preserve the current permissions of the in-process CLI, including existing administrative actions. Remote CLI access is a follow-up that will require authentication and authorization.

## 3. Account records and migration

Use the manager ID as the stable account principal. Retain the separate account ID and its ownership and module relationships. Store Telegram external IDs as validated canonical decimal strings and enforce uniqueness of each linked identity across managers. Identity lookup and create-or-load belong behind the storage repository. Display names may repeat and may change. Seed locale from Telegram's language hint when available, with an English default and Russian support. Preserve settings, greetings, message history, aliases, and saved arguments for retained accounts.

Separate runtime account keys from Telegram delivery addresses. Telegram replies and callbacks use the verified actor and appropriate chat; web sockets and dashboard ownership use the stable principal. Inventory existing numeric-keyed config, logs, file delivery, and hub-to-node inputs before changing callers. Keep a compatibility mapping for persisted legacy keys where needed, or explicitly migrate those keys. Treat the old numeric ID as legacy data and exclude it from authentication. Review shared storage interfaces with both hub and node callers.

Run a versioned migration before v2.0.0 UI and dispatcher startup, with v1 writers stopped:

1. Back up the database for rollback and run a dry-run inventory. Separate Telegram-backed records, web-only records (including the seeded web admin and web invite signups), local CLI records, and records with ambiguous provenance. Use trustworthy existing evidence or an explicit deployment mapping. Numeric ranges, names, old admin flags, and password presence are insufficient evidence of Telegram identity. Preserve invitation provenance until classification and verification finish. Require explicit classification of ambiguous records before applying the migration.
2. Convert confirmed Telegram records in place and preserve their manager and account IDs. Keep the local CLI principal separate from Telegram authentication. Report duplicate claims and broken account ownership for explicit resolution. Recover a missing account link from an unambiguous owner match or create the missing account when no account exists.
3. Validate uniqueness and replace the old name uniqueness constraint. Make signup safe across concurrent Telegram and web requests. The Mongo path must either atomically create the pair or resume partial creation by identity and a unique account owner key. Every successful signup returns a complete manager/account pair. Verify migrations can resume after interruption.
4. Remove confirmed web-only managers and their account-owned records, including modules, saved sessions, aliases, and user configuration. Verify ownership before removing dependent data and report deletion counts in the dry run. Remove legacy passwords and admin flags, drop the invitation collection, invalidate existing web sessions, and remove default admin seeding. Replace `telegram.primaryAdminId` with explicitly reviewed `access.masterTelegramIds`. Report privilege changes without exposing secrets. Rollback after cleanup uses the pre-upgrade backup and matching v1 code.

## 4. Telegram entry and web sessions

The Telegram gate derives identity from authenticated bot updates and `ctx.from.id`. A private-chat `/start` creates or loads the account before normal handlers run. Unknown users on other entry points receive a prompt to start. Existing active users continue through the gate. Banned users are blocked from commands, state-changing callbacks, and web sign-in. Delete the join-request challenge, approval actions, and exemptions. Retain the generic authentication extension interface where practical. Delete `/invite`, the invitation repository and model, and the web password and invite routes, screens, and browser token state.

The web sign-in screen starts a Telegram login attempt in the browser. The hub verifies the Telegram response and binds it to the originating browser attempt before creating a session. Verified first-time sign-in creates an account through the same repository operation as Telegram signup. Reject banned accounts and prevent replay.

Verify the signed Telegram Login Widget payload server-side using the configured bot token. Validate the Telegram ID, timestamp and hash shape, reject assertions older than 24 hours or unreasonably in the future, and bind redemption to a browser login attempt. [Telegram Login Widget documentation](https://core.telegram.org/widgets/login-legacy)

Use opaque, server-side sessions keyed to the stable principal, with an absolute expiry (proposed 24 hours), revocation on logout, and secure HTTP-only, same-origin cookies. Validate origin and protect state-changing HTTP requests and Socket.IO handshakes against cross-site requests. Recheck session validity, role and account status on protected socket events and before sending account data to existing sockets. Revoke or disconnect affected sockets on logout or expiry. A per-hub process-local session store is sufficient for a single web instance. A multi-instance deployment needs a shared store with atomic login-attempt redemption and revocation.

## 5. Roles and built-in access

Export `Role = 'master' | 'operator' | 'user'`. Resolve the principal from trusted UI authentication and reload current account status and role for protected operations. Master requires a verified Telegram identity listed in the hub config. An optional federation capability can resolve operator membership. With both, master takes precedence. Ownership checks apply independently of command roles. The dispatcher denies banned accounts before role checks, including accounts on the master list.

Allow all three roles on ordinary commands unless hub policy narrows access. Add `roles` to hub command declarations and carry it through local registration. For mixed-use commands such as `/config`, preserve authorized reads and check administrative permission for mutations that previously checked `isAdmin`. Inventory privileged sub-actions and direct callbacks too. Master administration is available through Telegram. The in-process CLI keeps its current administrative permissions through a trusted local principal. Derive that authority from the local CLI entry point so it survives removal of persisted `isAdmin`. Web and Telegram identities continue to derive master permissions from the Telegram ID allowlist and the applicable UI policy. The existing operator provisioning CLI is a separate administrative entry point.

## 6. Hub-owned command catalog

Each hub selects a catalog mode for remote commands. Use `merge` for installations without a configured mode to preserve the current discovery behavior. Local registrations and built-ins enter the catalog in either mode.

| Mode | Catalog and provider selection |
|---|---|
| `merge` | Build remote entries from accepted node manifests and merge compatible providers for each command into the hub's shared pool. The hub can use the accepted manifest's description and `ArgTree` for discovery and compilation. Commands can be selected from the pool without individual declarations. Hub-owned access policy still applies. |
| `explicit` | Build remote entries from typed hub declarations. A declaration defines the canonical name, description, `ArgTree`, compatibility ID, supported major version, and roles. Admit only matching node offerings. Keep declared commands discoverable to authorized callers when they are offline. |

In both modes, the hub owns catalog and routing policy. Nodes advertise command contracts and capacity. Reserve local and built-in names against remote collisions. Report ambiguous duplicates and incompatible offerings. Keep the existing compatibility checks and round-robin selection among eligible providers. A provider must be registered with this hub, ACTIVE, and eligible for the requesting UI. Apply those requirements when a caller targets a specific node as well. Re-registration and detach refresh the provider view. A future federation policy may further narrow assignments per node. An in-process executor satisfies availability for its own command. Entries routed through the invoker require an eligible provider.

Provide an inventory of currently served commands to help deployments adopt `explicit` mode. Keep each node registered with one hub. That hub owns the catalog and approves the node through its existing provisioning flow.

## 7. Dispatcher access and extension points

Place a shared access handler on the dispatcher execution path. Resolve the effective command, including an alias or sequence target, before applying command policy. Use the same handler for typed runs, builder opens and submissions, aliases, sequence navigation, deep links that run commands, and nested launches such as the service-run command. Builders and discovery can query access without execution side effects. Check again at final submission using current state and make remote selection enforce eligibility at invocation time. Protect dashboard, intercom, and service-control actions by current principal, session validity, and ownership of the existing run.

For a run, the first failure returns a friendly denial and stops execution:

1. Resolve the current account and deny unusable or banned principals.
2. Check role for the resolved command. Use a generic denial for entries hidden from the caller.
3. Require a catalog entry and an eligible execution target for the UI. Distinguish a known, visible offline command from an unknown command.
4. Reserve a dispatcher extension point for plan, concurrency/run caps, and credit reservation checks in that order. Execution is free at this stage. Future free commands skip those billing checks.

All UI lists and argument discovery use catalog and access results. Discovery can display an authorized offline command as unavailable. Discovery, stale buttons, and hand-crafted socket events confer no execution permission. Keep the low-level invoker inside the trusted execution boundary and route UI-originated calls through the checked dispatcher path.

## 8. Acceptance criteria

- Rehearse migration on a v1 fixture with Telegram users, a seeded web admin, invite-based users, ambiguous records, and partial account links. Verify repeatability, preservation of Telegram account data, and removal of web-only account data. Confirm synthetic IDs cannot become Telegram logins.
- Verify concurrent signup converges on one complete account, first `/start` works without approval, and removed invite and password entry points fail closed.
- Exercise browser-initiated Telegram login, tampered and expired responses, login-attempt binding and replay, logout, and authenticated socket events after expiry or bans.
- Exercise role changes between builder open and submit, aliases and sequences targeting restricted commands, nested service launch, callbacks on another account's run, and a node going offline before invocation. Verify unauthorized requests never reach an executor.
- Exercise both catalog modes. Verify that `merge` accepts undeclared compatible offerings and pools their providers, and that `explicit` excludes undeclared offerings and retains declared offline commands. Cover local executors, incompatible re-registration, PENDING nodes, and UI eligibility.
- Verify that the in-process CLI retains its existing command permissions after removal of `isAdmin`. Verify the base framework works without billing or federation. Run the existing workspace build, tests, and dependency checks and cover gaps exposed by these cases.

## 9. Follow-ups

- **Availability overview.** Design an operator-facing view of command, node, and hub availability. Show which catalog commands can run, which eligible nodes can serve each command, and why an entry is unavailable. Include node registration state and connectivity, plus reachability of the hubs visible to the operator. Design the hub listing and its permissions separately from node registration.
- **Remote CLI.** Design an SSH-like workflow for connecting the CLI to a remote hub or node. Require authentication on connection and authorization for each target and action. The transport, credentials, and permissions model are future design work.

## Migration rehearsal, 2027-01-01

The [MongoDB rehearsal](../../../plugins/storage/mongo/src/migrations/__tests__/migration-rehearsal.test.ts) at `70b4a39` used Node 24.24.0, pnpm 10.33.0 and MongoDB 7.0.24 on loopback. It copied a stopped synthetic standalone database and restored separate upgrade and rollback copies. The [operator runbook](../../identity-migration.md) includes the reproduction steps.

| Stage | Expected and observed result |
| --- | --- |
| v1 inventory | 41 documents across nine collections. Five managers each had an account, module, session, alias, configuration, history entry and pending deletion. There was one invitation. |
| Blocked plans | Missing classifications, ambiguous account ownership, shared modules and shared sessions each blocked apply before any document or index changed. The shared-module case originally deleted data still referenced by a retained account. The migration now rejects that plan. |
| Upgrade | 24 documents remained. Both Telegram managers and the local CLI retained their account IDs, settings, aliases, history and sessions. One missing account link was repaired. The web admin, invite signup and their data were removed. The unique user ID, Telegram identity and account owner indexes passed inspection. |
| Repeat | The second apply found zero legacy managers. Documents and indexes matched the first result. Each retained account loaded its own saved service data. |
| Rollback | **815 ms** from copying the untouched backup through database startup, inventory comparison, v1 storage checks and a final comparison. All 41 documents and original indexes matched. Upgrading this copy again reproduced the first upgrade. |

The separate v1 process used the storage package built from `9b7906b` with automatic collection and index creation disabled. Before backup and after restore, it loaded all five managers, checked the legacy administrator and read settings and saved sessions for all four linked accounts. The intentionally missing link remained absent on v1.

**Deployment verification remains open.** No deployment snapshot, deployment configuration or live bot was used. This small local timing excludes writer shutdown, traffic switching and transaction reconciliation. Require a timed isolated restore using the deployment's own backup, matching v1 build and configuration, and application smoke checks before cutover. A failed restore blocks that deployment.
