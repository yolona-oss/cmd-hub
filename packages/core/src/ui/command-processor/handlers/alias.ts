import { AbstractCmdHandler, ICmdHandlerRequest, ICmdHandlerResponce } from "./abstract-handler"
import { BaseUIContext } from "../../../ui"
import { reportUnexpectedError } from "@cmd-hub/common"
import log from '../../../application/logger'
import { formatEffectiveArgs } from "../../types/command"

export class HandleCommandAlias<Ctx extends BaseUIContext> extends AbstractCmdHandler<Ctx> {

    public async handle(request: ICmdHandlerRequest<Ctx>): Promise<ICmdHandlerResponce> {
        const { command, dispatcher, uiCtx, uiImpl, ownerId } = request

        const repos = dispatcher.repos
        if (!repos) return super.handle(request)

        const aliasDoc = await repos.cmdAlias.findByOwnerAndAlias(ownerId, command)
        if (!aliasDoc) {
            return super.handle(request)
        }

        const commandStr = aliasDoc.command
        const commandSplit = commandStr.split(" ")
        const commandName = commandSplit[0]
        const commandArg = commandSplit.slice(1).join(" ")
        const denied = await dispatcher.checkAccess(commandName, uiCtx, uiImpl.ContextType())
        if (denied) return denied
        try {
            const compiled = await dispatcher.CommandBuilder.compile(request.userId, commandName, commandArg, uiCtx, dispatcher)
            log.info(`exec (alias ${aliasDoc.alias}): ${formatEffectiveArgs(compiled.Result)}`)
            return await dispatcher.executeCompiled(request.userId, compiled.Result, uiCtx, uiImpl)
        } catch (error) {
            const reference = reportUnexpectedError('Alias execution', error)
            return { success: false, markup: { text: `Could not run the alias. Reference ${reference}.` }, messageType: 'system' }
        }
    }
}
