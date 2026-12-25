/**
 * WebCrypto NIST P-256 (secp256r1) ECDH & ECDSA helpers with ASN.1 DER <-> IEEE P1363
 * signature conversion for 100% wire interoperability with Android SHA256withECDSA.
 */

import {
  decodeStandardBase64,
  encodeStandardBase64,
  toBufferSource,
} from './safeBase64';

export interface P256KeyPairB64 {
  /** SPKI DER public key encoded as standard Base64 with `=` padding. */
  pubB64: string;
  /** PKCS#8 DER private key encoded as standard Base64 with `=` padding. */
  privB64: string;
}

const ECDH_ALGO: EcKeyGenParams = { name: 'ECDH', namedCurve: 'P-256' };
const ECDSA_ALGO: EcKeyGenParams = { name: 'ECDSA', namedCurve: 'P-256' };
const ECDSA_SIGN_PARAMS: EcdsaParams = { name: 'ECDSA', hash: 'SHA-256' };

export function getSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('WebCrypto subtle API unavailable (requires HTTPS or localhost)');
  }
  return subtle;
}

/** Convert WebCrypto P-256 IEEE P1363 (64B r||s) -> ASN.1 DER for Android SHA256withECDSA. */
export function p1363ToDer(sig: Uint8Array): Uint8Array<ArrayBuffer> {
  if (sig.byteLength !== 64) {
    throw new Error(`Expected 64-byte P1363 signature, got ${sig.byteLength}`);
  }
  const encodeInt = (raw: Uint8Array): Uint8Array => {
    let start = 0;
    while (start < raw.byteLength - 1 && raw[start] === 0) {
      start++;
    }
    const slice = raw.subarray(start);
    const needsPad = (slice[0] & 0x80) !== 0;
    const out = new Uint8Array(2 + (needsPad ? 1 : 0) + slice.byteLength);
    out[0] = 0x02;
    out[1] = (needsPad ? 1 : 0) + slice.byteLength;
    out.set(slice, needsPad ? 3 : 2);
    return out;
  };
  const r = encodeInt(sig.subarray(0, 32));
  const s = encodeInt(sig.subarray(32, 64));
  const der = new Uint8Array(2 + r.byteLength + s.byteLength);
  der[0] = 0x30;
  der[1] = r.byteLength + s.byteLength;
  der.set(r, 2);
  der.set(s, 2 + r.byteLength);
  return der;
}

/** Convert Android ASN.1 DER ECDSA signature -> WebCrypto P-256 IEEE P1363 (64B r||s). */
export function derToP1363(der: Uint8Array): Uint8Array<ArrayBuffer> {
  if (der.byteLength < 8) {
    throw new Error('Invalid DER signature length');
  }
  let pos = 0;
  if (der[pos++] !== 0x30) {
    throw new Error('Invalid DER sequence');
  }
  const seqLen = der[pos++];
  if ((seqLen & 0x80) !== 0 || pos + seqLen !== der.byteLength) {
    throw new Error('Invalid DER sequence length');
  }
  const readInt = (): Uint8Array => {
    if (pos + 2 > der.byteLength || der[pos++] !== 0x02) {
      throw new Error('Invalid DER integer');
    }
    const len = der[pos++];
    if (len <= 0 || len > 33 || pos + len > der.byteLength) {
      throw new Error('Invalid DER integer length');
    }
    let slice = der.subarray(pos, pos + len);
    pos += len;
    if (slice[0] === 0x00 && slice.byteLength > 1) {
      // Canonical DER rejects unnecessary leading zero pad.
      if ((slice[1] & 0x80) === 0) {
        throw new Error('Non-canonical DER integer padding');
      }
      slice = slice.subarray(1);
    } else if ((slice[0] & 0x80) !== 0) {
      throw new Error('Negative DER integer');
    }
    if (slice.byteLength > 32) {
      throw new Error('ECDSA integer exceeds 32 bytes');
    }
    const padded = new Uint8Array(32);
    padded.set(slice, 32 - slice.byteLength);
    return padded;
  };
  const r = readInt();
  const s = readInt();
  if (pos !== der.byteLength) {
    throw new Error('Trailing bytes in DER signature');
  }
  const out = new Uint8Array(64);
  out.set(r, 0);
  out.set(s, 32);
  return out;
}

/** Generate an extractable P-256 ECDH key pair exported as SPKI / PKCS#8 standard Base64. */
export async function generateEcdhKeyPair(): Promise<P256KeyPairB64> {
  const subtle = getSubtle();
  const kp = await subtle.generateKey(ECDH_ALGO, true, ['deriveBits']);
  const [spki, pkcs8] = await Promise.all([
    subtle.exportKey('spki', kp.publicKey),
    subtle.exportKey('pkcs8', kp.privateKey),
  ]);
  const spkiBytes = new Uint8Array(spki);
  const pkcs8Bytes = new Uint8Array(pkcs8);
  try {
    return {
      pubB64: encodeStandardBase64(spkiBytes),
      privB64: encodeStandardBase64(pkcs8Bytes),
    };
  } finally {
    pkcs8Bytes.fill(0);
  }
}

