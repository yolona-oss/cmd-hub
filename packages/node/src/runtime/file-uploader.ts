import { promises as fs, createReadStream } from 'fs'
import { basename } from 'path'
import { request as httpRequest } from 'http'
import { request as httpsRequest } from 'https'
import { URL } from 'url'
import {
    log,
    type FileHandle,
    type INodeFileUploader,
    type UploadFileInput,
} from '@cmd-hub/common'
import type { HubClient } from './hub-client'

const DEFAULT_TTL_SECONDS = 24 * 60 * 60
const DEFAULT_MIME = 'application/octet-stream'

export interface NodeFileUploaderOptions {
    hubClient: HubClient
    nodeId: string
}

/**
 * Node-side `INodeFileUploader`. Two-step flow per upload:
 *
 *   1. `HubClient.createWriteGrant` → get `{ uploadUrl, token, prospective }`.
 *   2. HTTP PUT the local file's bytes to `uploadUrl?grant=<grantId>` with
 *      `Authorization: Bearer <token>`. The hub's GridFS upload route streams
 *      bytes into the bucket and returns the finalized `FileHandle`.
 *
 * The hub's `prospective` handle is what we resolve with. The upload route's
 * 201 response also carries a `handle` that should be identical; we trust the
 * prospective one (size is the post-upload truth from `completeWrite`).
 */
export class NodeFileUploader implements INodeFileUploader {
    constructor(private readonly opts: NodeFileUploaderOptions) {}

    async upload(input: UploadFileInput): Promise<FileHandle> {
        const stat = await fs.stat(input.localPath)
        if (!stat.isFile()) {
            throw new Error(`NodeFileUploader: not a regular file: ${input.localPath}`)
        }

        const name = input.name ?? basename(input.localPath)
        const mime = input.mime ?? DEFAULT_MIME
        const ttlSeconds = input.ttlSeconds ?? DEFAULT_TTL_SECONDS
        const permanent = input.permanent ?? false

        const grant = await this.opts.hubClient.createWriteGrant({
            sessionId: input.sessionId ?? '',
            nodeId: this.opts.nodeId,
            name,
            mime,
            ttlSeconds,
            permanent,
            maxBytes: stat.size,
        })

        if (!grant.prospectiveHandle) {
            throw new Error('NodeFileUploader: hub returned no prospective handle')
        }

        const uploadResp = await putBytes(grant.uploadUrl, grant.token, input.localPath, stat.size)
        if (uploadResp.status !== 201) {
            throw new Error(
                `NodeFileUploader: upload PUT ${grant.uploadUrl} returned ${uploadResp.status}: ${uploadResp.body}`,
            )
        }

        log.debug(`NodeFileUploader: uploaded "${name}" (${stat.size}B) → fileId=${grant.prospectiveHandle.fileId}`)
        return {
            fileId: grant.prospectiveHandle.fileId,
            backend: grant.prospectiveHandle.backend,
            size: stat.size,
            name: grant.prospectiveHandle.name,
            mime: grant.prospectiveHandle.mime,
            permanent: grant.prospectiveHandle.permanent,
        }
    }
}

function putBytes(
    uploadUrl: string,
    token: string,
    localPath: string,
    contentLength: number,
): Promise<{ status: number; body: string }> {
    const u = new URL(uploadUrl)
    const transport = u.protocol === 'https:' ? httpsRequest : httpRequest
    return new Promise((resolve, reject) => {
        const req = transport(
            {
                method: 'PUT',
                protocol: u.protocol,
                hostname: u.hostname,
                port: u.port || (u.protocol === 'https:' ? 443 : 80),
                path: `${u.pathname}${u.search}`,
                headers: {
                    'authorization': `Bearer ${token}`,
                    'content-type': 'application/octet-stream',
                    'content-length': contentLength,
                },
            },
            (res) => {
                const chunks: Buffer[] = []
                res.on('data', (c: Buffer) => chunks.push(c))
                res.on('end', () => {
                    resolve({
                        status: res.statusCode ?? 0,
                        body: Buffer.concat(chunks).toString('utf8'),
                    })
                })
                res.on('error', reject)
            },
        )
        req.on('error', reject)
        const fileStream = createReadStream(localPath)
        fileStream.on('error', (err) => {
            req.destroy(err)
            reject(err)
        })
        fileStream.pipe(req)
    })
}
