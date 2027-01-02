# From a command to a Telegram bot

Build one TypeScript project in eight steps. First run commands in the terminal. Then connect a private chat, build a reading-time calculator and give it a separate worker that reads files.

| Steps | What you will build | What you need |
| --- | --- | --- |
| 01–04 · This page | A greeting, a node manifest and a catalog check | Node.js 24 and pnpm 10.33.0 |
| [05–07 · Telegram](telegram.md) | A private bot with a form and a one-tap example | A dedicated bot and local MongoDB |
| [08 · Text File Bot](text-file-bot.md) | A worker that counts words in a document | The same setup and free loopback ports |

## Set up once

Run these Fish commands outside the repository. Keep the default CommonJS package settings. Each TypeScript block starts with the path where you should save it. Keep the earlier files as you go.

```fish
mkdir cmd-hub-lessons
cd cmd-hub-lessons
pnpm init
mkdir src
pnpm add --save-exact @cmd-hub/common@2.0.0 @cmd-hub/node@2.0.0 @cmd-hub/core@2.0.0 @cmd-hub/transport@2.0.0 reflect-metadata@0.2
pnpm add -D typescript@5.9 @types/node@24
```

Save the following as `tsconfig.json` next to `package.json`. Decorator metadata lets the SDK read the fields marked with `@CmdArg`.

```json
{
    "compilerOptions": {
        "target": "ES2022",
        "module": "CommonJS",
        "rootDir": "src",
        "outDir": "build",
        "strict": true,
        "esModuleInterop": true,
        "experimentalDecorators": true,
        "emitDecoratorMetadata": true
    },
    "include": ["src/**/*.ts"]
}
```

## 01 · Print a greeting

A one-shot command runs once and emits a result. Call its handler directly so you can see exactly where the message goes. This skips routing, permissions and input validation.

```ts
// src/hello.ts
import 'reflect-metadata'
import { CmdOneShot, makeCmdOneShotContext } from '@cmd-hub/common'
import { CmdNodeApp } from '@cmd-hub/node'

const hello = CmdOneShot({
    name: 'hello',
    description: 'Say hello',
    compatibilityId: 'lesson.hello',
    version: '1.0.0',
    async invokable(ctx) {
        ctx.emit({ kind: 'message', text: 'Hello, world!' })
    },
})

// Call the handler directly. No server, bot or database is started.
const context = makeCmdOneShotContext({
    registry: new CmdNodeApp({ configPath: '', inlineConfig: {} }),
    userId: 'reader',
    sessionId: 'first-run',
    args: {},
    emit: event => console.log(event.text),
})

void hello.invokable(context)
```

```fish
pnpm exec tsc
node build/hello.js
```

Expect `Hello, world!`. Change the handler to emit a second message and rerun both commands. Which function decides where the messages appear?

## 02 · Bind typed arguments

Add a name and a style to the greeting. Before running the code, guess which call will use the default style. The `require.main` guard lets the next lesson import the command without printing the greetings.

```ts
// src/arguments.ts
import 'reflect-metadata'
import { bindArgsForSpec, CmdArg, CmdOneShot, makeCmdOneShotContext } from '@cmd-hub/common'
import { CmdNodeApp } from '@cmd-hub/node'

class Greeting {
    @CmdArg({ description: 'Your name', required: true })
    name!: string

    @CmdArg({ description: 'Tone', choices: ['casual', 'formal'], default: 'casual' })
    style!: string
}

export const hello = CmdOneShot<Record<string, string>>({
    name: 'hello',
    description: 'Greet someone by name',
    compatibilityId: 'lesson.hello',
    version: '2.0.0',
    argsClass: Greeting,
    async invokable(ctx) {
        const { name, style } = ctx.args
        const greeting = style === 'formal' ? 'Good day' : 'Hi'
        ctx.emit({ kind: 'message', text: `${greeting}, ${name}!` })
    },
})

const node = new CmdNodeApp({ configPath: '', inlineConfig: {} })

async function greet(input: Record<string, string>) {
    const args = bindArgsForSpec(hello, input)
    await hello.invokable(makeCmdOneShotContext({
        registry: node, args, userId: 'reader', sessionId: 'greeting',
        emit: event => console.log(event.text),
    }))
}

async function main() {
    await greet({ name: 'Ada' })
    await greet({ name: 'Ada', style: 'formal' })
}

if (require.main === module) void main()
```

```fish
pnpm exec tsc
node build/arguments.js
```

```text
Hi, Ada!
Good day, Ada!
```

`bindArgsForSpec` reads the decorated fields and supplies the missing default. Change the default to `formal`, then explicitly pass `casual` in the second call. Predict which lines will change.

## 03 · Inspect a node manifest

A hub needs a description of a command before it can offer it to a user. Register the greeting and inspect the description without connecting to a hub.

```ts
// src/manifest.ts
import { CmdNodeApp } from '@cmd-hub/node'
import { hello } from './arguments'

const node = new CmdNodeApp({
    nodeId: 'demo', nodeName: 'Greeter', version: '1.0.0',
    configPath: '', inlineConfig: {},
})
node.useCommand(hello)

async function inspect() {
    const manifest = await node.getManifest()
    for (const command of manifest.commands) {
        console.log(command.name, command.compatibilityId, command.version)
        console.log('Fields:', Object.keys(command.args?.branch?.children ?? {}).join(', '))
    }
}

void inspect()
```

```fish
pnpm exec tsc
node build/manifest.js
```

```text
hello lesson.hello 2.0.0
Fields: name, style
```

The worker has its own version. The printed version belongs to the command. Add an optional `title` field with `@CmdArg` in `arguments.ts`. Check the manifest again before changing the handler.

## 04 · Decide which offers to accept

A hub can declare the command contracts it will accept. Use a command with no arguments to isolate one decision. Which offer matches major version 1?

```ts
// src/catalog.ts
import 'reflect-metadata'
import { argBranch } from '@cmd-hub/common'
import { CommandCatalog } from '@cmd-hub/core'
import type { AggregatedManifest } from '@cmd-hub/transport'

// Keep the argument tree empty so we can vary just the major version.
const ping = {
    name: 'ping', description: 'Check the worker',
    compatibilityId: 'lesson.ping', argsTree: argBranch({}),
}

const catalog = new CommandCatalog({
    mode: 'explicit',
    commands: [{ ...ping, majorVersion: 1 }],
})

function checkOffer(version: string) {
    const offer = {
        name: ping.name, description: ping.description, compatibilityId: ping.compatibilityId,
        version, args: ping.argsTree, aliases: [],
    }
    const manifest: AggregatedManifest = {
        nodeId: 'demo', nodeName: 'Worker', version: '1.0.0',
        commands: [offer], services: [], configs: [], hardware: {}, metrics: {},
    }

    const rejection = catalog.admission(offer, manifest)
    console.log(version, rejection ?? 'accepted')
}

checkOffer('1.2.0')
checkOffer('2.0.0')
```

```fish
pnpm exec tsc
node build/catalog.js
```

```text
1.2.0 accepted
2.0.0 command identity does not match the hub declaration
```

`admission` returns a reason when the hub rejects an offer. Change `majorVersion` to 2. Then change just the offered compatibility ID. Does either version qualify now?

Even an accepted offer needs an eligible, connected worker before a user can run it. See [catalog and access](../architecture/access.md) for the other checks.

Continue with [05 · Hello, Telegram](telegram.md) or browse the [complete sales application](../../examples/sales-report/README.md).
