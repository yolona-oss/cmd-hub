import * as grpc from '@grpc/grpc-js'
import * as fs from 'fs'
import { isIP } from 'net'
import { z } from 'zod'
import {
    IAppMiddleware,
    ConfigContributor,
    Phase,
    AppLike,
    readConfigSlice,
    log,
    BaseCommandService,
    requireConfigKeys,
} from '@cmd-hub/common'
import { nodeChannelCredentialsFromPaths, fingerprint256 } from '@cmd-hub/transport'
import { HubClient, IHubServiceClient } from '../runtime/hub-client'
import { NodeFileUploader } from '../runtime/file-uploader'
import { MetricsCollector } from '../manifest/metrics-collector'
import {
    CAP_NodeManifest,
    CAP_NodeInvokeBoundAddress,
    CAP_NodeHubClient,
    CAP_NodeMetricsCollector,
    CAP_NodeFileUploader,
    CAP_NodeInvokeCertFingerprint,
} from '../capabilities'

export const HubConfigSchema = z.object({
    address: z.string().min(1),
    token: z.string().min(1),
    nodeId: z.string().min(1),
    nodeName: z.string().min(1),
    version: z.string().min(1),
    certFingerprint: z.string().default(''),
    heartbeatIntervalMs: z.number().int().positive().optional(),
    tls: z.object({
        caCertPath: z.string().default(''),
        certPath: z.string().default(''),
        keyPath: z.string().default(''),
        /** DNS name from the hub cert to verify against. Required when
         *  `address` is an IP: Node's TLS refuses an IP as the ServerName. */
        serverName: z.string().default(''),
    }).default({}),
})

export type HubConfig = z.infer<typeof HubConfigSchema>

export interface HubClientMiddlewareOptions {
    /** Test-only: inject a pre-built hub client shim instead of dialing the address. */
    clientOverride?: IHubServiceClient
    /** Test-only: override gRPC channel credentials. */
    credentials?: grpc.ChannelCredentials
    /** Dial the hub without TLS — local development and tests only. */
    insecure?: boolean
    /**
     * Test-only: skip Register + Heartbeat. Used by CmdNodeApp unit tests to
     * exercise middleware plumbing without network I/O.
     */
    skipNetwork?: boolean
    /** Test-only: override the MetricsCollector instance. */
    metricsOverride?: MetricsCollector
}

/**
 * Connects the node to its hub during the Services phase: constructs a
 * `HubClient` pointed at `cfg.hub.address`, calls `Register` with the node's
 * manifest, then starts the heartbeat stream.
 *
 * Required capabilities:
 *   CAP_NodeManifest — built by CmdNodeApp from registered services.
 *
 * Optional capabilities (listen address is '' if absent — useful in tests):
 *   CAP_NodeInvokeBoundAddress — populated by InvokeServerMiddleware.
 *
 * Published capabilities:
 *   CAP_NodeHubClient — the live `HubClient`.
 *   CAP_NodeMetricsCollector — MetricsCollector feeding the heartbeat stream.
 */
export class HubClientMiddleware implements IAppMiddleware, ConfigContributor {
    readonly name = 'HubClientMiddleware'
    readonly phase = Phase.Services
    readonly namespace = 'hub'
    readonly schema = HubConfigSchema

    private client: HubClient | null = null
    private metrics: MetricsCollector | null = null

    constructor(private readonly opts: HubClientMiddlewareOptions = {}) {}

