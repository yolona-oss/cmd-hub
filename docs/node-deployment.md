# Deploy a hub and a node with mutual TLS

[Documentation](README.md) · [Provisioning CLI](reference/cli.md) · [Troubleshooting](#troubleshooting)

Use this guide to provision one worker for an application you control. The [sales demo](../examples/sales-report/README.md) creates a disposable local identity and uses insecure loopback connections. Its launcher is for development. For a network deployment, wire the settings below into your own hub and node entry points.

> **Upgrading from v1?** Complete the [identity migration rehearsal](identity-migration.md) before connecting new processes to the database.

## Plan the connections

| Caller | Destination | Purpose |
| --- | --- | --- |
| Node | Hub gRPC listener, e.g. `hub.example.org:50051` | Registration, heartbeats and write grants |
| Hub | Node invocation listener, e.g. `10.0.0.6:50061` | Argument checks, execution and control |
| Node | Hub's GridFS upload URL if used | Deliver output files under a write grant |
| Hub and provisioning tool | Same registry database | Verify the node identity and lifecycle state |

Allow both gRPC directions. The hub dials the address that the node advertises from `invokeServer.bindAddress`. Choose a reachable interface on the node. Loopback only works on the same host. The upload endpoint is a separate HTTP service. Use a protected HTTPS endpoint when crossing hosts.

The worker does not need the hub's MongoDB credentials for ordinary one-shots or [hub-managed sessions](operations/federation.md#share-service-state). Review any legacy service that still opens its own database.

## 1. Build the provisioning tool

Run the Fish commands in the same shell from the repository root with Node.js 24 and pnpm 10.33.0. The CLI is built from source.

```fish
pnpm install --frozen-lockfile
pnpm run build
set -l cli packages/cli/build/src/index.js
set -lx CMDHUB_STORAGE "$PWD/plugins/storage/mongo/build/src/driver.js"
node $cli --help
```

The CLI loads a module with a `bootstrap` function. The built [MongoDB driver](../plugins/storage/mongo/src/driver.ts) supplies that entry point. The package root exports the application middleware.

## 2. Issue certificates

Start in a new private directory on the provisioning host. Reuse an existing deployment's CA if one exists. Only run `ca-init` for a new deployment.

```fish
mkdir -m 700 -p .local/provision
node $cli ca-init --key .local/provision/ca.key --cert .local/provision/ca.crt
node $cli hub-cert --ca-key .local/provision/ca.key --ca-cert .local/provision/ca.crt \
    --out-dir .local/provision/hub --host hub.example.org 10.0.0.5
```

Replace the example hosts with names and addresses for the hub certificate. Keep the printed hub `fingerprint` for every node's `invokeServer.hubCertFingerprint`. The hub uses the same certificate to receive registrations and to call nodes.

## 3. Provision and approve the worker

Create a private file at `.local/provision/storage.json` with the driver's settings. Use the same database as the hub. This sample URI is for an isolated local database. Protect real credentials in the file and restrict its permissions.

```json
{ "url": "mongodb://127.0.0.1:27017/cmdhub_demo" }
```

Choose a unique output directory for each worker. This example restricts the node to [greet](sdk.md#write-a-command). Change the list to match your commands. See [node-add](reference/cli.md#node-add) to assign an operator.

```fish
set -l storage .local/provision/storage.json
chmod 600 $storage
node $cli node-add worker-1 --storage-config-file $storage \
    --ca-key .local/provision/ca.key --ca-cert .local/provision/ca.crt \
    --out-dir .local/provision/worker-1 --allow-command greet
node $cli node-list --storage-config-file $storage
```

Compare the printed node ID and fingerprint with the provisioning record. Verify the operator and command list from the provisioning request. The list shows `PENDING`. After review, approve the new ID once.

```fish
set -l id (string trim < .local/provision/worker-1/node.id)
node $cli node-approve $id --storage-config-file $storage
node $cli node-list --storage-config-file $storage
```

Expect `ACTIVE` next to the same ID. This means the hub can admit the node. Connectivity is checked separately.

## 4. Configure the hub

Adapt the [hub composition](../examples/sales-report/src/hub/app.ts). Attach `MongoStorageMiddleware`, `GridFsStorageMiddleware`, `GrpcServerMiddleware` and `CmdNodeClientMiddleware`. Construct `new GrpcServerMiddleware()` with its default TLS behavior. Attach your UI and [catalog](architecture/access.md). Use these configuration sections in `inlineConfig` or your configuration file, replacing paths, addresses and the database URI. Use a Zod object for application-specific fields in `baseSchema`. The hub and its plugins supply the built-in sections.

```json
{
  "storage": { "url": "mongodb://127.0.0.1:27017/cmdhub_demo" },
  "grpc": {
    "bindAddress": "10.0.0.5:50051",
    "tls": {
      "caCertPath": "/run/cmd-hub/ca.crt",
      "serverCertPath": "/run/cmd-hub/hub.crt",
      "serverKeyPath": "/run/cmd-hub/hub.key"
    }
  },
  "gridfs": {
    "bindAddress": "127.0.0.1:8081",
    "publicBaseUrl": "https://uploads.example.org"
  }
}
```

This example assumes an HTTPS reverse proxy forwarding uploads to the loopback listener. Configure the proxy separately. Add `access.masterTelegramIds` for [administration](operations/administration.md). With billing enabled, MongoDB must support transactions.

## 5. Configure the node

Deliver the CA certificate and the worker's own files through a protected channel. Keep the CA private key off runtime hosts. Fill in the placeholders at runtime. JSON strings do not read files or environment variables automatically.

```json
{
  "hub": {
    "nodeId": "<value from node.id>",
    "nodeName": "worker-1",
    "version": "1.0.0",
    "address": "hub.example.org:50051",
    "token": "<value from node.token>",
    "tls": {
      "caCertPath": "/run/cmd-node/ca.crt",
      "certPath": "/run/cmd-node/node.crt",
      "keyPath": "/run/cmd-node/node.key"
    }
  },
  "invokeServer": {
    "bindAddress": "10.0.0.6:50061",
    "hubCertFingerprint": "<fingerprint from hub-cert>",
    "tls": {
      "caCertPath": "/run/cmd-node/ca.crt",
      "certPath": "/run/cmd-node/node.crt",
      "keyPath": "/run/cmd-node/node.key"
    }
  }
}
```

Pass the file path to `new CmdNodeApp({ configPath })`. The manifest and registration use the identity in `hub`. Omit duplicate constructor identity settings. Install `new InvokeServerMiddleware()` and `new HubClientMiddleware()` as in the [node entry point](../examples/sales-report/src/node/app.ts), omitting its `insecure` options. Use one node certificate for both directions. If `hub.address` uses an IP, set `hub.tls.serverName` to a DNS name from the hub certificate.

## 6. Verify the deployment

Start your hub application, then the node. Register commands before calling `Initialize()`. The hub calls `run()` after initialization. On shutdown call `terminate()`. Look for `CmdHubService: registered node` in hub logs. Check [availability](operations/administration.md#checking-availability) from an authorized interface, then invoke a harmless command such as `/greet name=Ada`. Check the reply and the serving node.

## Rolling out advisory validation

Upgrade nodes first. Look for `cmd-hub.invocation.preflight.v1` and the command's `preflight_fields.paths` in the manifest. Missing field metadata skips the provider. An empty list declares no fields to check. The optional `Preflight` RPC uses the same authorization as `Invoke`. To roll back, register a node version without the capability.

Keep validators fast, synchronous and free of side effects. The default client deadline is one second. Cancellation stops the caller waiting but cannot interrupt synchronous JavaScript already running. [Telegram Review](telegram-flows.md#advisory-field-checks-on-review) tolerates unavailable checks. Execution still validates inputs and files.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Driver fails to load | Run from the checkout root, build all workspaces and check the absolute `CMDHUB_STORAGE` path in this shell. |
| Registration stays pending | Verify the registry database and approve the new ID. The node retries registration. |
| Hub connectivity succeeds but invocation fails | Check the return address, firewall, node certificate on both listeners and pinned hub fingerprint. |
| Active node has no commands | Compare the node allowlist, catalog declaration and UI requirements with the manifest. |
| Output upload fails | Verify the HTTPS route from the worker and check the grant size and lifetime. |

## Security model

- In TLS mode the hub verifies the peer certificate fingerprint and provisioning token. Active registrations receive a session token for heartbeat and write-grant calls. The hub pins the registered node certificate when calling back. The node pins the hub certificate.
- Keep `insecure: true` restricted to loopback tests. It disables transport protection and permits self-reported fingerprints.
- Protect MongoDB, secret files, backups and logs independently of gRPC. Restrict key and token access to their owning processes. Move the unencrypted CA key offline after signing. Plan certificate renewal and distribute new pins together.
- To retire a worker, disable new assignments, drain or cancel active calls, stop the process and review its owner and outstanding statements. Then use [node-remove](reference/cli.md#node-remove). Deleting a registry record neither wipes files nor closes every open connection. Provision a fresh identity to replace lost credentials.
