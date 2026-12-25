import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildFormData,
  buildFormUrlEncoded,
  CryptionChatApiClient,
  NetworkMonitor,
  parseUtcTimestamp,
  toBool,
  toNum,
} from '../client';
import { createApiEndpoints, UnifiedPollController } from '../endpoints';
import { downloadAndDecryptFile, sendEncryptedFile } from '../uploads';
import {
  getCryptoRecord,
  getMediaCache,
  getMessagesByGroup,
  getRawEncryptedRow,
  getTrustedIdentity,
  getVaultEntry,
  IDB_STORES,
  loadAuthSession,
  loadChats,
  loadGroups,
  loadAllStickerPacks,
  saveAuthSession,
  saveChats,
  saveChatMeta,
  loadChatMeta,
  saveCryptoRecord,
  saveGroup,
  saveMediaCache,
  saveMessages,
  saveStickerPack,
  saveTrustedIdentity,
  saveVaultEntry,
  wipeDatabase,
} from '../../storage/indexedDb';
import {
  computeOutboxBackoffMs,
  OUTBOX_STATE_QUEUED,
  OUTBOX_STATE_SENT_AWAITING_SYNC,
  OUTBOX_SYNC_TTL_MS,
  OutboxManager,
} from '../../storage/outbox';
import {
  createDefaultSettings,
  getHashedDeviceId,
  hashPanicCode,
  isDeadManSwitchExpired,
  loadSettings,
  saveSettings,
  verifyPanicCode,
  wipeAllLocalData,
} from '../../storage/settings';

function createJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('API client payload formatting & normalization', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('builds application/x-www-form-urlencoded params properly and skips nulls', () => {
    const params = buildFormUrlEncoded({
      action: 'send_message',
      user_id: 42,
      is_view_once: true,
      disabled: false,
      empty: undefined,
      missing: null,
      text: 'ciao mondo',
    });
    expect(params.get('action')).toBe('send_message');
    expect(params.get('user_id')).toBe('42');
    expect(params.get('is_view_once')).toBe('true');
    expect(params.get('disabled')).toBe('false');
    expect(params.has('empty')).toBe(false);
    expect(params.has('missing')).toBe(false);
    expect(params.get('text')).toBe('ciao mondo');
  });

  it('builds multipart FormData with file attachment', () => {
    const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'application/octet-stream' });
    const fd = buildFormData(
      { action: 'send_file', group_id: 9, is_view_once: false, ignored: null },
      { field: 'encrypted_file', blob, filename: 'zk_payload.enc' },
    );
    expect(fd.get('action')).toBe('send_file');
    expect(fd.get('group_id')).toBe('9');
    expect(fd.get('is_view_once')).toBe('false');
    expect(fd.has('ignored')).toBe(false);
    const file = fd.get('encrypted_file') as File;
    expect(file).toBeTruthy();
    expect(file.name).toBe('zk_payload.enc');
  });

  it('coerces mysqli numeric strings, booleans, and UTC SQL timestamps', () => {
    expect(toNum('42')).toBe(42);
    expect(toNum('', 7)).toBe(7);
    expect(toBool('1')).toBe(true);
    expect(toBool('0')).toBe(false);
    expect(toBool(true)).toBe(true);
    expect(toBool('true')).toBe(true);
    const dt = parseUtcTimestamp('2026-12-23 13:10:00');
    expect(dt?.toISOString()).toBe('2026-12-23T13:10:00.000Z');
  });

  it('sends Bearer token, normalizes get_user_groups strings, and guards single-flight 401/ban', async () => {
    const onUnauthorized = vi.fn();
    const onBanned = vi.fn();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    fetchSpy.mockResolvedValueOnce(
      createJsonResponse({
        status: 'success',
        message: 'ok',
        data: [
          {
            id: '12',
            group_name: 'Alice & Bob',
            group_code: null,
            is_admin: '1',
            is_private_chat: '1',
            e2ee_version: '2',
            membership_epoch: '3',
            unread_count: '5',
            profile_picture_url: null,
            group_picture_url: null,
            last_message_timestamp: '2026-12-23 13:00:00',
            last_message: 'DR1:abc',
            is_online: 1,
          },
        ],
      }),
    );

    const client = new CryptionChatApiClient('/cc-backend', {
      getToken: () => 'tok_123',
      onUnauthorized,
      onBanned,
    });
    const endpoints = createApiEndpoints(client);
    const res = await endpoints.getUserGroups(7);

    expect(fetchSpy).toHaveBeenCalledWith(
      '/cc-backend/api.php',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer tok_123',
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        }),
      }),
    );
    expect(res.data?.[0]).toMatchObject({
      id: 12,
      is_admin: true,
      is_private_chat: true,
      e2ee_version: 2,
      membership_epoch: 3,
      unread_count: 5,
      is_online: true,
    });

    // Duplicate parallel 401 responses should only invoke onUnauthorized once.
    fetchSpy.mockImplementation(async () =>
      createJsonResponse({ status: 'unauthorized', message: 'Expired', data: null }, 401),
    );
    await Promise.all([endpoints.getPrekeyCount(7), endpoints.getPrekeyCount(7)]);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);

    // Ban detection
    client.resetAuthGuards();
    fetchSpy.mockResolvedValueOnce(
      createJsonResponse({ status: 'banned', message: 'Banned device', data: null }, 200),
    );
    await endpoints.getPrekeyCount(7);
    expect(onBanned).toHaveBeenCalledWith('Banned device');
  });

  it('tracks RTT quality transitions inside NetworkMonitor', () => {
    const monitor = new NetworkMonitor();
    const events: string[] = [];
    const unsub = monitor.subscribe((q) => events.push(q));
    monitor.recordSuccess(120);
    expect(monitor.getQuality()).toBe('GOOD');
    for (let i = 0; i < 6; i++) monitor.recordSuccess(2000);
    expect(monitor.getQuality()).toBe('POOR');
    monitor.recordFailure();
    monitor.recordFailure();
    expect(monitor.getQuality()).toBe('DISCONNECTED');
    unsub();
    expect(events).toContain('POOR');
    expect(events).toContain('DISCONNECTED');
  });

  it('aborts in-flight unified_poll immediately on activeCallId transition', async () => {
    let abortedCount = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          abortedCount += 1;
          const err = new Error('The operation was aborted.');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });

    const client = new CryptionChatApiClient('/cc-backend', { getToken: () => 't' });
    const endpoints = createApiEndpoints(client);
    const poll = new UnifiedPollController(endpoints);

    poll.start({
      userId: 1,
      deviceId: 'dev123',
      handlers: {},
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    poll.setActiveCallId(99);
    await Promise.resolve();
    expect(abortedCount).toBeGreaterThanOrEqual(1);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    poll.stop();
  });
});

