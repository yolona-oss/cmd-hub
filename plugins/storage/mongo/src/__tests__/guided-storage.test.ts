import mongoose from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { GuidedDraftModel, MongoGuidedDraftRepo } from '../repos/guided-draft.repo'
import { GuidedActivityModel, MongoGuidedActivityRepo } from '../repos/guided-activity.repo'

describe('Telegram guided storage', () => {
    let mongo: MongoMemoryServer | undefined

    beforeAll(async () => {
        mongo = await MongoMemoryServer.create()
        await mongoose.connect(mongo.getUri('guided-tests'))
        await Promise.all([GuidedDraftModel.createIndexes(), GuidedActivityModel.createIndexes()])
    }, 60_000)

    afterAll(async () => {
        await mongoose.disconnect()
        await mongo?.stop()
    })

    it('reopens the correct draft after disconnecting and creating a fresh repository', async () => {
        const draft = { command: 'greet', answers: [['style', 'Formal'] as [string, string]], expiresAt: Date.now() + 60_000 }
        await new MongoGuidedDraftRepo().save('release', 'tester', draft)
        await mongoose.disconnect()
        await mongoose.connect(mongo!.getUri('guided-tests'))
        const restored = new MongoGuidedDraftRepo()
        expect(await restored.load('release', 'tester')).toEqual(draft)
        expect(await restored.load('release', 'other')).toBeNull()
        expect(await restored.load('another', 'tester')).toBeNull()
        await restored.clear('release', 'tester')
        expect(await restored.load('release', 'tester')).toBeNull()
    })

    it('replaces an account draft, scopes it to the bot, and ignores expired values', async () => {
        const drafts = new MongoGuidedDraftRepo()
        await drafts.save('bot', 'alice', { command: 'report', answers: [['title', 'Report']], expiresAt: Date.now() + 60_000 })
        expect(await drafts.load('bot', 'alice')).toMatchObject({ command: 'report', answers: [['title', 'Report']] })
        expect(await drafts.load('bot', 'bob')).toBeNull()
        expect(await drafts.load('other-bot', 'alice')).toBeNull()
        await drafts.save('bot', 'alice', { command: 'different', answers: [], expiresAt: Date.now() + 60_000 })
        expect(await drafts.load('bot', 'alice')).toMatchObject({ command: 'different' })
        await drafts.save('bot', 'alice', { command: 'different', answers: [], expiresAt: Date.now() - 1 })
        expect(await drafts.load('bot', 'alice')).toBeNull()
    })

    it('scopes history and keeps presets when clearing history', async () => {
        const activity = new MongoGuidedActivityRepo()
        const record = { command: 'report', createdAt: Date.now(), answers: [] as [string, string][] }
        await activity.recordRun('bot', 'alice', { ...record, id: 'run', kind: 'run', outcome: 'success' })
        expect(await activity.list('bot', 'alice', 'run', 5)).toHaveLength(1)
        expect(await activity.popular('bot', 5)).toEqual([{ command: 'report', count: 1 }])
        expect(await activity.find('bot', 'bob', 'run')).toBeNull()
        expect(await activity.createPreset('bot', 'alice', { ...record, id: 'preset', kind: 'preset', name: 'Report' })).toBe(true)
        expect(await activity.createPreset('bot', 'alice', { ...record, id: 'duplicate', kind: 'preset', name: 'Report' })).toBe(false)
        expect(await activity.renamePreset('bot', 'alice', 'preset', 'Weekly')).toBe(true)
        expect(await activity.replacePreset('bot', 'alice', 'Weekly', { ...record, id: 'run', kind: 'run', command: 'check' })).toBe(true)
        await activity.clearRuns('bot', 'alice')
        expect(await activity.find('bot', 'alice', 'run')).toBeNull()
        expect(await activity.find('bot', 'alice', 'preset')).toMatchObject({ name: 'Weekly', command: 'check' })
    })
})
