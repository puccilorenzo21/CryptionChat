/**
 * Base64, URL-safe Base64 (SafeBase64.kt parity), UTF-8, hex, and constant-time byte helpers.
 */

export const DEFAULT_MAX_INPUT_CHARS = 4 * 1024 * 1024;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

const STANDARD_CHAR_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const URLSAFE_CHAR_RE = /^[A-Za-z0-9\-_]*={0,2}$/;
const HEX_RE = /^[0-9a-fA-F]*$/;
const BASE64_CHUNK_SIZE = 8192;

/**
 * Returns an ArrayBuffer-backed Uint8Array view compatible with WebCrypto BufferSource
 * under TypeScript 5.8 strict generic typed-array checks.
 */
export function toBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

/** Encode a JS string as UTF-8 bytes. */
export function utf8Encode(value: string): Uint8Array<ArrayBuffer> {
  const encoded = utf8Encoder.encode(value);
  return toBufferSource(encoded);
}

/** Decode UTF-8 bytes to a JS string. */
export function utf8Decode(bytes: Uint8Array): string {
  return utf8Decoder.decode(bytes);
}

/** Concatenate multiple byte arrays into a fresh ArrayBuffer-backed Uint8Array. */
export function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (let i = 0; i < parts.length; i++) {
    total += parts[i].byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** Convert bytes to lowercase hexadecimal string. */
export function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/** Convert hexadecimal string (upper or lower case) to bytes. */
export function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const clean = hex.trim();
  if (clean.length % 2 !== 0 || !HEX_RE.test(clean)) {
    throw new Error('Invalid hexadecimal string');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.byteLength; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Constant-time byte array equality comparison (never short-circuits on content). */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  const maxLen = Math.max(a.byteLength, b.byteLength);
  let diff = a.byteLength ^ b.byteLength;
  for (let i = 0; i < maxLen; i++) {
    const byteA = i < a.byteLength ? a[i] : 0;
    const byteB = i < b.byteLength ? b[i] : 0;
    diff |= byteA ^ byteB;
  }
  return diff === 0;
}

/** Constant-time string comparison (encoded as UTF-8 bytes). */
export function constantTimeEqualStr(a: string, b: string): boolean {
  return constantTimeEqual(utf8Encode(a), utf8Encode(b));
}

/** Best-effort zeroization of sensitive byte buffers. */
export function zeroize(...buffers: Array<Uint8Array | null | undefined>): void {
  for (const buf of buffers) {
    if (buf && buf.byteLength > 0) {
      buf.fill(0);
    }
  }
}

const RANDOM_CHUNK_SIZE = 65_536;

/** Cryptographically secure random bytes (chunked to respect WebCrypto 64 KiB quota). */
export function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  if (!Number.isInteger(length) || length < 0) {
    throw new Error(`Invalid random byte length: ${length}`);
  }
  const out = new Uint8Array(length);
  for (let offset = 0; offset < length; offset += RANDOM_CHUNK_SIZE) {
    const end = Math.min(offset + RANDOM_CHUNK_SIZE, length);
    globalThis.crypto.getRandomValues(out.subarray(offset, end));
  }
  return out;
}

/** Generate `byteLength` random bytes as lowercase hex string. */
export function randomHex(byteLength: number): string {
  const bytes = randomBytes(byteLength);
  try {
    return bytesToHex(bytes);
  } finally {
    zeroize(bytes);
  }
}

/** Random positive integer in [1, 2147483646] matching Android `secureRandom.nextInt(Int.MAX_VALUE - 1) + 1`. */
export function randomUint31Positive(): number {
  const buf = new Uint32Array(1);
  const max = 2_147_483_646; // Int.MAX_VALUE - 1
  const limit = Math.floor(0x1_0000_0000 / max) * max;
  let value: number;
  do {
    globalThis.crypto.getRandomValues(buf);
    value = buf[0];
  } while (value >= limit);
  return (value % max) + 1;
}

