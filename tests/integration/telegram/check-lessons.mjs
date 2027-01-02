import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { MongoMemoryServer } from 'mongodb-memory-server'

const docs = resolve(import.meta.dirname, '../../../docs/tutorial')
const local = createRequire(import.meta.url)

function compileTutorial(root) {
    const read = page => readFileSync(resolve(docs, page), 'utf8')
    const config = read('README.md').match(/```json\n([\s\S]+?)```/)[1]
    writeFileSync(resolve(root, 'tsconfig.json'), config)
    for (const page of ['README.md', 'telegram.md', 'text-file-bot.md']) {
        for (const [, file, body] of read(page).matchAll(/```ts\n\/\/ (src\/[a-z\/-]+\.ts)\n([\s\S]+?)```/g)) {
            const path = resolve(root, file)
            mkdirSync(dirname(path), { recursive: true })
            writeFileSync(path, body, { flag: 'wx' })
        }
    }
    execFileSync(process.execPath, [local.resolve('typescript/bin/tsc')], { cwd: root, stdio: 'inherit' })
}

const terminal = {
    'hello': 'Hello, world!',
    'arguments': 'Hi, Ada!\nGood day, Ada!',
    'manifest': 'hello lesson.hello 2.0.0\nFields: name, style',
    'catalog': '1.2.0 accepted\n2.0.0 command identity does not match the hub declaration',
}
const bots = ['chat', 'reading', 'reading-bot', 'file-bot']

function checkEntrypoints(root) {
    for (const name of [...Object.keys(terminal), ...bots]) {
        const run = spawnSync(process.execPath, ['build/' + name + '.js'], {
            cwd: root, env: {}, encoding: 'utf8', timeout: 15_000,
        })
        if (name in terminal) {
            assert.equal(run.status, 0, run.stderr)
            assert.equal(run.stdout.trim(), terminal[name])
        } else {
            assert.equal(run.status, 1, name)
            assert.match(run.stderr, /cannot read config at config.json/)
        }
    }
}

async function checkBot(root, name, url) {
    const { hub } = local(resolve(root, 'build', name + '.js'))
    const { CAP_ManagerRepo, CAP_FileBackend, requireCap } = local('@cmd-hub/common')
    const settings = page => JSON.parse(readFileSync(resolve(docs, page), 'utf8').match(/```json\n([\s\S]+?)```/)[1])
    const config = settings('telegram.md')
    config.storage.url = url
    config.telegram.botToken = '12345:test'
    config.readerId = '12345'
    if (name === 'file-bot') Object.assign(config, settings('text-file-bot.md'))
    writeFileSync(resolve(root, 'config.json'), JSON.stringify(config))
    const [ui] = hub.UIs
    // Attach real forms and dispatcher, with polling and outgoing Telegram calls disabled.
    ui.run = async () => {}
    ui.terminate = async () => {}
    let output = ''
    ui.sendMessage = async (_, text) => { output += text; return '1' }
    ui.editMessage = async (_, id, text) => { output += text }
    ui.deleteMessage = async () => {}

    try {
        await hub.Initialize()
        await hub.run()
        const manager = await requireCap(hub, CAP_ManagerRepo).signupWithTelegram({
            externalId: '12345', name: 'Ada', locale: 'en',
        })
        const ctx = {
            type: 'telegram', manager, chat: { type: 'private' },
            reply: async text => { output += text },
        }
        async function type(text) {
            output = ''
            const result = await ui.dispatcher.handleCommand(text.slice(1).split(' ')[0], text, ctx, ui)
            assert.equal(result.success, true, result.markup.text)
            return output || result.markup.text
        }
        if (name === 'chat') {
            assert.equal(await type('/hello'), 'Hello from cmd-hub!')
        } else if (name !== 'file-bot') {
            assert.equal(await type('/readtime words=600 speed=200'), '600 words at 200 wpm: 3 min')
            assert.equal(await type('/readtime words=601'), '601 words at 200 wpm: 4 min')
            for (const input of ['words=0', 'words=abc', 'words=1000000', 'words=600 speed=0']) {
                assert.match(await type('/readtime ' + input), /Enter 1 to 999999 words/)
            }
            assert.equal(await type('/readtime words=600 speed=150'), '600 words at 150 wpm: 4 min')
            assert.match(await type('/readtime'), /CmdBuilder/)
        } else {
            const { CAP_RemoteCmdInvoker } = local('@cmd-hub/core')
            const storage = requireCap(hub, CAP_FileBackend)
            const remote = requireCap(hub, CAP_RemoteCmdInvoker)
            async function count(bytes, expected, success, file = 'sample.txt') {
                output = ''
                const handle = await storage.writeInput({
                    name: file, mime: 'text/plain', maxBytes: bytes.length, ttlSeconds: 60,
                }, (async function* () { yield bytes })())
                try {
                    const result = await remote.invoke({
                        command: 'count_words', userId: 'reader', uiName: ui.ContextType(),
                        uiHandle: { ctx, uiImpl: ui }, args: { document: file },
                        inputFiles: new Map([['document', handle]]),
                    })
                    assert.equal(result.success, success, result.markup.text)
                    assert.equal(result.markup.text, expected)
                } finally {
                    await storage.delete(handle)
                    await assert.rejects(storage.stat(handle))
                }
            }
            await count(Buffer.from('One short story takes six words.\n'), '6 words · 1 min at 200 wpm', true)
            await count(Buffer.from('word '.repeat(600)), '600 words · 3 min at 200 wpm', true)
            await count(Buffer.from('  '), 'Send a nonempty plain text file.', false)
            await count(Buffer.from([0xff]), 'Save the file as UTF-8 and try again.', false)
            const limit = 'Attach a .txt file up to 256 KiB.'
            await count(Buffer.from('text'), limit, false, 'sample.pdf')
            await count(Buffer.alloc(256 * 1024 + 1, 'a'), limit, false)
            await count(Buffer.alloc(256 * 1024, 'a'), '1 word · 1 min at 200 wpm', true)
        }
    } finally {
        await hub.terminate()
    }
}

mkdirSync(resolve(import.meta.dirname, 'build'), { recursive: true })
const root = mkdtempSync(resolve(import.meta.dirname, 'build/tutorial-'))
const cwd = process.cwd()
try {
    process.chdir(root)
    compileTutorial(root)
    checkEntrypoints(root)
    const mongo = await MongoMemoryServer.create()
    try {
        for (const name of bots) await checkBot(root, name, mongo.getUri(name))
    } finally {
        await mongo.stop()
    }
    console.log('All eight tutorial steps passed with Telegram polling disabled.')
} finally {
    process.chdir(cwd)
    rmSync(root, { recursive: true, force: true })
}
