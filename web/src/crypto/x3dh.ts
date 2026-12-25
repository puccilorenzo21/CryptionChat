/**
 * X3DH 1-RTT Key Agreement (initiator & responder) and simultaneous-init helpers.
 * Strictly aligned with Android `X3dhHelper.kt` and `SPEC-CRYPTO.md` §3.
 */

import {
  CRYPTO_CONSTANTS,
  type DoubleRatchetState,
  type IdentityKeyPair,
  type OneTimePreKey,
  type PeerBundle,
  type SignedPreKey,
  type TofuEvaluationResult,
  type TrustRecord,
  type X3dhInitHeader,
} from '../types/crypto';
import {
  evaluateOrPinIdentity,
  verifyIkDhSignatureDual,
  verifyRemoteBundle,
} from './identity';
import { hkdfSha256, hmacSha256, kdfRootKey, sha256 } from './kdf';
import { computeRawSharedSecret, generateEcdhKeyPair } from './p256';
import { bytesToHex, concatBytes, encodeStandardBase64, utf8Encode, zeroize } from './safeBase64';

const X3DH_INFO_BYTES = utf8Encode('CryptionChat-X3DH-v1');
const X3DH_SID_PREFIX_BYTES = utf8Encode('CC-DR-SID-v2|');
const ZERO_SALT_32 = new Uint8Array(32);
const FF_PREFIX_32 = new Uint8Array(32).fill(0xff);

export interface X3dhInitiatorResult {
  state: DoubleRatchetState;
  x3dhHeader: X3dhInitHeader;
  x3dhHeaderJson: string;
  usedOpkId: number | null;
  peerTrust: TofuEvaluationResult;
}

export interface X3dhResponderResult {
  state: DoubleRatchetState;
  consumedOpkId: number | null;
  peerTrust: TofuEvaluationResult;
  opkCacheKey: string | null;
}

/** Associated Data (`X3dhHelper.computeAssociatedData`). */
export async function computeAssociatedData(
  ikSignA: string,
  ikDhA: string,
  ikSignB: string,
  ikDhB: string,
): Promise<Uint8Array<ArrayBuffer>> {
  return sha256(utf8Encode(`CC-X3DH-AD-v1|${ikSignA}|${ikDhA}|${ikSignB}|${ikDhB}`));
}

/** Derive 32-byte X3DH shared secret `SK` from DH1..DH3 (and optional DH4). */
export async function deriveX3dhSharedSecret(
  dh1: Uint8Array,
  dh2: Uint8Array,
  dh3: Uint8Array,
  dh4?: Uint8Array | null,
): Promise<Uint8Array<ArrayBuffer>> {
  const ikm = dh4
    ? concatBytes(FF_PREFIX_32, dh1, dh2, dh3, dh4)
    : concatBytes(FF_PREFIX_32, dh1, dh2, dh3);
  try {
    return await hkdfSha256(ikm, ZERO_SALT_32, X3DH_INFO_BYTES, 32);
  } finally {
    zeroize(ikm);
  }
}

/** Compute 16-char lowercase hex Double Ratchet session ID for X3DH sessions. */
export async function computeX3dhSessionId(
  sharedSecret: Uint8Array,
  ad: Uint8Array,
): Promise<string> {
  const mac = await hmacSha256(sharedSecret, concatBytes(X3DH_SID_PREFIX_BYTES, ad));
  return bytesToHex(mac).slice(0, 16);
}

/** Serialize `X3dhInitHeader` omitting `opk_id_b` / `ik_dh_sig_v2_a` when null/undefined. */
export function serializeX3dhInitHeader(header: X3dhInitHeader): string {
  const obj: Record<string, unknown> = {
    ver: 2,
    ik_sign_a: header.ik_sign_a,
    ik_dh_a: header.ik_dh_a,
    ik_dh_sig_a: header.ik_dh_sig_a,
    ...(header.ik_dh_sig_v2_a ? { ik_dh_sig_v2_a: header.ik_dh_sig_v2_a } : {}),
    ek_a: header.ek_a,
    spk_id_b: header.spk_id_b,
  };
  if (header.opk_id_b != null) {
    obj.opk_id_b = header.opk_id_b;
  }
  obj.ts = header.ts;
  return JSON.stringify(obj);
}

