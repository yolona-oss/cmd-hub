import * as forge from 'node-forge'
import { createCA, signHubCert, fingerprint256 } from '../../ca'
import { fingerprintFromDer } from '../../grpc-server/tls'

describe('signHubCert', () => {
    const ca = createCA('test-ca')

    it('issues a cert usable for both server and client auth with SANs', () => {
        const m = signHubCert(ca, ['hub.example.com', '10.0.0.5'])
        const cert = forge.pki.certificateFromPem(m.certPem)
        const eku = cert.getExtension('extKeyUsage') as { serverAuth?: boolean; clientAuth?: boolean }
        expect(eku.serverAuth).toBe(true)
        expect(eku.clientAuth).toBe(true)
        const san = cert.getExtension('subjectAltName') as { altNames: Array<{ type: number; value?: string; ip?: string }> }
        expect(san.altNames).toEqual(expect.arrayContaining([
            expect.objectContaining({ type: 2, value: 'hub.example.com' }),
            expect.objectContaining({ type: 7, ip: '10.0.0.5' }),
        ]))
        expect(cert.subject.getField('CN').value).toBe('hub.example.com')
        expect(m.fingerprint).toBe(fingerprint256(m.certPem))
    })

    it('rejects an empty host list', () => {
        expect(() => signHubCert(ca, [])).toThrow(/at least one host/)
    })

    it('fingerprintFromDer matches fingerprint256', () => {
        const m = signHubCert(ca, ['localhost'])
        const der = Buffer.from(forge.asn1.toDer(
            forge.pki.certificateToAsn1(forge.pki.certificateFromPem(m.certPem)),
        ).getBytes(), 'binary')
        expect(fingerprintFromDer(der)).toBe(m.fingerprint)
    })
})
