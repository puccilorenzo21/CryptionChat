/**
 * Identity keys (IK_sign / IK_dh), Signed PreKeys (SPK), One-Time PreKeys (OPK),
 * TOFU fail-closed trust evaluation, 5200x iterated SHA-256 fingerprints,
 * 60-digit Safety Numbers, 66-bit 64-emoji table, and `cryptionchat://verify?v=2` QR codes.
 */

import {
  CRYPTO_CONSTANTS,
  type DeviceLinkQrPayload,
  type IdentityKeyPair,
  type KeyBundleUploadPayload,
  type OneTimePreKey,
  type OpkUploadItem,
  type PeerBundle,
  type PublicIdentityKeys,
  type QrVerifyPayload,
  type SafetyVerificationInfo,
  type SignedPreKey,
  type TofuEvaluationResult,
  type TrustRecord,
} from '../types/crypto';
import { sha256, sha256Hex, sha512 } from './kdf';
import {
  generateEcdhKeyPair,
  generateEcdsaKeyPair,
  isValidP256PublicKey,
  signEcdsaDerB64,
  verifyEcdsaDerB64,
} from './p256';
import { bytesToHex, concatBytes, utf8Encode } from './safeBase64';

/** Exact 64-emoji verification alphabet from Android `EcdhHelper.kt:25-34`. */
export const SAFETY_EMOJIS: readonly string[] = [
  '🐶', '🐱', '🐭', '🐹', '🐰', '🦊', '🐻', '🐼',
  '🐨', '🐯', '🦁', '🐮', '🐷', '🐸', '🐵', '🐔',
  '🐧', '🐦', '🐤', '🦆', '🦅', '🦉', '🦇', '🐺',
  '🐗', '🐴', '🦄', '🐝', '🐛', '🦋', '🐌', '🐞',
  '🐜', '🦟', '🐢', '🐍', '🐙', '🦑', '🦐', '🦀',
  '🐡', '🐠', '🐟', '🐬', '🐳', '🦈', '🐊', '🐅',
  '🐆', '🦓', '🦍', '🦧', '🐘', '🦛', '🦏', '🐪',
  '🐫', '🦒', '🦘', '🐃', '🐂', '🐄', '🐎', '🐖',
];

const MAX_JAVA_INT32 = 2_147_483_647;

export function defaultInitialSpkId(nowMs: number = Date.now(), minSpkId: number = 0): number {
  const nowSec = Math.floor(nowMs / 1000);
  const base = Math.max(1, nowSec % 10_000_000) * 10 + 1;
  const candidate =
    base >= CRYPTO_CONSTANTS.MIN_VALID_PROD_SPK_ID
      ? base
      : CRYPTO_CONSTANTS.MIN_VALID_PROD_SPK_ID + base;
  const next = Math.max(candidate, minSpkId > 0 ? minSpkId + 1 : 0);
  return Math.min(next, MAX_JAVA_INT32 - 1);
}

export function defaultInitialOpkId(nowMs: number = Date.now(), minOpkId: number = 0): number {
  const nowSec = Math.floor(nowMs / 1000);
  // Keep strictly below Java signed 32-bit Int.MAX_VALUE (2,147,483,647)
  const candidate = CRYPTO_CONSTANTS.MIN_VALID_OPK_ID + Math.max(1, nowSec % 5_000_000) * 100 + 1;
  const next = Math.max(candidate, minOpkId > 0 ? minOpkId + 1 : 0);
  return Math.min(next, MAX_JAVA_INT32 - CRYPTO_CONSTANTS.DEFAULT_OPK_BATCH_SIZE - 1);
}

export function buildDeviceCertSignedData(
  userId: number,
  deviceNum: number,
  devIkSignPubB64: string,
  devIkDhPubB64: string,
  certTs: number,
): Uint8Array<ArrayBuffer> {
  return utf8Encode(
    `${CRYPTO_CONSTANTS.DEVICE_CERT_PREFIX}|${userId}|${deviceNum}|${devIkSignPubB64}|${devIkDhPubB64}|${certTs}`,
  );
}

/** Sign a secondary device identity certificate using the primary device's `IK_sign`. */
export async function signDeviceCert(
  primaryIkSignPrivB64: string,
  userId: number,
  deviceNum: number,
  devIkSignPubB64: string,
  devIkDhPubB64: string,
  certTs: number = Date.now(),
): Promise<{ authCertSig: string; authCertTs: number }> {
  const authCertSig = await signEcdsaDerB64(
    primaryIkSignPrivB64,
    buildDeviceCertSignedData(userId, deviceNum, devIkSignPubB64, devIkDhPubB64, certTs),
  );
  return { authCertSig, authCertTs: certTs };
}

