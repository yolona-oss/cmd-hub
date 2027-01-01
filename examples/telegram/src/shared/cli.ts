import type { z } from 'zod'

export function argument(flag: string): string | undefined {
    const index = process.argv.indexOf(flag)
    if (index < 0) return undefined
    const value = process.argv[index + 1]
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`)
    return value
}

export function parseConfig<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, data: unknown): T {
    const result = schema.safeParse(data)
    if (!result.success) throw new Error(result.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('\n'))
    return result.data
}
