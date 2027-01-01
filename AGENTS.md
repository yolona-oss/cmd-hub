# AGENTS.md

Write all repository Markdown files in English.

## Resume v2.0.0 work

- Inspect Git status and recent commits before choosing the next step. Existing work may be uncommitted. Preserve it and continue from the first incomplete step.
- Use section 10 of the [approved v2.0.0 overview](docs/superpowers/specs/2026-11-19-cmd-hub-v2.0.0-overview-design.md) for workstream order. [The infrastructure backlog](docs/roadmap.md) tracks separate work. Use descriptive workstream names in docs and staging presets.
- Security and Reliability Fixes are complete on the baseline through `9b7906b`. Old plan checkboxes may still be unchecked.
- The [overnight prompt](docs/superpowers/plans/2026-12-31-overnight-implementation-prompt.md) carries the implementation handoff for a fresh CLI session. Use the confirmed [Billing and Credits](docs/superpowers/specs/2026-12-30-billing-and-credits-design.md) and [Administration and Operator Tools](docs/superpowers/specs/2026-12-30-administration-and-operator-tools-design.md) decisions. Record verified progress and open decisions in the relevant spec so a later session can resume from disk.

## Commands

The user uses Fish. Write commands and command sequences intended for direct copy-paste into the user's terminal in Fish syntax. Shell scripts follow their declared interpreter.

Use pnpm 10.33.0 as pinned in `package.json`. Run these commands from the repository root.

| Task | Command |
|---|---|
| Install workspace dependencies | `pnpm install --frozen-lockfile` |
| Build all workspaces | `pnpm run build` |
| Run one Jest suite | `pnpm --filter @cmd-hub/ui-telegram exec jest --runInBand src/__tests__/guided-flow.test.ts` |
| Run workspace tests and dependency checks | `pnpm run test` |
| Check workspace dependency declarations | `pnpm run check:deps` |
| Build Telegram staging with dependencies | `pnpm --filter @cmd-hub/telegram-example... run build` |
| Run the Telegram staging smoke test | `pnpm --filter @cmd-hub/telegram-example run smoke` |

Jest configuration is per workspace. Shared mocks for ESM dependencies such as Chalk live under `packages/common/src/__mocks__/`. Integration tests and staging smoke tests can need permission to open local ports for MongoDB and gRPC. MongoDB tests can also need a binary download on a cold machine. Live staging setup, credentials, and suite configuration are documented in the [staging README](examples/telegram/README.md).

For implementation work, use focused checks during development and run the applicable workspace checks before handoff. Report what passed and what remains unverified.

## Project map

| Path | Responsibility |
|---|---|
| `packages/common` | Shared command contracts, capability registry, lifecycle, and utilities |
| `packages/core` | Hub, command catalog, access policy, dispatcher, builders, dashboards, and remote invocation |
| `packages/transport` | gRPC bindings, node registry, manifest aggregation, command pool, and file transport |
| `packages/node` | Node app, registration client, invocation server, and command executor |
| `packages/cli` | Operator CLI for certificate and node provisioning |
| `plugins/storage/mongo` | MongoDB repositories and GridFS |
| `plugins/ui` | CLI, Telegram, and web adapters |
| `examples/telegram` | Telegram starter, local hub and node, and smoke scenarios |

Import across workspace boundaries through package names such as `@cmd-hub/common`. Avoid TypeScript path aliases and deep relative imports across packages. Preserve public utilities, including `OPQBuilder` and `Sequalizer`. Keep application-specific behavior in applications or optional plugins. Billing and federation are opt-in.

## Hub, node, and access boundaries

- A node registers with one hub. The hub owns its command catalog, with explicit declarations or merge mode. Node manifests advertise execution capabilities. The dispatcher checks access and live provider eligibility before invocation. See [Identity and Access](docs/superpowers/specs/2026-12-29-identity-and-access-design.md).
- Resolve roles and account status through the shared access policy. Telegram and web share the Telegram-backed account identity. The in-process CLI uses its trusted local principal. Keep account records and billing decisions on the hub side. The hub-seeded session blob is planned under Node Federation.
- Production hub-to-node and node-to-hub communication uses mTLS. Reserve `insecure: true` for local development and tests. See [node deployment](docs/node-deployment.md) and the [provisioning CLI reference](docs/cli.md).
- Publish and consume typed `CapabilityKey<V>` values. UI federation requirements use `federationRequires.{essential,supported}`. Middleware runs in phase order: Infrastructure, Storage, Transport, BeforeServices, Services, UI. `CmdNodeApp` builds its manifest at BeforeServices after earlier capabilities are available.
- Configuration schemas are merged from middleware and UI contributors. Follow the existing dotted namespaces such as `storage.*` and `hub.*`. Account-scoped service settings use `MongoServiceStore`.
- Edit gRPC schemas under `packages/transport/src/grpc/protos/` and regenerate bindings with the transport workspace's `gen-proto` script.

## Command and Telegram conventions

- `@CmdArg` metadata becomes an `ArgTree` consumed by builders and transport. Wire paths use slash delimiters. Services use the `args/` and `intercom/` prefixes. One-shots use bare paths. Node-side `unflattenArgs` reconstructs typed inputs before validation. Keep wire-safe choices declarative.
- `persistent: true` opts a field into layered account and session storage and exposes it through `/sargs`. Telegram draft, history, and preset retention uses its own explicit field allowlist. Keep temporary document references out of saved inputs.
- Keep guided forms and typed commands on the normal dispatcher entry points. See the [Telegram guided-flow guide](docs/telegram-flows.md) for field and workflow configuration.
- In Telegram, `dispatchAsync` acknowledges slow callbacks before running work. Handle detached errors through its reply path. Keep command text and callback payloads out of error logs.
- When opening a guided screen from a result or returning to a screen that has scrolled away, bring the screen to the end of the chat. Preserve result messages and their actions. Edit in place for interactions on the current screen.

See the [documentation index](docs/README.md) for operator and contributor guides.
