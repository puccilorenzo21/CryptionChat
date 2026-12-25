/**
 * File & voice attachment encryption/decryption:
 * - `CTR2`: 64 KiB chunked Encrypt-then-MAC (AES-256-CTR + HKDF-SHA256 + HMAC-SHA256)
 * - `CTR1`: Legacy unauthenticated AES-256-CTR (decrypt only)
 * - `CBC`: Legacy AES-256-CBC/PKCS#7 (decrypt only)
 * Strictly aligned with Android `EncryptionHelper.kt` and `SPEC-CRYPTO.md` §6.1 / §7.3.
 */

import { CRYPTO_CONSTANTS, type FileStreamFormat } from '../types/crypto';
import { decryptLegacyCbcBytes, deriveCtr2Keys, hmacSha256 } from './kdf';
import { getSubtle } from './p256';
import {
  concatBytes,
  constantTimeEqual,
  hexToBytes,
  randomBytes,
  toBufferSource,
  zeroize,
} from './safeBase64';

const CTR2_MAGIC = new Uint8Array([0x43, 0x54, 0x52, 0x32]); // "CTR2"
const CTR1_MAGIC = new Uint8Array([0x43, 0x54, 0x52, 0x31]); // "CTR1"
const HEADER_LEN = 4 + CRYPTO_CONSTANTS.STREAM_IV_LENGTH; // 20 bytes

function startsWithMagic(data: Uint8Array, magic: Uint8Array): boolean {
  if (data.byteLength < magic.byteLength) return false;
  for (let i = 0; i < magic.byteLength; i++) {
    if (data[i] !== magic[i]) return false;
  }
  return true;
}

export function detectFileStreamFormat(data: Uint8Array): FileStreamFormat {
  if (data.byteLength >= HEADER_LEN && startsWithMagic(data, CTR2_MAGIC)) {
    return 'CTR2';
  }
  if (data.byteLength >= HEADER_LEN && startsWithMagic(data, CTR1_MAGIC)) {
    return 'CTR1';
  }
  return 'CBC';
}

/** Add a non-negative block increment to a 16-byte big-endian AES-CTR counter block. */
export function addBigEndian128(
  counter: Uint8Array,
  blockIncrement: bigint,
): Uint8Array<ArrayBuffer> {
  if (counter.byteLength !== 16) {
    throw new Error(`AES-CTR counter must be 16 bytes, got ${counter.byteLength}`);
  }
  const out = new Uint8Array(16);
  out.set(counter);
  let carry = blockIncrement;
  for (let i = 15; i >= 0 && carry > 0n; i--) {
    const sum = BigInt(out[i]) + (carry & 0xffn);
    out[i] = Number(sum & 0xffn);
    carry = (carry >> 8n) + (sum >> 8n);
  }
  return out;
}

/**
 * Compute per-chunk HMAC-SHA256 matching Android `CTR2`:
 * `HMAC-SHA256(macKey, uint64BE(chunkIndex) || uint8(isFinal) || uint32BE(chunkLen) || ciphertext)`
 */
export async function computeCtr2ChunkHmac(
  macKey: Uint8Array,
  chunkIndex: number,
  isFinal: 0 | 1,
  chunkLen: number,
  ciphertext: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setBigUint64(0, BigInt(chunkIndex), false);
  view.setUint8(8, isFinal);
  view.setUint32(9, chunkLen, false);
  return hmacSha256(macKey, concatBytes(header, ciphertext));
}

/**
 * Apply continuous AES-256-CTR keystream starting at `byteOffset` relative to `fileIv`.
 * Handles arbitrary chunk alignments (including non-multiple-of-16 offsets) cleanly.
 */
