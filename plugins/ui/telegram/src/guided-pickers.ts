import { randomBytes } from 'node:crypto'
import type { TelegramFlowAction, TelegramFlowPrompt } from './guided-flow'
import { readListField } from './list-field'
import type { TgContext } from './types/context'

const CHOICES_PER_PAGE = 8

export interface PickerState {
    screen: string
    picker?: { screen: string; requestId: number }
    listEdit?: { screen: string; selected: Set<string>; page: number }
}

export function listKeyboard(ctx: TgContext, session: PickerState, prompt: TelegramFlowPrompt | undefined, answers: ReadonlyMap<string, string>): TelegramFlowAction[][] {
    if (prompt?.mode !== 'multi-select' || !prompt.selection) {
        session.listEdit = undefined
        return []
    }
    const { choices, required } = prompt.selection
    if (session.listEdit?.screen !== session.screen) {
        session.listEdit = {
            screen: session.screen, page: 0,
            selected: new Set(readListField(answers.get(prompt.key) ?? '[]', choices, false)),
        }
    }
    const { page, selected } = session.listEdit
    const start = page * CHOICES_PER_PAGE
    const rows: TelegramFlowAction[][] = choices.slice(start, start + CHOICES_PER_PAGE).map(value => [{
        kind: 'list-toggle', value,
        label: `${selected.has(value) ? '✓ ' : ''}${Array.from(value).slice(0, 55).join('')}`,
    }])
    const pagination: TelegramFlowAction[] = []
    if (page > 0) pagination.push({ kind: 'list-page', page: page - 1, label: '‹' })
    if (start + CHOICES_PER_PAGE < choices.length) pagination.push({ kind: 'list-page', page: page + 1, label: '›' })
    if (pagination.length) rows.push(pagination)
    if (!required || selected.size) rows.push([{
        kind: 'list-save', label: ctx.manager.locale === 'ru' ? `Готово (${selected.size})` : `Done (${selected.size})`,
    }])
    return rows
}

export async function hidePicker(ctx: TgContext, session: PickerState): Promise<void> {
    if (!session.picker) return
    session.picker = undefined
    const notice = await ctx.reply(ctx.manager.locale === 'ru' ? 'Клавиатура закрыта.' : 'Keyboard closed.', {
        reply_markup: { remove_keyboard: true },
    })
    await ctx.telegram.deleteMessage(ctx.chat!.id, notice.message_id).catch(() => undefined)
}

export async function syncPicker(ctx: TgContext, session: PickerState, prompt?: TelegramFlowPrompt): Promise<void> {
    if (session.picker && session.picker.screen !== session.screen) await hidePicker(ctx, session)
    if (!prompt?.picker || session.picker) return
    const ru = ctx.manager.locale === 'ru'
    const requestId = randomBytes(4).readInt32BE()
    const button = prompt.picker === 'contact'
        ? { text: ru ? 'Отправить контакт' : 'Share contact', request_contact: true }
        : prompt.picker === 'location'
            ? { text: ru ? 'Отправить геопозицию' : 'Share location', request_location: true }
            : { text: ru ? 'Выбрать чат' : 'Choose chat', request_chat: { request_id: requestId, chat_is_channel: false } }
    await ctx.reply(ru ? 'Используйте кнопку клавиатуры.' : 'Use the keyboard button.', {
        reply_markup: { keyboard: [[button]], one_time_keyboard: true, resize_keyboard: true },
    })
    session.picker = { screen: session.screen, requestId }
}

export function pickerAnswer(ctx: TgContext, session: PickerState, prompt: TelegramFlowPrompt): string | undefined {
    const message = ctx.message
    if (!message || session.picker?.screen !== session.screen) return undefined
    if (prompt.picker === 'contact' && 'contact' in message) return message.contact.phone_number
    if (prompt.picker === 'location' && 'location' in message) {
        return `${message.location.latitude},${message.location.longitude}`
    }
    if (prompt.picker === 'chat' && 'chat_shared' in message && message.chat_shared.request_id === session.picker.requestId) {
        return String(message.chat_shared.chat_id)
    }
    return undefined
}
