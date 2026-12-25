# CryptionChat Web â€” Backend API, Realtime Polling, Upload & WebRTC Specification (`SPEC-API.md`)

> Verified directly against `api.php` (3,614 lines, 59 actions), `ApiClient.kt`, `ApiService.kt`, `DataModels.kt`, `NotificationService.kt`, `PollingPowerPolicy.kt`, `BackgroundUploadManager.kt`, `ProgressRequestBody.kt`, `MessageAdapter.kt`, `CallActivity.kt`, `CallManager.kt`, `WebRtcClient.kt`, `MeteredcaManager.kt`, `NetworkQualityMonitor.kt`, `SignalBuffer.kt`, `AIDialogHelper.kt`, `AIImageHelper.kt`, `MaintenanceChecker.kt`, `BaseActivity.kt`, `AuthActivity.kt`, `BanHelper.kt`, `DeviceUtils.kt`, `EncryptionHelper.kt`, `AutoUpdateEvaluator.kt`, `MainActivity.kt`, `ChatActivity.kt`, `LoginActivity.kt`, `RegisterActivity.kt`, `VerifyCodeActivity.kt`, `ForgotPasswordActivity.kt`, `ResetPasswordActivity.kt`, `BugReporter.kt`.
>
> **Scope rule:** Read-only reference. NEVER deploy or modify anything on `your-server.example.com` without explicit user instruction.

---

## 1. Transport, Auth, Device ID, Version/Maintenance/Ban Checks & CORS

### 1.1 Base URL & Request Encoding
- **Production Base URL (`ApiClient.kt:32`):**
  ```
  https://your-server.example.com/CryptionChat/
  ```
- **HTTP protocol note:** Android forces `HTTP/1.1` (`ApiClient.kt:151`) to avoid OkHttp HTTP/2 preface errors on Altervista. Browsers handle protocol negotiation automatically.
- **CRITICAL â€” Request Body Encoding:**
  `api.php` reads parameters **exclusively** from `$_POST` and `$_FILES` â€” **never** `php://input` JSON!
  - Standard actions: `POST api.php` with `application/x-www-form-urlencoded` (`new URLSearchParams(...)`).
  - File/image uploads: `POST api.php` with `multipart/form-data` (`new FormData()`). Do **not** manually set the `Content-Type` header for `FormData` so the browser appends the multipart boundary.
- **Standard Response Envelope (`config.php` helper `send_response($status, $message, $data = null, $httpCode = 200)`):**
  ```json
  {
    "status": "success" | "error" | "banned" | "unauthorized" | "ended",
    "message": "Human-readable Italian message",
    "data": null | { ... } | [ ... ]
  }
  ```
  > Note: `send_response()` is defined in server-only `config.php` (not in this repo). Call sites in `api.php` show 2â€“4 args (`status`, `message`, optional `data`, optional HTTP status code â€” see `upload_group_picture` and `remove_group_picture`).
  - **HTTP status quirks:** Most `error` and `banned` responses return **HTTP `200 OK`**; always inspect `json.status` in addition to `res.ok`. Exceptions:
    - Auth middleware failure returns **HTTP `401`** with `status: "unauthorized"`.
    - `upload_group_picture` / `remove_group_picture` pass explicit HTTP codes (`400`, `403`, `500`).
- **Timezone (`api.php:17-18`):** Server forces UTC (`date_default_timezone_set('UTC')`, `SET time_zone = '+00:00'`). Database timestamps are formatted `YYYY-MM-DD HH:mm:ss` **without** `Z` suffix. Always parse them explicitly as UTC (e.g., `new Date(ts.replace(' ', 'T') + 'Z')`).
- **JSON Type Normalization Warning:** Several SQL handlers return raw `mysqli` `fetch_assoc()` rows where integer IDs arrive as JSON strings (e.g. `"id": "42"`, `"user_id": "7"`), and booleans may arrive as `0`/`1`, `"0"`/`"1"`, or `true`/`false` (Android explicitly handles `Boolean | Number | String` for `is_admin` and `is_current_user_admin` in `DataModels.kt:163-169, 206-212, 231-237`). Coerce numeric IDs with `Number(...)` and admin flags consistently in the web API client.
- **Anti-Cache Headers (`api.php:9-12`):** `api.php` responds with:
  ```
  Cache-Control: no-store, no-cache, must-revalidate, max-age=0
  Cache-Control: post-check=0, pre-check=0
  Pragma: no-cache
  Content-Type: application/json
  ```

### 1.2 Authentication & Session Token
- **Header (`ApiClient.kt:400`, `api.php:259-280`):**
  ```http
  Authorization: Bearer <64-char-hex-token>
  ```
  Token is generated server-side as `bin2hex(random_bytes(32))` on `login` (and `auto_migrate_token`) and stored in `cryptionchat_users.session_token` (single active session per user: a new login invalidates the previous token).
- **Apache fallback (`api.php:259-265`):** Checks `HTTP_AUTHORIZATION`, `REDIRECT_HTTP_AUTHORIZATION`, and `apache_request_headers()['Authorization']`.
- **Public Actions (no Bearer required, `api.php:303-310`):**
  `register_request_code`, `register_verify_code`, `login`, `request_password_reset`, `submit_password_reset`, `auto_migrate_token`.
- **Protected Actions & IDOR Override (`api.php:312-326`):**
  All other 53 actions require a valid Bearer token for a non-banned user (`is_banned = 0`). The server unconditionally overrides:
  - `$_POST['user_id'] = $authenticated_user_id`
  - If set: `caller_id` (`initiate_call`), `sender_id` (`send_signal`), `admin_id` (`kick_user`), `admin_user_id` (`set_admin_status`), `user1_id` (`start_or_get_private_chat`).
  > Clients should **still** send those fields because lines 321â€“325 check `isset($_POST[...])`.
- **401 Unauthorized Handling (`ApiClient.kt:408-444`):**
  On HTTP `401`, if the sent token still matches the stored token, clear session credentials **only** (`user_id`, `auth_token`, etc.) while preserving local E2EE keys, preferences, and encrypted local DB, then stop polling and redirect to Auth screen. Guard against duplicate parallel redirects.
- **Session Invalidation Events:**
  - New `login` overwrites `session_token` (single device session).
  - `submit_password_reset` sets `session_token = NULL`.
  - `execute_server_panic` (with `delete_account=false`) sets `is_online = 0, session_token = NULL`.
  - `auto_migrate_token` is only for legacy tokenless accounts (returns error if `session_token` is already set).

### 1.3 `device_id` Hashing (`DeviceUtils.kt:16-29`, `api.php:90-91`)
- Android hashes `Settings.Secure.ANDROID_ID` as lowercase 64-char hex:
  ```ts
  deviceId = sha256Hex(`${rawDeviceId}YOUR_STATIC_HARDWARE_SALT`)
  ```
- `api.php` lines 90â€“91 auto-migrate any stored `last_device_id` or `cryptionchat_banned_devices.device_id` shorter than 64 chars using the exact same suffix `YOUR_STATIC_HARDWARE_SALT`.
- **Web implementation:** Generate a persistent random ID (e.g. `crypto.randomUUID()`) stored in `localStorage` (surviving logout, cleared only on panic/wipe) and hash it with `crypto.subtle.digest('SHA-256', ...)` using the exact same salt suffix so it is 64-char lowercase hex.

### 1.4 Version, Maintenance & Ban Checks
- **Maintenance Check (`AuthActivity.kt:161-187`, `BaseActivity.kt:210-251`, `MaintenanceChecker.kt:10-29`, `MaintenanceActivity.kt:41-61`):**
  - Polls `GET update.json?t=<timestampMs>` with `Cache-Control: no-cache` at launch (only if logged in) and at most once every **60 seconds** (`CHECK_INTERVAL = 60_000 ms`) while active.
  - If `maintenance_mode === true`, redirect to Maintenance view unless `username` (case-insensitive) is `"lollo"` or `"test"` (hardcoded client whitelist).
  - On Maintenance view, retry `GET update.json?t=<ms>` until `maintenance_mode === false`.
- **App Version Reporting (`MainActivity.kt:2770-2795`):**
  - When user ID, `version_code`, or `version_name` changes since last upload, call `POST update_version.php`.
