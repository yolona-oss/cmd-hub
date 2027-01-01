import crypto from 'node:crypto'
import { accountPrincipalKey, CmdArgumentProxy, log, walkArgLeaves, type FileHandle, type IUI, type IUIPlugin } from '@cmd-hub/common'
import { isOneShot, type CmdDispatcher } from '@cmd-hub/core'
import { activityOwner } from './activity-screens'
import { chunkForTelegram } from './chunk'
import { flowContract, type FormProvider } from './form-provider'
import { acceptsFlowValue } from './generated-form'
import type { TelegramFlowAction, TelegramFlowCorrection, TelegramFlowRunResult } from './guided-flow'
import type { InputFileUse } from './input-files'
import { readListField } from './list-field'
import type { TgContext } from './types'

export class FlowCommandRunner {
    constructor(
        private readonly forms: FormProvider,
        private readonly ui: IUI<TgContext, CmdDispatcher<TgContext>>,
        private readonly plugins: readonly IUIPlugin<TgContext>[],
    ) {}

    private get deps() { return this.forms.deps }

    async run(
        ctx: TgContext,
        action: Extract<TelegramFlowAction, { kind: 'run' }>,
        answers: ReadonlyMap<string, string>,
        batch = false,
    ): Promise<TelegramFlowRunResult> {
        const files: InputFileUse[] = []
        let outcome: Parameters<InputFileUse['release']>[0] = 'retry'
        try {
            return await this.runFlowWithInputFiles(ctx, action, answers, files, state => { outcome = state }, batch)
        } finally {
            for (const file of files) {
                await file.release(outcome).catch(() => log.warn('Telegram input document cleanup deferred to expiry'))
            }
        }
    }

    private async runFlowWithInputFiles(
        ctx: TgContext,
        action: Extract<TelegramFlowAction, { kind: 'run' }>,
        answers: ReadonlyMap<string, string>,
        files: InputFileUse[],
        setOutcome: (outcome: Parameters<InputFileUse['release']>[0]) => void,
        batch: boolean,
    ): Promise<TelegramFlowRunResult> {
        const command = action.command
        const denied = await this.deps.dispatcher.checkAccess(command, ctx, 'telegram')
        if (denied) return batch ? { success: false, outputText: denied.markup?.text } : this.deps.reply(ctx, denied)
        const userId = accountPrincipalKey(ctx.manager)
        const { tree, slice } = await this.forms.compile(command, ctx)
        const leaves = new Map(Array.from(walkArgLeaves(tree), entry => [entry.pathKey, entry.leaf]))
        const listFields = this.forms.listFields(command, tree)
        const values = new Map<string, string>()
        const inputFiles = new Map<string, FileHandle>()
        const executor = this.deps.dispatcher.tryGetInvokable(command)
        const local = executor && isOneShot(executor.invokable)
        const ru = ctx.manager.locale === 'ru'
        const invalidValue = ru ? 'Проверьте введённое значение.' : 'Check the value you entered.'
        const missingValue = ru ? 'Заполните обязательное поле.' : 'Fill in the required field.'
        const correct = async (path: string, message: string): Promise<void | TelegramFlowCorrection> => {
            const source = action.args && Object.hasOwn(action.args, path) ? action.args[path] : undefined
            if (source && 'answer' in source) return { answerKey: source.answer, message }
            if (batch) return { answerKey: path, message }
            await ctx.reply(message)
        }
        for (const [path, source] of Object.entries(action.args ?? {})) {
            const leaf = leaves.get(path)
            if (!leaf) {
                return correct(path, ru ? 'Параметры команды изменились. Откройте /menu.' : 'The command parameters changed. Open /menu.')
            }
            const value = 'answer' in source ? answers.get(source.answer) : source.value
            if (value === undefined) continue
            if (!acceptsFlowValue(leaf, value)) {
                return correct(path, invalidValue)
            }
            if (leaf.displayHint === 'telegram:document') {
                const use = await this.deps.inputFiles?.acquire(ctx, command, path, value)
                if (!use) {
                    return correct(path, ru ? 'Файл недоступен. Прикрепите его снова.' : 'The file is unavailable. Attach it again.')
                }
                files.push(use)
                const file = use.handle
                if (!local) {
                    inputFiles.set(slice ? `${slice}/${path}` : path, file)
                    values.set(path, file.name)
                    continue
                }
            }
            values.set(path, value)
        }
        const saved = await this.forms.readFlowSavedValues(ctx, command, tree, slice)
        for (const [path, value] of saved) {
            if (!values.has(path)) values.set(path, value)
        }
        for (const [path, leaf] of leaves) {
            const choices = listFields.get(path)
            const value = values.get(path)
            if (choices && value !== undefined && !readListField(value, choices, leaf.required)) return correct(path, invalidValue)
            if (leaf.required && !values.get(path) && (leaf.default === undefined || leaf.displayHint === 'telegram:document')) {
                return correct(path, missingValue)
            }
        }
        for (const plugin of this.plugins) {
            if (plugin.onBeforeCommand && !await plugin.onBeforeCommand(command, `/${command}`, ctx)) return
        }
        const raw = slice
            ? new Map(Array.from(values, ([path, value]) => [`${slice}/${path}`, value]))
            : values
        const startedAt = performance.now()
        setOutcome('uncertain')
        let response = await this.deps.dispatcher.executeCompiled(userId, {
            command, raw, proxy: new CmdArgumentProxy(values, tree),
            ...(inputFiles.size ? { inputFiles } : {}),
            ...(batch ? { showRunPanel: false } : {}),
        }, ctx, this.ui)
        const outcome = response.uncertain ? 'uncertain' : !response.validationFailed && (response.success || response.completed)
            ? 'completed' : 'retry'
        for (const file of files.splice(0)) {
            await file.release(outcome).catch(() => log.warn('Telegram input document cleanup deferred to expiry'))
        }
        const durationMs = Math.round(performance.now() - startedAt)
        for (const plugin of this.plugins) {
            if (plugin.onAfterCommand) response = await plugin.onAfterCommand(command, response, ctx)
        }
        const failure = response.validationFailed
        if (failure) {
            const path = slice && failure.argPath.startsWith(`${slice}/`)
                ? failure.argPath.slice(slice.length + 1)
                : failure.argPath
            return correct(path, invalidValue)
        }
        let activity: { id: string; command: string } | undefined
        if (this.deps.activityRepo) {
            const allowed = this.forms.restorablePaths(command, tree)
            const id = crypto.randomUUID()
            try {
                await this.deps.activityRepo.recordRun(...activityOwner(ctx), {
                    id, command, kind: 'run', createdAt: Date.now(),
                    outcome: response.success ? 'success' : 'failed',
                    contract: flowContract(tree, slice), durationMs,
                    answers: Array.from(values).filter(([path, value]) => allowed.has(path) && value.length <= 2048),
                })
                if (!response.uncertain) activity = { id, command }
            } catch {
                log.warn('Telegram could not save the run history')
            }
        }
        const outputText = response.markup?.text
        if (batch) return { success: response.success, activity, outputText }
        if (response.success && activity && outputText && chunkForTelegram(outputText).length === 1) {
            return { success: true, activity, outputText }
        }
        try {
            await this.deps.reply(ctx, response)
            return { success: response.success, activity }
        } catch {
            log.warn('Telegram could not deliver the run result')
            const text = response.markup?.text
            return { success: response.success, activity, undeliveredText: text && text.length <= 16_384 ? text : undefined }
        }
    }
}