/** Parse and validate `X3dhInitHeader` JSON string. */
export function parseX3dhInitHeader(json: string): X3dhInitHeader | null {
  try {
    const raw = JSON.parse(json) as Partial<X3dhInitHeader>;
    if (raw.ver !== 2) return null;
    if (
      typeof raw.ik_sign_a !== 'string' ||
      raw.ik_sign_a.trim().length === 0 ||
      typeof raw.ik_dh_a !== 'string' ||
      raw.ik_dh_a.trim().length === 0 ||
      typeof raw.ik_dh_sig_a !== 'string' ||
      raw.ik_dh_sig_a.trim().length === 0 ||
      typeof raw.ek_a !== 'string' ||
      raw.ek_a.trim().length === 0 ||
      typeof raw.spk_id_b !== 'number' ||
      !Number.isFinite(raw.spk_id_b)
    ) {
      return null;
    }
    const header: X3dhInitHeader = {
      ver: 2,
      ik_sign_a: raw.ik_sign_a,
      ik_dh_a: raw.ik_dh_a,
      ik_dh_sig_a: raw.ik_dh_sig_a,
      ...(typeof raw.ik_dh_sig_v2_a === 'string' && raw.ik_dh_sig_v2_a.trim().length > 0
        ? { ik_dh_sig_v2_a: raw.ik_dh_sig_v2_a }
        : {}),
      ek_a: raw.ek_a,
      spk_id_b: raw.spk_id_b,
      ts: typeof raw.ts === 'number' && Number.isFinite(raw.ts) ? raw.ts : 0,
    };
    if (typeof raw.opk_id_b === 'number' && Number.isFinite(raw.opk_id_b)) {
      header.opk_id_b = raw.opk_id_b;
    }
    return header;
  } catch {
    return null;
  }
}

export function buildOpkReplayCacheKey(
  myUserId: number,
  peerUserId: number,
  ekAB64: string,
  opkId: number,
): string {
  return `${myUserId}|${peerUserId}|${ekAB64}|${opkId}`;
}

/**
 * Determine whether an incoming X3DH handshake is older (historical) than the current
 * active session or should replace it (simultaneous init / rekey).
 */
export function shouldPreferIncomingHandshake(
  currentInitTs: number,
  incomingInitTs: number,
): 'historical' | 'replace' {
  if (incomingInitTs > 0 && currentInitTs > 0 && incomingInitTs < currentInitTs) {
    return 'historical';
  }
  return 'replace';
}

/**
 * X3DH Initiator (Alice) — SPEC-CRYPTO.md §3.4.
 */