describe('Encrypted uploads & downloads with local cache', () => {
  beforeEach(async () => {
    await wipeDatabase();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('forces message_type="file" for E2EE v2 uploads and serves self-sent media from cache', async () => {
    let capturedForm: FormData | null = null;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      capturedForm = init?.body as FormData;
      return createJsonResponse({ status: 'success', message: 'ok', data: null });
    });

    const client = new CryptionChatApiClient('/cc-backend', { getToken: () => 'tok' });
    const endpoints = createApiEndpoints(client);
    const rawPlain = new Uint8Array([10, 20, 30, 40, 50]);

    const result = await sendEncryptedFile({
      apiClient: endpoints,
      userId: 5,
      groupId: 10,
      e2eeVersion: 2,
      file: new Blob([rawPlain], { type: 'image/jpeg' }),
      fileName: 'photo.jpg',
      mimeType: 'image/jpeg',
      localCacheKey: 'local_self_1',
      cryptoHooks: {
        encryptMetadata: async (json) => `DR1:${btoa(json)}`,
        encryptStream: async (bytes) => new Uint8Array(bytes.map((b) => b ^ 0x55)),
      },
    });

    expect(result.response.status).toBe('success');
    expect(capturedForm).not.toBeNull();
    expect(capturedForm!.get('message_type')).toBe('file');
    expect(result.metadata.msg_type).toBe('image');
    expect(result.metadata.file_key).toHaveLength(64);
    expect(result.metadata.file_iv).toHaveLength(32);

    // Reading via downloadAndDecryptFile should hit cache and NOT trigger fetch.
    fetchSpy.mockClear();
    const downloaded = await downloadAndDecryptFile({
      apiClient: endpoints,
      userId: 5,
      fileId: 777,
      fileKeyHex: result.metadata.file_key!,
      fileIvHex: result.metadata.file_iv!,
      localCacheKey: 'local_self_1',
      decryptHooks: {
        decryptStream: async (bytes) => bytes,
      },
    });
    expect(downloaded.fromCache).toBe(true);
    expect(Array.from(downloaded.bytes)).toEqual(Array.from(rawPlain));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects PHP text/html error responses on download.php', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response('<html>Access denied</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=UTF-8' },
        }),
    );

    const client = new CryptionChatApiClient('/cc-backend', { getToken: () => 'tok' });
    const endpoints = createApiEndpoints(client);
    await expect(
      downloadAndDecryptFile({
        apiClient: endpoints,
        userId: 5,
        fileId: 888,
        fileKeyHex: 'a'.repeat(64),
        fileIvHex: 'b'.repeat(32),
        isViewOnce: true,
        decryptHooks: { decryptStream: async (b) => b },
      }),
    ).rejects.toThrow(/Content-Type/i);
  });
});

