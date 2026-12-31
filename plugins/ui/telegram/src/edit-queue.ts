type TelegramFailure = {
    response?: { error_code?: number; parameters?: { retry_after?: number } }
}

export function telegramFailure(error: unknown): TelegramFailure['response'] {
    return typeof error === 'object' && error !== null ? (error as TelegramFailure).response : undefined
}

export class TelegramEditQueue {
    private readonly tails = new Map<string, Promise<void>>()

    async edit(chat: string | number, work: () => Promise<unknown>): Promise<void> {
        const key = String(chat)
        const previous = this.tails.get(key) ?? Promise.resolve()
        const next = previous.then(async () => {
            try {
                await work()
            } catch (error) {
                const failure = telegramFailure(error)
                const wait = failure?.parameters?.retry_after
                if (failure?.error_code !== 429 || typeof wait !== 'number' || !Number.isFinite(wait) || wait < 0 || wait > 30) throw error
                await new Promise(resolve => setTimeout(resolve, wait * 1000))
                await work()
            }
        })
        const tail = next.catch(() => {})
        this.tails.set(key, tail)
        try {
            await next
        } finally {
            if (this.tails.get(key) === tail) this.tails.delete(key)
        }
    }
}