- **Update Channel Evaluation (`AutoUpdateEvaluator.kt`, `AutoUpdateManager.kt:788-1001`):**
  - Stable: `GET update.json?t=<ms>`
  - Beta: `GET beta_update.json?t=<ms>`
  - Web app does not install APKs, but can read `update.json` for `maintenance_mode` and changelog/version info (optional).
- **Ban Checks (`BanHelper.kt`, `LoginActivity.kt:57`, `RegisterActivity.kt:64`, `NotificationService.kt:707`, `api.php:156-187`):**
  - Checked server-side on: `login`, `register_request_code`, `unified_poll` (every poll cycle), and `authenticate_request` (`AND is_banned = 0`, which returns HTTP `401`).
  - Matches `cryptionchat_banned_devices.device_id`, `cryptionchat_users.email`, or `cryptionchat_users.id`.
  - When response `status === "banned"`: immediately wipe local session credentials AND local encrypted DB/cache (stronger than 401), stop polling, and show the Banned screen.

### 1.5 CORS Situation â€” CRITICAL FINDING
- **`api.php` emits ZERO CORS headers:** No `Access-Control-Allow-Origin`, no `Access-Control-Allow-Methods`, no `Access-Control-Allow-Headers`, and no `OPTIONS` preflight handler.
- Every protected request sends `Authorization: Bearer <token>`, which **always** triggers a CORS preflight `OPTIONS` request in browsers.
- `api.php:295-297` immediately rejects any request missing `$_POST['action']` (including `OPTIONS`!) with JSON `{"status":"error","message":"Azione non specificata."}` and no `Access-Control-Allow-*` headers.
- Server-only `config.php` is not present in this repo; Altervista's default PHP/Apache setup does not add CORS headers, and `download.php`, `update.json`, `beta_update.json`, `predefinedimage.json`, `send_feedback.php`, `get_broadcast.php`, `update_version.php` should all be assumed **non-CORS**.
- **Required Web Architecture:**
  1. **Local dev:** Configure **Vite dev server proxy** (e.g., `/api` â†’ `https://your-server.example.com/CryptionChat` with `changeOrigin: true` and path rewrite stripping `/api`).
  2. **Production:** Deploy behind a same-origin path (e.g. `https://your-server.example.com/CryptionChat/web/` â€” only if/when user explicitly approves deployment!) or a reverse proxy / Node proxy forwarding `/api/*` to `https://your-server.example.com/CryptionChat/*`.
  3. **Images/avatars (`profile_pictures/*`):** Served relative to `BASE_URL`; proxy them through `/api/profile_pictures/...` in dev so `<img>`, canvas, and downloads avoid CORS/tainting issues.
  4. **External APIs:** Also proxy or test CORS for `metered.live`, `image.pollinations.ai`, `gen.pollinations.ai`, `api.mymemory.translated.net`, and `www.emoji.family` (see Sections 4â€“5).
  5. **User-Agent:** Android sets `User-Agent: okhttp/4.12.0` (`ApiClient.kt:35`) "compatibile con `.htaccess`". Browsers forbid JS from setting `User-Agent`; if Altervista `.htaccess` filters browser UAs or accepts them, set `User-Agent: okhttp/4.12.0` on the Vite/Node proxy headers if needed (note: verify during dev testing).
- **Certificate Pinning (`ApiClient.kt:111-123`):** Android pins Let's Encrypt YR1 / ISRG Root YR / ISRG Root X1 SPKI hashes. Not applicable in browsers (handled by browser root store / OS TLS).
- **Tor / SOCKS5 Proxy (`ApiClient.kt:164-232`):** Android supports Orbot SOCKS5h fail-closed proxy and blocks incoming calls when active (`NotificationService.kt:888-892`). Browsers cannot open raw SOCKS5 sockets; document as browser-level configuration (Tor Browser / system proxy).

---

## 2. Complete Catalog of `api.php` Actions (59 Actions) & Other Endpoints

Unless marked **PUBLIC**, every `POST api.php` action requires header `Authorization: Bearer <token>`. All params are form-encoded (`application/x-www-form-urlencoded`) unless marked **multipart**.

### 2.1 Auth, Migration & Account (`api.php`)

| Action | Auth | Exact Request Params (`$_POST`) | Exact Response `data` Shape (on `status: "success"`) | Notes / Errors |
| :--- | :---: | :--- | :--- | :--- |
| `register_request_code` | PUBLIC | `action`, `username`, `email`, `password`, `device_id` | `null` | Validates email format, uniqueness of username/email, ban check (`status: "banned"`). Sends 6-digit code via email, expires in 15 min. |
| `register_verify_code` | PUBLIC | `action`, `username`, `email`, `password`, `code` | `null` | 6-digit code, max 5 failed attempts before code deletion (`cryptionchat_codes.attempts`). Hashes password (`PASSWORD_DEFAULT`) and inserts user. |
| `login` | PUBLIC | `action`, `email`, `password`, `device_id` | `{ user_id, username, profile_picture_url: string\|null, token: string, is_beta_tester: bool }` | Checks ban (`status: "banned"`). Generates new 64-hex `session_token` & updates `last_device_id`. `user_id` may be string in JSON. |
| `request_password_reset` | PUBLIC | `action`, `email` | `null` | Requires existing email. Sends 6-digit `'reset'` code valid 15 min. |
| `submit_password_reset` | PUBLIC | `action`, `email`, `code`, `new_password` | `null` | Max 5 failed attempts. Updates `password_hash`, sets `session_token = NULL`, deletes reset code. |
| `auto_migrate_token` | PUBLIC | `action`, `user_id`, `device_id` | `{ token: string }` | Legacy only. Rejects if user already has `session_token`, is banned, or `device_id` mismatches `last_device_id` (raw or salted SHA-256). |
| `delete_account` | Bearer | `action`, `user_id` | `null` | Deletes profile picture file + DB row, groups where `creator_id = user_id` (+ messages, members, key distributions), user's E2EE keys/OPKs/SPKs/distributions, memberships, messages, user row, and runs `purge_orphan_files_and_old_calls()`. |
| `execute_server_panic` | Bearer | `action`, `user_id`, `delete_account` (`"true"`/`"false"`) | `null` | Deletes user's uploaded files + messages + reactions + read statuses + typing + key distributions + E2EE keys/OPKs/SPKs + memberships + empty groups + profile pic. If `delete_account=true`: deletes user row. Else: sets `is_online=0, session_token=NULL`. |
| `search_users` | Bearer | `action`, `user_id`, `query` | `Array<{ id, username, profile_picture_url: string\|null }>` | `LIKE %query%`, excludes requesting user, `LIMIT 20`. |
| `change_username` | Bearer | `action`, `user_id`, `new_username`, `password` | `{ new_username: string }` | Min length 3, verifies current password & uniqueness. Also rewrites private chat `group_name` (`"A & B"`). |
| `upload_profile_picture` | Bearer (multipart) | `action`, `user_id`, file part `profile_picture` | `{ profile_picture_url: string }` (e.g. `"profile_pictures/<uniq>.jpg"`) | Allowed ext: `jpg`, `jpeg`, `png`, `gif`. Validates `getimagesize()`. Max size `< 8_000_000` bytes (8 MB). Replaces/unlinks old file. |
| `remove_profile_picture` | Bearer | `action`, `user_id` | `null` | Unlinks file and deletes DB row. |
| `set_user_status` | Bearer | `action`, `user_id`, `status` (`"online"`\|`"offline"`), optional `hide_online_status` (`"true"`/`"false"`) | `null` | If `hide_online_status=1`, forces `is_online=0, last_seen=NULL`. Else updates `is_online` and `last_seen = UTC_TIMESTAMP()`. Online threshold on reads: `<= 75s` since `last_seen`. |
| `update_privacy_settings` | Bearer | `action`, `user_id`, `send_read_receipts` (bool), optional `hide_online_status` (bool) | `null` | If `hide_online_status=1`, clears `is_online=0, last_seen=NULL`. |
| `update_beta_status` | Bearer | `action`, `user_id`, `is_beta_tester` (bool) | `null` | Persists beta channel opt-in on user row. |