async function applyAesCtrSlice(
  aesKey: CryptoKey,
  fileIv: Uint8Array,
  byteOffset: number,
  input: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  if (input.byteLength === 0) {
    return new Uint8Array(0);
  }
  const blockIndex = BigInt(Math.floor(byteOffset / 16));
  const intraOffset = byteOffset % 16;
  const counter = addBigEndian128(fileIv, blockIndex);
  const subtle = getSubtle();

  if (intraOffset === 0) {
    const out = await subtle.encrypt(
      { name: 'AES-CTR', counter, length: 128 },
      aesKey,
      toBufferSource(input),
    );
    return new Uint8Array(out);
  }

  // Rare fallback if a producer emits a chunk not aligned to 16-byte AES block boundary.
  const padded = new Uint8Array(intraOffset + input.byteLength);
  padded.set(input, intraOffset);
  const encrypted = new Uint8Array(
    await subtle.encrypt({ name: 'AES-CTR', counter, length: 128 }, aesKey, padded),
  );
  const result = new Uint8Array(input.byteLength);
  result.set(encrypted.subarray(intraOffset));
  return result;
}

/**
 * Encrypt bytes using `CTR2` chunked Encrypt-then-MAC (64 KiB chunks).
 * Empty plaintext produces Header (20B) + 1 final empty chunk (37B) = 57B total.
 */
export async function encryptCtr2Bytes(
  plaintext: Uint8Array,
  fileKeyHex: string,
  fileIvOverride?: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const masterKey = hexToBytes(fileKeyHex);
  const fileIv = fileIvOverride
    ? toBufferSource(fileIvOverride)
    : randomBytes(CRYPTO_CONSTANTS.STREAM_IV_LENGTH);
  if (masterKey.byteLength !== 32) {
    zeroize(masterKey);
    throw new Error(`CTR2 requires 32-byte key (64 hex chars), got ${masterKey.byteLength}`);
  }
  if (fileIv.byteLength !== CRYPTO_CONSTANTS.STREAM_IV_LENGTH) {
    zeroize(masterKey);
    throw new Error(`CTR2 fileIv must be ${CRYPTO_CONSTANTS.STREAM_IV_LENGTH} bytes`);
  }

  const { encKey, macKey } = await deriveCtr2Keys(masterKey, fileIv);
  zeroize(masterKey);

  try {
    const aesKey = await getSubtle().importKey('raw', encKey, { name: 'AES-CTR' }, false, [
      'encrypt',
    ]);
    const chunkSize = CRYPTO_CONSTANTS.CTR2_CHUNK_SIZE;
    const chunks: Uint8Array[] = [CTR2_MAGIC, fileIv];

    if (plaintext.byteLength === 0) {
      const chunkHeader = new Uint8Array(5); // chunkLen=0, isFinal=1
      chunkHeader[4] = 1;
      const empty = new Uint8Array(0);
      const mac = await computeCtr2ChunkHmac(macKey, 0, 1, 0, empty);
      chunks.push(chunkHeader, mac);
      return concatBytes(...chunks);
    }

    let offset = 0;
    let chunkIndex = 0;
    while (offset < plaintext.byteLength) {
      const end = Math.min(offset + chunkSize, plaintext.byteLength);
      const isFinal: 0 | 1 = end === plaintext.byteLength ? 1 : 0;
      const slice = plaintext.subarray(offset, end);
      const ciphertext = await applyAesCtrSlice(aesKey, fileIv, offset, slice);
      const chunkHeader = new Uint8Array(5);
      new DataView(chunkHeader.buffer).setUint32(0, ciphertext.byteLength, false);
      chunkHeader[4] = isFinal;
      const mac = await computeCtr2ChunkHmac(
        macKey,
        chunkIndex,
        isFinal,
        ciphertext.byteLength,
        ciphertext,
      );
      chunks.push(chunkHeader, ciphertext, mac);
      offset = end;
      chunkIndex += 1;
    }

    return concatBytes(...chunks);
  } finally {
    zeroize(encKey, macKey);
  }
}

