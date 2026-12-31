/**
 * Capability keys for hub-tier objects. The RemoteCmdInvoker is owned by
 * the hub (per-dispatcher, per-UI), so its key lives here rather than in
 * @cmd-hub/transport.
 */
import { defineCapability } from '@cmd-hub/common'
import type { CapabilityKey, SessionSeed } from '@cmd-hub/common'
import type { RemoteCmdInvoker } from './ui/command-processor/remote-invoker'
import type { CommandCatalog } from './cmdhub/command-catalog'

export const CAP_RemoteCmdInvoker = defineCapability<RemoteCmdInvoker>('hub.remoteCmdInvoker')
export const CAP_CommandCatalog = defineCapability<CommandCatalog>('hub.commandCatalog')

/** Payload published by `FederationCapsMiddleware`. App-level federation
 *  requirements: validated essentials and (auto-filled or explicit) supported. */
export interface FederationRequiresPayload {
    readonly essential: ReadonlyArray<CapabilityKey<unknown>>
    readonly supported: ReadonlyArray<CapabilityKey<unknown>>
}

export const CAP_FederationRequires =
    defineCapability<FederationRequiresPayload>('hub.federationRequires')

/** Supplies only the data the selected command and node are authorized to receive. */
export type InvocationSessionSeeder = (request: {
    managerId: string
    command: string
    sessionId: string
    nodeId: string
}) => Promise<SessionSeed | undefined>

export const CAP_InvocationSessionSeeder =
    defineCapability<InvocationSessionSeeder>('hub.invocationSessionSeeder')
