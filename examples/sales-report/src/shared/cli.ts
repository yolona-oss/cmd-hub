export function argument(flag: string): string | undefined {
    const index = process.argv.indexOf(flag)
    if (index < 0) return undefined
    const value = process.argv[index + 1]
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`)
    return value
}
