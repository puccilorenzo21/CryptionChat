/**
 * Group Sender Keys (`SK1:`), distribution JSON, anti-rewind import validation,
 * rotation triggers, signed `CC-KREQ-v1` recovery requests, and `identity_changed` notices.
 * Strictly aligned with Android `SenderKeyHelper.kt`, `E2eeSessionOrchestrator.kt`, and `SPEC-CRYPTO.md` §5.
 */

import {
  CRYPTO_CONSTANTS,
  type EncryptedVaultRecord,
  type IdentityChangedNotice,
  type IdentityKeyPair,
  type KeyRecoveryRequestPayload,
  type PairwiseRekeyPayload,
  type SenderKeyDistributionMessage,
  type SenderKeyRecord,
  type Sk1Envelope,
  type TrustRecord,
} from '../types/crypto';
import { verifyIkDhSignatureDual } from './identity';
import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  applyPadding,
  kdfChainKey,
  removePadding,
  sha256Hex,
} from './kdf';
import {
  generateEcdsaKeyPair,
  isValidP256PublicKey,
  signEcdsaDer,
  signEcdsaDerB64,
  verifyEcdsaDer,
  verifyEcdsaDerB64,
} from './p256';
import {
  concatBytes,
  decodeStandardBase64,
  encodeStandardBase64,
  randomBytes,
  randomUint31Positive,
  utf8Decode,
  utf8Encode,
  zeroize,
} from './safeBase64';

export const SK1_PREFIX = 'SK1:';
export const SK2_PREFIX = 'SK2:';

export interface SkEncryptResult {
  payload: string;
  nextState: SenderKeyRecord;
  vaultEntry: EncryptedVaultRecord;
}

export interface SkDecryptResult {
  plaintext: string;
  nextState: SenderKeyRecord;
  vaultEntry: EncryptedVaultRecord;
}

export function isSk1Payload(payload: string): boolean {
  return payload.startsWith(SK1_PREFIX) || payload.startsWith(SK2_PREFIX);
}

export function isSk2Payload(payload: string): boolean {
  return payload.startsWith(SK2_PREFIX);
}

export function senderKeyStateKey(
  groupId: number,
  senderUserId: number,
  senderDeviceNum = 1,
): string {
  return senderDeviceNum > 1
    ? `sk_state_${groupId}_${senderUserId}_d${senderDeviceNum}`
    : `sk_state_${groupId}_${senderUserId}`;
}

export function senderKeyDistCacheKey(
  groupId: number,
  peerUserId: number,
  peerDeviceNum = 1,
): string {
  return peerDeviceNum > 1
    ? `sk_dist_${groupId}_${peerUserId}_d${peerDeviceNum}`
    : `sk_dist_${groupId}_${peerUserId}`;
}

export function cloneSenderKeyRecord(state: SenderKeyRecord): SenderKeyRecord {
  return {
    ...state,
    skippedKeys: { ...state.skippedKeys },
  };
}

/** Generate a fresh Sender Key state for `(groupId, senderUserId, senderDeviceNum)`. */
export async function generateSenderKeyRecord(
  groupId: number,
  senderUserId: number,
  senderDeviceNum = 1,
): Promise<SenderKeyRecord> {
  if (groupId <= 0 || senderUserId <= 0) {
    throw new Error('groupId and senderUserId must be positive integers');
  }
  const devNum = senderDeviceNum > 0 ? senderDeviceNum : 1;
  const [chainKey, sigPair] = [randomBytes(32), await generateEcdsaKeyPair()];
  try {
    return {
      groupId,
      senderUserId,
      senderDeviceNum: devNum,
      chainId: randomUint31Positive(),
      iteration: 0,
      chainKeyB64: encodeStandardBase64(chainKey),
      sigPubB64: sigPair.pubB64,
      sigPrivB64: sigPair.privB64,
      skippedKeys: {},
    };
  } finally {
    zeroize(chainKey);
  }
}

