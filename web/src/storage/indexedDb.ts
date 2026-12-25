/**
 * Encrypted IndexedDB persistence for CryptionChat Web.
 * - All sensitive payloads are encrypted at rest via WebCrypto AES-256-GCM (v2) with
 *   row-bound AAD (`${storeName}|${rowKey}`) using a device-local non-extractable CryptoKey
 *   stored directly in `_keystore` (no plaintext rawB64 fallback).
 * - Full multi-account isolation: when `setActiveStorageUser(userId)` is active, all
 *   per-user object stores namespace keys and index values under `u${userId}_`.
 * - Cross-tab BroadcastChannel coordinates closing handles before `wipeDatabase()`.
 *
 * Object stores:
 *  auth_session, messages, chats, chat_meta, groups, pending_outbox, dr_vault,
 *  trusted_identities, sender_keys, media_cache, sticker_packs, settings (+ _keystore)
 */

import type {
  AuthSession,
  ChatSummary,
  EncryptedVaultRecord,
  GroupInfo,
  LocalChatMeta,
  Message,
  OutboxItem,
  StickerPack,
  StorageCipherRecord,
  TrustRecord,
} from '../types';

export const IDB_NAME = 'cryptionchat_web_db';
export const IDB_VERSION = 1;
const KEYSTORE_ID = 'master_aes_gcm_key';
const CIPHER_VERSION_LEGACY = 1;
const CIPHER_VERSION = 2;
const DB_CONTROL_CHANNEL = 'cryptionchat_db_control';

export const IDB_STORES = {
  KEYSTORE: '_keystore',
  AUTH_SESSION: 'auth_session',
  MESSAGES: 'messages',
  CHATS: 'chats',
  CHAT_META: 'chat_meta',
  GROUPS: 'groups',
  PENDING_OUTBOX: 'pending_outbox',
  DR_VAULT: 'dr_vault',
  TRUSTED_IDENTITIES: 'trusted_identities',
  SENDER_KEYS: 'sender_keys',
  MEDIA_CACHE: 'media_cache',
  STICKER_PACKS: 'sticker_packs',
  SETTINGS: 'settings',
} as const;

interface EncryptedRow {
  [key: string]: unknown;
  cipher: StorageCipherRecord;
}

interface EncryptedMediaPayload {
  bytesB64: string;
  mimeType: string;
  fileName: string;
  size: number;
  createdAt: number;
}

export interface MediaCacheEntry {
  cacheKey: string;
  bytes: Uint8Array;
  mimeType: string;
  fileName: string;
  size: number;
  createdAt: number;
}

export interface StagedOutboxItem extends OutboxItem {
  ownerUserId?: number | null;
  encryptedSessionId?: string | null;
  stagedFileKey?: string | null;
  stagedFileName?: string | null;
  stagedFileMime?: string | null;
  stagedFileType?: 'image' | 'audio' | 'file' | null;
  stagedAudioDurationMs?: number | null;
}

// ==================== Multi-Account Storage Scoping ====================

let activeStorageUserId: number | null = null;

export function setActiveStorageUser(userId: number | null): void {
  activeStorageUserId =
    typeof userId === 'number' && Number.isInteger(userId) && userId > 0 ? userId : null;
}

export function getActiveStorageUser(): number | null {
  return activeStorageUserId;
}

function userPrefix(): string | null {
  return activeStorageUserId != null ? `u${activeStorageUserId}_` : null;
}

function scopeKey(raw: string): string {
  const prefix = userPrefix();
  if (!prefix) return raw;
  return raw.startsWith(prefix) ? raw : `${prefix}${raw}`;
}

function scopeNumericId(prefixTag: string, id: number): IDBValidKey {
  const prefix = userPrefix();
  return prefix ? `${prefix}${prefixTag}${id}` : id;
}

function scopeSenderKey(key: string): string {
  const prefix = userPrefix();
  if (!prefix) return key;
  return key.startsWith(prefix) ? key : `${prefix}${key}`;
}

function matchesActiveScope(rowKey: unknown): boolean {
  const prefix = userPrefix();
  if (prefix) {
    return typeof rowKey === 'string' && rowKey.startsWith(prefix);
  }
  return typeof rowKey !== 'string' || !/^u\d+_/.test(rowKey);
}

// ==================== Base64 & UTF-8 helpers (chunked, stack-safe) ====================

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 8192;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function buildAad(storeName: string, rowKey: IDBValidKey): ArrayBuffer {
  return toArrayBuffer(utf8Encoder.encode(`${storeName}|${String(rowKey)}`));
}

// ==================== Cross-Tab Control & DB Connection ====================

let dbPromise: Promise<IDBDatabase> | null = null;
let cachedMasterKey: CryptoKey | null = null;
let masterKeyPromise: Promise<CryptoKey> | null = null;
let controlChannel: BroadcastChannel | null = null;

