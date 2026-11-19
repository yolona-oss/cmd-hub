import { walkArgLeaves, type ArgTree } from '@cmd-hub/common'

/** Names a user may write as `name=value`: each leaf's full path and its
 *  last segment (`ai/model` and `model`). */
function leafNames(tree: ArgTree | undefined): Set<string> {
    const names = new Set<string>()
    if (!tree) return names
    for (const { path, pathKey } of walkArgLeaves(tree)) {
        if (!pathKey) continue
        names.add(pathKey)
        names.add(path[path.length - 1])
    }
    return names
}

/** Splits what the user typed after the command into tokens and rewrites
 *  `name=value` into `--name value` when `name` is one of the command's
 *  leaves, so the builder grammar stays one shape. Anything else — URLs
 *  with query strings, values that merely contain `=` — passes through. */
export function tokenizeCommandArgs(text: string, tree: ArgTree | undefined): string[] {
    const names = leafNames(tree)
    return text.trim().split(/\s+/).filter(Boolean).flatMap((tok) => {
        if (tok.startsWith('-')) return [tok]
        const eq = tok.indexOf('=')
        if (eq <= 0) return [tok]
        const name = tok.slice(0, eq)
        if (!names.has(name)) return [tok]
        return [`--${name}`, tok.slice(eq + 1)]
    })
}
