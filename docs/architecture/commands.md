# Commands, arguments and service state

[Documentation](../README.md) · [First command](../sdk.md#write-a-command) · [Command and message flow](message-flow.md)

Choose a one-shot for a single request such as greeting a user. Choose a service when users need to interact with a running task or pick up saved state on a later run. The [starter node](../../examples/sales-report/src/node/commands.ts) registers both kinds with the same application.

| | [Greeting](../../examples/sales-report/src/node/starter/greet.ts) | [Counter](../../examples/sales-report/src/node/starter/counter.ts) |
| --- | --- | --- |
| Declaration | `CmdOneShot(...)` | `@CmdService(...)` on a `BaseCommandService` subclass |
| Entry point | `invokable(ctx)` | `runWrapper()` |
| Argument example | `name` | `args/steps` |
| Result | A message from `ctx.emit` | Progress, controls and a saved count |

## Define the input contract

Decorate fields with `@CmdArg`. For example, the greeting declares a required name and a style with two choices. The hub uses that metadata to offer buttons. The command still works with typed arguments.

```text
/greet name=Ada style=Formal
```

The starter replies `Good day, Ada.` Its optional style field extends the simpler [SDK tutorial](../sdk.md#write-a-command).

- Use a description that explains what to enter. Put fixed choices and defaults in the declaration so adapters can present them.
- Use slash-separated wire paths for nested values. A one-shot uses bare paths. Services prefix argument fields with `args/` and control fields with `intercom/`.
- Keep custom validators synchronous and free of side effects. Functions stay on the node. [Advisory field checks](../telegram-flows.md#advisory-field-checks-on-review) can run repeatedly before submission.
- Register each command once with `node.useCommand(...)` before initialization. In explicit mode, check the [hub declaration](access.md#choose-a-catalog-mode) whenever you change a field or switch command kinds.

## Follow the counter through two runs

1. Open `/counter` in the [sales demo](../../examples/sales-report/README.md#starter-commands). Select three steps. The handler reads `this.data.args.steps` and starts from `this.data.state.count` or zero.
2. On each step the service awaits `this.setState({ count: ++count })` and emits progress. The hub updates the run panel. Pause and Resume reach `receiveMsg` on the running instance.
3. Choose Saved count to inspect progress. Stop interrupts the pending delay through `terminateWrapper()`. A later run loads the saved count for the selected session.
4. Start a second run with the same account and session. A completed first run from zero should resume at three. A different account has its own count.

## Choose what to retain

| Goal | Mechanism | Starter example |
| --- | --- | --- |
| Offer a default when nothing was supplied | `@CmdArg({ default: ... })` | Greeting style starts as `Casual` |
| Expose a setting through `/sargs` | `persistent: true` on an eligible field | Account and session layers store settings |
| Reuse selected form answers | [Telegram draft allowlist](../telegram-flows.md#drafts-history-and-presets) | `counter` saves `args/steps` |
| Resume service state on a different worker | [Hub-managed sessions](../operations/federation.md#share-service-state) | `counter` shares `state.count` |

The [demo configuration](../../examples/sales-report/config.example.json) configures the last two independently. Keeping the step count in a form does not persist the running total. Keep credentials and temporary document references out of saved answers.
