import type { AccountLocale } from '@cmd-hub/common'
import type { IUICommandProcessed } from './types/command'

export type MenuText = string | { en: string; ru?: string }

export interface CommandMenuMetadata {
    label?: MenuText
    section?: { id: string; label: MenuText }
}

export interface CommandMenuEntry extends IUICommandProcessed {
    label: string
    section?: { id: string; label: string }
}

export interface CommandMenu {
    entries: CommandMenuEntry[]
    sections: Array<{ id: string; label: string }>
}

export interface CommandMenuOptions {
    locale?: AccountLocale
    query?: string
    section?: string
    includeBuiltIns?: boolean
    exclude?: readonly string[]
}

export function localizeMenuText(value: MenuText | undefined, locale: AccountLocale, fallback: string): string {
    if (typeof value === 'string') return value
    return value?.[locale] ?? value?.en ?? fallback
}
