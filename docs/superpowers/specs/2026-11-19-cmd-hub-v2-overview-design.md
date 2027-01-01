# cmd-hub v2 — overview design

Status: approved in brainstorming on 2026-11-19. This is the umbrella spec; each project below gets its own detailed spec → plan → implementation cycle.

## 1. Goal

Turn cmd-hub from an invite-only command framework into a framework for **paid, federated Telegram bots**:

- end users get a fast, friendly Telegram experience (express flow, presets, paste-to-run);
- access is paid: subscriptions, usage limits, credit purchases, promocodes — no invites;
- the project owner (master) administers everything from Telegram menus;
- third-party operators run nodes and are paid a share of revenue by work served.

cmd-hub stays a **framework**: billing, payment providers and federation are opt-in plugins. A hub without them behaves like today, with every command free.

## 2. Decisions

| Topic | Decision |
|---|---|
| Framework vs product | Framework; new features are opt-in plugins |
| Web UI login | Telegram only (Login Widget or `/login` one-time link); no passwords |
| Master (full admin) | Telegram IDs in `config.json` (`access.masterTelegramIds`), computed per request, never stored |
| Operators | Run nodes; see only their own node and earnings |
| Operator onboarding | Master provisions via CLI **and** users can apply via bot (toggle) |
| Command set | Hub-defined catalog; nodes may serve only catalog commands |
| Billing unit | Internal ledger of compute units, never shown as "compute units"; display name configurable per app (name, emoji, translations), default "credits" |
| Command price | Fixed credits per command; 0 = free |
| Plans | Fully configurable (see §5) |
| Failed runs | User pays only for results; node crash/timeout/disconnect/validation failure → full refund, node earns nothing; user cancel after start → charged, overridable per command |
| Spend order | Plan credits first (soonest expiry first), then other lots; bought credits never expire by default, expiry configurable |
| Operator revenue | Pool = `operatorShare%` of period revenue, split by credits served per node |
| Payouts | Master-approved statements by default; optional auto crypto payout per operator with a per-payout cap |
| Node data | Hub owns all user data; nodes receive a per-run session blob; node DB holds operator-side state only |
| Admin/operator panels | Telegram menus only (no web admin panel) |
| Config storage | `config.json`: bootstrap + secrets. DB: business data (plans, prices, promocodes), edited live in the admin menus, audit-logged. Code: default prices via `@CmdCommand({ price })` |
| Payment providers | Telegram Stars, YooKassa (card, SBP, QR), crypto |

## 3. Roles

- **master** — whoever's Telegram ID is in `access.masterTelegramIds`. Full control of hub, nodes, plans, prices, promocodes, payouts. Their own node is a regular node; they keep the non-operator share of revenue plus their node's share of the pool.
- **operator** — linked to one or more nodes via an operator record (federation plugin). Can view and manage only their own nodes, earnings and payout settings.
- **user** — everyone else. Signs up automatically on first `/start`.

## 4. Architecture and packages

### Existing packages

- **`@cmd-hub/common`** — `Role` type; `@CmdCommand` gains `price`, `roles`, `menu`, `accepts`, `retryable`; `@CmdArg` gains `label` and `hint`; unit display-name types. Exported utils (`OPQBuilder`, `Sequalizer`, …) stay — they are public API.
- **`@cmd-hub/core`** — identity (accounts + linked identities), role resolution, command catalog, access handler in the dispatcher chain, UI-agnostic menu model, builder v2, session blobs for remote runs. Invite system removed.
- **`@cmd-hub/transport` / `@cmd-hub/node`** — security fixes from the review; nodes stop using shared Mongo and receive session blobs.
- **`@cmd-hub/ui-telegram`** — renderer for the menu model, builder v2 and express flow.
- **`@cmd-hub/ui-web`** — Telegram login only; server-side sessions.
- **`@cmd-hub/storage-mongo`** — new repos for accounts, ledger, plans, orders, operators; requires a replica set for transactions.

### New plugins

- **`@cmd-hub/billing`** — ledger, plans, subscriptions, promocodes, orders, `PaymentProvider` interface, billing admin commands.
- **`@cmd-hub/pay-stars`**, **`@cmd-hub/pay-yookassa`**, **`@cmd-hub/pay-crypto`** — provider implementations.
- **`@cmd-hub/federation`** — operators, applications, revenue pool, statements, auto-payouts, `/mynode`. Depends on billing.