/**
 * Strictly decrypt a `CTR2` Encrypt-then-MAC stream.
 * Rejects invalid magic, HMAC mismatch, oversized chunks, bad isFinal flag, truncation, and trailing bytes.
 */
export async function decryptCtr2Bytes(
  encrypted: Uint8Array,
  fileKeyHex: string,
): Promise<Uint8Array<ArrayBuffer>> {
  if (encrypted.byteLength < HEADER_LEN || !startsWithMagic(encrypted, CTR2_MAGIC)) {
    throw new Error('Invalid CTR2 header');
  }
  const masterKey = hexToBytes(fileKeyHex);
  if (masterKey.byteLength !== 32) {
    zeroize(masterKey);
    throw new Error(`CTR2 requires 32-byte key (64 hex chars), got ${masterKey.byteLength}`);
  }
  const fileIv = new Uint8Array(CRYPTO_CONSTANTS.STREAM_IV_LENGTH);
  fileIv.set(encrypted.subarray(4, HEADER_LEN));

  const { encKey, macKey } = await deriveCtr2Keys(masterKey, fileIv);
  zeroize(masterKey);

  try {
    const aesKey = await getSubtle().importKey('raw', encKey, { name: 'AES-CTR' }, false, [
      'encrypt',
    ]);
    const view = new DataView(encrypted.buffer, encrypted.byteOffset, encrypted.byteLength);
    const verifiedChunks: Array<{ ciphertext: Uint8Array; byteOffset: number }> = [];

    let pos = HEADER_LEN;
    let streamOffset = 0;
    let chunkIndex = 0;
    let sawFinal = false;

    while (pos < encrypted.byteLength) {
      if (pos + 5 > encrypted.byteLength) {
        throw new Error('CTR2 stream truncated in chunk header');
      }
      const chunkLen = view.getUint32(pos, false);
      const isFinalRaw = encrypted[pos + 4];
      pos += 5;

      if (chunkLen > CRYPTO_CONSTANTS.CTR2_MAX_CHUNK_SIZE) {
        throw new Error(`CTR2 chunk exceeds maximum size (${chunkLen})`);
      }
      if (isFinalRaw !== 0 && isFinalRaw !== 1) {
        throw new Error(`CTR2 invalid isFinal flag: ${isFinalRaw}`);
      }
      const isFinal = isFinalRaw as 0 | 1;

      if (pos + chunkLen + CRYPTO_CONSTANTS.CTR2_HMAC_SIZE > encrypted.byteLength) {
        throw new Error('CTR2 stream truncated in chunk body or HMAC');
      }

      const ciphertext = encrypted.subarray(pos, pos + chunkLen);
      pos += chunkLen;
      const providedMac = encrypted.subarray(pos, pos + CRYPTO_CONSTANTS.CTR2_HMAC_SIZE);
      pos += CRYPTO_CONSTANTS.CTR2_HMAC_SIZE;

      const expectedMac = await computeCtr2ChunkHmac(
        macKey,
        chunkIndex,
        isFinal,
        chunkLen,
        ciphertext,
      );
      if (!constantTimeEqual(expectedMac, providedMac)) {
        throw new Error(`CTR2 HMAC verification failed at chunk ${chunkIndex}`);
      }

      verifiedChunks.push({ ciphertext, byteOffset: streamOffset });
      streamOffset += chunkLen;
      chunkIndex += 1;

      if (isFinal === 1) {
        sawFinal = true;
        break;
      }
    }

    if (!sawFinal) {
      throw new Error('CTR2 stream truncated before final chunk');
    }
    if (pos !== encrypted.byteLength) {
      throw new Error('CTR2 stream contains trailing unauthenticated bytes');
    }

    const out = new Uint8Array(streamOffset);
    for (const chunk of verifiedChunks) {
      if (chunk.ciphertext.byteLength === 0) continue;
      const plainChunk = await applyAesCtrSlice(
        aesKey,
        fileIv,
        chunk.byteOffset,
        chunk.ciphertext,
      );
      out.set(plainChunk, chunk.byteOffset);
    }
    return out;
  } finally {
    zeroize(encKey, macKey);
  }
}