export function buildSkdV2SignedData(
  dist: Pick<
    SenderKeyDistributionMessage,
    'group_id' | 'sender_user_id' | 'sender_device_num' | 'epoch' | 'chain_id' | 'iteration' | 'chain_key_b64' | 'sig_pub_b64'
  >,
): Uint8Array<ArrayBuffer> {
  const devNum = dist.sender_device_num && dist.sender_device_num > 0 ? dist.sender_device_num : 1;
  const epoch = dist.epoch ?? 1;
  return utf8Encode(
    `CC-SKD-v2|${dist.group_id}|${dist.sender_user_id}|${devNum}|${epoch}|${dist.chain_id}|${dist.iteration}|${dist.chain_key_b64}|${dist.sig_pub_b64}`,
  );
}

export function buildSenderKeyDistribution(
  state: SenderKeyRecord,
  epoch = 1,
): SenderKeyDistributionMessage {
  const devNum = state.senderDeviceNum && state.senderDeviceNum > 0 ? state.senderDeviceNum : 1;
  return {
    ver: devNum > 1 ? 2 : 1,
    group_id: state.groupId,
    sender_user_id: state.senderUserId,
    ...(devNum > 1 ? { sender_device_num: devNum, epoch } : {}),
    chain_id: state.chainId,
    iteration: state.iteration,
    chain_key_b64: state.chainKeyB64,
    sig_pub_b64: state.sigPubB64,
  };
}

export function buildSenderKeyDistributionJson(state: SenderKeyRecord, epoch = 1): string {
  return JSON.stringify(buildSenderKeyDistribution(state, epoch));
}

export async function buildSignedSenderKeyDistributionJson(
  state: SenderKeyRecord,
  epoch: number,
  myIkSignPrivB64?: string | null,
): Promise<string> {
  const dist = buildSenderKeyDistribution(state, epoch);
  if (dist.ver === 2 && myIkSignPrivB64) {
    const sig = await signEcdsaDerB64(myIkSignPrivB64, buildSkdV2SignedData(dist));
    dist.ik_sig_b64 = sig;
    dist.sig_b64 = sig;
  }
  return JSON.stringify(dist);
}

export interface ImportSenderKeyOptions {
  /** Expected group_id from authenticated/enveloping distribution record. */
  expectedGroupId?: number;
  /** Expected sender_id from authenticated/enveloping distribution record. */
  expectedSenderId?: number;
  /** Expected sender_device_num from enveloping distribution record. */
  expectedSenderDeviceNum?: number;
  /** Optional sender device IK_sign public key for verifying `CC-SKD-v2` signature if present. */
  senderIkSignPubB64?: string | null;
  /** Current local userId — never import a remote distribution claiming to be the exact same device. */
  myUserId?: number;
  /** Current local deviceNum (defaults to 1). Allows importing sibling device's SenderKey! */
  myDeviceNum?: number;
}

/**
 * Validate and import a remote `SenderKeyDistributionMessage` (v1 or v2) with anti-rewind and
 * cross-sender / cross-group / same-device injection protection.
 * Allows importing own user's sibling device key (`sender_user_id === myUserId && sender_device_num !== myDeviceNum`).
 */
