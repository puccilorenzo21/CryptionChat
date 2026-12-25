import { describe, expect, it } from 'vitest';
import {
  E2eeSessionOrchestrator,
  InMemoryCryptoStateStore,
  SAFETY_EMOJIS,
  acceptX3dhSession,
  addBigEndian128,
  applyPadding,
  buildRecoveryCanonicalData,
  computeDeviceIdHash,
  computeIdentityFingerprint,
  createFileMetadataV2,
  createIdentityChangedNotice,
  createSignedKeyRecoveryRequest,
  decodeStandardBase64,
  decodeStandardLenientWhitespace,
  decodeUrlSafeBase64,
  decryptBytesOrLegacy,
  decryptCtr2Bytes,
  decryptDirectOrLegacy,
  decryptDrMessage,
  decryptFileBytes,
  decryptGcm1Bytes,
  decryptGcm1String,
  decryptLegacyCbcBytes,
  decryptLegacyCbcString,
  decryptSk1Message,
  decryptStorageRecord,
  derToP1363,
  detectFileStreamFormat,
  encodeQrVerifyUri,
  encodeStandardBase64,
  encodeUrlSafeBase64,
  encryptCtr2Bytes,
  encryptDrMessage,
  encryptFileMetadataV2,
  encryptGcm1Bytes,
  encryptGcm1String,
  encryptLegacyCbcBytes,
  encryptLegacyCbcString,
  encryptSk1Message,
  encryptStorageRecord,
  evaluateOrPinIdentity,
  formatSafetyNumberMultiline,
  generateEcdhKeyPair,
  generateEcdsaKeyPair,
  generateIdentityKeyPair,
  generateOpkBatch,
  generateSenderKeyRecord,
  generateSignedPreKey,
  generateStorageMasterKey,
  getLegacySafetyEmojis,
  getSafetyEmojis66Bit,
  getSafetyNumber60Digits,
  hashPanicCode,
  hashPanicCodePbkdf2,
  hkdfSha256,
  importSenderKeyDistribution,
  initiateX3dhSession,
  kdfChainKey,
  kdfRootKey,
  p1363ToDer,
  parseDr1Envelope,
  parseFileMetadataV2,
  parseQrVerifyUri,
  parseSk1Envelope,
  randomBytes,
  randomHex,
  removePadding,
  shouldRotateSenderKey,
  signEcdsaDer,
  utf8Encode,
  verifyEcdsaDer,
  verifyIdentityChangedNotice,
  verifyKeyRecoveryRequest,
  verifyPanicCode,
  verifyQrForPeer,
  verifyRemoteBundle,
  buildSenderKeyDistributionJson,
  concatBytes,
  bytesToHex,
  hexToBytes,
} from '../index';
import type { PeerBundle } from '../../types/crypto';

async function makePeerBundle(userId: number, includeOpk = true) {
  const identity = await generateIdentityKeyPair();
  const spk = await generateSignedPreKey(userId, identity);
  const opks = await generateOpkBatch(undefined, 3);
  const opk = includeOpk ? opks[0] : null;
  const bundle: PeerBundle = {
    user_id: userId,
    identity_sign_key: identity.ikSignPubB64,
    identity_dh_key: identity.ikDhPubB64,
    identity_dh_sig: identity.ikDhSigB64,
    spk_id: spk.spkId,
    spk_pub: spk.spkPubB64,
    spk_sig: spk.spkSigB64,
    spk_created_at: spk.spkCreatedAt,
    opk_id: opk ? opk.opkId : null,
    opk_pub: opk ? opk.opkPubB64 : null,
  };
  return { identity, spk, opks, bundle };
}

