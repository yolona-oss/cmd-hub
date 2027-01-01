# Provisioning CLI reference

[Documentation](../README.md) · [Node deployment walkthrough](../node-deployment.md)

The [operator CLI](../../packages/cli/src/index.ts) manages certificates and registry records. It runs from a built checkout. Your application starts the hub. Interactive [admin commands](../operations/administration.md) run through the dispatcher.

## Invocation

From the repository root after `pnpm run build`, use Fish to set the entry point and driver for this shell.

```fish
set -l cli packages/cli/build/src/index.js
set -lx CMDHUB_STORAGE "$PWD/plugins/storage/mongo/build/src/driver.js"
node $cli --help
node $cli node-add --help
```

Use `--version` for the CLI's own version. It is independent of the SDK version. Stop on a nonzero exit and inspect the error before retrying.

## Storage options

All four `node-*` commands need a storage driver. The two certificate commands work without a database.

| Option | Meaning |
| --- | --- |
| `--storage <module>` | A resolvable driver package or absolute module path. Overrides `CMDHUB_STORAGE`. |
| `--storage-config-file <path>` | Read a JSON object from a protected file. Takes precedence over inline JSON. |
| `--storage-config <json>` | Inline JSON for nonsecret settings. Shell history and process listings can expose its contents. |

The [MongoDB driver](../../plugins/storage/mongo/src/driver.ts) needs a string `url`. Point it at the hub's registry. Use the [walkthrough](../node-deployment.md#3-provision-and-approve-the-worker) for a sample file. Drivers execute in the CLI process. Load only trusted modules.

## ca-init

`ca-init --key <path> --cert <path> [--cn <name>] [--force]`

Create a self-signed CA. The common name defaults to `cmd-hub-ca`. Existing output files block issuance unless you supply `--force`. Replacing a CA changes the trust root. Store the unencrypted private key offline between signing operations.

## hub-cert

`hub-cert --ca-key <path> --ca-cert <path> --out-dir <dir> --host <host...>`

Issue `hub.key` and `hub.crt` for client and server authentication. Include the DNS names and IPs nodes use to reach the hub. The first host is the common name. Copy the printed SHA-256 fingerprint into each node's `invokeServer.hubCertFingerprint`. Use a fresh output directory to avoid overwriting keys.

## node-add

`node-add <name> --ca-key <path> --ca-cert <path> --out-dir <dir> [storage options]`

Creates a new registry entry before writing credentials. Use a distinct directory per node. If file creation fails, inspect the registry before retrying.

| Optional flag | Effect |
| --- | --- |
| `--operator <telegramId>` | Associate an existing active account. Requires account lookup in the driver. See [federation](../operations/federation.md). |
| `--allow-command <names>` | Comma-separated command names, each 1–64 letters, digits, underscores or hyphens. Omission leaves the node unrestricted by this list. |
| `--auto-activate` | Create an active record immediately, skipping manual approval. The default is pending. |

The command prints JSON with `nodeId` and `fingerprint`. The registry stores the fingerprint and a bcrypt hash of the token. The raw token stays in `node.token`.

| File | Use |
| --- | --- |
| `node.id` | UUID for the application and registration client |
| `node.crt` | Certificate for registration and invocation |
| `node.key` | Private key, created with mode `0600` |
| `node.token` | Registration secret, created with mode `0600` |

## node-list

`node-list [storage options]`

Print the ID, state and name of each provisioned node, or `(no nodes)`. Registration state is independent of current connectivity.

| State | Behavior |
| --- | --- |
| `PENDING` | The node learns its state on registration and receives no live session. |
| `ACTIVE` | The node can register and serve compatible commands while connected. |
| `DISABLED` | The registry retains the row and denies registration. |

## node-approve

`node-approve <nodeId> [storage options]`

Move a pending node to active. The [registry](../../packages/transport/src/registry/cmd-node-registry.ts) rejects a missing, active or disabled node. To re-enable a disabled node use the confirmed `node-enable` administrative operation.

## node-remove

`node-remove <nodeId> [storage options]`

**Permanently deletes the registry record without prompting.** Stop the worker and verify its ID first. The deleted identity cannot register again. This command does not erase the node's local files or revoke its certificate at the CA. To suspend a worker while retaining its record, use [administrative disablement](../operations/administration.md#manage-a-node).