export async function importSenderKeyDistribution(
  distOrJson: SenderKeyDistributionMessage | string,
  existing: SenderKeyRecord | null,
  options?: ImportSenderKeyOptions,
): Promise<SenderKeyRecord | null> {
  let dist: Partial<SenderKeyDistributionMessage>;
  if (typeof distOrJson === 'string') {
    try {
      dist = JSON.parse(distOrJson) as Partial<SenderKeyDistributionMessage>;
    } catch {
      return null;
    }
  } else {
    dist = distOrJson;
  }

  if (
    !dist ||
    (dist.ver !== 1 && dist.ver !== 2) ||
    typeof dist.group_id !== 'number' ||
    !Number.isInteger(dist.group_id) ||
    dist.group_id <= 0 ||
    typeof dist.sender_user_id !== 'number' ||
    !Number.isInteger(dist.sender_user_id) ||
    dist.sender_user_id <= 0 ||
    typeof dist.chain_id !== 'number' ||
    !Number.isInteger(dist.chain_id) ||
    dist.chain_id <= 0 ||
    typeof dist.iteration !== 'number' ||
    !Number.isInteger(dist.iteration) ||
    dist.iteration < 0 ||
    typeof dist.chain_key_b64 !== 'string' ||
    typeof dist.sig_pub_b64 !== 'string'
  ) {
    return null;
  }

  const distDeviceNum =
    typeof dist.sender_device_num === 'number' &&
    Number.isInteger(dist.sender_device_num) &&
    dist.sender_device_num > 0
      ? dist.sender_device_num
      : options?.expectedSenderDeviceNum && options.expectedSenderDeviceNum > 0
        ? options.expectedSenderDeviceNum
        : 1;

  if (
    options?.expectedGroupId != null &&
    options.expectedGroupId > 0 &&
    dist.group_id !== options.expectedGroupId
  ) {
    return null;
  }
  if (
    options?.expectedSenderId != null &&
    options.expectedSenderId > 0 &&
    dist.sender_user_id !== options.expectedSenderId
  ) {
    return null;
  }
  if (
    options?.expectedSenderDeviceNum != null &&
    options.expectedSenderDeviceNum > 0 &&
    distDeviceNum !== options.expectedSenderDeviceNum
  ) {
    return null;
  }
  const myDevNum = options?.myDeviceNum && options.myDeviceNum > 0 ? options.myDeviceNum : 1;
  if (
    options?.myUserId != null &&
    options.myUserId > 0 &&
    dist.sender_user_id === options.myUserId &&
    distDeviceNum === myDevNum
  ) {
    return null;
  }

  const distSig = dist.ik_sig_b64 || dist.sig_b64;
  const requiresSignature = dist.ver === 2 || distDeviceNum > 1;
  if (requiresSignature && (!distSig || !options?.senderIkSignPubB64)) {
    return null;
  }
  if (distSig && options?.senderIkSignPubB64) {
    const sigOk = await verifyEcdsaDerB64(
      options.senderIkSignPubB64,
      buildSkdV2SignedData({
        group_id: dist.group_id,
        sender_user_id: dist.sender_user_id,
        sender_device_num: distDeviceNum,
        epoch: dist.epoch ?? 1,
        chain_id: dist.chain_id,
        iteration: dist.iteration,
        chain_key_b64: dist.chain_key_b64,
        sig_pub_b64: dist.sig_pub_b64,
      }),
      distSig,
    );
    if (!sigOk) return null;
  }

  let chainKeyBytes: Uint8Array<ArrayBuffer>;
  try {
    chainKeyBytes = decodeStandardBase64(dist.chain_key_b64);
  } catch {
    return null;
  }
  if (chainKeyBytes.byteLength !== 32) {
    zeroize(chainKeyBytes);
    return null;
  }
  zeroize(chainKeyBytes);

  if (!(await isValidP256PublicKey(dist.sig_pub_b64, 'ECDSA'))) {
    return null;
  }

  // Never allow remote distribution to overwrite our own sender key.
  if (existing && existing.sigPrivB64 != null) {
    return null;
  }

  // Anti-rewind rule: if same chain_id & sig_pub_b64, reject stale or duplicate iteration.
  if (
    existing &&
    existing.chainId === dist.chain_id &&
    existing.sigPubB64 === dist.sig_pub_b64 &&
    existing.iteration >= dist.iteration
  ) {
    return null;
  }

  return {
    groupId: dist.group_id,
    senderUserId: dist.sender_user_id,
    senderDeviceNum: distDeviceNum,
    chainId: dist.chain_id,
    iteration: dist.iteration,
    chainKeyB64: dist.chain_key_b64,
    sigPubB64: dist.sig_pub_b64,
    sigPrivB64: null,
    skippedKeys:
      existing && existing.chainId === dist.chain_id && existing.sigPubB64 === dist.sig_pub_b64
        ? { ...existing.skippedKeys }
        : {},
  };
}

