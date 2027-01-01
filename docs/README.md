# cmd-hub documentation

Operator-facing documentation for the cmd-hub federation framework.

## Quick links

- **[SDK installation and verification](./sdk.md)** — install components, declare a typed command and test packed or published versions.
- **[v2.0.0 release notes](./v2.0.0-release-notes.md)** — compatibility changes, migration requirements and checks before deployment.
- **[Identity and Access design](./superpowers/specs/2026-12-29-identity-and-access-design.md)** — account migration, Telegram web login, and command catalog setup.
- **[Identity migration and rollback](./identity-migration.md)** — rehearse the v1 restore, classify accounts, verify the upgrade and recover after a failed cutover.
- **[Telegram guided flows](./telegram-flows.md)** — configure custom screens, buttons, typed answers, and command launches.
- **[Telegram Workflows implementation report](./telegram-workflows-report.md)** — comparison with the previous Telegram interface, verification, and remaining scope.
- **[CLI reference](./cli.md)** — every `cmd-hub` subcommand (`ca-init`, `node-add`, `node-list`, `node-approve`, `node-remove`) with security notes.
- **[Node deployment walkthrough](./node-deployment.md)** — full end-to-end procedure: build → CA → provision → wire config → run, plus a security model and vulnerability checklist.
- **[Telegram example](../examples/telegram/README.md)** — runnable Telegram example and end-to-end smoke scenario.
- **[Roadmap](./roadmap.md)** — items deferred past v1 (multi-gateway, S3 file backend, external PKI, etc.).

## Reading order for a new operator

1. [Telegram example](../examples/telegram/README.md) — run the local stack in Telegram
2. [`cli.md`](./cli.md) — learn the operator surface
3. [`node-deployment.md`](./node-deployment.md) — production-ready provisioning + security walkthrough

## Reading order for a new contributor

1. [`../AGENTS.md`](../AGENTS.md) — repo layout, build, and run commands
2. [Command and message flow](../packages/core/docs/message-flow.md) — dispatch, service dashboards, Telegram replies, and cleanup
3. [Package coverage](./package-coverage.md) — reproduce the CI reports and review package minimums
4. [`./roadmap.md`](./roadmap.md) — what's deferred and where the seams live
