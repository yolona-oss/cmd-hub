import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'

const args = process.argv.slice(2)
const published = args.includes('--published')
assert(args.every(arg => ['--offline', '--published'].includes(arg)), 'Usage: pnpm run check:sdk [--offline | --published]')
assert(!(published && args.includes('--offline')), 'Published checks require registry access')
const root = resolve(import.meta.dirname, '..')
const json = file => JSON.parse(readFileSync(join(root, file), 'utf8'))
const packages = [
    'packages/common', 'packages/transport', 'packages/core', 'packages/node',
    'plugins/storage/mongo', 'plugins/ui/telegram', 'plugins/ui/web',
].map(dir => ({ dir, ...json(dir + '/package.json') }))
const versions = Object.fromEntries(packages.map(pkg => [pkg.name, pkg.version]))
assert.equal(Object.keys(versions).length, packages.length, 'Duplicate SDK package names')
assert.equal(new Set(Object.values(versions)).size, 1, 'Expected one SDK version across all packages')
const filters = packages.flatMap(pkg => ['--filter', './' + pkg.dir])
const demoDir = 'examples/sales-report'
const integrationDir = 'tests/integration/telegram'
const demo = json(demoDir + '/package.json')
const integration = json(integrationDir + '/package.json')
const { packageManager } = json('package.json')
const env = { ...process.env }
delete env.NODE_PATH

function output(command, args, cwd = root) {
    return execFileSync(command, args, { cwd, env, encoding: 'utf8' }).trim()
}

function run(command, args, cwd = root) {
    execFileSync(command, args, { cwd, env, stdio: 'inherit' })
}

function checkManifest(pkg, manifest) {
    assert.equal(manifest.name, pkg.name)
    assert.equal(manifest.version, pkg.version)
    assert.equal(manifest.main, './build/src/index.js')
    assert.equal(manifest.types, './build/src/index.d.ts')
    const tag = /^\d+\.\d+\.\d+$/.test(pkg.version) ? 'latest' : 'next'
    assert.equal(manifest.publishConfig?.tag, tag, pkg.name + ' publication tag')
    assert(!manifest.private)
    const expected = { ...pkg.dependencies }
    for (const name of Object.keys(expected)) {
        if (!name.startsWith('@cmd-hub/')) continue
        assert(versions[name], 'Unexpected SDK dependency ' + name)
        expected[name] = versions[name]
    }
    assert.deepEqual(manifest.dependencies, expected, pkg.name + ' dependencies')
    assert.deepEqual(manifest.peerDependencies, pkg.peerDependencies)
    assert.deepEqual(manifest.peerDependenciesMeta, pkg.peerDependenciesMeta)
    assert(!JSON.stringify(manifest).includes('workspace:'), pkg.name + ' contains unresolved workspace references')
}