### 2.2 Contacts / Chats & Groups (`api.php`)

> **Note:** Private 1-to-1 chats are stored as rows in `cryptionchat_groups` with `is_private_chat = 1` and 2 members (both `is_admin = 1`). There is no separate contacts endpoint â€” contacts are discovered via `search_users` and listed via `get_user_groups`.

| Action | Auth | Exact Request Params (`$_POST`) | Exact Response `data` Shape | Notes / Errors |
| :--- | :---: | :--- | :--- | :--- |
| `start_or_get_private_chat` | Bearer | `action`, `user1_id`, `user2_id`, optional `e2ee_version` (default `2`) | `{ group_id, group_name: "U1 & U2", is_private_chat: true, e2ee_version: int, membership_epoch: int }` | Finds existing 2-member private chat or creates one. For `e2ee_version >= 2`, `encryption_key` & `encryption_iv` are empty strings. For `1`, generates random 32B key + 16B IV hex. |
| `create_group` | Bearer | `action`, `user_id`, `group_name` (default `"Nuovo Gruppo"`), optional `e2ee_version` (default `2`) | `{ group_code: string (8-char upper hex), group_id: int, e2ee_version: int, membership_epoch: 1 }` | Creator added with `is_admin = TRUE`. |
| `join_group` | Bearer | `action`, `user_id`, `code` | `{ group_id }` | Checks one-time `cryptionchat_invites` first (expires in 1 day, deleted on use with `FOR UPDATE` lock), else permanent `cryptionchat_groups.group_code`. If new member added, increments `membership_epoch`. |
| `get_user_groups` | Bearer | `action`, `user_id` | `Array<Group>` (see shape below) | Returns both private chats and groups. `group_code` is returned **only** for admins of non-private groups (else `null`). `is_online` computed for private chats only (`<= 75s` and `!hide_online_status`). |
| `leave_group` | Bearer | `action`, `user_id`, `group_id` | `null` | Removes membership, increments `membership_epoch`, deletes pending `cryptionchat_key_distributions` addressed to user in that group. |
| `delete_group` | Bearer | `action`, `user_id`, `group_id` | `null` | Admin only. Unlinks group picture, deletes messages, key distributions, members, group row, runs orphan purge. |
| `kick_user` | Bearer | `action`, `group_id`, `admin_id`, `user_to_kick_id` | `null` | Admin only. Cannot kick self or `creator_id`. Increments `membership_epoch` and deletes kicked user's pending key distributions. |
| `create_invite_link` | Bearer | `action`, `user_id`, `group_id` | `{ invite_code: string (16-char hex) }` | Admin only. One-time code expiring in `+1 day`. Full share URL (`MainActivity.kt:3104, 3116`): `https://your-server.example.com/CryptionChat/join.php?code=<code>`. |
| `get_group_members` | Bearer | `action`, `group_id` *(+ Bearer)* | `Array<{ user_id: int, username: string, is_admin: bool, profile_picture_url: string\|null, is_online: bool, last_seen: string\|null }>` | Member only. Ordered `is_admin DESC, username ASC`. `is_online`/`last_seen` hidden if member has `hide_online_status=1`. |
| `regenerate_keys` | Bearer | `action`, `group_id`, `user_id` | `null` | Admin only. **v2:** increments `membership_epoch` (clients rotate Sender Keys). **v1:** generates new AES-256 key/IV, decrypts & re-encrypts all group messages server-side with `aes-256-cbc`, posts system message (`user_id = 0`). |
| `set_admin_status` | Bearer | `action`, `group_id`, `admin_user_id`, `target_user_id`, `is_admin` (`0`/`1` or bool) | `null` | Admin only. Cannot change `creator_id`. |
| `change_group_name` | Bearer | `action`, `user_id`, `group_id`, `new_name` | `{ new_name: string }` | Admin only. |
| `set_group_chat_mode` | Bearer | `action`, `user_id`, `group_id`, `admins_only_chat` (bool) | `null` | Admin only. Controls whether non-admins may call `send_message` / `send_file`. |
| `upload_group_picture` | Bearer (multipart) | `action`, `user_id`, `group_id`, file part `group_picture` | `{ group_picture_url: string }` (`"profile_pictures/group_<uniq>.<ext>"`) | Admin only. Allowed ext: `jpg`, `jpeg`, `png` (**no gif!**). Max `< 5_000_000` bytes (5 MB). Returns HTTP `400`/`403`/`500` on errors. |
| `remove_group_picture` | Bearer | `action`, `user_id`, `group_id` | `null` | Admin only. Returns HTTP `400`/`403` on errors. |

**`Group` object returned by `get_user_groups` (`api.php:1528-1575`):**
```json
{
  "id": "12",
  "group_name": "Alice & Bob",
  "group_code": "A1B2C3D4" | null,
  "is_admin": true,
  "is_private_chat": true,
  "e2ee_version": 2,
  "membership_epoch": 1,
  "unread_count": 3,
  "profile_picture_url": "profile_pictures/..." | null,
  "group_picture_url": "profile_pictures/group_..." | null,
  "last_message_timestamp": "2026-12-23 13:00:00" | null,
  "last_message": "DR1:..." | "SK1:..." | "GCM1:..." | null,
  "is_online": false
}
```

### 2.3 Messages, Typing, Read Receipts, Reactions & Ephemeral (`api.php`)

> **Not present on server:** There are **no** message **pin** or **star** endpoints in `api.php` (any pin/star feature in web must be local-only or explicitly noted as absent).

| Action | Auth | Exact Request Params (`$_POST`) | Exact Response `data` Shape | Notes / Errors |
| :--- | :---: | :--- | :--- | :--- |
| `get_messages` | Bearer | `action`, `group_id`, `user_id`, optional `cache_buster` (ms) | `GetMessagesData` (see shape below) | Member only. Purges messages older than `auto_delete_minutes` + runs `purge_orphan_files_and_old_calls()`. For `e2ee_version >= 2`, `encryption_key` & `encryption_iv` are `""`. Blanks view-once content if `is_viewed_by_me > 0` and viewer != sender. |
| `send_message` | Bearer | `action`, `user_id`, `group_id`, `encrypted_message`, optional `reply_to_message_id` (int), optional `is_view_once` (bool), optional `mentioned_users_json` (JSON array of user IDs, e.g. `"[3,7]"`) | `null` | Member only; enforces `admins_only_chat`. |
| `send_file` | Bearer (multipart) | `action`, `user_id`, `group_id`, `encrypted_metadata`, file part `encrypted_file`, optional `reply_to_message_id`, `is_view_once`, `mentioned_users_json`, `message_type` (`"image"`\|`"audio"`\|`"file"`) | `null` | Single multipart upload (see Section 3). Stores file as `uploads/file_<uniq>.enc`. In E2EE v2 / ZK mode server stores `message_type = "file"`, `file_size = 0`, `audio_duration = null`, empty encrypted filename/mime. |
| `edit_message` | Bearer | `action`, `user_id`, `message_id`, `encrypted_new_message` | `null` | Author only (`m.user_id == user_id`). Sets `is_edited = 1`. |
| `delete_message` | Bearer | `action`, `user_id`, `message_id` | `null` | Author only. Unlinks file if present, deletes reactions, read receipts, view-once rows, message row. |
| `delete_zk_message` | Bearer | `action`, `user_id`, `message_id` | `null` | Member of group, `message_type = 'text'`, `file_id IS NULL`, AND (`is_private_chat = 1` OR `is_admin = 1` OR author OR `user_id = 0` OR `< 15 min old`). Used for deleting `[ZK_ECDH]` / remote-kill trigger messages. |
| `delete_all_messages` | Bearer | `action`, `group_id` *(+ Bearer)* | `null` | Private chat member OR group admin (`can_user_manage_group_messages`). Deletes files on disk, file rows, reactions (incl. `'ðŸ“‹'`), read receipts, view-once views, messages. |
| `set_auto_delete` | Bearer | `action`, `group_id`, `minutes` (int, `0` = off) | `null` | Private chat member OR group admin. Updates `cryptionchat_groups.auto_delete_minutes`. Enforced lazily during `get_messages`. |
| `mark_messages_as_read` | Bearer | `action`, `user_id`, `group_id` | `null` | Member only. `INSERT IGNORE` all messages in group where `m.user_id != user_id`. |
| `mark_specific_messages_as_read` | Bearer | `action`, `user_id`, `message_ids` (JSON array string, e.g. `"[101,102]"`) | `null` | Only marks messages in groups user belongs to and not authored by self. |
| `get_message_read_by` | Bearer | `action`, `user_id`, `message_id` | `Array<{ username: string, read_at: string }>` | Fails with `error` if requesting user has `send_read_receipts = 0`. Only returns readers with `send_read_receipts = 1`. |
| `update_typing_status` | Bearer | `action`, `user_id`, `group_id`, `is_typing` (bool) | `null` | Cleans rows older than 15s; `get_messages` reports users active within `<= 8s`. |
| `react_to_message` | Bearer | `action`, `user_id`, `message_id`, `reaction_emoji` (nullable/empty string removes) | `null` | Member only. **Special audit reaction `"ðŸ“‹"`:** Copy-event log! `INSERT IGNORE` with `"ðŸ“‹"` and **never** deleted when setting/clearing normal emoji reactions (`!= 'ðŸ“‹'`). Normal emoji replaces user's previous non-`"ðŸ“‹"` reaction (1 reaction per user per message). |
| `mark_view_once_opened` | Bearer | `action`, `user_id`, `message_id` | `null` | Member only. Records viewer (if != sender) in `cryptionchat_view_once_views`. Once `total_views >= (group_members - 1)`, deletes file on disk, file row, message row, and view rows. |
| `check_new_messages` | Bearer | `action`, `user_id`, `last_timestamp` | `Array<NewMessageNotification>` | **Legacy** long-poll (45s timeout, `sleep(2)`). Superseded by `unified_poll`. |