export function buildSk1AadBytes(
  groupId: number,
  senderUserId: number,
  chainId: number,
  iteration: number,
  ivB64: string,
): Uint8Array<ArrayBuffer> {
  return utf8Encode(`SK1|${groupId}|${senderUserId}|${chainId}|${iteration}|${ivB64}`);
}

export function buildSk2AadBytes(
  groupId: number,
  senderUserId: number,
  senderDeviceNum: number,
  chainId: number,
  iteration: number,
  ivB64: string,
): Uint8Array<ArrayBuffer> {
  return utf8Encode(
    `SK2|${groupId}|${senderUserId}|${senderDeviceNum}|${chainId}|${iteration}|${ivB64}`,
  );
}

/**
 * Parse `SK1:<groupId>:<senderUserId>:<chainId>:<iteration>:<b64>`
 * or `SK2:<groupId>:<senderUserId>:<senderDeviceNum>:<chainId>:<iteration>:<b64>`.
 */
export function parseSk1Envelope(payload: string): Sk1Envelope | null {
  const isV2 = payload.startsWith(SK2_PREFIX);
  const isV1 = !isV2 && payload.startsWith(SK1_PREFIX);
  if (!isV1 && !isV2) return null;

  const prefix: 'SK1:' | 'SK2:' = isV2 ? 'SK2:' : 'SK1:';
  const body = payload.slice(prefix.length);
  const parts = body.split(':');
  if (isV2 ? parts.length !== 6 : parts.length !== 5) return null;

  const parseIntStrict = (raw: string): number => {
    if (!/^\d+$/.test(raw)) return NaN;
    return Number.parseInt(raw, 10);
  };

  const groupId = parseIntStrict(parts[0]);
  const senderUserId = parseIntStrict(parts[1]);
  const senderDeviceNum = isV2 ? parseIntStrict(parts[2]) : 1;
  const chainId = parseIntStrict(isV2 ? parts[3] : parts[2]);
  const iteration = parseIntStrict(isV2 ? parts[4] : parts[3]);
  const payloadB64 = isV2 ? parts[5] : parts[4];

  if (
    !Number.isInteger(groupId) ||
    groupId <= 0 ||
    !Number.isInteger(senderUserId) ||
    senderUserId <= 0 ||
    !Number.isInteger(senderDeviceNum) ||
    senderDeviceNum <= 0 ||
    !Number.isInteger(chainId) ||
    chainId <= 0 ||
    !Number.isInteger(iteration) ||
    iteration < 0 ||
    !payloadB64
  ) {
    return null;
  }

  try {
    const combined = decodeStandardBase64(payloadB64);
    // Minimum: iv(12) + tag(16) + sigLen(2) = 30
    if (combined.byteLength <= 30) return null;

    const view = new DataView(combined.buffer, combined.byteOffset, combined.byteLength);
    const sigLen = view.getUint16(combined.byteLength - 2, false);
    const sigStart = combined.byteLength - 2 - sigLen;
    if (sigLen <= 0 || sigStart <= CRYPTO_CONSTANTS.GCM_IV_LENGTH + 16) {
      return null;
    }

    const iv = new Uint8Array(CRYPTO_CONSTANTS.GCM_IV_LENGTH);
    iv.set(combined.subarray(0, CRYPTO_CONSTANTS.GCM_IV_LENGTH));

    const gcmLen = sigStart - CRYPTO_CONSTANTS.GCM_IV_LENGTH;
    const gcmCiphertextWithTag = new Uint8Array(gcmLen);
    gcmCiphertextWithTag.set(combined.subarray(CRYPTO_CONSTANTS.GCM_IV_LENGTH, sigStart));

    const ecdsaSigDer = new Uint8Array(sigLen);
    ecdsaSigDer.set(combined.subarray(sigStart, combined.byteLength - 2));

    const ivB64 = encodeStandardBase64(iv);
    const aadBytes = isV2
      ? buildSk2AadBytes(groupId, senderUserId, senderDeviceNum, chainId, iteration, ivB64)
      : buildSk1AadBytes(groupId, senderUserId, chainId, iteration, ivB64);

    return {
      prefix,
      groupId,
      senderUserId,
      senderDeviceNum,
      chainId,
      iteration,
      payloadB64,
      iv,
      gcmCiphertextWithTag,
      ecdsaSigDer,
      aadBytes,
      raw: payload,
    };
  } catch {
    return null;
  }
}

