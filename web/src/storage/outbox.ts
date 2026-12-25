/**
 * FIFO Offline Outbox Manager (`PendingMessageManager` parity):
 * - Persists queued text messages + staged attachment references in encrypted IndexedDB.
 * - Implements `SENT_AWAITING_SYNC` (status = 1) anti-flicker window (120s TTL) so sent
 *   messages stay visible with ✓ until confirmed by `get_messages`.
 * - Exponential retry backoff: 2s -> 4s -> 8s -> 16s -> 32s -> 60s max.
 * - Single-flight FIFO drain + auto-drain on browser `online` event.
 */

import type { Message } from '../types';
import {
  clearOutbox,
  deleteMediaCache,
  deleteOutboxItem,
  getMediaCache,
  loadAllOutboxItems,
  saveMediaCache,
  saveOutboxItem,
  type StagedOutboxItem,
} from './indexedDb';

export const OUTBOX_STATE_QUEUED = 0 as const;
export const OUTBOX_STATE_SENT_AWAITING_SYNC = 1 as const;
export const OUTBOX_SYNC_TTL_MS = 120_000;
export const OUTBOX_INITIAL_BACKOFF_MS = 2_000;
export const OUTBOX_MAX_BACKOFF_MS = 60_000;

export type OutboxChangeListener = (items: StagedOutboxItem[]) => void;

export type OutboxSendResult = {
  ok: boolean;
  encryptedPayload?: string | null;
  error?: string;
  /** If true, drop immediately (e.g. non-retryable validation or TOFU hard block). */
  permanentFailure?: boolean;
};

export interface OutboxSender {
  (item: StagedOutboxItem, stagedFile: { bytes: Uint8Array; mimeType: string; fileName: string } | null): Promise<OutboxSendResult>;
}

export function computeOutboxBackoffMs(attempts: number): number {
  const safeAttempts = Math.max(1, Math.trunc(attempts));
  const raw = OUTBOX_INITIAL_BACKOFF_MS * 2 ** (safeAttempts - 1);
  return Math.min(OUTBOX_MAX_BACKOFF_MS, raw);
}

function generateClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `out_${Date.now()}_${hex}`;
}

export class OutboxManager {
  private items: StagedOutboxItem[] = [];
  private loaded = false;
  private loadedOwnerUserId: number | null = null;
  private draining = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly listeners = new Set<OutboxChangeListener>();
  private activeSender: OutboxSender | null = null;
  private readonly handleOnline = () => {
    if (this.activeSender) {
      void this.drain(this.activeSender);
    }
  };
  private onlineListenerAttached = false;

  async init(sender?: OutboxSender, ownerUserId?: number | null): Promise<StagedOutboxItem[]> {
    if (sender) this.activeSender = sender;
    const normalizedOwner =
      typeof ownerUserId === 'number' && Number.isInteger(ownerUserId) && ownerUserId > 0
        ? ownerUserId
        : null;
    if (!this.loaded || this.loadedOwnerUserId !== normalizedOwner) {
      const loaded = await loadAllOutboxItems();
      this.items = loaded
        .filter((i) => i.ownerUserId == null || normalizedOwner == null || i.ownerUserId === normalizedOwner)
        .sort((a, b) => a.createdAt - b.createdAt);
      this.loadedOwnerUserId = normalizedOwner;
      this.loaded = true;
    }
    this.attachOnlineListener();
    this.emit();
    return this.getAllItems();
  }

  /** Stop timers, detach listener, and clear in-memory items without deleting user-scoped IDB rows. */
  resetMemoryOnly(): void {
    this.dispose();
    this.activeSender = null;
    this.items = [];
    this.loaded = false;
    this.loadedOwnerUserId = null;
    this.emit();
  }

  setSender(sender: OutboxSender | null): void {
    this.activeSender = sender;
  }

  attachOnlineListener(): void {
    if (this.onlineListenerAttached || typeof window === 'undefined') return;
    window.addEventListener('online', this.handleOnline);
    this.onlineListenerAttached = true;
  }

