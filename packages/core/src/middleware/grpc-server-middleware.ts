import * as grpc from '@grpc/grpc-js'
import { z } from 'zod'
import {
    IAppMiddleware,
    ConfigContributor,
    Phase,
    AppLike,
    readConfigSlice,
    requireCap,
    log,
    CAP_FileBackend,
    CAP_NodeRecordRepo,
    requireConfigKeys,
} from '@cmd-hub/common'
import {
    startHubGrpcServer,
    type HubGrpcServerHandle,
    CmdNodeRegistry,
    ManifestAggregator,
    FileService,
    MetricStore,
    InternalTokenVerifier,
    InMemoryChannelResolver,
    hubServerCredentialsFromPaths,
    mTlsFingerprintResolver,
    CmdHubProto,
    CAP_CmdNodeRegistry,
    CAP_ManifestAggregator,
    CAP_FileService,
    CAP_MetricStore,
    CAP_NodeChannelResolver,
    CAP_GrpcBoundAddress,
    DEFAULT_MAX_GRANT_BYTES,
    loadHubClientTls,
    hubToNodeCredentials,
    HUB_TO_NODE_CHANNEL_OPTIONS,
} from '@cmd-hub/transport'
import { CAP_CommandCatalog } from '../capabilities'

export interface GrpcServerMiddlewareOptions {
    /** Test-only flag: use ServerCredentials.createInsecure() instead of mTLS. */
    insecure?: boolean
}

/** Hub-side gRPC server. Reads `grpc.{bindAddress,maxGrantBytes,tls.*}`; TLS
 *  paths are required unless `opts.insecure` is set. The same hub cert
 *  (issued with `npx cmd-hub hub-cert`) authenticates the hub when it dials
 *  nodes back, and each node's cert is pinned to the fingerprint it
 *  registered with. */
export class GrpcServerMiddleware implements IAppMiddleware, ConfigContributor {
    readonly name = 'GrpcServerMiddleware'
    readonly phase = Phase.Transport
    readonly namespace = 'grpc'
    readonly schema = z.object({
        bindAddress: z.string().min(1),
        maxGrantBytes: z.number().int().positive().default(DEFAULT_MAX_GRANT_BYTES),
        tls: z.object({
            caCertPath: z.string().default(''),
            serverCertPath: z.string().default(''),
            serverKeyPath: z.string().default(''),
        }).default({}),
    })

    private _handle: HubGrpcServerHandle | null = null

    constructor(private readonly opts: GrpcServerMiddlewareOptions = {}) {}

    async install(app: AppLike): Promise<void> {
        const cfg = readConfigSlice(app, this)

        const fileBackend = requireCap(
            app, CAP_FileBackend,
            'GrpcServerMiddleware needs a file-backend middleware that provides CAP_FileBackend before it',
        )
        const nodeRepo = requireCap(
            app, CAP_NodeRecordRepo,
            'GrpcServerMiddleware needs a storage middleware that provides CAP_NodeRecordRepo before it',
        )

        if (!this.opts.insecure) {
            requireConfigKeys('GrpcServerMiddleware', {
                'grpc.tls.caCertPath': cfg.tls.caCertPath,
                'grpc.tls.serverCertPath': cfg.tls.serverCertPath,
                'grpc.tls.serverKeyPath': cfg.tls.serverKeyPath,
            }, 'issue them with npx cmd-hub ca-init / hub-cert, or create the middleware with { insecure: true }')
        }

        const registry = new CmdNodeRegistry({ tokens: new InternalTokenVerifier(), repo: nodeRepo })
        const catalog = app.get(CAP_CommandCatalog)
        const aggregator = new ManifestAggregator(catalog?.admission.bind(catalog))
        const metrics = new MetricStore()
        const fileService = new FileService(fileBackend)
        // Fingerprint each node registered with; the hub pins it when dialing back.
        const nodeFingerprints = new Map<string, string>()
        const hubTls = this.opts.insecure ? null : loadHubClientTls({
            caCertPath: cfg.tls.caCertPath,
            hubCertPath: cfg.tls.serverCertPath,
            hubKeyPath: cfg.tls.serverKeyPath,
        })
        const resolver = new InMemoryChannelResolver((addr, nodeId) => hubTls
            ? new CmdHubProto.CmdNodeServiceClient(
                addr,
                hubToNodeCredentials(hubTls, nodeFingerprints.get(nodeId) ?? ''),
                HUB_TO_NODE_CHANNEL_OPTIONS,
            )
            : new CmdHubProto.CmdNodeServiceClient(addr, grpc.credentials.createInsecure()))

        const credentials = this.opts.insecure
            ? grpc.ServerCredentials.createInsecure()
            : hubServerCredentialsFromPaths({
                caCertPath: cfg.tls.caCertPath,
                hubCertPath: cfg.tls.serverCertPath,
                hubKeyPath: cfg.tls.serverKeyPath,
            })
        const fpResolver = this.opts.insecure ? undefined : mTlsFingerprintResolver()

        this._handle = await startHubGrpcServer({
            bindAddress: cfg.bindAddress,
            credentials,
            registry,
            aggregator,
            fileService,
            metrics,
            resolveFingerprint: fpResolver,
            maxGrantBytes: cfg.maxGrantBytes,
            onNodeRegistered: (nodeId, addr, fingerprint) => {
                nodeFingerprints.set(nodeId, fingerprint)
                resolver.attach(nodeId, addr)
            },
            onNodeDisconnected: (nodeId) => {
                // Detach BOTH so a reconnect doesn't hit "already attached"
                // and get the node demoted to DISABLED.
                resolver.detach(nodeId)
                aggregator.detach(nodeId)
                nodeFingerprints.delete(nodeId)
            },
        })

        log.info(`GrpcServerMiddleware: hub gRPC bound at ${this._handle.boundAddress} (insecure=${!!this.opts.insecure})`)
        app.provide(CAP_CmdNodeRegistry, registry)
        app.provide(CAP_ManifestAggregator, aggregator)
        app.provide(CAP_FileService, fileService)
        app.provide(CAP_MetricStore, metrics)
        app.provide(CAP_NodeChannelResolver, resolver)
        app.provide(CAP_GrpcBoundAddress, this._handle.boundAddress)
    }

    async uninstall(app: AppLike): Promise<void> {
        if (this._handle) {
            await this._handle.shutdown()
            this._handle = null
        }
        const resolver = app.get(CAP_NodeChannelResolver)
        if (resolver) {
            try { resolver.clear() } catch { /* ignore */ }
        }
        app.revoke(CAP_CmdNodeRegistry)
        app.revoke(CAP_ManifestAggregator)
        app.revoke(CAP_FileService)
        app.revoke(CAP_MetricStore)
        app.revoke(CAP_NodeChannelResolver)
        app.revoke(CAP_GrpcBoundAddress)
    }
}
