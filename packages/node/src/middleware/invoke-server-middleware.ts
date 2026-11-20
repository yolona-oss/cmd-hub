import * as grpc from '@grpc/grpc-js'
import * as fs from 'fs'
import { z } from 'zod'
import {
    IAppMiddleware,
    ConfigContributor,
    Phase,
    AppLike,
    readConfigSlice,
    log,
    CAP_NodeUiMessageRegistry,
    requireCap,
    requireConfigKeys,
} from '@cmd-hub/common'
import { mTlsFingerprintResolver, normalizeFingerprint, fingerprint256 } from '@cmd-hub/transport'
import {
    startNodeGrpcServer,
    makeInvokeServerImpl,
    type NodeGrpcServerHandle,
    type MakeInvokeServerImplOptions,
} from '../runtime/invoke-server'
import {
    CAP_NodeExecutor,
    CAP_NodeInvokeServer,
    CAP_NodeInvokeBoundAddress,
    CAP_NodeInvokeCertFingerprint,
} from '../capabilities'

export const InvokeServerConfigSchema = z.object({
    bindAddress: z.string().min(1),
    /** SHA-256 fingerprint of the hub cert (printed by `npx cmd-hub hub-cert`).
     *  Only a caller presenting this cert may invoke commands. */
    hubCertFingerprint: z.string().default('')
        .transform(normalizeFingerprint)
        .refine((v) => v === '' || /^[0-9a-f]{64}$/.test(v), {
            message: 'must be a SHA-256 fingerprint: 64 hex characters (colons allowed)',
        }),
    tls: z.object({
        caCertPath: z.string().default(''),
        certPath: z.string().default(''),
        keyPath: z.string().default(''),
    }).default({}),
})

export type InvokeServerConfig = z.infer<typeof InvokeServerConfigSchema>

export interface InvokeServerMiddlewareOptions {
    /** Serve without TLS. Anyone who can reach the port can invoke
     *  commands — local development and tests only. */
    insecure?: boolean
    /** Test-only: override server credentials (skips the hub check). */
    credentials?: grpc.ServerCredentials
}

/**
 * Starts the node's own gRPC server — the one the hub dials into to open
 * `Invoke` bidi streams. Installs in the Transport phase so HubClientMiddleware
 * (Services phase) sees a bound listen address before calling Register.
 *
 * Required capabilities:
 *   CAP_NodeExecutor — provided by CmdNodeApp before super.Initialize().
 *
 * Published capabilities:
 *   CAP_NodeInvokeServer — the NodeGrpcServerHandle
 *   CAP_NodeInvokeBoundAddress — actual bound `host:port` (picked by the
 *                                kernel when `bindAddress` used port 0).
 */
export class InvokeServerMiddleware implements IAppMiddleware, ConfigContributor {
    readonly name = 'InvokeServerMiddleware'
    readonly phase = Phase.Transport
    readonly namespace = 'invokeServer'
    readonly schema = InvokeServerConfigSchema

    private handle: NodeGrpcServerHandle | null = null

    constructor(private readonly opts: InvokeServerMiddlewareOptions = {}) {}

    async install(app: AppLike): Promise<void> {
        const cfg = readConfigSlice(app, this)
        const executor = app.get(CAP_NodeExecutor)
        if (!executor) {
            throw new Error(
                'InvokeServerMiddleware requires CAP_NodeExecutor — ' +
                'CmdNodeApp must build it before install()',
            )
        }

        let credentials: grpc.ServerCredentials
        let authorizeCall: MakeInvokeServerImplOptions['authorizeCall']
        if (this.opts.credentials) {
            credentials = this.opts.credentials
        } else if (this.opts.insecure) {
            log.warn('InvokeServer: running WITHOUT TLS (insecure: true) — anyone who can reach this port can invoke commands')
            credentials = grpc.ServerCredentials.createInsecure()
        } else {
            const { caCertPath, certPath, keyPath } = cfg.tls
            requireConfigKeys('InvokeServerMiddleware', {
                'invokeServer.tls.caCertPath': caCertPath,
                'invokeServer.tls.certPath': certPath,
                'invokeServer.tls.keyPath': keyPath,
                'invokeServer.hubCertFingerprint': cfg.hubCertFingerprint,
            }, 'required unless the middleware is created with { insecure: true }')
            const certPem = fs.readFileSync(certPath)
            credentials = grpc.ServerCredentials.createSsl(
                fs.readFileSync(caCertPath),
                [{ cert_chain: certPem, private_key: fs.readFileSync(keyPath) }],
                true, // require client cert
            )
            app.provide(CAP_NodeInvokeCertFingerprint, fingerprint256(certPem.toString('utf8')))
            const peerFingerprint = mTlsFingerprintResolver()
            authorizeCall = (call) => peerFingerprint(call) === cfg.hubCertFingerprint
        }
        const nodeUiMessageRegistry = requireCap(
            app,
            CAP_NodeUiMessageRegistry,
            'InvokeServerMiddleware: framework-provided cap not present (Application.Initialize must run first)',
        )
        this.handle = await startNodeGrpcServer({
            bindAddress: cfg.bindAddress,
            credentials,
            impl: makeInvokeServerImpl({ executor, nodeUiMessageRegistry, authorizeCall }),
        })

        app.provide(CAP_NodeInvokeServer, this.handle)
        app.provide(CAP_NodeInvokeBoundAddress, this.handle.boundAddress)
        log.info(`InvokeServer: gRPC bound at ${this.handle.boundAddress} (tls=${authorizeCall !== undefined})`)
    }

    async uninstall(app: AppLike): Promise<void> {
        if (this.handle) {
            try { await this.handle.shutdown() } catch { /* ignore */ }
            this.handle = null
        }
        app.revoke(CAP_NodeInvokeServer)
        app.revoke(CAP_NodeInvokeBoundAddress)
        app.revoke(CAP_NodeInvokeCertFingerprint)
    }
}
