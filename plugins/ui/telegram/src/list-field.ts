export function readListField(value: string, choices: readonly string[], required: boolean): string[] | undefined {
    let items: unknown
    try { items = JSON.parse(value) } catch { return undefined }
    if (!Array.isArray(items) || (required && !items.length) || new Set(items).size !== items.length
        || !items.every(item => typeof item === 'string' && choices.includes(item))) return undefined
    return items
}
