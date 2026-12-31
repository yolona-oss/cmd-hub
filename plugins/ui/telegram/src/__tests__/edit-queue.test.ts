import { TelegramEditQueue } from '../edit-queue'

it('honors a short retry delay while keeping edits in order for the same chat', async () => {
    jest.useFakeTimers()
    try {
        const queue = new TelegramEditQueue()
        const trace: string[] = []
        let first = true
        const work = queue.edit(7, async () => {
            trace.push('first')
            if (first) {
                first = false
                throw { response: { error_code: 429, parameters: { retry_after: 2 } } }
            }
        })
        const second = queue.edit('7', async () => { trace.push('second') })
        const other = queue.edit(8, async () => { trace.push('other') })
        await jest.advanceTimersByTimeAsync(1999)
        expect(trace).toEqual(['first', 'other'])
        await jest.advanceTimersByTimeAsync(1)
        await Promise.all([work, second, other])
        expect(trace).toEqual(['first', 'other', 'first', 'second'])
    } finally {
        jest.useRealTimers()
    }
})
