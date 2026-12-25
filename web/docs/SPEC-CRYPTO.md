# CryptionChat Web â€” Cryptography & E2EE Protocol Specification

> Source of truth: Android Kotlin implementation in `app/src/main/java/com/lollo1344/cryptionchat/` (read-only audit).
> Goal: **100% wire-level interoperability** between CryptionChat Web (WebCrypto API / TypeScript) and CryptionChat Android (JCA / Gson).

---

## 0. Protocol Overview & Wire Prefixes

CryptionChat supports **E2EE v2** (current default) and **E2EE v1 / legacy** decryption fallbacks:

| Scope | Protocol / Prefix | Auth / Integrity | Forward Secrecy | Source File |
|---|---|---|---|---|
| 1-to-1 text & attachment metadata (v2) | `DR1:` (X3DH + Double Ratchet) | AES-256-GCM (128-bit tag) + AAD (`headerBytes \|\| adBytes`) | Yes (per-message chain key + DH ratchet) | `X3dhHelper.kt`, `DoubleRatchetHelper.kt` |
| Group text & attachment metadata (v2) | `SK1:` (Sender Keys) | AES-256-GCM (128-bit tag) + AAD + ECDSA P-256 sig | Yes (per-message symmetric chain key) | `SenderKeyHelper.kt` |
| Direct / WebRTC signaling / v1 text | `GCM1:` (string) | AES-256-GCM (128-bit tag), no AAD, `PAD1` padded | No | `EncryptionHelper.kt`, `CallManager.kt` |
| Raw `ByteArray` encryption | `GCM1:` (binary) | AES-256-GCM (128-bit tag), no AAD, **NO `PAD1`** | No | `EncryptionHelper.kt` |
| Legacy text fallback (decrypt only) | *(no prefix, Base64)* | AES-256-CBC/PKCS#5(PKCS#7) | No | `EncryptionHelper.kt` |
| File & voice attachments (current) | Binary magic `CTR2` | Chunked AES-256-CTR + HMAC-SHA256 (Encrypt-then-MAC) | Per-file random 32B key in v2 | `EncryptionHelper.kt`, `BackgroundUploadManager.kt` |
| File attachments (legacy decrypt) | Binary magic `CTR1` | AES-256-CTR (unauthenticated) | No | `EncryptionHelper.kt` |
| File attachments (legacy decrypt) | *(no magic)* | AES-256-CBC/PKCS#5(PKCS#7) | No | `EncryptionHelper.kt` |
| Key verification QR | `cryptionchat://verify?v=2&uid=<id>&fp=<hex64>` | 5200Ã— iterated SHA-256 fingerprint | N/A | `ChatActivity.kt`, `EcdhHelper.kt`, `QrCodeHelper.kt` |

---

## 1. Primitives, Curves, Encodings & Byte Layouts

### 1.1 Elliptic Curve & Key Formats

Source: `EcdhHelper.kt`

- **Curve**: `secp256r1` (NIST `P-256`, `prime256v1`, OID `1.2.840.10045.3.1.7`).
  - Both ECDH and ECDSA use **P-256** (`secp256r1`). X25519/Ed25519 are **NOT** used anywhere.
- **Wire encoding of keys**:
  - **Public keys**: X.509 `SubjectPublicKeyInfo` (SPKI) DER, encoded as **standard Base64 with `=` padding, no newlines** (`Base64.getEncoder().encodeToString(keyPair.public.encoded)`).
    - WebCrypto equivalent: `subtle.exportKey("spki", publicKey)` / `subtle.importKey("spki", bytes, ...)`.
  - **Private keys**: PKCS#8 `PrivateKeyInfo` DER, encoded as **standard Base64 with `=` padding, no newlines**.
    - WebCrypto equivalent: `subtle.exportKey("pkcs8", privateKey)` / `subtle.importKey("pkcs8", bytes, ...)`.
  - Note: Android `IdentityKeyManager` / `EcdhHelper` uses **separate key pairs** for signing (`IK_sign`) and DH (`IK_dh`), both on `secp256r1`. Sender Keys also use a dedicated `secp256r1` ECDSA key pair (`sig_pub_b64` / `sig_priv_b64`).
- **ECDH raw shared secret** (`EcdhHelper.computeRawSharedSecret`):
  - Java `KeyAgreement.getInstance("ECDH").generateSecret()` returns the **32-byte big-endian X-coordinate**, left-padded with `0x00` to 32 bytes.
  - WebCrypto equivalent: `new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: peerPubKey }, myPrivKey, 256))`.
- **ECDSA signature** (`EcdhHelper.signData` / `verifySignature`):
  - Algorithm: `SHA256withECDSA`.
  - **Wire format on Android**: **ASN.1 DER** `SEQUENCE { INTEGER r, INTEGER s }`, encoded as standard Base64 (or raw bytes inside `SK1:` envelope).
  - **CRITICAL WebCrypto mismatch**: WebCrypto produces/expects **IEEE P1363** fixed 64-byte `r || s`! See **Section 7.1** for exact DER â†” P1363 conversion code.

### 1.2 SafeBase64 Validation Rules

Source: `SafeBase64.kt`

- `DEFAULT_MAX_INPUT_CHARS = 4 * 1024 * 1024` (4 MiB chars).
- **`decodeStandard(input)`**:
  - Alphabet: `[A-Za-z0-9+/]`, optional trailing `=` padding (max 2 `=`).
  - Reject if `length > maxInputChars`, `length % 4 === 1`, non-trailing `=`, invalid char, or `paddingCount > 0 && length % 4 !== 0`.
  - Empty string returns empty `Uint8Array(0)`.
- **`decodeUrlSafe(input)`**:
  - Alphabet: `[A-Za-z0-9-_]`, same length/padding checks.
  - Android encodes Base64URL **without padding** (`Base64.getUrlEncoder().withoutPadding()`).
- **`decodeStandardLenientWhitespace(input)`**:
  - Used **only** for legacy AES-CBC string decryption fallback; checks `input.length <= maxInputChars`, strips `\n`, `\r`, `' '`, `\t`, then runs `decodeStandard`.

### 1.3 Key Derivation Functions

#### HKDF-SHA256 (`EcdhHelper.hkdfSha256`)

Standard RFC 5869 Extract + Expand using HMAC-SHA256:
- If `salt` is empty (`salt.length === 0`), Android substitutes `new Uint8Array(32)` (32 zero bytes).
- `PRK = HMAC-SHA256(key = effectiveSalt, msg = ikm)`
- `T(0) = empty`, `T(i) = HMAC-SHA256(key = PRK, msg = T(i-1) || info || uint8(i))` for `i = 1, 2, ...`
- Concatenate `T(1) || T(2) || ...` and truncate to `outputLength` bytes (default 64).
- All HKDF usages across the protocol:

| Usage | `ikm` | `salt` | `info` (UTF-8) | `outputLength` | Output Split |
|---|---|---|---|---|---|
| Legacy/Call ECDH shared AES key (`EcdhHelper.computeSharedAesKey`) | 32B ECDH raw | `"CryptionChat-ZK-Salt-v2"` | `"CryptionChat-ZK-Key-v2"` | `48` | `[0..32)` â†’ `keyHex` (64 lower hex), `[32..48)` â†’ `ivHex` (32 lower hex) |
| X3DH shared secret (`X3dhHelper.deriveSharedSecret`) | `0xFF[32] \|\| dh1 \|\| dh2 \|\| dh3 [\|\| dh4]` | `0x00[32]` | `"CryptionChat-X3DH-v1"` | `32` | `SK` (initial DR root key) |
| DR Root KDF (`DoubleRatchetHelper.kdfRootKey`) | `dhOut` (32B ECDH raw) | `rootKey` (32B) | `"CryptionChat-DR-RK-v1"` | `64` | `[0..32)` â†’ `newRootKey`, `[32..64)` â†’ `newChainKey` |
| Legacy DR Init (`DoubleRatchetHelper.initSession`) | `sharedSecret` (32B ECDH raw) | `SHA-256(UTF8(orderedPair))` where `orderedPair = a <= b ? "$a\|$b" : "$b\|$a"` | `"CryptionChat-DR-Init-v1"` | `64` | `[0..32)` â†’ `rk0`, `[32..64)` â†’ `ckRespToInit` |
| File stream `CTR2` (`EncryptionHelper.deriveCtr2Keys`) | `masterKey` (32B from `keyHex`) | `fileIv` (16B random header IV) | `"CryptionChat-CTR2-v1"` | `64` | `[0..32)` â†’ `encKey`, `[32..64)` â†’ `macKey` |

