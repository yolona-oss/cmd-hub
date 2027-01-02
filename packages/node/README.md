# @cmd-hub/node

Run commands on a worker that registers with one cmd-hub hub. A node advertises its commands in a manifest and executes requests that the hub routes to it.

## Inspect your first manifest

Use Node.js 24 and matching SDK versions.

```fish
pnpm add --save-exact @cmd-hub/node@2.0.0 @cmd-hub/common@2.0.0
```

Save this as `node.cjs`. You can inspect the manifest locally without a running hub or any network credentials.

```js
const { CmdNodeApp } = require('@cmd-hub/node')
const { CmdOneShot } = require('@cmd-hub/common')

const node = new CmdNodeApp({
    nodeId: 'demo', nodeName: 'Demo worker', version: '1.0.0',
    configPath: '', inlineConfig: {},
})

node.useCommand(CmdOneShot({
    name: 'ping',
    description: 'Check whether the node responds',
    compatibilityId: 'example.ping',
    version: '1.0.0',
    async invokable(ctx) {
        ctx.emit({ kind: 'message', text: 'pong' })
    },
}))

node.getManifest().then(manifest => {
    for (const command of manifest.commands) console.log(command.name, command.version)
})
```

Run `node node.cjs`. Expect `ping 1.0.0`. The command will run when a connected hub dispatches it.

## Connect to a hub

1. Follow the [deployment guide](https://github.com/yolona-oss/cmd-hub/blob/main/docs/node-deployment.md) to provision an identity and configure mTLS in both directions. Replace the demo identity with the assigned values.
2. Add `InvokeServerMiddleware` and `HubClientMiddleware` as in the [local node example](https://github.com/yolona-oss/cmd-hub/blob/main/examples/sales-report/src/node/app.ts). Keep its insecure settings limited to loopback tests.
3. Register commands on the node. With the 2.0.0 packages above, call `await node.Initialize()` and use `await node.terminate()` on shutdown. The [workspace entry point](https://github.com/yolona-oss/cmd-hub/blob/main/examples/sales-report/src/node/index.ts) uses the newer `await node.start()` to handle both.
4. Confirm the hub catalog admits `ping` and the node is online, then send `/ping` from an authorized account.

## License

ISC