describe('safeBase64', () => {
  it('round-trips standard and URL-safe Base64 (no padding) including large buffers', () => {
    const sample = randomBytes(32_771);
    const std = encodeStandardBase64(sample);
    expect(std.includes('\n')).toBe(false);
    expect(std.endsWith('=')).toBe(true);
    expect(decodeStandardBase64(std)).toEqual(sample);

    const urlSafe = encodeUrlSafeBase64(sample);
    expect(urlSafe).not.toMatch(/[+/=]/);
    expect(decodeUrlSafeBase64(urlSafe)).toEqual(sample);
  });

  it('rejects malformed Base64 and supports lenient whitespace only where requested', () => {
    expect(() => decodeStandardBase64('a')).toThrow(); // mod 4 === 1
    expect(() => decodeStandardBase64('ab=c')).toThrow(); // non-trailing =
    expect(() => decodeStandardBase64('ab*d')).toThrow(); // invalid char
    expect(() => decodeUrlSafeBase64('ab+c')).toThrow(); // + disallowed in urlsafe
    expect(() => decodeStandardBase64('abc=')).not.toThrow();

    const raw = utf8Encode('legacy-cbc-whitespace');
    const spaced = `  ${encodeStandardBase64(raw).slice(0, 8)}\r\n\t ${encodeStandardBase64(raw).slice(8)} `;
    expect(decodeStandardLenientWhitespace(spaced)).toEqual(raw);
    expect(decodeStandardBase64('')).toEqual(new Uint8Array(0));
  });
});

describe('p256 & DER <-> IEEE P1363', () => {
  it('converts P1363 <-> DER losslessly including high-bit 0x80 padding and leading zeros', () => {
    const p1363 = new Uint8Array(64);
    p1363[0] = 0x80; // needs 0x00 DER sign pad
    p1363[31] = 0x01;
    p1363[32] = 0x00; // leading zero trimmed
    p1363[33] = 0x00;
    p1363[34] = 0x7f;
    p1363[63] = 0xff;

    const der = p1363ToDer(p1363);
    expect(der[0]).toBe(0x30);
    expect(derToP1363(der)).toEqual(p1363);
  });

  it('rejects tampered or non-canonical DER signatures', () => {
    expect(() => derToP1363(new Uint8Array([0x31, 0x06, 0x02, 0x01, 1, 0x02, 0x01, 1]))).toThrow();
    // Unnecessary leading 0x00 before 0x01
    expect(() =>
      derToP1363(new Uint8Array([0x30, 0x07, 0x02, 0x02, 0x00, 0x01, 0x02, 0x01, 0x01])),
    ).toThrow();
  });

  it('signs and verifies P-256 SHA256withECDSA DER signatures across multiple payloads', async () => {
    const kp = await generateEcdsaKeyPair();
    const data = utf8Encode('CC-SPK-v1|42|12345678|abc|1700000000000');
    const der = await signEcdsaDer(kp.privB64, data);
    expect(der[0]).toBe(0x30);
    expect(await verifyEcdsaDer(kp.pubB64, data, der)).toBe(true);
    expect(await verifyEcdsaDer(kp.pubB64, utf8Encode('tampered'), der)).toBe(false);
    const tamperedSig = new Uint8Array(der);
    tamperedSig[tamperedSig.length - 1] ^= 0xff;
    expect(await verifyEcdsaDer(kp.pubB64, data, tamperedSig)).toBe(false);
  });
});

