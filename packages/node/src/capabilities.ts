/**
 * Capability keys for node-tier objects. CmdNodeApp and node-side
 * middlewares publish these; HubClientMiddleware + InvokeServerMiddleware
 * consume them.
 */
import { defineCapability, SESSION_SEED_CAPABILITY, MANAGED_SESSION_CAPABILITY, type INodeFileUploader } from '@cmd-hub/common'
import { NODE_PREFLIGHT_CAPABILITY, type CmdHubProto } from '@cmd-hub/transport'
import type { HubClient } from './runtime/hub-client'
import type { IExecutor, NodeGrpcServerHandle } from './runtime/invoke-server'
import type { MetricsCollector } from './manifest/metrics-collector'

/** Manifest this node publishes on Register. Built by CmdNodeApp from
 *  its registered services. Required by HubClientMiddleware. */
export const CAP_NodeManifest = defineCapability<CmdHubProto.NodeManifest>('node.manifest')

/** Executor bridging InvokeStart → a running service instance. Required
 *  by InvokeServerMiddleware. */
export const CAP_NodeExecutor = defineCapability<IExecutor>('node.executor')

/** The node's own gRPC server handle, once InvokeServerMiddleware has
 *  started it. */
export const CAP_NodeInvokeServer = defineCapability<NodeGrpcServerHandle>('node.invokeServer')

/** Listen address (host:port) of the node's own InvokeServer — sent to
 *  the hub on Register so it can dial back. */
export const CAP_NodeInvokeBoundAddress = defineCapability<string>('node.invokeBoundAddress')

/** SHA-256 fingerprint of the cert the InvokeServer serves with (TLS mode
 *  only). HubClientMiddleware compares it with the cert it registers with:
 *  the hub pins the registered cert when it dials back. */
export const CAP_NodeInvokeCertFingerprint = defineCapability<string>('node.invokeCertFingerprint')

/** Live HubClient instance (post-Register, with heartbeat running). */
export const CAP_NodeHubClient = defineCapability<HubClient>('node.hubClient')

/** MetricsCollector the heartbeat stream samples. */
export const CAP_NodeMetricsCollector = defineCapability<MetricsCollector>('node.metricsCollector')

/** Node-side file uploader. Issues write grants against the hub and
 *  PUTs bytes to the returned upload URL; consumed by BaseCommandService
 *  via `BaseCommandService.setFileUploader(...)`. */
export const CAP_NodeFileUploader = defineCapability<INodeFileUploader>('node.fileUploader')

export const CAP_NodePreflight = defineCapability<true>(NODE_PREFLIGHT_CAPABILITY)

export const CAP_NodeSessionSeed = defineCapability<true>(SESSION_SEED_CAPABILITY)

export const CAP_NodeManagedSession = defineCapability<true>(MANAGED_SESSION_CAPABILITY)
