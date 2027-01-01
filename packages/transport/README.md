# @cmd-hub/transport

Use the cmd-hub gRPC bindings, node registry, routing pools and file transport. If you are wiring up a standard application, the [hub](https://www.npmjs.com/package/@cmd-hub/core) and [node](https://www.npmjs.com/package/@cmd-hub/node) packages provide middleware for both ends of the connection.

## Round-trip a command argument

Use Node.js 24 and matching SDK versions.

```fish
pnpm add --save-exact @cmd-hub/transport@2.0.0 @cmd-hub/common@2.0.0
```

Save this as `argument.cjs`. It converts an argument tree to the protobuf message used by a node manifest and reads it back locally.

```js
const { argBranch, argLeaf } = require('@cmd-hub/common')
const { CmdHubProto, treeToProto, protoToTree } = require('@cmd-hub/transport')

const tree = argBranch({
    format: argLeaf({ required: true, choices: ['csv', 'json'] }),
})
const codec = CmdHubProto.CommandArgTree
const bytes = codec.encode(treeToProto(tree)).finish()
const restored = protoToTree(codec.decode(bytes))
console.log(restored.children.get('format').choices.join(', '))
```

Run `node argument.cjs`. Expect `csv, json`. Choices travel with the manifest. Validator functions stay on the node, which checks inputs again when it executes the command.

For networked use, follow the [node deployment guide](https://github.com/yolona-oss/cmd-hub/blob/main/docs/node-deployment.md). Use mTLS for registration and invocation. Reserve insecure connections for local tests.

## License

ISC