describe('kdf, PAD1, GCM1 & legacy CBC', () => {
  it('matches RFC 5869 HKDF-SHA256 Test Case 1', async () => {
    const ikm = hexToBytes('0b'.repeat(22));
    const salt = hexToBytes('000102030405060708090a0b0c');
    const info = hexToBytes('f0f1f2f3f4f5f6f7f8f9');
    const okm = await hkdfSha256(ikm, salt, info, 42);
    expect(bytesToHex(okm)).toBe(
      '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865',
    );
  });

  it('handles empty salt in HKDF (32 zero bytes) and DR root/chain KDFs', async () => {
    const a = await hkdfSha256(utf8Encode('ikm'), new Uint8Array(0), utf8Encode('info'), 32);
    const b = await hkdfSha256(utf8Encode('ikm'), new Uint8Array(32), utf8Encode('info'), 32);
    expect(a).toEqual(b);

    const rk = await kdfRootKey(randomBytes(32), randomBytes(32));
    expect(rk.rootKey.byteLength).toBe(32);
    expect(rk.chainKey.byteLength).toBe(32);

    const ck = await kdfChainKey(rk.chainKey);
    expect(ck.messageKey.byteLength).toBe(32);
    expect(ck.nextChainKey.byteLength).toBe(32);
    expect(ck.messageKey).not.toEqual(ck.nextChainKey);
  });

  it('applies and removes PAD1 padding accurately at 128-byte boundaries', () => {
    const shortMsg = utf8Encode('hi');
    const padded = applyPadding(shortMsg);
    expect(padded.byteLength).toBe(128);
    expect(removePadding(padded)).toEqual(shortMsg);

    const exact = randomBytes(120); // 8 + 120 = 128
    expect(applyPadding(exact).byteLength).toBe(128);
    expect(removePadding(applyPadding(exact))).toEqual(exact);

    const cross = randomBytes(121); // 8 + 121 = 129 -> 256
    expect(applyPadding(cross).byteLength).toBe(256);
    expect(removePadding(applyPadding(cross))).toEqual(cross);

    // Non-PAD1 raw bytes pass through unchanged
    const raw = utf8Encode('unpadded-legacy');
    expect(removePadding(raw)).toEqual(raw);
  });

  it('encrypts/decrypts GCM1 string (padded), GCM1 binary (unpadded), and legacy CBC', async () => {
    const keyHex = randomHex(32);
    const ivHex = randomHex(16);

    const gcmStr = await encryptGcm1String('Ciao WebCrypto 🔐', keyHex);
    expect(gcmStr.startsWith('GCM1:')).toBe(true);
    expect(await decryptGcm1String(gcmStr, keyHex)).toBe('Ciao WebCrypto 🔐');
    expect(await decryptDirectOrLegacy(gcmStr, keyHex)).toBe('Ciao WebCrypto 🔐');

    const rawBin = randomBytes(19);
    const gcmBin = await encryptGcm1Bytes(rawBin, keyHex);
    expect(gcmBin.byteLength).toBe(5 + 12 + 19 + 16); // NO PAD1!
    expect(await decryptGcm1Bytes(gcmBin, keyHex)).toEqual(rawBin);
    expect(await decryptBytesOrLegacy(gcmBin, keyHex)).toEqual(rawBin);

    const cbcStr = await encryptLegacyCbcString('legacy msg', keyHex, ivHex);
    expect(await decryptLegacyCbcString(`  ${cbcStr}\n`, keyHex, ivHex)).toBe('legacy msg');
    expect(await decryptDirectOrLegacy(cbcStr, keyHex, ivHex)).toBe('legacy msg');

    const cbcBin = await encryptLegacyCbcBytes(rawBin, keyHex, ivHex);
    expect(await decryptLegacyCbcBytes(cbcBin, keyHex, ivHex)).toEqual(rawBin);
    expect(await decryptBytesOrLegacy(cbcBin, keyHex, ivHex)).toEqual(rawBin);
  });
});