/** Verify a `CC-DEV-CERT-v1` device certificate signed by the user's primary `IK_sign`. */
export async function verifyDeviceCert(
  primaryIkSignPubB64: string,
  userId: number,
  deviceNum: number,
  devIkSignPubB64: string,
  devIkDhPubB64: string,
  certTs: number,
  authCertSig: string | null | undefined,
): Promise<boolean> {
  if (!authCertSig || !Number.isInteger(userId) || userId <= 0) return false;
  if (!Number.isInteger(deviceNum) || deviceNum <= 0) return false;
  if (!Number.isFinite(certTs) || certTs <= 0) return false;
  return verifyEcdsaDerB64(
    primaryIkSignPubB64,
    buildDeviceCertSignedData(userId, deviceNum, devIkSignPubB64, devIkDhPubB64, certTs),
    authCertSig,
  );
}

/** Build `cryptionchat://link?v=1&pair=<pairId>&fp=<shortSha256>&label=<urlencoded>` QR URI. */
export async function buildDeviceLinkQrUri(
  pairId: string,
  ikSignPubB64: string,
  deviceLabel: string,
): Promise<string> {
  const fpHex = (await sha256Hex(ikSignPubB64)).slice(0, 16);
  const label = encodeURIComponent((deviceLabel || 'Web Browser').slice(0, 48));
  return `cryptionchat://link?v=1&pair=${encodeURIComponent(pairId)}&fp=${fpHex}&label=${label}`;
}

/** Parse and validate `cryptionchat://link?v=1&pair=...&fp=...&label=...` QR URI. */
export function parseDeviceLinkQrUri(uri: string): DeviceLinkQrPayload | null {
  try {
    const parsed = new URL(uri.trim());
    if (parsed.protocol.toLowerCase() !== 'cryptionchat:') return null;
    if (parsed.hostname.toLowerCase() !== 'link') return null;
    if (parsed.searchParams.get('v') !== '1') return null;
    const pair = parsed.searchParams.get('pair')?.trim() ?? '';
    const fp = parsed.searchParams.get('fp')?.trim().toLowerCase() ?? '';
    const label = parsed.searchParams.get('label')?.trim() ?? '';
    if (!pair || !/^[0-9a-f]{8,64}$/.test(fp)) return null;
    return { v: 1, pair, fp, label };
  } catch {
    return null;
  }
}

export function buildIkDhSignedData(ikDhPubB64: string): Uint8Array<ArrayBuffer> {
  return utf8Encode(`CC-IKDH-v1|${ikDhPubB64}`);
}

/** Domain-bound identity DH signature binding `userId` to `ikDhPubB64` (CC-IKDH-v2). */
export function buildIkDhSignedDataV2(
  userId: number,
  ikDhPubB64: string,
): Uint8Array<ArrayBuffer> {
  return utf8Encode(`CC-IKDH-v2|${userId}|${ikDhPubB64}`);
}

/**
 * Dual-verify `IK_dh` signature:
 * - When `ikDhSigV2B64` is present, strictly verify `CC-IKDH-v2|<userId>|<ikDhPubB64>` (no downgrade to v1).
 * - When absent (legacy <= 79.3 peers), verify `CC-IKDH-v1|<ikDhPubB64>`.
 */
export async function verifyIkDhSignatureDual(
  userId: number,
  ikSignPubB64: string,
  ikDhPubB64: string,
  ikDhSigV1B64: string,
  ikDhSigV2B64?: string | null,
): Promise<boolean> {
  if (typeof ikDhSigV2B64 === 'string' && ikDhSigV2B64.trim().length > 0) {
    if (!Number.isInteger(userId) || userId <= 0) return false;
    return verifyEcdsaDerB64(
      ikSignPubB64,
      buildIkDhSignedDataV2(userId, ikDhPubB64),
      ikDhSigV2B64,
    );
  }
  return verifyEcdsaDerB64(ikSignPubB64, buildIkDhSignedData(ikDhPubB64), ikDhSigV1B64);
}