function storeSkippedSenderKey(
  skippedKeys: Record<string, string>,
  mapKey: string,
  messageKeyB64: string,
): void {
  if (mapKey in skippedKeys) {
    delete skippedKeys[mapKey];
  }
  skippedKeys[mapKey] = messageKeyB64;
  const keys = Object.keys(skippedKeys);
  while (keys.length > CRYPTO_CONSTANTS.MAX_SKIPPED_KEYS) {
    const oldest = keys.shift();
    if (oldest !== undefined) {
      delete skippedKeys[oldest];
    }
  }
}

/**
 * Encrypt a group message into an `SK1:` envelope without mutating `state`.
 */
export async function encryptSk1Message(
  state: SenderKeyRecord,
  plaintext: string,
  nowMs: number = Date.now(),
): Promise<SkEncryptResult> {
  if (!state.sigPrivB64) {
    throw new Error('Cannot encrypt with a remote peer Sender Key (missing signing private key)');
  }

  const nextState = cloneSenderKeyRecord(state);
  const chainKey = decodeStandardBase64(nextState.chainKeyB64);
  let nextChainKey: Uint8Array<ArrayBuffer> | null = null;
  let messageKey: Uint8Array<ArrayBuffer> | null = null;
  let paddedPlain: Uint8Array<ArrayBuffer> | null = null;

  try {
    const step = await kdfChainKey(chainKey);
    nextChainKey = step.nextChainKey;
    messageKey = step.messageKey;

    const iv = randomBytes(CRYPTO_CONSTANTS.GCM_IV_LENGTH);
    const ivB64 = encodeStandardBase64(iv);
    const devNum =
      nextState.senderDeviceNum && nextState.senderDeviceNum > 0 ? nextState.senderDeviceNum : 1;
    const isV2 = devNum > 1;
    const aadBytes = isV2
      ? buildSk2AadBytes(
          nextState.groupId,
          nextState.senderUserId,
          devNum,
          nextState.chainId,
          nextState.iteration,
          ivB64,
        )
      : buildSk1AadBytes(
          nextState.groupId,
          nextState.senderUserId,
          nextState.chainId,
          nextState.iteration,
          ivB64,
        );
    paddedPlain = applyPadding(utf8Encode(plaintext));

    const { ciphertextWithTag } = await aesGcmEncrypt(messageKey, paddedPlain, aadBytes, iv);
    const ecdsaSig = await signEcdsaDer(nextState.sigPrivB64!, concatBytes(aadBytes, ciphertextWithTag));
    if (ecdsaSig.byteLength < 1 || ecdsaSig.byteLength > 0xffff) {
      throw new Error(`Invalid ECDSA DER signature length: ${ecdsaSig.byteLength}`);
    }
    const sigLen2B = new Uint8Array(2);
    new DataView(sigLen2B.buffer).setUint16(0, ecdsaSig.byteLength, false);

    const combined = concatBytes(iv, ciphertextWithTag, ecdsaSig, sigLen2B);
    const payload = isV2
      ? `${SK2_PREFIX}${nextState.groupId}:${nextState.senderUserId}:${devNum}:${nextState.chainId}:${nextState.iteration}:${encodeStandardBase64(combined)}`
      : `${SK1_PREFIX}${nextState.groupId}:${nextState.senderUserId}:${nextState.chainId}:${nextState.iteration}:${encodeStandardBase64(combined)}`;

    nextState.chainKeyB64 = encodeStandardBase64(nextChainKey);
    nextState.iteration += 1;

    const vaultEntry: EncryptedVaultRecord = {
      ciphertextHash: await sha256Hex(payload),
      sessionId: `sk_${nextState.groupId}`,
      plaintext,
      createdAt: nowMs,
    };

    return { payload, nextState, vaultEntry };
  } finally {
    zeroize(chainKey, nextChainKey, messageKey, paddedPlain);
  }
}

