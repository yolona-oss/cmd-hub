import {
    CAP_FileBackend, CAP_GuidedActivityRepo, CAP_HttpAgent, CmdArg, argBranch, argLeaf,
    type AppLike, type FileHandle, type GuidedActivity, type IGuidedActivityRepo, type ManagerRecord,
} from '@cmd-hub/common'
import { CmdDispatcher, CommandCatalog, type ICommandCompiled, type RemoteCmdInvoker } from '@cmd-hub/core'
import type { Update } from 'telegraf/types'
import { TelegramUI } from '../telegram-ui'
import type { TgContext } from '../types'

class ReportArgs {
    @CmdArg({ required: true })
    title!: string
}

class DocumentArgs {
    @CmdArg({ required: true, displayHint: 'telegram:document' })
    title!: string
}

class BatchArgs extends ReportArgs {
    @CmdArg({ required: true })
    audience!: string
}

it.each(['custom', 'catalog', 'link', 'links', 'batch', 'history', 'document', 'remote-document', 'list', 'batch-ru', 'remote-document-ru'])('dispatches input from an authenticated private chat using a %s form', async scenario => {
    const ru = scenario.endsWith('-ru')
    const mode = scenario.replace(/-ru$/, '')
    const dispatcher = new CmdDispatcher<TgContext>()
    let complete!: (title: string) => void
    const result = new Promise<string>(resolve => { complete = resolve })
    const report = jest.fn(async (args, ctx: TgContext) => {
        if (mode === 'document') {
            const chunks = []
            for await (const chunk of await ui.openInputFile(ctx, 'report', 'title', args.getOrThrow('title'))) chunks.push(chunk)
            complete(Buffer.concat(chunks).toString())
        } else complete(args.getOrThrow('title'))
    })
    if (mode !== 'remote-document') dispatcher.register({
        command: { command: 'report', description: 'Create a report', args: mode === 'document' ? DocumentArgs : ReportArgs },
        invokable: report,
    })
    const another = jest.fn(async (_args: import('@cmd-hub/common').CmdArgumentProxy) => {})
    dispatcher.register({
        command: { command: 'another', description: 'Another report', args: mode === 'batch' ? BatchArgs : ReportArgs },
        invokable: another,
    })
    const pattern = { hostname: 'example.org', pathPrefix: '/docs' }
    dispatcher.attachCommandCatalog(new CommandCatalog(mode === 'remote-document' ? {
        mode: 'explicit',
        commands: [{
            name: 'report', description: 'Read an input document', compatibilityId: 'example.report', majorVersion: 1,
            argsTree: argBranch({ title: argLeaf({ required: true, displayHint: 'telegram:document' }) }),
        }],
    } : {
        mode: 'merge',
        linkInputs: [
            { command: 'report', arg: 'title', pattern },
            ...(['links', 'batch'].includes(mode) ? [{ command: 'another', arg: 'title', pattern }] : []),
        ],
    }))
    const ui = new TelegramUI('123:token', dispatcher)
    if (mode === 'custom') ui.useFlow({
        home: 'prompt',
        includeActivityScreens: true,
        screens: {
            prompt: {
                text: 'Enter a title',
                prompt: { key: 'name', mode: 'suggestions', next: 'review' },
                rows: [[{ kind: 'answer', label: 'Audit', value: 'audit' }], [{ kind: 'screen', label: 'History', to: 'history' }]],
            },
            review: {
                text: 'Review',
                rows: [[{ kind: 'run', label: 'Create', command: 'report', args: { title: { answer: 'name' } } }]],
            },
        },
    })
    const manager: ManagerRecord = {
        id: 'manager', userId: 3, identities: [{ kind: 'telegram', externalId: '3' }],
        status: 'active', locale: ru ? 'ru' : 'en', name: 'Test', accountId: 'account',
        online: false, useGreeting: false, messageWidth: null,
    }
    const repo = { findByTelegramId: jest.fn(async () => manager) }
    const stored: FileHandle = {
        fileId: 'staged-input', backend: 'test', name: 'input.txt', mime: 'text/plain', size: 12, permanent: false,
    }
    const buffers: Buffer[] = []
    const backend = {
        writeInput: async (_input: unknown, bytes: AsyncIterable<Buffer>) => {
            for await (const buffer of bytes) buffers.push(buffer)
            return stored
        },
        stat: async () => stored,
        read: async function* () { yield* buffers },
        delete: jest.fn(async (_handle: FileHandle) => {}),
    }
    if (mode === 'remote-document') dispatcher.attachRemoteInvoker({
        hasInputFileProvider: () => true,
        invokeLegacy: async (_userId: string, compiled: ICommandCompiled) => {
            expect(compiled.inputFiles?.get('title')).toEqual(stored)
            expect(compiled.raw.get('title')).toBe('input.txt')
            complete(Buffer.concat(buffers).toString())
            return { success: true, markup: { text: '' } }
        },
    } as unknown as RemoteCmdInvoker)
    const usesDocument = mode === 'document' || mode === 'remote-document'
    const records = new Map<string, GuidedActivity>()
    const activity: IGuidedActivityRepo = {
        recordRun: async (_scope, _id, record) => { records.set(record.id, record) },
        find: async (_scope, _owner, id) => records.get(id) ?? null,
        list: async (_scope, _id, kind) => Array.from(records.values()).filter(record => record.kind === kind),
        createPreset: async (_scope, _id, record) => { records.set(record.id, record); return true },
        replacePreset: async () => false,
        renamePreset: async () => false,
        removePreset: async () => {},
        clearRuns: async () => {},
        popular: async () => [],
    }
    await ui.onAppAttach({
        config: { telegram: {
            botToken: '123:token', draftFields: { report: ['title'] },
            ...(mode === 'list' ? { listFields: { report: { title: ['Alpha', 'Beta', 'Gamma'] } } } : {}),
        } },
        get: (key: string) => {
            if (key === 'common.managerRepo') return repo
            if (key === CAP_GuidedActivityRepo) return mode === 'history' || mode === 'batch' || mode === 'custom' ? activity : undefined
            if (key === CAP_FileBackend && usesDocument) return backend
            if (key === CAP_HttpAgent) return undefined
            return {}
        },
    } as unknown as AppLike)
    const botUser = { id: 123, is_bot: true, first_name: 'TestBot', username: 'testbot' } as const
    ui.bot.botInfo = {
        ...botUser, can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false,
    }
    const publishCommands = jest.spyOn(ui.bot.telegram, 'setMyCommands').mockResolvedValue(true)
    const telegramPrototype = Object.getPrototypeOf(ui.bot.telegram)
    let buttons: { text: string; callback_data?: string }[] = []
    const download = usesDocument ? jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('Report input')) : undefined
    let messageId = 0
    const buttonMessages = new Map<string, number>()
    const api = jest.spyOn(telegramPrototype, 'callApi').mockImplementation(async (method, payload) => {
        if (method === 'getFile') return { file_id: 'incoming', file_path: 'documents/input.txt' }
        if (method === 'answerCallbackQuery' || method === 'deleteMessage') return true
        const update = payload as { message_id?: number; reply_markup?: { inline_keyboard?: typeof buttons[] } }
        const id = update.message_id ?? ++messageId
        if (update.reply_markup?.inline_keyboard) {
            buttons = update.reply_markup.inline_keyboard.flat()
            for (const button of buttons) {
                if (button.callback_data) buttonMessages.set(button.callback_data, id)
            }
        }
        return { message_id: id }
    })
    try {
        await (ui as unknown as { setup(): Promise<void> }).setup()
        const from = { id: 3, is_bot: false, first_name: 'Test' } as const
        const chat = { id: 3, type: 'private', first_name: 'Test' } as const
        const message = { from, chat, date: 1 }
        let updateId = 0
        const say = async (text: string) => {
            updateId++
            await ui.bot.handleUpdate({ update_id: updateId, message: { ...message, message_id: ++messageId, text } })
        }
        const tapToken = async (data: string) => {
            const update: Update = {
                update_id: ++updateId,
                callback_query: {
                    id: `tap-${updateId}`, from, chat_instance: 'private', data,
                    message: { ...message, from: botUser, message_id: buttonMessages.get(data)!, text: 'Screen' },
                },
            }
            await ui.bot.handleUpdate(update)
        }
        const button = (label: string) => {
            const data = buttons.find(button => button.text === label)?.callback_data
            expect(data).toMatch(/^flow:/)
            return data!
        }
        const tap = async (label: string) => tapToken(button(label))
        const url = 'https://example.org/docs'
        if (mode === 'list') {
            await say('/start')
            await tap('Tools')
            await tap('/report')
            expect(buttons.map(button => button.text)).not.toContain('Done (0)')
            await tap('Beta')
            await tap('Alpha')
            await tap('Done (2)')
            await tap('title · Alpha, Beta')
            await tap('Gamma')
            await tap('Back')
            expect(buttons.map(button => button.text)).toContain('title · Alpha, Beta')
            await tap('Run')
            await expect(result).resolves.toBe('["Alpha","Beta"]')
            await new Promise<void>(resolve => setImmediate(resolve))
            return
        }
        if (usesDocument) {
            await say('/start')
            await tap(ru ? 'Команды' : 'Tools')
            await tap('/report')
            await ui.bot.handleUpdate({
                update_id: ++updateId,
                message: { ...message, message_id: updateId, document: { file_id: 'incoming', file_unique_id: 'unique', file_name: 'input.txt', file_size: 12 } },
            })
            expect(buttons.map(button => button.text)).toContain(ru ? 'title · Файл прикреплён' : 'title · File attached')
            await tap(ru ? 'Запустить' : 'Run')
            await expect(result).resolves.toBe('Report input')
            await new Promise<void>(resolve => setImmediate(resolve))
            expect(backend.delete).toHaveBeenCalledTimes(1)
            expect(backend.delete).toHaveBeenCalledWith(stored)
            return
        }
        if (mode === 'batch') {
            await say('/start')
            await tap(ru ? 'Команды' : 'Tools')
            await tap('/report')
            await say('Original draft')
            await say('/menu')
            await say(url)
            await tap(ru ? 'Выбрать несколько' : 'Select several')
            await tap('/report')
            await tap('/another')
            expect(report).not.toHaveBeenCalled()
            expect(another).not.toHaveBeenCalled()
            await tap(ru ? 'Проверить выбранные (2)' : 'Review selected (2)')
            expect(buttons.map(button => button.text)).not.toContain(ru ? 'Запустить пакет' : 'Run batch')
            await tap(ru ? '/another · Нужны параметры' : '/another · Needs input')
            await say('Discard this edit')
            await tap(ru ? 'Отменить правки' : 'Discard edits')
            expect(buttons.map(button => button.text)).toContain(ru ? '/another · Нужны параметры' : '/another · Needs input')
            await tap(ru ? '/another · Нужны параметры' : '/another · Needs input')
            await say('Editors')
            await tap(ru ? 'К списку команд' : 'Return to batch')
            expect(report).not.toHaveBeenCalled()
            expect(another).not.toHaveBeenCalled()
            const confirm = button(ru ? 'Запустить пакет' : 'Run batch')
            const beforeConfirm = api.mock.calls.length
            await Promise.all([tapToken(confirm), tapToken(confirm)])
            await expect(result).resolves.toBe(url)
            await new Promise<void>(resolve => setImmediate(resolve))
            expect(another).toHaveBeenCalledTimes(1)
            expect(report).toHaveBeenCalledTimes(1)
            expect(another.mock.calls[0][0].get('audience')).toBe('Editors')
            const messages = api.mock.calls.slice(beforeConfirm).filter(([method]) => method === 'sendMessage')
            expect(messages).toHaveLength(1)
            expect(messages[0][1]).toMatchObject({ text: expect.stringContaining(ru ? 'Итоги пакетного запуска' : 'Batch results') })
            expect(messages[0][1]).toMatchObject({ text: expect.stringMatching(/✓ \/report[\s\S]*✓ \/another/) })
            const again = button(ru ? 'Повторить · /report' : 'Again · /report')
            await tap(ru ? 'Сохранить пресет · /another' : 'Save preset · /another')
            await say('Editors report')
            await tap(ru ? 'Сохранить пресет' : 'Save preset')
            expect(Array.from(records.values()).find(record => record.kind === 'preset')).toMatchObject({
                name: 'Editors report', command: 'another',
            })
            await tapToken(again)
            expect(buttons.map(item => item.text)).toContain(ru ? 'Заменить форму' : 'Replace form')
            await say('/menu')
            await tap(ru ? 'Продолжить форму' : 'Continue form')
            expect(buttons.map(button => button.text)).toContain('title · Original draft')
            return
        }
        if (mode === 'link' || mode === 'links' || mode === 'history') {
            await say(url)
            if (mode === 'links') {
                expect(buttons.map(button => button.text)).toContain('/another')
                await tap('/report')
            }
            expect(report).not.toHaveBeenCalled()
            expect(buttons.map(button => button.text)).toContain(`title · ${url}`)
            await tap('Run')
            await expect(result).resolves.toBe(url)
            await new Promise<void>(resolve => setImmediate(resolve))
            if (mode === 'history') {
                const again = button('Again')
                const resultId = buttonMessages.get(again)
                const beforeSave = api.mock.calls.length
                await tap('Save preset')
                const saveCalls = api.mock.calls.slice(beforeSave)
                expect(saveCalls.some(([method]) => method === 'sendMessage')).toBe(true)
                expect(saveCalls.filter(([method]) => method === 'deleteMessage')).toHaveLength(1)
                expect(saveCalls).not.toContainEqual(['deleteMessage', expect.objectContaining({ message_id: resultId })])
                await say('Weekly report')
                await tap('Save preset')
                expect(Array.from(records.values()).find(record => record.kind === 'preset')).toMatchObject({
                    name: 'Weekly report', answers: [['title', url]],
                })
                await tap('Weekly report')
                await tap('Open form')
                expect(buttons.map(button => button.text)).toContain(`title · ${url}`)
                expect(report).toHaveBeenCalledTimes(1)
                const beforeAgain = api.mock.calls.length
                await tapToken(again)
                expect(api.mock.calls.slice(beforeAgain).some(([method]) => method === 'sendMessage')).toBe(true)
                await tap('Replace form')
                expect(buttons.map(button => button.text)).toContain(`title · ${url}`)
            }
            return
        }
        await say('/start')
        if (mode === 'custom') {
            expect(publishCommands.mock.calls[0][0][0].command).toBe('start')
            expect(publishCommands.mock.calls[1][0].slice(0, 2).map(entry => entry.command)).toEqual(['start', 'menu'])
            const chatCommands = api.mock.calls.find(([method, payload]) => method === 'setMyCommands'
                && (payload as { scope?: { type: string } }).scope?.type === 'chat')
            const published = chatCommands?.[1] as { commands: { command: string }[] } | undefined
            expect(published?.commands.slice(0, 2).map(entry => entry.command)).toEqual(['start', 'menu'])
            await tap('History')
            expect(buttons.map(item => item.text)).toContain('Back')
            await tap('Back')
            expect(buttons.map(item => item.text)).toContain('Audit')
        }
        if (mode === 'catalog') {
            await tap('Tools')
            await tap('Search')
            await say('Create a report')
            expect(buttons.map(button => button.text)).not.toContain('/another')
            await tap('/report')
        }
        await say(mode === 'catalog' ? url : 'Release notes')
        if (mode === 'catalog') {
            await tap('Back')
            await tap('Clear search')
            await tap('/another')
            await tap('Continue current form')
            await tap(`title · ${url}`)
            await say('Edited report')
        }
        await tap(mode === 'catalog' ? 'Run' : 'Create')
        await expect(result).resolves.toBe(mode === 'catalog' ? 'Edited report' : 'Release notes')
        await new Promise<void>(resolve => setImmediate(resolve))
        if (mode === 'catalog') expect(buttons.map(button => button.text)).toContain('/report')
        expect(repo.findByTelegramId).toHaveBeenCalledWith('3')
    } finally {
        download?.mockRestore()
        api.mockRestore()
    }
})