#### Symmetric Chain KDF (`DoubleRatchetHelper.kdfChainKey` & `SenderKeyHelper.kdfChainKey`)

```
messageKey   = HMAC-SHA256(key = chainKey, msg = [0x01])   // 32 bytes
nextChainKey = HMAC-SHA256(key = chainKey, msg = [0x02])   // 32 bytes
```

#### PBKDF2?

- **PBKDF2 is NOT used** in Android source code. Password login/register/reset send passwords over HTTPS to `api.php` (verified in `ApiService.kt`, `LoginActivity.kt`, `ForgotPasswordActivity.kt`, `ResetPasswordActivity.kt`).
- Panic code uses salted SHA-256 (see Section 6.2).
- Device ID uses salted SHA-256 (see Section 6.3).

### 1.4 `PAD1` Length-Hiding Padding (`EncryptionHelper.applyPadding` / `removePadding`)

Constants: `PAD_MAGIC = "PAD1"` (US-ASCII, 4 bytes), `PAD_BLOCK_SIZE = 128`.

- **Apply**:
  ```
  headerAndDataLen = 4 + 4 + data.length
  paddedLen        = Math.ceil(headerAndDataLen / 128) * 128
  layout           = "PAD1" (4B) || uint32BE(data.length) (4B) || data || crypto.getRandomValues(paddedLen - headerAndDataLen)
  ```
  *(Example: 1..120 byte plaintexts all pad to exactly 128 bytes.)*
- **Remove**:
  - If `data.length < 8` or first 4 bytes != `"PAD1"`, return `data` unchanged (backwards compatibility).
  - Read `payloadLen = int32BE(data[4..8])`.
  - If `payloadLen < 0` or `8 + payloadLen > data.length`, return `data` unchanged.
  - Otherwise return `data.slice(8, 8 + payloadLen)`.

### 1.5 `GCM1:` Cipher Formats (`EncryptionHelper.kt`)

Constants: `GCM_PREFIX = "GCM1:"`, `GCM_IV_LENGTH = 12` (bytes), `GCM_TAG_LENGTH = 128` (bits = 16 bytes).

1. **String `GCM1:` (`encryptDirect` / `encrypt` without active DR session)**
   - Plaintext UTF-8 bytes â†’ `applyPadding` (`PAD1`, 128B blocks).
   - Generate random 12-byte IV.
   - `ciphertextWithTag = AES-256-GCM(key = hexToBytes(keyHex), iv = iv, plaintext = padded, tagLength = 128, aad = none)`.
   - Output string: `"GCM1:" + base64Standard(iv[12] || ciphertextWithTag)`.
   - Note: Control packets starting with `"[ZK_ECDH]:"` or `"[ZK_EXCHANGE]:"` bypass DR in `EncryptionHelper.encrypt` and use `encryptDirect`.
   - WebRTC call signaling (`CallManager.kt:632`) always uses `encryptDirect` (never advances DR) and decrypts with `EncryptionHelper.decrypt`.
2. **Binary `GCM1:` (`encrypt(ByteArray)` / `decrypt(ByteArray)`)**
   - **NO `PAD1` padding!**
   - Output bytes: `ASCII("GCM1:") (5B) || iv (12B) || ciphertextWithTag`.
   - Decrypt checks prefix `"GCM1:"` and `data.length >= 17`; otherwise falls back to AES-256-CBC/PKCS#7.
3. **Legacy String Fallback (decrypt only)**
   - `decoded = SafeBase64.decodeStandardLenientWhitespace(value)`
   - `AES-256-CBC` with PKCS#7 padding (`key = hexToBytes(keyHex)`, `iv = hexToBytes(ivHex)`), UTF-8 decode.

---

## 2. Identity Keys, PreKeys, Server Publish Payloads & Verification

Source: `IdentityKeyManager.kt`, `E2eeSessionOrchestrator.kt`, `EcdhHelper.kt`, `ApiService.kt`, `DataModels.kt`, `TrustedIdentityEntity.kt`, `ChatActivity.kt`.

### 2.1 Constants & Key Rotation Rules

| Constant | Value | Meaning |
|---|---|---|
| `SPK_ROTATION_INTERVAL_MS` | `14 * 24 * 60 * 60 * 1000` (`1_209_600_000`) | Signed PreKey rotation every 14 days |
| `DEFAULT_OPK_BATCH_SIZE` | `50` | Initial/replenish batch of One-Time PreKeys |
| `LOW_OPK_THRESHOLD` | `15` | Trigger OPK replenishment when server or local count `< 15` |
| `MIN_VALID_OPK_ID` | `1_000_000_000` | Production OPK IDs start at `1_000_000_000 + max(1, floor(nowSec % 10_000_000)) * 100 + 1` |
| `MIN_VALID_PROD_SPK_ID` | `10_000_000` | Production SPK IDs start at `max(1, floor(nowSec % 10_000_000)) * 10 + 1` |
| `MAX_SPK_HISTORY` | `30` | Keep last 30 SPKs locally to decrypt delayed handshakes |
| `MAX_ARCHIVED_OPKS` | `250` | Archived OPKs kept when migrating old IDs |
| `RECOVERY_COOLDOWN_MS` | `15_000` | Cooldown per `$type:$groupId:$peerUserId` |

> **Web multi-device / key-ID note**: If the user logs into Web **for an account that already has Android keys uploaded**, uploading a brand-new `IK_sign` / `IK_dh` bundle to the server **WILL trigger `STATE_KEY_CHANGED` (TOFU fail-closed) on every Android peer**! See Section 7.5 for architectural warning & UX handling. When generating keys on Web, follow the same SPK/OPK ID ranges above so server & peer validation succeed identically.

### 2.2 Local Key Bundle Generation & Signatures

All signatures are `SHA256withECDSA` encoded as DER â†’ standard Base64 (with `=`).

1. **`IK_sign`**: P-256 key pair (`ik_sign_priv`, `ik_sign_pub`).
2. **`IK_dh`**: P-256 key pair (`ik_dh_priv`, `ik_dh_pub`).
3. **`ik_dh_sig`** (`IdentityKeyManager.buildIkDhSignedData`):
   ```
   data = UTF8("CC-IKDH-v1|" + ikDhPubB64)
   ik_dh_sig = Sign_ECDSA_DER(ik_sign_priv, data)
   ```
4. **`SPK`** (`IdentityKeyManager.buildSpkSignedData`):
   - Generate P-256 key pair (`spk_priv`, `spk_pub`), `spk_id >= MIN_VALID_PROD_SPK_ID`, `spk_created_at = Date.now()` (Unix epoch ms).
   ```
   data = UTF8("CC-SPK-v1|" + userId + "|" + spkId + "|" + spkPubB64 + "|" + spkCreatedAt)
   spk_sig = Sign_ECDSA_DER(ik_sign_priv, data)
   ```
5. **`OPK` pool**: 50 P-256 key pairs, incrementing `opk_id` starting from `defaultInitialOpkId()`.
   - Upload JSON (`opks_json`) is an array of:
     ```json
     [
       { "opk_id": 1000001201, "opk_pub": "<SPKI Base64>" }
     ]
     ```

### 2.3 Server Publish & Fetch API Payloads (`POST api.php`, `application/x-www-form-urlencoded`)

