import { argBranch, argLeaf, type GuidedDraft } from '@cmd-hub/common'
import { TelegramGuidedFlow, type TelegramFlowConfig, type TelegramFlowRunResult } from '../guided-flow'
import { generateTelegramForm } from '../generated-form'
import type { TgContext } from '../types'

const config: TelegramFlowConfig = {
    home: 'home',
    screens: {
        home: {
            text: 'Choose a report',
            rows: [[{ kind: 'screen', label: 'New report', to: 'title' }]],
        },
        title: {
            text: 'Choose a title or type your own',
            rows: [[{ kind: 'answer', label: 'Audit', value: 'audit' }]],
            prompt: {
                key: 'title', mode: 'suggestions',
                next: answers => answers.get('title') === 'audit' ? 'audit' : 'custom',
                validate: value => value.length > 20 ? 'Use a shorter title' : undefined,
            },
        },
        audit: {
            text: 'Review audit',
            rows: [[{ kind: 'run', label: 'Run', command: 'report', args: { title: { answer: 'title' } } }]],
        },
        custom: {
            text: answers => `Review ${answers.get('title')}`,
            rows: [[{ kind: 'run', label: 'Run', command: 'report', args: { title: { answer: 'title' } } }]],
        },
    },
}

function fixture(override?: Pick<ConstructorParameters<typeof TelegramGuidedFlow>, 0 | 2 | 3 | 4 | 7>) {
    const run = jest.fn(async (_ctx, _action, _answers: ReadonlyMap<string, string>): Promise<TelegramFlowRunResult> => {})
    const flow = new TelegramGuidedFlow(override?.[0] ?? config, run, override?.[2], override?.[3], override?.[4], undefined, undefined, override?.[7])
    const reply = jest.fn(async (_text, _extra) => ({ message_id: 44 }))
    const edit = jest.fn(async (_chat, _id, _inline, _text, _extra) => true)
    const ack = jest.fn(async (_message?: string) => true)
    const context = (text: string, owner = 'owner', messageId = 44) => ({
        manager: { id: owner, locale: 'en' },
        chat: { id: 33, type: 'private' },
        botInfo: { username: 'testbot' },
        callbackQuery: { message: { message_id: messageId } },
        telegram: { editMessageText: edit, deleteMessage: jest.fn().mockResolvedValue(true) },
        text, reply, answerCbQuery: ack,
    } as unknown as TgContext)
    const button = () => {
        const rendered = edit.mock.calls.at(-1)?.[4] ?? reply.mock.calls.at(-1)?.[1]
        return rendered.reply_markup.inline_keyboard[0][0].callback_data as string
    }
    const start = async () => {
        await flow.message(context('/start'))
        await flow.callback(context(''), button())
    }
    return { run, flow, reply, edit, ack, context, button, start }
}

it('accepts custom text alongside suggestions and consumes a run callback once', async () => {
    const { run, flow, edit, context, button, start } = fixture()
    await start()
    await flow.message(context('An overly long report title'))
    expect(edit.mock.calls.at(-1)?.[3]).toContain('Use a shorter title')
    const oldSuggestion = button()
    await flow.message(context('Release notes'))
    expect(edit.mock.calls.at(-1)?.[3]).toBe('Review Release notes')
    await flow.callback(context(''), oldSuggestion)
    const submit = button()
    await Promise.all([flow.callback(context(''), submit), flow.callback(context(''), submit)])
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0][2].get('title')).toBe('Release notes')
})