/** Generate an extractable P-256 ECDSA key pair exported as SPKI / PKCS#8 standard Base64. */
export async function generateEcdsaKeyPair(): Promise<P256KeyPairB64> {
  const subtle = getSubtle();
  const kp = await subtle.generateKey(ECDSA_ALGO, true, ['sign', 'verify']);
  const [spki, pkcs8] = await Promise.all([
    subtle.exportKey('spki', kp.publicKey),
    subtle.exportKey('pkcs8', kp.privateKey),
  ]);
  const spkiBytes = new Uint8Array(spki);
  const pkcs8Bytes = new Uint8Array(pkcs8);
  try {
    return {
      pubB64: encodeStandardBase64(spkiBytes),
      privB64: encodeStandardBase64(pkcs8Bytes),
    };
  } finally {
    pkcs8Bytes.fill(0);
  }
}

export async function importEcdhPublicKey(spkiB64: string): Promise<CryptoKey> {
  const subtle = getSubtle();
  const spki = decodeStandardBase64(spkiB64);
  return subtle.importKey('spki', spki, ECDH_ALGO, false, []);
}

export async function importEcdhPrivateKey(pkcs8B64: string): Promise<CryptoKey> {
  const subtle = getSubtle();
  const pkcs8 = decodeStandardBase64(pkcs8B64);
  try {
    return await subtle.importKey('pkcs8', pkcs8, ECDH_ALGO, false, ['deriveBits']);
  } finally {
    pkcs8.fill(0);
  }
}

export async function importEcdsaPublicKey(spkiB64: string): Promise<CryptoKey> {
  const subtle = getSubtle();
  const spki = decodeStandardBase64(spkiB64);
  return subtle.importKey('spki', spki, ECDSA_ALGO, false, ['verify']);
}

export async function importEcdsaPrivateKey(pkcs8B64: string): Promise<CryptoKey> {
  const subtle = getSubtle();
  const pkcs8 = decodeStandardBase64(pkcs8B64);
  try {
    return await subtle.importKey('pkcs8', pkcs8, ECDSA_ALGO, false, ['sign']);
  } finally {
    pkcs8.fill(0);
  }
}

/** Validate that a Base64 string encodes a valid P-256 SPKI public key. */
export async function isValidP256PublicKey(
  spkiB64: string,
  usage: 'ECDH' | 'ECDSA' = 'ECDH',
): Promise<boolean> {
  if (!spkiB64 || spkiB64.trim().length === 0) return false;
  try {
    if (usage === 'ECDSA') {
      await importEcdsaPublicKey(spkiB64);
    } else {
      await importEcdhPublicKey(spkiB64);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Compute raw 32-byte big-endian ECDH shared secret (X-coordinate),
 * matching Java `KeyAgreement.getInstance("ECDH").generateSecret()`.
 */
export async function computeRawSharedSecret(
  myPrivPkcs8B64: string,
  peerPubSpkiB64: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const subtle = getSubtle();
  const [privKey, pubKey] = await Promise.all([
    importEcdhPrivateKey(myPrivPkcs8B64),
    importEcdhPublicKey(peerPubSpkiB64),
  ]);
  const bits = await subtle.deriveBits({ name: 'ECDH', public: pubKey }, privKey, 256);
  return new Uint8Array(bits);
}

/** Sign `data` with P-256 SHA256withECDSA and return ASN.1 DER signature bytes. */
export async function signEcdsaDer(
  privPkcs8B64: string,
  data: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const subtle = getSubtle();
  const privKey = await importEcdsaPrivateKey(privPkcs8B64);
  const p1363 = new Uint8Array(
    await subtle.sign(ECDSA_SIGN_PARAMS, privKey, toBufferSource(data)),
  );
  return p1363ToDer(p1363);
}

/** Sign `data` with P-256 SHA256withECDSA and return ASN.1 DER signature as standard Base64. */
export async function signEcdsaDerB64(
  privPkcs8B64: string,
  data: Uint8Array,
): Promise<string> {
  const der = await signEcdsaDer(privPkcs8B64, data);
  return encodeStandardBase64(der);
}

/** Verify an Android ASN.1 DER SHA256withECDSA signature against a P-256 SPKI public key. */
export async function verifyEcdsaDer(
  pubSpkiB64: string,
  data: Uint8Array,
  derSig: Uint8Array,
): Promise<boolean> {
  try {
    const subtle = getSubtle();
    const [pubKey, p1363] = [
      await importEcdsaPublicKey(pubSpkiB64),
      derToP1363(derSig),
    ];
    return await subtle.verify(ECDSA_SIGN_PARAMS, pubKey, p1363, toBufferSource(data));
  } catch {
    return false;
  }
}

/** Verify a Base64-encoded ASN.1 DER SHA256withECDSA signature. */
export async function verifyEcdsaDerB64(
  pubSpkiB64: string,
  data: Uint8Array,
  derSigB64: string,
): Promise<boolean> {
  if (!derSigB64) return false;
  try {
    const der = decodeStandardBase64(derSigB64);
    return await verifyEcdsaDer(pubSpkiB64, data, der);
  } catch {
    return false;
  }
}
