import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { sdkDirectories } from './lib/sdk-packages.mjs'

const root = resolve(import.meta.dirname, '..')
const { version } = JSON.parse(readFileSync(resolve(root, 'packages/common/package.json'), 'utf8'))
const tag = version.includes('-') ? 'next' : 'latest'

for (const dir of sdkDirectories) {
    const manifest = resolve(root, dir, 'package.json')
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
    pkg.version = version
    pkg.publishConfig.tag = tag
    writeFileSync(manifest, JSON.stringify(pkg, null, 4) + '\n')

    const index = resolve(root, dir, 'src/index.ts')
    const source = readFileSync(index, 'utf8')
    const updated = source.replace(/^(export const [A-Z_]+_VERSION = )'[^']+'/m, `$1'${version}'`)
    if (source !== updated) writeFileSync(index, updated)
}
