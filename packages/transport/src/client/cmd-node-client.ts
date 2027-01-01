import type { InvokeClient, InvokeServer, InvokeStart, PreflightRequest, PreflightResponse } from '../grpc/generated/cmd_node'

export const NODE_PREFLIGHT_CAPABILITY = 'cmd-hub.invocation.preflight.v1'

export interface PreflightOptions {
    timeoutMs?: number
    signal?: AbortSignal
}

export interface InvocationHandle {
    readonly sessionId: string
    /** Send a reverse-channel message to the node (intercom, cancel). */
    send(msg: InvokeClient): Promise<void>
    /** Async iterator of InvokeServer events produced by the node. */
    events(): AsyncIterable<InvokeServer>
    /** True when the stream ended with a transport failure. */
    interrupted?(): boolean
    /** Explicit cancel — equivalent to send({ cancel: { reason } }) + close. */
    cancel(reason: string): Promise<void>
}

export interface ICmdNodeClient {
    /** Call only for nodes advertising NODE_PREFLIGHT_CAPABILITY.
     *  An unsupported peer returns undefined. Transport failures reject. */
    preflight?(nodeId: string, request: PreflightRequest, options?: PreflightOptions): Promise<PreflightResponse | undefined>
    invoke(nodeId: string, start: InvokeStart): Promise<InvocationHandle>
    /** Signal a node to reload a ConfigRegistry module from persistent
     *  storage. Optional: implementations may return a rejected promise
     *  (legacy Fake client) when the RPC isn't wired. Hub-side code that
     *  fans out config changes should swallow errors per-node. */
    configReload?(nodeId: string, moduleName: string): Promise<void>
}
