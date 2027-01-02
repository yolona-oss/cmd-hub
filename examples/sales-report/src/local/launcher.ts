import { fork, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'
import type { CmdHubApp } from '@cmd-hub/core'
import type { NodeLaunch } from '../node/worker'

export async function withLocalHub(
    hub: CmdHubApp,
    prepare: () => Promise<NodeLaunch | undefined>,
    work: (child?: ChildProcess) => Promise<void>,
    workerPath = path.join(__dirname, '../node/worker.js'),
): Promise<void> {
    let child: ChildProcess | undefined
    try {
        await hub.Initialize()
        const launch = await prepare()
        if (launch) {
            child = fork(workerPath)
            await waitForNode(child, launch)
        }
        await hub.run()
        await work(child)
    } finally {
        try {
            if (child) await stopNode(child)
        } finally {
            await hub.terminate()
        }
    }
}

async function waitForNode(child: ChildProcess, launch: NodeLaunch) {
    let timer: NodeJS.Timeout | undefined
    try {
        await new Promise<void>((resolve, reject) => {
            timer = setTimeout(() => reject(new Error('The node did not register in time.')), 20_000)
            child.once('message', message => { if (message === 'ready') resolve() })
            child.once('error', reject)
            child.once('exit', () => reject(new Error('The node exited before registration.')))
            child.send(launch, error => { if (error) reject(error) })
        })
    } finally {
        clearTimeout(timer)
    }
}

async function stopNode(child: ChildProcess) {
    if (child.exitCode !== null || child.signalCode !== null) return
    const done = once(child, 'exit')
    if (child.connected) child.disconnect()
    const timer = setTimeout(() => child.kill('SIGTERM'), 4000)
    try { await done } finally { clearTimeout(timer) }
}

export function waitForStop(child?: ChildProcess): Promise<void> {
    return new Promise((resolve, reject) => {
        const cleanup = () => {
            process.off('SIGINT', stop)
            process.off('SIGTERM', stop)
            child?.off('exit', exit)
        }
        const stop = () => { cleanup(); resolve() }
        const exit = () => { cleanup(); reject(new Error('The node exited.')) }
        if (child && (child.exitCode !== null || child.signalCode !== null)) return exit()
        process.once('SIGINT', stop)
        process.once('SIGTERM', stop)
        child?.once('exit', exit)
    })
}
