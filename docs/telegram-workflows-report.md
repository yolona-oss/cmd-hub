# Telegram Workflows implementation report

This report compares the current Telegram workflow with the repository baseline at `9b7906b`. Account migration and Telegram web login are covered separately in [Identity and Access](superpowers/specs/2026-12-29-identity-and-access-design.md).

## Before and after

| Area | Baseline | Telegram Workflows |
|---|---|---|
| Entry point | `/start` sent a greeting. Users discovered tools through slash commands and help. | `/start` and `/menu` open Home. Private-chat help and autocomplete list `/menu`. Tools supports search and pagination. Home can show recent commands, popular commands, active jobs, and a resumable draft. |
| Application customization | Plugins could install Telegraf middleware and handlers. | `useFlow()` configures screen text, keyboard rows, branching, suggestions, typed answers, and command submission. The Telegraf hooks are still available. |
| Builder | The introductory screen listed all arguments. Users navigated the argument tree directly. | Generated forms ask for missing required fields, prefill eligible values, and show a review with field-level editing. Field prompts distinguish the parameter name, its description, and the next action. A rejected argument opens at its field. Large fixed-choice lists support search, and configured list fields support multiple selections. |
| Pasted links | Users supplied command names or entered a URL into an existing builder. | Hub-owned rules determine eligible commands. A single match opens the form, and several matches open a picker. A batch offers individual form edits followed by one review and sequential submission. Results and per-command actions share one summary for typical batches. |
| Drafts | Builder sessions lived in the hub process. | MongoDB restores a generated draft across restarts. Saved fields are opt-in, and restoration validates values against the current contract. |
| Repeat workflow | Operators could reuse service session configuration. | Guided history offers Again. Users can create, rename, replace, and delete named presets. Clearing history preserves presets. |
| Running jobs | Panels led with a session ID and logs. A callback could reach multiple dashboards. | Telegram shows a compact per-run panel with expandable details. Controls are scoped to one active panel. An interrupted stream is distinct from a confirmed success. |
| Result delivery | Delivery used command replies and output files. | Again and Save preset appear with the result. Result actions open fresh screens at the end of the chat. Resend retries the output or file delivery. Run history is recorded separately from Telegram delivery. |
| Catalog metadata | Each adapter consumed a flat command list. | Telegram sections and Web autocomplete share menu labels and sections from the hub catalog. Telegram searches names, labels, descriptions, and personal aliases. |
| Input documents | Applications implemented their own document handlers. | Generated Telegram forms stage documents in GridFS. Hub-local commands can open scoped references. A compatible node receives only the declared attachments for its invocation. A confirmed completion releases the staged input. Abandoned and retryable inputs expire after 30 minutes. Presets omit documents. |
| Test environment | Telegram behavior was exercised through the application or package tests. | A reusable staging launcher runs a hub, node, and dedicated MongoDB. Suites can provide their own commands, catalog, and bot workflow. |

## Storage and compatibility

MongoDB creates account-and-bot-scoped draft and activity collections when the middleware initializes. Drafts expire after 24 hours plus the 30-minute idle window. Guided run history expires after 30 days. Presets have independent retention. Use the `telegram.draftFields` allowlist only for values suitable for storing between sessions.

Plain slash commands still use the existing typed command route. The guided flow only handles private chats. Billing and federation remain opt-in. See the [Telegram setup guide](telegram-flows.md) for examples.

## Remaining scope

- Optional costs, plans, balance prompts, and top-up continuation need the Billing and Credits capability. Admin and My node actions belong to Administration and Operator Tools.
- Active controls and result button tokens are process-local. Persisted runs and presets can be reopened from Home after a restart. Background progress updates edit the existing panel. Opening a job from Active Jobs brings its panel to the end of the chat.

## Local release verification

**No live Telegram bot or client was tested for this release walkthrough.** On 2027-01-01, the maintainer selected local verification only. The tested code is `97ccfdb`. Telegram updates, downloads and Bot API calls were simulated. The smoke scenarios used a local hub, node, gRPC and temporary MongoDB. See the [reproduction checklist](../examples/telegram/README.md#local-telegram-release-checklist).

| Local exercise | Expected | Observed |
| --- | --- | --- |
| English and Russian generated forms | Show the localized file review and release the staged document after execution | Both locales accepted the attachment and cleaned it up once. A separate GridFS smoke delivered all 18 bytes to the node. |
| Batch correction and duplicate confirmation | Discard an edit, accept the correction and run each command once | Both locales produced one summary, retained the preset and reopened the original draft. |
| Draft recovery | Keep only allowed answers and isolate drafts by account and bot | A new flow restored the allowed answer. A separate storage test disconnected MongoDB and reopened the draft with a fresh repository. |
| Typed commands and concurrent jobs | Dispatch named arguments and isolate each account's saved count | The dispatcher greeted Ada and Анна. Both concurrent counters saved three steps. |
| Master pagination | Preserve rows across pages and handle an invalid page | All ten probe commands appeared once across two pages. Page 999 returned the first page. |
| Forbidden actions | Deny a regular tester access to availability and ban preparation | Neither command succeeded. No report or confirmation appeared and the target remained active. |

Client rendering, real update delivery, live file transfers, panel behavior on devices and a full bot process restart remain unverified. Earlier observations below refer to previous work.

## Earlier verification

Live staging feedback covered document execution, batch editing and results, active job controls, generated field prompts, and opening saved presets. The [staging checklist](../examples/telegram/README.md#staging-checks) documents the Telegram scenarios.

Local tests cover [advisory field checks](telegram-flows.md#advisory-field-checks-on-review) in English and Russian, stale replies, mixed batch responses and changed access, pricing, balance and providers. Live client verification of these checks remains open.

The standalone smoke test verified node registration and remote execution over gRPC with a document read from GridFS. This test runs without Telegram.

The final workspace build passed. The full test command passed 491 tests, including 31 in the Telegram plugin, and completed the dependency check.
