# Identity and Access implementation plan

Implement the [Identity and Access design](../specs/2026-12-29-identity-and-access-design.md) for the Mongo-backed hub, Telegram UI, web UI, and local CLI. Billing, federation, a fleet availability UI, and remote CLI access are future projects.

## Sequence

- [x] Catalog and routing. Add hub-owned declarations and mode selection in `packages/core/src/cmdhub/cmd-hub-app.ts`. Use the same catalog in manifest admission, the dispatcher, and the node pool. Verify both modes, name conflicts and UI eligibility with the transport and core tests.
- [x] Account storage and migration. Update `packages/common/src/storage/records.ts`, `repos.ts`, and the Mongo manager and account repositories. Implement a versioned dry-run/apply migration with per-record classification, identity uniqueness, and resumable account creation. Exercise a migrated v1 fixture and concurrent signup.
- [x] Role resolution and execution access. Resolve current principals in the dispatcher and route aliases, nested launches, and builder completion through its access check. Preserve CLI permissions and protect existing dashboard actions. Verify denied actions cannot reach either executor.
- [x] Telegram signup and web authentication. Replace the Telegram gate and remove invite and password flows. Implement the Telegram Login Widget, server-side web sessions, and Socket.IO rechecks in the corresponding UI plugins. Verify invalid, expired, and replayed login payloads and active sessions after logout or a ban.
- [x] Cleanup and rollout verification. Remove legacy invite schema, routes, dependencies, and fixtures. Verify the base framework with the workspace build, tests, and dependency checks.

## Rollout and rollback

Prepare explicit legacy account classifications and a backup with v1 writers stopped. Use the dry run to verify which records and dependents would be removed. Account migration is a deployment operation. Development verification uses disposable fixtures. Restore the backup and deploy matching v1 code to roll back after cleanup. For catalog rollout, existing deployments can keep merge mode while preparing typed declarations.

Identity collisions and incorrect legacy classification can grant access to the wrong account. Use explicit classifications where provenance is ambiguous and a unique index for verified identities. Stale callbacks and sockets can bypass checks performed only at UI entry. Recheck access and session state at each protected operation and test the alternate execution paths.


## Verification

The full workspace build, tests, and dependency checks passed. Coverage includes Mongo legacy migration and concurrent signup, Telegram private-chat signup, browser login attempts and assertion replay, web session revocation, role changes during execution, and both catalog modes. The migration was exercised on disposable databases. A deployment still needs its own backup, classification file, and Telegram bot domain setup.
