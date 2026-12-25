/**
 * High-level `E2eeSessionOrchestrator` coordinating identity keys, SPK/OPK lifecycle,
 * TOFU fail-closed trust, X3DH, DR1 Double Ratchet, simultaneous-init fallback,
 * SK1 Sender Keys, signed key recovery requests, `identity_changed` notices, and `dr_vault`.
 */

import {
  CRYPTO_CONSTANTS,
  type DoubleRatchetState,
  type EncryptedVaultRecord,
  type FileMetadataV2,
  type IdentityChangedNotice,
  type IdentityKeyPair,
  type KeyBundleUploadPayload,
  type KeyDistributionRecord,
  type KeyRecoveryRequestPayload,
  type OneTimePreKey,
  type PairwiseRekeyPayload,
  type PeerBundle,
  type SafetyVerificationInfo,
  type SenderKeyRecord,
  type SignedPreKey,
  type TofuEvaluationResult,
  type TrustRecord,
} from '../types/crypto';
import {
  createFileMetadataV2,
  decryptDrMessage,
  encryptDrMessage,
  extractX3dhInitHeader,
  isDr1Payload,
  isValidDrState,
  sessionAliasHash,
} from './doubleRatchet';
import { decryptFileBytes, encryptCtr2Bytes, type DecryptFileOptions } from './fileCrypto';
import {
  acceptKeyChangeRecord,
  buildKeyBundleUploadPayload,
  buildSafetyVerificationInfo,
  confirmVerifiedIdentityRecord,
  defaultInitialOpkId,
  defaultInitialSpkId,
  ensureIdentityV2Signature,
  evaluateOrPinIdentity,
  generateIdentityKeyPair,
  generateOpkBatch,
  generateSignedPreKey,
  shouldRotateSpk,
  verifyQrForPeer,
} from './identity';
import {
  decryptDirectOrLegacy,
  encryptGcm1String,
  isControlZkPacket,
  sha256Hex,
} from './kdf';
import {
  buildSenderKeyDistributionJson,
  createIdentityChangedNotice,
  createPairwiseRekeyPayload,
  createSignedKeyRecoveryRequest,
  decryptSk1Message,
  encryptSk1Message,
  generateSenderKeyRecord,
  importSenderKeyDistribution,
  isSk1Payload,
  senderKeyDistCacheKey,
  senderKeyStateKey,
  shouldRotateSenderKey,
  verifyIdentityChangedNotice,
  verifyKeyRecoveryRequest,
} from './senderKeys';
import {
  acceptX3dhSession,
  buildOpkReplayCacheKey,
  initiateX3dhSession,
  shouldPreferIncomingHandshake,
} from './x3dh';

const MAX_FAILED_X3DH_HASHES = 512;
const MAX_OPK_REPLAY_CACHE = 64;
const ALT_SESSION_SLOTS = 3;
const OPK_ARCHIVE_META_KEY = 'opk_archive_v1';
const MIN_SPK_ID_META_KEY = 'e2ee_min_spk_id';
const MIN_OPK_ID_META_KEY = 'e2ee_min_opk_id';
const PENDING_OPK_BATCH_META_KEY = 'e2ee_pending_opk_batch';
const LAST_REKEY_ORDER_PREFIX = 'e2ee_last_rekey_order_';
const LAST_REKEY_TS_PREFIX = 'e2ee_last_rekey_ts_';
const LAST_RECOVERY_TS_PREFIX = 'e2ee_last_kreq_ts_';
const LAST_IDENTITY_NOTICE_TS_PREFIX = 'e2ee_last_idnotice_ts_';
const OUTBOUND_RECOVERY_BACKOFF_PREFIX = 'e2ee_kreq_backoff_';

interface ArchivedOpkEntry {
  opk: OneTimePreKey;
  archivedAt: number;
}

interface OutboundRecoveryBackoff {
  attempts: number;
  lastSentAt: number;
  lastFailedChainId: number;
}

export interface DecryptPairwiseOptions {
  /** True when rendering our own outgoing message: vault-only, never calls acceptX3dhSession/saveTrust. */
  isOwnMessage?: boolean;
  /** True for authenticated pairwise_rekey control packets or newer server ordering to defeat clock skew. */
  forcePreferIncomingHandshake?: boolean;
  /** Server-monotonic ordering ID (message id or distribution id) for clock-skew-immune rekey ordering. */
  serverOrderingId?: number;
  /** True for view-once messages so plaintext is never stored in `dr_vault`. */
  skipVault?: boolean;
}

/**
 * Persistence callbacks implemented by `src/storage` (Encrypted IndexedDB)
 * or `InMemoryCryptoStateStore` for tests / ephemeral sessions.
 */
export interface CryptoStateStore {
  getIdentity(): Promise<IdentityKeyPair | null>;
  saveIdentity(identity: IdentityKeyPair): Promise<void>;

  getCurrentSpk(): Promise<SignedPreKey | null>;
  getSpkHistory(): Promise<SignedPreKey[]>;
  saveSpk(spk: SignedPreKey, history: SignedPreKey[]): Promise<void>;

  getOpks(): Promise<OneTimePreKey[]>;
  saveOpks(opks: OneTimePreKey[]): Promise<void>;

  getTrust(peerUserId: number): Promise<TrustRecord | null>;
  saveTrust(record: TrustRecord): Promise<void>;

  getDrSession(sessionHashKey: string): Promise<DoubleRatchetState | null>;
  saveDrSession(sessionHashKey: string, state: DoubleRatchetState): Promise<void>;
  deleteDrSession(sessionHashKey: string): Promise<void>;

  getSenderKey(stateKey: string): Promise<SenderKeyRecord | null>;
  saveSenderKey(stateKey: string, state: SenderKeyRecord): Promise<void>;
  deleteSenderKey(stateKey: string): Promise<void>;

  getMeta(key: string): Promise<string | null>;
  setMeta(key: string, value: string): Promise<void>;
  deleteMetaByPrefix(prefix: string): Promise<void>;
  deleteMetaKey?(key: string): Promise<void>;
  listMetaByPrefix?(prefix: string): Promise<string[]>;

  getVaultEntry(ciphertextHash: string): Promise<EncryptedVaultRecord | null>;
  saveVaultEntry(entry: EncryptedVaultRecord): Promise<void>;
}

/** Lightweight in-memory `CryptoStateStore` for unit tests and ephemeral contexts. */
export class InMemoryCryptoStateStore implements CryptoStateStore {
  private identity: IdentityKeyPair | null = null;
  private currentSpk: SignedPreKey | null = null;
  private spkHistory: SignedPreKey[] = [];
  private opks: OneTimePreKey[] = [];
  private trust = new Map<number, TrustRecord>();
  private drSessions = new Map<string, DoubleRatchetState>();
  private senderKeys = new Map<string, SenderKeyRecord>();
  private meta = new Map<string, string>();
  private vault = new Map<string, EncryptedVaultRecord>();