| Action | Request Fields | Response `data` Shape |
|---|---|---|
| `upload_key_bundle` | `action`, `user_id`, `identity_sign_key`, `identity_dh_key`, `identity_dh_sig`, `spk_id`, `spk_pub`, `spk_sig`, `spk_created_at` (ms), `opks_json` | `BaseResponse { status, message }` |
| `upload_prekeys` | `action`, `user_id`, `opks_json` | `BaseResponse` |
| `get_prekey_count` | `action`, `user_id` | `{ count: number }` |
| `get_prekey_bundle` | `action`, `user_id`, `target_user_id` | `{ user_id, identity_sign_key, identity_dh_key, identity_dh_sig, spk_id, spk_pub, spk_sig, spk_created_at, opk_id?: number \| null, opk_pub?: string \| null }` |
| `get_identity_keys` | `action`, `user_id`, `target_user_ids_json` (JSON array of ints) | `Array<{ user_id, identity_sign_key, identity_dh_key, identity_dh_sig }>` |
| `send_key_distribution` | `action`, `user_id`, `group_id`, `recipient_id`, `epoch` (default `1`), `dist_type` (default `"sender_key"`), `payload` | `BaseResponse` |
| `fetch_key_distributions` | `action`, `user_id`, `group_id` (default `0` for all) | `Array<{ id: number, group_id: number, sender_id: number, epoch: number, dist_type: string, payload: string, created_at?: string \| null }>` |
| `ack_key_distribution` | `action`, `user_id`, `distribution_ids_json` (JSON array of longs) | `BaseResponse` |

### 2.4 Remote Bundle Verification (`IdentityKeyManager.verifyRemoteBundle`)

Before pinning or initiating X3DH, ALL checks must pass:
1. `user_id > 0`.
2. `identity_sign_key`, `identity_dh_key`, `spk_pub` are valid SPKI P-256 public keys.
3. If `opk_pub` is present and non-blank, it is a valid SPKI P-256 public key.
4. `verify(identity_sign_key, UTF8("CC-IKDH-v1|" + identity_dh_key), identity_dh_sig) === true`.
5. `verify(identity_sign_key, UTF8("CC-SPK-v1|" + user_id + "|" + spk_id + "|" + spk_pub + "|" + spk_created_at), spk_sig) === true`.

### 2.5 TOFU Fail-Closed Trust States (`TrustedIdentityEntity.kt`)

States stored per `peerUserId`:
- `"UNVERIFIED"`: First contact pinned (`allowed = true`, `verifiedAt = null`).
- `"VERIFIED"`: User manually verified via Safety Number/QR (`allowed = true`, `verifiedAt = nowMs`).
- `"KEY_CHANGED"`: Peer's `ikSignPubB64` OR `ikDhPubB64` differs from pinned record (`allowed = false`, `verifiedAt = null`).
  - **Fail-closed**: overwrite stored keys/fingerprint with the new keys, set `trustState = "KEY_CHANGED"`, block ALL sends, X3DH initiations, X3DH accepts, calls, and recovery requests for that peer until the user explicitly chooses:
    - Confirm & verify (`confirmVerifiedIdentity`) â†’ `"VERIFIED"`, `verifiedAt = nowMs`, then clear stale DR sessions (keeping vault) & clear `sk_dist_<groupId>_<peerId>`.
    - Accept key change (`acceptKeyChange`) â†’ `"UNVERIFIED"`, `verifiedAt = null`, then clear stale DR sessions (keeping vault) & clear `sk_dist_<groupId>_<peerId>`.

### 2.6 Identity Fingerprint, Safety Number, Safety Emojis & QR Format

Source: `EcdhHelper.kt`, `ChatActivity.kt:4587-4597`, `ChatActivity.kt:4893-4943`

1. **Identity Fingerprint (`computeIdentityFingerprintBytes` / `computeIdentityFingerprint`)**:
   - `FINGERPRINT_ITERATIONS = 5200`
   - `material = UTF8("CC-ID-v1|" + userId + "|" + ikSignPubB64 + "|" + ikDhPubB64)`
   - `hash = SHA-256(material)` (iteration 0)
   - For `i = 1` to `5199` (5199 more rounds, **5200 total**):
     `hash = SHA-256(hash || material)`
   - Hex string: 64 **lowercase** hex characters.

2. **Canonical Pair Ordering (`canonicalOrderedFingerprints`)**:
   ```ts
   const fpA = await computeIdentityFingerprint(uidA, ikSignA, ikDhA);
   const fpB = await computeIdentityFingerprint(uidB, ikSignB, ikDhB);
   const aFirst = uidA !== uidB ? uidA < uidB : fpA <= fpB; // lexicographical UTF-16 compare
   const [firstFp, secondFp] = aFirst ? [fpA, fpB] : [fpB, fpA];
   ```

3. **60-Digit Safety Number (`getSafetyNumber60Digits`)**:
   - `digest = SHA-512(UTF8("CC-SN-v1|" + firstFp + "|" + secondFp))` (64 bytes).
   - For `i = 0..11` (12 blocks, bytes `0..59`):
     - `offset = i * 5`
     - `value = uint40BE(digest[offset..offset+5])` (use `BigInt` in JS! Never 32-bit bitwise ops!)
     - `block = String(value % 100000n).padStart(5, "0")`
   - Canonical string: `blocks.join(" ")` (regex: `^\d{5}( \d{5}){11}$`).
   - UI display: 3 lines of 4 blocks separated by double space (`"  "`).

4. **11 Safety Emojis / 66-bit (`getSafetyEmojis66Bit`)**:
   - `digest = SHA-256(UTF8("CC-SE-v1|" + firstFp + "|" + secondFp))` (32 bytes).
   - Extract 11 consecutive 6-bit unsigned integers MSB-first (first 66 bits of `digest`), each indexing into `SAFETY_EMOJIS[0..63]`:
   ```ts
   const SAFETY_EMOJIS: readonly string[] = [
     "ðŸ¶", "ðŸ±", "ðŸ­", "ðŸ¹", "ðŸ°", "ðŸ¦Š", "ðŸ»", "ðŸ¼",
     "ðŸ¨", "ðŸ¯", "ðŸ¦", "ðŸ®", "ðŸ·", "ðŸ¸", "ðŸµ", "ðŸ”",
     "ðŸ§", "ðŸ¦", "ðŸ¤", "ðŸ¦†", "ðŸ¦…", "ðŸ¦‰", "ðŸ¦‡", "ðŸº",
     "ðŸ—", "ðŸ´", "ðŸ¦„", "ðŸ", "ðŸ›", "ðŸ¦‹", "ðŸŒ", "ðŸž",
     "ðŸœ", "ðŸ¦Ÿ", "ðŸ¢", "ðŸ", "ðŸ™", "ðŸ¦‘", "ðŸ¦", "ðŸ¦€",
     "ðŸ¡", "ðŸ ", "ðŸŸ", "ðŸ¬", "ðŸ³", "ðŸ¦ˆ", "ðŸŠ", "ðŸ…",
     "ðŸ†", "ðŸ¦“", "ðŸ¦", "ðŸ¦§", "ðŸ˜", "ðŸ¦›", "ðŸ¦", "ðŸª",
     "ðŸ«", "ðŸ¦’", "ðŸ¦˜", "ðŸƒ", "ðŸ‚", "ðŸ„", "ðŸŽ", "ðŸ–",
   ]; // exact 64 elements from EcdhHelper.kt:25-34
   ```
   - Legacy 4-emoji helper `getSafetyEmojis(keyHex)`: `hash = SHA-256(UTF8(keyHex))`, for `i = 0..3`: `SAFETY_EMOJIS[hash[i] % 64]`.

5. **QR Code Verification URI**:
   - Payload format:
     ```
     cryptionchat://verify?v=2&uid=<myUserId>&fp=<my64CharLowercaseHexFingerprint>
     ```
   - Rendered at 420Ã—420 black modules on white background.
   - Scanner validation (`handleZkQrCode`):
     - Scheme must be `"cryptionchat"`, host `"verify"`.
     - `v === 2`, `uid > 0`, `fp` trimmed lowercase non-empty.
     - If `expectedPeer > 0`, `uid === expectedPeer`.
     - Fetch/read peer's `TrustedIdentityEntity`, compare `peer.fingerprintHex.toLowerCase() === scannedFp`.
     - On match: call `confirmVerifiedIdentity(uid)` (sets `STATE_VERIFIED`).
   - *(Note: Group invite QR codes in `MainActivity.kt:3116` use `https://your-server.example.com/CryptionChat/join.php?code=<groupCode>` at 512Ã—512.)*

---

## 3. X3DH Session Initiation & Responder Derivation

Source: `X3dhHelper.kt`

### 3.1 `X3dhInitHeader` JSON Wire Format

Embedded as a **JSON-encoded string** inside `RatchetHeader.x3dh` (NOT a nested JSON object!).

