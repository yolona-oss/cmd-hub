// Run only against the temporary standalone instance created by the rehearsal.
const assert = require('node:assert/strict')
const [, , packagePath, uri, fixtures] = process.argv
assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\/rehearsal$/)
const { MongooseStorageConnection, MongoManagerRepo, MongoServiceStore } = require(packagePath)

async function checkRestore() {
    const rows = JSON.parse(fixtures)
    const connection = new MongooseStorageConnection(uri)
    connection.mongoose.set('autoIndex', false)
    connection.mongoose.set('autoCreate', false)
    await connection.connect()
    try {
        const managers = new MongoManagerRepo()
        const store = new MongoServiceStore()
        assert.equal((await managers.list()).length, rows.length)
        assert.equal((await managers.findByName('admin')).isAdmin, true)
        for (const { manager, userId, accountLink, name } of rows) {
            const record = await managers.findByUserId(userId)
            assert.equal(record.id, manager)
            assert.equal(record.accountId, accountLink)
            assert.equal(record.messageWidth, 68)
            assert.equal(record.useGreeting, false)
            // The deliberately broken link is only repaired on upgrade.
            if (!accountLink) continue
            const service = await store.load({
                userId: String(userId), serviceName: 'report', desiredSessionId: 'saved',
                defaultExpirityMs: 86400000, incrementalExpirity: true,
            })
            assert.deepEqual(service.accountLayer.data, { region: 'west', label: name })
            assert.deepEqual(service.sessionLayer.data, { args: { limit: 12, label: name } })
        }
    } finally {
        await connection.disconnect()
    }
}

checkRestore().catch(error => {
    console.error(error)
    process.exitCode = 1
})