/** Ensure an existing identity keypair carries a valid `CC-IKDH-v2` signature for `userId`. */
export async function ensureIdentityV2Signature(
  userId: number,
  identity: IdentityKeyPair,
): Promise<IdentityKeyPair> {
  if (!Number.isInteger(userId) || userId <= 0) return identity;
  if (identity.ikDhSigV2B64 && identity.ikDhSigV2B64.trim().length > 0) {
    const ok = await verifyEcdsaDerB64(
      identity.ikSignPubB64,
      buildIkDhSignedDataV2(userId, identity.ikDhPubB64),
      identity.ikDhSigV2B64,
    );
    if (ok) return identity;
  }
  const ikDhSigV2B64 = await signEcdsaDerB64(
    identity.ikSignPrivB64,
    buildIkDhSignedDataV2(userId, identity.ikDhPubB64),
  );
  return { ...identity, ikDhSigV2B64 };
}

export function buildSpkSignedData(
  userId: number,
  spkId: number,
  spkPubB64: string,
  spkCreatedAt: number,
): Uint8Array<ArrayBuffer> {
  return utf8Encode(`CC-SPK-v1|${userId}|${spkId}|${spkPubB64}|${spkCreatedAt}`);
}

/** Generate separate P-256 identity key pairs (`IK_sign` ECDSA + `IK_dh` ECDH) and self-sign `IK_dh` (v1 + optional v2). */
export async function generateIdentityKeyPair(
  nowMs: number = Date.now(),
  userId?: number,
): Promise<IdentityKeyPair> {
  const [signPair, dhPair] = await Promise.all([
    generateEcdsaKeyPair(),
    generateEcdhKeyPair(),
  ]);
  const ikDhSigB64 = await signEcdsaDerB64(signPair.privB64, buildIkDhSignedData(dhPair.pubB64));
  const ikDhSigV2B64 =
    userId && Number.isInteger(userId) && userId > 0
      ? await signEcdsaDerB64(signPair.privB64, buildIkDhSignedDataV2(userId, dhPair.pubB64))
      : null;
  return {
    ikSignPubB64: signPair.pubB64,
    ikSignPrivB64: signPair.privB64,
    ikDhPubB64: dhPair.pubB64,
    ikDhPrivB64: dhPair.privB64,
    ikDhSigB64,
    ...(ikDhSigV2B64 ? { ikDhSigV2B64 } : {}),
    createdAt: nowMs,
  };
}

/** Generate a P-256 Signed PreKey signed by `identity.ikSignPrivB64`. */
export async function generateSignedPreKey(
  userId: number,
  identity: IdentityKeyPair,
  spkId: number = defaultInitialSpkId(),
  nowMs: number = Date.now(),
): Promise<SignedPreKey> {
  const pair = await generateEcdhKeyPair();
  const data = buildSpkSignedData(userId, spkId, pair.pubB64, nowMs);
  const spkSigB64 = await signEcdsaDerB64(identity.ikSignPrivB64, data);
  return {
    spkId,
    spkPubB64: pair.pubB64,
    spkPrivB64: pair.privB64,
    spkSigB64,
    spkCreatedAt: nowMs,
  };
}

export function shouldRotateSpk(spk: SignedPreKey | null, nowMs: number = Date.now()): boolean {
  if (!spk) return true;
  if (spk.spkId < CRYPTO_CONSTANTS.MIN_VALID_PROD_SPK_ID) return true;
  return nowMs - spk.spkCreatedAt >= CRYPTO_CONSTANTS.SPK_ROTATION_INTERVAL_MS;
}

/** Generate a batch of P-256 One-Time PreKeys (default 50). */
export async function generateOpkBatch(
  startOpkId: number = defaultInitialOpkId(),
  count: number = CRYPTO_CONSTANTS.DEFAULT_OPK_BATCH_SIZE,
  nowMs: number = Date.now(),
): Promise<OneTimePreKey[]> {
  const effectiveStart = Math.max(startOpkId, CRYPTO_CONSTANTS.MIN_VALID_OPK_ID);
  const pairs = await Promise.all(
    Array.from({ length: count }, () => generateEcdhKeyPair()),
  );
  return pairs.map((pair, idx) => ({
    opkId: effectiveStart + idx,
    opkPubB64: pair.pubB64,
    opkPrivB64: pair.privB64,
    createdAt: nowMs,
  }));
}

