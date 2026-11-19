import { MongoMemoryReplSet } from 'mongodb-memory-server'
import mongoose from 'mongoose'
import { GridFsBackend } from '../files/gridfs-backend'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const input = { sessionId: null, nodeId: 'n1', name: 'a.txt', mime: 'text/plain', ttlSeconds: 60, permanent: false, maxBytes: 10 }

describe('GridFsBackend grant lifecycle', () => {
    let rs: MongoMemoryReplSet
    const backends: GridFsBackend[] = []
    const make = (grantTtlMs?: number) => {
        const b = new GridFsBackend({ conn: mongoose.connection, hubPublicBaseUrl: 'http://hub.test', grantTtlMs })
        backends.push(b)
        return b
    }

    beforeAll(async () => {
        rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
        await mongoose.connect(rs.getUri('gridfs-grant-lifecycle'))
    }, 180_000)
    afterEach(() => { for (const b of backends.splice(0)) b.close() })
    afterAll(async () => {
        await mongoose.disconnect()
        await rs.stop()
    })

    it('defaults to a 10-minute grant', async () => {
        const before = Date.now()
        const g = await make().issueWriteGrant(input)
        expect(g.expiresAt - before).toBeGreaterThanOrEqual(600_000)
        expect(g.expiresAt - before).toBeLessThan(601_000)
    })

    it('completes a grant whose upload started before expiry', async () => {
        const b = make(1)
        const g = await b.issueWriteGrant(input)
        b.markStarted(g.grantId)
        await sleep(5)
        await expect(b.completeWrite(g.grantId, 3)).resolves.toMatchObject({ size: 3 })
    })

    it('rejects an expired grant that never started', async () => {
        const b = make(1)
        const g = await b.issueWriteGrant(input)
        await sleep(5)
        await expect(b.completeWrite(g.grantId, 3)).rejects.toThrow(/expired/)
    })

    it('sweeps expired grants that never started', async () => {
        const b = make(1)
        const g = await b.issueWriteGrant(input)
        await sleep(5)
        expect(b.sweepExpired()).toBe(1)
        expect(b.peekGrant(g.grantId)).toBeNull()
    })
})