function ensureControlChannel(): void {
  if (controlChannel || typeof BroadcastChannel === 'undefined') return;
  try {
    controlChannel = new BroadcastChannel(DB_CONTROL_CHANNEL);
    controlChannel.onmessage = (evt: MessageEvent<{ type?: string }>) => {
      if (evt.data?.type === 'close_db') {
        void closeDatabase();
      }
    };
  } catch {
    controlChannel = null;
  }
}

function broadcastCloseDatabase(): void {
  try {
    ensureControlChannel();
    controlChannel?.postMessage({ type: 'close_db' });
  } catch {
    // ignore BroadcastChannel failures in restricted contexts
  }
}

function openDatabase(): Promise<IDBDatabase> {
  ensureControlChannel();
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORES.KEYSTORE)) {
        db.createObjectStore(IDB_STORES.KEYSTORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(IDB_STORES.AUTH_SESSION)) {
        db.createObjectStore(IDB_STORES.AUTH_SESSION, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(IDB_STORES.MESSAGES)) {
        const msgStore = db.createObjectStore(IDB_STORES.MESSAGES, { keyPath: 'pk' });
        msgStore.createIndex('by_group', 'groupId', { unique: false });
      }
      if (!db.objectStoreNames.contains(IDB_STORES.CHATS)) {
        db.createObjectStore(IDB_STORES.CHATS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(IDB_STORES.CHAT_META)) {
        db.createObjectStore(IDB_STORES.CHAT_META, { keyPath: 'groupId' });
      }
      if (!db.objectStoreNames.contains(IDB_STORES.GROUPS)) {
        db.createObjectStore(IDB_STORES.GROUPS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(IDB_STORES.PENDING_OUTBOX)) {
        const outboxStore = db.createObjectStore(IDB_STORES.PENDING_OUTBOX, { keyPath: 'clientId' });
        outboxStore.createIndex('by_group', 'groupId', { unique: false });
      }
      if (!db.objectStoreNames.contains(IDB_STORES.DR_VAULT)) {
        const vaultStore = db.createObjectStore(IDB_STORES.DR_VAULT, { keyPath: 'ciphertextHash' });
        vaultStore.createIndex('by_session', 'sessionId', { unique: false });
      }
      if (!db.objectStoreNames.contains(IDB_STORES.TRUSTED_IDENTITIES)) {
        db.createObjectStore(IDB_STORES.TRUSTED_IDENTITIES, { keyPath: 'peerUserId' });
      }
      if (!db.objectStoreNames.contains(IDB_STORES.SENDER_KEYS)) {
        db.createObjectStore(IDB_STORES.SENDER_KEYS, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(IDB_STORES.MEDIA_CACHE)) {
        db.createObjectStore(IDB_STORES.MEDIA_CACHE, { keyPath: 'cacheKey' });
      }
      if (!db.objectStoreNames.contains(IDB_STORES.STICKER_PACKS)) {
        db.createObjectStore(IDB_STORES.STICKER_PACKS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(IDB_STORES.SETTINGS)) {
        db.createObjectStore(IDB_STORES.SETTINGS, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error ?? new Error('Failed to open IndexedDB'));
    };
  });
  return dbPromise;
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

async function getMasterKey(): Promise<CryptoKey> {
  if (cachedMasterKey) return cachedMasterKey;
  if (masterKeyPromise) return masterKeyPromise;

  masterKeyPromise = (async () => {
    const db = await openDatabase();
    const readTx = db.transaction(IDB_STORES.KEYSTORE, 'readonly');
    const existing = (await idbRequest(readTx.objectStore(IDB_STORES.KEYSTORE).get(KEYSTORE_ID))) as
      | { id: string; key?: CryptoKey }
      | undefined;

    if (existing?.key && typeof CryptoKey !== 'undefined' && existing.key instanceof CryptoKey) {
      cachedMasterKey = existing.key;
      return existing.key;
    }

    // Store strictly as a non-extractable CryptoKey (never persist raw key bytes in IndexedDB).
    const key = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
    const writeTx = db.transaction(IDB_STORES.KEYSTORE, 'readwrite');
    writeTx.objectStore(IDB_STORES.KEYSTORE).put({ id: KEYSTORE_ID, key });
    await txDone(writeTx);
    cachedMasterKey = key;
    return key;
  })();

  try {
    return await masterKeyPromise;
  } finally {
    masterKeyPromise = null;
  }
}

async function encryptPayload(
  value: unknown,
  storeName: string,
  rowKey: IDBValidKey,
): Promise<StorageCipherRecord> {
  const key = await getMasterKey();
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const plaintext = utf8Encoder.encode(JSON.stringify(value));
  const plainCopy = new Uint8Array(plaintext.byteLength);
  plainCopy.set(plaintext);
  plaintext.fill(0);
  try {
    const encrypted = new Uint8Array(
      await crypto.subtle.encrypt(
        {
          name: 'AES-GCM',
          iv: toArrayBuffer(iv),
          tagLength: 128,
          additionalData: buildAad(storeName, rowKey),
        },
        key,
        plainCopy.buffer,
      ),
    );
    return {
      ivB64: bytesToBase64(iv),
      ciphertextB64: bytesToBase64(encrypted),
      version: CIPHER_VERSION,
    };
  } finally {
    plainCopy.fill(0);
  }
}

async function decryptPayload<T>(
  record: StorageCipherRecord,
  storeName: string,
  rowKey: IDBValidKey,
): Promise<T> {
  const key = await getMasterKey();
  const iv = base64ToBytes(record.ivB64);
  const ciphertext = base64ToBytes(record.ciphertextB64);
  const params: AesGcmParams = {
    name: 'AES-GCM',
    iv: toArrayBuffer(iv),
    tagLength: 128,
  };
  if (record.version >= CIPHER_VERSION) {
    params.additionalData = buildAad(storeName, rowKey);
  } else if (record.version !== CIPHER_VERSION_LEGACY) {
    throw new Error(`Unsupported storage cipher version: ${record.version}`);
  }
  const decrypted = new Uint8Array(
    await crypto.subtle.decrypt(params, key, toArrayBuffer(ciphertext)),
  );
  try {
    return JSON.parse(utf8Decoder.decode(decrypted)) as T;
  } finally {
    decrypted.fill(0);
  }
}

async function decryptLegacyBytes(record: StorageCipherRecord): Promise<Uint8Array> {
  const key = await getMasterKey();
  const iv = base64ToBytes(record.ivB64);
  const ciphertext = base64ToBytes(record.ciphertextB64);
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(iv), tagLength: 128 },
      key,
      toArrayBuffer(ciphertext),
    ),
  );
}

async function putRow(storeName: string, row: EncryptedRow): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).put(row);
  await txDone(tx);
}