describe('identity, TOFU, fingerprints, safety numbers, emojis & QR', () => {
  it('verifies remote bundles and enforces TOFU fail-closed on key change', async () => {
    const bob1 = await makePeerBundle(202, true);
    expect(await verifyRemoteBundle(bob1.bundle)).toBe(true);
    expect(await verifyRemoteBundle({ ...bob1.bundle, spk_id: bob1.bundle.spk_id + 1 })).toBe(false);

    const first = await evaluateOrPinIdentity(
      null,
      202,
      bob1.identity.ikSignPubB64,
      bob1.identity.ikDhPubB64,
    );
    expect(first.allowed).toBe(true);
    expect(first.changed).toBe(false);
    expect(first.record.trustState).toBe('UNVERIFIED');

    const bob2 = await makePeerBundle(202, false);
    const changed = await evaluateOrPinIdentity(
      first.record,
      202,
      bob2.identity.ikSignPubB64,
      bob2.identity.ikDhPubB64,
    );
    expect(changed.allowed).toBe(false);
    expect(changed.changed).toBe(true);
    expect(changed.record.trustState).toBe('KEY_CHANGED');
    expect(changed.record.ikSignPubB64).toBe(bob2.identity.ikSignPubB64);

    // Subsequent evaluation with same changed key stays fail-closed until user accepts/verifies.
    const stillBlocked = await evaluateOrPinIdentity(
      changed.record,
      202,
      bob2.identity.ikSignPubB64,
      bob2.identity.ikDhPubB64,
    );
    expect(stillBlocked.allowed).toBe(false);
  });

  it('computes symmetric 60-digit Safety Numbers, 66-bit emojis & QR verify URIs', async () => {
    const alice = await generateIdentityKeyPair();
    const bob = await generateIdentityKeyPair();

    const fpAlice = await computeIdentityFingerprint(10, alice.ikSignPubB64, alice.ikDhPubB64);
    expect(fpAlice).toMatch(/^[0-9a-f]{64}$/);

    const snAB = await getSafetyNumber60Digits(
      10,
      alice.ikSignPubB64,
      alice.ikDhPubB64,
      20,
      bob.ikSignPubB64,
      bob.ikDhPubB64,
    );
    const snBA = await getSafetyNumber60Digits(
      20,
      bob.ikSignPubB64,
      bob.ikDhPubB64,
      10,
      alice.ikSignPubB64,
      alice.ikDhPubB64,
    );
    expect(snAB).toBe(snBA);
    expect(snAB).toMatch(/^\d{5}( \d{5}){11}$/);
    expect(formatSafetyNumberMultiline(snAB).split('\n')).toHaveLength(3);

    const emojisAB = await getSafetyEmojis66Bit(
      10,
      alice.ikSignPubB64,
      alice.ikDhPubB64,
      20,
      bob.ikSignPubB64,
      bob.ikDhPubB64,
    );
    const emojisBA = await getSafetyEmojis66Bit(
      20,
      bob.ikSignPubB64,
      bob.ikDhPubB64,
      10,
      alice.ikSignPubB64,
      alice.ikDhPubB64,
    );
    expect(emojisAB).toEqual(emojisBA);
    expect(emojisAB).toHaveLength(11);
    for (const e of emojisAB) expect(SAFETY_EMOJIS).toContain(e);
    expect(await getLegacySafetyEmojis(randomHex(32))).toHaveLength(4);

    const qrUri = encodeQrVerifyUri(10, fpAlice);
    expect(qrUri).toBe(`cryptionchat://verify?v=2&uid=10&fp=${fpAlice}`);
    expect(parseQrVerifyUri(qrUri)).toEqual({ v: 2, uid: 10, fp: fpAlice });
    expect(parseQrVerifyUri('https://example.com/verify?v=2&uid=10&fp=' + fpAlice)).toBeNull();
    expect(parseQrVerifyUri(`cryptionchat://verify?v=1&uid=10&fp=${fpAlice}`)).toBeNull();

    const pinned = await evaluateOrPinIdentity(null, 10, alice.ikSignPubB64, alice.ikDhPubB64);
    expect(verifyQrForPeer(qrUri, pinned.record, 10)).toBe(true);
    expect(verifyQrForPeer(qrUri, pinned.record, 99)).toBe(false);
  });
});

