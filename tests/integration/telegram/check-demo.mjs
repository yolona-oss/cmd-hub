import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { CAP_CmdNodeRegistry, CAP_ManifestAggregator } from '@cmd-hub/transport'

const cwd = process.cwd()
const dir = await mkdtemp(join(tmpdir(), 'cmdhub-sales-'))
const template = resolve(import.meta.dirname, '../../../examples/sales-report/config.example.json')
const settings = JSON.parse(await readFile(template, 'utf8'))
const config = join(dir, 'sales demo.json')
const argv = process.argv
const hubOnly = argv.includes('--hub-only')
const save = () => writeFile(config, JSON.stringify(settings), { mode: 0o600 })

try {
    process.chdir(dir)
    process.argv = [...argv, '--config', config, '--suite', 'report-bot']
    const { hub, telegram } = await import('@cmd-hub/sales-report-demo')
    await assert.rejects(hub.loadConfig(), /--suite/)
    process.argv = [...argv, '--config', config]
    await save()
    await assert.rejects(hub.loadConfig(), /botToken/)
    settings.telegram.botToken = '12345:test'
    settings.telegram.testEnvironment = true
    settings.telegram.privateChatUserIds = ['12345']
    settings.access.masterTelegramIds = ['99999']
    await save()
    await assert.rejects(hub.loadConfig(), /master and operator/)
    settings.access.masterTelegramIds = ['12345']
    settings.grpc.bindAddress = '0.0.0.0:12345'
    await save()
    await assert.rejects(hub.loadConfig(), /bindAddress/)

    const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
    try {
        settings.storage.url = mongo.getUri('cmdhub_telegram_example_test')
        settings.grpc.bindAddress = settings.gridfs.bindAddress = '127.0.0.1:0'
        settings.gridfs.publicBaseUrl = 'http://127.0.0.1:0'
        await save()

        telegram.onFederationChange = async () => {}
        telegram.run = async () => {
            const [registered] = await hub.get(CAP_CmdNodeRegistry).list()
            const identity = JSON.parse(await readFile('.local/node.json', 'utf8'))
            assert.equal(identity.hub.nodeId, registered.nodeId)
            const manifest = hub.get(CAP_ManifestAggregator).getManifest(identity.hub.nodeId)
            assert.equal(Boolean(manifest), !hubOnly, 'Only the combined startup mode should attach a worker')
            assert.equal((await stat('.local/node.json')).mode & 0o077, 0)
            assert(!JSON.stringify(identity).includes(settings.telegram.botToken))
            assert.equal(telegram.bot.telegram.options.testEnv, true)
            assert.deepEqual(hub.config.telegram.welcomeBanner, settings.telegram.welcomeBanner)
            setImmediate(() => process.emit('SIGTERM'))
        }
        await hub.start()
        assert.equal(hub.isInitialized(), false)
        assert.equal(hub.has(CAP_CmdNodeRegistry), false)
        console.log(`Sales bot startup and shutdown passed with polling disabled (${hubOnly ? 'hub only' : 'hub and worker'}).`)
    } finally {
        await mongo.stop()
    }
} finally {
    process.argv = argv
    process.chdir(cwd)
    await rm(dir, { recursive: true, force: true })
}
