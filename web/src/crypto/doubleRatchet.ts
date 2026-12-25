/**
 * Double Ratchet (`DR1:`) state machine, header serialization, skipped message keys (FIFO max 64),
 * AAD construction, and `FileMetadataV2` helpers.
 * Strictly aligned with Android `DoubleRatchetHelper.kt` and `SPEC-CRYPTO.md` §4.
 */

import {
  CRYPTO_CONSTANTS,
  type DoubleRatchetState,
  type Dr1Envelope,
  type EncryptedVaultRecord,
  type FileMetadataV2,
  type RatchetHeader,
  type X3dhInitHeader,
} from '../types/crypto';
import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  applyPadding,
  deriveLegacyDrInit,
  kdfChainKey,
  kdfRootKey,
  removePadding,
  sha256Hex,
} from './kdf';
import { computeRawSharedSecret, generateEcdhKeyPair } from './p256';
import {
  concatBytes,
  decodeStandardBase64,
  decodeUrlSafeBase64,
  encodeStandardBase64,
  encodeUrlSafeBase64,
  randomHex,
  utf8Decode,
  utf8Encode,
  zeroize,
} from './safeBase64';
import { parseX3dhInitHeader } from './x3dh';

export const DR1_PREFIX = 'DR1:';

export interface DrEncryptResult {
  payload: string;
  nextState: DoubleRatchetState;
  vaultEntry: EncryptedVaultRecord;
}

export interface DrDecryptResult {
  plaintext: string;
  nextState: DoubleRatchetState;
  vaultEntry: EncryptedVaultRecord;
}

export function isDr1Payload(payload: string): boolean {
  return payload.startsWith(DR1_PREFIX);
}

/** Storage key hash for session alias (`SHA-256(alias).hex()`). */
export async function sessionAliasHash(sessionAliasKey: string): Promise<string> {
  return sha256Hex(sessionAliasKey);
}

/** Canonical Double Ratchet pairwise session alias (`pw_<uid>` for dev 1, `pw_<uid>_d<dev>` for dev > 1). */
export function pairwiseSessionAlias(peerUserId: number, peerDeviceNum = 1): string {
  return peerDeviceNum > 1 ? `pw_${peerUserId}_d${peerDeviceNum}` : `pw_${peerUserId}`;
}

/** Canonical alternate/backup Double Ratchet session alias for ring buffer slots. */
export function pairwiseAltSessionAlias(
  peerUserId: number,
  peerDeviceNum = 1,
  slot?: number,
): string {
  const base = peerDeviceNum > 1 ? `pw_rx_${peerUserId}_d${peerDeviceNum}` : `pw_rx_${peerUserId}`;
  return slot !== undefined ? `${base}_${slot}` : base;
}

export function cloneDrState(state: DoubleRatchetState): DoubleRatchetState {
  return {
    ...state,
    skippedKeys: { ...state.skippedKeys },
  };
}

