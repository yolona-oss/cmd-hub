/**
 * Driver-agnostic file primitives. These types are the contract every file
 * backend (GridFS, S3, local-disk, ...) implements against, and the contract
 * `@cmd-hub/transport`'s upload endpoint and gRPC layer consume.
 *
 * Kept in `@cmd-hub/common` so the transport tier can stay free of mongoose
 * and the AWS SDK.
 */

/** Opaque reference to a stored blob. `backend` is the discriminator (e.g.
 *  `'gridfs'`, `'s3'`); `fileId` is the backend-specific opaque id. */
export interface FileHandle {
    readonly fileId: string
    readonly backend: string
    readonly size: number
    readonly name: string
    readonly mime: string
    readonly permanent: boolean
}

export function isFileHandle(x: unknown): x is FileHandle {
    if (!x || typeof x !== 'object') return false
    const o = x as Record<string, unknown>
    return (
        typeof o.fileId === 'string' &&
        typeof o.backend === 'string' &&
        typeof o.size === 'number' &&
        typeof o.name === 'string' &&
        typeof o.mime === 'string' &&
        typeof o.permanent === 'boolean'
    )
}

/** What a caller asks for when they want to upload a blob. */
export interface WriteGrantInput {
    sessionId: string | null
    nodeId: string | null
    name: string
    mime: string
    /** TTL in seconds; `0` means the backend default (typically 24 h).
     *  Ignored when `permanent` is `true`. */
    ttlSeconds: number
    permanent: boolean
    maxBytes: number
}

/** A grant the backend issues authorising a single upload. The `uploadUrl` is
 *  whatever the backend wants the client to PUT bytes at — for GridFS that's
 *  the hub's `/upload` endpoint, for S3 it's a presigned URL. */
export interface WriteGrant {
    readonly grantId: string
    readonly uploadUrl: string
    readonly token: string
    readonly expiresAt: number
    readonly prospective: FileHandle
}

/**
 * Pluggable file storage backend. Drivers (`@cmd-hub/storage-mongo`,
 * future `@cmd-hub/storage-s3`, …) implement this and publish the instance
 * via `CAP_FileBackend`. The hub-side `FileService` is just a thin façade
 * that delegates everything here.
 */
export interface IFileBackend {
    /** Discriminator for `FileHandle.backend`. */
    readonly name: string
    issueWriteGrant(input: WriteGrantInput): Promise<WriteGrant>
    completeWrite(grantId: string, actualBytes: number): Promise<FileHandle>
    read(handle: FileHandle): AsyncIterable<Buffer>
    stat(handle: FileHandle): Promise<FileHandle>
    delete(handle: FileHandle): Promise<void>
    /** Store a temporary input received by a UI on the hub. */
    writeInput?(input: InputFileWrite, bytes: AsyncIterable<Buffer>): Promise<FileHandle>
    /** Keep a temporary input readable while an invocation is using it. */
    holdInput?(handle: FileHandle): () => void
}

export interface InputFileWrite {
    name: string
    mime: string
    maxBytes: number
    ttlSeconds: number
}

/** An attachment supplied on an authenticated invocation, scoped to one run. */
export interface InvocationInputFile {
    readonly name: string
    readonly mime: string
    readonly data: Uint8Array
}

export const INVOCATION_INPUT_FILES_CAP = 'node.invocationInputFiles.v1'
export const MAX_INVOCATION_INPUT_BYTES = 20 * 1024 * 1024
export const MAX_INVOCATION_INPUT_FILES = 32

/**
 * File metadata record as the hub sees it. The backend is responsible for
 * persisting these; consumers query via `IFileMetadataRepo` for housekeeping
 * (e.g. session-scoped file cleanup, TTL expiry sweeps).
 */
export interface FileMetadata {
    readonly fileId: string
    readonly sessionId: string | null
    readonly nodeId: string | null
    readonly permanent: boolean
    readonly expiresAt: Date | null
    readonly name: string
    readonly mime: string
    readonly size: number
}

export interface IFileMetadataRepo {
    findById(fileId: string): Promise<FileMetadata | null>
    findExpiredBefore(cutoff: Date): Promise<FileMetadata[]>
    deleteById(fileId: string): Promise<void>
    deleteBySessionId(sessionId: string): Promise<number>
}

/** Node-side file delivery contract. The node-side implementation (in
 *  `@cmd-hub/node`) issues a write grant against the hub, PUTs bytes to
 *  the returned upload URL, and returns the finalized `FileHandle`. The
 *  service layer uses this via `BaseCommandService.sendFile()` so domain
 *  code never touches gRPC or HTTP directly. */
export interface UploadFileInput {
    /** Local filesystem path the node will read bytes from. */
    localPath: string
    /** Display name surfaced to the UI plugin (e.g. Telegram caption /
     *  filename). Defaults to `path.basename(localPath)`. */
    name?: string
    mime?: string
    /** Session id the grant is scoped to (for cleanup on session expiry).
     *  Defaults to the service's current sessionId. */
    sessionId?: string | null
    ttlSeconds?: number
    permanent?: boolean
}

export interface INodeFileUploader {
    upload(input: UploadFileInput): Promise<FileHandle>
}
