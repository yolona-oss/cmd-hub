import mongoose from 'mongoose'
import { randomBytes } from 'crypto'
import { pipeline } from 'node:stream/promises'
import type {
    FileHandle,
    IFileBackend,
    InputFileWrite,
    WriteGrant,
    WriteGrantInput,
} from '@cmd-hub/common'
import { FileMetadataModel } from '../models/file-metadata.model'

const DEFAULT_TTL_SEC = 24 * 60 * 60
const DEFAULT_GRANT_TTL_MS = 10 * 60 * 1000
const SWEEP_INTERVAL_MS = 60_000
/** A started upload is dropped from memory if it never completes within this window. */
const STARTED_GRANT_GRACE_MS = 24 * 60 * 60 * 1000

interface PendingGrant {
    readonly id: string
    readonly token: string
    readonly expiresAt: number
    readonly input: WriteGrantInput
    readonly gridFsId: mongoose.Types.ObjectId
    started: boolean
}

/**
 * Read-only view of a pending grant exposed to the HTTP `/upload` endpoint
 * for token validation and byte-budget enforcement, without leaking the full
 * `WriteGrantInput`.
 */
export interface GridFsGrantPeek {
    readonly token: string
    readonly expiresAt: number
    readonly maxBytes: number
    readonly gridFsId: mongoose.Types.ObjectId
}

export interface GridFsBackendOptions {
    conn: mongoose.Connection
    hubPublicBaseUrl: string
    /** How long a grant stays valid for an upload to start. Default 10 minutes. */
    grantTtlMs?: number
}

/**
 * `IFileBackend` over a mongoose-managed GridFS bucket.
 *
 * Issues a one-shot bearer-token grant; the actual byte upload is handled by
 * `makeGridFsUploadEndpoint()` (see `./upload-endpoint`), which calls back into
 * `peekGrant`/`completeWrite` to finalise the metadata record.
 */
export class GridFsBackend implements IFileBackend {
    readonly name = 'gridfs'
    private readonly bucket: mongoose.mongo.GridFSBucket
    private readonly grants = new Map<string, PendingGrant>()
    private readonly sweepTimer: NodeJS.Timeout
    private sweepingInputs = false
    private readonly activeInputs = new Map<string, number>()

    holdInput(handle: FileHandle): () => void {
        const key = handle.fileId
        this.activeInputs.set(key, (this.activeInputs.get(key) ?? 0) + 1)
        return () => {
            const count = this.activeInputs.get(key) ?? 0
            if (count <= 1) this.activeInputs.delete(key)
            else this.activeInputs.set(key, count - 1)
        }
    }

    constructor(private readonly opts: GridFsBackendOptions) {
        if (!opts.conn.db) {
            throw new Error('GridFsBackend requires an open mongoose connection')
        }
        this.bucket = new mongoose.mongo.GridFSBucket(opts.conn.db)
        this.sweepTimer = setInterval(() => {
            this.sweepExpired()
            void this.sweepExpiredInputs().catch(() => undefined)
        }, SWEEP_INTERVAL_MS)
        this.sweepTimer.unref?.()
    }

    peekGrant(grantId: string): GridFsGrantPeek | null {
        const g = this.grants.get(grantId)
        if (!g) return null
        return {
            token: g.token,
            expiresAt: g.expiresAt,
            maxBytes: g.input.maxBytes,
            gridFsId: g.gridFsId,
        }
    }

    /** Called by the upload endpoint once bytes start arriving; a started
     *  upload may finish after the grant's expiry. */
    markStarted(grantId: string): void {
        const g = this.grants.get(grantId)
        if (g) g.started = true
    }

    /** Drops grants nobody can use any more. Returns how many were removed. */
    sweepExpired(now = Date.now()): number {
        let removed = 0
        for (const [id, g] of this.grants) {
            const dead = g.started
                ? g.expiresAt + STARTED_GRANT_GRACE_MS < now
                : g.expiresAt < now
            if (dead) {
                this.grants.delete(id)
                removed++
            }
        }
        return removed
    }

    close(): void {
        clearInterval(this.sweepTimer)
    }

    async issueWriteGrant(input: WriteGrantInput): Promise<WriteGrant> {
        const grantId = randomBytes(16).toString('hex')
        const token = randomBytes(32).toString('hex')
        const gridFsId = new mongoose.Types.ObjectId()
        const expiresAt = Date.now() + (this.opts.grantTtlMs ?? DEFAULT_GRANT_TTL_MS)

        this.grants.set(grantId, { id: grantId, token, expiresAt, input, gridFsId, started: false })

        const prospective: FileHandle = {
            fileId: gridFsId.toHexString(),
            backend: this.name,
            size: 0,
            name: input.name,
            mime: input.mime,
            permanent: input.permanent,
        }
        return {
            grantId,
            uploadUrl: `${this.opts.hubPublicBaseUrl}/upload?grant=${grantId}`,
            token,
            expiresAt,
            prospective,
        }
    }