async function getRow(storeName: string, key: IDBValidKey): Promise<EncryptedRow | undefined> {
  const db = await openDatabase();
  const tx = db.transaction(storeName, 'readonly');
  return (await idbRequest(tx.objectStore(storeName).get(key))) as EncryptedRow | undefined;
}

async function getAllRows(storeName: string): Promise<EncryptedRow[]> {
  const db = await openDatabase();
  const tx = db.transaction(storeName, 'readonly');
  return (await idbRequest(tx.objectStore(storeName).getAll())) as EncryptedRow[];
}

async function deleteRow(storeName: string, key: IDBValidKey): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).delete(key);
  await txDone(tx);
}

async function clearStoreInActiveScope(storeName: string, keyPathField: string): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction(storeName, 'readwrite');
  const store = tx.objectStore(storeName);
  const keys = (await idbRequest(store.getAllKeys())) as IDBValidKey[];
  for (const k of keys) {
    if (matchesActiveScope(k)) {
      store.delete(k);
    }
  }
  void keyPathField;
  await txDone(tx);
}

/** Close DB handle (useful before wiping or in tests). */
export async function closeDatabase(): Promise<void> {
  if (dbPromise) {
    try {
      const db = await dbPromise;
      db.close();
    } catch {
      // ignore
    }
  }
  dbPromise = null;
  cachedMasterKey = null;
  masterKeyPromise = null;
}

/** Completely destroy the IndexedDB database & cached AES-GCM key (Panic / Wipe / Self-Destruct). */
export async function wipeDatabase(): Promise<void> {
  broadcastCloseDatabase();
  await closeDatabase();

  let lastBlocked = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, 60 * attempt));
    }
    const result = await new Promise<'deleted' | 'blocked'>((resolve, reject) => {
      const req = indexedDB.deleteDatabase(IDB_NAME);
      req.onsuccess = () => resolve('deleted');
      req.onerror = () => reject(req.error ?? new Error('Failed to delete IndexedDB'));
      req.onblocked = () => resolve('blocked');
    });
    if (result === 'deleted') {
      return;
    }
    lastBlocked = true;
    broadcastCloseDatabase();
  }
  if (lastBlocked) {
    throw new Error('IndexedDB wipe blocked by another open tab or connection');
  }
}

/** Clear only `auth_session` (preserves E2EE keys, vault, and cached messages on HTTP 401). */
export async function clearUserDataOnly(): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction(IDB_STORES.AUTH_SESSION, 'readwrite');
  tx.objectStore(IDB_STORES.AUTH_SESSION).clear();
  await txDone(tx);
}

/** Raw encrypted record inspection helper (for security/encryption unit tests). */
export async function getRawEncryptedRow(
  storeName: string,
  key: IDBValidKey,
): Promise<EncryptedRow | undefined> {
  return getRow(storeName, key);
}

// ==================== 1. auth_session ====================

export async function saveAuthSession(session: AuthSession): Promise<void> {
  const cipher = await encryptPayload(session, IDB_STORES.AUTH_SESSION, 'current');
  await putRow(IDB_STORES.AUTH_SESSION, { id: 'current', cipher });
}

