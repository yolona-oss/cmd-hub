# @cmd-hub/storage-mongo

Add MongoDB storage to a cmd-hub application. The middleware provides account repositories, saved arguments and service sessions. GridFS and the billing ledger are optional.

## Check storage on a local hub

Use Node.js 24 and matching SDK versions. Start MongoDB locally and use a fresh database for this example. For existing v1 data, follow the [migration and rollback runbook](https://github.com/yolona-oss/cmd-hub/blob/main/docs/identity-migration.md) first.

```fish
pnpm add --save-exact @cmd-hub/storage-mongo@2.0.0 @cmd-hub/core@2.0.0 @cmd-hub/common@2.0.0 zod@3
```

Save this as `storage.cjs`. Initialization connects to MongoDB and prepares indexes. The example then reads the account repository and closes the connection.

```js
const { CmdHubApp } = require('@cmd-hub/core')
const { CAP_ManagerRepo, requireCap } = require('@cmd-hub/common')
const { MongoStorageMiddleware } = require('@cmd-hub/storage-mongo')
const { z } = require('zod')

const hub = new CmdHubApp({
    configPath: '', baseSchema: z.object({}),
    inlineConfig: { storage: { url: process.env.MONGO_URL } },
}).use(new MongoStorageMiddleware())

async function checkStorage() {
    try {
        await hub.Initialize()
        const managers = requireCap(hub, CAP_ManagerRepo)
        console.log('Managers:', (await managers.list()).length)
    } finally {
        await hub.terminate()
    }
}

checkStorage()
```

```fish
env MONGO_URL=mongodb://127.0.0.1:27017/cmdhub_demo node storage.cjs
```

Expect `Managers: 0` on an empty database. The middleware uses the default Mongoose connection. Run one connected application per process.

See the [hub example](https://github.com/yolona-oss/cmd-hub/blob/main/examples/sales-report/src/hub/app.ts) for `GridFsStorageMiddleware` and upload settings. Enable `storage.billingLedger` only with a transaction-capable MongoDB deployment.

## License

ISC