/**
 * Decrypt a group `SK1:` envelope without mutating `state`.
 * Verifies ECDSA DER signature BEFORE advancing the symmetric chain key.
 */
export async function decryptSk1Message(
  state: SenderKeyRecord,
  skPayload: string,
  nowMs: number = Date.now(),
): Promise<SkDecryptResult | null> {
  const env = parseSk1Envelope(skPayload);
  if (!env) return null;
  const stateDevNum = state.senderDeviceNum && state.senderDeviceNum > 0 ? state.senderDeviceNum : 1;
  if (
    env.groupId !== state.groupId ||
    env.senderUserId !== state.senderUserId ||
    env.senderDeviceNum !== stateDevNum ||
    env.chainId !== state.chainId
  ) {
    return null;
  }

  // Verify ECDSA signature strictly BEFORE touching chain state.
  const sigInput = concatBytes(env.aadBytes, env.gcmCiphertextWithTag);
  const sigValid = await verifyEcdsaDer(state.sigPubB64, sigInput, env.ecdsaSigDer);
  if (!sigValid) {
    return null;
  }

  const working = cloneSenderKeyRecord(state);
  const skippedMapKey = `${env.chainId}#${env.iteration}`;
  let messageKey: Uint8Array<ArrayBuffer> | null = null;
  let paddedPlain: Uint8Array<ArrayBuffer> | null = null;

  try {
    const skippedB64 = working.skippedKeys[skippedMapKey];
    if (skippedB64) {
      delete working.skippedKeys[skippedMapKey];
      messageKey = decodeStandardBase64(skippedB64);
    } else {
      if (
        env.iteration < working.iteration ||
        env.iteration - working.iteration > CRYPTO_CONSTANTS.MAX_SKIPPED_KEYS
      ) {
        return null;
      }

      let ck = decodeStandardBase64(working.chainKeyB64);
      try {
        while (working.iteration < env.iteration) {
          const skipStep = await kdfChainKey(ck);
          storeSkippedSenderKey(
            working.skippedKeys,
            `${env.chainId}#${working.iteration}`,
            encodeStandardBase64(skipStep.messageKey),
          );
          zeroize(skipStep.messageKey, ck);
          ck = skipStep.nextChainKey;
          working.iteration += 1;
        }
        const msgStep = await kdfChainKey(ck);
        working.chainKeyB64 = encodeStandardBase64(msgStep.nextChainKey);
        working.iteration += 1;
        zeroize(msgStep.nextChainKey);
        messageKey = msgStep.messageKey;
      } finally {
        zeroize(ck);
      }
    }

    paddedPlain = await aesGcmDecrypt(
      messageKey,
      env.iv,
      env.gcmCiphertextWithTag,
      env.aadBytes,
    );
    const plaintext = utf8Decode(removePadding(paddedPlain));

    const vaultEntry: EncryptedVaultRecord = {
      ciphertextHash: await sha256Hex(skPayload),
      sessionId: `sk_${working.groupId}`,
      plaintext,
      createdAt: nowMs,
    };

    return { plaintext, nextState: working, vaultEntry };
  } catch {
    return null;
  } finally {
    zeroize(messageKey, paddedPlain);
  }
}