describe('X3DH & Double Ratchet (DR1:)', () => {
  it('completes X3DH roundtrip (with & without OPK) and DR in-order, out-of-order, ping-pong', async () => {
    for (const useOpk of [true, false]) {
      const alice = await generateIdentityKeyPair();
      const bobData = await makePeerBundle(200, useOpk);

      const init = await initiateX3dhSession({
        myIdentity: alice,
        peerBundle: bobData.bundle,
        existingPeerTrust: null,
      });
      expect(init.usedOpkId !== null).toBe(useOpk);

      const msg1 = await encryptDrMessage(init.state, 'Hello Bob #1');
      const msg2 = await encryptDrMessage(msg1.nextState, 'Hello Bob #2');
      const msg3 = await encryptDrMessage(msg2.nextState, 'Hello Bob #3');

      const env1 = parseDr1Envelope(msg1.payload)!;
      expect(env1.header.x3dh).toBeDefined();
      expect(typeof env1.header.x3dh).toBe('string');

      const resp = await acceptX3dhSession({
        myUserId: 200,
        myIdentity: bobData.identity,
        peerUserId: 100,
        x3dhInitHeaderJson: env1.header.x3dh!,
        existingPeerTrust: null,
        findSignedPreKey: (id) => (id === bobData.spk.spkId ? bobData.spk : null),
        findOneTimePreKey: (id) => bobData.opks.find((o) => o.opkId === id) ?? null,
      });
      expect(resp.state.sessionId).toBe(init.state.sessionId);

      // Deliver out of order: #3 first, then #1, then #2!
      const dec3 = await decryptDrMessage(resp.state, msg3.payload);
      expect(dec3?.plaintext).toBe('Hello Bob #3');
      const dec1 = await decryptDrMessage(dec3!.nextState, msg1.payload);
      expect(dec1?.plaintext).toBe('Hello Bob #1');
      const dec2 = await decryptDrMessage(dec1!.nextState, msg2.payload);
      expect(dec2?.plaintext).toBe('Hello Bob #2');

      // Ping-pong: Bob replies -> Alice clears pendingX3dhInitJson -> Alice replies without x3dh
      const bobReply = await encryptDrMessage(dec2!.nextState, 'Hi Alice from Bob');
      const aliceDecReply = await decryptDrMessage(msg3.nextState, bobReply.payload);
      expect(aliceDecReply?.plaintext).toBe('Hi Alice from Bob');
      expect(aliceDecReply?.nextState.pendingX3dhInitJson).toBeNull();

      const aliceFollowUp = await encryptDrMessage(aliceDecReply!.nextState, 'Follow-up after ratchet');
      expect(parseDr1Envelope(aliceFollowUp.payload)?.header.x3dh).toBeUndefined();
      const bobDecFollowUp = await decryptDrMessage(bobReply.nextState, aliceFollowUp.payload);
      expect(bobDecFollowUp?.plaintext).toBe('Follow-up after ratchet');

      // FileMetadataV2 roundtrip
      const fileMeta = createFileMetadataV2({
        name: 'voice.m4a',
        mime: 'audio/m4a',
        size: 4096,
        msgType: 'audio',
        duration: 3200,
      });
      expect(fileMeta.file_key).toMatch(/^[0-9a-f]{64}$/);
      expect(fileMeta.file_iv).toMatch(/^[0-9a-f]{32}$/);
      const encMeta = await encryptFileMetadataV2(bobDecFollowUp!.nextState, fileMeta);
      const decMeta = await decryptDrMessage(aliceFollowUp.nextState, encMeta.payload);
      expect(parseFileMetadataV2(decMeta!.plaintext)).toEqual({
        ...fileMeta,
        caption: null,
      });
    }
  });

  it('rejects tampered DR1 header bytes (AAD mismatch) without mutating state', async () => {
    const alice = await generateIdentityKeyPair();
    const bobData = await makePeerBundle(200, false);
    const init = await initiateX3dhSession({
      myIdentity: alice,
      peerBundle: bobData.bundle,
      existingPeerTrust: null,
    });
    const sent = await encryptDrMessage(init.state, 'Secret');
    const env = parseDr1Envelope(sent.payload)!;
    const resp = await acceptX3dhSession({
      myUserId: 200,
      myIdentity: bobData.identity,
      peerUserId: 100,
      x3dhInitHeaderJson: env.header.x3dh!,
      existingPeerTrust: null,
      findSignedPreKey: (id) => (id === bobData.spk.spkId ? bobData.spk : null),
      findOneTimePreKey: () => null,
    });
    // Tamper header by adding an extra space in JSON (same parsed object, different AAD bytes!)
    const reEncodedHeader = encodeUrlSafeBase64(utf8Encode(JSON.stringify(env.header) + ' '));
    const tampered = `DR1:${reEncodedHeader}:${env.ciphertextB64}`;
    expect(await decryptDrMessage(resp.state, tampered)).toBeNull();
    // Original state still intact and decrypts genuine message cleanly.
    expect((await decryptDrMessage(resp.state, sent.payload))?.plaintext).toBe('Secret');
  });
});

