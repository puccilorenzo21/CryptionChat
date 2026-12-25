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
  type HistorySyncPayload,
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
  pairwiseAltSessionAlias,
  pairwiseSessionAlias,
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
  signDeviceCert,
  verifyDeviceCert,
  verifyQrForPeer,
} from './identity';
import {
  decryptDirectOrLegacy,
  encryptGcm1String,
  isControlZkPacket,
  sha256Hex,
} from './kdf';
import {
  buildSignedSenderKeyDistributionJson,
  createIdentityChangedNotice,
  createPairwiseRekeyPayload,
  createSignedKeyRecoveryRequest,
  decryptSk1Message,
  encryptSk1Message,
  generateSenderKeyRecord,
  importSenderKeyDistribution,
  isSk1Payload,
  parseSk1Envelope,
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
  /** Remote sender device number (default 1). */
  peerDeviceNum?: number;
  /** True when rendering our own outgoing message from THIS device: vault-only. */
  isOwnMessage?: boolean;
  /** True when message carries a known client_msg_id for vault fast-path lookup. */
  clientMsgId?: string | null;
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
  getDeviceTrust?(peerUserId: number, deviceNum: number): Promise<TrustRecord | null>;
  saveDeviceTrust?(record: TrustRecord): Promise<void>;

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
  private trust = new Map<string, TrustRecord>();
  private drSessions = new Map<string, DoubleRatchetState>();
  private senderKeys = new Map<string, SenderKeyRecord>();
  private meta = new Map<string, string>();
  private vault = new Map<string, EncryptedVaultRecord>();

  private trustKey(peerUserId: number, deviceNum = 1): string {
    return deviceNum > 1 ? `${peerUserId}:d${deviceNum}` : `${peerUserId}`;
  }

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
    return this.trust.get(this.trustKey(peerUserId, 1)) ?? null;
  }
  async saveTrust(record: TrustRecord): Promise<void> {
    this.trust.set(this.trustKey(record.peerUserId, record.deviceNum ?? 1), record);
  }
  async getDeviceTrust(peerUserId: number, deviceNum: number): Promise<TrustRecord | null> {
    return this.trust.get(this.trustKey(peerUserId, deviceNum)) ?? null;
  }
  async saveDeviceTrust(record: TrustRecord): Promise<void> {
    this.trust.set(this.trustKey(record.peerUserId, record.deviceNum ?? 1), record);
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
    | 'history_sync'
    | 'device_cert_ready'
    | 'ignored';
  reason?: 'undecryptable' | 'invalid' | 'rewind' | 'tofu_blocked' | 'stale' | 'cooldown';
  peerTrust?: TofuEvaluationResult;
  recoveryRequest?: KeyRecoveryRequestPayload;
  identityNotice?: IdentityChangedNotice;
  rekeyPayload?: PairwiseRekeyPayload;
  historySync?: HistorySyncPayload;
  deviceCertPayload?: Record<string, unknown>;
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
  private myDeviceNum: number;
  private readonly store: CryptoStateStore;
  private readonly failedX3dhPayloads = new Map<string, { peerUserId: number; peerDeviceNum: number; failedAt: number }>();
  private readonly opkReplayCache = new Map<string, { opk: OneTimePreKey; cachedAt: number }>();
  private readonly recoveryCooldowns = new Map<string, number>();
  private readonly pairwiseMutex = new KeyedMutex();
  private readonly groupMutex = new KeyedMutex();
  private readonly syncMutex = new KeyedMutex();
  private readonly realigningGroups = new Set<number>();

  constructor(myUserId: number, store: CryptoStateStore, myDeviceNum = 1) {
    this.myUserId = myUserId;
    this.store = store;
    this.myDeviceNum = myDeviceNum > 0 ? myDeviceNum : 1;
  }

  get userId(): number {
    return this.myUserId;
  }

  get deviceNum(): number {
    return this.myDeviceNum;
  }

  setDeviceNum(deviceNum: number): void {
    this.myDeviceNum = deviceNum > 0 ? Math.trunc(deviceNum) : 1;
  }

  private isExactSelfDevice(peerUserId: number, peerDeviceNum: number): boolean {
    return peerUserId === this.myUserId && peerDeviceNum === this.myDeviceNum;
  }

  private peerKey(peerUserId: number, peerDeviceNum = 1): string {
    return `${peerUserId}:${peerDeviceNum > 0 ? peerDeviceNum : 1}`;
  }

  private async getTrustInternal(peerUserId: number, peerDeviceNum = 1): Promise<TrustRecord | null> {
    const dev = peerDeviceNum > 0 ? peerDeviceNum : 1;
    if (this.store.getDeviceTrust) {
      return this.store.getDeviceTrust(peerUserId, dev);
    }
    return dev === 1 ? this.store.getTrust(peerUserId) : null;
  }

  private async saveTrustInternal(record: TrustRecord): Promise<void> {
    const dev = record.deviceNum && record.deviceNum > 0 ? record.deviceNum : 1;
    const normalized: TrustRecord = { ...record, deviceNum: dev };
    if (this.store.saveDeviceTrust) {
      await this.store.saveDeviceTrust(normalized);
    } else if (dev === 1) {
      await this.store.saveTrust(normalized);
    }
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

  private rememberFailedX3dh(
    hash: string,
    peerUserId: number,
    nowMs: number = Date.now(),
    peerDeviceNum = 1,
  ): void {
    if (this.failedX3dhPayloads.has(hash)) return;
    this.failedX3dhPayloads.set(hash, { peerUserId, peerDeviceNum, failedAt: nowMs });
    while (this.failedX3dhPayloads.size > MAX_FAILED_X3DH_HASHES) {
      const oldest = this.failedX3dhPayloads.keys().next().value;
      if (oldest !== undefined) {
        this.failedX3dhPayloads.delete(oldest);
      }
    }
  }

  clearPeerFailedX3dh(peerUserId: number, peerDeviceNum?: number): void {
    for (const [hash, entry] of this.failedX3dhPayloads.entries()) {
      if (
        entry.peerUserId === peerUserId &&
        (peerDeviceNum === undefined || entry.peerDeviceNum === peerDeviceNum)
      ) {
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
    options?: {
      deviceNum?: number;
      authByDeviceNum?: number | null;
      authCertSig?: string | null;
      authCertTs?: number | null;
      certifiedByPrimary?: boolean;
      primaryTrustState?: TrustRecord['trustState'];
    },
  ): Promise<TofuEvaluationResult> {
    const devNum = options?.deviceNum && options.deviceNum > 0 ? options.deviceNum : 1;
    const existing = await this.getTrustInternal(peerUserId, devNum);
    const result = await evaluateOrPinIdentity(
      existing,
      peerUserId,
      ikSignPubB64,
      ikDhPubB64,
      nowMs,
      {
        deviceNum: devNum,
        authByDeviceNum: options?.authByDeviceNum,
        authCertSig: options?.authCertSig,
        authCertTs: options?.authCertTs,
        certifiedByPrimary: options?.certifiedByPrimary,
        primaryTrustState: options?.primaryTrustState,
      },
    );
    await this.saveTrustInternal(result.record);
    return result;
  }

  /**
   * Verify a secondary device's `CC-DEV-CERT-v1` signature against the user's primary `IK_sign`.
   * Returns whether it is certified by the pinned primary key.
   */
  async verifyAndPinDevice(params: {
    userId: number;
    deviceNum: number;
    ikSignPubB64: string;
    ikDhPubB64: string;
    authByDeviceNum?: number | null;
    authCertSig?: string | null;
    authCertTs?: number | null;
    primaryIkSignPubB64?: string | null;
    nowMs?: number;
  }): Promise<TofuEvaluationResult> {
    const devNum = params.deviceNum > 0 ? params.deviceNum : 1;
    const nowMs = params.nowMs ?? Date.now();
    if (devNum === 1) {
      return this.evaluatePeerIdentity(params.userId, params.ikSignPubB64, params.ikDhPubB64, nowMs, {
        deviceNum: 1,
      });
    }
    const primaryTrust = await this.getTrustInternal(params.userId, 1);
    const myIdentity = params.userId === this.myUserId && this.myDeviceNum === 1 ? await this.store.getIdentity() : null;
    const primarySignPub =
      params.primaryIkSignPubB64 ??
      primaryTrust?.ikSignPubB64 ??
      myIdentity?.ikSignPubB64 ??
      null;
    const certified =
      primarySignPub != null &&
      params.authCertSig != null &&
      params.authCertTs != null &&
      (await verifyDeviceCert(
        primarySignPub,
        params.userId,
        devNum,
        params.ikSignPubB64,
        params.ikDhPubB64,
        params.authCertTs,
        params.authCertSig,
      ));
    const primaryState: TrustRecord['trustState'] =
      params.userId === this.myUserId && myIdentity ? 'VERIFIED' : primaryTrust?.trustState ?? 'UNVERIFIED';
    return this.evaluatePeerIdentity(params.userId, params.ikSignPubB64, params.ikDhPubB64, nowMs, {
      deviceNum: devNum,
      authByDeviceNum: params.authByDeviceNum ?? null,
      authCertSig: params.authCertSig ?? null,
      authCertTs: params.authCertTs ?? null,
      certifiedByPrimary: certified,
      primaryTrustState: primaryState,
    });
  }

  /** Sign a `CC-DEV-CERT-v1` certificate for a sibling device using this primary device's `IK_sign`. */
  async signDeviceCertification(
    targetDeviceNum: number,
    devIkSignPubB64: string,
    devIkDhPubB64: string,
    certTs: number = Date.now(),
  ): Promise<{ authCertSig: string; authCertTs: number }> {
    const identity = await this.store.getIdentity();
    if (!identity) throw new Error('Local identity keys not initialized');
    return signDeviceCert(
      identity.ikSignPrivB64,
      this.myUserId,
      targetDeviceNum,
      devIkSignPubB64,
      devIkDhPubB64,
      certTs,
    );
  }

  async getTrustRecord(peerUserId: number, peerDeviceNum = 1): Promise<TrustRecord | null> {
    return this.getTrustInternal(peerUserId, peerDeviceNum);
  }

  private async clearPeerSessionsInternal(peerUserId: number, peerDeviceNum = 1): Promise<void> {
    const aliases = [
      pairwiseSessionAlias(peerUserId, peerDeviceNum),
      pairwiseAltSessionAlias(peerUserId, peerDeviceNum),
    ];
    for (let i = 0; i < ALT_SESSION_SLOTS; i++) {
      aliases.push(pairwiseAltSessionAlias(peerUserId, peerDeviceNum, i));
    }
    const hashes = await Promise.all(aliases.map((a) => sessionAliasHash(a)));
    const deletes: Array<Promise<void>> = hashes.map((h) => this.store.deleteDrSession(h));

    if (this.store.listMetaByPrefix) {
      const [skDistKeys, healedKeys] = await Promise.all([
        this.store.listMetaByPrefix('sk_dist_'),
        this.store.listMetaByPrefix('e2ee_last_healed_'),
      ]);
      const suffix = peerDeviceNum > 1 ? `_${peerUserId}_d${peerDeviceNum}` : `_${peerUserId}`;
      for (const k of skDistKeys) {
        if (k.endsWith(suffix)) deletes.push(this.deleteMetaKeyCompat(k));
      }
      for (const k of healedKeys) {
        if (k.endsWith(suffix)) deletes.push(this.deleteMetaKeyCompat(k));
      }
    }

    for (const k of Array.from(this.recoveryCooldowns.keys())) {
      if (k.endsWith(`:${peerUserId}`) || k.endsWith(`:${peerUserId}:${peerDeviceNum}`)) {
        this.recoveryCooldowns.delete(k);
      }
    }
    this.clearPeerFailedX3dh(peerUserId, peerDeviceNum);
    await Promise.all(deletes);
  }

  async clearPeerSessions(peerUserId: number, peerDeviceNum = 1): Promise<void> {
    return this.pairwiseMutex.run(this.peerKey(peerUserId, peerDeviceNum), () =>
      this.clearPeerSessionsInternal(peerUserId, peerDeviceNum),
    );
  }

  /**
   * True if a valid, send-capable Double Ratchet session exists for `(peerUserId, peerDeviceNum)`
   * and peer device is not blocked by TOFU `KEY_CHANGED`. Auto-clears corrupt sessions (preserving vault).
   */
  async hasHealthyPairwiseSession(peerUserId: number, peerDeviceNum = 1): Promise<boolean> {
    const dev = peerDeviceNum > 0 ? peerDeviceNum : 1;
    if (this.isExactSelfDevice(peerUserId, dev)) return false;
    const trust = await this.getTrustInternal(peerUserId, dev);
    if (trust && trust.trustState === 'KEY_CHANGED') return false;
    const primaryHash = await sessionAliasHash(pairwiseSessionAlias(peerUserId, dev));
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
    currentMembers: Array<number | { userId: number; deviceNum: number }>,
    membershipEpoch: number,
  ): Promise<{ state: SenderKeyRecord; peersNeedingDistribution: number[]; targetsNeedingDistribution: Array<{ userId: number; deviceNum: number }> }> {
    return this.groupMutex.run(String(groupId), async () => {
      const stateKey = senderKeyStateKey(groupId, this.myUserId, this.myDeviceNum);
      await this.store.deleteMetaByPrefix(`sk_dist_${groupId}_`);
      const state = await generateSenderKeyRecord(groupId, this.myUserId, this.myDeviceNum);
      await this.store.saveSenderKey(stateKey, state);

      const targetMap = new Map<string, { userId: number; deviceNum: number }>();
      for (const m of currentMembers) {
        const uid = typeof m === 'number' ? m : m.userId;
        const dev = typeof m === 'number' ? 1 : m.deviceNum > 0 ? m.deviceNum : 1;
        if (uid > 0) targetMap.set(`${uid}:${dev}`, { userId: uid, deviceNum: dev });
      }
      const uniqueUserIds = Array.from(new Set(Array.from(targetMap.values()).map((t) => t.userId))).sort(
        (a, b) => a - b,
      );
      await Promise.all([
        this.store.setMeta(`sk_members_${groupId}`, uniqueUserIds.join(',')),
        this.store.setMeta(`sk_epoch_${groupId}`, String(membershipEpoch)),
      ]);

      const targetsNeedingDistribution: Array<{ userId: number; deviceNum: number }> = [];
      const peersNeedingDistribution: number[] = [];
      for (const t of targetMap.values()) {
        if (this.isExactSelfDevice(t.userId, t.deviceNum)) continue;
        const trust = await this.getTrustInternal(t.userId, t.deviceNum);
        if (trust && trust.trustState === 'KEY_CHANGED') continue;
        targetsNeedingDistribution.push(t);
        if (!peersNeedingDistribution.includes(t.userId)) peersNeedingDistribution.push(t.userId);
      }
      return { state, peersNeedingDistribution, targetsNeedingDistribution };
    });
  }

  async confirmVerifiedIdentity(
    peerUserId: number,
    nowMs: number = Date.now(),
    peerDeviceNum = 1,
  ): Promise<TrustRecord> {
    const existing = await this.getTrustInternal(peerUserId, peerDeviceNum);
    if (!existing) {
      throw new Error(`No trust record found for peer ${peerUserId}:${peerDeviceNum}`);
    }
    const updated = confirmVerifiedIdentityRecord(existing, nowMs);
    await this.saveTrustInternal(updated);
    await this.clearPeerSessions(peerUserId, peerDeviceNum);
    return updated;
  }

  async acceptKeyChange(peerUserId: number, peerDeviceNum = 1): Promise<TrustRecord> {
    const existing = await this.getTrustInternal(peerUserId, peerDeviceNum);
    if (!existing) {
      throw new Error(`No trust record found for peer ${peerUserId}:${peerDeviceNum}`);
    }
    const updated = acceptKeyChangeRecord(existing);
    await this.saveTrustInternal(updated);
    await this.clearPeerSessions(peerUserId, peerDeviceNum);
    return updated;
  }

  async verifyPeerQr(uri: string, peerUserId: number, peerDeviceNum = 1): Promise<boolean> {
    const record = await this.getTrustInternal(peerUserId, peerDeviceNum);
    if (!record) return false;
    const match = verifyQrForPeer(uri, record, peerUserId);
    if (match) {
      await this.confirmVerifiedIdentity(peerUserId, Date.now(), peerDeviceNum);
    }
    return match;
  }

  async getSafetyVerificationInfo(peerUserId: number, peerDeviceNum = 1): Promise<SafetyVerificationInfo> {
    const identity = await this.store.getIdentity();
    if (!identity) throw new Error('Local identity keys not initialized');
    const peerRecord = await this.getTrustInternal(peerUserId, peerDeviceNum);
    if (!peerRecord) throw new Error(`No trust record for peer ${peerUserId}:${peerDeviceNum}`);
    return buildSafetyVerificationInfo(this.myUserId, identity, peerRecord);
  }

  private async ensurePeerNotBlocked(peerUserId: number, peerDeviceNum = 1): Promise<void> {
    const trust = await this.getTrustInternal(peerUserId, peerDeviceNum);
    if (trust && trust.trustState === 'KEY_CHANGED') {
      throw new Error(`Peer ${peerUserId}:${peerDeviceNum} identity changed (TOFU fail-closed)`);
    }
  }

  private async initiatePairwiseSessionUnlocked(
    peerBundle: PeerBundle,
    nowMs: number = Date.now(),
  ): Promise<DoubleRatchetState> {
    const peerDeviceNum = peerBundle.device_num && peerBundle.device_num > 0 ? peerBundle.device_num : 1;
    if (this.isExactSelfDevice(peerBundle.user_id, peerDeviceNum)) {
      throw new Error('Cannot initiate Double Ratchet session with self device');
    }
    const identity = (await this.ensureLocalKeys(CRYPTO_CONSTANTS.DEFAULT_OPK_BATCH_SIZE, nowMs)).identity;
    const existingTrust = await this.getTrustInternal(peerBundle.user_id, peerDeviceNum);

    let certifiedByPrimary = false;
    let primaryTrustState: TrustRecord['trustState'] = 'UNVERIFIED';
    if (peerDeviceNum > 1 && peerBundle.auth_cert_sig && peerBundle.auth_cert_ts) {
      const primaryTrust = await this.getTrustInternal(peerBundle.user_id, 1);
      const primarySignPub =
        primaryTrust?.ikSignPubB64 ??
        (peerBundle.user_id === this.myUserId && this.myDeviceNum === 1 ? identity.ikSignPubB64 : null);
      if (primarySignPub) {
        certifiedByPrimary = await verifyDeviceCert(
          primarySignPub,
          peerBundle.user_id,
          peerDeviceNum,
          peerBundle.identity_sign_key,
          peerBundle.identity_dh_key,
          peerBundle.auth_cert_ts,
          peerBundle.auth_cert_sig,
        );
        primaryTrustState =
          peerBundle.user_id === this.myUserId && this.myDeviceNum === 1
            ? 'VERIFIED'
            : primaryTrust?.trustState ?? 'UNVERIFIED';
      }
    }

    let result;
    try {
      result = await initiateX3dhSession({
        myIdentity: identity,
        peerBundle,
        existingPeerTrust: existingTrust,
        myDeviceNum: this.myDeviceNum,
        peerDeviceNum,
        certifiedByPrimary,
        primaryTrustState,
        nowMs,
      });
    } catch (err) {
      const maybeTrust = (err as Error & { peerTrust?: TofuEvaluationResult }).peerTrust;
      if (maybeTrust) {
        await this.saveTrustInternal(maybeTrust.record);
        if (!maybeTrust.allowed) {
          await this.clearPeerSessionsInternal(peerBundle.user_id, peerDeviceNum);
        }
      }
      throw err;
    }
    await this.saveTrustInternal(result.peerTrust.record);
    const primaryHash = await sessionAliasHash(pairwiseSessionAlias(peerBundle.user_id, peerDeviceNum));
    const existingPrimary = await this.store.getDrSession(primaryHash);
    if (existingPrimary && isValidDrState(existingPrimary)) {
      await this.pushAltSession(peerBundle.user_id, existingPrimary, peerDeviceNum);
    }
    await this.store.saveDrSession(primaryHash, result.state);
    this.clearPeerFailedX3dh(peerBundle.user_id, peerDeviceNum);
    return result.state;
  }

  private async pushAltSession(
    peerUserId: number,
    state: DoubleRatchetState,
    peerDeviceNum = 1,
  ): Promise<void> {
    const slotHashes = await Promise.all(
      Array.from({ length: ALT_SESSION_SLOTS }, (_, i) =>
        sessionAliasHash(pairwiseAltSessionAlias(peerUserId, peerDeviceNum, i)),
      ),
    );
    for (let i = ALT_SESSION_SLOTS - 1; i > 0; i--) {
      const prev = await this.store.getDrSession(slotHashes[i - 1]);
      if (prev) {
        await this.store.saveDrSession(slotHashes[i], prev);
      }
    }
    await this.store.saveDrSession(slotHashes[0], state);
  }

  async initiatePairwiseSession(peerBundle: PeerBundle, nowMs: number = Date.now()): Promise<DoubleRatchetState> {
    const dev = peerBundle.device_num && peerBundle.device_num > 0 ? peerBundle.device_num : 1;
    return this.pairwiseMutex.run(this.peerKey(peerBundle.user_id, dev), () =>
      this.initiatePairwiseSessionUnlocked(peerBundle, nowMs),
    );
  }

  /**
   * Encrypt a 1-to-1 message with `DR1:` for `(peerUserId, peerDeviceNum)`.
   * Supports encrypting to own sibling devices (`peerUserId === myUserId && peerDeviceNum !== myDeviceNum`).
   */
  async encryptPairwiseMessage(
    peerUserId: number,
    plaintext: string,
    options?: {
      peerDeviceNum?: number;
      peerBundle?: PeerBundle;
      fallbackKeyHex?: string;
      nowMs?: number;
      skipVault?: boolean;
      clientMsgId?: string | null;
    },
  ): Promise<string> {
    if (isControlZkPacket(plaintext) && options?.fallbackKeyHex) {
      return encryptGcm1String(plaintext, options.fallbackKeyHex);
    }
    const peerDeviceNum =
      options?.peerDeviceNum && options.peerDeviceNum > 0
        ? options.peerDeviceNum
        : options?.peerBundle?.device_num && options.peerBundle.device_num > 0
          ? options.peerBundle.device_num
          : 1;
    if (this.isExactSelfDevice(peerUserId, peerDeviceNum)) {
      throw new Error('Cannot encrypt pairwise message to own exact device');
    }
    return this.pairwiseMutex.run(this.peerKey(peerUserId, peerDeviceNum), async () => {
      await this.ensurePeerNotBlocked(peerUserId, peerDeviceNum);

      const primaryHash = await sessionAliasHash(pairwiseSessionAlias(peerUserId, peerDeviceNum));
      let state = await this.store.getDrSession(primaryHash);
      if (state && (!isValidDrState(state) || !state.sendChainKeyB64)) {
        await this.store.deleteDrSession(primaryHash);
        state = null;
      }
      if (!state) {
        if (!options?.peerBundle) {
          throw new Error(`No active Double Ratchet session for peer ${peerUserId}:${peerDeviceNum}`);
        }
        state = await this.initiatePairwiseSessionUnlocked(options.peerBundle, options.nowMs);
      }

      const res = await encryptDrMessage(state, plaintext, options?.nowMs);
      await this.store.saveDrSession(primaryHash, res.nextState);
      if (!options?.skipVault) {
        await this.store.saveVaultEntry(res.vaultEntry);
        if (options?.clientMsgId) {
          await this.store.saveVaultEntry({
            ciphertextHash: await sha256Hex(`cmid:${this.myUserId}:${options.clientMsgId}`),
            sessionId: res.vaultEntry.sessionId,
            plaintext,
            createdAt: options.nowMs ?? Date.now(),
          });
        }
      }
      return res.payload;
    });
  }

  /**
   * Fan out a 1-to-1 plaintext into `envelopes_json` (`{"uid:dev": "DR1:..."}`) for all active
   * recipient devices AND own sibling devices.
   */
  async encryptEnvelopesForDevices(
    targets: Array<{ userId: number; deviceNum: number; bundle?: PeerBundle }>,
    plaintext: string,
    options?: { skipVault?: boolean; clientMsgId?: string | null; nowMs?: number },
  ): Promise<{ envelopes: Record<string, string>; expectedDevices: string[]; failedDevices: string[] }> {
    const envelopes: Record<string, string> = {};
    const expectedDevices: string[] = [];
    const failedDevices: string[] = [];
    const seen = new Set<string>();

    for (const t of targets) {
      const dev = t.deviceNum > 0 ? t.deviceNum : 1;
      if (t.userId <= 0 || this.isExactSelfDevice(t.userId, dev)) continue;
      const key = `${t.userId}:${dev}`;
      if (seen.has(key)) continue;
      seen.add(key);
      expectedDevices.push(key);
      try {
        envelopes[key] = await this.encryptPairwiseMessage(t.userId, plaintext, {
          peerDeviceNum: dev,
          peerBundle: t.bundle,
          skipVault: options?.skipVault,
          clientMsgId: options?.clientMsgId,
          nowMs: options?.nowMs,
        });
      } catch {
        failedDevices.push(key);
      }
    }
    return { envelopes, expectedDevices, failedDevices };
  }

  async lookupVaultByClientMsgId(clientMsgId: string, authorUserId = this.myUserId): Promise<string | null> {
    if (!clientMsgId) return null;
    const entry = await this.store.getVaultEntry(await sha256Hex(`cmid:${authorUserId}:${clientMsgId}`));
    return entry?.plaintext ?? null;
  }

  async saveVaultByClientMsgId(
    clientMsgId: string,
    plaintext: string,
    sessionId = 'history_sync',
    authorUserId = this.myUserId,
    nowMs = Date.now(),
  ): Promise<void> {
    if (!clientMsgId) return;
    await this.store.saveVaultEntry({
      ciphertextHash: await sha256Hex(`cmid:${authorUserId}:${clientMsgId}`),
      sessionId,
      plaintext,
      createdAt: nowMs,
    });
  }

  /**
   * Decrypt a 1-to-1 `DR1:` message from `(peerUserId, peerDeviceNum)` with vault fast-path,
   * `client_msg_id` vault fallback, primary/alt ring sessions, historical X3DH ephemeral decrypt,
   * OPK archive lookup, and simultaneous-init swap/rollback.
   */
  async decryptPairwiseMessage(
    peerUserId: number,
    drPayload: string,
    nowMs: number = Date.now(),
    options?: DecryptPairwiseOptions,
  ): Promise<string | null> {
    const x3dhPeek = extractX3dhInitHeader(drPayload);
    const peerDeviceNum =
      options?.peerDeviceNum && options.peerDeviceNum > 0
        ? options.peerDeviceNum
        : x3dhPeek?.sdn && x3dhPeek.sdn > 0
          ? x3dhPeek.sdn
          : 1;

    return this.pairwiseMutex.run(this.peerKey(peerUserId, peerDeviceNum), async () => {
      const payloadHash = await sha256Hex(drPayload);
      const cached = await this.store.getVaultEntry(payloadHash);
      if (cached) {
        return cached.plaintext;
      }

      if (options?.clientMsgId) {
        const byCmid = await this.lookupVaultByClientMsgId(options.clientMsgId, peerUserId);
        if (byCmid !== null) return byCmid;
      }

      // Only vault-only when message originated from THIS exact (userId, deviceNum) instance.
      if (options?.isOwnMessage && this.isExactSelfDevice(peerUserId, peerDeviceNum)) {
        return null;
      }

      const primaryHash = await sessionAliasHash(pairwiseSessionAlias(peerUserId, peerDeviceNum));
      const legacyAltHash = await sessionAliasHash(pairwiseAltSessionAlias(peerUserId, peerDeviceNum));
      const slotHashes = await Promise.all(
        Array.from({ length: ALT_SESSION_SLOTS }, (_, i) =>
          sessionAliasHash(pairwiseAltSessionAlias(peerUserId, peerDeviceNum, i)),
        ),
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
            if (options?.clientMsgId) {
              await this.saveVaultByClientMsgId(options.clientMsgId, res.plaintext, res.vaultEntry.sessionId, peerUserId, nowMs);
            }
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
            if (options?.clientMsgId) {
              await this.saveVaultByClientMsgId(options.clientMsgId, res.plaintext, res.vaultEntry.sessionId, peerUserId, nowMs);
            }
          }
          return res.plaintext;
        }
      }

      if (this.failedX3dhPayloads.has(payloadHash)) {
        return null;
      }

      const x3dhHeader = x3dhPeek;
      if (!x3dhHeader) {
        return null;
      }

      const identity = await this.store.getIdentity();
      if (!identity) {
        return null;
      }

      const existingTrust = await this.getTrustInternal(peerUserId, peerDeviceNum);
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
      const orderMetaKey =
        peerDeviceNum > 1
          ? `${LAST_REKEY_ORDER_PREFIX}${peerUserId}_d${peerDeviceNum}`
          : `${LAST_REKEY_ORDER_PREFIX}${peerUserId}`;
      const tsMetaKey =
        peerDeviceNum > 1
          ? `${LAST_REKEY_TS_PREFIX}${peerUserId}_d${peerDeviceNum}`
          : `${LAST_REKEY_TS_PREFIX}${peerUserId}`;
      const lastOrderRaw = await this.store.getMeta(orderMetaKey);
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
          myDeviceNum: this.myDeviceNum,
          myIdentity: identity,
          peerUserId,
          peerDeviceNum,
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
          this.rememberFailedX3dh(payloadHash, peerUserId, nowMs, peerDeviceNum);
          return null;
        }

        if (mode !== 'historical') {
          await this.saveTrustInternal(accepted.peerTrust.record);
        }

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
            if (options?.clientMsgId) {
              await this.saveVaultByClientMsgId(options.clientMsgId, decRes.plaintext, decRes.vaultEntry.sessionId, peerUserId, nowMs);
            }
          }
          return decRes.plaintext;
        }

        if (primaryState) {
          await this.pushAltSession(peerUserId, primaryState, peerDeviceNum);
        }
        await this.store.saveDrSession(primaryHash, decRes.nextState);
        if (options?.serverOrderingId != null && options.serverOrderingId > lastRekeyOrderId) {
          await this.store.setMeta(orderMetaKey, String(options.serverOrderingId));
        }
        if (x3dhHeader.ts > 0) {
          await this.store.setMeta(tsMetaKey, String(x3dhHeader.ts));
        }
        if (!options?.skipVault) {
          await this.store.saveVaultEntry(decRes.vaultEntry);
          if (options?.clientMsgId) {
            await this.saveVaultByClientMsgId(options.clientMsgId, decRes.plaintext, decRes.vaultEntry.sessionId, peerUserId, nowMs);
          }
        }
        return decRes.plaintext;
      } catch (err) {
        const maybeTrust = (err as Error & { peerTrust?: TofuEvaluationResult }).peerTrust;
        if (maybeTrust && mode !== 'historical') {
          await this.saveTrustInternal(maybeTrust.record);
          if (!maybeTrust.allowed) {
            blockedByTofu = true;
          }
        }
        if (!blockedByTofu) {
          this.rememberFailedX3dh(payloadHash, peerUserId, nowMs, peerDeviceNum);
        }
        return null;
      }
    });
  }

  /**
   * Ensure our own Sender Key exists for `(groupId, myUserId, myDeviceNum)`, rotating automatically
   * when members leave or membership epoch advances with loss (SPEC-CRYPTO.md §5.3).
   * Supports distributing to own sibling devices (`userId === myUserId && deviceNum !== myDeviceNum`).
   */
  async ensureOwnSenderKey(
    groupId: number,
    currentMembers: Array<number | { userId: number; deviceNum: number }>,
    membershipEpoch: number,
  ): Promise<{
    state: SenderKeyRecord;
    rotated: boolean;
    peersNeedingDistribution: number[];
    targetsNeedingDistribution: Array<{ userId: number; deviceNum: number }>;
  }> {
    return this.groupMutex.run(String(groupId), async () => {
      const stateKey = senderKeyStateKey(groupId, this.myUserId, this.myDeviceNum);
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

      const targetMap = new Map<string, { userId: number; deviceNum: number }>();
      for (const m of currentMembers) {
        const uid = typeof m === 'number' ? m : m.userId;
        const dev = typeof m === 'number' ? 1 : m.deviceNum > 0 ? m.deviceNum : 1;
        if (uid > 0) targetMap.set(`${uid}:${dev}`, { userId: uid, deviceNum: dev });
      }
      const uniqueUserIds = Array.from(
        new Set(Array.from(targetMap.values()).map((t) => t.userId)),
      ).sort((a, b) => a - b);

      let state = await this.store.getSenderKey(stateKey);
      const rotated =
        !state || shouldRotateSenderKey(prevMemberIds, uniqueUserIds, prevEpoch, membershipEpoch);

      if (rotated) {
        await this.store.deleteMetaByPrefix(`sk_dist_${groupId}_`);
        state = await generateSenderKeyRecord(groupId, this.myUserId, this.myDeviceNum);
        await this.store.saveSenderKey(stateKey, state);
      }

      await Promise.all([
        this.store.setMeta(membersMetaKey, uniqueUserIds.join(',')),
        this.store.setMeta(epochMetaKey, String(membershipEpoch)),
      ]);

      const expectedTag = `${state!.chainId}:${membershipEpoch}`;
      const peersNeedingDistribution: number[] = [];
      const targetsNeedingDistribution: Array<{ userId: number; deviceNum: number }> = [];
      for (const t of targetMap.values()) {
        if (this.isExactSelfDevice(t.userId, t.deviceNum)) continue;
        const trust = await this.getTrustInternal(t.userId, t.deviceNum);
        if (trust && trust.trustState === 'KEY_CHANGED') continue;
        const cached = await this.store.getMeta(
          senderKeyDistCacheKey(groupId, t.userId, t.deviceNum),
        );
        if (cached !== expectedTag) {
          targetsNeedingDistribution.push(t);
          if (!peersNeedingDistribution.includes(t.userId)) peersNeedingDistribution.push(t.userId);
        }
      }

      return {
        state: state!,
        rotated,
        peersNeedingDistribution,
        targetsNeedingDistribution,
      };
    });
  }

  /**
   * Build a `DR1:`-encrypted Sender Key distribution payload (`ver: 1` for dev 1, `ver: 2` + `CC-SKD-v2` sig for dev > 1).
   */
  async buildEncryptedSenderKeyDistribution(
    groupId: number,
    recipientUserId: number,
    peerBundle?: PeerBundle,
    nowMs: number = Date.now(),
    recipientDeviceNum?: number,
    epoch = 1,
  ): Promise<{ payload: string; chainId: number } | null> {
    const devNum =
      recipientDeviceNum && recipientDeviceNum > 0
        ? recipientDeviceNum
        : peerBundle?.device_num && peerBundle.device_num > 0
          ? peerBundle.device_num
          : 1;
    if (this.isExactSelfDevice(recipientUserId, devNum)) return null;
    const trust = await this.getTrustInternal(recipientUserId, devNum);
    if (trust && trust.trustState === 'KEY_CHANGED') return null;

    const stateKey = senderKeyStateKey(groupId, this.myUserId, this.myDeviceNum);
    let ownState = await this.store.getSenderKey(stateKey);
    if (!ownState) {
      ownState = await generateSenderKeyRecord(groupId, this.myUserId, this.myDeviceNum);
      await this.store.saveSenderKey(stateKey, ownState);
    }
    const myIdentity = await this.store.getIdentity();
    const distJson = await buildSignedSenderKeyDistributionJson(
      ownState,
      epoch,
      myIdentity?.ikSignPrivB64 ?? null,
    );
    const payload = await this.encryptPairwiseMessage(recipientUserId, distJson, {
      peerDeviceNum: devNum,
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
    recipientDeviceNum = 1,
  ): Promise<void> {
    await this.store.setMeta(
      senderKeyDistCacheKey(groupId, recipientUserId, recipientDeviceNum),
      `${chainId}:${membershipEpoch}`,
    );
  }

  async encryptGroupMessage(
    groupId: number,
    plaintext: string,
    nowMs: number = Date.now(),
    options?: { skipVault?: boolean; requireExisting?: boolean; clientMsgId?: string | null },
  ): Promise<string> {
    return this.groupMutex.run(String(groupId), async () => {
      const stateKey = senderKeyStateKey(groupId, this.myUserId, this.myDeviceNum);
      let ownState = await this.store.getSenderKey(stateKey);
      if (!ownState) {
        if (options?.requireExisting) {
          throw new Error(`No distributed Sender Key for group ${groupId}`);
        }
        ownState = await generateSenderKeyRecord(groupId, this.myUserId, this.myDeviceNum);
        await this.store.saveSenderKey(stateKey, ownState);
      }
      const res = await encryptSk1Message(ownState, plaintext, nowMs);
      await this.store.saveSenderKey(stateKey, res.nextState);
      if (!options?.skipVault) {
        await this.store.saveVaultEntry(res.vaultEntry);
        if (options?.clientMsgId) {
          await this.saveVaultByClientMsgId(
            options.clientMsgId,
            plaintext,
            res.vaultEntry.sessionId,
            this.myUserId,
            nowMs,
          );
        }
      }
      return res.payload;
    });
  }

  async decryptGroupMessage(
    groupId: number,
    senderUserId: number,
    skPayload: string,
    nowMs: number = Date.now(),
    options?: { skipVault?: boolean; senderDeviceNum?: number; clientMsgId?: string | null },
  ): Promise<string | null> {
    return this.groupMutex.run(String(groupId), async () => {
      const payloadHash = await sha256Hex(skPayload);
      const cached = await this.store.getVaultEntry(payloadHash);
      if (cached) return cached.plaintext;

      if (options?.clientMsgId) {
        const byCmid = await this.lookupVaultByClientMsgId(options.clientMsgId, senderUserId);
        if (byCmid !== null) return byCmid;
      }

      const parsedEnv = parseSk1Envelope(skPayload);
      const senderDeviceNum =
        options?.senderDeviceNum && options.senderDeviceNum > 0
          ? options.senderDeviceNum
          : parsedEnv?.senderDeviceNum ?? 1;

      const stateKey = senderKeyStateKey(groupId, senderUserId, senderDeviceNum);
      const state = await this.store.getSenderKey(stateKey);
      if (!state) return null;

      const res = await decryptSk1Message(state, skPayload, nowMs);
      if (!res) return null;

      await this.store.saveSenderKey(stateKey, res.nextState);
      if (!options?.skipVault) {
        await this.store.saveVaultEntry(res.vaultEntry);
        if (options?.clientMsgId) {
          await this.saveVaultByClientMsgId(
            options.clientMsgId,
            res.plaintext,
            res.vaultEntry.sessionId,
            senderUserId,
            nowMs,
          );
        }
      }
      return res.plaintext;
    });
  }

  /**
   * Decrypt any supported message envelope (`DR1:`, `SK1:`, `SK2:`, `GCM1:`, or legacy CBC).
   */
  async decryptAnyMessage(params: {
    payload: string;
    peerOrSenderUserId: number;
    senderDeviceNum?: number;
    clientMsgId?: string | null;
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
      senderDeviceNum = 1,
      clientMsgId,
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
        peerDeviceNum: senderDeviceNum,
        clientMsgId,
        isOwnMessage,
        serverOrderingId,
        skipVault,
      });
    }
    if (isSk1Payload(payload)) {
      if (!isGroup || !groupId) return null;
      return this.decryptGroupMessage(groupId, peerOrSenderUserId, payload, nowMs, {
        senderDeviceNum,
        clientMsgId,
        skipVault,
      });
    }
    if (!fallbackKeyHex) return null;
    try {
      return await decryptDirectOrLegacy(payload, fallbackKeyHex, fallbackIvHex);
    } catch {
      return null;
    }
  }

  /** Process an incoming `fetch_key_distributions` item (multi-device aware). */
  async handleKeyDistribution(
    record: KeyDistributionRecord,
    nowMs: number = Date.now(),
  ): Promise<HandleKeyDistributionOutcome> {
    const senderDevNum =
      record.sender_device_num && record.sender_device_num > 0 ? record.sender_device_num : 1;
    const isExactSelf = this.isExactSelfDevice(record.sender_id, senderDevNum);

    switch (record.dist_type) {
      case 'sender_key': {
        if (isExactSelf) {
          return { handled: false, action: 'sender_key_ignored', reason: 'invalid' };
        }
        const decrypted = await this.decryptPairwiseMessage(record.sender_id, record.payload, nowMs, {
          peerDeviceNum: senderDevNum,
          forcePreferIncomingHandshake: true,
          serverOrderingId: record.id > 0 ? record.id : undefined,
        });
        if (!decrypted) {
          const trust = await this.getTrustInternal(record.sender_id, senderDevNum);
          return {
            handled: false,
            action: 'sender_key_ignored',
            reason: trust?.trustState === 'KEY_CHANGED' ? 'tofu_blocked' : 'undecryptable',
          };
        }
        let parsed: { group_id?: number; sender_user_id?: number; sender_device_num?: number; chain_id?: number };
        try {
          parsed = JSON.parse(decrypted) as {
            group_id?: number;
            sender_user_id?: number;
            sender_device_num?: number;
            chain_id?: number;
          };
        } catch {
          return { handled: false, action: 'sender_key_ignored', reason: 'invalid' };
        }
        const distDevNum =
          typeof parsed.sender_device_num === 'number' && parsed.sender_device_num > 0
            ? parsed.sender_device_num
            : senderDevNum;
        if (
          typeof parsed.group_id !== 'number' ||
          typeof parsed.sender_user_id !== 'number' ||
          (record.group_id > 0 && parsed.group_id !== record.group_id) ||
          parsed.sender_user_id !== record.sender_id ||
          this.isExactSelfDevice(parsed.sender_user_id, distDevNum)
        ) {
          return { handled: false, action: 'sender_key_ignored', reason: 'invalid' };
        }
        const gId = parsed.group_id;
        const sId = parsed.sender_user_id;
        const senderTrust = await this.getTrustInternal(sId, distDevNum);
        return this.groupMutex.run(String(gId), async () => {
          const stateKey = senderKeyStateKey(gId, sId, distDevNum);
          const existing = await this.store.getSenderKey(stateKey);
          const imported = await importSenderKeyDistribution(decrypted, existing, {
            expectedGroupId: record.group_id > 0 ? record.group_id : gId,
            expectedSenderId: record.sender_id,
            expectedSenderDeviceNum: distDevNum,
            senderIkSignPubB64: senderTrust?.ikSignPubB64 ?? null,
            myUserId: this.myUserId,
            myDeviceNum: this.myDeviceNum,
          });
          if (!imported) {
            return { handled: false, action: 'sender_key_ignored', reason: 'rewind' };
          }
          await this.store.saveSenderKey(stateKey, imported);
          await this.resetRecoveryBackoff('sender_key_request', gId, sId);
          return { handled: true, action: 'sender_key_imported' };
        });
      }

      case 'history_sync': {
        if (record.sender_id !== this.myUserId || isExactSelf) {
          return { handled: false, action: 'ignored', reason: 'invalid' };
        }
        const decrypted = await this.decryptPairwiseMessage(record.sender_id, record.payload, nowMs, {
          peerDeviceNum: senderDevNum,
          forcePreferIncomingHandshake: true,
          serverOrderingId: record.id > 0 ? record.id : undefined,
        });
        if (!decrypted) {
          return { handled: false, action: 'ignored', reason: 'undecryptable' };
        }
        try {
          const parsed = JSON.parse(decrypted) as {
            group_id?: unknown;
            is_private_chat?: unknown;
            chunk_index?: unknown;
            total_chunks?: unknown;
            messages?: unknown;
          };
          if (!Array.isArray(parsed.messages)) {
            return { handled: false, action: 'ignored', reason: 'invalid' };
          }
          // Normalize both #11 and #14/#18 history_sync message field shapes.
          const payloadGroupId = Number(parsed.group_id ?? record.group_id ?? 0);
          const rawMsgs = parsed.messages as Array<Record<string, unknown>>;
          const normalizedMessages = rawMsgs.map((m) => ({
            id: Number(m.id ?? m.message_id ?? 0),
            group_id: Number(m.group_id ?? payloadGroupId) || payloadGroupId,
            user_id: Number(m.user_id ?? m.sender_user_id ?? 0),
            sender_device_num: Number(m.sender_device_num ?? 1) || 1,
            username: typeof m.username === 'string' ? m.username : '',
            text: typeof m.text === 'string' ? m.text : typeof m.plaintext === 'string' ? m.plaintext : '',
            timestamp: typeof m.timestamp === 'string' ? m.timestamp : '',
            message_type: (
              m.message_type === 'image' || m.message_type === 'audio' || m.message_type === 'file'
                ? m.message_type
                : 'text'
            ) as 'text' | 'image' | 'audio' | 'file',
            is_edited: Boolean(m.is_edited),
            file_id: typeof m.file_id === 'number' ? m.file_id : null,
            file_name: typeof m.file_name === 'string' ? m.file_name : null,
            file_mime_type: typeof m.file_mime_type === 'string' ? m.file_mime_type : null,
            file_size: typeof m.file_size === 'number' ? m.file_size : null,
            audio_duration: typeof m.audio_duration === 'number' ? m.audio_duration : null,
            file_key: typeof m.file_key === 'string' ? m.file_key : null,
            file_iv: typeof m.file_iv === 'string' ? m.file_iv : null,
            is_view_once: Boolean(m.is_view_once),
            client_msg_id: typeof m.client_msg_id === 'string' ? m.client_msg_id : null,
            reply_to_message_id: typeof m.reply_to_message_id === 'number' ? m.reply_to_message_id : null,
          }));
          return {
            handled: true,
            action: 'history_sync',
            historySync: {
              type: 'history_sync',
              ver: 1,
              group_id: payloadGroupId,
              is_private_chat: Boolean(parsed.is_private_chat),
              chunk_index: typeof parsed.chunk_index === 'number' ? parsed.chunk_index : 0,
              total_chunks: typeof parsed.total_chunks === 'number' ? parsed.total_chunks : 1,
              messages: normalizedMessages,
            },
          };
        } catch {
          return { handled: false, action: 'ignored', reason: 'invalid' };
        }
      }

      case 'device_cert_ready': {
        try {
          const payload = JSON.parse(record.payload) as Record<string, unknown>;
          return { handled: true, action: 'device_cert_ready', deviceCertPayload: payload };
        } catch {
          return { handled: false, action: 'ignored', reason: 'invalid' };
        }
      }

      case 'pairwise_rekey': {
        if (isExactSelf) {
          return { handled: false, action: 'ignored', reason: 'invalid' };
        }
        const decrypted = await this.decryptPairwiseMessage(record.sender_id, record.payload, nowMs, {
          peerDeviceNum: senderDevNum,
          forcePreferIncomingHandshake: true,
          serverOrderingId: record.id > 0 ? record.id : undefined,
        });
        if (!decrypted) {
          const trust = await this.getTrustInternal(record.sender_id, senderDevNum);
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
        if (isExactSelf) {
          return { handled: false, action: 'ignored', reason: 'invalid' };
        }
        let parsed: KeyRecoveryRequestPayload;
        try {
          parsed = JSON.parse(record.payload) as KeyRecoveryRequestPayload;
        } catch {
          return { handled: false, action: 'ignored', reason: 'invalid' };
        }
        const watermarkKey =
          senderDevNum > 1
            ? `${LAST_RECOVERY_TS_PREFIX}${record.dist_type}_${record.group_id}_${record.sender_id}_d${senderDevNum}`
            : `${LAST_RECOVERY_TS_PREFIX}${record.dist_type}_${record.group_id}_${record.sender_id}`;
        const lastTsRaw = await this.store.getMeta(watermarkKey);
        const lastTs = lastTsRaw ? Number.parseInt(lastTsRaw, 10) || 0 : 0;
        const trust = await this.getTrustInternal(record.sender_id, senderDevNum);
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
          await this.clearPeerSessions(record.sender_id, senderDevNum);
        } else {
          this.clearPeerFailedX3dh(record.sender_id, senderDevNum);
        }
        return { handled: true, action: parsed.type, recoveryRequest: parsed };
      }

      case 'identity_changed': {
        if (isExactSelf) {
          return { handled: false, action: 'ignored', reason: 'invalid' };
        }
        let notice: IdentityChangedNotice;
        try {
          notice = JSON.parse(record.payload) as IdentityChangedNotice;
        } catch {
          return { handled: false, action: 'ignored', reason: 'invalid' };
        }
        const watermarkKey =
          senderDevNum > 1
            ? `${LAST_IDENTITY_NOTICE_TS_PREFIX}${record.sender_id}_d${senderDevNum}`
            : `${LAST_IDENTITY_NOTICE_TS_PREFIX}${record.sender_id}`;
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
          { deviceNum: senderDevNum },
        );
        if (peerTrust.changed || !peerTrust.allowed) {
          await this.clearPeerSessions(record.sender_id, senderDevNum);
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