    async completeWrite(grantId: string, actualBytes: number): Promise<FileHandle> {
        const grant = this.grants.get(grantId)
        if (!grant) throw new Error(`no such grant: ${grantId}`)
        if (grant.expiresAt < Date.now() && !grant.started) {
            this.grants.delete(grantId)
            throw new Error(`grant expired: ${grantId}`)
        }

        const ttl = grant.input.permanent
            ? null
            : new Date(Date.now() + (grant.input.ttlSeconds || DEFAULT_TTL_SEC) * 1000)

        await FileMetadataModel.create({
            gridFsId:  grant.gridFsId,
            sessionId: grant.input.sessionId ?? null,
            nodeId:    grant.input.nodeId ?? null,
            permanent: grant.input.permanent,
            expiresAt: ttl,
            name:      grant.input.name,
            mime:      grant.input.mime,
            size:      actualBytes,
        })

        this.grants.delete(grantId)
        return {
            fileId:    grant.gridFsId.toHexString(),
            backend:   this.name,
            size:      actualBytes,
            name:      grant.input.name,
            mime:      grant.input.mime,
            permanent: grant.input.permanent,
        }
    }

    async *read(handle: FileHandle): AsyncIterable<Buffer> {
        const id = new mongoose.Types.ObjectId(handle.fileId)
        const stream = this.bucket.openDownloadStream(id)
        for await (const chunk of stream) {
            yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        }
    }

    async writeInput(input: InputFileWrite, bytes: AsyncIterable<Buffer>): Promise<FileHandle> {
        if (!Number.isSafeInteger(input.maxBytes) || input.maxBytes <= 0
            || !Number.isSafeInteger(input.ttlSeconds) || input.ttlSeconds <= 0) {
            throw new Error('Invalid input file limits')
        }
        const id = new mongoose.Types.ObjectId()
        const stream = this.bucket.openUploadStreamWithId(id, input.name)
        let size = 0
        async function* bounded() {
            for await (const chunk of bytes) {
                size += chunk.length
                if (size > input.maxBytes) throw new Error('Input file exceeds the byte limit')
                yield chunk
            }
        }
        try {
            await pipeline(bounded(), stream)
            const inputExpiresAt = new Date(Date.now() + input.ttlSeconds * 1000)
            await FileMetadataModel.create({
                gridFsId: id, permanent: false, inputExpiresAt,
                name: input.name, mime: input.mime, size,
            })
            return { fileId: id.toHexString(), backend: this.name, name: input.name, mime: input.mime, size, permanent: false }
        } catch (error) {
            await this.bucket.delete(id).catch(() => undefined)
            throw error
        }
    }

    async sweepExpiredInputs(now = new Date()): Promise<void> {
        if (this.sweepingInputs) return
        this.sweepingInputs = true
        try {
            const docs = await FileMetadataModel.find({ inputExpiresAt: { $lte: now } }).limit(100).lean()
            for (const doc of docs) {
                if (this.activeInputs.has(doc.gridFsId.toHexString())) continue
                // Retry a failed blob deletion on the next sweep. A missing
                // blob has already been cleaned up by another process.
                const blob = await this.bucket.find({ _id: doc.gridFsId }).next()
                if (this.activeInputs.has(doc.gridFsId.toHexString())) continue
                if (blob) await this.bucket.delete(doc.gridFsId)
                await FileMetadataModel.deleteOne({ _id: doc._id })
            }
        } finally {
            this.sweepingInputs = false
        }
    }

    async stat(handle: FileHandle): Promise<FileHandle> {
        const meta = await FileMetadataModel.findOne({
            gridFsId: new mongoose.Types.ObjectId(handle.fileId),
            ...(this.activeInputs.has(handle.fileId) ? {} : {
                $or: [{ inputExpiresAt: { $exists: false } }, { inputExpiresAt: { $gt: new Date() } }],
            }),
        }).lean()
        if (!meta) throw new Error(`unknown file: ${handle.fileId}`)
        return {
            fileId:    handle.fileId,
            backend:   this.name,
            size:      meta.size,
            name:      meta.name,
            mime:      meta.mime,
            permanent: meta.permanent,
        }
    }

    async delete(handle: FileHandle): Promise<void> {
        const id = new mongoose.Types.ObjectId(handle.fileId)
        const input = await FileMetadataModel.exists({ gridFsId: id, inputExpiresAt: { $exists: true } })
        if (input) {
            if (await this.bucket.find({ _id: id }).next()) await this.bucket.delete(id)
        } else {
            await this.bucket.delete(id).catch(() => undefined)
        }
        await FileMetadataModel.deleteOne({ gridFsId: id })
    }
}
