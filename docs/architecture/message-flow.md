# Command and message flow

[Documentation](../README.md) · [Architecture](README.md)

## Command entry points

- **Telegram typed commands** go through `handleInput()`, which runs the
  before-command hooks, calls `dispatcher.handleCommand()`, runs the
  after-command hooks, and renders the result. The dispatcher chain handles
  aliases, the interactive builder, sequences, and invocation in that order.
- **Legacy builder callbacks** go back through `handleCommand()`.
  Telegram's `dispatchAsync()` acknowledges slow callbacks before running
  the work and handles failures from the detached reply path.
- **Telegram guided forms** validate and compile their answers before calling
  `dispatcher.executeCompiled()`. They run command hooks around execution
  and can render output with run-history actions or aggregate it in a batch.
  See [Telegram guided flows](../telegram-flows.md).
- **Adapter commands and authentication** have their own reply paths. Telegram
  registers its adapter commands with the dispatcher. Authentication resolves
  the Telegram identity before dispatch. A private `/start` can create an
  account, and the auth gate can reply directly or answer a callback.

See the [Telegram adapter](../../plugins/ui/telegram/src/telegram-ui.ts) and
the [dispatcher](../../packages/core/src/ui/command-processor/dispatcher.ts) for the entry points.

## Execution and service dashboards

`executeCompiled()` checks the principal, command permissions, and provider
availability. It applies the hub's billing policy when billing is configured.
Local one-shots execute in the hub. Remote commands go through
[`RemoteCmdInvoker`](../../packages/core/src/ui/command-processor/remote-invoker.ts), which
streams invocation events from the serving node.

The remote invoker feeds panel updates to
[`ServiceDashboard`](../../packages/core/src/ui/command-processor/dashboard/service-dashboard.ts).
The dashboard debounces message edits by 500 ms. Dashboard controls send
intercom to the running invocation, and display controls update the panel.
Detaching leaves a final snapshot and removes its controls. Destroying a panel
also attempts to delete its message.

## Telegram replies and cleanup

`replyByCommandResult()` honors an explicit `messageType`. Otherwise it
classifies replies with rendered buttons as `builder` and other replies as
`result`. Long replies are split into chunks, with buttons on the final
chunk. Each chunk is passed to the lifecycle manager. For a builder reply,
the adapter first cleans up previous tracked builder messages for that user.

| Message type | Default cleanup |
| --- | --- |
| `result` | Kept by default. The lifecycle manager skips tracking when the result TTL is unset. |
| `system` | Tracked messages are eligible for deletion after 60 seconds. |
| `builder` | Tracked messages are cleaned up before a replacement builder reply. The legacy builder schedules cleanup after completion or cancellation with a five-second delay on the applicable paths. |
| `dashboard` | No automatic TTL. Dashboard detach and destroy manage the panel message. |

These rules apply to sends that participate in lifecycle tracking. Startup and
shutdown greetings sent through `trackedSend()` use the system TTL.
Authentication replies and callback acknowledgments use the Telegram API
directly. Guided screens manage their own message placement. Opening a screen
from a result or returning to a screen that has scrolled away brings the
screen to the end of the chat and preserves the result and its actions.

`/wipe_chat` comes from the
[manager-control plugin](../../packages/core/src/plugins/manager-control.ts). It attempts to
delete messages in the bot's recorded history and clean up tracked messages
and dashboards for that user. Telegram can reject individual deletions.

## Pending deletes and restarts

[`MessageLifecycleManager`](../../packages/core/src/ui/message-lifecycle.ts) keeps messages
and timers in memory. When a pending-delete repository is attached, it also
writes tracked messages to the repository on a best-effort basis. Telegram
persists outstanding entries during graceful shutdown. At startup, the
manager attempts to delete all saved entries and clears the repository after
the pass. Crash recovery depends on which entries were saved before exit.
