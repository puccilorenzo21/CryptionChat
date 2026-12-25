/**
 * At-rest Encrypted Storage Cipher (`StorageCipherRecord`), `dr_vault` helpers,
 * PanicHelper SHA-256 / PBKDF2 hashing, and DeviceUtils persistent web device ID.
 * Strictly aligned with `SPEC-CRYPTO.md` Â§6.2â€“6.3.
 */

import {
  CRYPTO_CONSTANTS,
  type EncryptedVaultRecord,
  type StorageCipherRecord,
} from '../types/crypto';
import { aesGcmDecrypt, aesGcmEncrypt, sha256Hex } from './kdf';
import { getSubtle } from './p256';
import {
  bytesToHex,
  constantTimeEqual,
  constantTimeEqualStr,
  decodeStandardBase64,
  encodeStandardBase64,
  hexToBytes,
  randomBytes,
  toBufferSource,
  utf8Decode,
  utf8Encode,
  zeroize,
} from './safeBase64';

export const STORAGE_CIPHER_VERSION = 1;
export const RAW_DEVICE_ID_STORAGE_KEY = 'cc_raw_device_id';
const PBKDF2_PREFIX = 'PBKDF2:';
const SHA256_PREFIX = 'SHA256:';

let ephemeralDeviceFallback: string | null = null;

