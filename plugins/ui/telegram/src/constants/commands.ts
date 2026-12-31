import { TgCommand, TgContext } from '../types'
import { ICmdRegisterEntry } from '@cmd-hub/core'

export function toRegister(cmd: TgCommand): ICmdRegisterEntry<TgContext> {
    return {
        command: {
            command: cmd.command,
            description: cmd.description,
            args: cmd.args,
        },
        invokable: cmd.invokable
    }
}

const StartCommand: TgCommand = {
    command: "start",
    description: "Get started",
    invokable: async function(_, ctx) {
        await ctx.reply("Welcome! Use /help to see the available commands.")
    }
}

/** Telegram-only built-ins. Manager-state commands (`/setname`, `/goonline`,
 *  `/gooffline`, `/status`, `/setgreeting`, `/wipe_chat`) are now provided by
 *  `ManagerControlPlugin` from `@cmd-hub/core`; opt in via
 *  `tg.use(new ManagerControlPlugin())` in your bootstrap. */
export const TelegramUI_BuiltIns: TgCommand[] = [
    StartCommand,
]
