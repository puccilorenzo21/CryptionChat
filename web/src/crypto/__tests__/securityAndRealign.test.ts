import { beforeEach, describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import {
  acceptX3dhSession,
  buildIkDhSignedDataV2,
  buildRecoveryCanonicalData,
  createIdentityChangedNotice,
  createSignedKeyRecoveryRequest,
  decryptDirectOrLegacy,
  decryptFileBytes,
  defaultInitialOpkId,
  defaultInitialSpkId,
  E2eeSessionOrchestrator,
  encryptCtr2Bytes,
  encryptLegacyCbcBytes,
  encryptLegacyCbcString,
  evaluateOrPinIdentity,
  generateIdentityKeyPair,
  generateOpkBatch,
  generateSenderKeyRecord,
  generateSignedPreKey,
  importSenderKeyDistribution,
  InMemoryCryptoStateStore,
  initiateX3dhSession,
  isValidDrState,
  parseDr1Envelope,
  signEcdsaDerB64,
  verifyIdentityChangedNotice,
  verifyKeyRecoveryRequest,
  verifyRemoteBundle,
  verifyRemoteIdentityKeys,
  buildSenderKeyDistributionJson,
} from '../index';
import { randomBytes, randomHex, utf8Encode, concatBytes } from '../safeBase64';
import type { PeerBundle } from '../../types/crypto';
import {
  getMediaCache,
  getMessagesByGroup,
  getRawEncryptedRow,
  IDB_STORES,
  loadAuthSession,
  loadChats,
  saveAuthSession,
  saveChats,
  saveMediaCache,
  saveMessages,
  setActiveStorageUser,
  wipeDatabase,
} from '../../storage/indexedDb';
import { OutboxManager } from '../../storage/outbox';
import { CryptionChatApiClient, validateBackendBaseUrl } from '../../api/client';
import { createApiEndpoints, UnifiedPollController } from '../../api/endpoints';
import { sanitizeBlobMimeType, sanitizeFileName } from '../../api/uploads';
import { evaluateSafeArithmetic } from '../../components/common/DecoyScreen';
import {
  getPinLockoutRemainingMs,
  importStickerPackFromZip,
  isValidGifBytes,
  MAX_STICKER_ZIP_ENTRIES,
  recordPinAttemptResult,
  resetPinAttempts,
  verifyWebAuthnBiometric,
} from '../../services';

async function makePeerBundle(userId: number, withOpk = true, withV2Sig = true) {
  const identity = await generateIdentityKeyPair(Date.now(), withV2Sig ? userId : undefined);
  const spk = await generateSignedPreKey(userId, identity, defaultInitialSpkId(), Date.now());
  const opks = withOpk ? await generateOpkBatch(defaultInitialOpkId(), 2) : [];
  const bundle: PeerBundle = {
    user_id: userId,
    identity_sign_key: identity.ikSignPubB64,
    identity_dh_key: identity.ikDhPubB64,
    identity_dh_sig: identity.ikDhSigB64,
    ...(identity.ikDhSigV2B64 ? { identity_dh_sig_v2: identity.ikDhSigV2B64 } : {}),
    spk_id: spk.spkId,
    spk_pub: spk.spkPubB64,
    spk_sig: spk.spkSigB64,
    spk_created_at: spk.spkCreatedAt,
    opk_id: opks[0]?.opkId ?? null,
    opk_pub: opks[0]?.opkPubB64 ?? null,
  };
  return { identity, spk, opks, bundle };
}

describe('CC-IKDH-v2 domain binding & dual verification', () => {
  it('accepts valid v2 sig, rejects wrong userId / tampered v2 sig, and allows legacy v1-only fallback', async () => {
    const alice = await makePeerBundle(101, true, true);
    expect(alice.bundle.identity_dh_sig_v2).toBeTruthy();
    expect(await verifyRemoteBundle(alice.bundle)).toBe(true);
    expect(
      await verifyRemoteIdentityKeys({
        user_id: 101,
        identity_sign_key: alice.identity.ikSignPubB64,
        identity_dh_key: alice.identity.ikDhPubB64,
        identity_dh_sig: alice.identity.ikDhSigB64,
        identity_dh_sig_v2: alice.identity.ikDhSigV2B64,
      }),
    ).toBe(true);

    // Wrong user_id with v2 sig must fail strictly (no downgrade to v1).
    expect(
      await verifyRemoteIdentityKeys({
        user_id: 202,
        identity_sign_key: alice.identity.ikSignPubB64,
        identity_dh_key: alice.identity.ikDhPubB64,
        identity_dh_sig: alice.identity.ikDhSigB64,
        identity_dh_sig_v2: alice.identity.ikDhSigV2B64,
      }),
    ).toBe(false);

    // Tampered v2 sig must fail strictly (no downgrade to v1).
    expect(
      await verifyRemoteBundle({
        ...alice.bundle,
        identity_dh_sig_v2: await signEcdsaDerB64(
          alice.identity.ikSignPrivB64,
          buildIkDhSignedDataV2(999, alice.identity.ikDhPubB64),
        ),
      }),
    ).toBe(false);

    // Legacy peer (<= 79.3) without v2 sig still verifies via v1 + spk_sig.
    const legacy = await makePeerBundle(303, true, false);
    expect(legacy.bundle.identity_dh_sig_v2).toBeUndefined();
    expect(await verifyRemoteBundle(legacy.bundle)).toBe(true);
  });

  it('rejects X3DH header with mismatched v2 signature userId', async () => {
    const alice = await generateIdentityKeyPair(Date.now(), 10);
    const bob = await makePeerBundle(20, false, true);
    const init = await initiateX3dhSession({
      myIdentity: alice,
      peerBundle: bob.bundle,
      existingPeerTrust: null,
    });
    expect(init.x3dhHeader.ik_dh_sig_v2_a).toBeTruthy();

    // Presenting Alice's (uid=10) v2 header as peerUserId=99 must throw.
    await expect(
      acceptX3dhSession({
        myUserId: 20,
        myIdentity: bob.identity,
        peerUserId: 99,
        x3dhInitHeaderJson: init.x3dhHeaderJson,
        existingPeerTrust: null,
        findSignedPreKey: (id) => (id === bob.spk.spkId ? bob.spk : null),
        findOneTimePreKey: () => null,
      }),
    ).rejects.toThrow(/IK_dh/i);
  }, 30_000);
});

describe('SenderKey injection parity (#12.1) & recovery/identity freshness', () => {
  it('rejects cross-sender, cross-group, and self-key SenderKey distributions', async () => {
    const aliceSk = await generateSenderKeyRecord(500, 10);
    const json = buildSenderKeyDistributionJson(aliceSk);

    expect(
      await importSenderKeyDistribution(json, null, {
        expectedGroupId: 999,
        expectedSenderId: 10,
        myUserId: 20,
      }),
    ).toBeNull();
    expect(
      await importSenderKeyDistribution(json, null, {
        expectedGroupId: 500,
        expectedSenderId: 77,
        myUserId: 20,
      }),
    ).toBeNull();
    expect(
      await importSenderKeyDistribution(json, null, {
        expectedGroupId: 500,
        expectedSenderId: 10,
        myUserId: 10,
      }),
    ).toBeNull();
    expect(
      await importSenderKeyDistribution(json, null, {
        expectedGroupId: 500,
        expectedSenderId: 10,
        myUserId: 20,
      }),
    ).not.toBeNull();
  });

  it('enforces expectedType, timestamp freshness, and monotonic watermark on recovery requests & identity notices', async () => {
    const alice = await generateIdentityKeyPair(Date.now(), 10);
    const trust = (await evaluateOrPinIdentity(null, 10, alice.ikSignPubB64, alice.ikDhPubB64)).record;
    const now = Date.now();

    const req = await createSignedKeyRecoveryRequest({
      type: 'sender_key_request',
      groupId: 500,
      requesterId: 10,
      failedChainId: 1,
      resetPairwise: false,
      myIdentity: alice,
      timestamp: now,
    });
    expect(buildRecoveryCanonicalData(req).byteLength).toBeGreaterThan(0);
    expect(
      await verifyKeyRecoveryRequest(req, 10, 500, trust, {
        expectedType: 'pairwise_rekey_request',
        nowMs: now,
      }),
    ).toBe(false);
    expect(
      await verifyKeyRecoveryRequest(req, 10, 500, trust, {
        expectedType: 'sender_key_request',
        nowMs: now + 25 * 60 * 60 * 1000, // expired > 24h
      }),
    ).toBe(false);
    expect(
      await verifyKeyRecoveryRequest(req, 10, 500, trust, {
        expectedType: 'sender_key_request',
        nowMs: now,
        lastSeenTimestamp: now, // replay / non-monotonic
      }),
    ).toBe(false);
    expect(
      await verifyKeyRecoveryRequest(req, 10, 500, trust, {
        expectedType: 'sender_key_request',
        nowMs: now,
        lastSeenTimestamp: now - 10,
      }),
    ).toBe(true);

    const notice = createIdentityChangedNotice(10, alice, now);
    expect(await verifyIdentityChangedNotice(notice, 10, { nowMs: now })).toBe(true);
    expect(
      await verifyIdentityChangedNotice(notice, 10, {
        nowMs: now,
        lastSeenTimestamp: now,
      }),
    ).toBe(false);
    expect(
      await verifyIdentityChangedNotice(notice, 10, {
        nowMs: now + 25 * 60 * 60 * 1000,
      }),
    ).toBe(false);
  });
});

describe('Strict v2 downgrade rejection (CTR2 / GCM1)', () => {
  it('rejects unauthenticated CTR1/CBC attachments and CBC signaling on E2EE v2', async () => {
    const keyHex = randomHex(32);
    const ivHex = randomHex(16);
    const plain = utf8Encode('sensitive payload');

    const ctr2 = await encryptCtr2Bytes(plain, keyHex);
    expect(await decryptFileBytes(ctr2, keyHex, ivHex, { e2eeVersion: 2 })).toEqual(plain);

    const ctr1 = concatBytes(utf8Encode('CTR1'), randomBytes(16), plain);
    await expect(decryptFileBytes(ctr1, keyHex, ivHex, { e2eeVersion: 2 })).rejects.toThrow(/downgrade/i);

    const cbc = await encryptLegacyCbcBytes(plain, keyHex, ivHex);
    await expect(decryptFileBytes(cbc, keyHex, ivHex, { e2eeVersion: 2 })).rejects.toThrow(/downgrade/i);

    const legacySignal = await encryptLegacyCbcString('{"type":"offer"}', keyHex, ivHex);
    await expect(decryptDirectOrLegacy(legacySignal, keyHex, ivHex, { requireGcm1: true })).rejects.toThrow(/downgrade/i);
  });
});

describe('Orchestrator security & realignment hardening', () => {
  it('persists KEY_CHANGED on initiatePairwiseSession (W-SEC-5) and ignores own messages (W-NEG-3)', async () => {
    const aliceStore = new InMemoryCryptoStateStore();
    const bobStore = new InMemoryCryptoStateStore();
    const alice = new E2eeSessionOrchestrator(10, aliceStore);
    const bob = new E2eeSessionOrchestrator(20, bobStore);
    await alice.ensureLocalKeys(5);
    const bobKeys1 = await bob.ensureLocalKeys(5);
    const bobBundle1: PeerBundle = {
      user_id: 20,
      identity_sign_key: bobKeys1.identity.ikSignPubB64,
      identity_dh_key: bobKeys1.identity.ikDhPubB64,
      identity_dh_sig: bobKeys1.identity.ikDhSigB64,
      identity_dh_sig_v2: bobKeys1.identity.ikDhSigV2B64,
      spk_id: bobKeys1.spk.spkId,
      spk_pub: bobKeys1.spk.spkPubB64,
      spk_sig: bobKeys1.spk.spkSigB64,
      spk_created_at: bobKeys1.spk.spkCreatedAt,
      opk_id: bobKeys1.opks[0].opkId,
      opk_pub: bobKeys1.opks[0].opkPubB64,
    };

    const ct = await alice.encryptPairwiseMessage(20, 'hello bob', { peerBundle: bobBundle1 });
    expect(await alice.hasHealthyPairwiseSession(20)).toBe(true);
    expect(isValidDrState(await aliceStore.getDrSession('missing'))).toBe(false);

    // Own outgoing message with x3dh header must never poison peer trust even when vault missed.
    const freshAliceStore = new InMemoryCryptoStateStore();
    const freshAlice = new E2eeSessionOrchestrator(10, freshAliceStore);
    await freshAlice.ensureLocalKeys(5);
    await freshAlice.evaluatePeerIdentity(20, bobKeys1.identity.ikSignPubB64, bobKeys1.identity.ikDhPubB64);
    expect(
      await freshAlice.decryptPairwiseMessage(20, ct, Date.now(), { isOwnMessage: true }),
    ).toBeNull();
    expect((await freshAlice.getTrustRecord(20))?.trustState).toBe('UNVERIFIED');

    // Bob rotates identity -> initiatePairwiseSession throws AND persists KEY_CHANGED.
    const newBob = await makePeerBundle(20, true, true);
    await expect(alice.initiatePairwiseSession(newBob.bundle)).rejects.toThrow(/KEY_CHANGED/i);
    expect((await alice.getTrustRecord(20))?.trustState).toBe('KEY_CHANGED');
    expect(await alice.hasHealthyPairwiseSession(20)).toBe(false);
    expect(parseDr1Envelope(ct)?.header.x3dh).toBeTruthy();
  });

  it('prevents historical X3DH from flipping TOFU and accepts clock-skewed rekey via serverOrderingId', async () => {
    const alice = new E2eeSessionOrchestrator(10, new InMemoryCryptoStateStore());
    const bobStore = new InMemoryCryptoStateStore();
    const bob = new E2eeSessionOrchestrator(20, bobStore);
    const aliceKeys = await alice.ensureLocalKeys(5);
    const bobKeys = await bob.ensureLocalKeys(5);

    const bobBundle: PeerBundle = {
      user_id: 20,
      identity_sign_key: bobKeys.identity.ikSignPubB64,
      identity_dh_key: bobKeys.identity.ikDhPubB64,
      identity_dh_sig: bobKeys.identity.ikDhSigB64,
      identity_dh_sig_v2: bobKeys.identity.ikDhSigV2B64,
      spk_id: bobKeys.spk.spkId,
      spk_pub: bobKeys.spk.spkPubB64,
      spk_sig: bobKeys.spk.spkSigB64,
      spk_created_at: bobKeys.spk.spkCreatedAt,
      opk_id: bobKeys.opks[0].opkId,
      opk_pub: bobKeys.opks[0].opkPubB64,
    };

    const tNow = Date.now();
    // Newer session on Bob with future ts
    const ctFuture = await alice.encryptPairwiseMessage(20, 'newer session', {
      peerBundle: bobBundle,
      nowMs: tNow + 60_000,
    });
    expect(
      await bob.decryptPairwiseMessage(10, ctFuture, tNow + 60_000, { serverOrderingId: 100 }),
    ).toBe('newer session');

    // Fake historical message from a rogue key with older ts must NOT poison Bob's pinned Alice identity.
    const rogue = new E2eeSessionOrchestrator(10, new InMemoryCryptoStateStore());
    await rogue.ensureLocalKeys(2);
    const ctRogueOld = await rogue.encryptPairwiseMessage(20, 'rogue old', {
      peerBundle: { ...bobBundle, opk_id: null, opk_pub: null },
      nowMs: tNow - 60_000,
    });
    expect(await bob.decryptPairwiseMessage(10, ctRogueOld, tNow)).toBeNull();
    expect((await bob.getTrustRecord(10))?.ikSignPubB64).toBe(aliceKeys.identity.ikSignPubB64);
    expect((await bob.getTrustRecord(10))?.trustState).toBe('UNVERIFIED');

    // Genuine Alice rekey with skewed older clock timestamp succeeds when serverOrderingId is higher.
    await alice.clearPeerSessions(20);
    const ctRekeySkewed = await alice.encryptPairwiseMessage(20, 'rekey skewed', {
      peerBundle: { ...bobBundle, opk_id: bobKeys.opks[1].opkId, opk_pub: bobKeys.opks[1].opkPubB64 },
      nowMs: tNow - 120_000,
    });
    expect(
      await bob.decryptPairwiseMessage(10, ctRekeySkewed, tNow, { serverOrderingId: 101 }),
    ).toBe('rekey skewed');
  });

  it('serializes concurrent DR1 & SK1 encryptions without losing messages or corrupting state', async () => {
    const alice = new E2eeSessionOrchestrator(10, new InMemoryCryptoStateStore());
    const bob = new E2eeSessionOrchestrator(20, new InMemoryCryptoStateStore());
    await alice.ensureLocalKeys(5);
    const bobKeys = await bob.ensureLocalKeys(5);
    const bobBundle: PeerBundle = {
      user_id: 20,
      identity_sign_key: bobKeys.identity.ikSignPubB64,
      identity_dh_key: bobKeys.identity.ikDhPubB64,
      identity_dh_sig: bobKeys.identity.ikDhSigB64,
      identity_dh_sig_v2: bobKeys.identity.ikDhSigV2B64,
      spk_id: bobKeys.spk.spkId,
      spk_pub: bobKeys.spk.spkPubB64,
      spk_sig: bobKeys.spk.spkSigB64,
      spk_created_at: bobKeys.spk.spkCreatedAt,
    };
    await alice.initiatePairwiseSession(bobBundle);

    const payloads = await Promise.all(
      Array.from({ length: 8 }, (_, i) => alice.encryptPairwiseMessage(20, `msg-${i}`)),
    );
    const decrypted = await Promise.all(payloads.map((p) => bob.decryptPairwiseMessage(10, p)));
    expect(decrypted.sort()).toEqual(Array.from({ length: 8 }, (_, i) => `msg-${i}`));

    // Recovery backoff schedule & cap
    const t0 = Date.now();
    expect(await alice.canSendRecoveryRequest('sender_key_request', 7, 20, 1, t0)).toBe(true);
    await alice.recordRecoveryRequestSent('sender_key_request', 7, 20, 1, t0);
    expect(await alice.canSendRecoveryRequest('sender_key_request', 7, 20, 1, t0 + 5_000)).toBe(false);
    expect(await alice.canSendRecoveryRequest('sender_key_request', 7, 20, 1, t0 + 16_000)).toBe(true);
  });
});

describe('IndexedDB multi-account isolation, AAD binding & encrypted metadata', () => {
  beforeEach(async () => {
    setActiveStorageUser(null);
    await wipeDatabase();
  });

  it('isolates data across user accounts, hides media_cache metadata, and binds AES-GCM AAD', async () => {
    setActiveStorageUser(101);
    await saveChats([
      {
        id: 50,
        group_name: 'Alice Secret',
        group_code: null,
        is_admin: true,
        is_private_chat: true,
        e2ee_version: 2,
        membership_epoch: 1,
        unread_count: 1,
        profile_picture_url: null,
        group_picture_url: null,
        last_message_timestamp: null,
        last_message: null,
        is_online: false,
      },
    ]);
    await saveMessages(50, [
      {
        id: 1,
        username: 'alice',
        message: 'DR1:x',
        decryptedText: 'alice-only',
        timestamp: '2026-12-25 00:00:00',
        isEdited: false,
        status: 1,
        user_id: 101,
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
    await saveMediaCache('secret_pic', new Uint8Array([1, 2, 3, 4]), 'image/png', 'passport.png');

    // No plaintext metadata columns in media_cache, and no rawB64 master key in _keystore.
    const rawMedia = await getRawEncryptedRow(IDB_STORES.MEDIA_CACHE, 'u101_secret_pic');
    expect(rawMedia?.mimeType).toBeUndefined();
    expect(rawMedia?.fileName).toBeUndefined();
    expect(JSON.stringify(rawMedia)).not.toContain('passport.png');
    expect(JSON.stringify(rawMedia)).not.toContain('image/png');
    expect((await getMediaCache('secret_pic'))?.fileName).toBe('passport.png');

    const rawKey = await getRawEncryptedRow(IDB_STORES.KEYSTORE, 'master_aes_gcm_key');
    expect((rawKey as { rawB64?: string } | undefined)?.rawB64).toBeUndefined();
    expect((rawKey as { key?: CryptoKey } | undefined)?.key).toBeTruthy();

    // Switching to User 202 must see ZERO rows from User 101.
    setActiveStorageUser(202);
    expect(await loadChats()).toEqual([]);
    expect(await getMessagesByGroup(50)).toEqual([]);
    expect(await getMediaCache('secret_pic')).toBeNull();

    // Auth session remains clearable without corrupting key store.
    await saveAuthSession({
      userId: 202,
      username: 'bob',
      token: 'tok',
      profilePictureUrl: null,
      isBetaTester: false,
      deviceId: 'd',
      createdAt: 1,
    });
    expect((await loadAuthSession())?.userId).toBe(202);
    setActiveStorageUser(null);
  });

  it('prevents cross-user outbox draining and avoids collapsing duplicate texts', async () => {
    setActiveStorageUser(10);
    const outbox = new OutboxManager();
    await outbox.init(undefined, 10);
    await outbox.enqueueText({ groupId: 1, text: 'ok', now: 100 });
    await outbox.enqueueText({ groupId: 1, text: 'ok', now: 101 });
    await outbox.drain(async () => ({ ok: true }), { now: 102, ignoreOnlineCheck: true });

    // One matching server "ok" message must only reconcile ONE of the two pending items!
    const removed = await outbox.reconcileWithServerMessages(
      1,
      [
        {
          id: 90,
          username: 'a',
          message: 'DR1:1',
          decryptedText: 'ok',
          timestamp: '2026-12-25 00:00:00',
          isEdited: false,
          status: 1,
          user_id: 10,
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
      10,
      105,
    );
    expect(removed).toBe(1);
    expect(outbox.getItemsForGroup(1)).toHaveLength(1);
    outbox.resetMemoryOnly();

    setActiveStorageUser(20);
    await outbox.init(undefined, 20);
    expect(outbox.getAllItems()).toHaveLength(0);
    outbox.dispose();
    setActiveStorageUser(null);
  });
});

describe('Frontend, proxy & upload hardening checks', () => {
  it('validates backend URLs, sanitizes filenames/MIME types, and safely evaluates calculator arithmetic', () => {
    expect(() => validateBackendBaseUrl('http://evil.example/api')).toThrow();
    expect(() => validateBackendBaseUrl('https://user:pass@example.com')).toThrow();
    expect(() => validateBackendBaseUrl('//evil.example/path')).toThrow();
    expect(validateBackendBaseUrl('https://your-server.example.com/CryptionChat/')).toBe(
      'https://your-server.example.com/CryptionChat',
    );
    expect(validateBackendBaseUrl('http://localhost:8080/api')).toBe('http://localhost:8080/api');

    expect(sanitizeBlobMimeType('image/svg+xml')).toBe('application/octet-stream');
    expect(sanitizeBlobMimeType('text/html')).toBe('application/octet-stream');
    expect(sanitizeBlobMimeType('image/png')).toBe('image/png');
    expect(sanitizeFileName('../../evil<script>.svg')).toBe('evil_script_.svg');

    expect(evaluateSafeArithmetic('(12+8)*3-4/2')).toBe(58);
    expect(evaluateSafeArithmetic('-5+2.5')).toBe(-2.5);
    expect(() => evaluateSafeArithmetic('alert(1)')).toThrow();
  });

  it('enforces GIF87a/89a 6-byte magic, ZIP bomb entry cap, PIN lockout, and WebAuthn cred requirement', async () => {
    expect(isValidGifBytes(new TextEncoder().encode('GIF89a'))).toBe(true);
    expect(isValidGifBytes(new TextEncoder().encode('GIF87a'))).toBe(true);
    expect(isValidGifBytes(new TextEncoder().encode('GIFxxx'))).toBe(false);

    const bomb = new JSZip();
    for (let i = 0; i <= MAX_STICKER_ZIP_ENTRIES; i++) {
      bomb.file(`s_${i}.png`, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    }
    const zipBytes = await bomb.generateAsync({ type: 'uint8array' });
    await expect(importStickerPackFromZip(zipBytes)).rejects.toThrow(/entry limit/i);

    resetPinAttempts();
    for (let i = 0; i < 4; i++) expect(recordPinAttemptResult(false, 1000)).toBe(0);
    expect(recordPinAttemptResult(false, 1000)).toBeGreaterThan(0);
    expect(getPinLockoutRemainingMs(1500)).toBeGreaterThan(0);
    recordPinAttemptResult(true);
    expect(getPinLockoutRemainingMs(1500)).toBe(0);

    localStorage.removeItem('cc_webauthn_cred_id_v1');
    expect(await verifyWebAuthnBiometric()).toBe(false);
  });

  it('tracks unified_poll last_dist_id cursor without prematurely jumping past un-ACKed dists', async () => {
    const sentBodies: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      sentBodies.push(String(init?.body ?? ''));
      return new Response(
        JSON.stringify({
          status: 'success',
          message: 'ok',
          data: {
            has_key_distributions: true,
            latest_dist_id: 42,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const client = new CryptionChatApiClient('/cc-backend', { getToken: () => 'tok' });
    const endpoints = createApiEndpoints(client);
    const poll = new UnifiedPollController(endpoints);
    const seenDistNotifications: Array<number | undefined> = [];
    const seenLatestIds: number[] = [];
    poll.start({
      userId: 1,
      deviceId: 'dev',
      initialDistId: 10,
      handlers: {
        onLatestDistId: (id) => seenLatestIds.push(id),
        onKeyDistributionsAvailable: (latest) => seenDistNotifications.push(latest),
      },
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(sentBodies[0]).toContain('last_dist_id=10');
    expect(seenDistNotifications).toContain(42);
    // Must NOT advance before syncKeyDistributions explicitly ACKs & advances cursor!
    expect(poll.getLastDistId()).toBe(10);
    poll.advanceDistCursor(42);
    expect(poll.getLastDistId()).toBe(42);
    expect(seenLatestIds).toContain(42);
    poll.stop();
    vi.restoreAllMocks();
  });
});
