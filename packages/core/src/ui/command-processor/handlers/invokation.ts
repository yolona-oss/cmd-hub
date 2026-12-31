import { reportUnexpectedError } from '@cmd-hub/common'
import log from '../../../application/logger'
import type { BaseUIContext } from '../../../ui'
import { formatEffectiveArgs } from '../../types/command'
import { AbstractCmdHandler, type ICmdHandlerRequest, type ICmdHandlerResponce } from './abstract-handler'

export class HandleInvokation<Ctx extends BaseUIContext> extends AbstractCmdHandler<Ctx> {
    async handle(request: ICmdHandlerRequest<Ctx>): Promise<ICmdHandlerResponce> {
        const { command, uiCtx, userId, words, dispatcher, uiImpl } = request
        const denied = await dispatcher.checkAccess(command, uiCtx, uiImpl.ContextType())
        if (denied) return denied
        try {
            const compiled = await dispatcher.CommandBuilder.compile(userId, command, words.join(' '), uiCtx, dispatcher)
            log.info(`exec: ${formatEffectiveArgs(compiled.Result)}`)
            return await dispatcher.executeCompiled(userId, compiled.Result, uiCtx, uiImpl)
        } catch (error) {
            const reference = reportUnexpectedError('Command execution', error)
            return { success: false, markup: { text: `Could not run the command. Reference ${reference}.` }, messageType: 'system' }
        }
    }
}