export async function loadAuthSession(): Promise<AuthSession | null> {
  const row = await getRow(IDB_STORES.AUTH_SESSION, 'current');
  if (!row) return null;
  try {
    return await decryptPayload<AuthSession>(row.cipher, IDB_STORES.AUTH_SESSION, 'current');
  } catch {
    return null;
  }
}

export async function clearAuthSession(): Promise<void> {
  await deleteRow(IDB_STORES.AUTH_SESSION, 'current');
}

// ==================== 2. messages ====================

function messagePk(groupId: number, messageId: number): string {
  return scopeKey(`${groupId}:${messageId}`);
}

export async function saveMessages(groupId: number, messages: Message[]): Promise<void> {
  if (messages.length === 0) return;
  const db = await openDatabase();
  const scopedGroup = scopeNumericId('g', groupId);
  const encryptedRows: EncryptedRow[] = [];
  for (const m of messages) {
    const pk = messagePk(groupId, m.id);
    encryptedRows.push({
      pk,
      groupId: scopedGroup,
      cipher: await encryptPayload({ ...m, group_id: groupId }, IDB_STORES.MESSAGES, pk),
    });
  }
  const tx = db.transaction(IDB_STORES.MESSAGES, 'readwrite');
  const store = tx.objectStore(IDB_STORES.MESSAGES);
  for (const row of encryptedRows) {
    store.put(row);
  }
  await txDone(tx);
}

/** Incremental upsert for a group's messages plus optional deleted message IDs. */
export async function upsertGroupMessages(
  groupId: number,
  messages: Message[],
  deletedMessageIds: number[] = [],
): Promise<void> {
  if (messages.length === 0 && deletedMessageIds.length === 0) return;
  const db = await openDatabase();
  const scopedGroup = scopeNumericId('g', groupId);
  const encryptedRows: EncryptedRow[] = [];
  for (const m of messages) {
    const pk = messagePk(groupId, m.id);
    encryptedRows.push({
      pk,
      groupId: scopedGroup,
      cipher: await encryptPayload({ ...m, group_id: groupId }, IDB_STORES.MESSAGES, pk),
    });
  }
  const tx = db.transaction(IDB_STORES.MESSAGES, 'readwrite');
  const store = tx.objectStore(IDB_STORES.MESSAGES);
  for (const delId of deletedMessageIds) {
    store.delete(messagePk(groupId, delId));
  }
  for (const row of encryptedRows) {
    store.put(row);
  }
  await txDone(tx);
}

export async function replaceGroupMessages(groupId: number, messages: Message[]): Promise<void> {
  const db = await openDatabase();
  const scopedGroup = scopeNumericId('g', groupId);
  const encryptedRows: EncryptedRow[] = [];
  for (const m of messages) {
    const pk = messagePk(groupId, m.id);
    encryptedRows.push({
      pk,
      groupId: scopedGroup,
      cipher: await encryptPayload({ ...m, group_id: groupId }, IDB_STORES.MESSAGES, pk),
    });
  }
  const tx = db.transaction(IDB_STORES.MESSAGES, 'readwrite');
  const store = tx.objectStore(IDB_STORES.MESSAGES);
  const idx = store.index('by_group');
  const keys = (await idbRequest(idx.getAllKeys(scopedGroup))) as IDBValidKey[];
  for (const k of keys) store.delete(k);
  for (const row of encryptedRows) store.put(row);
  await txDone(tx);
}

export async function getMessagesByGroup(groupId: number): Promise<Message[]> {
  const db = await openDatabase();
  const scopedGroup = scopeNumericId('g', groupId);
  const tx = db.transaction(IDB_STORES.MESSAGES, 'readonly');
  const idx = tx.objectStore(IDB_STORES.MESSAGES).index('by_group');
  const rows = (await idbRequest(idx.getAll(scopedGroup))) as EncryptedRow[];
  const out: Message[] = [];
  for (const row of rows) {
    try {
      out.push(await decryptPayload<Message>(row.cipher, IDB_STORES.MESSAGES, String(row.pk)));
    } catch {
      // skip corrupted record
    }
  }
  out.sort((a, b) => a.id - b.id);
  return out;
}

export async function deleteStoredMessage(groupId: number, messageId: number): Promise<void> {
  await deleteRow(IDB_STORES.MESSAGES, messagePk(groupId, messageId));
}

export async function clearGroupMessages(groupId: number): Promise<void> {
  const db = await openDatabase();
  const scopedGroup = scopeNumericId('g', groupId);
  const tx = db.transaction(IDB_STORES.MESSAGES, 'readwrite');
  const store = tx.objectStore(IDB_STORES.MESSAGES);
  const keys = (await idbRequest(store.index('by_group').getAllKeys(scopedGroup))) as IDBValidKey[];
  for (const k of keys) store.delete(k);
  await txDone(tx);
}

// ==================== 3. chats ====================