Unchanged: hub/node bootstrap pattern, middleware phases, capability registry, `ArgTree` model and node-side validation.

## 5. Identity, access, billing

### Identity

`ManagerRecord` stays as the account type, gains `identities: [{ kind: 'telegram', externalId }]`, `status: 'active' | 'banned'`, `locale`. **Breaking:** `passwordHash` and `isAdmin` are removed. A one-time migration converts managers and drops invitation links and password hashes.

Web login: verify the Telegram Login Widget hash with the bot token (reject `auth_date` older than 24 h), or `/login` → single-use link valid 5 minutes. Sessions are stored server-side.

### Access handler

Runs before invocation; first failure stops with a friendly message:

1. account banned?
2. caller's role in the command's `roles`?
3. command in catalog and served by ≥ 1 ACTIVE node?
4. plan includes the command? (free commands skip 4–6)
5. concurrency and run caps
6. reserve credits

### Ledger

- Grants create **lots** `{source: plan|purchase|promo|admin, amount, remaining, expiresAt?}`.
- Every movement is an append-only entry with an idempotency key; balances are a cached sum updated in the same Mongo transaction. Corrections are reversal entries, never deletes. Balance can never go negative.
- Run lifecycle: reserve (hold) → success: capture and credit the serving node → failure: release. A sweeper releases holds older than the command's maximum run time.

### Plans

Configurable: period (day/week/month/year/custom days), price per currency, auto-renew, credit allowance, rollover (none/full/capped), run caps (per hour/day), unlocked commands, max concurrent runs, queue priority, trial (days or credits), free tier. Editing creates a new **version**; subscribers keep theirs until renewal. Upgrades prorate; downgrades apply at renewal.

### Credit purchases

Exact amounts at a master-set price per currency, optional volume tiers, configurable minimum per provider. Preset buttons plus free input. Optional auto top-up with a saved YooKassa card.

### Orders and providers

Order `{kind: subscription|credits, amount, currency, provider, status, providerRef}`; fulfilled exactly once via idempotency keys. `PaymentProvider`: `createPayment`, `handleConfirmation`, optional `refund`, capability flags.

- Stars: Telegram invoices; auto-renew via Telegram subscriptions (30-day period only).
- YooKassa: card, SBP, QR; confirmations verified by re-fetching the payment from the API; auto-renew via saved payment method (must be enabled for the shop).
- Crypto: no auto-renew; renewal reminders instead.

### Promocodes

Effects: grant credits, % or fixed discount, plan days. Limits: total uses, per-user uses, validity window, applicable plans. Deep link `?start=promo_<code>`.

## 6. Federation

- Operator record: account, node IDs, payout method and details, auto-payout `{enabled, cap}`.
- Onboarding: `npx cmd-hub node-add <name> --operator <telegramId>`, or `/become_operator` application → master approves in Telegram → credentials delivered. `federation.applicationsOpen` toggles applications.
- A node receives a command only if it is in the catalog, in the node's manifest, allowed for that node by the master, and the node is ACTIVE.
- Period close: revenue (fulfilled orders − refunds − provider fees) × `operatorShare%` = pool; node share = its credits served ÷ total credits served. Runs served to the operator's own account do not count. The master enters exchange rates into one settlement currency (default USDT).
- Statements: drafted per operator per period → master approves → paid manually with a reference, or automatically via the crypto provider's transfer API when auto-payout is enabled and the amount is under the cap. Balances under the minimum payout carry over.

## 7. Telegram experience

### Navigation

`/start` → main menu: your usuals (top 3–5 frequent runs and presets, one-tap re-run), Popular, 🧰 Tools (catalog by section, prices on buttons), 💎 Balance & plans, 👤 Profile, ❓ Help, 🛠 Admin (master), 🖥 My node (operators). One screen message edited in place, per-user navigation stack, ◀ Back everywhere. Slash commands remain; command lists registered per role scope. Menu placement declared via `@CmdCommand({ menu })`; menu model lives in core, Telegram renders it richly, CLI/web render it simply. Languages: ru, en; from Telegram `language_code`, changeable in Profile.

### Builder v2 (replaces the current builder UI; the typed-command grammar stays)

