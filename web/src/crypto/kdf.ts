/**
 * Hashing, HKDF-SHA256, Double Ratchet root/chain KDFs, PAD1 padding,
 * GCM1 AES-256-GCM string/binary helpers, and legacy AES-256-CBC decryption.
 */

import { CRYPTO_CONSTANTS, type DerivedAesKeyIv } from '../types/crypto';
import { computeRawSharedSecret, getSubtle } from './p256';
import {
  bytesToHex,
  concatBytes,
  decodeStandardBase64,
  decodeStandardLenientWhitespace,
  encodeStandardBase64,
  hexToBytes,
  randomBytes,
  toBufferSource,
  utf8Decode,
  utf8Encode,
  zeroize,
} from './safeBase64';

const GCM_PREFIX = 'GCM1:';
const GCM_PREFIX_BYTES = utf8Encode(GCM_PREFIX);
const PAD_MAGIC_BYTES = utf8Encode(CRYPTO_CONSTANTS.PAD_MAGIC);
const ZK_SALT_BYTES = utf8Encode('CryptionChat-ZK-Salt-v2');
const ZK_INFO_BYTES = utf8Encode('CryptionChat-ZK-Key-v2');
const DR_RK_INFO_BYTES = utf8Encode('CryptionChat-DR-RK-v1');
const DR_INIT_INFO_BYTES = utf8Encode('CryptionChat-DR-Init-v1');
const CTR2_INFO_BYTES = utf8Encode('CryptionChat-CTR2-v1');
const CK_MSG_BYTE = new Uint8Array([0x01]);
const CK_NEXT_BYTE = new Uint8Array([0x02]);

export async function sha256(data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const digest = await getSubtle().digest('SHA-256', toBufferSource(data));
  return new Uint8Array(digest);
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === 'string' ? utf8Encode(data) : data;
  return bytesToHex(await sha256(bytes));
}

export async function sha512(data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const digest = await getSubtle().digest('SHA-512', toBufferSource(data));
  return new Uint8Array(digest);
}

