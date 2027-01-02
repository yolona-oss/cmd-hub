# Command catalog and access

[Documentation](../README.md) · [Architecture](README.md) · [Administration](../operations/administration.md)

The catalog answers which commands the hub exposes. Access policy determines who can use them. A permitted command still needs a compatible provider at dispatch time.

## Choose a catalog mode

Pass `commandCatalog` to `new CmdHubApp(...)`. This option sits alongside `inlineConfig`. The [example catalog](../../examples/sales-report/src/hub/catalog.ts) uses merge mode.

| Mode | Admission rule | When to use it |
| --- | --- | --- |
| `merge` (default) | Accept node offerings subject to reserved names and pool compatibility | You control the nodes and want discovery |
| `explicit` | Require a declared name, compatibility ID, major version, argument tree and matching service kind | You control the public contracts independently of worker deployments |

For example, the following catalog admits the [node package's ping command](../../packages/node/README.md#inspect-your-first-manifest) and limits it to two roles.

```ts
import { argBranch } from '@cmd-hub/common'
import type { CommandCatalogOptions } from '@cmd-hub/core'

export const commandCatalog = {
    mode: 'explicit',
    commands: [{
        name: 'ping',
        description: 'Check whether the node responds',
        compatibilityId: 'example.ping',
        majorVersion: 1,
        argsTree: argBranch({}),
        roles: ['master', 'operator'],
    }],
} satisfies CommandCatalogOptions
```

Set `service: true` for a service. Match the wire argument tree, including nested fields and choices. Keep local command names distinct from remote declarations and built-ins. Only enable `retryable` for a handler safe to replay after an interrupted stream.

## Resolve the caller

An active Telegram user starts a private chat with `/start`. The [web UI](../../plugins/ui/web/README.md) verifies Telegram sign-in and uses the same account. Browser sessions live in the web process. A restart requires a fresh login. Before using a v1 database, [migrate identities](../identity-migration.md).

The [access policy](../../packages/core/src/cmdhub/access-policy.ts) rejects inactive accounts first. It assigns one role. Omitting `roles` permits all roles on an ordinary command. An explicit list must include every allowed role, including `master` if applicable.

| Caller | Role and scope |
| --- | --- |
| Telegram identity in `access.masterTelegramIds` | `master` takes precedence over operator status. Administrative actions are available through Telegram, with separate interface checks. |
| Owner of a node with [federation](../operations/federation.md) enabled | `operator` with ownership checks on individual resources |
| Other active Telegram identity | `user` |
| Trusted in-process CLI principal | `user` with separate administrative authority on that interface |

The web UI can resolve a master role without granting access to Telegram administration. The [provisioning CLI](../reference/cli.md) is a separate tool that works directly with certificates and registry storage.

## Diagnose a missing command

1. Confirm the account is active and the role appears in the declaration, if restricted.
2. Compare the node manifest with the hub declaration. A command's major version is independent of the installed SDK version.
3. Check node state, connectivity, the node's command allowlist and the UI's required capabilities. Document and managed-session calls can require additional capabilities.
4. Use [availability pages](../operations/administration.md#checking-availability) to distinguish a rejected declaration from an offline node. Dispatch rechecks eligibility even if a menu or earlier review showed the command.
