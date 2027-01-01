# Upgrade v1 identities and rehearse rollback

[Documentation](README.md) · [Release notes](releases/v2.0.0.md) · [Access policy](architecture/access.md)

Use this runbook for each deployment before starting v2.0.0 on a v1 database. The [migration](../plugins/storage/mongo/src/migrations/0002-telegram-identity.ts) permanently removes web-only accounts, passwords and invitations. It performs multiple writes. Rolling back requires the original backup and matching v1 software and configuration.

**Block cutover if either restore fails, ownership is unresolved, retained data differs or recovery exceeds the agreed downtime.** The [local rehearsal results](releases/verification.md#migration-rehearsal) cover synthetic records only.

## Assign owners and freeze writes

1. Name the release owner who can stop the rollout, the backup owner responsible for both restores, and the application owner who can verify identity provenance and permissions. If billing is enabled, assign someone to reconcile provider activity. Agree on maximum downtime, acceptable data loss and when to start rollback.
2. Keep the v1 build, locked dependencies, MongoDB version and topology, deployment configuration and references to its secret versions. Include separate session stores, file storage, queues and application data in the recovery plan. Confirm the backup owner can retrieve the artifacts and decryption keys.
3. For each snapshot, drain commands and stop ingress, bot polling, web workers, hubs, node jobs, timers and payment workers. Disable automatic restarts. Stop both v1 and v2.0.0 writers, including any external jobs with database access. Preserve pending updates and callback delivery positions. Verify there are no in-flight writes and record the cutoff time and last reconciled transaction.
4. Take a consistent snapshot using the deployment's backup procedure. Record its identifier, integrity check, retention deadline and access controls. Keep the original read-only. Copying a stopped standalone data directory is specific to the local test. Never copy a running database directory.
5. For rehearsal, restore into two isolated targets from that same snapshot. Use separate credentials and endpoints, block production access and external side effects, and disable outbound messages and transfers. Keep one target for v1 recovery. The backup owner must verify each target against the original inventory before it is changed.

## Inventory and classify the upgrade copy

Build the candidate from the repository root with Node 24 and pnpm 10.33.0. Have the secret manager inject `CMD_HUB_MIGRATION_MONGO_URL` for the **upgrade copy only**. Verify the database name and endpoint independently. Keep the reports and mapping in a restricted directory outside the repository. They contain account identifiers.

```fish
pnpm install --frozen-lockfile
pnpm run build
set -l migration plugins/storage/mongo/build/src/migrations/0002-telegram-identity.js
set -l review (mktemp -d)
node "$migration" > "$review/inventory.json"
```

Record counts, index definitions and a protected comparison of documents by collection on the source and each restore. Include managers, accounts, modules, sessions, aliases, user configuration, history, pending deletions and invitations. Check other application collections separately. The report lists managers missing `status`, deletion counts for modules and sessions, and whether invitations will be dropped. A dry run can exit successfully with issues. **Inspect the JSON.** An unexpectedly empty inventory can mean the wrong database.

The application owner must prepare `$review/classification.json` keyed by each legacy **manager ObjectId** from `managerId`. Use authenticated bot records, signup provenance and application-specific ownership evidence. Retain the invitation history until review finishes. Names, numeric ranges, credentials and old admin flags cannot establish Telegram ownership.

```json
{
  "000000000000000000000001": "telegram",
  "000000000000000000000002": "web-only",
  "000000000000000000000003": "local-cli"
}
```

| Decision | Required evidence and result |
| --- | --- |
| `telegram` | Verify the legacy user ID against the authenticated Telegram actor. Keep the manager and its account even if it had a web password. |
| `web-only` | Confirm a web-only signup or seeded web admin. Delete the manager, owned accounts, modules, sessions, aliases, user configuration, history and pending deletions. Later Telegram signup creates a new account. |
| `local-cli` | Verify the trusted local principal with legacy ID `-100500`. It keeps its account with no Telegram identity. |
| Unknown or conflicting | Leave the key out. Stop and resolve the discrepancy with the application owner. |

```fish
node "$migration" "$review/classification.json" > "$review/plan.json"
```

Require zero issues and one approved decision per legacy manager. Compare the planned removals with the inventory. Check for duplicate Telegram claims, multiple owners, orphaned records, inconsistent links in either direction and references shared across accounts. A missing manager link can be repaired from a single owned account. If there is none, the migration creates an account. Approve such repairs explicitly. Resolve conflicts on a reviewed copy and repeat the rehearsal before cutover.

## Review access and storage

- Replace `telegram.primaryAdminId` with reviewed `access.masterTelegramIds`. Record who gains or loses access privately. Retained managers start active with locale `en`. Apply required bans before opening ingress. Verify Telegram master access, operator membership and ownership, ordinary user restrictions and the trusted in-process CLI. Invalidate old web sessions and require fresh Telegram-backed login.
- Review catalog mode, command `roles`, provider eligibility and the service allowlist. Check every managed service in `federation.managedSessions`. For example, `{ "counter": ["state.count"] }` shares only that path from the account and session layers and limits node updates to that session path. Keep secrets and billing data on the hub.
- Locate the authoritative service store for each command. Verify account settings, named sessions, expiry and saved arguments through the hub's `MongoServiceStore` where applicable. Plan separate handling for any node-local state. On startup, [migration 0001](../plugins/storage/mongo/src/migrations/0001-config-to-args.ts) can replace `data.args` with `data.config` and session `data.state` with `data.runtimeState`. Resolve conflicting values before starting the hub.

## Apply and verify on the isolated upgrade copy

Run the first command only after sign-off. Save the resulting document and index inventory before the second apply. Stop on any error or unexpected change.

```fish
node "$migration" "$review/classification.json" --apply > "$review/applied.json"
```

```fish
node "$migration" "$review/classification.json" --apply > "$review/repeated.json"
node "$migration" > "$review/remaining.json"
```

- The second apply and final inventory should show empty `accounts` and `issues` and `removesInvitations: false`. Compare documents and indexes after both applies. The second must change nothing.
- Check every retained manager ID, account link, Telegram identity, settings, session contents, aliases and history against the baseline. Verify planned removals, absence of `passwordHash`, `isAdmin` and `invitation_links`, and removal of the unique manager name index. Require unique manager `userId`, sparse unique `identities.externalId` and unique account `owner_id` indexes.
- Start the isolated candidate with ingress blocked. Check sign-in, permissions, service reads, saved session resume and cross-account isolation with approved test identities. Verify old web sessions fail. Keep billing automation disabled. The startup guard detects legacy data but cannot verify the classifications.

## Prove recovery and decide on cutover

Time the independent restore from the start of copying the backup through successful v1 checks. Compare all original counts, documents and indexes, including invitations. Use matching v1 code and configuration with isolated endpoints. Smoke-test retained account lookups, settings, saved sessions and permissions against the recorded v1 baseline. Record the snapshot reference privately. Report redacted totals, builds, elapsed time, discrepancies and sign-off. Leave the deployment blocked until its own rehearsal passes.

After separate deployment approval, repeat the freeze and take a fresh backup. Recheck all differences since rehearsal, including new managers. Verify the recovery copy, approved mapping, target and write freeze before applying once to the cutover database. Repeat the read-only inventory and v2.0.0 checks. Reopen traffic in stages and monitor authentication failures, missing sessions and pending transactions.

**On failure**, stop all writers and ingress again. Preserve the failed state, queues and logs. Restore the pre-cutover snapshot into a clean target with the pinned v1 build and configuration. Repeat the inventory and v1 checks. Reconcile all post-backup writes against journals, queued updates and provider receipts, including purchases, refunds, credits and payouts. Deduplicate by stable operation IDs, keep uncertain transfers reserved and prevent automatic retries or manual repayment. The application and billing owners must account for the differences before the release owner switches traffic back. Keep the system closed if recovery or reconciliation fails.

## Reproduce the synthetic test

From a built checkout with the v1 commit available, use Fish to build a separate trusted v1 storage package. The test creates temporary loopback databases. It never uses the deployment URI.

```fish
set -l v1 (mktemp -d)
git archive 9b7906b | tar -x -C "$v1"
pnpm --dir "$v1" install --frozen-lockfile --ignore-scripts
pnpm --dir "$v1" --filter @cmd-hub/storage-mongo... run build
env CMD_HUB_V1_MONGO_PACKAGE="$v1/plugins/storage/mongo" pnpm --filter @cmd-hub/storage-mongo exec jest --verbose --silent=false --runInBand src/migrations/__tests__
```

Check the output for the original and upgraded totals and `rollbackMs`. Without `CMD_HUB_V1_MONGO_PACKAGE`, CI still compares both restored databases and exercises v2.0.0. It skips the separate v1 process and timing report. Remove the temporary build when finished and retain any deployment evidence according to the agreed retention policy.