export async function saveChats(chats: ChatSummary[]): Promise<void> {
  const db = await openDatabase();
  const rows: EncryptedRow[] = [];
  for (const chat of chats) {
    const id = scopeNumericId('c', chat.id);
    rows.push({ id, cipher: await encryptPayload(chat, IDB_STORES.CHATS, id) });
  }
  const tx = db.transaction(IDB_STORES.CHATS, 'readwrite');
  const store = tx.objectStore(IDB_STORES.CHATS);
  const existingKeys = (await idbRequest(store.getAllKeys())) as IDBValidKey[];
  for (const k of existingKeys) {
    if (matchesActiveScope(k)) store.delete(k);
  }
  for (const row of rows) store.put(row);
  await txDone(tx);
}

export async function loadChats(): Promise<ChatSummary[]> {
  const rows = await getAllRows(IDB_STORES.CHATS);
  const out: ChatSummary[] = [];
  for (const row of rows) {
    if (!matchesActiveScope(row.id)) continue;
    try {
      out.push(await decryptPayload<ChatSummary>(row.cipher, IDB_STORES.CHATS, row.id as IDBValidKey));
    } catch {
      // skip
    }
  }
  return out;
}

export async function deleteStoredChat(chatId: number): Promise<void> {
  await deleteRow(IDB_STORES.CHATS, scopeNumericId('c', chatId));
}

// ==================== 4. chat_meta ====================

export async function saveChatMeta(meta: LocalChatMeta): Promise<void> {
  const key = scopeNumericId('g', meta.groupId);
  await putRow(IDB_STORES.CHAT_META, {
    groupId: key,
    cipher: await encryptPayload(meta, IDB_STORES.CHAT_META, key),
  });
}

export async function loadChatMeta(groupId: number): Promise<LocalChatMeta | null> {
  const key = scopeNumericId('g', groupId);
  const row = await getRow(IDB_STORES.CHAT_META, key);
  if (!row) return null;
  try {
    return await decryptPayload<LocalChatMeta>(row.cipher, IDB_STORES.CHAT_META, key);
  } catch {
    return null;
  }
}

export async function loadAllChatMeta(): Promise<LocalChatMeta[]> {
  const rows = await getAllRows(IDB_STORES.CHAT_META);
  const out: LocalChatMeta[] = [];
  for (const row of rows) {
    if (!matchesActiveScope(row.groupId)) continue;
    try {
      out.push(
        await decryptPayload<LocalChatMeta>(
          row.cipher,
          IDB_STORES.CHAT_META,
          row.groupId as IDBValidKey,
        ),
      );
    } catch {
      // skip
    }
  }
  return out;
}

// ==================== 5. groups ====================

export async function saveGroup(group: GroupInfo): Promise<void> {
  const id = scopeNumericId('g', group.id);
  await putRow(IDB_STORES.GROUPS, {
    id,
    cipher: await encryptPayload(group, IDB_STORES.GROUPS, id),
  });
}

export async function saveGroups(groups: GroupInfo[]): Promise<void> {
  const db = await openDatabase();
  const rows: EncryptedRow[] = [];
  for (const g of groups) {
    const id = scopeNumericId('g', g.id);
    rows.push({ id, cipher: await encryptPayload(g, IDB_STORES.GROUPS, id) });
  }
  const tx = db.transaction(IDB_STORES.GROUPS, 'readwrite');
  const store = tx.objectStore(IDB_STORES.GROUPS);
  for (const row of rows) store.put(row);
  await txDone(tx);
}

export async function loadGroups(): Promise<GroupInfo[]> {
  const rows = await getAllRows(IDB_STORES.GROUPS);
  const out: GroupInfo[] = [];
  for (const row of rows) {
    if (!matchesActiveScope(row.id)) continue;
    try {
      out.push(await decryptPayload<GroupInfo>(row.cipher, IDB_STORES.GROUPS, row.id as IDBValidKey));
    } catch {
      // skip
    }
  }
  return out;
}

export async function deleteStoredGroup(groupId: number): Promise<void> {
  await deleteRow(IDB_STORES.GROUPS, scopeNumericId('g', groupId));
}

// ==================== 6. pending_outbox ====================

export async function saveOutboxItem(item: StagedOutboxItem): Promise<void> {
  const scopedClientId = scopeKey(item.clientId);
  const scopedGroup = scopeNumericId('g', item.groupId);
  const ownerUserId = item.ownerUserId ?? activeStorageUserId;
  await putRow(IDB_STORES.PENDING_OUTBOX, {
    clientId: scopedClientId,
    groupId: scopedGroup,
    cipher: await encryptPayload(
      { ...item, ownerUserId },
      IDB_STORES.PENDING_OUTBOX,
      scopedClientId,
    ),
  });
}

export async function loadAllOutboxItems(): Promise<StagedOutboxItem[]> {
  const rows = await getAllRows(IDB_STORES.PENDING_OUTBOX);
  const out: StagedOutboxItem[] = [];
  for (const row of rows) {
    if (!matchesActiveScope(row.clientId)) continue;
    try {
      out.push(
        await decryptPayload<StagedOutboxItem>(
          row.cipher,
          IDB_STORES.PENDING_OUTBOX,
          row.clientId as IDBValidKey,
        ),
      );
    } catch {
      // skip
    }
  }
  out.sort((a, b) => a.createdAt - b.createdAt);
  return out;
}