/**
 * Mandatory Sender Key rotation trigger (SPEC-CRYPTO.md §5.3).
 */
export function shouldRotateSenderKey(
  prevMemberIds: number[],
  currentMemberIds: number[],
  prevEpoch: number,
  currentEpoch: number,
): boolean {
  const prevSet = new Set(prevMemberIds);
  const currentSet = new Set(currentMemberIds);
  let membersRemoved = false;
  if (prevSet.size > 0) {
    for (const id of prevSet) {
      if (!currentSet.has(id)) {
        membersRemoved = true;
        break;
      }
    }
  }
  const epochIncreasedWithLoss =
    prevEpoch !== -1 &&
    currentEpoch > prevEpoch &&
    (membersRemoved || currentSet.size < prevSet.size);
  return membersRemoved || epochIncreasedWithLoss;
}

/** Canonical signed data for `CC-KREQ-v1` key recovery requests (SPEC-CRYPTO.md §5.4). */
export function buildRecoveryCanonicalData(
  payload: Omit<KeyRecoveryRequestPayload, 'sigB64'>,
): Uint8Array<ArrayBuffer> {
  const resetBit = payload.resetPairwise ? 1 : 0;
  return utf8Encode(
    `CC-KREQ-v1|${payload.type}|${payload.groupId}|${payload.requesterId}|${payload.failedChainId}|${resetBit}|${payload.timestamp}`,
  );
}

/** Create a signed `sender_key_request` or `pairwise_rekey_request` notice (camelCase JSON). */
export async function createSignedKeyRecoveryRequest(params: {
  type: 'sender_key_request' | 'pairwise_rekey_request';
  groupId: number;
  requesterId: number;
  failedChainId: number;
  resetPairwise: boolean;
  myIdentity: IdentityKeyPair;
  timestamp?: number;
}): Promise<KeyRecoveryRequestPayload> {
  const base: Omit<KeyRecoveryRequestPayload, 'sigB64'> = {
    type: params.type,
    groupId: params.groupId,
    requesterId: params.requesterId,
    failedChainId: params.failedChainId,
    resetPairwise: params.resetPairwise,
    timestamp: params.timestamp ?? Date.now(),
  };
  const sigB64 = await signEcdsaDerB64(
    params.myIdentity.ikSignPrivB64,
    buildRecoveryCanonicalData(base),
  );
  return { ...base, sigB64 };
}

export interface VerifyRecoveryOptions {
  /** Expected `dist_type` from the distribution record (`sender_key_request` | `pairwise_rekey_request`). */
  expectedType?: 'sender_key_request' | 'pairwise_rekey_request';
  /** Current timestamp in ms for replay freshness check (24h past, 5m future). */
  nowMs?: number;
  /** Last accepted timestamp for monotonic watermark rejection. */
  lastSeenTimestamp?: number | null;
}

