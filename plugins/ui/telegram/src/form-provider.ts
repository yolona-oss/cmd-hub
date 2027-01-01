import crypto from 'node:crypto'
import { accountPrincipalKey, walkArgLeaves, type IGuidedActivityRepo } from '@cmd-hub/common'
import { CBDescriptorCompiler, isOneShot, loadSavedSources, type CmdDispatcher, type IHandleResult } from '@cmd-hub/core'
import { activityOwner } from './activity-screens'
import { acceptsFlowValue, generateTelegramForm } from './generated-form'
import type { TelegramLinkMatch } from './guided-flow'
import type { TelegramInputFiles } from './input-files'
import type { TgContext } from './types'

interface FormDependencies {
    dispatcher: CmdDispatcher<TgContext>
    activityRepo?: IGuidedActivityRepo
    inputFiles?: TelegramInputFiles
    config: {
        draftFields?: Record<string, string[]>
        listFields?: Record<string, Record<string, string[]>>
    }
    reply(ctx: TgContext, result: IHandleResult): Promise<void>
}

export function flowContract(tree: Parameters<typeof walkArgLeaves>[0], slice?: string): string {
    const shape = Array.from(walkArgLeaves(tree), ({ pathKey, leaf }) =>
        [pathKey, leaf.type, leaf.required, leaf.default, leaf.choices, leaf.persistent],
    )
    return crypto.createHash('sha256').update(JSON.stringify([slice, shape])).digest('hex')
}

export class FormProvider {
    private readonly descriptorCompiler = new CBDescriptorCompiler()

    constructor(readonly deps: FormDependencies) {}

    compile(command: string, ctx: TgContext) {
        return this.descriptorCompiler.compile(command, accountPrincipalKey(ctx.manager), this.deps.dispatcher, ctx)
    }

    async matchPastedLink(ctx: TgContext, text: string): Promise<TelegramLinkMatch[]> {
        const rules = this.deps.dispatcher.matchLinkInputs(text)
        if (!rules.length) return []
        const userId = accountPrincipalKey(ctx.manager)
        if (this.deps.dispatcher.CommandBuilder.isUserOnBuild(userId)) return []
        const available = new Set((await this.deps.dispatcher.commandsFor(ctx, 'telegram'))
            .map(command => command.command))
        const matches = new Map<string, TelegramLinkMatch>()
        for (const { command, arg, value } of rules) {
            if (!available.has(command) || matches.has(command)) continue
            if (await this.deps.dispatcher.checkAccess(command, ctx, 'telegram')) continue
            if (!this.deps.dispatcher.getCommandTree(command)) continue
            const { tree, slice } = await this.compile(command, ctx)
            if (slice === 'intercom' || this.listFields(command, tree).has(arg) || !this.acceptsLinkValue(tree, { arg, value })) continue
            matches.set(command, { command, label: `/${command}`, input: { arg, value } })
        }
        return Array.from(matches.values())
    }

    private acceptsLinkValue(tree: Parameters<typeof walkArgLeaves>[0], input: TelegramLinkMatch['input']): boolean {
        for (const { pathKey, leaf } of walkArgLeaves(tree)) {
            if (pathKey === input.arg) {
                return leaf.type === 'string' && leaf.displayHint !== 'telegram:document' && acceptsFlowValue(leaf, input.value)
            }
        }
        return false
    }