export async function loadOutboxByGroup(groupId: number): Promise<StagedOutboxItem[]> {
  const db = await openDatabase();
  const scopedGroup = scopeNumericId('g', groupId);
  const tx = db.transaction(IDB_STORES.PENDING_OUTBOX, 'readonly');
  const rows = (await idbRequest(
    tx.objectStore(IDB_STORES.PENDING_OUTBOX).index('by_group').getAll(scopedGroup),
  )) as EncryptedRow[];
  const out: StagedOutboxItem[] = [];
  for (const row of rows) {
    try {
      out.push(
        await decryptPayload<StagedOutboxItem>(
          row.cipher,
          IDB_STORES.PENDING_OUTBOX,
          row.clientId as IDBValidKey,
        ),
      );
    } catch {
      // skip
    }
  }
  out.sort((a, b) => a.createdAt - b.createdAt);
  return out;
}

export async function deleteOutboxItem(clientId: string): Promise<void> {
  await deleteRow(IDB_STORES.PENDING_OUTBOX, scopeKey(clientId));
}

export async function clearOutbox(): Promise<void> {
  await clearStoreInActiveScope(IDB_STORES.PENDING_OUTBOX, 'clientId');
}

// ==================== 7. dr_vault ====================

export async function saveVaultEntry(entry: EncryptedVaultRecord): Promise<void> {
  const hashKey = scopeKey(entry.ciphertextHash);
  const sessionKey = scopeKey(entry.sessionId);
  await putRow(IDB_STORES.DR_VAULT, {
    ciphertextHash: hashKey,
    sessionId: sessionKey,
    cipher: await encryptPayload(entry, IDB_STORES.DR_VAULT, hashKey),
  });
}

export async function getVaultEntry(ciphertextHash: string): Promise<EncryptedVaultRecord | null> {
  const hashKey = scopeKey(ciphertextHash);
  const row = await getRow(IDB_STORES.DR_VAULT, hashKey);
  if (!row) return null;
  try {
    return await decryptPayload<EncryptedVaultRecord>(row.cipher, IDB_STORES.DR_VAULT, hashKey);
  } catch {
    return null;
  }
}

export async function deleteVaultEntriesBySession(sessionId: string): Promise<void> {
  const db = await openDatabase();
  const sessionKey = scopeKey(sessionId);
  const tx = db.transaction(IDB_STORES.DR_VAULT, 'readwrite');
  const store = tx.objectStore(IDB_STORES.DR_VAULT);
  const keys = (await idbRequest(store.index('by_session').getAllKeys(sessionKey))) as IDBValidKey[];
  for (const k of keys) store.delete(k);
  await txDone(tx);
}

export async function clearVault(): Promise<void> {
  await clearStoreInActiveScope(IDB_STORES.DR_VAULT, 'ciphertextHash');
}

// ==================== 8. trusted_identities ====================

export async function saveTrustedIdentity(record: TrustRecord): Promise<void> {
  const key = scopeNumericId('p', record.peerUserId);
  await putRow(IDB_STORES.TRUSTED_IDENTITIES, {
    peerUserId: key,
    cipher: await encryptPayload(record, IDB_STORES.TRUSTED_IDENTITIES, key),
  });
}

export async function getTrustedIdentity(peerUserId: number): Promise<TrustRecord | null> {
  const key = scopeNumericId('p', peerUserId);
  const row = await getRow(IDB_STORES.TRUSTED_IDENTITIES, key);
  if (!row) return null;
  try {
    return await decryptPayload<TrustRecord>(row.cipher, IDB_STORES.TRUSTED_IDENTITIES, key);
  } catch {
    return null;
  }
}

export async function loadAllTrustedIdentities(): Promise<TrustRecord[]> {
  const rows = await getAllRows(IDB_STORES.TRUSTED_IDENTITIES);
  const out: TrustRecord[] = [];
  for (const row of rows) {
    if (!matchesActiveScope(row.peerUserId)) continue;
    try {
      out.push(
        await decryptPayload<TrustRecord>(
          row.cipher,
          IDB_STORES.TRUSTED_IDENTITIES,
          row.peerUserId as IDBValidKey,
        ),
      );
    } catch {
      // skip
    }
  }
  return out;
}

export async function deleteTrustedIdentity(peerUserId: number): Promise<void> {
  await deleteRow(IDB_STORES.TRUSTED_IDENTITIES, scopeNumericId('p', peerUserId));
}

// ==================== 9. sender_keys (also stores encrypted E2EE KV records) ====================

