import { CmdArg, CmdOneShot } from '@cmd-hub/common'

class GreetArgs {
    @CmdArg({ description: 'Name to greet', required: true })
    name!: string

    @CmdArg({ description: 'Greeting style', choices: ['Casual', 'Formal'], default: 'Casual' })
    style?: string
}

export const greet = CmdOneShot<Record<string, string>>({
    name: 'greet',
    description: 'Try a simple typed command',
    compatibilityId: 'cmd-hub.example.greet',
    version: '1.0.0',
    argsClass: GreetArgs,
    async invokable(ctx) {
        const name = ctx.args.name.trim().slice(0, 60)
        if (!name) {
            ctx.emit({ kind: 'error', text: 'Enter a name to greet.' })
            return
        }
        ctx.emit({ kind: 'message', text: ctx.args.style === 'Formal' ? `Good day, ${name}.` : `Hi, ${name}!` })
    },
})