describe('Encrypted IndexedDB persistence & wipe', () => {
  beforeEach(async () => {
    await wipeDatabase();
  });

  it('encrypts sensitive payloads at rest across stores and round-trips cleanly', async () => {
    await saveAuthSession({
      userId: 11,
      username: 'alice',
      email: 'alice@example.com',
      token: 'super_secret_bearer_token',
      profilePictureUrl: null,
      isBetaTester: false,
      deviceId: 'dev_hash',
      createdAt: 1000,
    });

    // Verify raw IndexedDB row is encrypted (does NOT contain plaintext token).
    const rawAuth = await getRawEncryptedRow(IDB_STORES.AUTH_SESSION, 'current');
    expect(rawAuth?.cipher?.ivB64).toBeTruthy();
    expect(JSON.stringify(rawAuth)).not.toContain('super_secret_bearer_token');
    expect((await loadAuthSession())?.token).toBe('super_secret_bearer_token');

    // Messages
    await saveMessages(99, [
      {
        id: 1,
        username: 'alice',
        message: 'DR1:secret',
        decryptedText: 'Hello secret world',
        timestamp: '2026-12-23 12:00:00',
        isEdited: false,
        status: 1,
        user_id: 11,
        replyToMessageId: null,
        replyToUsername: null,
        replyToMessageContent: null,
        replyToMessageType: null,
        replyToIsViewOnce: false,
        profile_picture_url: null,
        message_type: 'text',
        file_id: null,
        file_url: null,
        file_name: null,
        file_mime_type: null,
        file_size: null,
        audio_duration: null,
        reactions: [],
        is_view_once: false,
        is_viewed_by_me: false,
      },
    ]);
    const rawMsg = await getRawEncryptedRow(IDB_STORES.MESSAGES, '99:1');
    expect(JSON.stringify(rawMsg)).not.toContain('Hello secret world');
    const msgs = await getMessagesByGroup(99);
    expect(msgs[0].decryptedText).toBe('Hello secret world');

    // Chats, chat_meta, groups, dr_vault, trusted_identities, sender_keys, media_cache, sticker_packs
    await saveChats([
      {
        id: 99,
        group_name: 'Secret Group',
        group_code: 'ABCD1234',
        is_admin: true,
        is_private_chat: false,
        e2ee_version: 2,
        membership_epoch: 1,
        unread_count: 2,
        profile_picture_url: null,
        group_picture_url: null,
        last_message_timestamp: null,
        last_message: null,
        is_online: false,
      },
    ]);
    expect((await loadChats())[0].group_name).toBe('Secret Group');

    await saveChatMeta({
      groupId: 99,
      groupName: 'Secret Group',
      isPrivateChat: false,
      isAdmin: true,
      adminsOnlyChat: false,
      autoDeleteMinutes: 10,
      e2eeVersion: 2,
      membershipEpoch: 1,
      groupPictureUrl: null,
      updatedAt: 123,
    });
    expect((await loadChatMeta(99))?.autoDeleteMinutes).toBe(10);

    await saveGroup({
      id: 99,
      group_name: 'Secret Group',
      group_code: 'ABCD1234',
      is_admin: true,
      is_private_chat: false,
      e2ee_version: 2,
      membership_epoch: 1,
      auto_delete_minutes: 10,
      admins_only_chat: false,
      group_picture_url: null,
    });
    expect((await loadGroups())[0].group_code).toBe('ABCD1234');

    await saveVaultEntry({
      ciphertextHash: 'hash_1',
      sessionId: 'sid_1',
      plaintext: 'decrypted vault text',
      createdAt: 100,
    });
    expect((await getVaultEntry('hash_1'))?.plaintext).toBe('decrypted vault text');

    await saveTrustedIdentity({
      peerUserId: 22,
      ikSignPubB64: 'sig',
      ikDhPubB64: 'dh',
      fingerprintHex: 'f'.repeat(64),
      trustState: 'VERIFIED',
      firstSeenAt: 1,
      verifiedAt: 2,
    });
    expect((await getTrustedIdentity(22))?.trustState).toBe('VERIFIED');

    await saveCryptoRecord('sk_state_99_11', { chainId: 42 });
    expect((await getCryptoRecord<{ chainId: number }>('sk_state_99_11'))?.chainId).toBe(42);

    await saveMediaCache('m1', new Uint8Array([9, 8, 7]), 'image/png', 'test.png');
    expect(Array.from((await getMediaCache('m1'))?.bytes ?? [])).toEqual([9, 8, 7]);

    await saveStickerPack({
      id: 'pack1',
      name: 'Favs',
      stickers: [],
      createdAt: 1,
      updatedAt: 1,
    });
    expect((await loadAllStickerPacks())[0].name).toBe('Favs');
  });

  it('persists settings, panic hashes, dead man switch, and wipes all local data cleanly', async () => {
    const panicHash = await hashPanicCode('MySecret99');
    expect(panicHash.startsWith('PBKDF2:')).toBe(true);
    expect(await verifyPanicCode('MySecret99', panicHash)).toBe(true);
    expect(await verifyPanicCode('WrongCode', panicHash)).toBe(false);

    const settings = createDefaultSettings();
    settings.theme = 'dark';
    settings.panic.panicCodeHash = panicHash;
    settings.panic.deadManSwitchDays = 3;
    settings.panic.lastActiveAt = Date.now() - 4 * 24 * 60 * 60 * 1000;
    await saveSettings(settings);

    const loaded = await loadSettings();
    expect(loaded.theme).toBe('dark');
    expect(isDeadManSwitchExpired(loaded.panic)).toBe(true);

    const devId = await getHashedDeviceId();
    expect(devId).toMatch(/^[a-f0-9]{64}$/);

    await saveAuthSession({
      userId: 1,
      username: 'bob',
      token: 'tok_wipe',
      profilePictureUrl: null,
      isBetaTester: false,
      deviceId: devId,
      createdAt: 1,
    });
    localStorage.setItem('extra_key', 'should_be_cleared');
    sessionStorage.setItem('session_key', 'should_be_cleared');

    await wipeAllLocalData({ preserveDeviceId: false });

    expect(await loadAuthSession()).toBeNull();
    expect(localStorage.getItem('extra_key')).toBeNull();
    expect(sessionStorage.getItem('session_key')).toBeNull();
    expect((await loadSettings()).panic.panicCodeHash).toBeNull();
  });
});