  async getIdentity(): Promise<IdentityKeyPair | null> {
    return this.identity;
  }
  async saveIdentity(identity: IdentityKeyPair): Promise<void> {
    this.identity = identity;
  }
  async getCurrentSpk(): Promise<SignedPreKey | null> {
    return this.currentSpk;
  }
  async getSpkHistory(): Promise<SignedPreKey[]> {
    return [...this.spkHistory];
  }
  async saveSpk(spk: SignedPreKey, history: SignedPreKey[]): Promise<void> {
    this.currentSpk = spk;
    this.spkHistory = [...history];
  }
  async getOpks(): Promise<OneTimePreKey[]> {
    return [...this.opks];
  }
  async saveOpks(opks: OneTimePreKey[]): Promise<void> {
    this.opks = [...opks];
  }
  async getTrust(peerUserId: number): Promise<TrustRecord | null> {
    return this.trust.get(peerUserId) ?? null;
  }
  async saveTrust(record: TrustRecord): Promise<void> {
    this.trust.set(record.peerUserId, record);
  }
  async getDrSession(sessionHashKey: string): Promise<DoubleRatchetState | null> {
    return this.drSessions.get(sessionHashKey) ?? null;
  }
  async saveDrSession(sessionHashKey: string, state: DoubleRatchetState): Promise<void> {
    this.drSessions.set(sessionHashKey, state);
  }
  async deleteDrSession(sessionHashKey: string): Promise<void> {
    this.drSessions.delete(sessionHashKey);
  }
  async getSenderKey(stateKey: string): Promise<SenderKeyRecord | null> {
    return this.senderKeys.get(stateKey) ?? null;
  }
  async saveSenderKey(stateKey: string, state: SenderKeyRecord): Promise<void> {
    this.senderKeys.set(stateKey, state);
  }
  async deleteSenderKey(stateKey: string): Promise<void> {
    this.senderKeys.delete(stateKey);
  }
  async getMeta(key: string): Promise<string | null> {
    return this.meta.get(key) ?? null;
  }
  async setMeta(key: string, value: string): Promise<void> {
    this.meta.set(key, value);
  }
  async deleteMetaByPrefix(prefix: string): Promise<void> {
    for (const k of Array.from(this.meta.keys())) {
      if (k.startsWith(prefix)) this.meta.delete(k);
    }
  }
  async deleteMetaKey(key: string): Promise<void> {
    this.meta.delete(key);
  }
  async listMetaByPrefix(prefix: string): Promise<string[]> {
    return Array.from(this.meta.keys()).filter((k) => k.startsWith(prefix));
  }
  async getVaultEntry(ciphertextHash: string): Promise<EncryptedVaultRecord | null> {
    return this.vault.get(ciphertextHash) ?? null;
  }
  async saveVaultEntry(entry: EncryptedVaultRecord): Promise<void> {
    this.vault.set(entry.ciphertextHash, entry);
  }
}

export interface EnsureKeysResult {
  identity: IdentityKeyPair;
  spk: SignedPreKey;
  opks: OneTimePreKey[];
  generatedNewIdentity: boolean;
  rotatedSpk: boolean;
  replenishedOpks: OneTimePreKey[];
  uploadPayload: KeyBundleUploadPayload;
}

export interface HandleKeyDistributionOutcome {
  handled: boolean;
  action:
    | 'sender_key_imported'
    | 'sender_key_ignored'
    | 'pairwise_rekey'
    | 'sender_key_request'
    | 'pairwise_rekey_request'
    | 'identity_changed'
    | 'ignored';
  reason?: 'undecryptable' | 'invalid' | 'rewind' | 'tofu_blocked' | 'stale' | 'cooldown';
  peerTrust?: TofuEvaluationResult;
  recoveryRequest?: KeyRecoveryRequestPayload;
  identityNotice?: IdentityChangedNotice;
  rekeyPayload?: PairwiseRekeyPayload;
  cooldownSkipped?: boolean;
}

/** Simple FIFO promise-chain mutex per key to serialize async crypto state transitions. */
class KeyedMutex {
  private readonly queues = new Map<string, Promise<unknown>>();

  async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    const current = prev.then(task, task);
    const tail = current.catch(() => undefined);
    this.queues.set(key, tail);
    try {
      return await current;
    } finally {
      if (this.queues.get(key) === tail) {
        this.queues.delete(key);
      }
    }
  }

  clear(): void {
    this.queues.clear();
  }
}

export class E2eeSessionOrchestrator {
  private readonly myUserId: number;
  private readonly store: CryptoStateStore;
  private readonly failedX3dhPayloads = new Map<string, { peerUserId: number; failedAt: number }>();
  private readonly opkReplayCache = new Map<string, { opk: OneTimePreKey; cachedAt: number }>();
  private readonly recoveryCooldowns = new Map<string, number>();
  private readonly pairwiseMutex = new KeyedMutex();
  private readonly groupMutex = new KeyedMutex();
  private readonly syncMutex = new KeyedMutex();
  private readonly realigningGroups = new Set<number>();

  constructor(myUserId: number, store: CryptoStateStore) {
    this.myUserId = myUserId;
    this.store = store;
  }

  get userId(): number {
    return this.myUserId;
  }

  /** Clear all volatile in-memory caches (called on logout / account switch / panic). */
  clearRuntimeCaches(): void {
    this.failedX3dhPayloads.clear();
    this.opkReplayCache.clear();
    this.recoveryCooldowns.clear();
    this.realigningGroups.clear();
  }

  withDistSyncLock<T>(task: () => Promise<T>): Promise<T> {
    return this.syncMutex.run('dist_sync', task);
  }

  withBundleSyncLock<T>(task: () => Promise<T>): Promise<T> {
    return this.syncMutex.run('bundle_sync', task);
  }

  tryAcquireGroupRealign(groupId: number): boolean {
    if (this.realigningGroups.has(groupId)) return false;
    this.realigningGroups.add(groupId);
    return true;
  }

  releaseGroupRealign(groupId: number): void {
    this.realigningGroups.delete(groupId);
  }

  private rememberFailedX3dh(hash: string, peerUserId: number, nowMs: number = Date.now()): void {
    if (this.failedX3dhPayloads.has(hash)) return;
    this.failedX3dhPayloads.set(hash, { peerUserId, failedAt: nowMs });
    while (this.failedX3dhPayloads.size > MAX_FAILED_X3DH_HASHES) {
      const oldest = this.failedX3dhPayloads.keys().next().value;
      if (oldest !== undefined) {
        this.failedX3dhPayloads.delete(oldest);
      }
    }
  }

  clearPeerFailedX3dh(peerUserId: number): void {
    for (const [hash, entry] of this.failedX3dhPayloads.entries()) {
      if (entry.peerUserId === peerUserId) {
        this.failedX3dhPayloads.delete(hash);
      }
    }
  }

  clearAllFailedX3dh(): void {
    this.failedX3dhPayloads.clear();
  }

  private cacheUsedOpk(cacheKey: string, opk: OneTimePreKey, nowMs: number = Date.now()): void {
    if (this.opkReplayCache.has(cacheKey)) {
      this.opkReplayCache.delete(cacheKey);
    }
    this.opkReplayCache.set(cacheKey, { opk, cachedAt: nowMs });
    while (this.opkReplayCache.size > MAX_OPK_REPLAY_CACHE) {
      const oldest = this.opkReplayCache.keys().next().value;
      if (oldest !== undefined) {
        this.opkReplayCache.delete(oldest);
      }
    }
  }

  private getFreshCachedOpk(cacheKey: string, nowMs: number = Date.now()): OneTimePreKey | null {
    const entry = this.opkReplayCache.get(cacheKey);
    if (!entry) return null;
    if (nowMs - entry.cachedAt > CRYPTO_CONSTANTS.OPK_REPLAY_CACHE_TTL_MS) {
      this.opkReplayCache.delete(cacheKey);
      return null;
    }
    return entry.opk;
  }