export async function initiateX3dhSession(params: {
  myIdentity: IdentityKeyPair;
  peerBundle: PeerBundle;
  existingPeerTrust: TrustRecord | null;
  nowMs?: number;
}): Promise<X3dhInitiatorResult> {
  const { myIdentity, peerBundle, existingPeerTrust, nowMs = Date.now() } = params;

  const bundleValid = await verifyRemoteBundle(peerBundle);
  if (!bundleValid) {
    throw new Error(`Invalid remote prekey bundle for user ${peerBundle.user_id}`);
  }

  const peerTrust = await evaluateOrPinIdentity(
    existingPeerTrust,
    peerBundle.user_id,
    peerBundle.identity_sign_key,
    peerBundle.identity_dh_key,
    nowMs,
  );
  if (!peerTrust.allowed) {
    const err = new Error(`TOFU KEY_CHANGED blocked X3DH initiation for user ${peerBundle.user_id}`);
    (err as Error & { peerTrust?: TofuEvaluationResult }).peerTrust = peerTrust;
    throw err;
  }

  const [ekA, ratchetPairA] = await Promise.all([
    generateEcdhKeyPair(),
    generateEcdhKeyPair(),
  ]);

  const useOpk =
    peerBundle.opk_id != null &&
    peerBundle.opk_id >= CRYPTO_CONSTANTS.MIN_VALID_OPK_ID &&
    Boolean(peerBundle.opk_pub && peerBundle.opk_pub.trim().length > 0);

  const dhPromises: Array<Promise<Uint8Array<ArrayBuffer>>> = [
    computeRawSharedSecret(myIdentity.ikDhPrivB64, peerBundle.spk_pub),
    computeRawSharedSecret(ekA.privB64, peerBundle.identity_dh_key),
    computeRawSharedSecret(ekA.privB64, peerBundle.spk_pub),
  ];
  if (useOpk && peerBundle.opk_pub) {
    dhPromises.push(computeRawSharedSecret(ekA.privB64, peerBundle.opk_pub));
  }

  const dhResults = await Promise.all(dhPromises);
  const [dh1, dh2, dh3, dh4] = dhResults;
  const dhOut = await computeRawSharedSecret(ratchetPairA.privB64, peerBundle.spk_pub);

  let sk: Uint8Array<ArrayBuffer> | null = null;
  let rk1: Uint8Array<ArrayBuffer> | null = null;
  let cks: Uint8Array<ArrayBuffer> | null = null;
  try {
    sk = await deriveX3dhSharedSecret(dh1, dh2, dh3, dh4 ?? null);
    const ad = await computeAssociatedData(
      myIdentity.ikSignPubB64,
      myIdentity.ikDhPubB64,
      peerBundle.identity_sign_key,
      peerBundle.identity_dh_key,
    );
    const sessionId = await computeX3dhSessionId(sk, ad);
    const rkRes = await kdfRootKey(sk, dhOut);
    rk1 = rkRes.rootKey;
    cks = rkRes.chainKey;

    const x3dhHeader: X3dhInitHeader = {
      ver: 2,
      ik_sign_a: myIdentity.ikSignPubB64,
      ik_dh_a: myIdentity.ikDhPubB64,
      ik_dh_sig_a: myIdentity.ikDhSigB64,
      ...(myIdentity.ikDhSigV2B64 ? { ik_dh_sig_v2_a: myIdentity.ikDhSigV2B64 } : {}),
      ek_a: ekA.pubB64,
      spk_id_b: peerBundle.spk_id,
      ...(useOpk && peerBundle.opk_id != null ? { opk_id_b: peerBundle.opk_id } : {}),
      ts: nowMs,
    };
    const x3dhHeaderJson = serializeX3dhInitHeader(x3dhHeader);

    const state: DoubleRatchetState = {
      sessionId,
      rootKeyB64: encodeStandardBase64(rk1),
      sendChainKeyB64: encodeStandardBase64(cks),
      recvChainKeyB64: null,
      dhSendPrivB64: ratchetPairA.privB64,
      dhSendPubB64: ratchetPairA.pubB64,
      dhRecvPubB64: peerBundle.spk_pub,
      ns: 0,
      nr: 0,
      pn: 0,
      skippedKeys: {},
      adB64: encodeStandardBase64(ad),
      pendingX3dhInitJson: x3dhHeaderJson,
      initTimestamp: nowMs,
    };

    return {
      state,
      x3dhHeader,
      x3dhHeaderJson,
      usedOpkId: useOpk && peerBundle.opk_id != null ? peerBundle.opk_id : null,
      peerTrust,
    };
  } finally {
    zeroize(dh1, dh2, dh3, dh4, dhOut, sk, rk1, cks);
  }
}

/**
 * X3DH Responder (Bob) — SPEC-CRYPTO.md §3.5.
 * Note: caller is responsible for deleting/archiving the OPK returned in `consumedOpkId`
 * and caching it under `opkCacheKey` (max 64 entries) after the triggering DR1 message decrypts.
 */