- Screen layout: bold title, body, footer `💎 balance · plan until date`; long details in an expandable blockquote. Options in 2–3 columns, primary action full-width at the bottom, ◀ Back bottom-left.
- Typed answers are deleted after reading. Text prompts use Telegram's input-field placeholder; recent values as a one-time reply keyboard.
- Widgets by type: choices → buttons (paginated, multi-select for lists, 🔍 inline search above 12 options); boolean → toggle; number → validated input; text → prompt; file → upload; native pickers for chat/location/contact.
- Default / last value as buttons; optional fields get Skip; nested branches become optional sub-forms ("⚙️ Advanced").
- Flow: ask only required fields with no prefill (prefill = last value → most frequent → default), then the summary (tap any value to edit; optional settings; `▶ Run · 50 💎`). If everything is prefilled, open directly on the summary. Commands without required args run on the first tap.
- Short balance → `💎 Top up N to run` buys the exact missing amount and resumes. Runs above a configurable cost need a second tap.
- Validation errors reopen that field with the error; quick feedback via callback toasts.

### Express flow

- Paste-to-run: commands declare `accepts: [{ pattern, arg }]`; pasted text gets matching action buttons; several matches offer a batch run.
- Instant "✓ Accepted" (target ≤ 300 ms); tracked stages Queued → Running (progress) → Finishing → Done; ETA from the command's median run time.
- While the summary is open, the hub picks a node, checks balance/plan/limits and asks the node to dry-run validate (if supported).
- Results arrive as a new message (so it notifies) with 🔁 Again, ⭐ Save as preset, ◀ Menu; the screen collapses to a summary line.
- Presets and run history; deep links `?start=run_<cmd>`, `?start=preset_<id>`, `?start=promo_<code>`.
- Robustness: stale-button detection, double-tap guard (⏳), per-chat edit queue within rate limits, 30-minute form expiry with Resume.

### Admin and operator menus

Built as role-gated commands running through builder v2.

- Admin: Users (search, view, grant/revoke credits, ban), Plans (wizard, archive), Prices, Promocodes, Nodes & operators (applications, command restrictions, disable), Payouts (close period, rates, approve), Stats (revenue, active subscriptions, credits served), Settings (unit name, applications toggle).
- Operator (`/mynode`): status, credits served, earnings, payouts, payout settings.

## 8. Error handling

- Stuck pending orders are reconciled against provider APIs on a schedule.
- Nightly ledger reconciliation (cached balance vs. sum of entries) alerts the master on mismatch.
- Node failure mid-run: `retryable` commands retry once on another node; otherwise refund and offer 🔁 Try again.
- Hub restart: in-flight runs marked interrupted and refunded; stale holds released.
- Telegram: honor `429 retry_after`; `403` marks the account unreachable.
- Users see friendly messages with a short error code that maps to full details in logs.
- Every admin action is audit-logged (who, what, when, old → new).

## 9. Testing

- Unit: ledger invariants (never negative, entries sum to balance, idempotent retries), spend order, proration, payout split incl. anti-farming, promocode limits.
- Integration: mongodb-memory-server in replica-set mode; fake `PaymentProvider`s; replayed provider confirmations.
- Telegram: snapshot tests of each screen's text and keyboard against a fake Telegram API.
- End-to-end: extend the golden hub + node loopback test — buy credits → run → charge → node credit → close period → statement.
- A regression test for every security finding from the 2026-11-18 review.

## 10. Workstreams and dependencies

| Workstream | Depends on | Scope |
|---|---|---|
| Security and Reliability Fixes | — | gRPC/node auth (heartbeat, write grants, nodeId/manifest mismatch, PENDING routing), hub → node TLS, dropped `replace` arg in `cmd-hub-app.ts`, stale heartbeat detaching new registrations, node reconnect, `stopAllServices` hang, duplicate command names, session-log flush, arg defaults, `CmdArg` metadata leak, `=` splitting, upload grant TTL, dependency cleanup. Excludes web login, Telegram auth gate and invites (covered by Identity and Access). |
| Identity and Access | Security and Reliability Fixes | Accounts, roles, Telegram-only web login, access handler, catalog, invite removal, migration |
| Billing and Credits | Identity and Access | Ledger, plans, purchases, promocodes, providers |
| Telegram Workflows | Identity and Access | Menu model, builder v2, express flow; can run alongside Billing and Credits |
| Administration and Operator Tools | Billing and Credits, Telegram Workflows | Role-gated commands on builder v2 |
| Node Federation | Billing and Credits, Administration and Operator Tools | Operators, session blobs, revenue pool, payouts |

## 11. Out of scope

- An on-chain token (credits are an internal ledger only).
- A web admin panel and Telegram Mini Apps.
- Languages beyond ru/en in the first release.

