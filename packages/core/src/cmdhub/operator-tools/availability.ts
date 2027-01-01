import { CmdArg, type NodeRecord } from '@cmd-hub/common'
import { eligibleForUI } from '@cmd-hub/transport'
import { observedHubUrl } from '../access-policy'
import { nodeCommandBlock } from '../node-eligibility'
import type { AdminCommands } from '../operator-tools'

class AvailabilityArgs {
    @CmdArg({ description: 'Page number starting at 1', position: 1 })
    page?: string
}

// Leave space for the heading and navigation within a single Telegram message.
const PAGE_SIZE = 15
function label(value: string): string {
    const text = value.replace(/\s+/g, ' ').trim()
    return text.length > 90 ? text.slice(0, 89) + '…' : text
}

async function probe(url: string, index: number): Promise<string> {
    const name = `Hub ${index + 1}`
    const target = observedHubUrl(url)
    if (!target) return `${name} · invalid configuration`
    const display = `${name} · ${label(target.origin)}`
    try {
        const response = await fetch(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(3000) })
        return `${display} · reachable (${response.status})`
    } catch {
        return `${display} · unreachable`
    }
}

function reportRows(deps: ReturnType<AdminCommands['deps']>, nodes: NodeRecord[], ui: string) {
    const { manifests, catalog, hubs } = deps
    const records = new Map(nodes.map(node => [node.nodeId, node]))
    const rows: (string | (() => Promise<string>))[] = []
    for (const [id, node] of [...records].sort(([a], [b]) => a.localeCompare(b))) {
        const connection = manifests?.getManifest(id) ? 'connected' : 'offline'
        rows.push(`Node ${label(node.nodeName)} · ${label(id)} · ${node.state} · ${connection}`)
    }

    // The pool omits declarations rejected at admission. Keep their advertised
    // names so an operator can distinguish a mismatch from an offline node.
    const offers = new Map<string, Set<string>>()
    for (const manifest of manifests?.listManifests() ?? []) {
        for (const { name } of manifest.commands) {
            if (!offers.has(name)) offers.set(name, new Set())
            offers.get(name)!.add(manifest.nodeId)
        }
    }
    const commands = new Set([...offers.keys(), ...Array.from(catalog.list(), cmd => cmd.name)])
    for (const command of [...commands].sort()) {
        const members = new Map(manifests?.getPool().members(command).map(member => [member.nodeId, member]))
        const name = '/' + label(command)
        let available = false
        const providers: string[] = []
        for (const id of [...offers.get(command) ?? []].sort()) {
            const member = members.get(id)
            let reason: string | undefined = nodeCommandBlock(records.get(id), command)
            if (!member) reason ??= 'incompatible with catalog'
            else if (!eligibleForUI(member, ui)) reason ??= 'incompatible with interface'
            if (!reason) available = true
            providers.push(`${name} · ${label(id)} · ${reason ?? 'eligible'}`)
        }
        if (!available) rows.push(`${name} · no eligible provider`)
        rows.push(...providers)
    }
    hubs.forEach((url, index) => rows.push(() => probe(url, index)))
    return rows
}

export function registerAvailability({ dispatcher, authorized, deps }: AdminCommands): void {
    dispatcher.registerAdministrative({
        command: { command: 'admin_availability', description: 'Check hub and command availability', args: AvailabilityArgs },
        invokable: async (args, ctx, ui) => {
            const channel = ui.ContextType()
            if (!await authorized(ctx, channel)) return
            if (channel === 'telegram' && (ctx as { chat?: { type?: string } }).chat?.type !== 'private') {
                await ctx.reply('Open a private chat to check availability.')
                return
            }
            const current = deps()
            const rows = reportRows(current, await current.registry?.list() ?? [], channel)
            const total = Math.max(1, Math.ceil(rows.length / PAGE_SIZE))
            const requested = Number(args.get('page') ?? 1)
            const page = Number.isSafeInteger(requested) && requested >= 1 && requested <= total ? requested : 1
            const lines = await Promise.all(rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)
                .map(row => typeof row === 'string' ? row : row()))
            if (!await authorized(ctx, channel)) return
            if (!lines.length) lines.push('No nodes or hubs configured.')
            if (page > 1) lines.push(`Previous /admin_availability ${page - 1}`)
            if (page < total) lines.push(`Next /admin_availability ${page + 1}`)
            await ctx.reply([`Availability · page ${page}/${total}`, ...lines].join('\n'))
        },
    })
}
