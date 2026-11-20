import * as grpc from '@grpc/grpc-js'
import * as fs from 'fs'
import type { ServerUnaryCall, ServerDuplexStream } from '@grpc/grpc-js'
import type { FingerprintResolver } from './cmd-hub-service-impl'
import { InternalCertVerifier } from '../auth/internal-cert-verifier'

export interface HubTlsPaths {
    caCertPath: string
    hubCertPath: string
    hubKeyPath: string
}

export function hubServerCredentialsFromPaths(paths: HubTlsPaths): grpc.ServerCredentials {
    const ca = fs.readFileSync(paths.caCertPath)
    const cert = fs.readFileSync(paths.hubCertPath)
    const key = fs.readFileSync(paths.hubKeyPath)
    return grpc.ServerCredentials.createSsl(
        ca,
        [{ cert_chain: cert, private_key: key }],
        true, // require client cert
    )
}

export interface ClientTlsPaths {
    caCertPath: string
    nodeCertPath: string
    nodeKeyPath: string
}

export function nodeChannelCredentialsFromPaths(paths: ClientTlsPaths): grpc.ChannelCredentials {
    const ca = fs.readFileSync(paths.caCertPath)
    const cert = fs.readFileSync(paths.nodeCertPath)
    const key = fs.readFileSync(paths.nodeKeyPath)
    return grpc.credentials.createSsl(ca, key, cert)
}

/**
 * FingerprintResolver that reads the peer certificate from the gRPC call and
 * computes its SHA-256 fingerprint. Use this in production deployments; the
 * insecure default relies on a metadata header instead.
 */
export function mTlsFingerprintResolver(): FingerprintResolver {
    return (call: ServerUnaryCall<unknown, unknown> | ServerDuplexStream<unknown, unknown>) => {
        // grpc-js exposes the peer cert via the call's getPeer() helper only
        // as a string (e.g. "ipv4:1.2.3.4:port"); the actual cert is available
        // from the underlying http2 session. Cast through unknown because the
        // type is not in the public d.ts.
        const session = (call as unknown as {
            call: {
                stream?: {
                    session?: {
                        socket?: {
                            getPeerCertificate?: (detailed: boolean) => unknown
                        }
                    }
                }
            }
        }).call?.stream?.session?.socket
        const getter = session?.getPeerCertificate
        if (!getter) return null
        const certInfo = getter.call(session, true) as { raw?: Buffer } | undefined
        if (!certInfo?.raw) return null
        return fingerprintFromDer(certInfo.raw)
    }
}

/** Canonical fingerprint form: lowercase hex without colons or spaces, so
 *  a value pasted from `openssl x509 -fingerprint -sha256` still matches. */
export function normalizeFingerprint(raw: string): string {
    return raw.replace(/[:\s]/g, '').toLowerCase()
}

/** SHA-256 fingerprint (lowercase hex) of a DER certificate, or null if it
 *  can't be parsed. Same format as `fingerprint256` and the registry. */
export function fingerprintFromDer(raw: Buffer): string | null {
    try {
        return new InternalCertVerifier().fingerprint(derBufferToPem(raw))
    } catch {
        return null
    }
}

export interface HubClientTlsMaterial {
    ca: Buffer
    cert: Buffer
    key: Buffer
}

/** Reads the hub's CA + cert + key once; reused for every node channel. */
export function loadHubClientTls(paths: HubTlsPaths): HubClientTlsMaterial {
    return {
        ca: fs.readFileSync(paths.caCertPath),
        cert: fs.readFileSync(paths.hubCertPath),
        key: fs.readFileSync(paths.hubKeyPath),
    }
}

/** Channel options to pair with `hubToNodeCredentials`. Nodes usually
 *  register with an IP listen address, and Node's TLS refuses an IP as the
 *  ServerName; identity is checked by fingerprint, so a fixed name is safe. */
export const HUB_TO_NODE_CHANNEL_OPTIONS = { 'grpc.ssl_target_name_override': 'cmd-hub-node' } as const

/** Channel credentials for the hub dialing a node. The node's cert must
 *  chain to the CA AND match the fingerprint it registered with; host
 *  names are not checked (node certs carry the node name, not a host). */
export function hubToNodeCredentials(
    m: HubClientTlsMaterial,
    expectedNodeFingerprint: string,
): grpc.ChannelCredentials {
    return grpc.credentials.createSsl(m.ca, m.key, m.cert, {
        checkServerIdentity: (_host, cert) => {
            const fp = fingerprintFromDer(cert.raw)
            if (!expectedNodeFingerprint || fp !== expectedNodeFingerprint) {
                return new Error(
                    `node certificate fingerprint mismatch (expected ${expectedNodeFingerprint || '<none>'}, got ${fp ?? '<unreadable>'})`,
                )
            }
            return undefined
        },
    })
}

function derBufferToPem(der: Buffer): string {
    const base64 = der.toString('base64')
    const lines: string[] = []
    for (let i = 0; i < base64.length; i += 64) {
        lines.push(base64.slice(i, i + 64))
    }
    return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`
}
