import type { FileHandle, IFileBackend } from '@cmd-hub/common'
import { TelegramInputFiles } from '../input-files'
import type { TgContext } from '../types'

it('downloads a Telegram document and resolves its temporary reference only for the owning account and field', async () => {
    const handle: FileHandle = {
        fileId: 'file', backend: 'test', name: 'input.txt', mime: 'text/plain', size: 4, permanent: false,
    }
    const write = jest.fn(async (_input, bytes: AsyncIterable<Buffer>) => {
        const chunks = []
        for await (const chunk of bytes) chunks.push(chunk)
        expect(Buffer.concat(chunks).toString()).toBe('data')
        return handle
    })
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('data'))
    const getFileLink = jest.fn(async () => new URL('https://api.telegram.org/file/example/input.txt'))
    const context = (owner: string) => ({
        manager: { accountId: owner }, chat: { type: 'private' }, telegram: { getFileLink },
    } as unknown as TgContext)
    const stat = jest.fn(async () => handle)
    const remove = jest.fn(async (_handle: FileHandle) => {})
    const files = new TelegramInputFiles({ writeInput: write, stat, delete: remove } as unknown as IFileBackend)
    try {
        const token = await files.upload(context('owner'), 'read', 'document', { id: 'telegram-file', name: 'input.txt', size: 4 })
        expect(token).not.toContain('telegram-file')
        expect(write).toHaveBeenCalledTimes(1)
        await expect(files.resolve(context('another'), 'read', 'document', token)).resolves.toBeUndefined()
        await expect(files.resolve(context('owner'), 'read', 'secondary', token)).resolves.toBeUndefined()
        await expect(files.resolve(context('owner'), 'read', 'document', token)).resolves.toEqual(handle)
        stat.mockRejectedValueOnce(new Error('expired'))
        await expect(files.resolve(context('owner'), 'read', 'document', token)).resolves.toBeUndefined()
        await expect(files.upload(context('owner'), 'read', 'document', { id: 'large', size: 21 * 1024 * 1024 }))
            .rejects.toThrow('upload limit')
        expect(getFileLink).toHaveBeenCalledTimes(1)
        const acquire = (value: string) => files.acquire(context('owner'), 'read', 'document', value)
        const first = await acquire(token)
        const second = await acquire(token)
        await first!.release('completed')
        expect(remove).not.toHaveBeenCalled()
        await second!.release('completed')
        expect(remove).toHaveBeenCalledWith(handle)
        await expect(acquire(token)).resolves.toBeUndefined()

        const retryToken = await files.upload(context('owner'), 'read', 'document', { id: 'retry' })
        const retry = await acquire(retryToken)
        await retry!.release('retry')
        const uncertain = await acquire(retryToken)
        const success = await acquire(retryToken)
        await uncertain!.release('uncertain')
        await success!.release('completed')
        expect(remove).toHaveBeenCalledTimes(1)
    } finally {
        fetch.mockRestore()
    }
})