describe('OutboxManager FIFO, SENT_AWAITING_SYNC anti-flicker & exponential backoff', () => {
  beforeEach(async () => {
    await wipeDatabase();
  });

  it('computes exponential backoff capped at 60s', () => {
    expect(computeOutboxBackoffMs(1)).toBe(2_000);
    expect(computeOutboxBackoffMs(2)).toBe(4_000);
    expect(computeOutboxBackoffMs(3)).toBe(8_000);
    expect(computeOutboxBackoffMs(6)).toBe(60_000);
    expect(computeOutboxBackoffMs(10)).toBe(60_000);
  });

  it('drains in strict FIFO order, blocks subsequent group items on error, and reconciles SENT_AWAITING_SYNC', async () => {
    const outbox = new OutboxManager();
    await outbox.init();

    const t0 = 1_000_000;
    const m1 = await outbox.enqueueText({ groupId: 10, text: 'first', now: t0 });
    const m2 = await outbox.enqueueText({ groupId: 10, text: 'second', now: t0 + 10 });
    const m3 = await outbox.enqueueText({ groupId: 20, text: 'other-group', now: t0 + 20 });

    const sentOrder: string[] = [];
    // Fail m2 transiently; m1 and m3 should transition to SENT_AWAITING_SYNC while m2 backs off.
    const r1 = await outbox.drain(
      async (item) => {
        sentOrder.push(item.text);
        if (item.clientId === m2.clientId) return { ok: false, error: 'offline' };
        return { ok: true, encryptedPayload: `DR1:${item.text}` };
      },
      { now: t0 + 50, ignoreOnlineCheck: true },
    );

    expect(sentOrder).toEqual(['first', 'second', 'other-group']);
    expect(r1.sent).toBe(2);
    expect(r1.failed).toBe(1);
    expect(r1.remaining).toBe(1);

    const after = outbox.getAllItems();
    expect(after.find((i) => i.clientId === m1.clientId)?.status).toBe(OUTBOX_STATE_SENT_AWAITING_SYNC);
    expect(after.find((i) => i.clientId === m2.clientId)?.status).toBe(OUTBOX_STATE_QUEUED);
    expect(after.find((i) => i.clientId === m2.clientId)?.attempts).toBe(1);
    expect(after.find((i) => i.clientId === m2.clientId)?.nextRetryAt).toBe(t0 + 50 + 2_000);
    expect(after.find((i) => i.clientId === m3.clientId)?.status).toBe(OUTBOX_STATE_SENT_AWAITING_SYNC);

    // Reconcile m1 via server message match; m3 stays until TTL or server confirmation.
    const removed = await outbox.reconcileWithServerMessages(
      10,
      [
        {
          id: 500,
          username: 'alice',
          message: 'DR1:first',
          timestamp: '2026-12-23 12:00:00',
          isEdited: false,
          status: 0,
          user_id: 11,
          replyToMessageId: null,
          replyToUsername: null,
          replyToMessageContent: null,
          replyToMessageType: null,
          replyToIsViewOnce: false,
          profile_picture_url: null,
          message_type: 'text',
          file_id: null,
          file_url: null,
          file_name: null,
          file_mime_type: null,
          file_size: null,
          audio_duration: null,
          reactions: [],
          is_view_once: false,
          is_viewed_by_me: false,
        },
      ],
      11,
      t0 + 100,
    );
    expect(removed).toBe(1);
    expect(outbox.getItemsForGroup(10).map((i) => i.clientId)).toEqual([m2.clientId]);

    // After TTL expires, m3 is cleaned up automatically.
    const expiredRemoved = await outbox.reconcileWithServerMessages(
      20,
      [],
      11,
      t0 + 50 + OUTBOX_SYNC_TTL_MS + 1,
    );
    expect(expiredRemoved).toBe(1);
    outbox.dispose();
  });
});
