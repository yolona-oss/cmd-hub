# @cmd-hub/common

Define commands and services for cmd-hub. This package provides argument decorators, command contracts and the typed capabilities shared by hubs, nodes and UI plugins.

## Define a command

Use Node.js 24. Install matching versions of all `@cmd-hub` packages in your project.

```fish
pnpm add --save-exact @cmd-hub/common@2.0.0
```

Save this as `ping.cjs`. A one-shot command runs once per invocation and sends its result through the supplied context.

```js
const { CmdOneShot } = require('@cmd-hub/common')

const ping = CmdOneShot({
    name: 'ping',
    description: 'Check whether the node responds',
    compatibilityId: 'example.ping',
    version: '1.0.0',
    async invokable(ctx) {
        ctx.emit({ kind: 'message', text: 'pong' })
    },
})

module.exports = ping
```

Try the handler locally with a minimal context. This prints `pong` without starting a hub or node.

```fish
node -e "require('./ping.cjs').invokable({ emit: event => console.log(event.text) })"
```

Register it with `node.useCommand(require('./ping.cjs'))` before initializing a [command node](https://www.npmjs.com/package/@cmd-hub/node). The compatibility ID and major version identify the command contract for routing. The SDK has its own version.

For typed inputs, follow the [TypeScript command example](https://github.com/yolona-oss/cmd-hub/blob/main/docs/sdk.md#write-a-command). Enable `experimentalDecorators` and `emitDecoratorMetadata` and load `reflect-metadata` before decorated classes.

## Startup arguments

In the workspace after 2.0.0, use `argument('--suite')` in a script or register `startupOptions` on middleware. The [startup argument guide](https://github.com/yolona-oss/cmd-hub/blob/main/docs/reference/startup-arguments.md) covers typed options and injecting arguments for tests.

## License

ISC