**`GetMessagesData` (`api.php:1469-1482`):**
```json
{
  "messages": [
    {
      "id": "105",
      "username": "alice",
      "message": "DR1:..." ,
      "timestamp": "2026-12-23 13:10:00",
      "isEdited": false,
      "status": 0 | 1 | 2 | -1,
      "user_id": 5,
      "replyToMessageId": 100 | null,
      "replyToUsername": "bob" | null,
      "replyToMessageContent": "DR1:..." | null,
      "replyToMessageType": "text" | "image" | "audio" | "file" | null,
      "replyToIsViewOnce": false,
      "profile_picture_url": "profile_pictures/..." | null,
      "message_type": "text" | "image" | "audio" | "file",
      "file_id": 14 | null,
      "file_url": "uploads/file_xxx.enc" | null,
      "file_name": null,
      "file_mime_type": null,
      "file_size": null,
      "audio_duration": null,
      "reactions": [
        { "user_id": 7, "username": "bob", "reaction_emoji": "ðŸ‘", "profile_picture_url": "..." | null }
      ],
      "is_view_once": false,
      "is_viewed_by_me": false
    }
  ],
  "auto_delete_minutes": 0,
  "typing_users": ["bob"],
  "is_current_user_admin": true,
  "group_picture_url": "profile_pictures/..." | null,
  "admins_only_chat": false,
  "e2ee_version": 2,
  "membership_epoch": 1,
  "encryption_key": "",
  "encryption_iv": "",
  "other_user_is_online": true,
  "other_user_last_seen": "2026-12-23 13:09:55" | null
}
```
> Message `status` values (author's own messages only; `-1` for others): `0` = sent (or own `send_read_receipts=0`), `1` = read by at least one member, `2` = read by all other members.

### 2.4 E2EE v2 Prekeys, Identity Keys & Sender Key Distributions (`api.php`)

> Wire math & payload formats are specified in `SPEC-CRYPTO.md`.

| Action | Auth | Exact Request Params (`$_POST`) | Exact Response `data` Shape | Notes |
| :--- | :---: | :--- | :--- | :--- |
| `upload_key_bundle` | Bearer | `action`, `user_id`, `identity_sign_key`, `identity_dh_key`, `identity_dh_sig`, `spk_id` (int >= 0), `spk_pub`, `spk_sig`, `spk_created_at` (unix digits), `opks_json` (`[{"opk_id":int,"opk_pub":"..."}]`) | `{ inserted_opks: int }` | Upserts `cryptionchat_user_keys` & `cryptionchat_signed_prekeys`. If `opks_json` is non-empty array, **replaces all** existing OPKs for the user (`DELETE` then insert). Also accepts `id`/`pub` aliases per OPK item. |
| `upload_prekeys` | Bearer | `action`, `user_id`, `opks_json` | `{ inserted: int }` | Appends/upserts OPKs without deleting existing ones. |
| `get_prekey_count` | Bearer | `action`, `user_id` | `{ count: int }` | Returns remaining OPK count for authenticated user. |
| `get_prekey_bundle` | Bearer | `action`, `user_id`, `target_user_id` | `{ user_id: int, identity_sign_key, identity_dh_key, identity_dh_sig, spk_id: int, spk_pub, spk_sig, spk_created_at: int, opk_id: int\|null, opk_pub: string\|null }` | Uses `FOR UPDATE` inside transaction to **atomically pop & delete** the oldest OPK (`ORDER BY id ASC LIMIT 1`). Returns `opk_id: null, opk_pub: null` if pool exhausted. |
| `get_identity_keys` | Bearer | `action`, `user_id`, `target_user_ids_json` (JSON int array, max 100 unique > 0) | `Array<{ user_id: int, identity_sign_key, identity_dh_key, identity_dh_sig }>` | Batch lookup for TOFU verification / pinning. |
| `send_key_distribution` | Bearer | `action`, `user_id`, `group_id`, `recipient_id`, optional `epoch` (default `1`), optional `dist_type` (max 32 chars, default `"sender_key"`), `payload` | `{ id: int }` | Both sender & recipient must belong to `group_id`. Stored in `cryptionchat_key_distributions` (auto-purged after 7 days). Note: `dist_type = "identity_changed"` triggers `has_key_distributions: true` in `unified_poll`. |
| `fetch_key_distributions` | Bearer | `action`, `user_id`, optional `group_id` (`0` = all groups) | `Array<{ id: int, group_id: int, sender_id: int, epoch: int, dist_type: string, payload: string, created_at: string }>` | Ordered `id ASC`. |
| `ack_key_distribution` | Bearer | `action`, `user_id`, `distribution_ids_json` (JSON int array) | `{ deleted: int }` | Deletes acknowledged distributions scoped to `recipient_id`. |

### 2.5 Realtime Long-Polling (`unified_poll`)

- **Endpoint:** `POST api.php`
- **Request params:**
  | Param | Type | Required | Description |
  | :--- | :--- | :---: | :--- |
  | `action` | string | yes | `"unified_poll"` |
  | `user_id` | int | yes | Authenticated user ID (overridden by server from Bearer) |
  | `last_timestamp` | string | yes | UTC `"YYYY-MM-DD HH:mm:ss"`, initial `"1970-01-01 00:00:00"` (or current UTC on fresh login â€” `LoginActivity.kt:85-88`) |
  | `last_message_id` | int | no (default `0`) | **Important:** When `> 0`, `api.php:559-585` filters by `m.id > last_message_id` (last 3 days) and ignores `last_timestamp`! Always advance both cursors to the newest received message. |
  | `active_call_id` | int | no | Omit or `0` when idle; set to `call_id` during an active/ringing call. |
  | `device_id` | string | yes | 64-char salted SHA-256 hex; also updated into `cryptionchat_users.last_device_id`. |

- **Server Long-Poll Timing (`api.php:458-538`):**
  - `set_time_limit(60)` and closes PHP session lock.
  - Loop timeout: **`25` seconds**.
  - Sleep interval: **`50 ms`** when `active_call_id > 0`, **`250 ms`** when idle.
  - **Active call mode (`active_call_id > 0`):**
    - Checks `signals` and `call_status` every 50 ms. Returns immediately if signals exist or status is `'ended'`/`'failed'`.
    - Static `$loop_count` quirk (`api.php:504-509`): checks new messages only every 10th iteration (~500 ms).
    - Does **not** check `incoming_call` or `has_key_distributions` during an active call.
  - **Idle mode (`active_call_id` empty/0):**
    - Checks incoming call (`status = 'offering'`, `created_at > NOW() - 45s`). Returns immediately if found.
    - Checks new messages (`m.user_id != user_id`, `m.sent_at > NOW() - 3 DAY`). Returns immediately if found.
    - Checks `cryptionchat_key_distributions` where `dist_type = 'identity_changed'` (`LIMIT 1`). Returns immediately if found.
  - **Timeout response:** HTTP `200`, `{ "status": "success", "message": "Timeout polling", "data": null }`.
  - **Banned response:** HTTP `200`, `{ "status": "banned", "message": "Account o dispositivo bloccato." }`.

- **Response `data` shape (`UnifiedPollData`):**
  ```json
  {
    "incoming_call": {
      "call_id": "55",
      "caller_id": "7",
      "group_id": "12",
      "caller_username": "bob",
      "profile_picture_url": "profile_pictures/..." | null
    },
    "messages": [
      {
        "id": "106",
        "group_id": "12",
        "group_name": "Alice & Bob",
        "is_private_chat": true,
        "sender_username": "bob",
        "encrypted_message": "DR1:...",
        "timestamp": "2026-12-23 13:12:00",
        "isEdited": false,
        "profile_picture_url": "profile_pictures/..." | null,
        "message_type": "text",
        "replyToEncryptedContent": "..." | null,
        "replyToUsername": "alice" | null,
        "is_view_once": false,
        "is_mention": false
      }
    ],
    "signals": [
      { "id": "301", "type": "offer", "payload": "GCM1:..." }
    ],
    "call_ended": true,
    "has_key_distributions": true
  }
  ```
  > Only the triggered key(s) are populated per response (`api.php:473-534`). Note `fetch_signals_internal` **deletes** returned signal rows immediately (`api.php:663-666`) â€” treat delivery as consume-once!

- **Client Timeout & Abort Rules (`ApiClient.kt:257-260`, `NotificationService.kt:658-675`, `PollingPowerPolicy.kt`):**
  - Client `AbortController` timeout: **`35 s`** direct (must exceed server's 25 s hold; Android uses `50 s` over Tor).
  - **Critical call transition rule:** Whenever `activeCallId` changes (`0 -> callId` or `callId -> 0`), **immediately abort** the in-flight `unified_poll` request and re-issue a new one so SDP/ICE signals aren't stuck waiting up to 25 s on an idle-mode poll!
  - Recommended web re-poll delays (adapted from `PollingPowerPolicy.kt`):
    - Active call: `0 ms` (`1_000 ms` on error).
    - Foreground tab (visible): `2_500 ms` (or faster while a chat is open? Android uses `2_500 ms` between polls when idle; note `unified_poll` already returns instantly when a message arrives, so `250â€“2500 ms` pause after an event/timeout keeps load low).
    - Background tab (`document.hidden`): `4_000 ms` (or `10_000â€“15_000 ms`, always `< 45 s` incoming call window).
    - Error backoff: exponential `5s -> 10s -> 20s -> 40s -> 60s` max.
    - Key distribution fallback sync (`fetch_key_distributions` with `group_id=0`): immediately on `has_key_distributions` or new messages, and periodically every `5 min` (tab visible) / `15 min` (hidden).
  - **Note:** `unified_poll` does **not** return typing status, read receipts, or edits/deletes. Android refreshes the open chat via `get_messages` when open or when `NEW_MESSAGE_RECEIVED` fires.

### 2.6 Calls / WebRTC Signaling (`api.php`)

| Action | Auth | Exact Request Params (`$_POST`) | Exact Response `data` Shape | Notes |
| :--- | :---: | :--- | :--- | :--- |
| `initiate_call` | Bearer | `action`, `caller_id`, `receiver_id`, `group_id` | `{ call_id: int }` | Both users must be in `group_id`. Cleans caller's calls older than 1 min. Inserts row with `status = 'offering'`. |
| `send_signal` | Bearer | `action`, `call_id`, `sender_id`, `type`, `payload` | `null` | Caller or receiver only (`is_user_in_call`). `type` is `"offer"`, `"answer"`, `"candidate"`, `"candidates_batch"`, `"network_status"`, or `"call_status"`. `payload` is E2EE `GCM1:` ciphertext (see Section 4). |
| `poll_signals` | Bearer | `action`, `user_id`, `call_id` | `Array<{ id, type, payload }>` | Fallback/standalone signal fetch (consume-once: deletes returned rows). If call ended/failed, returns `{ status: "ended", message: "Chiamata terminata", data: [] }`. |
| `check_calls` | Bearer | `action`, `user_id` | `Array<IncomingCall>` (0 or 1 item) | Fallback/standalone check for `status = 'offering'` within last `45s`. |
| `end_call` | Bearer | `action`, `call_id`, `user_id` | `null` | Marks `status = 'ended'`, deletes all `cryptionchat_call_signals` for `call_id`, purges ended calls `> 30s` old. |

### 2.7 Other PHP & Static JSON Endpoints (Outside `api.php`)

| Endpoint | Method & Auth | Params / Headers | Response Shape | Source Reference |
| :--- | :--- | :--- | :--- | :--- |
| `update_version.php` | `POST` (form, Bearer sent by interceptor) | `user_id`, `version_name`, `version_code` | `BaseResponse` | `ApiService.kt:116`, `MainActivity.kt:2782` |
| `send_feedback.php` | `POST` (form, Bearer sent by interceptor) | `user_id`, `username`, `feedback_text`, `app_version`, `device_model`, `device_brand`, `os_version` | `BaseResponse` | `ApiService.kt:374`, `MainActivity.kt:2821` |
| `get_broadcast.php` | `GET` (Bearer sent by interceptor) | â€” | `{ status, message, data: { messageId: long, messageTitle: string, messageText: string, isActive: bool } }` | `ApiService.kt:385`, `MainActivity.kt:2744` |
| `download.php` | `GET` (Bearer sent by interceptor) | Query: `user_id`, `file_id`. Optional header: `Range: bytes=<offset>-` | Binary encrypted stream (`200` or `206`, `416` invalid range). Errors may return `text/*`, `html`, or `json`! | `ApiService.kt:368`, `MessageAdapter.kt:390`, `ChatActivity.kt:4050` |
| `update.json` | `GET` (`Cache-Control: no-cache`) | Query: `t=<timestampMs>` | `{ versionCode, versionName?, changelog, isForced, minimumVersionCode, maintenance_mode: bool, maintenance_message: string, isStrict?: bool }` | `ApiService.kt:349`, `DataModels.kt:304-313` |
| `beta_update.json` | `GET` (`Cache-Control: no-cache`) | Query: `t=<timestampMs>` | `{ updateId, versionCode, versionName?, changelog, downloadUrl, minimumVersionCode?, isForced?, isStrict? }` | `ApiService.kt:353`, `DataModels.kt:315-324` |
| `predefinedimage.json` | `GET` | â€” | `{ images: string[] }` (background URLs) | `ApiService.kt:455`, `MainActivity.kt:1172`, `ChatActivity.kt:5195` |
| `join.php` | Browser deep-link | Query: `code=<invite_or_group_code>` | HTML redirect / deep-link landing page | `MainActivity.kt:2717, 3104, 3116` |
| `app-<abi>-release.apk` / `app-<abi>-pre_release.apk` | `GET` | Query: `t=<cacheBuster>` | Android APK (not used by Web) | `AutoUpdateManager.kt:1548-1550` |
| `profile_pictures/<file>` | `GET` | â€” | Avatar image binary (`jpg`/`jpeg`/`png`/`gif`) | Returned by `upload_profile_picture`, `upload_group_picture`, `get_user_groups`, `get_messages`, etc. |
| `upload_profile_picture.php` | *(legacy, unused)* | Mentioned only in `ApiClient.kt:275` timeout check & `Overview.md`; app uses `api.php` `action=upload_profile_picture`. | â€” | `ApiClient.kt:275` |
| `upload_apk.php` | *(server release tool, unused by app)* | Mentioned only in `ApiClient.kt:274` & `Overview.md` (`chunks_tmp/`). | â€” | `ApiClient.kt:274` |
| `log_uploader.php` | *(disabled)* | Explicitly disabled in `BugReporter.kt:12` & `CrashReporter.kt:12` (anti-forensics, zero network upload). | â€” | `BugReporter.kt:12` |

### 2.8 Features with NO Server Endpoint
- **Stickers:** No sticker API on server. Stickers are sent as normal image attachments (e.g. `image/webp` with `skipCompression = true` via `send_file`). Packs/favorites are local-only (IndexedDB/ZIP import-export).
- **Pin / Star messages:** No server endpoints in `api.php`. Local-only if implemented on web.
- **Bug / Crash Auto-Reporting:** Explicitly local-only (`BugReporter.kt`, `CrashReporter.kt`). User feedback uses `send_feedback.php`.
- **Location Sharing:** Plaintext message containing `https://maps.google.com/?q=<lat>,<lng>` (detected in `MessageAdapter.kt:986`, `GroupAdapter.kt:305`, `ChatActivity.kt:5029`). No server endpoint.

---

## 3. File & Media Upload / Download Flow

### 3.1 Attachment Upload (`send_file`) â€” NOT HTTP-Chunked!
> **Important distinction:** `api.php` `handle_send_file` (`api.php:920-1049`) accepts a **single `multipart/form-data` POST** containing `$_FILES['encrypted_file']` â€” it does **not** implement HTTP chunked upload. The file payload *itself* is encrypted using **CTR2 chunked Encrypt-then-MAC** (64 KB chunks inside one binary blob) before upload (`EncryptionHelper.kt:256-321`).

**Step-by-step client pipeline (`BackgroundUploadManager.kt`):**
1. **Optional client-side compression** (skip for GIF, WebP stickers, or `skipCompression = true`):
   - Images: resize/JPEG-compress (fallback max `1080x1920`, quality `85`).
   - Videos: transcode (â‰¤ 20 MB â†’ 720p @ ~1.1 Mbps, 20â€“50 MB â†’ 480p @ ~650 kbps, > 50 MB â†’ 360p @ ~400 kbps, 30 fps). On web, skip or use optional canvas resize for images / MediaRecorder limits for video.
   - Audio: extract duration in ms (`audioDuration`).
2. **Generate per-file keys (`BackgroundUploadManager.kt:360-361`):**
   - **E2EE v2:** random 32-byte `file_key` (64 hex chars) + random 16-byte `file_iv` (32 hex chars).
   - **E2EE v1:** reuse group `encryption_key` / `encryption_iv`.
3. **Build & encrypt metadata JSON (`FileMetadata`, `DataModels.kt:7-16`):**
   ```json
   {
     "name": "photo.jpg",
     "mime": "image/jpeg",
     "size": 123456,
     "duration": null,
     "caption": "Optional caption",
     "file_key": "<64-hex-chars (v2 only)>",
     "file_iv": "<32-hex-chars (v2 only)>",
     "msg_type": "image" | "audio" | "file"
   }
   ```
   - **v2 1-to-1:** encrypt with Double Ratchet (`DR1:...`).
   - **v2 Group:** encrypt with Sender Key (`SK1:...`).
   - **v1:** encrypt with group key (`GCM1:...` or legacy CBC).
   > This encrypted metadata string is sent in **both** `encrypted_metadata` and stored in `cryptionchat_messages.encrypted_message`.
4. **Encrypt binary file with CTR2 (`EncryptionHelper.kt:202-321`):**
   - Header (20 B): `"CTR2"` (4 B ASCII) + random `fileIv` (16 B).
   - Derive `encKey` (32 B) + `macKey` (32 B) via `HKDF-SHA256(ikm=masterKey, salt=fileIv, info="CryptionChat-CTR2-v1", length=64)`.
   - Split plaintext into chunks of `65_536` bytes (`64 KB`).
   - Encrypt sequentially using `AES-256-CTR` with initial counter block `fileIv`.
   - For each chunk (even empty 0-byte file emits 1 final chunk):
     `[chunkLen (4B uint32 BE)] [isFinal (1B: 0|1)] [ciphertext] [HMAC-SHA256 (32B)]`
     where HMAC covers `[chunkIndex (8B uint64 BE)] [isFinal (1B)] [chunkLen (4B uint32 BE)] [ciphertext]`.
   - Cross-check exact details against `SPEC-CRYPTO.md`.
5. **Upload via `POST api.php` (`multipart/form-data`):**
   - `action`: `"send_file"`
   - `user_id`: `"<int>"`
   - `group_id`: `"<int>"`
   - `encrypted_metadata`: `"<DR1:/SK1:/GCM1:...>"`
   - `encrypted_file`: encrypted Blob, filename `"zk_payload.enc"`, content-type `"application/octet-stream"` (`BackgroundUploadManager.kt:601`)
   - `message_type`: `"file"` for **all** E2EE v2 uploads (`BackgroundUploadManager.kt:574`); `"image"` / `"audio"` / `"file"` for v1
   - Optional: `reply_to_message_id`, `is_view_once` (`"true"`/`"false"`), `mentioned_users_json`
   - **Progress reporting on Web:** `fetch()` does not expose upload progress in browsers; use **`XMLHttpRequest`** with `xhr.upload.onprogress` for `0..100%` progress and `xhr.abort()` for cancellation.
   - **Timeouts:** Android uses `10 min` read/write timeout & `45 s` connect timeout for multipart uploads (`ApiClient.kt:309-315`).
   - **Server storage:** Saved to `uploads/file_<uniqid>.enc`. Returns `{ status: "success", message: "File inviato con successo." }`.
   - **Note:** Server does **not** impose an explicit max file size in `handle_send_file` â€” limits are governed by Altervista PHP `upload_max_filesize` / `post_max_size`.

### 3.2 Attachment Download (`download.php`) & Resumable Range Flow
- **Endpoint (`MessageAdapter.kt:390`, `ChatActivity.kt:4050`):**
  ```http
  GET download.php?user_id=<currentUserId>&file_id=<fileId>
  Authorization: Bearer <token>
  Range: bytes=<existingLength>-   (optional, when resuming partial download)
  ```
  > Android also adds `Connection: close` and `Accept-Encoding: identity` (`ApiService.kt:366`). Both are **forbidden request headers** in browser `fetch()`/`XHR` â€” omit them on web (browser handles them; Vite proxy can optionally add `Accept-Encoding: identity`).
- **Validation & Retry (`MessageAdapter.kt:379-461`):**
  - Up to **6 retry attempts** (3 attempts for view-once in `ChatActivity.kt:4046`).
  - If HTTP `416` (Range Not Satisfiable): discard partial buffer and restart from byte `0`.
  - Accept only HTTP `200` or `206` (Partial Content).
  - **CRITICAL error check (`MessageAdapter.kt:408-412`):** Reject if response `Content-Type` starts with `text/` or contains `html` or `json` â€” `download.php` can return PHP errors/access-denied as text/html/json!
  - Verify `bytesCopied === totalSize` when `Content-Length` is present, and minimum encrypted length `>= 16` bytes.
- **Decryption (`EncryptionHelper.kt:329-472`):**
  - Parse `FileMetadata` from decrypted `message.message` (`file_key`, `file_iv` for v2; else group `key`/`iv` for v1).
  - Detect header magic (first 4 bytes of first 20 bytes):
    - `"CTR2"`: Verify per-chunk HMAC-SHA256, `chunkLen <= 1_048_576`, `isFinal âˆˆ {0,1}`, no trailing bytes after final chunk, decrypt AES-256-CTR.
    - `"CTR1"`: Legacy AES-256-CTR (bytes 4..20 = IV, no MAC).
    - Otherwise: Legacy AES-256-CBC/PKCS5Padding with group key/IV.
  - Note: Android skips re-downloading its own uploaded files by keeping local staged files; web can cache decrypted/encrypted blobs in IndexedDB/OPFS.

### 3.3 Profile & Group Picture Uploads
- **Profile picture (`MainActivity.kt:2828-2873`, `api.php:2951-3010`):**
  - `POST api.php` (`multipart/form-data`), Bearer auth.
  - Parts: `action="upload_profile_picture"`, `user_id="<int>"`, `profile_picture=<File>`.
  - Allowed: `jpg`, `jpeg`, `png`, `gif` (`getimagesize()` verified), `< 8 MB`.
  - Response `data.profile_picture_url` is relative (e.g. `"profile_pictures/675abc.jpg"`). Prefix with `BASE_URL` (or `/api/` proxy path).
- **Group picture (`ChatActivity.kt:2501-2548`, `api.php:3078-3137`):**
  - `POST api.php` (`multipart/form-data`), Bearer auth, admin only.
  - Parts: `action="upload_group_picture"`, `user_id="<int>"`, `group_id="<int>"`, `group_picture=<File>`.
  - Allowed: `jpg`, `jpeg`, `png` (**no gif!**), `< 5 MB`.
  - Response `data.group_picture_url` is relative.
- Both use `XMLHttpRequest` on web if displaying circular upload progress (matching `ProgressRequestBody.kt`).

---

## 4. WebRTC Voice Call Flow, Signaling & Metered.ca TURN/STUN

### 4.1 Signaling Encryption Keys
- **E2EE v1 chat:** Uses group `encryption_key` / `encryption_iv`.
- **E2EE v2 chat (`CallActivity.kt:138-158`, `E2eeSessionOrchestrator.kt:541-560`):**
  - Derives deterministic Zero-Knowledge call key & IV via ECDH between local `ikDhPrivB64` and peer's pinned `ikDhPubB64` (`EcdhHelper.computeSharedAesKey(...)`).
  - Refuses if peer trust state is `STATE_KEY_CHANGED` (TOFU block).
  - Fallback: if `callKeys == null`, calls `get_messages` to try legacy keys (`fetchGroupKeysAndStart`).
- **Cipher:** Every signaling payload is encrypted via `EncryptionHelper.encryptDirect(json, keyHex, ivHex)` â†’ **`GCM1:` + Base64(12B random IV + AES-256-GCM(PAD1(utf8Json)))**. Does **NOT** advance the Double Ratchet!

### 4.2 Signaling Payload Schemas (`DataModels.kt:364-378`, `CallManager.kt:539-642`)
Outer `send_signal` params: `action="send_signal"`, `call_id`, `sender_id`, `type`, `payload` (`GCM1:...`).
Inner decrypted JSON (`WebRtcSignal`):
- `"offer"` / `"answer"`: `{ "type": "offer"|"answer", "sdp": "<SDP>" }`
- `"candidate"`: `{ "type": "candidate", "candidate": "<sdp>", "sdpMid": "<mid>", "sdpMLineIndex": 0 }`
- `"candidates_batch"`: JSON **array** of candidate objects (batched every **150 ms** on Android, `CallManager.kt:36, 428-441`):
  `[{ "type": "candidate", "candidate": "...", "sdpMid": "...", "sdpMLineIndex": 0 }, ...]`
- `"network_status"`: `{ "type": "network_status", "isNetworkPoor": true|false }`
- `"call_status"`: `{ "type": "call_status", "callStatus": "Retrying connection..." }`

> Note: On retry, `CallManager.kt:634-641` retries failed `send_signal` up to **5 attempts** with `1_000 ms` delay. Incoming signals arriving before `RTCPeerConnection` is ready are buffered (deduplicated by `signal.id`, `SignalBuffer.kt`).

### 4.3 Voice Call Sequence
1. **Caller (`CallManager.kt:226-268`):**
   - Create audio-only `RTCPeerConnection` (in parallel with fetching ICE servers) and attach `getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })`.
   - Call `createOffer({ offerToReceiveAudio: true })` â†’ `setLocalDescription(offer)`. Buffer offer if `call_id` not yet returned.
   - Call `POST api.php` `action=initiate_call` (`caller_id`, `receiver_id`, `group_id`) â†’ get `call_id`.
   - Set `activeCallIdForPolling = call_id` and **immediately abort** idle `unified_poll` so poll switches to 50 ms call-signal mode.
   - Flush pending `offer` FIRST, then any buffered `candidates_batch` signals!
2. **Callee (`NotificationService.kt:754-760, 887-938`, `CallManager.kt:270-316`):**
   - `unified_poll` returns `data.incoming_call` (`call_id`, `caller_id`, `group_id`, `caller_username`, `profile_picture_url`).
   - Preload ICE servers immediately while ringing (ring timeout: `60 s`; server `offering` window: `45 s`).
   - Set `activeCallIdForPolling = call_id` (restart `unified_poll` immediately in call mode!).
   - Derive ZK call keys, create audio-only `RTCPeerConnection`, drain buffered signals.
   - On receiving `"offer"`: `setRemoteDescription(offer)`, drain queued remote ICE candidates, `createAnswer()` â†’ `setLocalDescription(answer)`. Cache as `deferredAnswerSdp` if user hasn't clicked Answer yet; send immediately if already answered (handles ICE restart offers!).
   - On user pressing Answer: send `deferredAnswerSdp` (or create & send answer if not yet created).
3. **Ongoing Call Maintenance (`CallManager.kt:89-152`, `WebRtcClient.kt:67-175`):**
   - **WebRTC Config:** `bundlePolicy: "max-bundle"`, `rtcpMuxPolicy: "require"`, `iceCandidatePoolSize: 1`, `iceTransportPolicy: protectIp ? "relay" : "all"` (IP-protection toggle forces TURN relay only).
   - **Adaptive Audio Bitrate (`adjustAudioQuality`, polled every `1_000 ms` via `getStats()`):**
     - Survival (`8_000 bps`): if `rxKbps < 2 && txKbps < 2` for `>= 10` ticks after 10 s grace period.
     - Relay / IP-protected (`24_000 bps`): when selected pair has `candidateType === "relay"` or `protectIp === true`.
     - Unlimited/HD (`510_000 bps`): direct P2P healthy call; show HD badge when `rxKbps > 40 || txKbps > 40`.
   - **Reconnection & ICE Restart:**
     - On `DISCONNECTED`: wait **`2.5 s`**; caller triggers `restartIce()` + `createOffer({ iceRestart: true })` (min interval `3 s`).
     - On `FAILED`: caller triggers immediate ICE restart.
     - Hard reconnection timeout: **`15 s`** â†’ call `endCall()`.
   - **Hangup:** Call `POST api.php` `action=end_call` (`call_id`, `user_id`), stop tracks, close `RTCPeerConnection`, reset `activeCallIdForPolling = 0` (restarting `unified_poll` in idle mode).

> **Updated (Phase 2 Hardening):** `api.php` now exposes authenticated `action=get_turn_credentials` (`preferred_app`: `'lollo2' | 'lollo1344'`), returning `{ status: 'success', message, data: { app_name, ice_servers } }`. The Web client MUST fetch TURN credentials exclusively through this endpoint (never embedding Metered.ca API keys or static TURN credentials in client bundles) and cache the 12h result + monthly quota counter in encrypted, user-scoped IndexedDB (falling back to stale cache then `stun:stun.relay.metered.ca:80`).
>
> **Updated `unified_poll` cursor:** `unified_poll` accepts optional `last_dist_id` (int; `>= 0` enables cursor comparison across all `dist_type` values) and returns `has_key_distributions: boolean` plus `latest_dist_id: number`.
>
> **Updated Bearer Auth:** `download.php`, `upload_profile_picture.php`, `update_version.php`, and `send_feedback.php` strictly require `Authorization: Bearer <token>`.

### 4.4 Metered.ca TURN/STUN Integration & Fallback (`MeteredcaManager.kt`)
- **Two-account failover:**
  1. **Primary (Account 2 â€” `"lollo2"`):** Global low-latency trial (500 MB monthly quota, **soft cap `400 MB` = `419_430_400` bytes** tracked client-side per `YYYY-MM` via `getStats()` RX+TX delta bytes).
  2. **Fallback (Account 1 â€” `"lollo1344"`):** Standard tier (20 GB monthly quota).
- **Dynamic credentials endpoint (`MeteredcaManager.kt:248`):**
  ```http
  GET https://<appName>.metered.live/api/v1/turn/credentials?apiKey=<API_KEY>
  ```
  Returns JSON array of `RTCIceServer`-compatible objects: `[{ urls: string[], username?: string, credential?: string }, ...]`.
  > **Secrets handling:** Account API keys and static fallback credentials are defined in `MeteredcaManager.kt` lines 24â€“29 (`API1_KEY`, `API2_KEY`) and lines 315â€“316 / 332â€“333 (`user`, `pass`). Do **not** commit raw keys into docs or public web bundles; inject via `.env.local` (`VITE_METERED_*`) or a server/dev proxy route if needed.
- **Caching & Timeout Strategy (`MeteredcaManager.kt:34-36, 195-232`):**
  - Cache TTL: **`12 hours`** (`43_200_000 ms`), stored alongside `appName` and `timestampMs`.
  - Preload on app startup and on incoming call notification.
  - Per-HTTP fetch timeout: `4 s`; call-path wait cap: **`2.5 s`** â€” if slower or failing, use stale cache (if compatible with quota), else static fallback servers:
    - STUN: `stun:stun.relay.metered.ca:80`
    - Account 2 (`lollo2`) static TURN/TURNS: `turn:global.relay.metered.ca:80`, `turn:global.relay.metered.ca:80?transport=tcp`, `turn:global.relay.metered.ca:443`, `turns:global.relay.metered.ca:443?transport=tcp`
    - Account 1 (`lollo1344`) static TURN/TURNS: `turn:standard.relay.metered.ca:80`, `turn:standard.relay.metered.ca:80?transport=tcp`, `turn:standard.relay.metered.ca:443`, `turns:standard.relay.metered.ca:443?transport=tcp`
- **Browser note:** `MeteredcaManager.kt` parses `obj.getJSONArray("urls")`; note some TURN responses may return `urls` as a single string or array â€” handle both `Array.isArray(obj.urls) ? obj.urls : [obj.urls]` in TypeScript.

---

## 5. AI Image Generation (`AIDialogHelper.kt`, `AIImageHelper.kt`) & Other External APIs

> **Important finding:** There is **NO conversational AI / LLM text assistant** in `AIDialogHelper.kt` or elsewhere in the Android codebase. `AIDialogHelper.kt` and `AIImageHelper.kt` implement **AI Image Generation** (for chat/home backgrounds and avatars) via **Pollinations AI** + optional Italianâ†’English prompt translation via **MyMemory**.

### 5.1 Image Generation Pipeline (`AIImageHelper.kt:31-150`)
1. **ITâ†’EN Auto-Translation (only when UI locale is `"it"`):**
   ```http
   GET https://api.mymemory.translated.net/get?q=<encodeURIComponent(prompt)>&langpair=it|en
   ```
   Reads `json.responseData.translatedText`; falls back silently to original prompt on error.
2. **Prompt Enhancement Suffix (`AIImageHelper.kt:40`):**
   ```
   <englishPrompt>, masterpiece, highly detailed, stunning wallpaper, best quality, 8k resolution, cinematic lighting, vibrant colors
   ```
   URL-encoded with spaces as `%20`.
3. **Random Seed (`AIImageHelper.kt:46`):** integer in `[100_000_000, 999_999_999]`.
4. **Endpoints (`AIImageHelper.kt:54-60`, `60s` timeout, no-cache headers):**
   - **Free / No API key (`model === "flux_free"` or empty `apiKey`):**
     ```http
     GET https://image.pollinations.ai/prompt/<encodedEnhancedPrompt>?width=1080&height=1920&nologo=true&seed=<seed>&model=flux
     ```
     *(Tip: on desktop web, allow landscape/square options or keep `1080x1920` for phone wallpaper parity.)*
   - **Pro / Custom API key (key created at `https://enter.pollinations.ai/#keys`):**
     ```http
     GET https://gen.pollinations.ai/image/<encodedEnhancedPrompt>?model=<selectedModel>&width=1024&height=1024&seed=<seed>&key=<apiKey>
     ```
   - **Error handling (`AIImageHelper.kt:76-99`):** Parses `json.error.message` if present; dedicated messages for `401` (invalid key), `402` (insufficient Pollen balance), and generic HTTP errors.

### 5.2 Supported Pollinations Models (`AIDialogHelper.kt:403-412`)
`flux_free` (default, free unlimited), `kontext`, `gptimage`, `gptimage-large`, `zimage`, `klein`, `nova-canvas`, `flux`.

### 5.3 Pollinations Account Verification & Quota Endpoints (`AIDialogHelper.kt:456-554`)
All use `Authorization: Bearer <pollinations_api_key>`:
- `GET https://gen.pollinations.ai/account/profile` â†’ `{ name?, githubUsername?, image? }`
- `GET https://gen.pollinations.ai/account/balance` â†’ `{ allowance?, pack?, total? }` **or** `{ balance? }`
- `GET https://gen.pollinations.ai/account/key/usage` â†’ `{ usage: Array<{ cost_usd?: number }> }` (summed for total cost + request count)

### 5.4 Built-In AI Style Preset Prompts (`AIDialogHelper.kt:68-79`)
| Preset ID | Prompt |
| :--- | :--- |
| `preset_cyberpunk` | `Neon cyberpunk portrait, futuristic city background, vibrant neon glow, hyperrealistic 8k render, octane render` |
| `preset_landscape` | `Breathtaking minimalist vector landscape, warm sunset gradient, majestic mountains and pine trees, aesthetic flat design` |
| `preset_abstract` | `Vaporwave abstract 3D geometric shapes, dark blue and purple neon gradient, fluid art, octane render` |
| `preset_space` | `Deep space nebula, glowing cosmic dust, distant galaxies, photorealistic, cinematic lighting, 8k wallpaper` |
| `preset_rainy` | `Cozy rainy city night view through a wet glass window, blurry neon streetlights, lofi aesthetic, dark chill vibe` |
| `preset_anime` | `Aesthetic anime art style, japanese city street at dusk, cherry blossoms, Studio Ghibli inspired, vibrant colors` |
| `preset_3d_avatar` | `Cute 3D Pixar style character avatar, smooth clay lighting, vibrant colors, clean studio background, highly detailed` |
| `preset_fantasy` | `Epic dark fantasy kingdom, glowing magical runes, misty enchanted forest, dramatic cinematic lighting, concept art` |
| `preset_synthwave` | `80s synthwave retro sunset, grid landscape, neon palm trees, chrome reflections, vintage VHS aesthetic` |
| `preset_dark_gothic` | `Dark gothic castle under a full moon, dramatic shadows, mysterious fog, dark academia aesthetic, ultra detailed` |

### 5.5 Emoji Picker API (`ChatActivity.kt:3005-3060`)
- `GET https://www.emoji.family/api/emojis?group=<groupName>&search=<query>&includeVariations=true`
  - `includeVariations=true` is passed when `groupName` is `"smileys-emotion"`, `"people-body"`, or omitted.
  - Returns JSON array of `{ emoji: string, ... }`.
  - Built-in hardcoded fallback list for `"flags"` if network fails.

### 5.6 Offline Speech-to-Text Model URLs (Reference, `AudioTranscriber.kt:30-50`)
- Vosk IT: `https://alphacephei.com/vosk/models/vosk-model-small-it-0.22.zip`
- Whisper.cpp GGML: `ggml-base.bin`, `ggml-small.bin`, `ggml-small-q5_1.bin`, `ggml-small-q8_0.bin`, `ggml-large-v3-turbo-q5_0.bin` under `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/`. (Web adaptation details in `SPEC-UI.md`.)

---

## 6. Vite / Reverse Proxy Configuration Blueprint (Reference)

Because `api.php` has **zero CORS headers** and rejects `OPTIONS` preflight, local dev MUST configure a proxy in `vite.config.ts`:

```ts
server: {
  proxy: {
    '/cryption-api': {
      target: 'https://your-server.example.com/CryptionChat',
      changeOrigin: true,
      rewrite: (path) => path.replace(/^\/cryption-api/, ''),
      headers: {
        // Optional if Altervista .htaccess filters non-OkHttp User-Agents
        'User-Agent': 'okhttp/4.12.0',
      },
    },
  },
}
```
> Keep `download.php` streaming intact (do not buffer body in proxy middleware) and ensure `Authorization` and `Range` headers are forwarded.