export async function saveCryptoRecord<T>(key: string, value: T): Promise<void> {
  const scoped = scopeSenderKey(key);
  await putRow(IDB_STORES.SENDER_KEYS, {
    key: scoped,
    cipher: await encryptPayload(value, IDB_STORES.SENDER_KEYS, scoped),
  });
}

export async function getCryptoRecord<T>(key: string): Promise<T | null> {
  const scoped = scopeSenderKey(key);
  const row = await getRow(IDB_STORES.SENDER_KEYS, scoped);
  if (!row) return null;
  try {
    return await decryptPayload<T>(row.cipher, IDB_STORES.SENDER_KEYS, scoped);
  } catch {
    return null;
  }
}

export async function deleteCryptoRecord(key: string): Promise<void> {
  await deleteRow(IDB_STORES.SENDER_KEYS, scopeSenderKey(key));
}

export async function listCryptoRecordKeys(prefix?: string): Promise<string[]> {
  const db = await openDatabase();
  const tx = db.transaction(IDB_STORES.SENDER_KEYS, 'readonly');
  const keys = (await idbRequest(tx.objectStore(IDB_STORES.SENDER_KEYS).getAllKeys())) as string[];
  const scopedKeys = keys.filter((k) => typeof k === 'string' && matchesActiveScope(k));
  if (!prefix) return scopedKeys;
  const scopedPrefix = scopeSenderKey(prefix);
  return scopedKeys.filter((k) => k.startsWith(scopedPrefix));
}

// ==================== 10. media_cache (encrypted metadata + bytes, zero plaintext columns) ====================

export async function saveMediaCache(
  cacheKey: string,
  bytes: Uint8Array,
  mimeType: string,
  fileName: string,
): Promise<void> {
  const scoped = scopeKey(cacheKey);
  const payload: EncryptedMediaPayload = {
    bytesB64: bytesToBase64(bytes),
    mimeType,
    fileName,
    size: bytes.byteLength,
    createdAt: Date.now(),
  };
  const cipher = await encryptPayload(payload, IDB_STORES.MEDIA_CACHE, scoped);
  await putRow(IDB_STORES.MEDIA_CACHE, { cacheKey: scoped, cipher });
}

