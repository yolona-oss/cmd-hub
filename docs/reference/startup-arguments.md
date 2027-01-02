# Startup arguments

[Documentation](../README.md) · [Application setup](../architecture/plugins.md) · [Configuration and shutdown](../architecture/README.md#configuration-and-shutdown)

These APIs are available in the workspace after 2.0.0. Startup arguments apply to one process launch. Use [`@CmdArg`](../architecture/commands.md) for values a user supplies when calling a command. Keep tokens and payment credentials out of the command line.

## Read one value in a script

```ts
import { argument } from '@cmd-hub/common'

const suite = argument('--suite') ?? 'report-bot'
```

Both `--suite basic` and `--suite=basic` work. The helper ignores unrelated options and stops at `--`. It returns `undefined` for an absent option and throws for an empty, missing or repeated value. For a value starting with a dash, use the equals form. Pass an array such as `argument('--suite', ['--suite=basic'])` to test without changing `process.argv`.

## Let an application parse startup options

Set `arguments: true` on `CmdHubApp` or `CmdNodeApp`. During `loadConfig()` the application collects the options from the app, middleware and UIs. It validates them before opening the configuration file or installing services. Embedded apps ignore the host command line by default. Registered plugins still receive their defaults.

- `--config path`, `--config=path` or `-c path` selects the file for this run. The fallback is `configPath`, then `./config.json`.
- `arguments: { configAlias: 'identity' }` also accepts `--identity path`. The [sales node](../../examples/sales-report/src/node/app.ts) uses this for its private file.
- Supplying a file option together with `inlineConfig` is an error. Without a file option, `inlineConfig` takes precedence over a configured default path.
- Unknown options, positional arguments and duplicate names or short aliases are errors. The parser ignores everything after `--`. A value may repeat only when its declaration includes `multiple: true`.

## Let a plugin own a flag

Declare `startupOptions` on middleware or a UI. Use the same declaration object when reading values during `install` or `onAppAttach`. This keeps the result typed and limits it to the plugin's keys.

```ts
import { Phase, readArguments, type AppLike } from '@cmd-hub/common'

export class ReportWorker {
    readonly phase = Phase.Services
    readonly startupOptions = { 'hub-only': { type: 'boolean', default: false } } as const

    install(app: AppLike) {
        const { 'hub-only': hubOnly } = readArguments(app, this.startupOptions)
        if (hubOnly) return
        // Start the local worker here.
    }
}
```

The [SalesWorker plugin](../../examples/sales-report/src/local/sales-worker.ts) provisions a node in both modes. With `--hub-only`, the operator starts the worker separately.

## Declare app options and inject arguments

Use `arguments.options` for app-owned values. Declare long names without leading dashes. Options follow Node's `parseArgs` conventions for strings, booleans, short aliases, defaults and repeated values. For tests or embedding, `arguments.argv` accepts only the tokens after the executable and script name.

```ts
import { readArguments } from '@cmd-hub/common'
import { CmdHubApp } from '@cmd-hub/core'

const options = {
    region: { type: 'string', short: 'r', default: 'local' },
    tag: { type: 'string', multiple: true },
} as const

async function inspect() {
    const hub = new CmdHubApp({
        inlineConfig: {},
        arguments: { options, argv: ['-r', 'west', '--tag=a', '--tag=b'] },
    })
    await hub.loadConfig()
    const { region, tag } = readArguments(hub, options)
    console.log(region, tag?.join(','))
}

void inspect()
```

This prints `west a,b` without starting storage or a listener. Omit `argv` to use the real command line. The application keeps these values separate from `app.config` and the node manifest.
