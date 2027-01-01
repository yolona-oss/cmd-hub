# cmd-hub v2.0.0 — Telegram Workflows and Command Builder

**Status** — The main Telegram workflow is implemented. The [approved overview](2026-11-19-cmd-hub-v2.0.0-overview-design.md#7-telegram-experience) defines the product behavior. The [Telegram flow guide](../../telegram-flows.md) documents the implemented configuration API.

- Implemented in the first increment. Private-chat Home, application-defined screens and inline keyboards, button suggestions with a typed answer on the same step, branching, review and correction through the dispatcher, and dashboard control targeting for concurrent runs.
- The default Tools menu generates forms from the command catalog. Generated forms use valid saved values and defaults, prompt for missing required fields, and offer review, field editing, paginated settings, and a live availability check. The catalog and long choice lists support search and pagination.
- A pasted link opens one form or presents a picker. A batch review lets users fill missing inputs for each tool before agreeing to sequential submission. Generated list fields can opt into a multi-select prompt with a JSON array wire value.
- MongoDB-backed drafts, per-account history and presets, Again and Resend actions, active job panels, profile language selection, and configurable native reply keyboards are implemented. The history and draft value policy uses an explicit argument allowlist.
- Telegram and Web consume the same role-filtered command menu. Configurable labels and sections come from the hub catalog. Generated Telegram forms stage documents in GridFS. The hub resolves scoped references and sends documents to compatible node executors on Invoke.
- Billing quotes, balances, and top-up continuation depend on Billing and Credits. Federation menus and their actions depend on Administration and Operator Tools. Telegram Review supports advisory node preflight. Live client verification remains open. The [implementation report](../../telegram-workflows-report.md) records the release scope and verification.

## Node preflight progress (2027-01-01)

The optional [node RPC](../../../packages/transport/src/grpc/protos/cmd_node.proto) accepts a command name and flat string arguments. It checks supplied leaves with the same validators as Invoke. An empty `invalidPaths` list means those checks passed. Missing values and document contents remain outside this check. Rejected fields use bare one-shot paths or service paths under `args/` and `intercom/`. The response omits raw values and validator messages.

Local gRPC tests verified both command types, authorization, sanitized errors, unsupported peers, timeouts and cancellation. The [node test](../../../packages/node/src/runtime/__tests__/validate-args.test.ts) also verifies that the executor never creates a service or runs a command. Follow the [node rollout guide](../../node-deployment.md#rolling-out-advisory-validation) before enabling callers.

## Telegram Review progress (2027-01-01)

Generated single and batch reviews check access per command, then inspect live providers without advancing round-robin selection. Nodes advertise validator paths in `Command.preflight_fields`. Peers without that metadata are skipped even when they advertise the RPC. The hub intersects those paths with the supplied form fields and the provider schema, excluding documents. Validation remains advisory and uses the original Review actions.

The dispatcher tests cover denied accounts and roles, disabled and incompatible peers, filtered inputs and changed pricing, balance and provider at submission. Guided-flow tests cover English and Russian corrections, stale replies after editing or closing, and a mixed batch with timeout and legacy fallback. The [flow guide](../../telegram-flows.md#advisory-field-checks-on-review) describes rollout and rollback. A live Telegram walkthrough remains open.

## Interaction study

[Open the interactive preview](2026-12-29-telegram-workflows-preview.html) to try five starting points for a sample link checker. It runs locally and simulates a five-second job. Its one command, one preset slot, and single running job keep the example small. Apps define their own tools and execution limits. The preview illustrates interaction order. Telegram controls client typography, layout, and colors.

The primary design question for each screen is what the person can do next. Use a short title naming the task, a line identifying the current input or result, and one obvious primary action. Put technical details, logs, and support IDs behind Details. Show a short error reference when support may be needed. Show units alongside numbers, use text alongside state icons, and keep a long label on its own row. Never depend on a particular button color or on tapping a value inside message text.

| Starting point | First useful screen | Interaction target |
|---|---|---|
| New user with a single available tool | Home shows the tool, a plain-language outcome, and a valid input example | One tap to the first missing field. No catalog navigation. |
| Returning user | Continue draft or View active jobs when relevant, then up to three frequent runs and named presets | One tap to repeat an eligible free run with complete inputs. |
| Pasted link with one matching tool | Review with the link filled in and a named Run button | One tap after the paste when no other fields or confirmation are required. |
| Several matches | Choose a task or select several for a batch | The first selection retains the pasted input. Only explicit submission launches a batch. |
| Validation failure | The failing field with an example and its previous valid value, if available | Correct one value and return directly to Review. |
| Interrupted task | Continue draft shows command name, last edit, and remaining fields | One tap to the next unanswered question or Review. |

These are proposed usability targets for the guided path. A deliberate command tap can run a zero-required-field tool immediately. Pasting arbitrary content or opening an external link always presents an action before execution. Preserve the existing direct-launch semantics of valid typed commands.

## Scope and dependencies

The Telegram workflow builds on [Identity and Access](2026-12-29-identity-and-access-design.md) and can proceed alongside Billing and Credits. Deliver a shared menu model, the Telegram renderer and interaction flow, Builder v2, paste-to-run, run progress, history, and presets. Administration and Operator Tools fills in the Admin and My node menus. Billing, providers, operator onboarding, and federation remain opt-in. A base installation can complete the entire flow for free. Preserve public framework utilities, existing argument decorators, and the typed-command grammar.

| Existing path | Role in Telegram workflows |
|---|---|
| Telegram UI `setupAuth`, command publisher, and callbacks | Retain verified account identity and slash commands. Route new menu and form actions after authentication. |
| Dispatcher `commandsFor`, `checkAccess`, and `executeCompiled` | Read allowed catalog entries and recheck availability and authority at submission. Use the same execution boundary for one-tap, form, preset, batch, and typed runs. |
| `CBDescriptorCompiler`, `ArgTree`, and `CBParser` | Compile from the current hub descriptor, reuse argument values and wire paths, and map node validation errors to a specific field. Replace the interactive builder presentation while preserving parsing and node-side validation. |
| `RemoteCmdInvoker` and `ServiceDashboard` | Expose lifecycle and result events to the UI. Reuse invocation, result delivery, files, cancellation, and intercom. |
| `HistoryRecorder` | Classify guided replies before the current history middleware stores text. Keep only message identifiers needed for cleanup for private form answers. Maintain a separate account-owned run history for ranking, prefill, and reruns. |

## Menu and navigation

Define an adapter-neutral screen model in core with a title, sections, actions, selected state, and optional footer. Actions carry typed intent instead of Telegram markup. Hub command declarations can provide a section and localized display labels. In merge mode, use hub display settings and a generic tool section for remote offerings without configured menu metadata. Display labels and action metadata never grant execution access.

After private-chat signup, `/start` opens Home. The default Home shows frequent tools and user presets, Popular, Tools, Profile, and Help. Optional capabilities contribute Balance & plans, Admin, and My node when both the feature and the account's role permit them. Filter entries against the current catalog and roles. A known offline command can appear disabled with an explanation. The Telegram renderer tracks one active screen per private chat and a per-account navigation stack. It edits the active message by default. Back is available below Home.

### Application-defined Telegram flows

The application can replace the default Telegram Home and define its own screens, guided flows, and keyboard layouts. A developer can build a bot with a branded welcome screen, buttons in a chosen order and row layout, branching questions, intermediate informational screens, and a final confirmation or command launch. The generated catalog menu and builder remain the defaults for applications that supply no flow configuration.

| Configurable surface | Application controls |
|---|---|
| Entry points | Home and the entry screens for application actions or commands. Several entry points may open different flows for the same catalog command. |
| Screens and keyboards | Localized message text, hints, button labels and rows, inline or temporary reply keyboards, and whether to edit the current screen or send a new message. |
| Transitions | Navigate, go back, select an answer, ask for a value, skip an optional step, review, submit, or open a link. Routes can branch on prior answers and return to the same review after an edit. |
| Command mapping | Select a catalog command and map answers or configured values to its declared argument paths. Bot-only questions can control navigation without becoming command arguments. |

Use declarative configuration for fixed steps and routes. Allow typed application hooks for computed screen text, dynamic suggestions, conditional routing, and custom validation. Treat hook output as UI input to validate against the current command contract. Keep existing `ITelegramPlugin` hooks available for apps that need direct Telegraf integration. The framework owns action routing, answer ownership, revisions, and the dispatcher call. Validate configured targets and mappings at setup where their contracts are known, then check access and availability when showing a command and again when submitting it.

Telegram-specific layout lives in the Telegram plugin. The shared screen model carries reusable content and actions for other adapters. Existing CLI and web experiences can continue using their current presentation.

Use the account's saved en/ru preference, initialized from Telegram language when available. Resolve framework text through a translation table. Fall back to the default text for missing application translations. Publish a common slash list and install a private-chat role-specific override on authenticated interaction. Reset obsolete overrides on role changes observed by the bot. Execution always rechecks roles independently of advertised shortcuts.

### Home adapts to the available work

- On the first visit, hide empty personal sections. With several tools, offer a few eligible popular actions, Browse tools, Profile, and Help. Show a paste example only when a configured matcher accepts it. On a small installation, list tools directly and avoid a category with one item. With no available tools, give the current reason and a Refresh action.
- Place active work and a resumable draft within reach from Home. Combine multiple active jobs under one action with a count. Distinguish two runs of the same command by a safe input summary and start time. A finished job never takes focus away from an unrelated form.
- Browse tools groups tasks by purpose. Offer search by localized title, alias, and slash name across accessible sections. Preserve query, page, and selected section when returning from a form. For no matches, show Clear search and Browse all. In explicit mode, an offline tool opens availability details and Refresh. In merge mode, stale history entries offer another tool when a provider disappears.
- History and Presets are reachable from Profile and from personal shortcuts on Home. Users can rename or delete presets, edit a copy without changing the saved version, and clear recent suggestions. Require explicit replacement when a chosen name already exists. Presets survive history deletion.

### Navigation and input ownership

| Action | Behavior |
|---|---|
| Back from a field | Dismiss its temporary keyboard and restore its previous value. Return to the exact screen that opened it. |
| Back from Review | Restore the previous tool list, search, or Home and retain the draft. |
| Menu or plain `/start` | Go Home. Preserve unfinished work and running jobs. |
| Start a different task with an unfinished draft | Offer Continue current draft, Replace draft, and Back. A background run uses a separate immutable copy of its inputs. |
| Cancel editing or discard a draft | Confirm only when user-entered work would be lost. Canceling a field edit restores the last committed value. |
| Stop a job | Only show Stop for a cancellable run. Identify the job and disclose any charge before confirmation. Show Stopping until the executor acknowledges the outcome. |

Only one input prompt owns the next message in a private chat. A reply explicitly associated with an older prompt offers recovery and leaves the current form intact. Give recognized navigation commands priority, then explicit replies to the active prompt, typed commands, unaddressed answers to the active prompt, and finally paste matching. A link entered in a URL field is a field value. Search input is scoped to the current picker. Support explicit replies for literal text that begins with a slash. In groups, keep guided prompts and personal values in private chat and preserve slash commands.

## Builder and input

Represent a form as the canonical command, current descriptor revision, flat typed values, value sources, active prompt, navigation state, and expiration. Build field screens directly from the catalog `ArgTree`. Hub metadata can add localized `label` and `hint` without changing argument names or wire keys. The summary shows editable values, optional settings, Advanced for nested branches, and a single Run action. Absent optional values remain absent. A branch is skippable only when skipping it leaves required arguments satisfied.

- Ask for missing required values first. Use explicit typed or preset values when supplied, then last eligible value, most frequent eligible value, and declared default. The current descriptor must still accept any candidate. Preserve the existing persistent account/session layers when preparing the effective run arguments.
- Choice controls paginate and offer search for more than 12 choices. Multi-select is available for fields whose declared value type can represent a list. Booleans toggle, numbers receive local syntax checks, and text prompts offer recent eligible values when available. Typed responses are deleted after successful capture when Telegram allows it.
- Use chat, location, and contact pickers only for arguments with the corresponding presentation metadata and compatible serialized type. Use a temporary reply keyboard for prompts that require native controls. Remove it when the prompt closes. Accept uploaded files through the configured file capability and bind handles to the owner and run. [Telegram reply keyboard controls](https://core.telegram.org/bots/api#keyboardbutton)
- Commands with zero required arguments run on the first tap when the submission policy requires no confirmation. Commands whose required values are prefilled open on the summary. A partial prefill opens the first missing field. Local validation errors remain inline. A node rejection returns the user to the reported argument path with other valid values intact.
- Use a 30-minute idle timeout. An expired form cannot accept old actions or run as-is. Resume opens a fresh form using eligible saved draft values, then revalidates the descriptor and account before submission.

### Buttons and typed answers

Choose an input mode per prompt. A closed choice accepts only declared values. A text prompt accepts a typed value. A prompt with suggestions offers buttons and accepts a custom typed value on the same step. Show a short hint that both methods are available. An application may add a Type my own button to focus the prompt, but typing directly must also work. Keep button labels separate from the values they submit.

Submit both button and typed input through the same normalization, type checks, and field validation. Suggestions are UI metadata for a field that accepts custom input. Keep existing `ArgTree.choices` constraints in force. An application that needs open input supplies suggestions separately and uses an argument contract that accepts custom values. A valid answer from either method takes the same route. An invalid answer keeps the buttons available and preserves earlier answers. After accepting an answer, invalidate the old prompt so a late tap or message cannot overwrite it.

### Review and correction

Replace the current all-fields introduction in `BuilderMarkuper.intro` with the first question or Review. Display a step count only when the number of remaining questions is known. Each question gets a human-readable label, one concise example, and the relevant choices. Keep optional defaults in a collapsed Settings section. Promote user-modified options to Review. Present each editable value as a labeled button, shorten long values in the button, and show the full safe value in the editor. Distinguish Clear, Use default, and Keep current where they produce different outcomes.

For example, opening a prefilled link check can show the following inline keyboard. The full-width Run action uses a verb that describes the outcome. The action can include a live price when billing is installed.

```text
Check links
https://example.org/docs

[ Edit address                    ]
[ Scope · This page               ]
[ Format · Text                   ]
[ Run check                       ]
[ ‹ Back          ][ Discard draft ]
```

Edits stay local to the draft until submission. Existing saved values follow session-over-module precedence on eligible persistent leaves. Prefer explicit input, the selected preset or draft, saved session and module values, the last or most frequent eligible value, then the declared default. The suggestion layer respects the existing per-leaf persistence contract. A fresh input always wins, including false and zero. Keep the current typed grammar, slash-delimited wire paths, and service slices.

The current tree supports strings, numbers, and booleans. Rich controls need a declared serialization contract. For example, an app can accept a list as a JSON-encoded string through a matching adapter. An ordinary string with choices stays single-select. Reject unsupported widget declarations at registration or use a compatible text fallback. Revalidate choices and file handles on resume. If an updated descriptor invalidates one field, explain the change and retain the other valid answers.

## Express flow, history, and presets

Recognize paste-to-run only when the input is outside an active prompt and is neither a slash command nor an active intercom response. Read optional `accepts: [{ pattern, arg }]` rules from explicit declarations and `commandCatalog.linkInputs` for local or merge-mode commands. Match a whole HTTP(S) URL against an optional exact hostname and path segment prefix. Validate rule syntax and explicit target paths at setup. Resolve late-bound targets against the current descriptor. Show actions for currently eligible matches. Opening a match fills that field and continues through the usual form. Offer a batch when several commands match and show the selected commands before submission. Each child run has its own access check, run identifier, and result. Show success and failure per child.

Store account-owned run summaries and named presets separately from raw Telegram messages. Rank recent repeatable commands for Home and compute Popular from aggregate command counts without showing user inputs. Again and preset actions recompile against the current descriptor. Omit sensitive fields and transient uploads from history, suggestions, and automatically captured presets. Expired and changed inputs are prompted again. Deep links use `run_<cmd>`, `preset_<id>`, and delegated `promo_<code>` handling when the promo capability exists. Enforce ownership before loading a preset. Use hub-resolved short keys for values that exceed the platform's start parameter limit. [Telegram deep links](https://core.telegram.org/bots/features#deep-linking)

## Submission, optional billing, and results

Preflight is advisory. While a summary is open, fetch catalog availability, optional price and eligibility, and optional node dry-run validation if the transport advertises it. Submission rechecks role, node availability, argument contract, and current price. Use a stable submission key across duplicate taps and a single in-flight transition per form revision. Acknowledge the interaction promptly and target 300 ms for visible acceptance on a healthy local path. Mark Accepted after the hub records the submission. Slow node or payment work runs outside the Telegraf update handler.

The Telegram UI consumes an optional billing capability for display, quote, confirmation requirement, and top-up continuation. The billing layer owns plan and limit authorization and credit reservation in the dispatcher execution boundary. When a top-up completes, resume the same intent and obtain a fresh quote and access decision. Avoid automatic submission if the price or command changed. For free installations, omit the balance footer and price decorations. An absent dry-run capability skips advisory node validation while retaining validation on invocation.

Map run events onto Queued, Running, Finishing, and Done, with failed, canceled, and interrupted terminal states. Show the median duration as an ETA only when enough compatible runs have finished. Edit the existing progress screen through the per-chat queue. Deliver results as separate messages so Telegram can notify the user. Result actions include Again, Save as preset, and Menu where applicable. Keep terminal state independent of render and delivery failures. A retry or failed edit must never start another run.

### Running tasks and delivery

Use the editable screen for the foreground task. Its compact view shows the tool, a safe description of the input, the current stage, and progress when the executor reports a meaningful total. For a fast task, skip intermediate edits and deliver the result immediately. For a long task, offer Menu and Details and explicitly tell the user that completion will arrive in chat. When the user leaves this screen, background events update run state. Only the currently viewed job can edit its progress screen.

Route each control to one immutable run ID. The dispatcher tracks each remote dashboard independently, even when two runs use the same command. Telegram matches a dashboard control to the active message owned by the account. Controls from a completed run can never pause or stop a later one. Keep result actions valid independently of the current menu revision until their source expires.

Results lead with the useful outcome. For a file, use the delivered document and its caption as the result when possible. Keep Again, Change settings, Save preset, and Menu close to the output. Reruns recheck all current inputs and costs. Failed delivery of a completed result offers Resend when the output still exists. A failed computation offers Retry when safe. If the outcome is uncertain, show Check status to avoid duplicating work.

## Telegram delivery and recovery

Bind callback IDs to the account, chat, screen message, action, and revision, with only a short opaque reference in Telegram. Acknowledge stale callbacks with an explanation and render the current screen if needed. Use a per-chat edit queue that coalesces intermediate progress updates and honors retry delays from Telegram. An unavailable screen message can be replaced once with a new one. On an applicable Telegram 403, mark the chat unreachable for automated delivery and clear that state on a new authenticated interaction. Never persist raw callback or input payloads in operational logs. [Telegram callback buttons and response parameters](https://core.telegram.org/bots/api#inlinekeyboardbutton)

## Acceptance

- Render EN/RU snapshots for Home, Tools, Profile, missing and prefilled fields, summary, progress, completion, and recoverable errors using a fake Telegram API.
- Verify typed arguments and persistent/session argument precedence alongside the interactive widgets. Exercise nested optional branches, validation refocus, native picker inputs, and expired file handles.
- Exercise stale callbacks, concurrent Run taps, a role change after opening a form, node disconnect before Run, and expiry followed by Resume. A stale action or retry cannot duplicate execution or expose another account's draft, preset, or result.
- Complete a free launch from Home, pasted input, preset, and slash command without billing or federation. Cover mixed batch results and mock insufficient balance, changed quotes, and top-up continuation without implementing a ledger.
- Test rate-limit handling and edit coalescing, a deleted screen's replacement, unreachable chat behavior, and preservation of completion when Telegram result delivery fails.
- Walk the six starting points above on a narrow phone layout with long English and Russian labels. Count interactions to first useful action, avoid duplicate prompts, and verify that no empty or unavailable action leads to a dead end.
- Open two runs of the same command and a new form. Pause one run, complete the other, and verify that only the targeted run changes and the form stays editable. Replaying a stale control must have no side effects.
- Return to a filtered tools list, switch language, enter a link as a field value, and resume after the descriptor changes. Preserve unaffected answers, search context, and the user's selected language.
- Register a custom Home and a branching flow using application-defined labels and button rows. Run both branches against the same dispatcher command. Verify a mixed prompt with a suggestion tap and with a typed custom value. Confirm that invalid input preserves the prompt and previous answers, closed choices still reject out-of-list values, and stale taps cannot change an accepted answer.

## Open choices

| Topic | Draft proposal |
|---|---|
| Where the guided flow runs | Launch Home, forms, and presets in private chats. Keep current slash command behavior in groups. |
| Draft retention | Retain one resumable draft per account and UI for 24 hours after the idle timeout. Store only non-sensitive restorable values. |
| History defaults | Keep 30 days of run summaries and a rolling ranking window. Let apps configure retention and eligible values. |
| Batch execution | Run selected commands sequentially by default. Allow later concurrency through hub execution limits. |
| Rollout | Land the free path first with a fake billing capability in tests. Follow with rich input, express flow, and history. Integrate billing when its runtime capability is available. |

## Implementation update, 2027-01-01

The Telegram adapter delegates default screens, form preparation, guided command execution and file delivery to separate modules. Draft restoration and history recording share the field allowlist and exclude temporary documents. The flow still owns chat serialization, navigation and stale callback rejection. Batch review resolves a quote before building text and buttons, then checks it again at confirmation. Result actions and native pickers have their own modules.

The dashboard registry tracks services and concurrent runs by principal. Cleanup preserves a replacement registered while the previous panel is being destroyed. Regression tests also cover owner checks and current command access on file retries.
