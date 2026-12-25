/**
 * Shared E2EE & cryptography TypeScript contracts for CryptionChat Web.
 * Strictly aligned with web/docs/SPEC-CRYPTO.md (Android E2EE v2 wire compatibility).
 */

export type E2eeProtocolPrefix = 'DR1:' | 'SK1:' | 'GCM1:';

export type FileStreamFormat = 'CTR2' | 'CTR1' | 'CBC';

/** TOFU fail-closed trust state (TrustedIdentityEntity.kt) */
export type TrustState = 'UNVERIFIED' | 'VERIFIED' | 'KEY_CHANGED';

export type KeyDistributionType =
  | 'sender_key'
  | 'pairwise_rekey'
  | 'sender_key_request'
  | 'pairwise_rekey_request'
  | 'identity_changed';

/** Local device identity keys on curve secp256r1 / NIST P-256 (SPKI / PKCS#8 standard Base64). */
export interface IdentityKeyPair {
  /** Signing identity public key (SPKI DER, standard Base64 with padding). */
  ikSignPubB64: string;
  /** Signing identity private key (PKCS#8 DER, standard Base64 with padding). */
  ikSignPrivB64: string;
  /** DH identity public key (SPKI DER, standard Base64 with padding). */
  ikDhPubB64: string;
  /** DH identity private key (PKCS#8 DER, standard Base64 with padding). */
  ikDhPrivB64: string;
  /** ECDSA SHA256withECDSA DER signature (Base64) over UTF8("CC-IKDH-v1|" + ikDhPubB64). */
  ikDhSigB64: string;
  /** Optional ECDSA DER signature (Base64) over UTF8("CC-IKDH-v2|<userId>|<ikDhPubB64>"). */
  ikDhSigV2B64?: string | null;
  /** Creation timestamp (Unix epoch ms). */
  createdAt: number;
}

/** Local Signed PreKey record (P-256 ECDH). */
export interface SignedPreKey {
  /** Production ID >= 10_000_000. */
  spkId: number;
  /** Public key (SPKI DER, standard Base64). */
  spkPubB64: string;
  /** Private key (PKCS#8 DER, standard Base64). */
  spkPrivB64: string;
  /** ECDSA DER signature (Base64) over UTF8("CC-SPK-v1|<userId>|<spkId>|<spkPubB64>|<spkCreatedAt>"). */
  spkSigB64: string;
  /** Unix epoch milliseconds. */
  spkCreatedAt: number;
}

/** Local One-Time PreKey record (P-256 ECDH). */
export interface OneTimePreKey {
  /** Production ID >= 1_000_000_000. */
  opkId: number;
  /** Public key (SPKI DER, standard Base64). */
  opkPubB64: string;
  /** Private key (PKCS#8 DER, standard Base64). */
  opkPrivB64: string;
  createdAt?: number;
}

/** One-Time PreKey item sent inside `opks_json` to `upload_key_bundle` / `upload_prekeys`. */
export interface OpkUploadItem {
  opk_id: number;
  opk_pub: string;
}

/** Payload sent to `POST api.php` with `action=upload_key_bundle`. */
export interface KeyBundleUploadPayload {
  user_id: number;
  identity_sign_key: string;
  identity_dh_key: string;
  identity_dh_sig: string;
  identity_dh_sig_v2?: string | null;
  spk_id: number;
  spk_pub: string;
  spk_sig: string;
  spk_created_at: number;
  opks_json: string;
}

/** Public identity key tuple returned by `get_identity_keys`. */
export interface PublicIdentityKeys {
  user_id: number;
  identity_sign_key: string;
  identity_dh_key: string;
  identity_dh_sig: string;
  identity_dh_sig_v2?: string | null;
}

/** Remote PreKeyBundle returned by `get_prekey_bundle`. */
export interface PeerBundle {
  user_id: number;
  identity_sign_key: string;
  identity_dh_key: string;
  identity_dh_sig: string;
  identity_dh_sig_v2?: string | null;
  spk_id: number;
  spk_pub: string;
  spk_sig: string;
  spk_created_at: number;
  opk_id?: number | null;
  opk_pub?: string | null;
}

/** Persisted TOFU trust entry per peer (`trusted_identities`). */
export interface TrustRecord {
  peerUserId: number;
  ikSignPubB64: string;
  ikDhPubB64: string;
  /** 64-char lowercase hex from 5200x iterated SHA-256. */
  fingerprintHex: string;
  trustState: TrustState;
  firstSeenAt: number;
  verifiedAt: number | null;
}