  dispose(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.onlineListenerAttached && typeof window !== 'undefined') {
      window.removeEventListener('online', this.handleOnline);
      this.onlineListenerAttached = false;
    }
  }

  subscribe(listener: OutboxChangeListener): () => void {
    this.listeners.add(listener);
    listener(this.getAllItems());
    return () => {
      this.listeners.delete(listener);
    };
  }

  getAllItems(): StagedOutboxItem[] {
    return [...this.items].sort((a, b) => a.createdAt - b.createdAt);
  }

  getItemsForGroup(groupId: number): StagedOutboxItem[] {
    return this.items
      .filter((item) => item.groupId === groupId)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  async enqueueText(params: {
    groupId: number;
    text: string;
    replyToMessageId?: number | null;
    replyToUsername?: string | null;
    replyToContent?: string | null;
    isViewOnce?: boolean;
    mentionedUserIds?: number[];
    now?: number;
  }): Promise<StagedOutboxItem> {
    const now = params.now ?? Date.now();
    const clientId = generateClientId();
    const item: StagedOutboxItem = {
      clientId,
      clientMsgId: clientId,
      ownerUserId: this.loadedOwnerUserId,
      groupId: params.groupId,
      text: params.text,
      replyToMessageId: params.replyToMessageId ?? null,
      replyToUsername: params.replyToUsername ?? null,
      replyToContent: params.replyToContent ?? null,
      isViewOnce: Boolean(params.isViewOnce),
      mentionedUserIds: params.mentionedUserIds ?? [],
      encryptedPayload: null,
      status: OUTBOX_STATE_QUEUED,
      attempts: 0,
      nextRetryAt: now,
      createdAt: now,
      lastError: null,
    };
    await saveOutboxItem(item);
    this.items.push(item);
    this.items.sort((a, b) => a.createdAt - b.createdAt);
    this.emit();
    return item;
  }

  async enqueueFile(params: {
    groupId: number;
    bytes: Uint8Array;
    fileName: string;
    mimeType: string;
    fileType: 'image' | 'audio' | 'file';
    caption?: string;
    audioDurationMs?: number | null;
    replyToMessageId?: number | null;
    replyToUsername?: string | null;
    replyToContent?: string | null;
    isViewOnce?: boolean;
    mentionedUserIds?: number[];
    now?: number;
  }): Promise<StagedOutboxItem> {
    const now = params.now ?? Date.now();
    const clientId = generateClientId();
    const stagedFileKey = `staged_${clientId}`;
    await saveMediaCache(stagedFileKey, params.bytes, params.mimeType, params.fileName);

    const item: StagedOutboxItem = {
      clientId,
      clientMsgId: clientId,
      ownerUserId: this.loadedOwnerUserId,
      groupId: params.groupId,
      text: params.caption ?? '',
      replyToMessageId: params.replyToMessageId ?? null,
      replyToUsername: params.replyToUsername ?? null,
      replyToContent: params.replyToContent ?? null,
      isViewOnce: Boolean(params.isViewOnce),
      mentionedUserIds: params.mentionedUserIds ?? [],
      encryptedPayload: null,
      status: OUTBOX_STATE_QUEUED,
      attempts: 0,
      nextRetryAt: now,
      createdAt: now,
      lastError: null,
      stagedFileKey,
      stagedFileName: params.fileName,
      stagedFileMime: params.mimeType,
      stagedFileType: params.fileType,
      stagedAudioDurationMs: params.audioDurationMs ?? null,
    };
    await saveOutboxItem(item);
    this.items.push(item);
    this.items.sort((a, b) => a.createdAt - b.createdAt);
    this.emit();
    return item;
  }

  async markSentAwaitingSync(
    clientId: string,
    encryptedPayload?: string | null,
    now: number = Date.now(),
  ): Promise<void> {
    const idx = this.items.findIndex((i) => i.clientId === clientId);
    if (idx === -1) return;
    const updated: StagedOutboxItem = {
      ...this.items[idx],
      status: OUTBOX_STATE_SENT_AWAITING_SYNC,
      encryptedPayload: encryptedPayload ?? this.items[idx].encryptedPayload ?? null,
      lastError: null,
      nextRetryAt: now + OUTBOX_SYNC_TTL_MS,
    };
    this.items[idx] = updated;
    await saveOutboxItem(updated);
    this.emit();
  }

  async cancelItem(clientId: string): Promise<boolean> {
    const idx = this.items.findIndex((i) => i.clientId === clientId);
    if (idx === -1) return false;
    const [removed] = this.items.splice(idx, 1);
    await deleteOutboxItem(clientId);
    if (removed.stagedFileKey) {
      await deleteMediaCache(removed.stagedFileKey).catch(() => undefined);
    }
    this.emit();
    return true;
  }

  /**
   * Removes `SENT_AWAITING_SYNC` entries confirmed by `get_messages` or past the 120s TTL
   * so optimistic bubbles never flicker or duplicate.
   */
  async reconcileWithServerMessages(
    groupId: number,
    serverMessages: Message[],
    currentUserId: number,
    now: number = Date.now(),
  ): Promise<number> {
    const awaiting = this.items.filter(
      (i) => i.groupId === groupId && i.status === OUTBOX_STATE_SENT_AWAITING_SYNC,
    );
    if (awaiting.length === 0) return 0;

    const myCiphertexts = new Set<string>();
    const myClientMsgIds = new Set<string>();
    const myPlaintextCounts = new Map<string, number>();
    for (const msg of serverMessages) {
      if (msg.user_id !== currentUserId) continue;
      if (msg.message) myCiphertexts.add(msg.message);
      if (msg.client_msg_id) myClientMsgIds.add(msg.client_msg_id);
      if (msg.decryptedText) {
        myPlaintextCounts.set(
          msg.decryptedText,
          (myPlaintextCounts.get(msg.decryptedText) ?? 0) + 1,
        );
      }
    }

    let removedCount = 0;
    for (const item of awaiting) {
      const matchedCmid = Boolean(
        (item.clientMsgId && myClientMsgIds.has(item.clientMsgId)) ||
          myClientMsgIds.has(item.clientId),
      );
      const matchedCipher = Boolean(item.encryptedPayload && myCiphertexts.has(item.encryptedPayload));
      let matchedText = false;
      if (!matchedCmid && !matchedCipher && !item.stagedFileKey && item.text) {
        const remainingCount = myPlaintextCounts.get(item.text) ?? 0;
        if (remainingCount > 0) {
          matchedText = true;
          myPlaintextCounts.set(item.text, remainingCount - 1);
        }
      }
      const expired = now >= item.nextRetryAt;
      if (matchedCmid || matchedCipher || matchedText || expired) {
        await this.cancelItem(item.clientId);
        removedCount += 1;
      }
    }
    return removedCount;
  }

  async clearAll(): Promise<void> {
    const stagedKeys = this.items
      .map((i) => i.stagedFileKey)
      .filter((k): k is string => Boolean(k));
    this.items = [];
    await clearOutbox();
    for (const k of stagedKeys) {
      await deleteMediaCache(k).catch(() => undefined);
    }
    this.emit();
  }

  /**
   * Drain queued items in strict FIFO order (oldest `createdAt` first).
   * Respects `nextRetryAt` backoff and stops retrying current item on transient failure
   * so group FIFO ordering is preserved.
   */
  async drain(
    sender?: OutboxSender,
    options?: { now?: number; ignoreOnlineCheck?: boolean },
  ): Promise<{ sent: number; failed: number; remaining: number }> {
    const execSender = sender ?? this.activeSender;
    if (!execSender || this.draining) {
      return { sent: 0, failed: 0, remaining: this.countQueued() };
    }
    if (
      !options?.ignoreOnlineCheck &&
      typeof navigator !== 'undefined' &&
      navigator.onLine === false
    ) {
      return { sent: 0, failed: 0, remaining: this.countQueued() };
    }

    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }

    this.draining = true;
    let sent = 0;
    let failed = 0;
    const blockedGroups = new Set<number>();

    try {
      const now = options?.now ?? Date.now();
      const snapshot = this.getAllItems();

      for (const item of snapshot) {
        if (item.status !== OUTBOX_STATE_QUEUED) continue;
        if (
          this.loadedOwnerUserId != null &&
          item.ownerUserId != null &&
          item.ownerUserId !== this.loadedOwnerUserId
        ) {
          continue;
        }
        if (blockedGroups.has(item.groupId)) continue;
        if (item.nextRetryAt > now) {
          // Preserve strict FIFO ordering inside the group.
          blockedGroups.add(item.groupId);
          continue;
        }

        let stagedFile: { bytes: Uint8Array; mimeType: string; fileName: string } | null = null;
        if (item.stagedFileKey) {
          const cached = await getMediaCache(item.stagedFileKey);
          if (cached) {
            stagedFile = {
              bytes: cached.bytes,
              mimeType: item.stagedFileMime || cached.mimeType,
              fileName: item.stagedFileName || cached.fileName,
            };
          } else {
            await this.cancelItem(item.clientId);
            failed += 1;
            continue;
          }
        }

        let result: OutboxSendResult;
        try {
          result = await execSender(item, stagedFile);
        } catch (err) {
          result = {
            ok: false,
            error: err instanceof Error ? err.message : 'Send failed',
          };
        }

        if (result.ok) {
          await this.markSentAwaitingSync(item.clientId, result.encryptedPayload, now);
          if (item.stagedFileKey && item.isViewOnce) {
            await deleteMediaCache(item.stagedFileKey).catch(() => undefined);
          }
          sent += 1;
        } else if (result.permanentFailure) {
          await this.cancelItem(item.clientId);
          failed += 1;
        } else {
          const nextAttempts = item.attempts + 1;
          const backoff = computeOutboxBackoffMs(nextAttempts);
          const idx = this.items.findIndex((x) => x.clientId === item.clientId);
          if (idx !== -1) {
            const updated: StagedOutboxItem = {
              ...this.items[idx],
              attempts: nextAttempts,
              nextRetryAt: now + backoff,
              lastError: result.error ?? 'Network error',
            };
            this.items[idx] = updated;
            await saveOutboxItem(updated);
            this.emit();
          }
          blockedGroups.add(item.groupId);
          failed += 1;
        }
      }
    } finally {
      this.draining = false;
      this.scheduleNextRetry();
    }

    return { sent, failed, remaining: this.countQueued() };
  }

  private countQueued(): number {
    return this.items.filter((i) => i.status === OUTBOX_STATE_QUEUED).length;
  }

  private scheduleNextRetry(): void {
    const queued = this.items.filter((i) => i.status === OUTBOX_STATE_QUEUED);
    if (queued.length === 0) return;
    const earliest = Math.min(...queued.map((i) => i.nextRetryAt));
    const delay = Math.max(500, earliest - Date.now());
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.activeSender) {
        void this.drain(this.activeSender);
      }
    }, Math.min(delay, OUTBOX_MAX_BACKOFF_MS));
  }

  private emit(): void {
    const copy = this.getAllItems();
    for (const listener of this.listeners) {
      listener(copy);
    }
  }
}

export const defaultOutboxManager = new OutboxManager();