/** Legacy `CTR1` stream decryption (unauthenticated AES-256-CTR). */
export async function decryptCtr1Bytes(
  encrypted: Uint8Array,
  fileKeyHex: string,
): Promise<Uint8Array<ArrayBuffer>> {
  if (encrypted.byteLength < HEADER_LEN || !startsWithMagic(encrypted, CTR1_MAGIC)) {
    throw new Error('Invalid CTR1 header');
  }
  const keyBytes = hexToBytes(fileKeyHex);
  const fileIv = new Uint8Array(CRYPTO_CONSTANTS.STREAM_IV_LENGTH);
  fileIv.set(encrypted.subarray(4, HEADER_LEN));
  try {
    const aesKey = await getSubtle().importKey('raw', keyBytes, { name: 'AES-CTR' }, false, [
      'decrypt',
    ]);
    const body = encrypted.subarray(HEADER_LEN);
    const plain = await getSubtle().decrypt(
      { name: 'AES-CTR', counter: fileIv, length: 128 },
      aesKey,
      toBufferSource(body),
    );
    return new Uint8Array(plain);
  } finally {
    zeroize(keyBytes);
  }
}

export interface DecryptFileOptions {
  /** Chat E2EE version (2 enforces authenticated CTR2 only and rejects CTR1/CBC downgrades). */
  e2eeVersion?: number;
  /** Explicitly control whether legacy CTR1/CBC streams are permitted (defaults to true unless e2eeVersion >= 2). */
  allowLegacy?: boolean;
}

/** Auto-detect format (`CTR2`, `CTR1`, or legacy `CBC`) and decrypt file bytes. */
export async function decryptFileBytes(
  encrypted: Uint8Array,
  fileKeyHex: string,
  fileIvHex?: string | null,
  options?: DecryptFileOptions,
): Promise<Uint8Array<ArrayBuffer>> {
  const format = detectFileStreamFormat(encrypted);
  if (format === 'CTR2') {
    return decryptCtr2Bytes(encrypted, fileKeyHex);
  }
  const rejectLegacy =
    options?.allowLegacy === false ||
    (typeof options?.e2eeVersion === 'number' && options.e2eeVersion >= 2);
  if (rejectLegacy) {
    throw new Error(`Refusing unauthenticated ${format} downgrade for E2EE v2 attachment`);
  }
  if (format === 'CTR1') {
    return decryptCtr1Bytes(encrypted, fileKeyHex);
  }
  if (!fileIvHex || fileIvHex.trim().length === 0) {
    throw new Error('Legacy CBC file decryption requires fileIvHex');
  }
  return decryptLegacyCbcBytes(encrypted, fileKeyHex, fileIvHex);
}

/** Encrypt a browser `Blob` / `File` into a `CTR2` `application/octet-stream` Blob. */
export async function encryptCtr2Blob(blob: Blob, fileKeyHex: string): Promise<Blob> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const encrypted = await encryptCtr2Bytes(bytes, fileKeyHex);
  return new Blob([encrypted], { type: 'application/octet-stream' });
}

/** Decrypt a downloaded encrypted `Blob` (`CTR2` / `CTR1` / `CBC`) back to its original MIME Blob. */
export async function decryptFileBlob(
  encrypted: Blob,
  fileKeyHex: string,
  fileIvHex?: string | null,
  mimeType: string = 'application/octet-stream',
  options?: DecryptFileOptions,
): Promise<Blob> {
  const bytes = new Uint8Array(await encrypted.arrayBuffer());
  const decrypted = await decryptFileBytes(bytes, fileKeyHex, fileIvHex, options);
  return new Blob([decrypted], { type: mimeType });
}