export interface TofuEvaluationResult {
  allowed: boolean;
  record: TrustRecord;
  changed: boolean;
}

/** JSON payload embedded as a string inside `RatchetHeader.x3dh`. */
export interface X3dhInitHeader {
  ver: 2;
  ik_sign_a: string;
  ik_dh_a: string;
  ik_dh_sig_a: string;
  ik_dh_sig_v2_a?: string | null;
  ek_a: string;
  spk_id_b: number;
  opk_id_b?: number | null;
  ts: number;
}

/** Decoded JSON header carried inside `DR1:<base64url_nopad(headerBytes)>:<ciphertext>`. */
export interface RatchetHeader {
  /** 16-char lowercase hex session ID. */
  sid: string;
  /** Sender's current DH ratchet public key (SPKI standard Base64). */
  dh: string;
  /** Sending chain message index. */
  n: number;
  /** Previous sending chain length. */
  pn: number;
  /** JSON-encoded `X3dhInitHeader` string (NOT a nested object). */
  x3dh?: string;
}

/** Double Ratchet session state (`RatchetSessionState` in SPEC-CRYPTO.md Â§4.4). */
export interface DoubleRatchetState {
  sessionId: string;
  rootKeyB64: string;
  sendChainKeyB64: string | null;
  recvChainKeyB64: string | null;
  dhSendPrivB64: string;
  dhSendPubB64: string;
  dhRecvPubB64: string;
  ns: number;
  nr: number;
  pn: number;
  /** Map `<dhPubB64>#<n>` -> 32B messageKey standard Base64 (max 64, FIFO). */
  skippedKeys: Record<string, string>;
  adB64?: string | null;
  pendingX3dhInitJson?: string | null;
  initTimestamp: number;
}

/** Parsed `DR1:` wire envelope. */
export interface Dr1Envelope {
  prefix: 'DR1:';
  headerB64Url: string;
  ciphertextB64: string;
  header: RatchetHeader;
  /** Exact UTF-8 bytes of the received header (MUST be used verbatim for AAD). */
  headerBytes: Uint8Array;
  iv: Uint8Array;
  ciphertextWithTag: Uint8Array;
  raw: string;
}

/** Parsed `SK1:` group Sender Key wire envelope. */
export interface Sk1Envelope {
  prefix: 'SK1:';
  groupId: number;
  senderUserId: number;
  chainId: number;
  iteration: number;
  payloadB64: string;
  iv: Uint8Array;
  gcmCiphertextWithTag: Uint8Array;
  ecdsaSigDer: Uint8Array;
  aadBytes: Uint8Array;
  raw: string;
}

/** Group Sender Key state stored under `sk_state_${groupId}_${senderUserId}`. */
export interface SenderKeyRecord {
  groupId: number;
  senderUserId: number;
  chainId: number;
  iteration: number;
  chainKeyB64: string;
  sigPubB64: string;
  /** `null` for imported remote peer keys; PKCS#8 Base64 for our own sender key. */
  sigPrivB64: string | null;
  /** Map `<chainId>#<iteration>` -> 32B messageKey standard Base64 (max 64, FIFO). */
  skippedKeys: Record<string, string>;
}

/** Plaintext JSON distributed via DR1 inside `send_key_distribution` (`dist_type="sender_key"`). */
export interface SenderKeyDistributionMessage {
  ver: 1;
  group_id: number;
  sender_user_id: number;
  chain_id: number;
  iteration: number;
  chain_key_b64: string;
  sig_pub_b64: string;
}

/** Plaintext JSON distributed via DR1 (`dist_type="pairwise_rekey"`). */
export interface PairwiseRekeyPayload {
  type: 'pairwise_rekey';
  uid: number;
  ts: number;
}

/** Signed recovery request sent in plaintext JSON (camelCase per Gson contract). */
export interface KeyRecoveryRequestPayload {
  type: 'sender_key_request' | 'pairwise_rekey_request';
  groupId: number;
  requesterId: number;
  failedChainId: number;
  resetPairwise: boolean;
  timestamp: number;
  sigB64: string;
}