## 12. Settlement decisions

- The shared crypto provider interface is available. The [Billing and Credits design](2026-12-30-billing-and-credits-design.md) leaves production provider integration to the application.
- Operator settlements default to a 30% share of net period revenue, monthly closing, and a 1,000 RUB minimum. Currency, share, closing interval, minimum, and the period rates are configurable. See the [Node Federation design](2026-12-31-node-federation-design.md).
- Hosting and deployment work follows the separate [infrastructure backlog](../../roadmap.md).

## Stabilization verification, 2027-01-01

The workspace build and all 562 tests passed with dependency checks. The local Telegram smoke suite passed file transport, basic routing, Report Bot, billing, operator administration and federation. These checks used simulated payment and payout providers. Live provider integration remains unverified.

The [billing update](2026-12-30-billing-and-credits-design.md#renewal-recovery-and-refunds-2027-01-01) covers checkout recovery, access after refund approval and deployment limits. See the [operator update](2026-12-30-administration-and-operator-tools-design.md#statement-review-and-command-registration-2027-01-01) for historical statement approval and the [Telegram update](2026-12-29-telegram-workflows-design.md#implementation-update-2027-01-01) for guided forms and delivery. Web session state now lives in `web-sessions.ts`. Remote provider selection and session preparation remain separate from stream cleanup, and the dashboard decoder lives in `dashboard/proto-to-dashboard-event.ts`.

## SDK packaging verification, 2027-01-01

The [SDK guide](../../sdk.md) and [release notes](../../v2-release-notes.md) describe seven local candidate packages based on `dev` at `4e9dc92`. Both CLI packages and the private Telegram example remain outside the release. The proposed version is `2.0.0-rc.1` under `next`.

- The first inventory found obsolete invitation and callback modules left by incremental builds. The verifier now rebuilds cleanly and compares archive entries with tracked sources. Packed dependencies resolve to exact candidate versions. The web page, generated gRPC bindings and public declarations were present.
- Node 24.24.0 and pnpm 10.33.0 installed the archives outside the workspace with hoisting disabled. Strict TypeScript compilation and the local Telegram release scenario passed with a hub, node and temporary MongoDB replica set. A separate consumer compiled and loaded the guide's command with TypeScript 5.9.3 and Node 24 declarations.
- Six deliberately damaged web archives were rejected for missing types, a missing browser page, a missing entry point, an extra environment file, a private key marker or an inconsistent internal version. A temporary loopback registry served all seven local archives to exercise the published consumer path without overrides.
- The workspace build, 638 tests, package coverage thresholds, dependency checks and all nine local smoke checks passed. There was no live Telegram or payment test in this step.

## SDK documentation candidate, 2027-01-01

[Release PR #14](https://github.com/yolona-oss/cmd-hub/pull/14) shipped as `2.0.0-rc.1` on npm. The isolated published consumer passed. npm assigned both `latest` and `next` to that first release and rejected removal of `latest`. Six packages lacked a README. [PR #15](https://github.com/yolona-oss/cmd-hub/pull/15) added the missing guides, expanded the core example and made READMEs mandatory in the archive check.

The `2.0.0-rc.2` candidate builds on `dev` at `e56a03e`. The workspace build, 638 tests, coverage thresholds, dependency checks and nine local smoke checks passed. The seven archives passed the isolated consumer check and offline npm publication dry runs. Comparing their contents with the npm-verified first release found only README and version changes. The Fish installation example also passed against the published `next` packages. Telegram and payment checks used local simulations.

After review and separate publication approval, verify the published candidate in a clean consumer and check both distribution tags for each package. Stable promotion remains a separate decision.

## SDK v2.0.0 release preparation, 2027-01-02

[Release PR #17](https://github.com/yolona-oss/cmd-hub/pull/17) shipped as `2.0.0-rc.2`. The published consumer passed and both npm tags subsequently pointed to that candidate on all seven packages.

The seven local `2.0.0` archives differ from the published candidate only in version references, publication tags and README instructions. The workspace build, 638 tests, coverage thresholds, dependency checks and nine simulated smoke scenarios passed. All seven npm dry runs, README examples, the isolated SDK consumer and the Fish installation from a temporary local registry passed.

The maintainer waived live checks for SDK publication. The [release notes](../../v2-release-notes.md) retain the limits of Telegram, payment and migration testing. Public npm verification of `2.0.0` remains pending release review and publication approval.