export async function hmacSha256(
  keyBytes: Uint8Array,
  data: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const subtle = getSubtle();
  const key = await subtle.importKey(
    'raw',
    toBufferSource(keyBytes),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await subtle.sign('HMAC', key, toBufferSource(data));
  return new Uint8Array(sig);
}

/**
 * RFC 5869 HKDF-SHA256 Extract + Expand matching Android `EcdhHelper.hkdfSha256`.
 * Empty salt defaults to 32 zero bytes.
 */
export async function hkdfSha256(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  outputLength: number = 64,
): Promise<Uint8Array<ArrayBuffer>> {
  if (outputLength <= 0 || outputLength > 255 * 32) {
    throw new Error(`Invalid HKDF outputLength: ${outputLength}`);
  }
  const effectiveSalt = salt.byteLength === 0 ? new Uint8Array(32) : salt;
  const prk = await hmacSha256(effectiveSalt, ikm);
  try {
    const out = new Uint8Array(outputLength);
    let prev: Uint8Array<ArrayBuffer> = new Uint8Array(0);
    let offset = 0;
    let counter = 1;
    while (offset < outputLength) {
      const input = concatBytes(prev, info, new Uint8Array([counter]));
      const block = await hmacSha256(prk, input);
      const copyLen = Math.min(block.byteLength, outputLength - offset);
      out.set(block.subarray(0, copyLen), offset);
      offset += copyLen;
      if (prev.byteLength > 0) zeroize(prev);
      prev = block;
      counter++;
    }
    zeroize(prev);
    return out;
  } finally {
    zeroize(prk);
  }
}

/** Derive legacy/call AES-256 key (32B hex) + IV (16B hex) from 32B ECDH raw secret. */
export async function computeSharedAesKey(ecdhRawSecret: Uint8Array): Promise<DerivedAesKeyIv> {
  const material = await hkdfSha256(ecdhRawSecret, ZK_SALT_BYTES, ZK_INFO_BYTES, 48);
  try {
    return {
      keyHex: bytesToHex(material.subarray(0, 32)),
      ivHex: bytesToHex(material.subarray(32, 48)),
    };
  } finally {
    zeroize(material);
  }
}

/** Compute ECDH raw secret between P-256 keys and derive legacy/call AES key + IV. */
export async function deriveLegacySharedAesKey(
  myDhPrivPkcs8B64: string,
  peerDhPubSpkiB64: string,
): Promise<DerivedAesKeyIv> {
  const raw = await computeRawSharedSecret(myDhPrivPkcs8B64, peerDhPubSpkiB64);
  try {
    return await computeSharedAesKey(raw);
  } finally {
    zeroize(raw);
  }
}

/** Double Ratchet Root KDF (`DoubleRatchetHelper.kdfRootKey`). */
export async function kdfRootKey(
  rootKey: Uint8Array,
  dhOut: Uint8Array,
): Promise<{ rootKey: Uint8Array<ArrayBuffer>; chainKey: Uint8Array<ArrayBuffer> }> {
  const derived = await hkdfSha256(dhOut, rootKey, DR_RK_INFO_BYTES, 64);
  const newRootKey = new Uint8Array(32);
  const newChainKey = new Uint8Array(32);
  newRootKey.set(derived.subarray(0, 32));
  newChainKey.set(derived.subarray(32, 64));
  zeroize(derived);
  return { rootKey: newRootKey, chainKey: newChainKey };
}

/**
 * Symmetric Chain KDF shared by Double Ratchet (`DoubleRatchetHelper.kdfChainKey`)
 * and Sender Keys (`SenderKeyHelper.kdfChainKey`).
 */
export async function kdfChainKey(
  chainKey: Uint8Array,
): Promise<{ nextChainKey: Uint8Array<ArrayBuffer>; messageKey: Uint8Array<ArrayBuffer> }> {
  const [messageKey, nextChainKey] = await Promise.all([
    hmacSha256(chainKey, CK_MSG_BYTE),
    hmacSha256(chainKey, CK_NEXT_BYTE),
  ]);
  return { nextChainKey, messageKey };
}

/** Legacy Double Ratchet initialization KDF (`DoubleRatchetHelper.initSession`). */
export async function deriveLegacyDrInit(
  sharedSecret: Uint8Array,
  pubA: string,
  pubB: string,
): Promise<{
  rootKey: Uint8Array<ArrayBuffer>;
  chainKey: Uint8Array<ArrayBuffer>;
  sessionId: string;
}> {
  const orderedPair = pubA <= pubB ? `${pubA}|${pubB}` : `${pubB}|${pubA}`;
  const orderedBytes = utf8Encode(orderedPair);
  const salt = await sha256(orderedBytes);
  const derived = await hkdfSha256(sharedSecret, salt, DR_INIT_INFO_BYTES, 64);
  const rootKey = new Uint8Array(32);
  const chainKey = new Uint8Array(32);
  rootKey.set(derived.subarray(0, 32));
  chainKey.set(derived.subarray(32, 64));
  zeroize(derived);
  const sessionId = bytesToHex(salt).slice(0, 16);
  return { rootKey, chainKey, sessionId };
}

/** Derive CTR2 encryption & HMAC keys from 32B master file key + 16B header fileIv. */
export async function deriveCtr2Keys(
  masterKey: Uint8Array,
  fileIv: Uint8Array,
): Promise<{ encKey: Uint8Array<ArrayBuffer>; macKey: Uint8Array<ArrayBuffer> }> {
  const material = await hkdfSha256(masterKey, fileIv, CTR2_INFO_BYTES, 64);
  const encKey = new Uint8Array(32);
  const macKey = new Uint8Array(32);
  encKey.set(material.subarray(0, 32));
  macKey.set(material.subarray(32, 64));
  zeroize(material);
  return { encKey, macKey };
}

/**
 * PAD1 length-hiding padding (`EncryptionHelper.applyPadding`).
 * Layout: "PAD1" (4B) || uint32BE(data.length) (4B) || data || randomPad to 128B block boundary.
 */
export function applyPadding(data: Uint8Array): Uint8Array<ArrayBuffer> {
  const blockSize = CRYPTO_CONSTANTS.PAD_BLOCK_SIZE;
  const headerAndDataLen = 8 + data.byteLength;
  const paddedLen = Math.ceil(headerAndDataLen / blockSize) * blockSize;
  const out = new Uint8Array(paddedLen);
  out.set(PAD_MAGIC_BYTES, 0);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(4, data.byteLength, false);
  out.set(data, 8);
  const padLen = paddedLen - headerAndDataLen;
  if (padLen > 0) {
    globalThis.crypto.getRandomValues(out.subarray(headerAndDataLen));
  }
  return out;
}

/**
 * Remove PAD1 length-hiding padding (`EncryptionHelper.removePadding`).
 * Returns original buffer unchanged if header is missing or malformed (backwards compatibility).
 */
export function removePadding(data: Uint8Array): Uint8Array<ArrayBuffer> {
  if (data.byteLength < 8) {
    return toBufferSource(data);
  }
  for (let i = 0; i < 4; i++) {
    if (data[i] !== PAD_MAGIC_BYTES[i]) {
      return toBufferSource(data);
    }
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const payloadLen = view.getInt32(4, false);
  if (payloadLen < 0 || 8 + payloadLen > data.byteLength) {
    return toBufferSource(data);
  }
  const out = new Uint8Array(payloadLen);
  out.set(data.subarray(8, 8 + payloadLen));
  return out;
}

/** AES-256-GCM encrypt returning random/supplied 12B IV and `ciphertext || tag16`. */
export async function aesGcmEncrypt(
  keyBytes: Uint8Array,
  plaintext: Uint8Array,
  aad?: Uint8Array,
  ivOverride?: Uint8Array,
): Promise<{ iv: Uint8Array<ArrayBuffer>; ciphertextWithTag: Uint8Array<ArrayBuffer> }> {
  if (keyBytes.byteLength !== 32) {
    throw new Error(`AES-256-GCM requires 32-byte key, got ${keyBytes.byteLength}`);
  }
  const subtle = getSubtle();
  const iv = ivOverride ? toBufferSource(ivOverride) : randomBytes(CRYPTO_CONSTANTS.GCM_IV_LENGTH);
  if (iv.byteLength !== CRYPTO_CONSTANTS.GCM_IV_LENGTH) {
    throw new Error(`AES-GCM IV must be ${CRYPTO_CONSTANTS.GCM_IV_LENGTH} bytes`);
  }
  const key = await subtle.importKey(
    'raw',
    toBufferSource(keyBytes),
    { name: 'AES-GCM' },
    false,
    ['encrypt'],
  );
  const params: AesGcmParams = {
    name: 'AES-GCM',
    iv,
    tagLength: CRYPTO_CONSTANTS.GCM_TAG_BITS,
  };
  if (aad && aad.byteLength > 0) {
    params.additionalData = toBufferSource(aad);
  }
  const encrypted = await subtle.encrypt(params, key, toBufferSource(plaintext));
  return { iv, ciphertextWithTag: new Uint8Array(encrypted) };
}

/** AES-256-GCM decrypt expecting `ciphertextWithTag = ciphertext || tag16`. */
export async function aesGcmDecrypt(
  keyBytes: Uint8Array,
  iv: Uint8Array,
  ciphertextWithTag: Uint8Array,
  aad?: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  if (keyBytes.byteLength !== 32) {
    throw new Error(`AES-256-GCM requires 32-byte key, got ${keyBytes.byteLength}`);
  }
  if (iv.byteLength !== CRYPTO_CONSTANTS.GCM_IV_LENGTH) {
    throw new Error(`AES-GCM IV must be ${CRYPTO_CONSTANTS.GCM_IV_LENGTH} bytes`);
  }
  if (ciphertextWithTag.byteLength < CRYPTO_CONSTANTS.GCM_TAG_BITS / 8) {
    throw new Error('AES-GCM ciphertext too short');
  }
  const subtle = getSubtle();
  const key = await subtle.importKey(
    'raw',
    toBufferSource(keyBytes),
    { name: 'AES-GCM' },
    false,
    ['decrypt'],
  );
  const params: AesGcmParams = {
    name: 'AES-GCM',
    iv: toBufferSource(iv),
    tagLength: CRYPTO_CONSTANTS.GCM_TAG_BITS,
  };
  if (aad && aad.byteLength > 0) {
    params.additionalData = toBufferSource(aad);
  }
  const plain = await subtle.decrypt(params, key, toBufferSource(ciphertextWithTag));
  return new Uint8Array(plain);
}

/** True for ZK key exchange control packets that bypass Double Ratchet and use GCM1 direct. */
export function isControlZkPacket(plaintext: string): boolean {
  return plaintext.startsWith('[ZK_ECDH]:') || plaintext.startsWith('[ZK_EXCHANGE]:');
}

export function isGcm1StringPayload(payload: string): boolean {
  return payload.startsWith(GCM_PREFIX);
}

export function isGcm1BinaryPayload(data: Uint8Array): boolean {
  if (data.byteLength < GCM_PREFIX_BYTES.byteLength + CRYPTO_CONSTANTS.GCM_IV_LENGTH) {
    return false;
  }
  for (let i = 0; i < GCM_PREFIX_BYTES.byteLength; i++) {
    if (data[i] !== GCM_PREFIX_BYTES[i]) return false;
  }
  return true;
}

/** Encrypt string with `GCM1:` + PAD1 padding (WebRTC signaling / v1 / direct). */
export async function encryptGcm1String(plaintext: string, keyHex: string): Promise<string> {
  const keyBytes = hexToBytes(keyHex);
  const padded = applyPadding(utf8Encode(plaintext));
  try {
    const { iv, ciphertextWithTag } = await aesGcmEncrypt(keyBytes, padded);
    return GCM_PREFIX + encodeStandardBase64(concatBytes(iv, ciphertextWithTag));
  } finally {
    zeroize(keyBytes, padded);
  }
}

/** Decrypt `GCM1:` padded string payload. */
export async function decryptGcm1String(payload: string, keyHex: string): Promise<string> {
  if (!payload.startsWith(GCM_PREFIX)) {
    throw new Error('Missing GCM1: prefix');
  }
  const combined = decodeStandardBase64(payload.slice(GCM_PREFIX.length));
  if (combined.byteLength < CRYPTO_CONSTANTS.GCM_IV_LENGTH + 16) {
    throw new Error('Invalid GCM1 payload length');
  }
  const keyBytes = hexToBytes(keyHex);
  try {
    const iv = combined.subarray(0, CRYPTO_CONSTANTS.GCM_IV_LENGTH);
    const ct = combined.subarray(CRYPTO_CONSTANTS.GCM_IV_LENGTH);
    const padded = await aesGcmDecrypt(keyBytes, iv, ct);
    try {
      return utf8Decode(removePadding(padded));
    } finally {
      zeroize(padded);
    }
  } finally {
    zeroize(keyBytes);
  }
}

/** Encrypt raw bytes with binary `GCM1:` prefix (NO PAD1 padding, per spec §1.5). */
export async function encryptGcm1Bytes(
  data: Uint8Array,
  keyHex: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const keyBytes = hexToBytes(keyHex);
  try {
    const { iv, ciphertextWithTag } = await aesGcmEncrypt(keyBytes, data);
    return concatBytes(GCM_PREFIX_BYTES, iv, ciphertextWithTag);
  } finally {
    zeroize(keyBytes);
  }
}

/** Decrypt raw bytes with binary `GCM1:` prefix (NO PAD1 unpadding). */
export async function decryptGcm1Bytes(
  data: Uint8Array,
  keyHex: string,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!isGcm1BinaryPayload(data)) {
    throw new Error('Invalid binary GCM1 payload');
  }
  const keyBytes = hexToBytes(keyHex);
  try {
    const ivStart = GCM_PREFIX_BYTES.byteLength;
    const ivEnd = ivStart + CRYPTO_CONSTANTS.GCM_IV_LENGTH;
    return await aesGcmDecrypt(keyBytes, data.subarray(ivStart, ivEnd), data.subarray(ivEnd));
  } finally {
    zeroize(keyBytes);
  }
}

/** Legacy AES-256-CBC/PKCS#7 encrypt for bytes (interoperability tests / tooling). */
export async function encryptLegacyCbcBytes(
  data: Uint8Array,
  keyHex: string,
  ivHex: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const keyBytes = hexToBytes(keyHex);
  const ivBytes = hexToBytes(ivHex);
  try {
    const key = await getSubtle().importKey('raw', keyBytes, { name: 'AES-CBC' }, false, [
      'encrypt',
    ]);
    const ct = await getSubtle().encrypt(
      { name: 'AES-CBC', iv: ivBytes },
      key,
      toBufferSource(data),
    );
    return new Uint8Array(ct);
  } finally {
    zeroize(keyBytes, ivBytes);
  }
}

/** Legacy AES-256-CBC/PKCS#7 decrypt for bytes. */
export async function decryptLegacyCbcBytes(
  data: Uint8Array,
  keyHex: string,
  ivHex: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const keyBytes = hexToBytes(keyHex);
  const ivBytes = hexToBytes(ivHex);
  try {
    const key = await getSubtle().importKey('raw', keyBytes, { name: 'AES-CBC' }, false, [
      'decrypt',
    ]);
    const plain = await getSubtle().decrypt(
      { name: 'AES-CBC', iv: ivBytes },
      key,
      toBufferSource(data),
    );
    return new Uint8Array(plain);
  } finally {
    zeroize(keyBytes, ivBytes);
  }
}

/** Legacy AES-256-CBC/PKCS#7 string encrypt -> standard Base64. */
export async function encryptLegacyCbcString(
  plaintext: string,
  keyHex: string,
  ivHex: string,
): Promise<string> {
  const ct = await encryptLegacyCbcBytes(utf8Encode(plaintext), keyHex, ivHex);
  return encodeStandardBase64(ct);
}

/** Legacy AES-256-CBC/PKCS#7 string decrypt (accepts lenient whitespace Base64). */
export async function decryptLegacyCbcString(
  payload: string,
  keyHex: string,
  ivHex: string,
): Promise<string> {
  const ct = decodeStandardLenientWhitespace(payload);
  const plain = await decryptLegacyCbcBytes(ct, keyHex, ivHex);
  try {
    return utf8Decode(plain);
  } finally {
    zeroize(plain);
  }
}

/** Decrypt either a `GCM1:` string or fall back to legacy AES-256-CBC string decryption. */
export async function decryptDirectOrLegacy(
  payload: string,
  keyHex: string,
  ivHex?: string,
  options?: { requireGcm1?: boolean },
): Promise<string> {
  if (isGcm1StringPayload(payload)) {
    return decryptGcm1String(payload, keyHex);
  }
  if (options?.requireGcm1) {
    throw new Error('Refusing unauthenticated legacy AES-CBC downgrade (GCM1: required)');
  }
  if (!ivHex) {
    throw new Error('Legacy AES-CBC decryption requires ivHex');
  }
  return decryptLegacyCbcString(payload, keyHex, ivHex);
}

/** Decrypt binary `GCM1:` payload or fall back to legacy AES-256-CBC bytes. */
export async function decryptBytesOrLegacy(
  data: Uint8Array,
  keyHex: string,
  ivHex?: string,
  options?: { requireGcm1?: boolean },
): Promise<Uint8Array<ArrayBuffer>> {
  if (isGcm1BinaryPayload(data)) {
    return decryptGcm1Bytes(data, keyHex);
  }
  if (options?.requireGcm1) {
    throw new Error('Refusing unauthenticated legacy AES-CBC binary downgrade (GCM1: required)');
  }
  if (!ivHex) {
    throw new Error('Legacy AES-CBC binary decryption requires ivHex');
  }
  return decryptLegacyCbcBytes(data, keyHex, ivHex);
}