```json
{
  "ver": 2,
  "ik_sign_a": "<Alice IK_sign SPKI Base64>",
  "ik_dh_a": "<Alice IK_dh SPKI Base64>",
  "ik_dh_sig_a": "<Alice ik_dh_sig DER Base64>",
  "ek_a": "<Alice ephemeral EK_A SPKI Base64>",
  "spk_id_b": 1734951231,
  "opk_id_b": 1000001201,
  "ts": 1734951234567
}
```
- `opk_id_b`: omitted when null (no OPK used). Gson omits nulls by default.
- `ver`: MUST be `2`.
- `ts`: Unix epoch milliseconds (`System.currentTimeMillis()`). Used by `E2eeSessionOrchestrator.decryptPairwiseMessage` to detect older historical handshakes (`incomingInitTs < currentInitTs`).

> **Gson HTML-escaping note**: Java's default `Gson().toJson(...)` escapes `=` as `\u003d` in JSON strings (so Base64 padding `=` appears as `\u003d` inside Android-produced JSON). `JSON.parse()` handles `\u003d` transparently, and when verifying AAD in Double Ratchet you MUST pass the **exact decoded UTF-8 bytes of the received header**, NEVER re-serialize the parsed object. When Web sends, standard `JSON.stringify` without escaping is completely valid for Android's Gson parser.

### 3.2 Associated Data (`computeAssociatedData`)

```
AD = SHA-256(UTF8("CC-X3DH-AD-v1|" + ikSignA + "|" + ikDhA + "|" + ikSignB + "|" + ikDhB))   // 32 bytes
```

### 3.3 Shared Secret Derivation (`deriveSharedSecret`)

```
F    = 32 bytes filled with 0xFF
IKM  = F || dh1 || dh2 || dh3 || (dh4 if OPK used)
SK   = HKDF-SHA256(ikm = IKM, salt = 32 bytes of 0x00, info = UTF8("CryptionChat-X3DH-v1"), outputLength = 32)
```

### 3.4 Initiator (Alice) â€” Step-by-Step

1. Verify Bob's `RemotePreKeyBundle` (Section 2.4).
2. Run TOFU `evaluateOrPinIdentity(bob.userId, bob.ikSignPubB64, bob.ikDhPubB64)`; abort if `!allowed`.
3. Load Alice's local identity `(ikSign, ikDh, ikDhSig)`.
4. Generate **two** fresh P-256 ECDH key pairs:
   - `ekA` (ephemeral X3DH key)
   - `ratchetPairA` (initial Double Ratchet DH sending key)
5. Compute raw 32-byte ECDH secrets:
   - `dh1 = ECDH(alice.ikDhPriv, bob.spkPub)`
   - `dh2 = ECDH(ekA.priv, bob.ikDhPub)`
   - `dh3 = ECDH(ekA.priv, bob.spkPub)`
   - `useOpk = bob.opkId != null && bob.opkId >= 1_000_000_000 && Boolean(bob.opkPub)`
   - `dh4 = useOpk ? ECDH(ekA.priv, bob.opkPub) : null`
6. Compute `SK = deriveSharedSecret(dh1, dh2, dh3, ...(dh4 ? [dh4] : []))`.
7. Compute `AD = computeAssociatedData(alice.ikSignPub, alice.ikDhPub, bob.ikSignPub, bob.ikDhPub)`.
8. Build `x3dhInitHeaderJson = JSON.stringify({ ver: 2, ik_sign_a, ik_dh_a, ik_dh_sig_a, ek_a: ekA.pub, spk_id_b: bob.spkId, ...(useOpk ? { opk_id_b: bob.opkId } : {}), ts: nowMs })`.
9. Initialize Double Ratchet as **initiator** (`sessionAliasKey = "pw_" + bob.userId`):
   - `sessionId = HMAC-SHA256(key = SK, msg = UTF8("CC-DR-SID-v2|") || AD).hex().slice(0, 16)`
   - `dhOut = ECDH(ratchetPairA.priv, bob.spkPub)`
   - `(rk1, cks) = kdfRootKey(SK, dhOut)`
   - Initial state: `rootKey = rk1`, `sendChainKey = cks`, `recvChainKey = null`, `dhSend = ratchetPairA`, `dhRecvPub = bob.spkPub`, `ns = 0`, `nr = 0`, `pn = 0`, `adB64 = base64Std(AD)`, `pendingX3dhInitJson = x3dhInitHeaderJson`, `initTimestamp = nowMs`.

### 3.5 Responder (Bob) â€” Step-by-Step

Triggered when receiving a `DR1:` payload whose `RatchetHeader.x3dh` is non-null and existing primary/alt session cannot decrypt it (`E2eeSessionOrchestrator.decryptPairwiseMessage`).

1. Parse `header = JSON.parse(x3dhInitHeaderJson)`. Require `header.ver === 2` and non-blank `ik_sign_a`, `ik_dh_a`, `ik_dh_sig_a`, `ek_a`.
2. Verify `ECDSA_Verify(header.ik_sign_a, UTF8("CC-IKDH-v1|" + header.ik_dh_a), header.ik_dh_sig_a) === true`.
3. Run TOFU `evaluateOrPinIdentity(peerUserId, header.ik_sign_a, header.ik_dh_a)`; abort if `!allowed`.
4. Look up Bob's `SignedPreKeyRecord` matching `header.spk_id_b` (check current â†’ previous â†’ history of 30).
5. If `header.opk_id_b != null`:
   - Consume and **immediately delete** OPK `header.opk_id_b` (active store â†’ archive).
   - Cache in memory under `"$myUserId|$peerUserId|${header.ek_a}|${header.opk_id_b}"` (max 64 entries) so duplicate deliveries of the exact same handshake still succeed without allowing OPK replay by a different `ek_a`.
6. Compute raw 32-byte ECDH secrets:
   - `dh1 = ECDH(spkB.priv, header.ik_dh_a)`
   - `dh2 = ECDH(bob.ikDhPriv, header.ek_a)`
   - `dh3 = ECDH(spkB.priv, header.ek_a)`
   - `dh4 = opkB ? ECDH(opkB.priv, header.ek_a) : null`
7. Compute `SK = deriveSharedSecret(...)` and `AD = computeAssociatedData(header.ik_sign_a, header.ik_dh_a, bob.ikSignPub, bob.ikDhPub)`.
8. Initialize Double Ratchet as **responder**:
   - `sessionId = HMAC-SHA256(key = SK, msg = UTF8("CC-DR-SID-v2|") || AD).hex().slice(0, 16)`
   - Initial state: `rootKey = SK`, `sendChainKey = null`, `recvChainKey = null`, `dhSend = spkB`, `dhRecvPub = ""`, `ns = 0`, `nr = 0`, `pn = 0`, `adB64 = base64Std(AD)`, `pendingX3dhInitJson = null`, `initTimestamp = header.ts > 0 ? header.ts : Date.now()`.
9. Immediately decrypt the triggering `DR1:` payload with this new session. Because `header.dh` (`ratchetPairA.pub`) !== `""`, `performDhRatchet` runs automatically on receive (skipping `skipMessageKeys` since `recvChainKey` is `null`), deriving `recvChainKey` and generating Bob's new sending ratchet pair + `sendChainKey`.

### 3.6 Simultaneous Init & Historical Handshake Handling (`E2eeSessionOrchestrator.decryptPairwiseMessage`)

- Primary session alias: `"pw_" + peerUserId`.
- Backup/alternate session alias: `"pw_rx_" + peerUserId` (for simultaneous X3DH init or rekey transition).
- Storage key hash: `SHA-256(sessionAliasKey).hex()` (64 lowercase hex chars).
- Decrypt order:
  1. Vault fast-path lookup by `SHA-256(drPayload).hex()`.
  2. Try `primaryKey` (`pw_<peerId>`).
  3. Try `altKey` (`pw_rx_<peerId>`) if active.
  4. Check in-memory `failedX3dhPayloads` set (max 512 hashes).
  5. If `extractX3dhInitHeader(drPayload)` is non-null:
     - If `primaryKey` active and `incomingInitTs > 0 && currentInitTs > 0 && incomingInitTs < currentInitTs`: test decrypt in ephemeral alias `"pw_hist_<peerId>_<hash12>"`, immediately delete ephemeral alias (keeping vault entry on success).
     - Else: snapshot `prevPrimaryJson` and `prevAltJson`, move `primaryKey` â†’ `altKey`, reset `primaryKey`, call `X3dhHelper.acceptSession(..., primaryKey)`, decrypt. If decrypt fails, restore `prevPrimaryJson` and `prevAltJson` and cache hash in `failedX3dhPayloads` (only if peer is not blocked by TOFU).

