# @cmd-hub/core

Build a command hub with `CmdHubApp`. The hub owns its command catalog, resolves account permissions and dispatches to eligible nodes. A UI attaches to the hub and submits commands through `CmdDispatcher`.

Install the same SDK version for each component you use.

| Package | Use |
| --- | --- |
| `@cmd-hub/common` | Declare arguments, commands, services, middleware and typed capabilities. |
| `@cmd-hub/transport` | Connect nodes over gRPC and mTLS and transfer files. |
| `@cmd-hub/core` | Configure the hub, command catalog, dispatcher and access policy. |
| `@cmd-hub/node` | Register commands with a node and execute invocations. |
| `@cmd-hub/storage-mongo` | Add MongoDB account storage, service sessions and GridFS. |
| `@cmd-hub/ui-telegram` | Attach Telegram and configure guided flows. |
| `@cmd-hub/ui-web` | Serve the web interface with Telegram-backed login. |

Use Node.js 24 and enable TypeScript decorators and decorator metadata in applications that declare commands. Load `reflect-metadata` before decorated classes.

The [SDK installation guide](https://github.com/yolona-oss/cmd-hub/blob/dev/docs/sdk.md) includes a typed command and local verification steps. See the [Telegram example](https://github.com/yolona-oss/cmd-hub/tree/dev/examples/telegram) for separate hub and node entry points. Its loopback settings are for development. Configure mTLS for production. Billing and federation are opt-in.

Before starting v2 on v1 data, follow the [identity migration and rollback runbook](https://github.com/yolona-oss/cmd-hub/blob/dev/docs/identity-migration.md).

## License

ISC