export function buildOpksUploadJson(opks: OneTimePreKey[]): string {
  const items: OpkUploadItem[] = opks.map((opk) => ({
    opk_id: opk.opkId,
    opk_pub: opk.opkPubB64,
  }));
  return JSON.stringify(items);
}

export function buildKeyBundleUploadPayload(
  userId: number,
  identity: IdentityKeyPair,
  spk: SignedPreKey,
  opks: OneTimePreKey[],
): KeyBundleUploadPayload {
  return {
    user_id: userId,
    identity_sign_key: identity.ikSignPubB64,
    identity_dh_key: identity.ikDhPubB64,
    identity_dh_sig: identity.ikDhSigB64,
    ...(identity.ikDhSigV2B64 ? { identity_dh_sig_v2: identity.ikDhSigV2B64 } : {}),
    spk_id: spk.spkId,
    spk_pub: spk.spkPubB64,
    spk_sig: spk.spkSigB64,
    spk_created_at: spk.spkCreatedAt,
    opks_json: buildOpksUploadJson(opks),
  };
}

/** Verify a remote `PublicIdentityKeys` record (strict CC-IKDH-v2 if present, else CC-IKDH-v1). */
export async function verifyRemoteIdentityKeys(keys: PublicIdentityKeys): Promise<boolean> {
  if (!keys || keys.user_id <= 0) return false;
  const [validSign, validDh] = await Promise.all([
    isValidP256PublicKey(keys.identity_sign_key, 'ECDSA'),
    isValidP256PublicKey(keys.identity_dh_key, 'ECDH'),
  ]);
  if (!validSign || !validDh) return false;
  return verifyIkDhSignatureDual(
    keys.user_id,
    keys.identity_sign_key,
    keys.identity_dh_key,
    keys.identity_dh_sig,
    keys.identity_dh_sig_v2,
  );
}

/**
 * Verify a remote `PeerBundle` before pinning or X3DH initiation (SPEC-CRYPTO.md §2.4).
 * Strictly verifies CC-IKDH-v2 when present; always verifies `spk_sig` binding `user_id` to `ikSignPub`.
 */
export async function verifyRemoteBundle(bundle: PeerBundle): Promise<boolean> {
  if (!bundle || bundle.user_id <= 0) return false;
  const checks = [
    isValidP256PublicKey(bundle.identity_sign_key, 'ECDSA'),
    isValidP256PublicKey(bundle.identity_dh_key, 'ECDH'),
    isValidP256PublicKey(bundle.spk_pub, 'ECDH'),
  ];
  if (bundle.opk_pub && bundle.opk_pub.trim().length > 0) {
    checks.push(isValidP256PublicKey(bundle.opk_pub, 'ECDH'));
  }
  const keyChecks = await Promise.all(checks);
  if (keyChecks.some((ok) => !ok)) return false;

  const [ikDhOk, spkOk] = await Promise.all([
    verifyIkDhSignatureDual(
      bundle.user_id,
      bundle.identity_sign_key,
      bundle.identity_dh_key,
      bundle.identity_dh_sig,
      bundle.identity_dh_sig_v2,
    ),
    verifyEcdsaDerB64(
      bundle.identity_sign_key,
      buildSpkSignedData(bundle.user_id, bundle.spk_id, bundle.spk_pub, bundle.spk_created_at),
      bundle.spk_sig,
    ),
  ]);
  return ikDhOk && spkOk;
}

/**
 * 5200× iterated SHA-256 identity fingerprint matching Android `EcdhHelper.computeIdentityFingerprintBytes`.
 */
export async function computeIdentityFingerprintBytes(
  userId: number,
  ikSignPubB64: string,
  ikDhPubB64: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const material = utf8Encode(`CC-ID-v1|${userId}|${ikSignPubB64}|${ikDhPubB64}`);
  let hash = await sha256(material);
  const scratch = new Uint8Array(hash.byteLength + material.byteLength);
  scratch.set(material, hash.byteLength);
  for (let i = 1; i < CRYPTO_CONSTANTS.FINGERPRINT_ITERATIONS; i++) {
    scratch.set(hash, 0);
    hash = await sha256(scratch);
  }
  return hash;
}

/** 64-character lowercase hex identity fingerprint. */
export async function computeIdentityFingerprint(
  userId: number,
  ikSignPubB64: string,
  ikDhPubB64: string,
): Promise<string> {
  return bytesToHex(await computeIdentityFingerprintBytes(userId, ikSignPubB64, ikDhPubB64));
}

