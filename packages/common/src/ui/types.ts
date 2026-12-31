import type { IRunnable } from '../types/runnable'
import type { IWithInit } from '../types/with-init'
import type { BaseUIContext } from './context'
import type { IMarkupOption } from './markup'
import type { FileHandle } from '../files/types'

export interface MessageOptions {
    parseMode?: 'HTML' | 'MarkdownV2'
}

export interface FileDeliveryContext {
    command: string
    read(): AsyncIterable<Buffer>
}

/**
 * Minimal lock-manager contract (BaseUI.lock/unlock). The concrete LockManager
 * lives in cmd-hub. Kept here so @cmd-hub/common's UI contracts do not depend on
 * cmd-hub utilities.
 */
export interface ILockManagerLike {
    createLockFile(hash: string, data?: string): string | null
    deleteLockFile(fileName: string): boolean
}

/**
 * Generic UI interface. `Dispatcher` is typed `unknown` by default so
 * @cmd-hub/common doesn't know about CmdDispatcher. Consumer packages re-declare
 * a narrowed alias (cmd-hub's `ui/types/ui.ts` sets `Dispatcher = CmdDispatcher<Ctx>`).
 */
export interface IUI<CtxType extends BaseUIContext = BaseUIContext, Dispatcher = unknown>
    extends IRunnable, IWithInit
{
    readonly dispatcher: Dispatcher
    localHelpCommands?(ctx: CtxType): ReadonlyArray<{ command: string; description: string }>

    /** Phantom binding for `CtxType` so `IUI<A>` and `IUI<B>` stay structurally
     *  distinct — without a reference to CtxType somewhere in the shape, TS
     *  would erase the generic and treat both as the same type. */
    readonly _ctxType?: CtxType

    /**
     * @returns message_id of sent message
     */
    sendMessage(user_id: string, message: string, markup?: IMarkupOption[], options?: MessageOptions): Promise<string>
    editMessage(user_id: string, message_id: string, message?: string, markup?: IMarkupOption[], options?: MessageOptions): Promise<void>
    deleteMessage(user_id: string, message_id: string): Promise<void>

    max_message_width(): number

    shouldShowRunPanel?(command: string): boolean

    /** Short identity tag returned by the concrete UI (e.g. `"telegram"`,
     *  `"cli"`, `"web"`). No registry enforcement — UIs pick their own tag. */
    ContextType(): string

    consolePrintCommands(): void

    lock(lockManager: ILockManagerLike): boolean
    unlock(lockManager: ILockManagerLike): boolean

    /** Best-effort delete every persisted message for this user. The default
     *  impl on the core `BaseUI` walks the manager's history and calls
     *  `deleteMessage(userId, messageId)` for each entry. Telegram overrides
     *  this with a chat-scoped delete; UIs that don't track external messages
     *  return `{ deleted: 0, failed: 0 }`. */
    wipeUserMessages?(userId: string): Promise<{ deleted: number; failed: number }>

    /** Deliver a file emitted by a node-side service. The hub passes both
     *  the `FileHandle` and an `AsyncIterable<Buffer>` of bytes (sourced
     *  from the published `IFileBackend`). UIs that can't deliver files
     *  (e.g. CLI) may omit this hook; the hub then drops the event with
     *  a debug log. */
    onFile?(userId: string, handle: FileHandle, bytes: AsyncIterable<Buffer>, delivery?: FileDeliveryContext): Promise<void>

    terminate(): Promise<void>
}