/** Identity change notification sent in plaintext JSON (camelCase per Gson contract). */
export interface IdentityChangedNotice {
  type: 'identity_changed';
  userId: number;
  ikSignPubB64: string;
  ikDhPubB64: string;
  ikDhSigB64: string;
  ikDhSigV2B64?: string | null;
  timestamp: number;
}

/** Distribution record returned by `fetch_key_distributions`. */
export interface KeyDistributionRecord {
  id: number;
  group_id: number;
  sender_id: number;
  epoch: number;
  dist_type: KeyDistributionType | string;
  payload: string;
  created_at: string;
}

/**
 * Attachment metadata JSON encrypted inside `DR1:` / `SK1:` / `GCM1:`.
 * In E2EE v2 uploads, the HTTP multipart `message_type` MUST always be `"file"`.
 */
export interface FileMetadataV2 {
  name: string;
  mime: string;
  size: number;
  duration?: number | null;
  caption?: string | null;
  /** 64 lowercase hex chars (32 random bytes, v2 only). */
  file_key?: string | null;
  /** 32 lowercase hex chars (16 random bytes, v2 only; keep non-empty for Android compatibility). */
  file_iv?: string | null;
  msg_type: 'image' | 'audio' | 'file';
}

/** Decrypted local vault entry matching `dr_vault` (`VaultEntryEntity.kt`). */
export interface EncryptedVaultRecord {
  /** SHA-256 hex digest of the full `DR1:` or `SK1:` ciphertext payload. */
  ciphertextHash: string;
  /** DR `sessionId` or `"sk_<groupId>"`. */
  sessionId: string;
  plaintext: string;
  createdAt: number;
}

/** At-rest AES-256-GCM wrapper for IndexedDB records in Web storage. */
export interface StorageCipherRecord {
  ivB64: string;
  ciphertextB64: string;
  version: number;
}

export interface DerivedAesKeyIv {
  /** 64 lowercase hex chars (32 bytes). */
  keyHex: string;
  /** 32 lowercase hex chars (16 bytes). */
  ivHex: string;
}

/** Parsed `cryptionchat://verify?v=2&uid=<id>&fp=<hex64>` QR payload. */
export interface QrVerifyPayload {
  v: 2;
  uid: number;
  fp: string;
}

export interface SafetyVerificationInfo {
  peerUserId: number;
  trustState: TrustState;
  peerFingerprintHex: string;
  myFingerprintHex: string;
  safetyNumber60: string;
  safetyEmojis: string[];
  qrUri: string;
  verifiedAt: number | null;
}

export const CRYPTO_CONSTANTS = {
  CURVE: 'P-256',
  GCM_IV_LENGTH: 12,
  GCM_TAG_BITS: 128,
  PAD_MAGIC: 'PAD1',
  PAD_BLOCK_SIZE: 128,
  CTR2_CHUNK_SIZE: 65_536,
  CTR2_HMAC_SIZE: 32,
  CTR2_MAX_CHUNK_SIZE: 1_048_576,
  STREAM_IV_LENGTH: 16,
  FINGERPRINT_ITERATIONS: 5200,
  SPK_ROTATION_INTERVAL_MS: 14 * 24 * 60 * 60 * 1000,
  DEFAULT_OPK_BATCH_SIZE: 50,
  LOW_OPK_THRESHOLD: 15,
  MIN_VALID_OPK_ID: 1_000_000_000,
  MIN_VALID_PROD_SPK_ID: 10_000_000,
  MAX_SPK_HISTORY: 30,
  MAX_ARCHIVED_OPKS: 250,
  OPK_ARCHIVE_TTL_MS: 30 * 24 * 60 * 60 * 1000,
  OPK_REPLAY_CACHE_TTL_MS: 60 * 1000,
  MAX_SKIPPED_KEYS: 64,
  RECOVERY_COOLDOWN_MS: 15_000,
  RECOVERY_BACKOFF_SCHEDULE_MS: [15_000, 60_000, 300_000, 900_000] as readonly number[],
  RECOVERY_MAX_ATTEMPTS: 6,
  RECOVERY_MAX_AGE_MS: 24 * 60 * 60 * 1000,
  RECOVERY_MAX_FUTURE_SKEW_MS: 5 * 60 * 1000,
  DEVICE_ID_SALT: 'YOUR_STATIC_HARDWARE_SALT',
  PANIC_CODE_PREFIX: 'CryptionChat-Panic-v1:',
} as const;