/** Validate structural integrity of a persisted Double Ratchet session state. */
export function isValidDrState(state: DoubleRatchetState | null | undefined): state is DoubleRatchetState {
  if (!state || typeof state !== 'object') return false;
  if (typeof state.sessionId !== 'string' || state.sessionId.length === 0) return false;
  if (typeof state.rootKeyB64 !== 'string' || state.rootKeyB64.length === 0) return false;
  if (typeof state.dhSendPrivB64 !== 'string' || state.dhSendPrivB64.length === 0) return false;
  if (typeof state.dhSendPubB64 !== 'string' || state.dhSendPubB64.length === 0) return false;
  if (typeof state.dhRecvPubB64 !== 'string') return false;
  if (
    !Number.isInteger(state.ns) ||
    state.ns < 0 ||
    !Number.isInteger(state.nr) ||
    state.nr < 0 ||
    !Number.isInteger(state.pn) ||
    state.pn < 0
  ) {
    return false;
  }
  if (!state.skippedKeys || typeof state.skippedKeys !== 'object' || Array.isArray(state.skippedKeys)) {
    return false;
  }
  try {
    if (decodeStandardBase64(state.rootKeyB64).byteLength !== 32) return false;
    if (state.sendChainKeyB64 !== null) {
      if (typeof state.sendChainKeyB64 !== 'string') return false;
      if (decodeStandardBase64(state.sendChainKeyB64).byteLength !== 32) return false;
    }
    if (state.recvChainKeyB64 !== null) {
      if (typeof state.recvChainKeyB64 !== 'string') return false;
      if (decodeStandardBase64(state.recvChainKeyB64).byteLength !== 32) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Parse a `DR1:<base64url_nopad(headerBytes)>:<base64_std(iv12 || ctWithTag)>` envelope.
 * Preserves the exact decoded UTF-8 `headerBytes` for AAD verification (never re-serialize!).
 */
export function parseDr1Envelope(payload: string): Dr1Envelope | null {
  if (!payload.startsWith(DR1_PREFIX)) return null;
  const body = payload.slice(DR1_PREFIX.length);
  const sep = body.indexOf(':');
  if (sep <= 0 || sep === body.length - 1) return null;

  const headerB64Url = body.slice(0, sep);
  const ciphertextB64 = body.slice(sep + 1);
  if (ciphertextB64.includes(':')) return null;

  try {
    const headerBytes = decodeUrlSafeBase64(headerB64Url);
    const headerJson = utf8Decode(headerBytes);
    const parsed = JSON.parse(headerJson) as Partial<RatchetHeader>;
    if (
      typeof parsed.sid !== 'string' ||
      parsed.sid.length === 0 ||
      typeof parsed.dh !== 'string' ||
      parsed.dh.length === 0 ||
      typeof parsed.n !== 'number' ||
      !Number.isInteger(parsed.n) ||
      parsed.n < 0 ||
      typeof parsed.pn !== 'number' ||
      !Number.isInteger(parsed.pn) ||
      parsed.pn < 0
    ) {
      return null;
    }

    const header: RatchetHeader = {
      sid: parsed.sid,
      dh: parsed.dh,
      n: parsed.n,
      pn: parsed.pn,
      ...(typeof parsed.x3dh === 'string' ? { x3dh: parsed.x3dh } : {}),
    };

    const combined = decodeStandardBase64(ciphertextB64);
    if (combined.byteLength < CRYPTO_CONSTANTS.GCM_IV_LENGTH + 16) {
      return null;
    }
    const iv = new Uint8Array(CRYPTO_CONSTANTS.GCM_IV_LENGTH);
    iv.set(combined.subarray(0, CRYPTO_CONSTANTS.GCM_IV_LENGTH));
    const ctLen = combined.byteLength - CRYPTO_CONSTANTS.GCM_IV_LENGTH;
    const ciphertextWithTag = new Uint8Array(ctLen);
    ciphertextWithTag.set(combined.subarray(CRYPTO_CONSTANTS.GCM_IV_LENGTH));

    return {
      prefix: 'DR1:',
      headerB64Url,
      ciphertextB64,
      header,
      headerBytes,
      iv,
      ciphertextWithTag,
      raw: payload,
    };
  } catch {
    return null;
  }
}

export function extractX3dhInitHeader(drPayload: string): X3dhInitHeader | null {
  const env = parseDr1Envelope(drPayload);
  if (!env?.header.x3dh) return null;
  return parseX3dhInitHeader(env.header.x3dh);
}

export function extractDr1SessionId(drPayload: string): string | null {
  const env = parseDr1Envelope(drPayload);
  return env?.header.sid ?? null;
}

/** Build AAD: `headerBytes` for legacy sessions, `headerBytes || AD` for X3DH sessions. */
export function buildDrAad(
  headerBytes: Uint8Array,
  adB64?: string | null,
): Uint8Array<ArrayBuffer> {
  if (!adB64 || adB64.trim().length === 0) {
    return concatBytes(headerBytes);
  }
  const adBytes = decodeStandardBase64(adB64);
  return concatBytes(headerBytes, adBytes);
}

/** Legacy Double Ratchet session initialization (`DoubleRatchetHelper.initSession`). */
export async function initLegacyDrSession(params: {
  sharedSecret: Uint8Array;
  myDhPrivB64: string;
  myDhPubB64: string;
  peerDhPubB64: string;
  isInitiator: boolean;
  nowMs?: number;
}): Promise<DoubleRatchetState> {
  const { sharedSecret, myDhPrivB64, myDhPubB64, peerDhPubB64, isInitiator, nowMs = Date.now() } =
    params;
  const init = await deriveLegacyDrInit(sharedSecret, myDhPubB64, peerDhPubB64);
  try {
    if (isInitiator) {
      const dhOut = await computeRawSharedSecret(myDhPrivB64, peerDhPubB64);
      try {
        const { rootKey, chainKey } = await kdfRootKey(init.rootKey, dhOut);
        try {
          return {
            sessionId: init.sessionId,
            rootKeyB64: encodeStandardBase64(rootKey),
            sendChainKeyB64: encodeStandardBase64(chainKey),
            recvChainKeyB64: encodeStandardBase64(init.chainKey),
            dhSendPrivB64: myDhPrivB64,
            dhSendPubB64: myDhPubB64,
            dhRecvPubB64: peerDhPubB64,
            ns: 0,
            nr: 0,
            pn: 0,
            skippedKeys: {},
            adB64: null,
            pendingX3dhInitJson: null,
            initTimestamp: nowMs,
          };
        } finally {
          zeroize(rootKey, chainKey);
        }
      } finally {
        zeroize(dhOut);
      }
    }
    return {
      sessionId: init.sessionId,
      rootKeyB64: encodeStandardBase64(init.rootKey),
      sendChainKeyB64: encodeStandardBase64(init.chainKey),
      recvChainKeyB64: null,
      dhSendPrivB64: myDhPrivB64,
      dhSendPubB64: myDhPubB64,
      dhRecvPubB64: peerDhPubB64,
      ns: 0,
      nr: 0,
      pn: 0,
      skippedKeys: {},
      adB64: null,
      pendingX3dhInitJson: null,
      initTimestamp: nowMs,
    };
  } finally {
    zeroize(init.rootKey, init.chainKey);
  }
}

function storeSkippedKey(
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

async function skipMessageKeys(working: DoubleRatchetState, until: number): Promise<void> {
  if (!working.recvChainKeyB64) return;
  if (until < working.nr) return;
  if (working.nr + CRYPTO_CONSTANTS.MAX_SKIPPED_KEYS < until) {
    throw new Error(
      `Too many skipped Double Ratchet messages (${until - working.nr} > ${CRYPTO_CONSTANTS.MAX_SKIPPED_KEYS})`,
    );
  }

  let ck = decodeStandardBase64(working.recvChainKeyB64);
  try {
    while (working.nr < until) {
      const step = await kdfChainKey(ck);
      const mapKey = `${working.dhRecvPubB64}#${working.nr}`;
      storeSkippedKey(working.skippedKeys, mapKey, encodeStandardBase64(step.messageKey));
      zeroize(step.messageKey, ck);
      ck = step.nextChainKey;
      working.nr += 1;
    }
    working.recvChainKeyB64 = encodeStandardBase64(ck);
  } finally {
    zeroize(ck);
  }
}

async function performDhRatchet(working: DoubleRatchetState, remoteDhPubB64: string): Promise<void> {
  working.pn = working.ns;
  working.ns = 0;
  working.nr = 0;
  working.dhRecvPubB64 = remoteDhPubB64;

  const oldRoot = decodeStandardBase64(working.rootKeyB64);
  let dhRecv: Uint8Array<ArrayBuffer> | null = null;
  let rk1: Uint8Array<ArrayBuffer> | null = null;
  let recvCk: Uint8Array<ArrayBuffer> | null = null;
  let dhSend: Uint8Array<ArrayBuffer> | null = null;
  let rk2: Uint8Array<ArrayBuffer> | null = null;
  let sendCk: Uint8Array<ArrayBuffer> | null = null;

  try {
    dhRecv = await computeRawSharedSecret(working.dhSendPrivB64, remoteDhPubB64);
    const step1 = await kdfRootKey(oldRoot, dhRecv);
    rk1 = step1.rootKey;
    recvCk = step1.chainKey;

    const newSendPair = await generateEcdhKeyPair();
    working.dhSendPrivB64 = newSendPair.privB64;
    working.dhSendPubB64 = newSendPair.pubB64;

    dhSend = await computeRawSharedSecret(working.dhSendPrivB64, remoteDhPubB64);
    const step2 = await kdfRootKey(rk1, dhSend);
    rk2 = step2.rootKey;
    sendCk = step2.chainKey;

    working.rootKeyB64 = encodeStandardBase64(rk2);
    working.recvChainKeyB64 = encodeStandardBase64(recvCk);
    working.sendChainKeyB64 = encodeStandardBase64(sendCk);
  } finally {
    zeroize(oldRoot, dhRecv, rk1, recvCk, dhSend, rk2, sendCk);
  }
}

/**
 * Encrypt a plaintext UTF-8 string into a `DR1:` envelope without mutating `state`.
 * Commit `result.nextState` and `result.vaultEntry` only after this resolves.
 */
export async function encryptDrMessage(
  state: DoubleRatchetState,
  plaintext: string,
  nowMs: number = Date.now(),
): Promise<DrEncryptResult> {
  if (!state.sendChainKeyB64) {
    throw new Error('Double Ratchet session has no active send chain key');
  }

  const nextState = cloneDrState(state);
  const sendCk = decodeStandardBase64(state.sendChainKeyB64);
  let nextSendCk: Uint8Array<ArrayBuffer> | null = null;
  let messageKey: Uint8Array<ArrayBuffer> | null = null;
  let paddedPlain: Uint8Array<ArrayBuffer> | null = null;

  try {
    const step = await kdfChainKey(sendCk);
    nextSendCk = step.nextChainKey;
    messageKey = step.messageKey;

    const includeX3dh = nextState.ns === 0 || nextState.pendingX3dhInitJson != null;
    const header: RatchetHeader = {
      sid: nextState.sessionId,
      dh: nextState.dhSendPubB64,
      n: nextState.ns,
      pn: nextState.pn,
      ...(includeX3dh && nextState.pendingX3dhInitJson
        ? { x3dh: nextState.pendingX3dhInitJson }
        : {}),
    };
    const headerBytes = utf8Encode(JSON.stringify(header));
    const aadBytes = buildDrAad(headerBytes, nextState.adB64);
    paddedPlain = applyPadding(utf8Encode(plaintext));

    const { iv, ciphertextWithTag } = await aesGcmEncrypt(messageKey, paddedPlain, aadBytes);
    const payload = `${DR1_PREFIX}${encodeUrlSafeBase64(headerBytes)}:${encodeStandardBase64(
      concatBytes(iv, ciphertextWithTag),
    )}`;

    nextState.sendChainKeyB64 = encodeStandardBase64(nextSendCk);
    nextState.ns += 1;

    const ciphertextHash = await sha256Hex(payload);
    const vaultEntry: EncryptedVaultRecord = {
      ciphertextHash,
      sessionId: nextState.sessionId,
      plaintext,
      createdAt: nowMs,
    };

    return { payload, nextState, vaultEntry };
  } finally {
    zeroize(sendCk, nextSendCk, messageKey, paddedPlain);
  }
}

/**
 * Decrypt a `DR1:` envelope without mutating `state`.
 * Returns `null` on session mismatch, excessive skip, malformed envelope, or GCM tag failure.
 */
export async function decryptDrMessage(
  state: DoubleRatchetState,
  drPayload: string,
  nowMs: number = Date.now(),
): Promise<DrDecryptResult | null> {
  const envelope = parseDr1Envelope(drPayload);
  if (!envelope) return null;
  if (envelope.header.sid !== state.sessionId) return null;

  const working = cloneDrState(state);
  const { header, headerBytes, iv, ciphertextWithTag } = envelope;
  const skippedMapKey = `${header.dh}#${header.n}`;

  let messageKey: Uint8Array<ArrayBuffer> | null = null;
  let paddedPlain: Uint8Array<ArrayBuffer> | null = null;

  try {
    const skippedB64 = working.skippedKeys[skippedMapKey];
    if (skippedB64) {
      delete working.skippedKeys[skippedMapKey];
      messageKey = decodeStandardBase64(skippedB64);
    } else {
      if (header.dh === working.dhRecvPubB64 && header.n < working.nr) {
        return null;
      }
      if (header.dh !== working.dhRecvPubB64) {
        await skipMessageKeys(working, header.pn);
        await performDhRatchet(working, header.dh);
      }
      await skipMessageKeys(working, header.n);

      if (!working.recvChainKeyB64) {
        return null;
      }
      const recvCk = decodeStandardBase64(working.recvChainKeyB64);
      try {
        const step = await kdfChainKey(recvCk);
        working.recvChainKeyB64 = encodeStandardBase64(step.nextChainKey);
        working.nr += 1;
        zeroize(step.nextChainKey);
        messageKey = step.messageKey;
      } finally {
        zeroize(recvCk);
      }
    }

    const aadBytes = buildDrAad(headerBytes, working.adB64);
    paddedPlain = await aesGcmDecrypt(messageKey, iv, ciphertextWithTag, aadBytes);
    const plaintext = utf8Decode(removePadding(paddedPlain));

    // Initiator clears pending X3DH header upon first successful inbound decrypt.
    working.pendingX3dhInitJson = null;

    const ciphertextHash = await sha256Hex(drPayload);
    const vaultEntry: EncryptedVaultRecord = {
      ciphertextHash,
      sessionId: working.sessionId,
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
 * Create a v2 attachment metadata envelope.
 * Always emits a non-empty 16-byte random `file_iv` hex for Android compatibility checks.
 * Note: HTTP multipart `message_type` sent to `send_file` MUST always be `"file"`.
 */
export function createFileMetadataV2(params: {
  name: string;
  mime: string;
  size: number;
  msgType: 'image' | 'audio' | 'file';
  duration?: number | null;
  caption?: string | null;
  fileKeyHex?: string | null;
  fileIvHex?: string | null;
}): FileMetadataV2 {
  const meta: FileMetadataV2 = {
    name: params.name,
    mime: params.mime,
    size: params.size,
    file_key: params.fileKeyHex && params.fileKeyHex.trim().length > 0 ? params.fileKeyHex.toLowerCase() : randomHex(32),
    file_iv: params.fileIvHex && params.fileIvHex.trim().length > 0 ? params.fileIvHex.toLowerCase() : randomHex(16),
    msg_type: params.msgType,
  };
  if (params.duration != null) {
    meta.duration = params.duration;
  }
  if (params.caption != null && params.caption.length > 0) {
    meta.caption = params.caption;
  }
  return meta;
}

export function parseFileMetadataV2(json: string): FileMetadataV2 | null {
  try {
    const raw = JSON.parse(json) as Partial<FileMetadataV2>;
    if (
      typeof raw.name !== 'string' ||
      typeof raw.mime !== 'string' ||
      typeof raw.size !== 'number' ||
      !Number.isFinite(raw.size)
    ) {
      return null;
    }
    const msgType =
      raw.msg_type === 'image' || raw.msg_type === 'audio' || raw.msg_type === 'file'
        ? raw.msg_type
        : 'file';
    return {
      name: raw.name,
      mime: raw.mime,
      size: raw.size,
      duration: typeof raw.duration === 'number' ? raw.duration : null,
      caption: typeof raw.caption === 'string' ? raw.caption : null,
      file_key: typeof raw.file_key === 'string' ? raw.file_key : null,
      file_iv: typeof raw.file_iv === 'string' ? raw.file_iv : null,
      msg_type: msgType,
    };
  } catch {
    return null;
  }
}

export async function encryptFileMetadataV2(
  state: DoubleRatchetState,
  metadata: FileMetadataV2,
  nowMs: number = Date.now(),
): Promise<DrEncryptResult> {
  return encryptDrMessage(state, JSON.stringify(metadata), nowMs);
}