describe('Sender Keys (SK1:), recovery & identity-changed notices', () => {
  it('encrypts/decrypts SK1 out-of-order, enforces anti-rewind & signature verification', async () => {
    const aliceSk = await generateSenderKeyRecord(501, 10);
    const distJson = buildSenderKeyDistributionJson(aliceSk);
    const bobImported = await importSenderKeyDistribution(distJson, null);
    expect(bobImported).not.toBeNull();
    expect(bobImported?.sigPrivB64).toBeNull();

    // Anti-rewind rejects duplicate/older distribution on same chain
    expect(await importSenderKeyDistribution(distJson, bobImported)).toBeNull();
    // Cannot overwrite own sender key
    expect(await importSenderKeyDistribution(distJson, aliceSk)).toBeNull();

    const m0 = await encryptSk1Message(aliceSk, 'Group msg 0');
    const m1 = await encryptSk1Message(m0.nextState, 'Group msg 1');
    const env1 = parseSk1Envelope(m1.payload)!;
    expect(env1.groupId).toBe(501);
    expect(env1.iteration).toBe(1);

    const d1 = await decryptSk1Message(bobImported!, m1.payload);
    expect(d1?.plaintext).toBe('Group msg 1');
    const d0 = await decryptSk1Message(d1!.nextState, m0.payload);
    expect(d0?.plaintext).toBe('Group msg 0');

    // Tampered payload rejected before advancing chain
    const badRaw = decodeStandardBase64(env1.payloadB64);
    badRaw[15] ^= 0x01;
    const badPayload = `SK1:501:10:${env1.chainId}:1:${encodeStandardBase64(badRaw)}`;
    expect(await decryptSk1Message(d0!.nextState, badPayload)).toBeNull();

    // Mandatory rotation trigger
    expect(shouldRotateSenderKey([10, 20, 30], [10, 20], 1, 2)).toBe(true);
    expect(shouldRotateSenderKey([10, 20], [10, 20, 30], 1, 2)).toBe(false);
  });

  it('signs and verifies CC-KREQ-v1 recovery requests and identity_changed notices', async () => {
    const alice = await generateIdentityKeyPair();
    const trust = (await evaluateOrPinIdentity(null, 10, alice.ikSignPubB64, alice.ikDhPubB64))
      .record;

    const req = await createSignedKeyRecoveryRequest({
      type: 'sender_key_request',
      groupId: 501,
      requesterId: 10,
      failedChainId: 999,
      resetPairwise: true,
      myIdentity: alice,
    });
    expect(new TextDecoder().decode(buildRecoveryCanonicalData(req))).toContain('CC-KREQ-v1|');
    expect(await verifyKeyRecoveryRequest(req, 10, 501, trust)).toBe(true);
    expect(await verifyKeyRecoveryRequest({ ...req, failedChainId: 1000 }, 10, 501, trust)).toBe(false);

    const newAlice = await generateIdentityKeyPair();
    const notice = createIdentityChangedNotice(10, newAlice);
    expect(await verifyIdentityChangedNotice(notice, 10)).toBe(true);
    expect(await verifyIdentityChangedNotice(notice, 11)).toBe(false);
  });
});

