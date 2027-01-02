# Startup arguments

[Documentation](../README.md) · [Application setup](../architecture/plugins.md) · [Configuration and shutdown](../architecture/README.md#configuration-and-shutdown)

These APIs are available in the 2.1.0 workspace. Startup arguments apply to one process launch. Use [`@CmdArg`](../architecture/commands.md) for values a user supplies when calling a command. Keep tokens and payment credentials out of the command line.

## Read one value in a script

```ts
import { argument } from '@cmd-hub/common'
import { z } from 'zod'

const suite = argument('--suite') ?? 'report-bot'
const port = argument('--port', z.coerce.number().int().min(1).max(65535).default(3000))
```

Both `--suite basic` and `--suite=basic` work. The helper ignores unrelated options and stops at `--`. With no schema, an absent option returns `undefined`. With a Zod 3 schema, TypeScript infers the parsed result. Here `port` is a number and `--port=70000` fails validation.

Pass tokens as the last argument to test without changing `process.argv`. For example, `argument('--suite', ['--suite=basic'])` returns the string `basic` and `argument('--port', z.coerce.number(), ['--port=4000'])` returns the number `4000`.

## Let an application parse startup options

Set `arguments: true` on `CmdHubApp` or `CmdNodeApp`. During `loadConfig()` the application collects the options from the app, middleware and UIs. It validates them before opening the configuration file or installing services. Embedded apps ignore the host command line by default. Registered plugins still receive their defaults.

- `--config path`, `--config=path` or `-c path` selects the file for this run. The fallback is `configPath`, then `./config.json`.
- `arguments: { configAlias: 'identity' }` also accepts `--identity path`. The [sales node](../../examples/sales-report/src/node/app.ts) uses this for its private file.
- Supplying a file option together with `inlineConfig` is an error. Without a file option, `inlineConfig` takes precedence over a configured default path.
- Unknown options, positional arguments and duplicate names or short aliases are errors. The parser ignores everything after `--`. A value may repeat with an array schema or `multiple: true`.

## Validate and infer types with Zod

Use the same synchronous schemas in `argument()`, `arguments.options` and plugin `startupOptions`. Each schema receives the raw value or `undefined` when absent. A required schema rejects a missing option. Use `.optional()` to allow absence or `.default(...)` to supply a value. Embedded apps with command line parsing disabled still validate plugin defaults.

| Declaration | Example | Inferred result |
| --- | --- | --- |
| `z.coerce.number().int().positive()` | `--workers 4` | `number` |
| `z.enum(['development', 'production'])` | `--environment=production` | `'development' \| 'production'` |
| `z.boolean().default(false)` | `--verbose` | `boolean` |
| `z.array(z.coerce.number()).optional()` | `--id 4 --id 6` | `number[] \| undefined` |
| `z.string().refine(s => s.startsWith('eu-'))` | `--region eu-west` | `string` |

Boolean switches take no value. Omit a switch to use its default. Other scalar inputs arrive as strings, so use `z.coerce.number()` for numeric input. For a value starting with a dash, use the equals form, such as `--offset=-3`. Empty values fail before schema validation. Refinements and transforms run once per configuration load, before any file is opened. Repeated calls to `readArguments()` use the parsed result.

## Let a plugin own a flag

Declare `startupOptions` on middleware or a UI. Use the same declaration object when reading values during `install` or `onAppAttach`. This keeps the result typed and limits it to the plugin's keys.

```ts
import { Phase, readArguments, type AppLike } from '@cmd-hub/common'
import { z } from 'zod'

export class ReportWorker {
    readonly phase = Phase.Services
    readonly startupOptions = { 'hub-only': z.boolean().default(false) }

    install(app: AppLike) {
        const { 'hub-only': hubOnly } = readArguments(app, this.startupOptions)
        if (hubOnly) return
        // Start the local worker here.
    }
}
```

The [SalesWorker plugin](../../examples/sales-report/src/local/sales-worker.ts) provisions a node in both modes. With `--hub-only`, the operator starts the worker separately.

## Declare app options and inject arguments

Use `arguments.options` for app-owned values. Declare long names without leading dashes. Mix schemas with Node's `parseArgs` declarations when you need short aliases. For tests or embedding, `arguments.argv` accepts only the tokens after the executable and script name.

```ts
import { readArguments } from '@cmd-hub/common'
import { CmdHubApp } from '@cmd-hub/core'
import { z } from 'zod'

const options = {
    port: z.coerce.number().int().min(1).max(65535).default(3000),
    environment: z.enum(['development', 'production']),
    verbose: z.boolean().default(false),
    region: { type: 'string', short: 'r', default: 'local' },
    tag: z.array(z.string()).optional(),
} as const

async function inspect() {
    const hub = new CmdHubApp({
        inlineConfig: {},
        arguments: { options, argv: ['--environment=production', '--verbose', '-r', 'west', '--tag=a', '--tag=b'] },
    })
    await hub.loadConfig()
    const { environment, port, verbose, region, tag } = readArguments(hub, options)
    if (verbose) console.log(environment, port, region, tag?.join(','))
}

void inspect()
```

This prints `production 3000 west a,b` without starting storage or a listener. Omit `argv` to use the real command line. The application keeps these values separate from `app.config` and the node manifest.