    async open(
        ctx: TgContext, command: string, input?: TelegramLinkMatch['input'], restored?: ReadonlyMap<string, string>,
    ) {
        const denied = await this.deps.dispatcher.checkAccess(command, ctx, 'telegram')
        if (denied) {
            await this.deps.reply(ctx, denied)
            return undefined
        }
        const { tree, slice } = await this.compile(command, ctx)
        const executor = this.deps.dispatcher.tryGetInvokable(command)
        const canUpload = this.deps.inputFiles && slice !== 'intercom' && (
            (executor && isOneShot(executor.invokable)) || this.deps.dispatcher.hasInputFileProvider(command, 'telegram')
        )
        if (!canUpload && Array.from(walkArgLeaves(tree)).some(({ leaf }) => leaf.required && leaf.displayHint === 'telegram:document')) {
            await ctx.reply(ctx.manager.locale === 'ru'
                ? 'Загрузка документов для этой команды недоступна.'
                : 'Document uploads are unavailable for this command.')
            return undefined
        }
        if (input && (slice === 'intercom' || this.listFields(command, tree).has(input.arg) || !this.acceptsLinkValue(tree, input)
            || !this.deps.dispatcher.matchLinkInputs(input.value).some(rule => rule.command === command && rule.arg === input.arg))) {
            await ctx.reply(ctx.manager.locale === 'ru'
                ? 'Эта команда больше не принимает ссылку.'
                : 'This tool no longer accepts the link.')
            return undefined
        }
        const saved = await this.readFlowSavedValues(ctx, command, tree, slice)
        const description = this.deps.dispatcher.tryGetDeclaredCommand(command)?.description
            ?? this.deps.dispatcher.tryGetInvokable(command)?.description
            ?? this.deps.dispatcher.tryGetRemoteCommand(command)?.description
            ?? ''
        const restorablePaths = this.restorablePaths(command, tree)
        const recent = this.deps.activityRepo ? (await this.deps.activityRepo.list(...activityOwner(ctx), 'run', 20)
            .catch(() => []))
            .filter(record => record.command === command && record.outcome === 'success') : []
        if (restorablePaths.size && !restored) {
            for (const { pathKey, leaf } of walkArgLeaves(tree)) {
                if (!restorablePaths.has(pathKey) || saved.has(pathKey)) continue
                const candidate = recent.flatMap(record => record.answers)
                    .find(([path, value]) => path === pathKey && acceptsFlowValue(leaf, value))
                if (candidate) saved.set(...candidate)
            }
        }
        const contract = flowContract(tree, slice)
        const durations = recent.flatMap(record => record.contract === contract && record.durationMs !== undefined
            ? [record.durationMs] : []).sort((a, b) => a - b)
        const middle = Math.floor(durations.length / 2)
        const estimate = durations.length < 3 ? undefined
            : durations.length % 2 ? durations[middle] : (durations[middle - 1] + durations[middle]) / 2
        const approvedAnswers = restored && new Map(Array.from(restored).filter(([path]) => restorablePaths.has(path)))
        return {
            ...generateTelegramForm(
                command, description, tree, saved, ctx.manager.locale === 'ru', input, approvedAnswers,
                async () => !await this.deps.dispatcher.checkAccess(command, ctx, 'telegram'),
                estimate,
                path => async (file, uploadContext) => {
                    if (!canUpload) throw new Error('Document uploads are unavailable')
                    if (await this.deps.dispatcher.checkAccess(command, uploadContext, 'telegram')) {
                        throw new Error('Command access has changed')
                    }
                    return this.deps.inputFiles!.upload(uploadContext, command, path, file)
                },
                this.listFields(command, tree),
                async () => {
                    const quote = await this.deps.dispatcher.quoteBatch([command], ctx, 'telegram')
                    const item = quote?.items[0]
                    if (!item) return undefined
                    const text = item.unavailable ? 'This run is unavailable.'
                        : item.subscription ? 'Covered by your subscription.'
                        : item.covered ? `Run price: ${item.credits} credits.`
                        : `Run price: ${item.credits} credits. Open /credits to top up.`
                    return { text, covered: item.covered }
                },
                {
                    slice,
                    check: (current, values, documents, signal) =>
                        this.deps.dispatcher.preflight(command, current, 'telegram', values, documents, signal),
                },
            ),
            restorablePaths,
        }
    }

    restorablePaths(command: string, tree: Parameters<typeof walkArgLeaves>[0]): Set<string> {
        const allowed = this.deps.config.draftFields
        const policy = new Set(allowed && Object.hasOwn(allowed, command) ? allowed[command] : [])
        return new Set(Array.from(walkArgLeaves(tree))
            .filter(({ pathKey, leaf }) => leaf.displayHint !== 'telegram:document' && policy.has(pathKey))
            .map(({ pathKey }) => pathKey))
    }

    listFields(command: string, tree: Parameters<typeof walkArgLeaves>[0]): Map<string, readonly string[]> {
        const config = this.deps.config.listFields
        const result = new Map<string, readonly string[]>()
        if (!config || !Object.hasOwn(config, command)) return result
        const fields = config[command]
        for (const { pathKey, leaf } of walkArgLeaves(tree)) {
            if (leaf.type === 'string' && !leaf.choices.length && leaf.displayHint !== 'telegram:document'
                && Object.hasOwn(fields, pathKey)) result.set(pathKey, fields[pathKey])
        }
        return result
    }

    async readFlowSavedValues(ctx: TgContext, command: string, tree: Parameters<typeof walkArgLeaves>[0], slice?: string) {
        const values = new Map<string, string>()
        const repos = this.deps.dispatcher.repos
        if (!repos || slice === 'intercom' || !this.deps.dispatcher.isService(command)) return values
        const leaves = Array.from(walkArgLeaves(tree)).filter(({ leaf }) => leaf.persistent && leaf.displayHint !== 'telegram:document')
        if (!leaves.length) return values
        const saved = await loadSavedSources(repos, String(ctx.manager.userId), command)
        for (const { pathKey, leaf } of leaves) {
            const entry = saved.get(pathKey.startsWith('args/') && !slice ? pathKey : `args/${pathKey}`)
            if (entry && acceptsFlowValue(leaf, entry.value)) values.set(pathKey, entry.value)
        }
        return values
    }
}