  private async loadOpkArchive(nowMs: number = Date.now()): Promise<ArchivedOpkEntry[]> {
    const raw = await this.store.getMeta(OPK_ARCHIVE_META_KEY);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as ArchivedOpkEntry[];
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (e) =>
          e &&
          e.opk &&
          typeof e.opk.opkId === 'number' &&
          typeof e.archivedAt === 'number' &&
          nowMs - e.archivedAt <= CRYPTO_CONSTANTS.OPK_ARCHIVE_TTL_MS,
      );
    } catch {
      return [];
    }
  }

  private async archiveOpks(opksToArchive: OneTimePreKey[], nowMs: number = Date.now()): Promise<void> {
    if (opksToArchive.length === 0) return;
    const existing = await this.loadOpkArchive(nowMs);
    const byId = new Map<number, ArchivedOpkEntry>();
    for (const entry of existing) {
      byId.set(entry.opk.opkId, entry);
    }
    for (const opk of opksToArchive) {
      byId.set(opk.opkId, { opk, archivedAt: nowMs });
    }
    const sorted = Array.from(byId.values())
      .sort((a, b) => b.archivedAt - a.archivedAt)
      .slice(0, CRYPTO_CONSTANTS.MAX_ARCHIVED_OPKS);
    await this.store.setMeta(OPK_ARCHIVE_META_KEY, JSON.stringify(sorted));
  }

  private async deleteMetaKeyCompat(key: string): Promise<void> {
    if (this.store.deleteMetaKey) {
      await this.store.deleteMetaKey(key);
    } else {
      await this.store.deleteMetaByPrefix(key);
    }
  }

  private canTriggerRecovery(
    type: string,
    groupId: number,
    peerUserId: number,
    nowMs: number = Date.now(),
  ): boolean {
    const key = `${type}:${groupId}:${peerUserId}`;
    const last = this.recoveryCooldowns.get(key) ?? 0;
    if (nowMs - last < CRYPTO_CONSTANTS.RECOVERY_COOLDOWN_MS) {
      return false;
    }
    this.recoveryCooldowns.set(key, nowMs);
    return true;
  }

  /**
   * Persistent exponential backoff (15s -> 60s -> 5m -> 15m, max attempts cap) for outbound recovery requests.
   */
  async canSendRecoveryRequest(
    type: 'sender_key_request' | 'pairwise_rekey_request',
    groupId: number,
    peerUserId: number,
    failedChainId: number = 0,
    nowMs: number = Date.now(),
  ): Promise<boolean> {
    const key = `${OUTBOUND_RECOVERY_BACKOFF_PREFIX}${type}_${groupId}_${peerUserId}`;
    const raw = await this.store.getMeta(key);
    let state: OutboundRecoveryBackoff = { attempts: 0, lastSentAt: 0, lastFailedChainId: 0 };
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Partial<OutboundRecoveryBackoff>;
        state = {
          attempts: typeof parsed.attempts === 'number' ? parsed.attempts : 0,
          lastSentAt: typeof parsed.lastSentAt === 'number' ? parsed.lastSentAt : 0,
          lastFailedChainId: typeof parsed.lastFailedChainId === 'number' ? parsed.lastFailedChainId : 0,
        };
      } catch {
        state = { attempts: 0, lastSentAt: 0, lastFailedChainId: 0 };
      }
    }
    if (failedChainId > 0 && failedChainId !== state.lastFailedChainId) {
      state.attempts = 0;
      state.lastSentAt = 0;
    }
    if (state.attempts >= CRYPTO_CONSTANTS.RECOVERY_MAX_ATTEMPTS) {
      return false;
    }
    const schedule = CRYPTO_CONSTANTS.RECOVERY_BACKOFF_SCHEDULE_MS;
    const waitMs =
      state.attempts === 0
        ? 0
        : schedule[Math.min(state.attempts - 1, schedule.length - 1)];
    if (state.lastSentAt > 0 && nowMs - state.lastSentAt < waitMs) {
      return false;
    }
    return true;
  }

  async recordRecoveryRequestSent(
    type: 'sender_key_request' | 'pairwise_rekey_request',
    groupId: number,
    peerUserId: number,
    failedChainId: number = 0,
    nowMs: number = Date.now(),
  ): Promise<void> {
    const key = `${OUTBOUND_RECOVERY_BACKOFF_PREFIX}${type}_${groupId}_${peerUserId}`;
    const raw = await this.store.getMeta(key);
    let prev: OutboundRecoveryBackoff = { attempts: 0, lastSentAt: 0, lastFailedChainId: 0 };
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Partial<OutboundRecoveryBackoff>;
        prev = {
          attempts: typeof parsed.attempts === 'number' ? parsed.attempts : 0,
          lastSentAt: typeof parsed.lastSentAt === 'number' ? parsed.lastSentAt : 0,
          lastFailedChainId: typeof parsed.lastFailedChainId === 'number' ? parsed.lastFailedChainId : 0,
        };
      } catch {
        prev = { attempts: 0, lastSentAt: 0, lastFailedChainId: 0 };
      }
    }
    const resetChain = failedChainId > 0 && failedChainId !== prev.lastFailedChainId;
    const next: OutboundRecoveryBackoff = {
      attempts: resetChain ? 1 : prev.attempts + 1,
      lastSentAt: nowMs,
      lastFailedChainId: failedChainId || prev.lastFailedChainId,
    };
    await this.store.setMeta(key, JSON.stringify(next));
  }

  async resetRecoveryBackoff(
    type?: 'sender_key_request' | 'pairwise_rekey_request',
    groupId?: number,
    peerUserId?: number,
  ): Promise<void> {
    if (type && groupId != null && peerUserId != null) {
      await this.deleteMetaKeyCompat(`${OUTBOUND_RECOVERY_BACKOFF_PREFIX}${type}_${groupId}_${peerUserId}`);
      return;
    }
    if (groupId != null && peerUserId != null) {
      await Promise.all([
        this.deleteMetaKeyCompat(`${OUTBOUND_RECOVERY_BACKOFF_PREFIX}sender_key_request_${groupId}_${peerUserId}`),
        this.deleteMetaKeyCompat(`${OUTBOUND_RECOVERY_BACKOFF_PREFIX}pairwise_rekey_request_${groupId}_${peerUserId}`),
      ]);
      return;
    }
    await this.store.deleteMetaByPrefix(OUTBOUND_RECOVERY_BACKOFF_PREFIX);
  }

  async hasIdentity(): Promise<boolean> {
    return (await this.store.getIdentity()) !== null;
  }

  async getIdentity(): Promise<IdentityKeyPair | null> {
    return this.store.getIdentity();
  }

  async getCurrentSpk(): Promise<SignedPreKey | null> {
    return this.store.getCurrentSpk();
  }

  async getLocalOpkCount(): Promise<number> {
    return (await this.store.getOpks()).length;
  }

  /**
   * Ensure local Identity (including CC-IKDH-v2 signature), SignedPreKey (rotated every 14 days),
   * and OPK pool (>= 15) with strictly monotonic persisted ID counters.
   */
  async ensureLocalKeys(
    opkBatchSize: number = CRYPTO_CONSTANTS.DEFAULT_OPK_BATCH_SIZE,
    nowMs: number = Date.now(),
  ): Promise<EnsureKeysResult> {
    let identity = await this.store.getIdentity();
    let generatedNewIdentity = false;
    if (!identity) {
      identity = await generateIdentityKeyPair(nowMs, this.myUserId);
      await this.store.saveIdentity(identity);
      generatedNewIdentity = true;
    } else if (!identity.ikDhSigV2B64) {
      identity = await ensureIdentityV2Signature(this.myUserId, identity);
      await this.store.saveIdentity(identity);
    }

    const [minSpkRaw, minOpkRaw] = await Promise.all([
      this.store.getMeta(MIN_SPK_ID_META_KEY),
      this.store.getMeta(MIN_OPK_ID_META_KEY),
    ]);
    let minSpkId = minSpkRaw ? Number.parseInt(minSpkRaw, 10) || 0 : 0;
    let minOpkId = minOpkRaw ? Number.parseInt(minOpkRaw, 10) || 0 : 0;

    let spk = await this.store.getCurrentSpk();
    let spkHistory = await this.store.getSpkHistory();
    let rotatedSpk = false;
    if (shouldRotateSpk(spk, nowMs)) {
      const floorSpk = Math.max(minSpkId, spk ? spk.spkId : 0);
      const nextSpkId = defaultInitialSpkId(nowMs, floorSpk);
      const nextSpk = await generateSignedPreKey(this.myUserId, identity, nextSpkId, nowMs);
      const newHistory = spk ? [spk, ...spkHistory].slice(0, CRYPTO_CONSTANTS.MAX_SPK_HISTORY) : spkHistory;
      await this.store.saveSpk(nextSpk, newHistory);
      minSpkId = nextSpk.spkId;
      await this.store.setMeta(MIN_SPK_ID_META_KEY, String(minSpkId));
      spk = nextSpk;
      spkHistory = newHistory;
      rotatedSpk = true;
      this.clearAllFailedX3dh();
    } else if (spk && spk.spkId > minSpkId) {
      minSpkId = spk.spkId;
      await this.store.setMeta(MIN_SPK_ID_META_KEY, String(minSpkId));
    }

    const activeSpk = spk!;
    let opks = await this.store.getOpks();
    let replenishedOpks: OneTimePreKey[] = [];
    if (opks.length < CRYPTO_CONSTANTS.LOW_OPK_THRESHOLD) {
      const maxExistingId = opks.reduce((max, o) => Math.max(max, o.opkId), minOpkId);
      const startId =
        maxExistingId >= CRYPTO_CONSTANTS.MIN_VALID_OPK_ID
          ? maxExistingId + 1
          : defaultInitialOpkId(nowMs, minOpkId);
      replenishedOpks = await generateOpkBatch(startId, opkBatchSize, nowMs);
      opks = [...opks, ...replenishedOpks];
      minOpkId = replenishedOpks[replenishedOpks.length - 1]?.opkId ?? minOpkId;
      await Promise.all([
        this.store.saveOpks(opks),
        this.store.setMeta(MIN_OPK_ID_META_KEY, String(minOpkId)),
      ]);
    } else {
      const maxExistingId = opks.reduce((max, o) => Math.max(max, o.opkId), 0);
      if (maxExistingId > minOpkId) {
        minOpkId = maxExistingId;
        await this.store.setMeta(MIN_OPK_ID_META_KEY, String(minOpkId));
      }
    }

    return {
      identity,
      spk: activeSpk,
      opks,
      generatedNewIdentity,
      rotatedSpk,
      replenishedOpks,
      uploadPayload: buildKeyBundleUploadPayload(this.myUserId, identity, activeSpk, opks),
    };
  }

  /**
   * Generate or reuse a pending replenishment OPK batch (cap 50) until `markPendingOpkBatchUploaded()` succeeds.
   */
  async getOrCreatePendingOpkBatch(
    batchSize: number = CRYPTO_CONSTANTS.DEFAULT_OPK_BATCH_SIZE,
    nowMs: number = Date.now(),
  ): Promise<OneTimePreKey[]> {
    const raw = await this.store.getMeta(PENDING_OPK_BATCH_META_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as OneTimePreKey[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed.slice(0, CRYPTO_CONSTANTS.DEFAULT_OPK_BATCH_SIZE);
        }
      } catch {
        // regenerate below
      }
    }
    const [opks, minOpkRaw] = await Promise.all([
      this.store.getOpks(),
      this.store.getMeta(MIN_OPK_ID_META_KEY),
    ]);
    const minOpkId = minOpkRaw ? Number.parseInt(minOpkRaw, 10) || 0 : 0;
    const maxExistingId = opks.reduce((max, o) => Math.max(max, o.opkId), minOpkId);
    const startId =
      maxExistingId >= CRYPTO_CONSTANTS.MIN_VALID_OPK_ID
        ? maxExistingId + 1
        : defaultInitialOpkId(nowMs, minOpkId);
    const clampedSize = Math.min(Math.max(1, batchSize), CRYPTO_CONSTANTS.DEFAULT_OPK_BATCH_SIZE);
    const batch = await generateOpkBatch(startId, clampedSize, nowMs);
    const newMin = batch[batch.length - 1]?.opkId ?? minOpkId;
    const mergedById = new Map<number, OneTimePreKey>();
    for (const o of [...opks, ...batch]) mergedById.set(o.opkId, o);
    await Promise.all([
      this.store.saveOpks(Array.from(mergedById.values())),
      this.store.setMeta(MIN_OPK_ID_META_KEY, String(newMin)),
      this.store.setMeta(PENDING_OPK_BATCH_META_KEY, JSON.stringify(batch)),
    ]);
    return batch;
  }

  async markPendingOpkBatchUploaded(): Promise<void> {
    await this.deleteMetaKeyCompat(PENDING_OPK_BATCH_META_KEY);
  }

  async rotateSpkAndArchiveOpks(
    opkBatchSize: number = CRYPTO_CONSTANTS.DEFAULT_OPK_BATCH_SIZE,
    nowMs: number = Date.now(),
  ): Promise<EnsureKeysResult> {
    const identity = await ensureIdentityV2Signature(
      this.myUserId,
      (await this.store.getIdentity()) ?? (await generateIdentityKeyPair(nowMs, this.myUserId)),
    );
    await this.store.saveIdentity(identity);
    const [oldSpk, oldHistory, oldOpks, minSpkRaw, minOpkRaw] = await Promise.all([
      this.store.getCurrentSpk(),
      this.store.getSpkHistory(),
      this.store.getOpks(),
      this.store.getMeta(MIN_SPK_ID_META_KEY),
      this.store.getMeta(MIN_OPK_ID_META_KEY),
    ]);
    const minSpkId = Math.max(oldSpk?.spkId ?? 0, minSpkRaw ? Number.parseInt(minSpkRaw, 10) || 0 : 0);
    const nextSpkId = defaultInitialSpkId(nowMs, minSpkId);
    const nextSpk = await generateSignedPreKey(this.myUserId, identity, nextSpkId, nowMs);
    const newHistory = oldSpk ? [oldSpk, ...oldHistory].slice(0, CRYPTO_CONSTANTS.MAX_SPK_HISTORY) : oldHistory;

    const minOpkId = oldOpks.reduce(
      (max, o) => Math.max(max, o.opkId),
      minOpkRaw ? Number.parseInt(minOpkRaw, 10) || 0 : 0,
    );
    const nextOpkStart =
      minOpkId >= CRYPTO_CONSTANTS.MIN_VALID_OPK_ID
        ? minOpkId + 1
        : defaultInitialOpkId(nowMs, minOpkId);
    const freshOpks = await generateOpkBatch(nextOpkStart, opkBatchSize, nowMs);
    const nextMinOpk = freshOpks[freshOpks.length - 1]?.opkId ?? minOpkId;

    await this.archiveOpks(oldOpks, nowMs);
    await Promise.all([
      this.store.saveSpk(nextSpk, newHistory),
      this.store.saveOpks(freshOpks),
      this.store.setMeta(MIN_SPK_ID_META_KEY, String(nextSpk.spkId)),
      this.store.setMeta(MIN_OPK_ID_META_KEY, String(nextMinOpk)),
      this.deleteMetaKeyCompat(PENDING_OPK_BATCH_META_KEY),
    ]);
    this.clearAllFailedX3dh();

    return {
      identity,
      spk: nextSpk,
      opks: freshOpks,
      generatedNewIdentity: false,
      rotatedSpk: true,
      replenishedOpks: freshOpks,
      uploadPayload: buildKeyBundleUploadPayload(this.myUserId, identity, nextSpk, freshOpks),
    };
  }

  async getUploadBundlePayload(): Promise<KeyBundleUploadPayload> {
    const ensured = await this.ensureLocalKeys();
    return ensured.uploadPayload;
  }

  async evaluatePeerIdentity(
    peerUserId: number,
    ikSignPubB64: string,
    ikDhPubB64: string,
    nowMs: number = Date.now(),
  ): Promise<TofuEvaluationResult> {
    const existing = await this.store.getTrust(peerUserId);
    const result = await evaluateOrPinIdentity(
      existing,
      peerUserId,
      ikSignPubB64,
      ikDhPubB64,
      nowMs,
    );
    await this.store.saveTrust(result.record);
    return result;
  }

  async getTrustRecord(peerUserId: number): Promise<TrustRecord | null> {
    return this.store.getTrust(peerUserId);
  }

  private async clearPeerSessionsInternal(peerUserId: number): Promise<void> {
    const aliases = [`pw_${peerUserId}`, `pw_rx_${peerUserId}`];
    for (let i = 0; i < ALT_SESSION_SLOTS; i++) {
      aliases.push(`pw_rx_${peerUserId}_${i}`);
    }
    const hashes = await Promise.all(aliases.map((a) => sessionAliasHash(a)));
    const deletes: Array<Promise<void>> = hashes.map((h) => this.store.deleteDrSession(h));

    if (this.store.listMetaByPrefix) {
      const [skDistKeys, healedKeys] = await Promise.all([
        this.store.listMetaByPrefix('sk_dist_'),
        this.store.listMetaByPrefix('e2ee_last_healed_'),
      ]);
      const suffix = `_${peerUserId}`;
      for (const k of skDistKeys) {
        if (k.endsWith(suffix)) deletes.push(this.deleteMetaKeyCompat(k));
      }
      for (const k of healedKeys) {
        if (k.endsWith(suffix)) deletes.push(this.deleteMetaKeyCompat(k));
      }
    }

    for (const k of Array.from(this.recoveryCooldowns.keys())) {
      if (k.endsWith(`:${peerUserId}`)) {
        this.recoveryCooldowns.delete(k);
      }
    }
    this.clearPeerFailedX3dh(peerUserId);
    await Promise.all(deletes);
  }

  async clearPeerSessions(peerUserId: number): Promise<void> {
    return this.pairwiseMutex.run(String(peerUserId), () => this.clearPeerSessionsInternal(peerUserId));
  }

  /**
   * True if a valid, send-capable Double Ratchet session exists for `peerUserId`
   * and peer is not blocked by TOFU `KEY_CHANGED`. Auto-clears corrupt sessions (preserving vault).
   */
  async hasHealthyPairwiseSession(peerUserId: number): Promise<boolean> {
    const trust = await this.store.getTrust(peerUserId);
    if (trust && trust.trustState === 'KEY_CHANGED') return false;
    const primaryHash = await sessionAliasHash(`pw_${peerUserId}`);
    const state = await this.store.getDrSession(primaryHash);
    if (!state) return false;
    if (!isValidDrState(state) || !state.sendChainKeyB64 || state.dhRecvPubB64.length === 0) {
      await this.store.deleteDrSession(primaryHash);
      return false;
    }
    return true;
  }

  async forceRotateOwnSenderKey(
    groupId: number,
    currentMemberIds: number[],
    membershipEpoch: number,
  ): Promise<{ state: SenderKeyRecord; peersNeedingDistribution: number[] }> {
    return this.groupMutex.run(String(groupId), async () => {
      const stateKey = senderKeyStateKey(groupId, this.myUserId);
      await this.store.deleteMetaByPrefix(`sk_dist_${groupId}_`);
      const state = await generateSenderKeyRecord(groupId, this.myUserId);
      await this.store.saveSenderKey(stateKey, state);

      const sortedMembers = Array.from(new Set(currentMemberIds))
        .filter((id) => id > 0)
        .sort((a, b) => a - b);
      await Promise.all([
        this.store.setMeta(`sk_members_${groupId}`, sortedMembers.join(',')),
        this.store.setMeta(`sk_epoch_${groupId}`, String(membershipEpoch)),
      ]);

      const peersNeedingDistribution: number[] = [];
      for (const peerId of sortedMembers) {
        if (peerId === this.myUserId) continue;
        const trust = await this.store.getTrust(peerId);
        if (trust && trust.trustState === 'KEY_CHANGED') continue;
        peersNeedingDistribution.push(peerId);
      }
      return { state, peersNeedingDistribution };
    });
  }

  async confirmVerifiedIdentity(peerUserId: number, nowMs: number = Date.now()): Promise<TrustRecord> {
    const existing = await this.store.getTrust(peerUserId);
    if (!existing) {
      throw new Error(`No trust record found for peer ${peerUserId}`);
    }
    const updated = confirmVerifiedIdentityRecord(existing, nowMs);
    await this.store.saveTrust(updated);
    await this.clearPeerSessions(peerUserId);
    return updated;
  }

  async acceptKeyChange(peerUserId: number): Promise<TrustRecord> {
    const existing = await this.store.getTrust(peerUserId);
    if (!existing) {
      throw new Error(`No trust record found for peer ${peerUserId}`);
    }
    const updated = acceptKeyChangeRecord(existing);
    await this.store.saveTrust(updated);
    await this.clearPeerSessions(peerUserId);
    return updated;
  }

  async verifyPeerQr(uri: string, peerUserId: number): Promise<boolean> {
    const record = await this.store.getTrust(peerUserId);
    if (!record) return false;
    const match = verifyQrForPeer(uri, record, peerUserId);
    if (match) {
      await this.confirmVerifiedIdentity(peerUserId);
    }
    return match;
  }

  async getSafetyVerificationInfo(peerUserId: number): Promise<SafetyVerificationInfo> {
    const identity = await this.store.getIdentity();
    if (!identity) throw new Error('Local identity keys not initialized');
    const peerRecord = await this.store.getTrust(peerUserId);
    if (!peerRecord) throw new Error(`No trust record for peer ${peerUserId}`);
    return buildSafetyVerificationInfo(this.myUserId, identity, peerRecord);
  }

  private async ensurePeerNotBlocked(peerUserId: number): Promise<void> {
    const trust = await this.store.getTrust(peerUserId);
    if (trust && trust.trustState === 'KEY_CHANGED') {
      throw new Error(`Peer ${peerUserId} identity changed (TOFU fail-closed)`);
    }
  }

  private async initiatePairwiseSessionUnlocked(
    peerBundle: PeerBundle,
    nowMs: number = Date.now(),
  ): Promise<DoubleRatchetState> {
    const identity = (await this.ensureLocalKeys(CRYPTO_CONSTANTS.DEFAULT_OPK_BATCH_SIZE, nowMs)).identity;
    const existingTrust = await this.store.getTrust(peerBundle.user_id);
    let result;
    try {
      result = await initiateX3dhSession({
        myIdentity: identity,
        peerBundle,
        existingPeerTrust: existingTrust,
        nowMs,
      });
    } catch (err) {
      const maybeTrust = (err as Error & { peerTrust?: TofuEvaluationResult }).peerTrust;
      if (maybeTrust) {
        await this.store.saveTrust(maybeTrust.record);
        if (!maybeTrust.allowed) {
          await this.clearPeerSessionsInternal(peerBundle.user_id);
        }
      }
      throw err;
    }
    await this.store.saveTrust(result.peerTrust.record);
    const primaryHash = await sessionAliasHash(`pw_${peerBundle.user_id}`);
    const existingPrimary = await this.store.getDrSession(primaryHash);
    if (existingPrimary && isValidDrState(existingPrimary)) {
      await this.pushAltSession(peerBundle.user_id, existingPrimary);
    }
    await this.store.saveDrSession(primaryHash, result.state);
    this.clearPeerFailedX3dh(peerBundle.user_id);
    return result.state;
  }

  private async pushAltSession(peerUserId: number, state: DoubleRatchetState): Promise<void> {
    const slotHashes = await Promise.all(
      Array.from({ length: ALT_SESSION_SLOTS }, (_, i) => sessionAliasHash(`pw_rx_${peerUserId}_${i}`)),
    );
    // Shift slots 0 -> 1 -> 2, store newest displaced primary at slot 0.
    for (let i = ALT_SESSION_SLOTS - 1; i > 0; i--) {
      const prev = await this.store.getDrSession(slotHashes[i - 1]);
      if (prev) {
        await this.store.saveDrSession(slotHashes[i], prev);
      }
    }
    await this.store.saveDrSession(slotHashes[0], state);
  }

  async initiatePairwiseSession(peerBundle: PeerBundle, nowMs: number = Date.now()): Promise<DoubleRatchetState> {
    return this.pairwiseMutex.run(String(peerBundle.user_id), () =>
      this.initiatePairwiseSessionUnlocked(peerBundle, nowMs),
    );
  }

  /**
   * Encrypt a 1-to-1 message with `DR1:`. Control packets (`[ZK_ECDH]:` / `[ZK_EXCHANGE]:`)
   * bypass DR1 when `fallbackKeyHex` is provided.
   */
  async encryptPairwiseMessage(
    peerUserId: number,
    plaintext: string,
    options?: { peerBundle?: PeerBundle; fallbackKeyHex?: string; nowMs?: number; skipVault?: boolean },
  ): Promise<string> {
    if (isControlZkPacket(plaintext) && options?.fallbackKeyHex) {
      return encryptGcm1String(plaintext, options.fallbackKeyHex);
    }
    return this.pairwiseMutex.run(String(peerUserId), async () => {
      await this.ensurePeerNotBlocked(peerUserId);

      const primaryHash = await sessionAliasHash(`pw_${peerUserId}`);
      let state = await this.store.getDrSession(primaryHash);
      if (state && (!isValidDrState(state) || !state.sendChainKeyB64)) {
        await this.store.deleteDrSession(primaryHash);
        state = null;
      }
      if (!state) {
        if (!options?.peerBundle) {
          throw new Error(`No active Double Ratchet session for peer ${peerUserId}`);
        }
        state = await this.initiatePairwiseSessionUnlocked(options.peerBundle, options.nowMs);
      }

      const res = await encryptDrMessage(state, plaintext, options?.nowMs);
      await this.store.saveDrSession(primaryHash, res.nextState);
      if (!options?.skipVault) {
        await this.store.saveVaultEntry(res.vaultEntry);
      }
      return res.payload;
    });
  }

  /**
   * Decrypt a 1-to-1 `DR1:` message with vault fast-path, primary/alt ring sessions,
   * historical X3DH ephemeral decrypt (`allowIdentityUpdate: false`), OPK archive lookup,
   * and simultaneous-init swap/rollback immune to clock skew when `serverOrderingId` is supplied.
   */
  async decryptPairwiseMessage(
    peerUserId: number,
    drPayload: string,
    nowMs: number = Date.now(),
    options?: DecryptPairwiseOptions,
  ): Promise<string | null> {
    return this.pairwiseMutex.run(String(peerUserId), async () => {
      const payloadHash = await sha256Hex(drPayload);
      const cached = await this.store.getVaultEntry(payloadHash);
      if (cached) {
        return cached.plaintext;
      }

      // W-NEG-3: Never run acceptX3dhSession / saveTrust / recv-chain advance on our own messages.
      if (options?.isOwnMessage) {
        return null;
      }

      const primaryHash = await sessionAliasHash(`pw_${peerUserId}`);
      const legacyAltHash = await sessionAliasHash(`pw_rx_${peerUserId}`);
      const slotHashes = await Promise.all(
        Array.from({ length: ALT_SESSION_SLOTS }, (_, i) => sessionAliasHash(`pw_rx_${peerUserId}_${i}`)),
      );

      let primaryState = await this.store.getDrSession(primaryHash);
      if (primaryState && !isValidDrState(primaryState)) {
        await this.store.deleteDrSession(primaryHash);
        primaryState = null;
      }
      if (primaryState) {
        const res = await decryptDrMessage(primaryState, drPayload, nowMs);
        if (res) {
          await this.store.saveDrSession(primaryHash, res.nextState);
          if (!options?.skipVault) {
            await this.store.saveVaultEntry(res.vaultEntry);
          }
          return res.plaintext;
        }
      }

      for (const altHash of [...slotHashes, legacyAltHash]) {
        const altState = await this.store.getDrSession(altHash);
        if (!altState) continue;
        if (!isValidDrState(altState)) {
          await this.store.deleteDrSession(altHash);
          continue;
        }
        const res = await decryptDrMessage(altState, drPayload, nowMs);
        if (res) {
          await this.store.saveDrSession(altHash, res.nextState);
          if (!options?.skipVault) {
            await this.store.saveVaultEntry(res.vaultEntry);
          }
          return res.plaintext;
        }
      }

      if (this.failedX3dhPayloads.has(payloadHash)) {
        return null;
      }

      const x3dhHeader = extractX3dhInitHeader(drPayload);
      if (!x3dhHeader) {
        return null;
      }

      const identity = await this.store.getIdentity();
      if (!identity) {
        return null;
      }

      const existingTrust = await this.store.getTrust(peerUserId);
      if (existingTrust && existingTrust.trustState === 'KEY_CHANGED') {
        return null;
      }

      const [spkCurrent, spkHistory, opks, opkArchive] = await Promise.all([
        this.store.getCurrentSpk(),
        this.store.getSpkHistory(),
        this.store.getOpks(),
        this.loadOpkArchive(nowMs),
      ]);
      const findSpk = (id: number): SignedPreKey | null => {
        if (spkCurrent && spkCurrent.spkId === id) return spkCurrent;
        return spkHistory.find((s) => s.spkId === id) ?? null;
      };

      let matchedActiveOpk: OneTimePreKey | null = null;
      const findOpk = (id: number): OneTimePreKey | null => {
        const found = opks.find((o) => o.opkId === id) ?? null;
        if (found) {
          matchedActiveOpk = found;
          return found;
        }
        return opkArchive.find((a) => a.opk.opkId === id)?.opk ?? null;
      };
      const findCached = (cacheKey: string): OneTimePreKey | null =>
        this.getFreshCachedOpk(cacheKey, nowMs);

      const x3dhJson = JSON.stringify(x3dhHeader);
      const lastOrderRaw = await this.store.getMeta(`${LAST_REKEY_ORDER_PREFIX}${peerUserId}`);
      const lastRekeyOrderId = lastOrderRaw ? Number.parseInt(lastOrderRaw, 10) || 0 : 0;
      const serverNewer =
        options?.serverOrderingId != null &&
        options.serverOrderingId > 0 &&
        options.serverOrderingId > lastRekeyOrderId;

      const mode: 'historical' | 'replace' =
        options?.forcePreferIncomingHandshake || serverNewer
          ? 'replace'
          : primaryState != null
            ? shouldPreferIncomingHandshake(primaryState.initTimestamp, x3dhHeader.ts)
            : 'replace';

      let blockedByTofu = false;
      try {
        const accepted = await acceptX3dhSession({
          myUserId: this.myUserId,
          myIdentity: identity,
          peerUserId,
          x3dhInitHeaderJson: x3dhJson,
          existingPeerTrust: existingTrust,
          findSignedPreKey: findSpk,
          findOneTimePreKey: findOpk,
          findCachedOpk: findCached,
          allowIdentityUpdate: mode !== 'historical',
          nowMs,
        });

        const decRes = await decryptDrMessage(accepted.state, drPayload, nowMs);
        if (!decRes) {
          this.rememberFailedX3dh(payloadHash, peerUserId, nowMs);
          return null;
        }

        if (mode !== 'historical') {
          await this.store.saveTrust(accepted.peerTrust.record);
        }

        // Consume active OPK after successful decrypt, archive it (30d TTL, max 250), and keep 60s replay cache.
        if (accepted.consumedOpkId != null && matchedActiveOpk) {
          const remaining = opks.filter((o) => o.opkId !== accepted.consumedOpkId);
          await this.store.saveOpks(remaining);
          await this.archiveOpks([matchedActiveOpk], nowMs);
          const cacheKey =
            accepted.opkCacheKey ??
            buildOpkReplayCacheKey(this.myUserId, peerUserId, x3dhHeader.ek_a, accepted.consumedOpkId);
          this.cacheUsedOpk(cacheKey, matchedActiveOpk, nowMs);
        }

        if (mode === 'historical') {
          if (!options?.skipVault) {
            await this.store.saveVaultEntry(decRes.vaultEntry);
          }
          return decRes.plaintext;
        }

        if (primaryState) {
          await this.pushAltSession(peerUserId, primaryState);
        }
        await this.store.saveDrSession(primaryHash, decRes.nextState);
        if (options?.serverOrderingId != null && options.serverOrderingId > lastRekeyOrderId) {
          await this.store.setMeta(`${LAST_REKEY_ORDER_PREFIX}${peerUserId}`, String(options.serverOrderingId));
        }
        if (x3dhHeader.ts > 0) {
          await this.store.setMeta(`${LAST_REKEY_TS_PREFIX}${peerUserId}`, String(x3dhHeader.ts));
        }
        if (!options?.skipVault) {
          await this.store.saveVaultEntry(decRes.vaultEntry);
        }
        return decRes.plaintext;
      } catch (err) {
        const maybeTrust = (err as Error & { peerTrust?: TofuEvaluationResult }).peerTrust;
        if (maybeTrust && mode !== 'historical') {
          await this.store.saveTrust(maybeTrust.record);
          if (!maybeTrust.allowed) {
            blockedByTofu = true;
          }
        }
        if (!blockedByTofu) {
          this.rememberFailedX3dh(payloadHash, peerUserId, nowMs);
        }
        return null;
      }
    });
  }

  /**
   * Ensure our own Sender Key exists for `groupId`, rotating automatically when members leave
   * or membership epoch advances with loss (SPEC-CRYPTO.md §5.3).
   */
  async ensureOwnSenderKey(
    groupId: number,
    currentMemberIds: number[],
    membershipEpoch: number,
  ): Promise<{
    state: SenderKeyRecord;
    rotated: boolean;
    peersNeedingDistribution: number[];
  }> {
    return this.groupMutex.run(String(groupId), async () => {
      const stateKey = senderKeyStateKey(groupId, this.myUserId);
      const membersMetaKey = `sk_members_${groupId}`;
      const epochMetaKey = `sk_epoch_${groupId}`;

      const [prevMembersRaw, prevEpochRaw] = await Promise.all([
        this.store.getMeta(membersMetaKey),
        this.store.getMeta(epochMetaKey),
      ]);
      const prevMemberIds = prevMembersRaw
        ? prevMembersRaw
            .split(',')
            .map((s) => Number.parseInt(s, 10))
            .filter((n) => Number.isInteger(n) && n > 0)
        : [];
      const prevEpoch = prevEpochRaw != null ? Number.parseInt(prevEpochRaw, 10) : -1;

      let state = await this.store.getSenderKey(stateKey);
      const rotated =
        !state || shouldRotateSenderKey(prevMemberIds, currentMemberIds, prevEpoch, membershipEpoch);

      if (rotated) {
        await this.store.deleteMetaByPrefix(`sk_dist_${groupId}_`);
        state = await generateSenderKeyRecord(groupId, this.myUserId);
        await this.store.saveSenderKey(stateKey, state);
      }

      const sortedMembers = Array.from(new Set(currentMemberIds))
        .filter((id) => id > 0)
        .sort((a, b) => a - b);
      await Promise.all([
        this.store.setMeta(membersMetaKey, sortedMembers.join(',')),
        this.store.setMeta(epochMetaKey, String(membershipEpoch)),
      ]);

      const expectedTag = `${state!.chainId}:${membershipEpoch}`;
      const peersNeedingDistribution: number[] = [];
      for (const peerId of sortedMembers) {
        if (peerId === this.myUserId) continue;
        const trust = await this.store.getTrust(peerId);
        if (trust && trust.trustState === 'KEY_CHANGED') continue;
        const cached = await this.store.getMeta(senderKeyDistCacheKey(groupId, peerId));
        if (cached !== expectedTag) {
          peersNeedingDistribution.push(peerId);
        }
      }

      return {
        state: state!,
        rotated,
        peersNeedingDistribution,
      };
    });
  }

  /**
   * Build a `DR1:`-encrypted Sender Key distribution payload for one recipient.
   * Returns `null` if recipient is blocked by TOFU `KEY_CHANGED`.
   */
  async buildEncryptedSenderKeyDistribution(
    groupId: number,
    recipientUserId: number,
    peerBundle?: PeerBundle,
    nowMs: number = Date.now(),
  ): Promise<{ payload: string; chainId: number } | null> {
    const trust = await this.store.getTrust(recipientUserId);
    if (trust && trust.trustState === 'KEY_CHANGED') return null;

    const stateKey = senderKeyStateKey(groupId, this.myUserId);
    let ownState = await this.store.getSenderKey(stateKey);
    if (!ownState) {
      ownState = await generateSenderKeyRecord(groupId, this.myUserId);
      await this.store.saveSenderKey(stateKey, ownState);
    }
    const distJson = buildSenderKeyDistributionJson(ownState);
    const payload = await this.encryptPairwiseMessage(recipientUserId, distJson, {
      peerBundle,
      nowMs,
    });
    return { payload, chainId: ownState.chainId };
  }

  async markSenderKeyDistributed(
    groupId: number,
    recipientUserId: number,
    chainId: number,
    membershipEpoch: number,
  ): Promise<void> {
    await this.store.setMeta(
      senderKeyDistCacheKey(groupId, recipientUserId),
      `${chainId}:${membershipEpoch}`,
    );
  }

  async encryptGroupMessage(
    groupId: number,
    plaintext: string,
    nowMs: number = Date.now(),
    options?: { skipVault?: boolean; requireExisting?: boolean },
  ): Promise<string> {
    return this.groupMutex.run(String(groupId), async () => {
      const stateKey = senderKeyStateKey(groupId, this.myUserId);
      let ownState = await this.store.getSenderKey(stateKey);
      if (!ownState) {
        if (options?.requireExisting) {
          throw new Error(`No distributed Sender Key for group ${groupId}`);
        }
        ownState = await generateSenderKeyRecord(groupId, this.myUserId);
        await this.store.saveSenderKey(stateKey, ownState);
      }
      const res = await encryptSk1Message(ownState, plaintext, nowMs);
      await this.store.saveSenderKey(stateKey, res.nextState);
      if (!options?.skipVault) {
        await this.store.saveVaultEntry(res.vaultEntry);
      }
      return res.payload;
    });
  }

  async decryptGroupMessage(
    groupId: number,
    senderUserId: number,
    skPayload: string,
    nowMs: number = Date.now(),
    options?: { skipVault?: boolean },
  ): Promise<string | null> {
    return this.groupMutex.run(String(groupId), async () => {
      const payloadHash = await sha256Hex(skPayload);
      const cached = await this.store.getVaultEntry(payloadHash);
      if (cached) return cached.plaintext;

      const stateKey = senderKeyStateKey(groupId, senderUserId);
      const state = await this.store.getSenderKey(stateKey);
      if (!state) return null;

      const res = await decryptSk1Message(state, skPayload, nowMs);
      if (!res) return null;

      await this.store.saveSenderKey(stateKey, res.nextState);
      if (!options?.skipVault) {
        await this.store.saveVaultEntry(res.vaultEntry);
      }
      return res.plaintext;
    });
  }

  /**
   * Decrypt any supported message envelope (`DR1:`, `SK1:`, `GCM1:`, or legacy CBC).
   */
  async decryptAnyMessage(params: {
    payload: string;
    peerOrSenderUserId: number;
    groupId?: number;
    isGroup: boolean;
    fallbackKeyHex?: string;
    fallbackIvHex?: string;
    nowMs?: number;
    isOwnMessage?: boolean;
    serverOrderingId?: number;
    skipVault?: boolean;
  }): Promise<string | null> {
    const {
      payload,
      peerOrSenderUserId,
      groupId,
      isGroup,
      fallbackKeyHex,
      fallbackIvHex,
      nowMs,
      isOwnMessage,
      serverOrderingId,
      skipVault,
    } = params;
    if (isDr1Payload(payload)) {
      return this.decryptPairwiseMessage(peerOrSenderUserId, payload, nowMs, {
        isOwnMessage,
        serverOrderingId,
        skipVault,
      });
    }
    if (isSk1Payload(payload)) {
      if (!isGroup || !groupId) return null;
      return this.decryptGroupMessage(groupId, peerOrSenderUserId, payload, nowMs, { skipVault });
    }
    if (!fallbackKeyHex) return null;
    try {
      return await decryptDirectOrLegacy(payload, fallbackKeyHex, fallbackIvHex);
    } catch {
      return null;
    }
  }

  /** Process an incoming `fetch_key_distributions` item according to SPEC-CRYPTO.md §5.4. */
  async handleKeyDistribution(
    record: KeyDistributionRecord,
    nowMs: number = Date.now(),
  ): Promise<HandleKeyDistributionOutcome> {
    switch (record.dist_type) {
      case 'sender_key': {
        if (record.sender_id === this.myUserId) {
          return { handled: false, action: 'sender_key_ignored', reason: 'invalid' };
        }
        const decrypted = await this.decryptPairwiseMessage(record.sender_id, record.payload, nowMs, {
          forcePreferIncomingHandshake: true,
          serverOrderingId: record.id > 0 ? record.id : undefined,
        });
        if (!decrypted) {
          const trust = await this.store.getTrust(record.sender_id);
          return {
            handled: false,
            action: 'sender_key_ignored',
            reason: trust?.trustState === 'KEY_CHANGED' ? 'tofu_blocked' : 'undecryptable',
          };
        }
        let parsed: { group_id?: number; sender_user_id?: number; chain_id?: number };
        try {
          parsed = JSON.parse(decrypted) as {
            group_id?: number;
            sender_user_id?: number;
            chain_id?: number;
          };
        } catch {
          return { handled: false, action: 'sender_key_ignored', reason: 'invalid' };
        }
        if (
          typeof parsed.group_id !== 'number' ||
          typeof parsed.sender_user_id !== 'number' ||
          (record.group_id > 0 && parsed.group_id !== record.group_id) ||
          parsed.sender_user_id !== record.sender_id ||
          parsed.sender_user_id === this.myUserId
        ) {
          return { handled: false, action: 'sender_key_ignored', reason: 'invalid' };
        }
        const gId = parsed.group_id;
        const sId = parsed.sender_user_id;
        return this.groupMutex.run(String(gId), async () => {
          const stateKey = senderKeyStateKey(gId, sId);
          const existing = await this.store.getSenderKey(stateKey);
          const imported = await importSenderKeyDistribution(decrypted, existing, {
            expectedGroupId: record.group_id > 0 ? record.group_id : gId,
            expectedSenderId: record.sender_id,
            myUserId: this.myUserId,
          });
          if (!imported) {
            return { handled: false, action: 'sender_key_ignored', reason: 'rewind' };
          }
          await this.store.saveSenderKey(stateKey, imported);
          await this.resetRecoveryBackoff('sender_key_request', gId, sId);
          return { handled: true, action: 'sender_key_imported' };
        });
      }

      case 'pairwise_rekey': {
        if (record.sender_id === this.myUserId) {
          return { handled: false, action: 'ignored', reason: 'invalid' };
        }
        const decrypted = await this.decryptPairwiseMessage(record.sender_id, record.payload, nowMs, {
          forcePreferIncomingHandshake: true,
          serverOrderingId: record.id > 0 ? record.id : undefined,
        });
        if (!decrypted) {
          const trust = await this.store.getTrust(record.sender_id);
          return {
            handled: false,
            action: 'ignored',
            reason: trust?.trustState === 'KEY_CHANGED' ? 'tofu_blocked' : 'undecryptable',
          };
        }
        let parsed: PairwiseRekeyPayload;
        try {
          parsed = JSON.parse(decrypted) as PairwiseRekeyPayload;
        } catch {
          return { handled: false, action: 'ignored', reason: 'invalid' };
        }
        if (parsed.type !== 'pairwise_rekey' || parsed.uid !== record.sender_id) {
          return { handled: false, action: 'ignored', reason: 'invalid' };
        }
        await this.resetRecoveryBackoff('pairwise_rekey_request', record.group_id, record.sender_id);
        return { handled: true, action: 'pairwise_rekey', rekeyPayload: parsed };
      }

      case 'sender_key_request':
      case 'pairwise_rekey_request': {
        if (record.sender_id === this.myUserId) {
          return { handled: false, action: 'ignored', reason: 'invalid' };
        }
        let parsed: KeyRecoveryRequestPayload;
        try {
          parsed = JSON.parse(record.payload) as KeyRecoveryRequestPayload;
        } catch {
          return { handled: false, action: 'ignored', reason: 'invalid' };
        }
        const watermarkKey = `${LAST_RECOVERY_TS_PREFIX}${record.dist_type}_${record.group_id}_${record.sender_id}`;
        const lastTsRaw = await this.store.getMeta(watermarkKey);
        const lastTs = lastTsRaw ? Number.parseInt(lastTsRaw, 10) || 0 : 0;
        const trust = await this.store.getTrust(record.sender_id);
        const valid = await verifyKeyRecoveryRequest(
          parsed,
          record.sender_id,
          record.group_id,
          trust,
          {
            expectedType: record.dist_type,
            nowMs,
            lastSeenTimestamp: lastTs > 0 ? lastTs : null,
          },
        );
        if (!valid) {
          return {
            handled: false,
            action: 'ignored',
            reason: trust?.trustState === 'KEY_CHANGED' ? 'tofu_blocked' : 'invalid',
          };
        }
        await this.store.setMeta(watermarkKey, String(parsed.timestamp));
        const allowed = this.canTriggerRecovery(parsed.type, parsed.groupId, record.sender_id, nowMs);
        if (!allowed) {
          return {
            handled: false,
            action: parsed.type,
            reason: 'cooldown',
            recoveryRequest: parsed,
            cooldownSkipped: true,
          };
        }
        if (parsed.resetPairwise) {
          await this.clearPeerSessions(record.sender_id);
        } else {
          this.clearPeerFailedX3dh(record.sender_id);
        }
        return { handled: true, action: parsed.type, recoveryRequest: parsed };
      }

      case 'identity_changed': {
        if (record.sender_id === this.myUserId) {
          return { handled: false, action: 'ignored', reason: 'invalid' };
        }
        let notice: IdentityChangedNotice;
        try {
          notice = JSON.parse(record.payload) as IdentityChangedNotice;
        } catch {
          return { handled: false, action: 'ignored', reason: 'invalid' };
        }
        const watermarkKey = `${LAST_IDENTITY_NOTICE_TS_PREFIX}${record.sender_id}`;
        const lastTsRaw = await this.store.getMeta(watermarkKey);
        const lastTs = lastTsRaw ? Number.parseInt(lastTsRaw, 10) || 0 : 0;
        const valid = await verifyIdentityChangedNotice(notice, record.sender_id, {
          nowMs,
          lastSeenTimestamp: lastTs > 0 ? lastTs : null,
        });
        if (!valid) {
          return { handled: false, action: 'ignored', reason: lastTs >= (notice?.timestamp ?? 0) ? 'stale' : 'invalid' };
        }
        await this.store.setMeta(watermarkKey, String(notice.timestamp));
        const peerTrust = await this.evaluatePeerIdentity(
          record.sender_id,
          notice.ikSignPubB64,
          notice.ikDhPubB64,
          nowMs,
        );
        if (peerTrust.changed || !peerTrust.allowed) {
          await this.clearPeerSessions(record.sender_id);
        }
        return {
          handled: true,
          action: 'identity_changed',
          peerTrust,
          identityNotice: notice,
        };
      }

      default:
        return { handled: false, action: 'ignored', reason: 'invalid' };
    }
  }

  async createSignedRecoveryRequest(
    type: 'sender_key_request' | 'pairwise_rekey_request',
    groupId: number,
    failedChainId: number,
    resetPairwise: boolean,
    timestamp?: number,
  ): Promise<KeyRecoveryRequestPayload> {
    const identity = await this.store.getIdentity();
    if (!identity) throw new Error('Local identity keys not initialized');
    return createSignedKeyRecoveryRequest({
      type,
      groupId,
      requesterId: this.myUserId,
      failedChainId,
      resetPairwise,
      myIdentity: identity,
      timestamp,
    });
  }

  async createMyIdentityChangedNotice(timestamp?: number): Promise<IdentityChangedNotice> {
    const identity = await this.store.getIdentity();
    if (!identity) throw new Error('Local identity keys not initialized');
    return createIdentityChangedNotice(this.myUserId, identity, timestamp);
  }

  async createPairwiseRekeyControl(timestamp?: number): Promise<PairwiseRekeyPayload> {
    return createPairwiseRekeyPayload(this.myUserId, timestamp);
  }

  /**
   * Encrypt file bytes with `CTR2` and produce v2 metadata JSON encrypted via `DR1:` or `SK1:`.
   * Remember: HTTP multipart `message_type` sent to `send_file` MUST always be `"file"`.
   */
  async encryptFileAttachment(params: {
    fileBytes: Uint8Array;
    name: string;
    mime: string;
    msgType: 'image' | 'audio' | 'file';
    duration?: number | null;
    caption?: string | null;
    isGroup: boolean;
    targetId: number; // peerUserId for 1-to-1, groupId for group
    peerBundle?: PeerBundle;
    nowMs?: number;
  }): Promise<{
    encryptedFileBytes: Uint8Array<ArrayBuffer>;
    encryptedMetadata: string;
    metadata: FileMetadataV2;
    httpMessageType: 'file';
  }> {
    const metadata = createFileMetadataV2({
      name: params.name,
      mime: params.mime,
      size: params.fileBytes.byteLength,
      msgType: params.msgType,
      duration: params.duration,
      caption: params.caption,
    });
    const encryptedFileBytes = await encryptCtr2Bytes(params.fileBytes, metadata.file_key!);
    const metadataJson = JSON.stringify(metadata);
    const encryptedMetadata = params.isGroup
      ? await this.encryptGroupMessage(params.targetId, metadataJson, params.nowMs)
      : await this.encryptPairwiseMessage(params.targetId, metadataJson, {
          peerBundle: params.peerBundle,
          nowMs: params.nowMs,
        });
    return {
      encryptedFileBytes,
      encryptedMetadata,
      metadata,
      httpMessageType: 'file',
    };
  }

  /** Decrypt downloaded file bytes (`CTR2` strictly when `e2eeVersion >= 2`, legacy `CTR1`/`CBC` otherwise). */
  async decryptFileAttachment(
    encryptedFileBytes: Uint8Array,
    metadata: Pick<FileMetadataV2, 'file_key' | 'file_iv'>,
    fallbackKeyHex?: string,
    fallbackIvHex?: string,
    options?: DecryptFileOptions,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const keyHex = metadata.file_key || fallbackKeyHex;
    const ivHex = metadata.file_iv || fallbackIvHex;
    if (!keyHex) {
      throw new Error('Missing file decryption key');
    }
    return decryptFileBytes(encryptedFileBytes, keyHex, ivHex, options);
  }
}