it('restores a draft in a fresh flow and stores only allowlisted answers', async () => {
    const records = new Map<string, GuidedDraft>()
    const definition: TelegramFlowConfig = {
        home: 'home',
        screens: { home: { text: 'Tools', rows: [[{ kind: 'form', command: 'report', label: 'New report' }]] } },
    }
    const initial = argBranch({
        title: argLeaf({ required: true }),
        password: argLeaf({ required: true }),
    })
    const create = (tree = initial) => fixture({
        0: definition,
        2: async () => ({
            ...generateTelegramForm('report', 'Report', tree, new Map(), false),
            restorablePaths: new Set(['title']),
        }),
        4: {
            load: async ctx => records.get(ctx.manager.id) ?? null,
            save: async (ctx, draft) => { records.set(ctx.manager.id, draft) },
            clear: async ctx => { records.delete(ctx.manager.id) },
            restore: async (_ctx, draft) => ({
                ...generateTelegramForm('report', 'Report', tree, new Map(), false, undefined, new Map(draft.answers)),
                restorablePaths: new Set(['title']),
            }),
        },
    })
    const original = create()
    await original.start()
    await original.flow.message(original.context('Release notes'))
    await original.flow.message(original.context('secret'))
    expect(records.get('owner')?.answers).toEqual([['title', 'Release notes']])

    const reopened = create()
    await reopened.flow.message(reopened.context('/start'))
    await reopened.flow.callback(reopened.context(''), reopened.button())
    expect(reopened.edit.mock.calls.at(-1)?.[3]).toContain('<b>Parameter · Password</b>')
    await reopened.flow.message(reopened.context('new secret'))
    // Review lists two fields before the Run button.
    const rows = reopened.edit.mock.calls.at(-1)?.[4].reply_markup.inline_keyboard
    const runButton = rows.flat().find((button: { text: string }) => button.text === 'Run')
    reopened.run.mockResolvedValueOnce({ success: true })
    await reopened.flow.callback(reopened.context(''), runButton.callback_data)
    expect(reopened.run.mock.calls[0][2].get('title')).toBe('Release notes')
    expect(records.has('owner')).toBe(false)
})

it('routes a suggestion through the configured branch and scopes buttons to owner and message', async () => {
    const { run, flow, ack, edit, context, button, start } = fixture()
    await start()
    const suggestion = button()
    await flow.callback(context('', 'other'), suggestion)
    await flow.callback(context('', 'owner', 55), suggestion)
    expect(ack).toHaveBeenNthCalledWith(3, 'This button has expired.')
    expect(ack).toHaveBeenLastCalledWith('This button has expired.')
    await flow.callback(context(''), suggestion)
    expect(edit.mock.calls.at(-1)?.[3]).toBe('Review audit')
    await flow.callback(context(''), button())
    expect(run.mock.calls[0][2].get('title')).toBe('audit')
})

it('returns a rejected submission to its prompt and permits a corrected submission', async () => {
    const { run, flow, edit, context, button, start } = fixture()
    run.mockResolvedValueOnce({ answerKey: 'title', message: 'Choose a different title' })
    await start()
    await flow.callback(context(''), button())
    await flow.callback(context(''), button())
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(edit.mock.calls.at(-1)?.[3]).toContain('Choose a different title')
    await flow.message(context('Corrected title'))
    await flow.callback(context(''), button())
    expect(run.mock.calls[1][2].get('title')).toBe('Corrected title')
})

it('posts a new menu and removes the previous screen when /menu is entered', async () => {
    const { flow, reply, edit, context } = fixture()
    await flow.message(context('/start'))
    reply.mockResolvedValueOnce({ message_id: 45 })
    const menu = context('/menu')
    await flow.message(menu)

    expect(reply).toHaveBeenCalledTimes(2)
    expect(edit).not.toHaveBeenCalled()
    expect(menu.telegram.deleteMessage).toHaveBeenCalledWith(33, 44)
})

it('resends a result from its own message after navigation without running the command again', async () => {
    const { run, flow, reply, context, button, start } = fixture()
    run.mockResolvedValueOnce({ success: true, undeliveredText: 'Report data' })
    await start()
    await flow.callback(context(''), button())
    await flow.callback(context(''), button())
    await new Promise<void>(resolve => setImmediate(resolve))
    const retry = reply.mock.calls.at(-1)?.[1].reply_markup.inline_keyboard[0][0].callback_data
    await flow.message(context('/menu'))
    await flow.callback(context('', 'wrong-account'), retry)
    await flow.callback(context(''), retry)
    expect(reply.mock.calls.at(-1)?.[0]).toBe('Report data')
    await flow.callback(context(''), retry)
    expect(reply.mock.calls.filter(([text]) => text === 'Report data')).toHaveLength(1)
    expect(run).toHaveBeenCalledTimes(1)
})