---

## 4. Double Ratchet State Machine & Wire Format

Source: `DoubleRatchetHelper.kt`

### 4.1 Wire Envelope Format (`DR1:`)

```
DR1:<base64url_nopad(headerBytes)>:<base64_std(iv12 || gcmCiphertextWithTag16)>
```

- Notice the **mixed Base64 encodings**:
  - Header part: **Base64URL without padding** (`-` and `_`, no `=`).
  - Ciphertext part: **Standard Base64 with padding** (`+` and `/`, with `=`).
- Separator: colon `:` (`split` with limit 3 / `indexOf(':')` after stripping `"DR1:"`).

### 4.2 `RatchetHeader` JSON

```json
{
  "sid": "0123456789abcdef",
  "dh": "<sender current dhSendPub SPKI Base64>",
  "n": 0,
  "pn": 0,
  "x3dh": "{\"ver\":2,\"ik_sign_a\":\"...\",...}"
}
```
- `sid`: 16-char lowercase hex session ID.
  - X3DH sessions: `HMAC-SHA256(key = SK, msg = UTF8("CC-DR-SID-v2|") || AD).hex().slice(0, 16)`.
  - Legacy `initSession`: `SHA-256(UTF8(pubA <= pubB ? "$pubA\|$pubB" : "$pubB\|$pubA")).hex().slice(0, 16)`.