export async function acceptX3dhSession(params: {
  myUserId: number;
  myIdentity: IdentityKeyPair;
  peerUserId: number;
  x3dhInitHeaderJson: string;
  existingPeerTrust: TrustRecord | null;
  findSignedPreKey: (spkId: number) => SignedPreKey | null;
  findOneTimePreKey: (opkId: number) => OneTimePreKey | null;
  findCachedOpk?: (cacheKey: string) => OneTimePreKey | null;
  /** When false (historical message decrypt), never overwrite pinned peer identity or flip TOFU to KEY_CHANGED. */
  allowIdentityUpdate?: boolean;
  nowMs?: number;
}): Promise<X3dhResponderResult> {
  const {
    myUserId,
    myIdentity,
    peerUserId,
    x3dhInitHeaderJson,
    existingPeerTrust,
    findSignedPreKey,
    findOneTimePreKey,
    findCachedOpk,
    allowIdentityUpdate = true,
    nowMs = Date.now(),
  } = params;

  const header = parseX3dhInitHeader(x3dhInitHeaderJson);
  if (!header) {
    throw new Error('Invalid X3dhInitHeader JSON');
  }

  const ikSigValid = await verifyIkDhSignatureDual(
    peerUserId,
    header.ik_sign_a,
    header.ik_dh_a,
    header.ik_dh_sig_a,
    header.ik_dh_sig_v2_a,
  );
  if (!ikSigValid) {
    throw new Error('Invalid initiator IK_dh signature in X3DH header');
  }

  let peerTrust: TofuEvaluationResult;
  if (!allowIdentityUpdate && existingPeerTrust) {
    const sameKeys =
      existingPeerTrust.ikSignPubB64 === header.ik_sign_a &&
      existingPeerTrust.ikDhPubB64 === header.ik_dh_a;
    if (!sameKeys || existingPeerTrust.trustState === 'KEY_CHANGED') {
      throw new Error(
        `Historical X3DH header identity mismatch for user ${peerUserId} (identity update disallowed)`,
      );
    }
    peerTrust = { allowed: true, changed: false, record: existingPeerTrust };
  } else {
    peerTrust = await evaluateOrPinIdentity(
      existingPeerTrust,
      peerUserId,
      header.ik_sign_a,
      header.ik_dh_a,
      nowMs,
    );
    if (!peerTrust.allowed) {
      const err = new Error(`TOFU KEY_CHANGED blocked X3DH accept for user ${peerUserId}`);
      (err as Error & { peerTrust?: TofuEvaluationResult }).peerTrust = peerTrust;
      throw err;
    }
  }

  const spkB = findSignedPreKey(header.spk_id_b);
  if (!spkB) {
    throw new Error(`Signed PreKey ${header.spk_id_b} not found locally`);
  }

  let opkB: OneTimePreKey | null = null;
  let opkCacheKey: string | null = null;
  let consumedOpkId: number | null = null;

  if (header.opk_id_b != null) {
    opkCacheKey = buildOpkReplayCacheKey(myUserId, peerUserId, header.ek_a, header.opk_id_b);
    opkB = findOneTimePreKey(header.opk_id_b) ?? (findCachedOpk ? findCachedOpk(opkCacheKey) : null);
    if (!opkB) {
      throw new Error(`One-Time PreKey ${header.opk_id_b} not found locally`);
    }
    consumedOpkId = header.opk_id_b;
  }

  const dhPromises: Array<Promise<Uint8Array<ArrayBuffer>>> = [
    computeRawSharedSecret(spkB.spkPrivB64, header.ik_dh_a),
    computeRawSharedSecret(myIdentity.ikDhPrivB64, header.ek_a),
    computeRawSharedSecret(spkB.spkPrivB64, header.ek_a),
  ];
  if (opkB) {
    dhPromises.push(computeRawSharedSecret(opkB.opkPrivB64, header.ek_a));
  }

  const [dh1, dh2, dh3, dh4] = await Promise.all(dhPromises);
  let sk: Uint8Array<ArrayBuffer> | null = null;
  try {
    sk = await deriveX3dhSharedSecret(dh1, dh2, dh3, dh4 ?? null);
    const ad = await computeAssociatedData(
      header.ik_sign_a,
      header.ik_dh_a,
      myIdentity.ikSignPubB64,
      myIdentity.ikDhPubB64,
    );
    const sessionId = await computeX3dhSessionId(sk, ad);

    const state: DoubleRatchetState = {
      sessionId,
      rootKeyB64: encodeStandardBase64(sk),
      sendChainKeyB64: null,
      recvChainKeyB64: null,
      dhSendPrivB64: spkB.spkPrivB64,
      dhSendPubB64: spkB.spkPubB64,
      dhRecvPubB64: '',
      ns: 0,
      nr: 0,
      pn: 0,
      skippedKeys: {},
      adB64: encodeStandardBase64(ad),
      pendingX3dhInitJson: null,
      initTimestamp: header.ts > 0 ? header.ts : nowMs,
    };

    return {
      state,
      consumedOpkId,
      peerTrust,
      opkCacheKey,
    };
  } finally {
    zeroize(dh1, dh2, dh3, dh4, sk);
  }
}