it('puts the result and its action buttons in the same message', async () => {
    const { run, flow, reply, context, button, start } = fixture()
    run.mockResolvedValueOnce({ success: true, outputText: 'sample.txt: 34 bytes', activity: { id: 'run', command: 'report' } })
    await start()
    await flow.callback(context(''), button())
    await flow.callback(context(''), button())
    await new Promise<void>(resolve => setImmediate(resolve))
    const [message, options] = reply.mock.calls.at(-1)!
    expect(message).toBe('sample.txt: 34 bytes')
    expect(options.reply_markup.inline_keyboard[0].map((item: { text: string }) => item.text)).toEqual(['Again', 'Menu'])
})

it('accepts a contact from a native keyboard and removes the keyboard when the prompt closes', async () => {
    const form: TelegramFlowConfig = {
        home: 'contact',
        screens: {
            contact: { text: 'Contact', prompt: { key: 'phone', mode: 'text', next: 'review', picker: 'contact' } },
            review: { text: 'Review', rows: [[{ kind: 'run', label: 'Send', command: 'report' }]] },
        },
    }
    const { run, flow, reply, context } = fixture({ 0: form, 2: undefined, 4: undefined })
    await flow.message(context('/start'))
    expect(reply.mock.calls.at(-1)?.[1].reply_markup.keyboard[0][0]).toMatchObject({ request_contact: true })
    const contact = { ...context(''), message: { message_id: 50, contact: { phone_number: '+12025550199' } } } as TgContext
    await flow.message(contact)
    expect(reply.mock.calls.at(-1)?.[1].reply_markup).toEqual({ remove_keyboard: true })
    const review = reply.mock.calls.find(([text]) => text === 'Review')
    expect(review).toBeDefined()
    await flow.callback(context(''), review![1].reply_markup.inline_keyboard[0][0].callback_data)
    expect(run.mock.calls[0][2].get('phone')).toBe('+12025550199')
})

it.each([false, true])('refreshes and reconfirms batch funding after top-up (partial mode %s)', async partial => {
    let balance = 2
    const matches = ['report', 'another'].map(command => ({
        command, label: `/${command}`, input: { arg: 'title', value: 'https://example.test/a' },
    }))
    const { flow, run, context, edit, reply } = fixture({
        0: config,
        2: async (_ctx, command) => generateTelegramForm(command, command, argBranch({}), new Map(), false),
        3: async (_ctx, value) => value.startsWith('https:') ? matches : [],
        7: {
            partial: () => partial,
            quote: async (_ctx, commands) => ({
                items: commands.map((command, index) => ({ command, credits: 2, covered: balance >= (index + 1) * 2 })),
                shortfall: Math.max(0, commands.length * 2 - balance),
            }),
        },
    })
    run.mockImplementation(async () => { balance -= 2; return { success: true } })
    const tap = async (label: string) => {
        const rendered = edit.mock.calls.at(-1)?.[4] ?? reply.mock.calls.at(-1)?.[1]
        const button = rendered.reply_markup.inline_keyboard.flat().find((item: { text: string }) => item.text === label)
        expect(button).toBeDefined()
        await flow.callback(context(''), button.callback_data)
    }
    await flow.message(context('/start'))
    await flow.message(context('https://example.test/a'))
    await tap('Select several')
    await tap('/report')
    await tap('/another')
    await tap('Review selected (2)')
    await tap(partial ? 'Run batch' : 'Refresh quote')
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(run).toHaveBeenCalledTimes(partial ? 1 : 0)
    balance = partial ? 2 : 4
    await tap('Refresh quote')
    expect(run).toHaveBeenCalledTimes(partial ? 1 : 0)
    await tap('Run batch')
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(run.mock.calls.map(([, action]) => action.command)).toEqual(['report', 'another'])
})