export async function getMediaCache(cacheKey: string): Promise<MediaCacheEntry | null> {
  const scoped = scopeKey(cacheKey);
  const row = await getRow(IDB_STORES.MEDIA_CACHE, scoped);
  if (!row) return null;
  try {
    if (row.cipher.version >= CIPHER_VERSION) {
      const payload = await decryptPayload<EncryptedMediaPayload>(
        row.cipher,
        IDB_STORES.MEDIA_CACHE,
        scoped,
      );
      const bytes = base64ToBytes(payload.bytesB64);
      return {
        cacheKey,
        bytes,
        mimeType: payload.mimeType || 'application/octet-stream',
        fileName: payload.fileName || cacheKey,
        size: typeof payload.size === 'number' ? payload.size : bytes.byteLength,
        createdAt: typeof payload.createdAt === 'number' ? payload.createdAt : Date.now(),
      };
    }
    // Legacy v1 row compatibility
    const bytes = await decryptLegacyBytes(row.cipher);
    return {
      cacheKey,
      bytes,
      mimeType: typeof row.mimeType === 'string' ? row.mimeType : 'application/octet-stream',
      fileName: typeof row.fileName === 'string' ? row.fileName : cacheKey,
      size: typeof row.size === 'number' ? row.size : bytes.byteLength,
      createdAt: typeof row.createdAt === 'number' ? row.createdAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export async function deleteMediaCache(cacheKey: string): Promise<void> {
  await deleteRow(IDB_STORES.MEDIA_CACHE, scopeKey(cacheKey));
}

export async function clearMediaCache(): Promise<void> {
  await clearStoreInActiveScope(IDB_STORES.MEDIA_CACHE, 'cacheKey');
}

export async function getMediaCacheSize(): Promise<number> {
  const rows = await getAllRows(IDB_STORES.MEDIA_CACHE);
  let total = 0;
  for (const r of rows) {
    if (!matchesActiveScope(r.cacheKey)) continue;
    if (typeof r.size === 'number') {
      total += r.size;
    } else if (r.cipher?.ciphertextB64) {
      if (r.cipher.version >= CIPHER_VERSION) {
        try {
          const payload = await decryptPayload<EncryptedMediaPayload>(
            r.cipher,
            IDB_STORES.MEDIA_CACHE,
            String(r.cacheKey),
          );
          total += typeof payload.size === 'number' ? payload.size : Math.floor((payload.bytesB64.length * 3) / 4);
        } catch {
          total += Math.floor((r.cipher.ciphertextB64.length * 9) / 16);
        }
      } else {
        total += Math.floor((r.cipher.ciphertextB64.length * 3) / 4);
      }
    }
  }
  return total;
}

// ==================== 11. sticker_packs ====================

export async function saveStickerPack(pack: StickerPack): Promise<void> {
  const scoped = scopeKey(pack.id);
  await putRow(IDB_STORES.STICKER_PACKS, {
    id: scoped,
    cipher: await encryptPayload(pack, IDB_STORES.STICKER_PACKS, scoped),
  });
}

export async function loadAllStickerPacks(): Promise<StickerPack[]> {
  const rows = await getAllRows(IDB_STORES.STICKER_PACKS);
  const out: StickerPack[] = [];
  for (const row of rows) {
    if (!matchesActiveScope(row.id)) continue;
    try {
      out.push(
        await decryptPayload<StickerPack>(
          row.cipher,
          IDB_STORES.STICKER_PACKS,
          row.id as IDBValidKey,
        ),
      );
    } catch {
      // skip
    }
  }
  return out;
}

export async function deleteStickerPack(packId: string): Promise<void> {
  await deleteRow(IDB_STORES.STICKER_PACKS, scopeKey(packId));
}

export async function clearStickerPacks(): Promise<void> {
  await clearStoreInActiveScope(IDB_STORES.STICKER_PACKS, 'id');
}

// ==================== 12. settings ====================

export async function saveSettingRecord<T>(id: string, value: T): Promise<void> {
  const scoped = scopeKey(id);
  await putRow(IDB_STORES.SETTINGS, {
    id: scoped,
    cipher: await encryptPayload(value, IDB_STORES.SETTINGS, scoped),
  });
}

export async function loadSettingRecord<T>(id: string): Promise<T | null> {
  const scoped = scopeKey(id);
  const row = await getRow(IDB_STORES.SETTINGS, scoped);
  if (!row) return null;
  try {
    return await decryptPayload<T>(row.cipher, IDB_STORES.SETTINGS, scoped);
  } catch {
    return null;
  }
}

export async function deleteSettingRecord(id: string): Promise<void> {
  await deleteRow(IDB_STORES.SETTINGS, scopeKey(id));
}

// ==================== 13. Encrypted per-user helpers (TURN cache, transcripts, bio) ====================

const TURN_CACHE_SETTING_ID = 'metered_turn_cache_v2';
const TRANSCRIPTS_SETTING_ID = 'voice_transcripts_v1';
const USER_BIO_SETTING_ID = 'user_local_bio_v1';
const LAST_DIST_ID_SETTING_ID = 'last_dist_id_cursor_v1';
const LAST_SYNC_EVENT_ID_SETTING_ID = 'last_sync_event_id_cursor_v1';
const LAST_MSG_ID_SETTING_ID = 'last_msg_id_cursor_v1';

export async function saveEncryptedTurnCache<T>(cache: T): Promise<void> {
  await saveSettingRecord(TURN_CACHE_SETTING_ID, cache);
}

export async function loadEncryptedTurnCache<T>(): Promise<T | null> {
  return loadSettingRecord<T>(TURN_CACHE_SETTING_ID);
}

export async function clearEncryptedTurnCache(): Promise<void> {
  await deleteSettingRecord(TURN_CACHE_SETTING_ID);
}

export async function saveEncryptedTranscripts<T>(map: T): Promise<void> {
  await saveSettingRecord(TRANSCRIPTS_SETTING_ID, map);
}

export async function loadEncryptedTranscripts<T>(): Promise<T | null> {
  return loadSettingRecord<T>(TRANSCRIPTS_SETTING_ID);
}

export async function clearEncryptedTranscripts(): Promise<void> {
  await deleteSettingRecord(TRANSCRIPTS_SETTING_ID);
}

export async function saveUserBio(bio: string): Promise<void> {
  await saveSettingRecord(USER_BIO_SETTING_ID, bio);
}

export async function loadUserBio(): Promise<string> {
  return (await loadSettingRecord<string>(USER_BIO_SETTING_ID)) ?? '';
}

export async function saveLastDistIdCursor(distId: number): Promise<void> {
  await saveSettingRecord(LAST_DIST_ID_SETTING_ID, Math.max(0, Math.trunc(distId)));
}

export async function loadLastDistIdCursor(): Promise<number> {
  const val = await loadSettingRecord<number>(LAST_DIST_ID_SETTING_ID);
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? Math.trunc(val) : 0;
}

export async function saveLastSyncEventIdCursor(eventId: number): Promise<void> {
  await saveSettingRecord(LAST_SYNC_EVENT_ID_SETTING_ID, Math.max(0, Math.trunc(eventId)));
}

export async function loadLastSyncEventIdCursor(): Promise<number> {
  const val = await loadSettingRecord<number>(LAST_SYNC_EVENT_ID_SETTING_ID);
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? Math.trunc(val) : 0;
}

export async function saveLastMessageIdCursor(msgId: number): Promise<void> {
  await saveSettingRecord(LAST_MSG_ID_SETTING_ID, Math.max(0, Math.trunc(msgId)));
}

export async function loadLastMessageIdCursor(): Promise<number> {
  const val = await loadSettingRecord<number>(LAST_MSG_ID_SETTING_ID);
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? Math.trunc(val) : 0;
}