- `x3dh`: Included while `session.ns === 0 || session.pendingX3dhInitJson !== null`; **omitted** once `pendingX3dhInitJson` is cleared (which happens upon the initiator's first successful `decryptMessage` from the responder!).

### 4.3 AAD Construction (`buildAad`)

- If `session.adB64` is null/blank (legacy `initSession`): `AAD = headerBytes` (exact UTF-8 bytes from decoded header).
- If `session.adB64` is present (X3DH session): `AAD = headerBytes || base64StdDecode(session.adB64)` (header bytes concatenated with the 32-byte raw X3DH AD).

### 4.4 State Schema (`RatchetSessionState`)

```ts
interface RatchetSessionState {
  sessionId: string;                    // 16 hex chars
  rootKeyB64: string;                   // 32B standard Base64
  sendChainKeyB64: string | null;       // 32B standard Base64
  recvChainKeyB64: string | null;       // 32B standard Base64
  dhSendPrivB64: string;                // PKCS#8 DER standard Base64
  dhSendPubB64: string;                 // SPKI DER standard Base64
  dhRecvPubB64: string;                 // SPKI DER standard Base64 ("" before first msg on responder)
  ns: number;                           // sending chain message index
  nr: number;                           // receiving chain message index
  pn: number;                           // previous sending chain length
  skippedKeys: Record<string, string>;  // "<dhPubB64>#<n>" -> messageKey 32B Base64 (max 64, FIFO)
  adB64?: string | null;                // 32B X3DH AD standard Base64
  pendingX3dhInitJson?: string | null;  // kept on outgoing msgs until first inbound decrypt succeeds
  initTimestamp: number;                // Unix ms
}
```

### 4.5 Encrypt Algorithm

1. Require `session.sendChainKeyB64 != null`.
2. `(nextSendCk, messageKey) = kdfChainKey(decodeB64(session.sendChainKeyB64))`.
3. Build `header = { sid, dh: dhSendPubB64, n: ns, pn, ...(ns === 0 || pendingX3dhInitJson ? { x3dh: pendingX3dhInitJson } : {}) }`.
4. `headerBytes = UTF8(JSON.stringify(header))`.
5. `aadBytes = buildAad(headerBytes, session.adB64)`.
6. `iv = randomBytes(12)`.
7. `paddedPlain = applyPadding(UTF8(plaintext))` (`PAD1`, 128B blocks).
8. `gcmCiphertextWithTag = AES-256-GCM-Encrypt(key = messageKey, iv = iv, plaintext = paddedPlain, aad = aadBytes, tagLength = 128)`.
9. `drPayload = "DR1:" + base64UrlNoPad(headerBytes) + ":" + base64Std(iv || gcmCiphertextWithTag)`.
10. **Commit state only after encryption succeeds**: `sendChainKeyB64 = base64Std(nextSendCk)`, `ns += 1`, persist state.
11. Store `(SHA-256(drPayload).hex(), session.sessionId, plaintext)` in local encrypted vault. Zero `messageKey` / `nextSendCk`.

### 4.6 Decrypt Algorithm

1. Check vault fast-path by `payloadHash = SHA-256(drPayload).hex()`.
2. Parse `headerBytes` (Base64URL) and `header = JSON.parse(UTF8(headerBytes))`. Verify `header.sid === state.sessionId`.
3. Decode `combined = base64StdDecode(ciphertextPart)`. Require `combined.length > 12`. Split `iv = combined[0..12)`, `ciphertext = combined[12..]`.
4. Clone state into `working` (never mutate persisted state until GCM tag verifies!).
5. `skippedMapKey = "${header.dh}#${header.n}"`:
   - If present in `working.skippedKeys`: pop and use as `messageKey`.
   - Else:
     - If `header.dh !== working.dhRecvPubB64`:
       - `skipMessageKeys(working, header.pn)` (returns immediately if `recvChainKeyB64 == null`; throws if `working.nr + 64 < until`).
       - `performDhRatchet(working, header.dh)`:
         1. `pn = ns; ns = 0; nr = 0; dhRecvPubB64 = header.dh`
         2. `dhRecv = ECDH(dhSendPriv, dhRecvPub)`; `(rk1, recvCk) = kdfRootKey(rootKey, dhRecv)`
         3. Generate fresh P-256 `newSendPair`; `dhSendPriv = newSendPair.priv; dhSendPub = newSendPair.pub`
         4. `dhSend = ECDH(dhSendPriv, dhRecvPub)`; `(rk2, sendCk) = kdfRootKey(rk1, dhSend)`
         5. `rootKey = rk2; recvChainKey = recvCk; sendChainKey = sendCk`
     - `skipMessageKeys(working, header.n)` (max `MAX_SKIP = 64` stored; evict oldest key by insertion order when `size > 64`).
     - Step `recvChainKey` once: `(nextRecvCk, messageKey) = kdfChainKey(recvChainKey)`, `working.nr += 1`.
6. Compute `aadBytes = buildAad(headerBytes, working.adB64)` using the **exact decoded `headerBytes`**.
7. `paddedPlain = AES-256-GCM-Decrypt(key = messageKey, iv = iv, ciphertext = ciphertext, aad = aadBytes, tagLength = 128)`.
   - On failure: discard `working`, return `null`.
8. `plaintext = UTF8(removePadding(paddedPlain))`.
9. Set `working.pendingX3dhInitJson = null`, persist `working`, insert into local encrypted vault, return `plaintext`.

### 4.7 1-to-1 Message & Attachment JSON Envelope

- **Text messages**: `plaintext` is raw UTF-8 message text, encrypted into `DR1:...` and sent in `send_message`.
- **Edited messages** (`ChatActivity.kt:2207`): re-encrypted as a fresh `DR1:...` (1-to-1) or `SK1:...` (group) payload and sent to `edit_message`.
- **Attachment metadata** (`DataModels.kt:7-16`, `BackgroundUploadManager.kt:461-472`): JSON object encrypted as the `plaintext` of `DR1:` (1-to-1) or `SK1:` (group) and uploaded in the `encrypted_metadata` multipart field of `send_file`:
  ```json
  {
    "name": "photo.jpg",
    "mime": "image/jpeg",
    "size": 123456,
    "duration": 4200,
    "caption": "Optional caption",
    "file_key": "<64 lowercase hex chars = 32 random bytes>",
    "file_iv": "<32 lowercase hex chars = 16 random bytes>",
    "msg_type": "image"
  }
  ```
  - Field names (exact `@SerializedName`): `name`, `mime`, `size`, `duration` (optional ms for audio), `caption` (optional), `file_key` (v2 only), `file_iv` (v2 only), `msg_type` (`"image"`, `"audio"`, or `"file"`).
  - **IMPORTANT wire detail (`BackgroundUploadManager.kt:574`)**: In E2EE v2 uploads, the HTTP multipart form field `message_type` sent to `api.php?action=send_file` is **always `"file"`** (to hide attachment type from server metadata); the real type is carried inside encrypted `msg_type`.
  - **IMPORTANT**: Always generate a non-empty 16-byte random hex `file_iv` even though `CTR2` puts its own random 16B IV in the stream header, because Android checks `!fileIvHex.isNullOrBlank()` before decrypting (`ChatActivity.kt:4037`, `BackgroundUploadManager.kt:556`).
- **Pairwise rekey control payload** (`E2eeSessionOrchestrator.kt:1306`):
  ```json
  {"type":"pairwise_rekey","uid":123,"ts":1734951234567}
  ```
  Encrypted via `DR1:` and sent via `send_key_distribution` with `dist_type = "pairwise_rekey"`.

---

## 5. Group Sender Keys (`SK1:`) & Key Recovery Protocol

Source: `SenderKeyHelper.kt`, `E2eeSessionOrchestrator.kt`

### 5.1 SenderKey State & Distribution JSON

Each sender maintains one state per `(groupId, senderUserId)`, stored under key `sk_state_${groupId}_${senderUserId}`:
- `chainId`: random integer in `[1, 2147483646]` (`secureRandom.nextInt(Int.MAX_VALUE - 1) + 1`).
- `iteration`: starts at `0`.
- `chainKeyB64`: 32 random bytes, standard Base64.
- `sigPubB64` / `sigPrivB64`: P-256 ECDSA key pair (SPKI / PKCS#8 Base64). `sigPrivB64` is `null` for peers' imported keys.
- `skippedKeys`: map `"<chainId>#<iteration>" -> messageKeyB64` (max 64, FIFO).

**Distribution plaintext JSON** (`SenderKeyDistributionMessage`):
```json
{
  "ver": 1,
  "group_id": 501,
  "sender_user_id": 42,
  "chain_id": 123456789,
  "iteration": 0,
  "chain_key_b64": "<32B standard Base64>",
  "sig_pub_b64": "<SPKI P-256 Base64>"
}
```
- **Transport**: Encrypted pairwise using `DoubleRatchetHelper.encryptMessage("pw_<recipientId>", distJson)` (`DR1:...`), sent via `send_key_distribution` with `dist_type = "sender_key"`, `group_id`, `recipient_id`, `epoch = membershipEpoch`.
- **Import validation** (`importDistributionJson`):
  - Require `ver === 1`, `group_id > 0`, `sender_user_id > 0`, `chain_id > 0`, `iteration >= 0`.
  - Decoded `chain_key_b64` length MUST be `32`.
  - `sig_pub_b64` must be a valid SPKI P-256 public key.
  - **Anti-rewind rule**: If existing state matches `chain_id` AND `sig_pub_b64`, ignore if `existing.iteration >= dist.iteration` OR it is our own key (`existing.sigPrivB64 != null`).

### 5.2 Group Message Wire Envelope Format (`SK1:`)

```
SK1:<groupId>:<senderUserId>:<chainId>:<iteration>:<base64_std(iv12 || gcmCiphertextWithTag16 || ecdsaSigDER || sigLen2B_BE)>
```

- **AAD** (`buildAadBytes`, UTF-8):
  ```
  "SK1|" + groupId + "|" + senderUserId + "|" + chainId + "|" + iteration + "|" + base64Std(iv12)
  ```
  *(Note: `iv12` is 12 bytes, so `base64Std(iv12)` is always 16 chars with no padding.)*
- **Encrypt**:
  1. `(nextChainKey, messageKey) = kdfChainKey(chainKey)`.
  2. `iv = randomBytes(12)`, `ivB64 = base64Std(iv)`.
  3. `aadBytes = UTF8("SK1|$groupId|$senderUserId|$chainId|$iteration|$ivB64")`.
  4. `paddedPlain = applyPadding(UTF8(plaintext))` (`PAD1`, 128B blocks).
  5. `gcmCiphertext = AES-256-GCM-Encrypt(messageKey, iv, paddedPlain, aad = aadBytes, tagLength = 128)` (includes 16B tag).
  6. `ecdsaSig = ECDSA_Sign_DER(sigPriv, aadBytes || gcmCiphertext)`.
  7. `sigLen2B = uint16BE(ecdsaSig.length)` (check `1 <= len <= 0xFFFF`).
  8. `combined = iv || gcmCiphertext || ecdsaSig || sigLen2B`.
  9. Output: `"SK1:${groupId}:${senderUserId}:${chainId}:${iteration}:${base64Std(combined)}"`.
  10. Advance `chainKeyB64 = base64Std(nextChainKey)`, `iteration += 1`, persist state, save vault entry with `sessionId = "sk_${groupId}"`.
- **Decrypt**:
  1. Vault fast-path lookup by `SHA-256(skPayload).hex()`.
  2. Split payload after `"SK1:"` with limit 5: `[groupId, senderUserId, chainId, iteration, b64]`. Validate positive ints (`iteration >= 0`).
  3. Decode `combined = base64StdDecode(b64)`. Require `combined.length > 12 + 16 + 2`.
  4. `sigLen = uint16BE(combined[len-2..len])`, `sigStart = len - 2 - sigLen`. Require `sigLen > 0 && sigStart > 28`.
  5. Slice `iv = [0..12)`, `gcmCiphertext = [12..sigStart)`, `ecdsaSig = [sigStart..len-2)`.
  6. Load state `(groupId, senderUserId)`; verify `state.chainId === chainId`.
  7. **Verify ECDSA BEFORE advancing chain**:
     `ECDSA_Verify_DER(state.sigPubB64, aadBytes || gcmCiphertext, ecdsaSig) === true`.
  8. Clone state into `working`. Look up `"$chainId#$iteration"` in `skippedKeys`, OR require `iteration >= working.iteration && iteration - working.iteration <= 64`, skip intermediate keys (evicting oldest if `> 64`), derive `messageKey`, increment `working.iteration`.
  9. AES-256-GCM decrypt with `aad = aadBytes` â†’ `removePadding` â†’ UTF-8 string.
  10. Save `working` state and store plaintext in vault (`sessionId = "sk_${groupId}"`).

### 5.3 Sender Key Rotation & Distribution Cache

Source: `E2eeSessionOrchestrator.kt:350-539`

- Cache per peer: `sk_dist_${groupId}_${peerUserId}` = `"${myState.chainId}:${membershipEpoch}"`.
- Group snapshots: `sk_members_${groupId}` (comma-separated sorted userIds), `sk_epoch_${groupId}`.
- **Mandatory rotation trigger**:
  - `membersRemoved = prevMemberIds.size > 0 && (prevMemberIds - currentMemberIds).size > 0`
  - OR `epochIncreasedWithLoss = prevEpoch != -1 && membershipEpoch > prevEpoch && (membersRemoved || currentMemberIds.size < prevMemberIds.size)`
  - When triggered: clear `sk_dist_${groupId}_*`, generate a fresh SenderKey (new `chainId`, new ECDSA pair, new 32B `chainKey`, `iteration = 0`), distribute only to remaining members.
- **Skip sending** to any peer with `trustState === "KEY_CHANGED"`.

### 5.4 Signed Recovery & Identity-Change Notices (`send_key_distribution`)

Three special `dist_type` values are sent as **plaintext JSON** (not `DR1:`-wrapped):

1. **`dist_type = "sender_key_request"`** or **`"pairwise_rekey_request"`** (`KeyRecoveryRequestPayload`):
   ```json
   {
     "type": "sender_key_request",
     "groupId": 501,
     "requesterId": 42,
     "failedChainId": 123456789,
     "resetPairwise": true,
     "timestamp": 1734951234567,
     "sigB64": "<ECDSA DER Base64 signed by requester IK_sign>"
   }
   ```
   *(Note camelCase field names â€” Gson has NO `@SerializedName` on `KeyRecoveryRequestPayload`!)*
   - Canonical signed data (`recoveryCanonicalData`):
     ```
     UTF8("CC-KREQ-v1|" + type + "|" + groupId + "|" + requesterId + "|" + failedChainId + "|" + (resetPairwise ? 1 : 0) + "|" + timestamp)
     ```
   - Verify `requesterId === sender_id`, `groupId === expectedGroupId`, peer not `KEY_CHANGED`, and ECDSA signature with peer's pinned `ikSignPubB64`.

2. **`dist_type = "identity_changed"`** (`IdentityChangedNotice`):
   ```json
   {
     "type": "identity_changed",
     "userId": 42,
     "ikSignPubB64": "<new SPKI Base64>",
     "ikDhPubB64": "<new SPKI Base64>",
     "ikDhSigB64": "<new DER Base64 sig over CC-IKDH-v1|ikDhPubB64>",
     "timestamp": 1734951234567
   }
   ```
   *(Again camelCase â€” no `@SerializedName`!)*
   - Verify `userId === sender_id` and `ikDhSigB64` before calling `evaluateOrPinIdentity` (which flips peer to `STATE_KEY_CHANGED` and resets pairwise session keeping vault).

---

## 6. Local Vault, File/Voice Encryption & Utility Hashes

### 6.1 File & Voice Attachment Stream Formats (`EncryptionHelper.kt`)

Voice notes (`AudioRecorderHelper.kt`: AAC `.m4a`, `audio/m4a`), images, videos, and documents all use the **exact same `encryptStream` / `decryptStream` pipeline**:

- **Upload endpoint**: `POST api.php` multipart (`action=send_file`, file field `encrypted_file`, filename `zk_payload.enc`, MIME `application/octet-stream`, `encrypted_metadata = DR1:/SK1:/GCM1:`, `message_type = "file"` in v2).
- **Download endpoint**: `GET download.php?user_id=<myUserId>&file_id=<fileId>`.

#### `CTR2` (Current Default â€” Chunked Encrypt-then-MAC)

Constants: `CTR2_CHUNK_SIZE = 65536` (64 KiB), `CTR2_HMAC_SIZE = 32`, `CTR2_MAX_CHUNK_SIZE = 1048576` (1 MiB), `STREAM_IV_LENGTH = 16`.

```
Header:
  [0..4)   ASCII "CTR2" (0x43 0x54 0x52 0x32)
  [4..20)  fileIv (16 random bytes)

Key Derivation:
  material = HKDF-SHA256(ikm = hexToBytes(fileKeyHex), salt = fileIv, info = UTF8("CryptionChat-CTR2-v1"), outputLength = 64)
  encKey   = material[0..32)   // AES-256-CTR
  macKey   = material[32..64)  // HMAC-SHA256

Repeated Chunks (0..N, at least 1 chunk even for 0-byte files!):
  [0..4)            chunkLen (uint32BE, 0 <= chunkLen <= 1048576)
  [4..5)            isFinal  (uint8: 0x00 intermediate, 0x01 final chunk)
  [5..5+chunkLen)   ciphertext (AES-256-CTR with initial counter = fileIv, continuous keystream across chunks)
  [..+32)           hmac = HMAC-SHA256(macKey, uint64BE(chunkIndex) || uint8(isFinal) || uint32BE(chunkLen) || ciphertext)
```

Strict decryption checks (reject on violation):
- Every chunk HMAC must match in constant time **before** outputting plaintext bytes.
- If EOF occurs before a chunk with `isFinal === 1`: **truncation error**.
- If `chunkLen < 0 || chunkLen > 1048576` or `isFinal` not in `{0, 1}`: **invalid format error**.
- After the `isFinal === 1` chunk, if **any trailing bytes** remain: **extra unauthenticated data error**.
- Empty file (0 bytes) produces header (20B) + 1 chunk: `chunkLen = 0`, `isFinal = 1`, no ciphertext, 32B HMAC = 57 bytes total.

#### Legacy `CTR1` (Decrypt Only)
- Header: `ASCII("CTR1") (4B) || fileIv (16B)`.
- Body: continuous `AES-256-CTR` using `hexToBytes(keyHex)` directly with `fileIv`, NO MAC.

#### Legacy `CBC` (Decrypt Only)
- No magic header. Full stream decrypted with `AES-256-CBC/PKCS#7` using `hexToBytes(keyHex)` and `hexToBytes(ivHex)`.

### 6.2 Local Encrypted Vault & Panic Code

- **Android local vault (`AppDatabase.kt`, `VaultEntryEntity.kt`, `SecurePrefs.kt`)**:
  - `SecurePrefs`: `EncryptedSharedPreferences` (`cryptionchat_secure_prefs`) with `AES256_SIV` keys + `AES256_GCM` values, master key in AndroidKeyStore.
  - `AppDatabase` (`cryptionchat_local_db`): SQLCipher encrypted Room DB, passphrase = 32 random bytes stored as 64-char hex in `SecurePrefs["local_db_passphrase"]`.
  - `dr_vault` table (`VaultEntryEntity`): `(ciphertextHash PK, sessionId, plaintext, createdAt)` where `ciphertextHash = SHA-256(drOrSkPayload).hex()` and `sessionId` is DR `sessionId` or `"sk_<groupId>"`.
  - `trusted_identities` table (`TrustedIdentityEntity`): `(peerUserId PK, ikSignPubB64, ikDhPubB64, fingerprintHex, trustState, firstSeenAt, verifiedAt?)`.
  - **Web adaptation**: Encrypt IndexedDB records (keys, DR/SK states, `dr_vault`, `trusted_identities`, outbox) using an AES-256-GCM storage key stored as a **non-extractable `CryptoKey`** in IndexedDB (or derived via PBKDF2/HKDF from an optional user passphrase/WebAuthn PRF if app lock is enabled). Remember: `dr_vault` is essential because message keys are destroyed after first decrypt!
- **Panic code hash (`PanicHelper.kt`)**:
  ```ts
  const hash = "SHA256:" + sha256Hex("CryptionChat-Panic-v1:" + code);
  ```
  - Compare in constant time. Legacy unprefixed plaintext strings are also supported for backwards compatibility.
  - Note: Server panic action `executeServerPanic(userId, deleteAccount)` is triggered synchronously before wiping local DB/prefs/keys.

### 6.3 Device ID (`DeviceUtils.kt`)

```ts
const deviceId = sha256Hex(`${rawPersistentDeviceId}YOUR_STATIC_HARDWARE_SALT`);
```
- On Web, generate a random UUID once (persisted in `localStorage` so it survives logout just like `ANDROID_ID` does on Android) and hash it with the exact same suffix `YOUR_STATIC_HARDWARE_SALT`.

---

## 7. WebCrypto Implementation Notes & Browser Caveats

### 7.1 CRITICAL: ECDSA ASN.1 DER â†” IEEE P1363 Conversion

Android (`SHA256withECDSA`) uses **ASN.1 DER** signatures; WebCrypto (`ECDSA` / `SHA-256`) uses **fixed 64-byte IEEE P1363 (`r || s`)**. Every signature sent or verified between Web and Android (`ik_dh_sig`, `spk_sig`, `SK1:` signature, `CC-KREQ-v1` recovery request signature) **must** pass through these helpers:

```ts
/** Convert WebCrypto P-256 IEEE P1363 (64B r||s) -> ASN.1 DER for Android */
export function p1363ToDer(sig: Uint8Array): Uint8Array {
  if (sig.length !== 64) throw new Error(`Expected 64-byte P1363 signature, got ${sig.length}`);
  const encodeInt = (raw: Uint8Array): Uint8Array => {
    let start = 0;
    while (start < raw.length - 1 && raw[start] === 0) start++;
    const slice = raw.subarray(start);
    const needsPad = (slice[0] & 0x80) !== 0;
    const out = new Uint8Array(2 + (needsPad ? 1 : 0) + slice.length);
    out[0] = 0x02;
    out[1] = (needsPad ? 1 : 0) + slice.length;
    out.set(slice, needsPad ? 3 : 2);
    return out;
  };
  const r = encodeInt(sig.subarray(0, 32));
  const s = encodeInt(sig.subarray(32, 64));
  const der = new Uint8Array(2 + r.length + s.length);
  der[0] = 0x30;
  der[1] = r.length + s.length;
  der.set(r, 2);
  der.set(s, 2 + r.length);
  return der;
}

/** Convert Android ASN.1 DER ECDSA signature -> WebCrypto P-256 IEEE P1363 (64B r||s) */
export function derToP1363(der: Uint8Array): Uint8Array {
  let pos = 0;
  if (der[pos++] !== 0x30) throw new Error("Invalid DER sequence");
  const seqLen = der[pos++];
  if (seqLen & 0x80 || pos + seqLen !== der.length) throw new Error("Invalid DER sequence length");
  const readInt = (): Uint8Array => {
    if (der[pos++] !== 0x02) throw new Error("Invalid DER integer");
    const len = der[pos++];
    if (len <= 0 || len > 33 || pos + len > der.length) throw new Error("Invalid DER integer length");
    let slice = der.subarray(pos, pos + len);
    pos += len;
    if (slice[0] === 0x00 && slice.length > 1) slice = slice.subarray(1);
    if (slice.length > 32) throw new Error("ECDSA integer exceeds 32 bytes");
    const padded = new Uint8Array(32);
    padded.set(slice, 32 - slice.length);
    return padded;
  };
  const r = readInt();
  const s = readInt();
  if (pos !== der.length) throw new Error("Trailing bytes in DER signature");
  const out = new Uint8Array(64);
  out.set(r, 0);
  out.set(s, 32);
  return out;
}
```

### 7.2 Curve Support & Dual Algorithm Import

- **P-256 (`secp256r1`)** is **100% natively supported** in every modern browser (Chrome, Edge, Firefox, Safari) for both `ECDH` and `ECDSA`. (No polyfill needed â€” unlike X25519/Ed25519 which had partial/recent support.)
- Because WebCrypto binds a `CryptoKey` to its algorithm, import the same SPKI/PKCS#8 bytes with:
  - `{ name: "ECDH", namedCurve: "P-256" }` (usage `["deriveBits"]` for private, `[]` for public) for `IK_dh`, `SPK`, `OPK`, `EK`, DR ratchet keys.
  - `{ name: "ECDSA", namedCurve: "P-256" }` (usage `["sign"]` for private, `["verify"]` for public) for `IK_sign`, SenderKey signing keys.
  - Note: WebCrypto **requires** `extractable: true` when generating keys you need to export as SPKI/PKCS#8 for storage or upload.

### 7.3 AES-CTR Counter `length` & Multi-Chunk Keystream

- In `CTR2`, Android initializes `AES/CTR/NoPadding` **once** with `fileIv` (16 bytes) and calls `update()` across 64 KiB chunks.
- In WebCrypto, `subtle.encrypt/decrypt` is one-shot (no streaming `update()`). Therefore, for chunk `i` starting at byte offset `offsetBytes` (`offsetBytes % 16 === 0` whenever intermediate chunks are multiples of 64 KiB):
  - Compute `chunkCounter = addBigEndian128(fileIv, BigInt(offsetBytes / 16))`!
  - Pass `{ name: "AES-CTR", counter: chunkCounter, length: 128 }` (or `length: 64` if `chunkCounter` lower 64 bits won't overflow â€” for files < 2^64 blocks and random IVs, `length: 128` matches Java JCE 100% identically across Chrome/Firefox/Safari).
  - *Note*: Always check `offsetBytes` is updated by the exact ciphertext length of each chunk (which equals plaintext length in CTR mode). In case a future producer emits a non-multiple-of-16 intermediate chunk, track byte offset within the block and XOR against the extra keystream prefix bytes.

### 7.4 Base64 Performance, BigInt Safety & Secure Context

- **HTTPS / `localhost` required**: `window.crypto.subtle` is undefined on insecure HTTP origins.
- **Large Base64**: Do NOT pass large `Uint8Array` directly to `btoa(String.fromCharCode(...bytes))` (call-stack overflow). Encode in chunks of 8192 bytes.
- **64-bit integers**: `getSafetyNumber60Digits` (40-bit BE int) and `CTR2` `computeChunkHmac` (64-bit BE `chunkIndex`) MUST use `BigInt` / `DataView.setBigUint64(0, BigInt(chunkIndex), false)`.
- **Constant-time comparison**: Use a bitwise-XOR accumulator loop for `CTR2` HMAC and panic hash verification (never `===` on digests).
- **AES-GCM `ciphertext` layout**: Both Java JCE and WebCrypto append the 16-byte authentication tag immediately after the ciphertext (`ciphertext || tag16`), with `tagLength: 128`. They match 1:1 with zero slicing needed.
- **AES-CBC legacy fallback**: Supported natively by WebCrypto `{ name: "AES-CBC", iv }` with PKCS#7 padding (`Cipher.getInstance("AES/CBC/PKCS5Padding")` in JCA is identical to PKCS#7 for 16-byte AES blocks).
- **Zeroizing sensitive buffers**: Call `buf.fill(0)` in `finally` blocks after deriving `SK`, `DH` secrets, `messageKey`, `chainKey`, `encKey`, `macKey`.

### 7.5 Multi-Device Caveat (Web + Android Same Account)

The current `api.php` key bundle schema stores **one PreKeyBundle per `user_id`** (no `device_id` scoping on `upload_key_bundle` / `get_prekey_bundle`). Therefore:
- Publishing a fresh Web `IK_sign`/`IK_dh` overwrites the account's server bundle and causes Android contacts to enter **TOFU `STATE_KEY_CHANGED`** (fail-closed) until they manually verify/accept the new key.
- Likewise, existing `DR1:`/`SK1:` messages encrypted for the Android device's identity cannot be decrypted by a separate Web identity unless keys are imported/backed up (if implementing a future encrypted key transfer/import feature) or Web operates as the user's primary/verified device.
- `identity_dh_sig`: ECDSA DER signature over `UTF8("CC-IKDH-v1|" + ikDhPubB64)` (retained for backwards compatibility with peers `<= 79.3`).
- `identity_dh_sig_v2` (optional, emitted by `>= 79.4` / Web hardened build): ECDSA DER signature over `UTF8("CC-IKDH-v2|" + userId + "|" + ikDhPubB64)`. When present on `get_identity_keys`, `get_prekey_bundle`, `X3dhInitHeader.ik_dh_sig_v2_a`, or `IdentityChangedNotice.ikDhSigV2B64`, verifiers MUST strictly validate against `peerUserId` without downgrading to v1.
- The Web UI MUST clearly warn the user before generating & uploading a new identity key bundle for an account that already has keys on the server (`get_identity_keys` returns an existing non-empty bundle), and MUST abort without uploading on transient `get_identity_keys` errors.

### 7.6 Hardening Parity Updates (Web Phase 2)

- **At-rest IndexedDB (`cryptionchat_web_db`)**: Non-extractable `CryptoKey` only (no `rawB64` fallback); AES-GCM `version: 2` binds `${storeName}|${rowKey}` as AAD; `media_cache` encrypts metadata + bytes inside ciphertext with zero plaintext metadata columns; all per-user stores are isolated under `u${userId}_`; cross-tab `BroadcastChannel('cryptionchat_db_control')` coordinates `wipeDatabase()`.
- **Strict v2 Downgrade Rejection**: When `e2eeVersion >= 2`, `decryptFileBytes` rejects unauthenticated `CTR1`/`CBC` attachments and WebRTC signaling rejects unauthenticated `CBC` payloads (requires `GCM1:`).
- **Sender Key & Recovery Hardening**: `importSenderKeyDistribution` enforces `expectedGroupId`, `expectedSenderId`, and `sender_user_id !== myUserId`; `CC-KREQ-v1` and `identity_changed` enforce explicit `dist_type`, 24h past / 5m future freshness window, and persistent monotonic timestamp watermarks.
- **OPK Archive & ID Formula**: Consumed/rotated OPKs are archived under encrypted meta `opk_archive_v1` (max `250`, TTL `30d`); `defaultInitialOpkId` uses `1_000_000_000 + max(1, nowSec % 5_000_000) * 100 + 1` with persisted monotonic floors strictly below Java `Int.MAX_VALUE`.
- **Panic Code Default**: Web `settings.ts` and `privacyGuards.ts` default to salted `PBKDF2:600000:<saltHex>:<hashHex>` (retaining verification compatibility for legacy `SHA256:` hashes).