    async install(app: AppLike): Promise<void> {
        if (app.has(CAP_NodeHubClient)) {
            throw new Error('A cmd-node can connect to only one hub')
        }
        const cfg = readConfigSlice(app, this)
        const listenAddress = app.get(CAP_NodeInvokeBoundAddress) ?? ''
        const manifest = app.get(CAP_NodeManifest)
        if (!manifest) {
            throw new Error(
                'HubClientMiddleware requires CAP_NodeManifest — ' +
                'CmdNodeApp must build it before install()',
            )
        }

        this.metrics = this.opts.metricsOverride ?? new MetricsCollector()
        this.metrics.start()

        this.client = new HubClient({
            address: cfg.address,
            token: cfg.token,
            nodeId: cfg.nodeId,
            listenAddress,
            certFingerprint: cfg.certFingerprint || undefined,
            heartbeatIntervalMs: cfg.heartbeatIntervalMs,
            credentials: this.resolveCredentials(cfg, app),
            channelOptions: this.resolveChannelOptions(cfg),
            client: this.opts.clientOverride,
        })

        app.provide(CAP_NodeHubClient, this.client)
        app.provide(CAP_NodeMetricsCollector, this.metrics)

        const fileUploader = new NodeFileUploader({
            hubClient: this.client,
            nodeId: cfg.nodeId,
        })
        app.provide(CAP_NodeFileUploader, fileUploader)
        BaseCommandService.setFileUploader(fileUploader)

        if (this.opts.skipNetwork) return

        log.info(
            `HubClient: registering ${cfg.nodeId} (${cfg.nodeName} v${cfg.version}) ` +
            `with hub at ${cfg.address}; ` +
            `published caps: ${manifest.publishedCapabilities.length} ` +
            `(${manifest.publishedCapabilities.join(', ') || 'none'}); ` +
            `commands: ${manifest.commands.length}`,
        )
        await this.client.connect(manifest, this.metrics)
    }

    private resolveCredentials(cfg: HubConfig, app: AppLike): grpc.ChannelCredentials | undefined {
        if (this.opts.clientOverride || this.opts.credentials) return this.opts.credentials
        if (this.opts.insecure) {
            log.warn('HubClient: dialing the hub WITHOUT TLS (insecure: true)')
            return grpc.credentials.createInsecure()
        }
        const { caCertPath, certPath, keyPath } = cfg.tls
        requireConfigKeys('HubClientMiddleware', {
            'hub.tls.caCertPath': caCertPath,
            'hub.tls.certPath': certPath,
            'hub.tls.keyPath': keyPath,
        }, 'required unless the middleware is created with { insecure: true }')
        // The hub pins the cert we register with when it dials our invoke
        // server back; serving a different cert makes every invoke fail.
        const invokeFp = app.get(CAP_NodeInvokeCertFingerprint)
        if (invokeFp && invokeFp !== fingerprint256(fs.readFileSync(certPath, 'utf8'))) {
            log.warn(
                'HubClient: hub.tls.certPath and invokeServer.tls.certPath are different certificates — ' +
                'the hub pins the one used to register, so its calls to this node will be refused. Use the same node cert for both.',
            )
        }
        return nodeChannelCredentialsFromPaths({ caCertPath, nodeCertPath: certPath, nodeKeyPath: keyPath })
    }

    /** With TLS, an IP hub address needs a DNS name to verify the hub cert
     *  against; fail at startup rather than on the first Register. */
    private resolveChannelOptions(cfg: HubConfig): grpc.ChannelOptions | undefined {
        if (this.opts.clientOverride || this.opts.credentials || this.opts.insecure) return undefined
        if (cfg.tls.serverName) return { 'grpc.ssl_target_name_override': cfg.tls.serverName }
        const host = cfg.address.replace(/^\[|\]?:\d+$/g, '')
        if (isIP(host) !== 0) {
            throw new Error(
                `HubClientMiddleware: hub.address "${cfg.address}" is an IP address; set hub.tls.serverName ` +
                'to a DNS name from the hub certificate (one of the --host values given to npx cmd-hub hub-cert)',
            )
        }
        return undefined
    }

    async uninstall(app: AppLike): Promise<void> {
        if (this.client) {
            try { await this.client.close() } catch { /* ignore */ }
            this.client = null
        }
        if (this.metrics) {
            try { this.metrics.stop() } catch { /* ignore */ }
            this.metrics = null
        }
        app.revoke(CAP_NodeHubClient)
        app.revoke(CAP_NodeMetricsCollector)
        app.revoke(CAP_NodeFileUploader)
    }
}