/** Verify a received `KeyRecoveryRequestPayload` against the peer's pinned `TrustRecord`. */
export async function verifyKeyRecoveryRequest(
  payload: KeyRecoveryRequestPayload,
  expectedSenderId: number,
  expectedGroupId: number,
  peerTrust: TrustRecord | null,
  options?: VerifyRecoveryOptions,
): Promise<boolean> {
  if (!payload || !peerTrust) return false;
  if (peerTrust.trustState === 'KEY_CHANGED') return false;
  if (payload.requesterId !== expectedSenderId) return false;
  if (expectedGroupId > 0 && payload.groupId !== expectedGroupId) return false;
  if (payload.type !== 'sender_key_request' && payload.type !== 'pairwise_rekey_request') {
    return false;
  }
  if (options?.expectedType && payload.type !== options.expectedType) {
    return false;
  }
  if (typeof payload.timestamp !== 'number' || !Number.isFinite(payload.timestamp) || payload.timestamp <= 0) {
    return false;
  }
  const nowMs = options?.nowMs ?? Date.now();
  if (
    nowMs - payload.timestamp > CRYPTO_CONSTANTS.RECOVERY_MAX_AGE_MS ||
    payload.timestamp - nowMs > CRYPTO_CONSTANTS.RECOVERY_MAX_FUTURE_SKEW_MS
  ) {
    return false;
  }
  if (
    options?.lastSeenTimestamp != null &&
    Number.isFinite(options.lastSeenTimestamp) &&
    payload.timestamp <= options.lastSeenTimestamp
  ) {
    return false;
  }
  return verifyEcdsaDerB64(
    peerTrust.ikSignPubB64,
    buildRecoveryCanonicalData(payload),
    payload.sigB64,
  );
}

/** Build an `identity_changed` notice (camelCase JSON per Gson contract). */
export function createIdentityChangedNotice(
  userId: number,
  newIdentity: IdentityKeyPair,
  timestamp: number = Date.now(),
): IdentityChangedNotice {
  return {
    type: 'identity_changed',
    userId,
    ikSignPubB64: newIdentity.ikSignPubB64,
    ikDhPubB64: newIdentity.ikDhPubB64,
    ikDhSigB64: newIdentity.ikDhSigB64,
    ...(newIdentity.ikDhSigV2B64 ? { ikDhSigV2B64: newIdentity.ikDhSigV2B64 } : {}),
    timestamp,
  };
}

export interface VerifyIdentityNoticeOptions {
  /** Current timestamp in ms for freshness check (24h past, 5m future). */
  nowMs?: number;
  /** Last accepted `identity_changed` timestamp for monotonic replay rejection. */
  lastSeenTimestamp?: number | null;
}

/** Verify an `identity_changed` notice (`userId === sender_id`, valid v2/v1 `IK_dh` sig, freshness). */
export async function verifyIdentityChangedNotice(
  notice: IdentityChangedNotice,
  expectedSenderId: number,
  options?: VerifyIdentityNoticeOptions,
): Promise<boolean> {
  if (!notice || notice.type !== 'identity_changed') return false;
  if (notice.userId !== expectedSenderId) return false;
  if (typeof notice.timestamp !== 'number' || !Number.isFinite(notice.timestamp) || notice.timestamp <= 0) {
    return false;
  }
  if (options?.nowMs != null) {
    if (
      options.nowMs - notice.timestamp > CRYPTO_CONSTANTS.RECOVERY_MAX_AGE_MS ||
      notice.timestamp - options.nowMs > CRYPTO_CONSTANTS.RECOVERY_MAX_FUTURE_SKEW_MS
    ) {
      return false;
    }
  }
  if (
    options?.lastSeenTimestamp != null &&
    Number.isFinite(options.lastSeenTimestamp) &&
    notice.timestamp <= options.lastSeenTimestamp
  ) {
    return false;
  }
  const [validSign, validDh] = await Promise.all([
    isValidP256PublicKey(notice.ikSignPubB64, 'ECDSA'),
    isValidP256PublicKey(notice.ikDhPubB64, 'ECDH'),
  ]);
  if (!validSign || !validDh) return false;
  return verifyIkDhSignatureDual(
    expectedSenderId,
    notice.ikSignPubB64,
    notice.ikDhPubB64,
    notice.ikDhSigB64,
    notice.ikDhSigV2B64,
  );
}

/** Build a `pairwise_rekey` control JSON payload (to be DR1-encrypted). */
export function createPairwiseRekeyPayload(
  uid: number,
  ts: number = Date.now(),
): PairwiseRekeyPayload {
  return {
    type: 'pairwise_rekey',
    uid,
    ts,
  };
}