describe('CTR2 chunked file encryption & legacy CTR1/CBC decryption', () => {
  it('encrypts and decrypts multi-chunk (>128 KiB) files and 0-byte empty files', async () => {
    const fileKeyHex = randomHex(32);
    const bigPlain = randomBytes(150_003); // spans 3 chunks (64K + 64K + ~22K)
    const enc = await encryptCtr2Bytes(bigPlain, fileKeyHex);
    expect(detectFileStreamFormat(enc)).toBe('CTR2');
    expect(await decryptCtr2Bytes(enc, fileKeyHex)).toEqual(bigPlain);
    expect(await decryptFileBytes(enc, fileKeyHex)).toEqual(bigPlain);

    const emptyEnc = await encryptCtr2Bytes(new Uint8Array(0), fileKeyHex);
    expect(emptyEnc.byteLength).toBe(57); // 20B header + 4B len + 1B isFinal + 32B HMAC
    expect(await decryptCtr2Bytes(emptyEnc, fileKeyHex)).toEqual(new Uint8Array(0));
  });

  it('rejects tampered MAC, truncated stream, and trailing bytes in CTR2', async () => {
    const fileKeyHex = randomHex(32);
    const plain = randomBytes(70_000);
    const enc = await encryptCtr2Bytes(plain, fileKeyHex);

    const tampered = new Uint8Array(enc);
    tampered[30] ^= 0x01;
    await expect(decryptCtr2Bytes(tampered, fileKeyHex)).rejects.toThrow(/HMAC/i);

    const truncated = enc.subarray(0, enc.byteLength - 10);
    await expect(decryptCtr2Bytes(truncated, fileKeyHex)).rejects.toThrow();

    const trailing = concatBytes(enc, new Uint8Array([0x42]));
    await expect(decryptCtr2Bytes(trailing, fileKeyHex)).rejects.toThrow(/trailing/i);

    // Counter helper sanity
    const iv = new Uint8Array(16);
    iv[15] = 0xff;
    const bumped = addBigEndian128(iv, 2n);
    expect(bumped[14]).toBe(1);
    expect(bumped[15]).toBe(1);
  });

  it('decrypts legacy CTR1 and CBC attachments cleanly', async () => {
    const keyHex = randomHex(32);
    const ivHex = randomHex(16);
    const plain = utf8Encode('legacy attachment bytes');

    // Construct a CTR1 stream manually
    const key = await crypto.subtle.importKey('raw', hexToBytes(keyHex), { name: 'AES-CTR' }, false, [
      'encrypt',
    ]);
    const iv = hexToBytes(ivHex);
    const ct = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-CTR', counter: iv, length: 128 }, key, plain),
    );
    const ctr1 = concatBytes(utf8Encode('CTR1'), iv, ct);
    expect(detectFileStreamFormat(ctr1)).toBe('CTR1');
    expect(await decryptFileBytes(ctr1, keyHex)).toEqual(plain);

    const cbc = await encryptLegacyCbcBytes(plain, keyHex, ivHex);
    expect(detectFileStreamFormat(cbc)).toBe('CBC');
    expect(await decryptFileBytes(cbc, keyHex, ivHex)).toEqual(plain);
  });
});

