import { fork } from 'node:child_process'
import { once } from 'node:events'
import { Phase, type Application } from '@cmd-hub/common'

// Only forked workers use IPC. The identity itself stays in the private node file.
export const notifyParent = {
    phase: Phase.UI,
    install(node: Application) {
        if (!process.send) return
        if (!process.connected) throw new Error('Parent disconnected before registration.')
        process.once('disconnect', () => void node.terminate())
        process.send('ready')
    },
    uninstall() {
        if (process.connected) process.disconnect()
    },
}

export async function launchNode(
    hub: Application,
    file: string,
    entry = require.resolve('../node/index'),
    args: string[] = [],
) {
    const child = fork(entry, ['--identity', file, ...args], { env: {}, execArgv: [] })
    let timer: NodeJS.Timeout | undefined
    try {
        await new Promise<void>((resolve, reject) => {
            timer = setTimeout(() => reject(new Error('Worker registration timed out.')), 20_000)
            child.once('error', reject)
            child.once('exit', () => reject(new Error('Worker exited before registration.')))
            child.once('message', message => { if (message === 'ready') resolve() })
        })
    } catch (error) {
        child.kill('SIGKILL')
        throw error
    } finally {
        clearTimeout(timer)
    }

    const unexpectedExit = () => {
        console.error('Sales worker exited unexpectedly.')
        process.exitCode = 1
        void hub.terminate()
    }
    child.once('exit', unexpectedExit)
    return async () => {
        child.off('exit', unexpectedExit)
        if (child.exitCode !== null || child.signalCode !== null) return
        const done = once(child, 'exit')
        if (child.connected) child.disconnect()
        const timeout = setTimeout(() => child.kill('SIGKILL'), 5000)
        try { await done } finally { clearTimeout(timeout) }
    }
}