function uint8ToBinaryString(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += BASE64_CHUNK_SIZE) {
    const chunk = bytes.subarray(i, Math.min(i + BASE64_CHUNK_SIZE, bytes.byteLength));
    let part = '';
    for (let j = 0; j < chunk.byteLength; j++) {
      part += String.fromCharCode(chunk[j]);
    }
    binary += part;
  }
  return binary;
}

function binaryStringToUint8(binary: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i) & 0xff;
  }
  return out;
}

function validateBase64Input(
  input: string,
  urlSafe: boolean,
  maxInputChars: number,
): { paddingCount: number } {
  if (input.length > maxInputChars) {
    throw new Error(`Base64 input exceeds maximum length of ${maxInputChars} chars`);
  }
  if (input.length === 0) {
    return { paddingCount: 0 };
  }
  if (input.length % 4 === 1) {
    throw new Error('Invalid Base64 length (mod 4 == 1)');
  }
  const re = urlSafe ? URLSAFE_CHAR_RE : STANDARD_CHAR_RE;
  if (!re.test(input)) {
    throw new Error(urlSafe ? 'Invalid URL-safe Base64 characters' : 'Invalid Base64 characters');
  }

  let paddingCount = 0;
  if (input.endsWith('==')) {
    paddingCount = 2;
  } else if (input.endsWith('=')) {
    paddingCount = 1;
  }

  if (paddingCount > 0 && input.length % 4 !== 0) {
    throw new Error('Padded Base64 length must be a multiple of 4');
  }

  return { paddingCount };
}

/**
 * Encode bytes to standard Base64 with `=` padding and no line breaks.
 * Uses chunked conversion to avoid call-stack overflow on large buffers.
 */
export function encodeStandardBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return '';
  return btoa(uint8ToBinaryString(bytes));
}

/**
 * Strictly decode standard Base64 matching Android `SafeBase64.decodeStandard`.
 */
export function decodeStandardBase64(
  input: string,
  maxInputChars: number = DEFAULT_MAX_INPUT_CHARS,
): Uint8Array<ArrayBuffer> {
  if (input.length === 0) return new Uint8Array(0);
  const { paddingCount } = validateBase64Input(input, false, maxInputChars);
  let normalized = input;
  if (paddingCount === 0 && input.length % 4 !== 0) {
    normalized = input + '='.repeat(4 - (input.length % 4));
  }
  return binaryStringToUint8(atob(normalized));
}

/**
 * Lenient whitespace variant used ONLY for legacy AES-CBC string decryption fallback.
 */
export function decodeStandardLenientWhitespace(
  input: string,
  maxInputChars: number = DEFAULT_MAX_INPUT_CHARS,
): Uint8Array<ArrayBuffer> {
  if (input.length > maxInputChars) {
    throw new Error(`Base64 input exceeds maximum length of ${maxInputChars} chars`);
  }
  const stripped = input.replace(/[\n\r \t]/g, '');
  return decodeStandardBase64(stripped, maxInputChars);
}

/**
 * Encode bytes to URL-safe Base64 WITHOUT padding (matching Android `Base64.getUrlEncoder().withoutPadding()`).
 */
export function encodeUrlSafeBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return '';
  return encodeStandardBase64(bytes)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/**
 * Strictly decode URL-safe Base64 (padded or unpadded) matching Android `SafeBase64.decodeUrlSafe`.
 */
export function decodeUrlSafeBase64(
  input: string,
  maxInputChars: number = DEFAULT_MAX_INPUT_CHARS,
): Uint8Array<ArrayBuffer> {
  if (input.length === 0) return new Uint8Array(0);
  const { paddingCount } = validateBase64Input(input, true, maxInputChars);
  let standard = input.replace(/-/g, '+').replace(/_/g, '/');
  if (paddingCount === 0 && standard.length % 4 !== 0) {
    standard += '='.repeat(4 - (standard.length % 4));
  }
  return binaryStringToUint8(atob(standard));
}