export async function canonicalOrderedFingerprints(
  uidA: number,
  ikSignA: string,
  ikDhA: string,
  uidB: number,
  ikSignB: string,
  ikDhB: string,
): Promise<[string, string]> {
  const [fpA, fpB] = await Promise.all([
    computeIdentityFingerprint(uidA, ikSignA, ikDhA),
    computeIdentityFingerprint(uidB, ikSignB, ikDhB),
  ]);
  const aFirst = uidA !== uidB ? uidA < uidB : fpA <= fpB;
  return aFirst ? [fpA, fpB] : [fpB, fpA];
}

function formatSafetyNumberFromFingerprints(firstFp: string, secondFp: string): Promise<string> {
  return sha512(utf8Encode(`CC-SN-v1|${firstFp}|${secondFp}`)).then((digest) => {
    const blocks: string[] = [];
    for (let i = 0; i < 12; i++) {
      const offset = i * 5;
      let val = 0n;
      for (let j = 0; j < 5; j++) {
        val = (val << 8n) | BigInt(digest[offset + j]);
      }
      blocks.push((val % 100000n).toString().padStart(5, '0'));
    }
    return blocks.join(' ');
  });
}

/** 60-digit canonical Safety Number (`12` space-separated 5-digit blocks). */
export async function getSafetyNumber60Digits(
  uidA: number,
  ikSignA: string,
  ikDhA: string,
  uidB: number,
  ikSignB: string,
  ikDhB: string,
): Promise<string> {
  const [firstFp, secondFp] = await canonicalOrderedFingerprints(
    uidA,
    ikSignA,
    ikDhA,
    uidB,
    ikSignB,
    ikDhB,
  );
  return formatSafetyNumberFromFingerprints(firstFp, secondFp);
}

/** Format canonical 60-digit Safety Number as 3 lines of 4 blocks separated by double space. */
export function formatSafetyNumberMultiline(safetyNumber60: string): string {
  const blocks = safetyNumber60.trim().split(/\s+/);
  if (blocks.length !== 12) return safetyNumber60;
  return [
    blocks.slice(0, 4).join('  '),
    blocks.slice(4, 8).join('  '),
    blocks.slice(8, 12).join('  '),
  ].join('\n');
}

async function safetyEmojisFromFingerprints(firstFp: string, secondFp: string): Promise<string[]> {
  const digest = await sha256(utf8Encode(`CC-SE-v1|${firstFp}|${secondFp}`));
  const emojis: string[] = [];
  let bitOffset = 0;
  for (let i = 0; i < 11; i++) {
    let idx = 0;
    for (let b = 0; b < 6; b++) {
      const bytePos = Math.floor(bitOffset / 8);
      const bitPos = 7 - (bitOffset % 8);
      const bit = (digest[bytePos] >> bitPos) & 1;
      idx = (idx << 1) | bit;
      bitOffset++;
    }
    emojis.push(SAFETY_EMOJIS[idx]);
  }
  return emojis;
}

/** 11 Safety Emojis derived from first 66 bits (MSB-first) of `SHA-256("CC-SE-v1|fp1|fp2")`. */
export async function getSafetyEmojis66Bit(
  uidA: number,
  ikSignA: string,
  ikDhA: string,
  uidB: number,
  ikSignB: string,
  ikDhB: string,
): Promise<string[]> {
  const [firstFp, secondFp] = await canonicalOrderedFingerprints(
    uidA,
    ikSignA,
    ikDhA,
    uidB,
    ikSignB,
    ikDhB,
  );
  return safetyEmojisFromFingerprints(firstFp, secondFp);
}

/** Legacy 4-emoji helper (`EcdhHelper.getSafetyEmojis(keyHex)`). */
export async function getLegacySafetyEmojis(keyHex: string): Promise<string[]> {
  const hash = await sha256(utf8Encode(keyHex));
  return [
    SAFETY_EMOJIS[hash[0] % 64],
    SAFETY_EMOJIS[hash[1] % 64],
    SAFETY_EMOJIS[hash[2] % 64],
    SAFETY_EMOJIS[hash[3] % 64],
  ];
}