describe('vault, panic codes, device ID & orchestrator', () => {
  it('encrypts/decrypts IndexedDB storage records and verifies panic codes & device IDs', async () => {
    const storageKey = await generateStorageMasterKey();
    const record = await encryptStorageRecord(storageKey, { secret: 'hello', count: 7 });
    expect(await decryptStorageRecord(storageKey, record)).toEqual({ secret: 'hello', count: 7 });

    const panicHash = await hashPanicCode('9911');
    expect(panicHash.startsWith('SHA256:')).toBe(true);
    expect(await verifyPanicCode('9911', panicHash)).toBe(true);
    expect(await verifyPanicCode('9912', panicHash)).toBe(false);

    const pbkdf2Hash = await hashPanicCodePbkdf2('pin-1234', undefined, 5_000);
    expect(await verifyPanicCode('pin-1234', pbkdf2Hash)).toBe(true);
    expect(await verifyPanicCode('wrong', pbkdf2Hash)).toBe(false);

    const devHash = await computeDeviceIdHash('uuid-test-123');
    expect(devHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('orchestrates full Alice <-> Bob pairwise, vault caching, and group SK1 flows', async () => {
    const aliceStore = new InMemoryCryptoStateStore();
    const bobStore = new InMemoryCryptoStateStore();
    const alice = new E2eeSessionOrchestrator(10, aliceStore);
    const bob = new E2eeSessionOrchestrator(20, bobStore);

    const aliceKeys = await alice.ensureLocalKeys(5);
    const bobKeys = await bob.ensureLocalKeys(5);
    expect(aliceKeys.generatedNewIdentity).toBe(true);
    expect(bobKeys.opks.length).toBeGreaterThanOrEqual(5);

    const bobBundle: PeerBundle = {
      user_id: 20,
      identity_sign_key: bobKeys.identity.ikSignPubB64,
      identity_dh_key: bobKeys.identity.ikDhPubB64,
      identity_dh_sig: bobKeys.identity.ikDhSigB64,
      spk_id: bobKeys.spk.spkId,
      spk_pub: bobKeys.spk.spkPubB64,
      spk_sig: bobKeys.spk.spkSigB64,
      spk_created_at: bobKeys.spk.spkCreatedAt,
      opk_id: bobKeys.opks[0].opkId,
      opk_pub: bobKeys.opks[0].opkPubB64,
    };

    const drPayload = await alice.encryptPairwiseMessage(20, 'Hey Bob via orchestrator!', {
      peerBundle: bobBundle,
    });
    expect(await bob.decryptPairwiseMessage(10, drPayload)).toBe('Hey Bob via orchestrator!');
    // Second decrypt hits encrypted vault fast-path even after OPK deletion.
    expect(await bob.decryptPairwiseMessage(10, drPayload)).toBe('Hey Bob via orchestrator!');
    // Confirm Bob consumed the OPK.
    expect(await bob.getLocalOpkCount()).toBe(bobKeys.opks.length - 1);

    // Group SK1 distribution via DR1 + group message roundtrip
    const ensure = await alice.ensureOwnSenderKey(777, [10, 20], 1);
    expect(ensure.rotated).toBe(true);
    expect(ensure.peersNeedingDistribution).toEqual([20]);
    const dist = await alice.buildEncryptedSenderKeyDistribution(777, 20);
    expect(dist).not.toBeNull();
    const outcome = await bob.handleKeyDistribution({
      id: 1,
      group_id: 777,
      sender_id: 10,
      epoch: 1,
      dist_type: 'sender_key',
      payload: dist!.payload,
      created_at: new Date().toISOString(),
    });
    expect(outcome.action).toBe('sender_key_imported');

    const groupMsg = await alice.encryptGroupMessage(777, 'Hello group 777!');
    expect(await bob.decryptGroupMessage(777, 10, groupMsg)).toBe('Hello group 777!');
    expect(await bob.decryptGroupMessage(777, 10, groupMsg)).toBe('Hello group 777!'); // vault hit

    // End-to-end attachment encryption/decryption (HTTP message_type always "file")
    const attached = await alice.encryptFileAttachment({
      fileBytes: randomBytes(1200),
      name: 'pic.jpg',
      mime: 'image/jpeg',
      msgType: 'image',
      isGroup: true,
      targetId: 777,
    });
    expect(attached.httpMessageType).toBe('file');
    const metaJson = await bob.decryptGroupMessage(777, 10, attached.encryptedMetadata);
    const meta = parseFileMetadataV2(metaJson!)!;
    const decFile = await bob.decryptFileAttachment(attached.encryptedFileBytes, meta);
    expect(decFile.byteLength).toBe(1200);

    // ECDH smoke check
    const e1 = await generateEcdhKeyPair();
    expect(e1.pubB64.length).toBeGreaterThan(0);
  });
});