describe('advisory node feedback', () => {
    const home: TelegramFlowConfig = {
        home: 'home',
        screens: { home: { text: 'Start', rows: [[{ kind: 'form', command: 'report', label: 'Open' }]] } },
    }
    const settle = () => new Promise<void>(resolve => setImmediate(resolve))

    function open(command: string, check: jest.Mock, ru = false) {
        const form = generateTelegramForm(command, 'Report', argBranch({
            title: argLeaf({ required: true }), file: argLeaf({ displayHint: 'telegram:document' }),
        }), new Map([['title', 'draft']]), ru, undefined, undefined, undefined, undefined, undefined,
        undefined, undefined, { slice: 'args', check })
        form.answers.set('flow-page:title', '2')
        form.answers.set('file', 'private-token')
        return form
    }

    it.each(['en', 'ru'])('keeps the original actions and shows only localized field feedback (%s)', async locale => {
        const check = jest.fn().mockResolvedValue(['args/title', 'args/file', 'unknown'])
        const { flow, context, button, edit, run } = fixture({ 0: home, 2: async () => open('report', check, locale === 'ru') })
        const ctx = context('/start')
        ctx.manager.locale = locale as 'ru' | 'en'
        await flow.message(ctx)
        await flow.callback(ctx, button())
        await settle()
        expect(check).toHaveBeenCalledWith(ctx, new Map([['args/title', 'draft']]), ['args/file'], expect.anything())
        const feedback = edit.mock.calls.at(-1)!
        expect(feedback[3]).toContain(locale === 'ru' ? 'Исправьте поля в настройках' : 'Correct these fields in Settings')
        expect(feedback[3]).toContain('title')
        expect(feedback[3]).not.toMatch(/private-token|unknown|draft|args\//)
        expect(feedback[4]).toEqual(edit.mock.calls[0][4])
        const submit = feedback[4].reply_markup.inline_keyboard.at(-2)[0].callback_data
        await flow.callback(ctx, submit)
        await settle()
        expect(run).toHaveBeenCalledTimes(1)
        expect(check).toHaveBeenCalledTimes(1)
    })

    it.each(['edit', 'close'])('ignores a late response after %s', async action => {
        let finish!: (paths: string[]) => void
        const check = jest.fn().mockResolvedValue([])
            .mockImplementationOnce(() => new Promise<string[]>(resolve => { finish = resolve }))
        const { flow, context, start, button, edit } = fixture({ 0: home, 2: async () => open('report', check) })
        await start()
        if (action === 'edit') {
            await flow.callback(context(''), button())
            await flow.message(context('replacement'))
            expect(check.mock.calls[1][1].get('args/title')).toBe('replacement')
        } else await flow.message(context('/menu'))
        expect(check.mock.calls[0][3].aborted).toBe(true)
        const count = edit.mock.calls.length
        finish(['args/title'])
        await settle()
        expect(edit.mock.calls).toHaveLength(count)
    })

    it('keeps batch review usable when only one entry rejects a field and another times out', async () => {
        const matches = ['valid', 'invalid', 'slow', 'legacy'].map(command => ({
            command, label: '/' + command, input: { arg: 'title', value: 'https://example.test' },
        }))
        const checks = {
            valid: jest.fn().mockResolvedValue([]), invalid: jest.fn().mockResolvedValue(['args/title']),
            slow: jest.fn().mockRejectedValue(new Error('deadline')), legacy: jest.fn().mockResolvedValue(undefined),
        }
        const { flow, context, edit, reply, run } = fixture({
            0: config, 2: async (_ctx, command) => open(command, checks[command as keyof typeof checks]),
            3: async () => matches,
        })
        const tap = async (label: string) => {
            const rendered = edit.mock.calls.at(-1)?.[4] ?? reply.mock.calls.at(-1)?.[1]
            const item = rendered.reply_markup.inline_keyboard.flat().find((b: { text: string }) => b.text === label)
            await flow.callback(context(''), item.callback_data)
        }
        await flow.message(context('/start'))
        await flow.message(context('https://example.test'))
        await tap('Select several')
        for (const match of matches) await tap(match.label)
        await tap('Review selected (4)')
        await settle()
        for (const check of Object.values(checks)) expect(check).toHaveBeenCalledTimes(1)
        expect(edit.mock.calls.at(-1)![3]).toContain('/invalid · title')
        expect(edit.mock.calls.at(-1)![3]).not.toMatch(/deadline|\/(valid|slow|legacy) · title/)
        expect(run).not.toHaveBeenCalled()
        await tap('Run batch')
        await settle()
        expect(run).toHaveBeenCalledTimes(4)
    })
})