/** Encode `cryptionchat://verify?v=2&uid=<userId>&fp=<hex64>` QR payload. */
export function encodeQrVerifyUri(userId: number, fingerprintHex: string): string {
  const fp = fingerprintHex.trim().toLowerCase();
  if (!Number.isInteger(userId) || userId <= 0) {
    throw new Error('Invalid userId for QR verify URI');
  }
  if (!/^[0-9a-f]{64}$/.test(fp)) {
    throw new Error('Fingerprint must be 64 lowercase hex characters');
  }
  return `cryptionchat://verify?v=2&uid=${userId}&fp=${fp}`;
}

/** Parse and validate `cryptionchat://verify?v=2&uid=<id>&fp=<hex64>` QR URI. */
export function parseQrVerifyUri(uri: string): QrVerifyPayload | null {
  try {
    const trimmed = uri.trim();
    const parsed = new URL(trimmed);
    if (parsed.protocol.toLowerCase() !== 'cryptionchat:') return null;
    if (parsed.hostname.toLowerCase() !== 'verify') return null;

    const vStr = parsed.searchParams.get('v');
    const uidStr = parsed.searchParams.get('uid');
    const fpRaw = parsed.searchParams.get('fp');
    if (vStr !== '2' || !uidStr || !fpRaw) return null;

    const uid = Number.parseInt(uidStr, 10);
    if (!Number.isInteger(uid) || uid <= 0 || String(uid) !== uidStr.trim()) return null;

    const fp = fpRaw.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(fp)) return null;

    return { v: 2, uid, fp };
  } catch {
    return null;
  }
}

/** Verify a scanned QR URI against a peer's pinned `TrustRecord`. */
export function verifyQrForPeer(
  uri: string,
  peerRecord: TrustRecord,
  expectedPeerUserId?: number,
): boolean {
  const parsed = parseQrVerifyUri(uri);
  if (!parsed) return false;
  if (expectedPeerUserId != null && expectedPeerUserId > 0 && parsed.uid !== expectedPeerUserId) {
    return false;
  }
  if (parsed.uid !== peerRecord.peerUserId) return false;
  return peerRecord.fingerprintHex.toLowerCase() === parsed.fp;
}

/**
 * Pure TOFU fail-closed evaluation matching Android `IdentityKeyManager.evaluateOrPinIdentity`,
 * extended with optional per-device `deviceNum` and primary-certified device metadata.
 */
export async function evaluateOrPinIdentity(
  existing: TrustRecord | null,
  peerUserId: number,
  ikSignPubB64: string,
  ikDhPubB64: string,
  nowMs: number = Date.now(),
  options?: {
    deviceNum?: number;
    authByDeviceNum?: number | null;
    authCertSig?: string | null;
    authCertTs?: number | null;
    /** When true, caller verified a valid `CC-DEV-CERT-v1` sig from primary IK_sign. */
    certifiedByPrimary?: boolean;
    /** If primary is VERIFIED, allow certified sibling device to inherit VERIFIED state. */
    primaryTrustState?: TrustRecord['trustState'];
  },
): Promise<TofuEvaluationResult> {
  const deviceNum = options?.deviceNum && options.deviceNum > 0 ? options.deviceNum : 1;
  if (existing) {
    const sameKeys =
      existing.ikSignPubB64 === ikSignPubB64 && existing.ikDhPubB64 === ikDhPubB64;
    if (sameKeys) {
      const nextState =
        existing.trustState === 'KEY_CHANGED'
          ? 'KEY_CHANGED'
          : options?.certifiedByPrimary && options.primaryTrustState === 'VERIFIED'
            ? 'VERIFIED'
            : existing.trustState;
      const merged: TrustRecord = {
        ...existing,
        deviceNum,
        trustState: nextState,
        verifiedAt:
          nextState === 'VERIFIED' && existing.verifiedAt === null ? nowMs : existing.verifiedAt,
        ...(options?.authByDeviceNum !== undefined ? { authByDeviceNum: options.authByDeviceNum } : {}),
        ...(options?.authCertSig !== undefined ? { authCertSig: options.authCertSig } : {}),
        ...(options?.authCertTs !== undefined ? { authCertTs: options.authCertTs } : {}),
      };
      return {
        allowed: nextState !== 'KEY_CHANGED',
        changed: false,
        record: merged,
      };
    }
  }

  const fingerprintHex = await computeIdentityFingerprint(peerUserId, ikSignPubB64, ikDhPubB64);

  if (!existing) {
    const trustState: TrustRecord['trustState'] =
      options?.certifiedByPrimary && options.primaryTrustState === 'VERIFIED'
        ? 'VERIFIED'
        : 'UNVERIFIED';
    return {
      allowed: true,
      changed: false,
      record: {
        peerUserId,
        deviceNum,
        ikSignPubB64,
        ikDhPubB64,
        fingerprintHex,
        trustState,
        firstSeenAt: nowMs,
        verifiedAt: trustState === 'VERIFIED' ? nowMs : null,
        authByDeviceNum: options?.authByDeviceNum ?? null,
        authCertSig: options?.authCertSig ?? null,
        authCertTs: options?.authCertTs ?? null,
      },
    };
  }

  // Primary-certified rotation on a secondary device: allow clean update without KEY_CHANGED storm.
  if (options?.certifiedByPrimary && deviceNum > 1) {
    const trustState: TrustRecord['trustState'] =
      options.primaryTrustState === 'VERIFIED' ? 'VERIFIED' : 'UNVERIFIED';
    return {
      allowed: true,
      changed: true,
      record: {
        peerUserId,
        deviceNum,
        ikSignPubB64,
        ikDhPubB64,
        fingerprintHex,
        trustState,
        firstSeenAt: nowMs,
        verifiedAt: trustState === 'VERIFIED' ? nowMs : null,
        authByDeviceNum: options.authByDeviceNum ?? null,
        authCertSig: options.authCertSig ?? null,
        authCertTs: options.authCertTs ?? null,
      },
    };
  }

  // Key changed -> fail-closed! Overwrite stored keys with the new identity and block traffic.
  return {
    allowed: false,
    changed: true,
    record: {
      peerUserId,
      deviceNum,
      ikSignPubB64,
      ikDhPubB64,
      fingerprintHex,
      trustState: 'KEY_CHANGED',
      firstSeenAt: existing.firstSeenAt,
      verifiedAt: null,
      authByDeviceNum: options?.authByDeviceNum ?? null,
      authCertSig: options?.authCertSig ?? null,
      authCertTs: options?.authCertTs ?? null,
    },
  };
}