function checkArchive(pkg, filename) {
    const manifest = JSON.parse(output('tar', ['-xOf', filename, 'package/package.json']))
    checkManifest(pkg, manifest)

    // Match tracked sources so that missing generated bindings, old build files,
    // tests and local configuration all fail the same check.
    const expected = ['package.json', 'README.md']
    if (pkg.name === '@cmd-hub/ui-web') expected.push('build/src/public/index.html')
    const sources = output('git', ['ls-files', 'src'], join(root, pkg.dir)).split('\n')
    for (const file of sources) {
        if (!file.endsWith('.ts') || /\/(__tests__|__mocks__|__fixtures__|fixtures)\/|\.(test|spec)\.ts$/.test(file)) continue
        const base = 'build/' + file.slice(0, -3)
        expected.push(base + '.js', base + '.d.ts')
    }
    const files = output('tar', ['-tzf', filename]).split('\n')
    assert.deepEqual(files.sort(), expected.map(file => 'package/' + file).sort())
    const readme = output('tar', ['-xOf', filename, 'package/README.md'])
    assert(readme.includes(pkg.name), pkg.name + ' README must identify the package')
    const contents = execFileSync('tar', ['-xOzf', filename], { maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' })
    const credential = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b\d{8,12}:[\w-]{33,}|mongodb(?:\+srv)?:\/\/[^\s/]+@|\bnpm_[a-zA-Z0-9]{36,}/
    assert(!credential.test(contents), 'Possible embedded credential in ' + pkg.name)
    console.log(pkg.name, pkg.version, files.length, 'files checked')
}

function pack(dir) {
    run('pnpm', ['-r', ...filters, 'run', 'clean'])
    run('pnpm', ['-r', ...filters, 'run', 'build'])
    const archives = JSON.parse(output('pnpm', ['-r', ...filters, 'pack', '--pack-destination', dir, '--json']))
    assert.equal(archives.length, packages.length)
    return Object.fromEntries(packages.map(pkg => {
        const { filename } = archives.find(item => item.name === pkg.name)
        checkArchive(pkg, filename)
        return [pkg.name, 'file:./' + basename(filename)]
    }))
}

// Copy only tracked TypeScript, never credentials or local config.
function copySources(source, dir) {
    const files = output('git', ['ls-files', 'src'], join(root, source)).split('\n')
    for (const file of files.filter(file => file.endsWith('.ts'))) {
        mkdirSync(dirname(join(dir, file)), { recursive: true })
        copyFileSync(join(root, source, file), join(dir, file))
    }
}

function checkInstall(dir, sdk) {
    copySources(integrationDir, dir)
    copySources(demoDir, join(dir, 'demo'))
    writeFileSync(join(dir, 'demo/package.json'), JSON.stringify({
        name: demo.name, private: true, main: demo.main, types: demo.types,
    }))
    writeFileSync(join(dir, 'demo/tsconfig.json'), JSON.stringify({
        extends: '../tsconfig.json',
        compilerOptions: { rootDir: '.', outDir: 'build', declaration: true },
        include: ['src/**/*.ts'],
    }))
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
        name: 'cmd-hub-sdk-check', private: true, packageManager,
        dependencies: { ...demo.dependencies, ...integration.dependencies, ...sdk, [demo.name]: 'link:./demo' },
        // mongodb-memory-server exposes semver in its public declarations.
        devDependencies: { ...integration.devDependencies, '@types/semver': '^7.8.0' },
        ...(published ? {} : { pnpm: { overrides: sdk } }),
    }))
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({
        compilerOptions: {
            strict: true, target: 'ES2022', module: 'CommonJS', esModuleInterop: true,
            experimentalDecorators: true, emitDecoratorMetadata: true, rootDir: '.', outDir: 'build',
        },
        include: ['src/**/*.ts'],
    }))
    // pnpm run can pass the workspace's hoisted linker through the environment.
    run('pnpm', [
        'install', '--ignore-scripts', '--config.node-linker=isolated', '--config.hoist=false',
        '--config.shamefully-hoist=false', '--config.auto-install-peers=false',
        ...(published ? [] : args),
    ], dir)
    assert(!existsSync(join(dir, 'node_modules/.pnpm/node_modules')), 'Unexpected hoisted dependencies')

    const consumer = createRequire(join(dir, 'package.json'))
    for (const pkg of packages) {
        const base = realpathSync(join(dir, 'node_modules', pkg.name))
        assert(relative(dir, base).startsWith('node_modules' + sep + '.pnpm' + sep), 'Expected isolated install of ' + pkg.name)
        checkManifest(pkg, consumer(pkg.name + '/package.json'))
        assert.equal(consumer.resolve(pkg.name), resolve(base, pkg.main))
        assert(existsSync(resolve(base, pkg.types)))
        const api = consumer(pkg.name)
        const key = pkg.name.slice('@cmd-hub/'.length).replaceAll('-', '_').toUpperCase() + '_VERSION'
        if (key in api) assert.equal(api[key], pkg.version)
        if (pkg.name === '@cmd-hub/ui-web') assert(existsSync(join(base, 'build/src/public/index.html')))
        const local = createRequire(join(base, 'package.json'))
        for (const dep of Object.keys(pkg.dependencies).filter(name => name in versions)) {
            assert.equal(local.resolve(dep), consumer.resolve(dep), pkg.name + ' loads a second copy of ' + dep)
        }
    }
    run(process.execPath, ['node_modules/typescript/bin/tsc', '--project', 'demo'], dir)
    run(process.execPath, ['node_modules/typescript/bin/tsc'], dir)
    run(process.execPath, ['build/src/smoke.js', '--suite', 'telegram-release'], dir)
}

const temp = mkdtempSync(join(tmpdir(), 'cmd-hub-sdk-'))
try {
    const sdk = published ? versions : pack(temp)
    checkInstall(temp, sdk)
    if (!published) {
        const local = join(root, '.local')
        mkdirSync(local, { recursive: true })
        const dest = mkdtempSync(join(local, 'sdk-'))
        for (const spec of Object.values(sdk)) {
            const file = basename(spec)
            copyFileSync(join(temp, file), join(dest, file))
        }
        console.log('Verified archives saved in', relative(root, dest))
    } else {
        console.log('Published SDK consumer passed')
    }
} finally {
    rmSync(temp, { recursive: true, force: true })
}