/** Generate a non-extractable AES-256-GCM CryptoKey for encrypting IndexedDB records at rest. */
export async function generateStorageMasterKey(): Promise<CryptoKey> {
  return getSubtle().generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** Derive a non-extractable AES-256-GCM key via PBKDF2-SHA256 (for optional app-lock passphrase). */
export async function deriveStorageKeyFromPassphrase(
  passphrase: string,
  salt: Uint8Array,
  iterations: number = 100_000,
): Promise<CryptoKey> {
  const subtle = getSubtle();
  const baseKey = await subtle.importKey('raw', utf8Encode(passphrase), 'PBKDF2', false, [
    'deriveKey',
  ]);
  return subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: toBufferSource(salt),
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** Encrypt any JSON-serializable record with an AES-256-GCM `CryptoKey` for IndexedDB storage. */
export async function encryptStorageRecord(
  key: CryptoKey,
  value: unknown,
): Promise<StorageCipherRecord> {
  const iv = randomBytes(CRYPTO_CONSTANTS.GCM_IV_LENGTH);
  const plain = utf8Encode(JSON.stringify(value));
  try {
    const encrypted = await getSubtle().encrypt(
      { name: 'AES-GCM', iv, tagLength: CRYPTO_CONSTANTS.GCM_TAG_BITS },
      key,
      plain,
    );
    return {
      ivB64: encodeStandardBase64(iv),
      ciphertextB64: encodeStandardBase64(new Uint8Array(encrypted)),
      version: STORAGE_CIPHER_VERSION,
    };
  } finally {
    zeroize(plain);
  }
}

/** Decrypt a `StorageCipherRecord` back to its typed value using an AES-256-GCM `CryptoKey`. */
export async function decryptStorageRecord<T = unknown>(
  key: CryptoKey,
  record: StorageCipherRecord,
): Promise<T> {
  const iv = decodeStandardBase64(record.ivB64);
  const ct = decodeStandardBase64(record.ciphertextB64);
  const plain = new Uint8Array(
    await getSubtle().decrypt(
      { name: 'AES-GCM', iv, tagLength: CRYPTO_CONSTANTS.GCM_TAG_BITS },
      key,
      ct,
    ),
  );
  try {
    return JSON.parse(utf8Decode(plain)) as T;
  } finally {
    zeroize(plain);
  }
}

/** Encrypt a storage record using a raw 32-byte key. */
export async function encryptStorageRecordWithRawKey(
  rawKey32: Uint8Array,
  value: unknown,
): Promise<StorageCipherRecord> {
  const plain = utf8Encode(JSON.stringify(value));
  try {
    const { iv, ciphertextWithTag } = await aesGcmEncrypt(rawKey32, plain);
    return {
      ivB64: encodeStandardBase64(iv),
      ciphertextB64: encodeStandardBase64(ciphertextWithTag),
      version: STORAGE_CIPHER_VERSION,
    };
  } finally {
    zeroize(plain);
  }
}

/** Decrypt a storage record using a raw 32-byte key. */
export async function decryptStorageRecordWithRawKey<T = unknown>(
  rawKey32: Uint8Array,
  record: StorageCipherRecord,
): Promise<T> {
  const iv = decodeStandardBase64(record.ivB64);
  const ct = decodeStandardBase64(record.ciphertextB64);
  const plain = await aesGcmDecrypt(rawKey32, iv, ct);
  try {
    return JSON.parse(utf8Decode(plain)) as T;
  } finally {
    zeroize(plain);
  }
}

/** Compute SHA-256 vault lookup hash for a full `DR1:` or `SK1:` ciphertext payload. */
export async function computePayloadHash(ciphertextPayload: string): Promise<string> {
  return sha256Hex(ciphertextPayload);
}

/** Construct an `EncryptedVaultRecord` ready to persist in `dr_vault`. */
export async function createVaultEntry(
  ciphertextPayload: string,
  sessionId: string,
  plaintext: string,
  nowMs: number = Date.now(),
): Promise<EncryptedVaultRecord> {
  return {
    ciphertextHash: await computePayloadHash(ciphertextPayload),
    sessionId,
    plaintext,
    createdAt: nowMs,
  };
}

/**
 * Android-compatible PanicHelper hash:
 * `"SHA256:" + sha256Hex("CryptionChat-Panic-v1:" + code)`
 */
export async function hashPanicCode(code: string): Promise<string> {
  const digestHex = await sha256Hex(`${CRYPTO_CONSTANTS.PANIC_CODE_PREFIX}${code}`);
  return `${SHA256_PREFIX}${digestHex}`;
}

/**
 * Salted PBKDF2-SHA256 hash helper for local PIN / passcode / hardened panic secret:
 * `"PBKDF2:<iterations>:<saltHex>:<derivedHex>"`
 */
export async function hashPanicCodePbkdf2(
  code: string,
  saltHex?: string,
  iterations: number = 600_000,
): Promise<string> {
  const salt = saltHex ? hexToBytes(saltHex) : randomBytes(16);
  const subtle = getSubtle();
  const baseKey = await subtle.importKey('raw', utf8Encode(code), 'PBKDF2', false, ['deriveBits']);
  const bits = await subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt,
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    256,
  );
  const derived = new Uint8Array(bits);
  try {
    return `${PBKDF2_PREFIX}${iterations}:${bytesToHex(salt)}:${bytesToHex(derived)}`;
  } finally {
    zeroize(derived);
  }
}

/**
 * Constant-time verification supporting:
 * - `"PBKDF2:<iterations>:<saltHex>:<derivedHex>"` (hardened default)
 * - `"SHA256:<hex>"` (legacy Android PanicHelper compatibility)
 * Unprefixed plaintext hashes are rejected by default unless `allowLegacyPlaintext` is explicitly set.
 */
export async function verifyPanicCode(
  inputCode: string,
  storedHash: string | null | undefined,
  options?: { allowLegacyPlaintext?: boolean },
): Promise<boolean> {
  if (!storedHash || storedHash.length === 0 || inputCode.length === 0) {
    return false;
  }

  if (storedHash.startsWith(SHA256_PREFIX)) {
    const expectedHex = storedHash.slice(SHA256_PREFIX.length).toLowerCase();
    const actualHex = (
      await sha256Hex(`${CRYPTO_CONSTANTS.PANIC_CODE_PREFIX}${inputCode}`)
    ).toLowerCase();
    return constantTimeEqualStr(expectedHex, actualHex);
  }

  if (storedHash.startsWith(PBKDF2_PREFIX)) {
    const parts = storedHash.slice(PBKDF2_PREFIX.length).split(':');
    if (parts.length !== 3) return false;
    const iterations = Number.parseInt(parts[0], 10);
    if (!Number.isInteger(iterations) || iterations <= 0 || iterations > 5_000_000) return false;
    const saltHex = parts[1];
    const expectedHex = parts[2].toLowerCase();
    try {
      const salt = hexToBytes(saltHex);
      const subtle = getSubtle();
      const baseKey = await subtle.importKey('raw', utf8Encode(inputCode), 'PBKDF2', false, [
        'deriveBits',
      ]);
      const bits = await subtle.deriveBits(
        { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
        baseKey,
        256,
      );
      const actual = new Uint8Array(bits);
      const expected = hexToBytes(expectedHex);
      try {
        return constantTimeEqual(actual, expected);
      } finally {
        zeroize(actual, expected);
      }
    } catch {
      return false;
    }
  }

  if (options?.allowLegacyPlaintext) {
    return constantTimeEqualStr(inputCode, storedHash);
  }
  return false;
}

/**
 * Android-compatible `DeviceUtils` salted hardware ID hash:
 * `sha256Hex("${rawPersistentDeviceId}YOUR_STATIC_HARDWARE_SALT")`
 */
export async function computeDeviceIdHash(rawPersistentDeviceId: string): Promise<string> {
  return sha256Hex(`${rawPersistentDeviceId}${CRYPTO_CONSTANTS.DEVICE_ID_SALT}`);
}

function generateRawUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const bytes = randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const h = bytesToHex(bytes);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Retrieve or create a persistent Web device ID matching Android `DeviceUtils.kt`.
 * Persists the raw UUID in `localStorage` so it survives logout (like `ANDROID_ID`).
 */
export async function getOrCreateWebDeviceId(
  storage?: Pick<Storage, 'getItem' | 'setItem'>,
): Promise<string> {
  const store =
    storage ??
    (typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : undefined);

  let rawId: string | null = null;
  if (store) {
    try {
      rawId = store.getItem(RAW_DEVICE_ID_STORAGE_KEY);
    } catch {
      rawId = null;
    }
  }
  if (!rawId) {
    rawId = ephemeralDeviceFallback ?? generateRawUuid();
    ephemeralDeviceFallback = rawId;
    if (store) {
      try {
        store.setItem(RAW_DEVICE_ID_STORAGE_KEY, rawId);
      } catch {
        // Ignore quota / private-mode storage errors
      }
    }
  }
  return computeDeviceIdHash(rawId);
}