/** Mark peer identity manually verified (QR match or Safety Number confirmation). */
export function confirmVerifiedIdentityRecord(
  record: TrustRecord,
  nowMs: number = Date.now(),
): TrustRecord {
  return {
    ...record,
    trustState: 'VERIFIED',
    verifiedAt: nowMs,
  };
}

/** Accept a peer's key change as TOFU UNVERIFIED (unblocks messaging/calls). */
export function acceptKeyChangeRecord(record: TrustRecord): TrustRecord {
  return {
    ...record,
    trustState: 'UNVERIFIED',
    verifiedAt: null,
  };
}

/** Build full `SafetyVerificationInfo` bundle for the UI verification modal. */
export async function buildSafetyVerificationInfo(
  myUserId: number,
  myIdentity: IdentityKeyPair,
  peerRecord: TrustRecord,
): Promise<SafetyVerificationInfo> {
  const [myFingerprintHex, peerFingerprintHex] = await Promise.all([
    computeIdentityFingerprint(myUserId, myIdentity.ikSignPubB64, myIdentity.ikDhPubB64),
    peerRecord.fingerprintHex
      ? Promise.resolve(peerRecord.fingerprintHex.toLowerCase())
      : computeIdentityFingerprint(
          peerRecord.peerUserId,
          peerRecord.ikSignPubB64,
          peerRecord.ikDhPubB64,
        ),
  ]);
  const aFirst =
    myUserId !== peerRecord.peerUserId
      ? myUserId < peerRecord.peerUserId
      : myFingerprintHex <= peerFingerprintHex;
  const [firstFp, secondFp] = aFirst
    ? [myFingerprintHex, peerFingerprintHex]
    : [peerFingerprintHex, myFingerprintHex];
  const [safetyNumber60, safetyEmojis] = await Promise.all([
    formatSafetyNumberFromFingerprints(firstFp, secondFp),
    safetyEmojisFromFingerprints(firstFp, secondFp),
  ]);
  return {
    peerUserId: peerRecord.peerUserId,
    trustState: peerRecord.trustState,
    peerFingerprintHex,
    myFingerprintHex,
    safetyNumber60,
    safetyEmojis,
    qrUri: encodeQrVerifyUri(myUserId, myFingerprintHex),
    verifiedAt: peerRecord.verifiedAt,
  };
}

// Re-export concatBytes check helper for clarity if needed internally
export { concatBytes };
