# Changelog

All notable open-source milestones and version notes for **CryptionChat** are documented in this file.

## [79.7 (beta)] - 2026-12-25 (versionCode 79)

### UI Improvements (Android & Web)
- **Android Settings & Top Toolbar**: Moved **Linked Devices** directly into the main Settings list (`activity_main.xml` → `btn_set_linked_devices`, removed duplicate card from `dialog_security_settings.xml`) and moved the camera/QR icon (`action_scan_qr`) to the right of the search icon (`action_search`) in `main_menu.xml`.
- **Web Mobile Responsive Composer**: Fixed horizontal overflow of the chat composer on narrow mobile viewports (`<= 767px`), switched layout to `100dvh` with `interactive-widget=resizes-content`, added `min-width: 0` on composer containers/textarea (`16px` font to avoid iOS auto-zoom), moved secondary actions (Stickers, Disappearing Timer, View-Once) into the Attach menu on mobile, docked the Emoji Picker within viewport bounds, and shortened/ellipsized the disabled `KEY_CHANGED` placeholder (`sw.js` cache `cryptionchat-web-shell-v7`).

## [79.6 (beta)] - 2026-12-25 (versionCode 79)

### Multi-Device Notification & Presence Fixes
- **No Self-Notifications Across Linked Devices**: Fixed `NotificationService.kt` (Android) and `AppContext.tsx` (Web) so messages sent from your own account on another linked device still sync live into the conversation without triggering push/local notifications or mention alarms (`sw.js` cache `cryptionchat-web-shell-v5`).
- **Accurate Online Presence (`api.php`)**: Removed `cryptionchat_user_sessions.is_online` and `s.last_seen` updates from `handle_unified_poll` so background polling no longer marks offline users as permanently online; presence is now controlled exclusively by `set_user_status`, while `unified_poll` only refreshes `cryptionchat_user_devices.last_seen`.

## [79.5 (beta)] - 2026-12-25 (versionCode 79)

### Simultaneous Multi-Device Support (Android + Web)
- **Multi-Session Auth & QR Device Linking (`CC-DEV-CERT-v1`)**: Enabled Android and Web clients to stay logged into the same account concurrently via per-device sessions (`cryptionchat_user_sessions` with backward-compatible primary mirroring), isolated `device_num` identity bundles, and QR device linking (`cryptionchat://link?...`) verified and certified strictly by the primary device's `IK_sign` (`CC-DEV-CERT-v1`). Added Linked Devices management UI on both Android and Web (device list, primary approval, revocation, and history sync).
- **Per-Device E2EE Messaging, Group Sender Keys (`SK2:`) & History Sync**: Added per-device X3DH/Double Ratchet `DR1:` envelope fan-out (`envelopes_json`, `expected_devices` HTTP `409 devices_changed` retry, and idempotent `client_msg_id` reconciliation) including own sibling devices so sent messages decrypt seamlessly across devices. Extended group Sender Keys with `SK2:` / `CC-SKD-v2` (mandatory signature verification for secondary devices) and DR1-encrypted `history_sync` chunk transfer into the local encrypted vault.
- **Realtime Sync Events & Multi-Device WebRTC Calls**: Added `cryptionchat_sync_events` (`msg_edited`, `msg_deleted`, `chat_read`, `reaction_updated`, `device_list_changed`, `device_approved`, `call_answered_elsewhere`, `call_ended_elsewhere`), atomic `answer_call` claiming (preventing double answers across devices), and isolated per-device signaling delivery (`fetch_signals_internal`). Upgraded Room DB (`MIGRATION_4_5`) with composite `(peerUserId, deviceNum)` trust records and hardened all backend auxiliary endpoints (`download.php`, `upload_profile_picture.php`, `update_version.php`, `send_feedback.php`) for multi-session auth.

### Full Web App Feature Parity (`79.5 (beta)`)
- **UI, Media & Localization Parity**: Replaced all blocking `window.confirm`/`prompt` dialogs with styled `ConfirmModal` (including typed `"si"`/`"yes"` confirmation for Delete Group & Delete Account), wired 100% IT/EN localization across all components, added View-Once support for generic files, upgraded `AudioPlayer` to the singleton service with real decoded peak waveforms and `MediaSession` controls, added hold-to-record + slide-left-to-cancel + slide-up-to-lock voice recording, added cross-browser `jsQR` + QR image upload scanning, and upgraded `ImageEditorModal` with non-destructive eraser layer, zoom/pan, RGB sliders, and inline text overlay.
- **Discovery, Privacy, Outbox & PWA**: Wired full searchable Emoji Picker (`emoji.family` + offline categories + recents), Pollinations account key verifier (balance/usage), live fake-chat Glassmorphism preview, Haversine distance & accuracy badges on shared locations, touch swipe-to-reply and long-press menus, Desktop Notifications + Web Audio mention alarm chime, offline Outbox bubbles (retry/cancel) & chat list draft/pending previews, strict-CSP Live Dictation (Web Speech API) & manual voice-note transcripts, `ThreeTapDetector` decoy trigger, PWA update (`SKIP_WAITING`, cache `v4`) & install prompts, `DiagnosticsModal`, and `ErrorBoundary`.

## [79.4 (beta)] - 2026-12-25 (versionCode 79)

### End-to-End Encryption Hardening & Reliable Key Realignment
- **Identity Binding (`CC-IKDH-v2`) & Strict Validation**: Bound Diffie-Hellman identity key signatures to the owning user ID (with backward-compatible v1 fallback for older clients), enforced strict `secp256r1` curve validation across Android, Web, and server verification, validated canonical Base64 and GCM authentication tag bounds, and blocked cross-group, cross-sender, and self-overwrite Sender Key distributions.
- **Anti-Downgrade & Zero-Spin Key Sync**: Rejected legacy unauthenticated formats (`CBC`/`CTR1`) on E2EE v2 chats and calls, added a server-monotonic distribution cursor (`last_dist_id` / `latest_dist_id`) to `unified_poll`, enforced persistent exponential recovery backoff to stop OPK-burning loops, made One-Time Prekey allocation atomic (`FOR UPDATE`), and added automatic outbox re-encryption when session/Sender Key IDs rotate.
- **Performance & Memory Hygiene**: Moved network I/O outside crypto locks, moved `DR1:` decryption off the Android UI thread, added bounded LRU caches with cleanup on logout/wipe, zeroized sensitive key material buffers where supported, and added parallelized group key redistribution.

### Client, Web & Backend Security Hardening
- **Authenticated Server-Side TURN Proxy**: Removed embedded TURN/Metered credentials from Android and Web clients and routed ICE server retrieval through the authenticated `get_turn_credentials` backend action with short-lived caching and STUN fallback.
- **Android Privacy & Safer Media Handling**: Added `VISIBILITY_PRIVATE` redacted lock-screen notifications for messages and calls and an explicit confirmation prompt before opening `.apk` attachments; removed external font imports from the pre-release changelog page.
- **Web Client Isolation & Hardening**: Added table/row-bound AES-GCM AAD in IndexedDB (including encrypted media metadata and caches), strict multi-account scoping, strict CSP without `'unsafe-eval'`, PBKDF2-based panic/PIN hashing with lockout, safe arithmetic parser in decoy mode, and strict MIME/filename checks on downloads and stickers.
- **Backend & Admin Endpoint Hardening**: Implemented hashed session tokens with expiry (with legacy dual-lookup compatibility), rate limiting on sensitive actions, strict authorization checks across download/profile/feedback/version endpoints, hardened image validation with EXIF stripping, `realpath()` containment checks, hardened admin session/CSRF handling, and security headers across endpoints and `.htaccess`.

## [79.1 (beta)] - 2026-12-20 (versionCode 79)

### Faster WebRTC Call Connection & Signaling
- **Long-Poll Timeout & Instant Call-Mode Switch (`ApiClient.kt`, `NotificationService.kt`, `PollingPowerPolicy.kt`)**: Added dedicated `unified_poll` read timeouts (`35s` direct, `50s` over Tor) exceeding the server's `25s` hold window to stop false `SocketTimeoutException` error backoffs; immediately cancels stale in-flight long-polls whenever `activeCallIdForPolling` changes so the caller receives the SDP answer without waiting; removed the fixed `1s` inter-poll delay during active calls (`0ms` on healthy loops, `1s` on errors); preloads ICE servers on incoming calls and on `MainActivity` launch (when online and not using Tor).
- **Single-Offer SDP Negotiation & Fast Reconnection (`CallManager.kt`, `WebRtcClient.kt`)**: Prevented duplicate initial SDP offers from `onRenegotiationNeeded` before the first answer arrives, sent `IceRestart=true` strictly on real ICE restarts, ensured offers are flushed before queued ICE candidates, made the callee answer subsequent renegotiation offers automatically when already accepted, serialized answer creation and state updates on the main thread, and triggered caller-side ICE restart after `2.5s` in `DISCONNECTED` (instead of waiting until the `15s` drop timeout).
- **Parallel Audio-Only WebRTC Init & Persistent ICE Cache (`WebRtcClient.kt`, `MeteredcaManager.kt`, `MainActivity.kt`)**: Removed unused `EglBase` and hardware video codec factories for audio-only calls, initialized `PeerConnectionFactory` once per process, reduced `iceCandidatePoolSize` from `5` to `1`, lowered candidate batching delay from `350ms` to `150ms`, initialized `WebRtcClient` and ICE server retrieval in parallel on `Dispatchers.IO`, persisted valid Metered.ca JSON credentials in `SecurePrefs` (12h TTL) with a `2.5s` call-path timeout and `4s` OkHttp timeouts (preferring stale compatible cache before static fallback), closed OkHttp responses properly, fixed `active_call_metered_app` quota attribution on cache hits, and added `CallTiming` stage logs.

## [79.0 (stabile)] - 2026-12-20 (versionCode 79)

### 100% Offline Outbox Queue & Instant Weak-Network Messaging
- **Persistent Encrypted Outbox (`AppDatabase.kt` v4, `PendingMessageEntity.kt`, `PendingMessageDao.kt`, `PendingMessageManager.kt`)**: Added a unified SQLCipher-encrypted `pending_outbox` table (`MIGRATION_3_4`) storing queued text messages and file/media attachments across app restarts, process kills, and prolonged offline sessions in strict per-chat FIFO order.
- **Offline Attachment Staging & Zero Re-Download (`BackgroundUploadManager.kt`, `PendingMessageManager.kt`)**: Staged outgoing photos, videos, documents, and voice notes under `filesDir/pending_uploads` with `<16ms` optimistic chat bubbles before I/O or compression; automatically copies sent attachments into local chat media storage upon delivery so the sender never re-downloads their own files.
- **Flicker-Free Optimistic UI & Offline Chat Metadata (`ChatActivity.kt`, `MessageAdapter.kt`, `MainActivity.kt`, `LocalChatMetaCache.kt`)**: Introduced `STATE_SENT_AWAITING_SYNC` so messages transition immediately from clock to single checkmark upon server acknowledgement without disappearing before poll sync; cached group members, permissions, and chat headers in `SecurePrefs` for 100% offline chat navigation and cold-path E2EE encryption on reconnect.
- **Fast Weak-Signal Delivery & Zero-Idle-Drain Battery Policy (`ApiClient.kt`, `NotificationService.kt`, `E2eeSessionOrchestrator.kt`)**: Added a 0ms fail-fast offline OkHttp interceptor, dedicated `7s`/`10s` (`20s`/`25s` over Tor) timeouts for `send_message`, warm `ConnectionPool(8, 90s)` with instant stale-socket retry, and event-driven queue draining (`ConnectivityManager.NetworkCallback` + `NotificationService` wakeup with bounded 10s WakeLock and `2s..60s` exponential backoff, zero background timers while offline).

## [78.9 (beta)] - 2026-12-13 (versionCode 78)

### Offline Unlock & Reading Reliability
- **Always-Available Local Unlock (`BiometricHelper.kt`, `AuthActivity.kt`)**: Added `DEVICE_CREDENTIAL` fallback (`BIOMETRIC_STRONG | BIOMETRIC_WEAK | DEVICE_CREDENTIAL` on Android 11+, `BIOMETRIC_WEAK | DEVICE_CREDENTIAL` on Android 10) so users can always unlock locally via fingerprint, face, or device PIN/pattern even offline or after biometric lockout. Hid online Login/Register buttons for already-logged-in users on `AuthActivity`, prevented duplicate/colliding prompts, and skipped blocking network checks when offline.
- **Encrypted Local Chat List Cache (`LocalGroupCache.kt`, `MainActivity.kt`, `SessionLifecycleHelper.kt`)**: Persisted the user's chat list in `SecurePrefs` (encrypted at rest and cleared on account switch) so `MainActivity` displays all chats immediately on launch offline or under poor signal, allowing users to open any chat and read locally stored SQLCipher messages (`ChatActivity.loadLocalMessagesFirst()`).
- **Weak-Signal Resilience (`NetworkQualityMonitor.kt`, `ApiClient.kt`)**: Treated unvalidated active internet connections (`!NET_CAPABILITY_VALIDATED` on weak cellular) as `POOR` instead of `DISCONNECTED`, raised OkHttp `Dispatcher.maxRequestsPerHost` to `16`, and applied fail-fast timeouts (`12s`/`18s`, `25s`/`35s` over Tor) for lightweight API calls while keeping 10-minute timeouts for multipart uploads and file downloads.

### Instant & Deduplicated Message Sending
- **Immediate Optimistic UI & Zero Duplicate Sends (`ChatActivity.kt`, `PendingMessageManager.kt`)**: Cleared the message input immediately on the main thread upon tap, added a 600ms identical-text bounce guard, displayed optimistic pending messages in `<16ms`, and serialized encryption per chat (`Mutex`) and HTTP delivery per group in strict FIFO order.
- **Zero-Network Fast-Path E2EE Encryption (`E2eeSessionOrchestrator.kt`, `SenderKeyHelper.kt`, `ChatActivity.kt`)**: Eliminated blocking pre-send HTTP round-trips (`syncDistributions`, `syncPeerIdentityKeysSync`) whenever an active Double Ratchet pairwise session or distributed group Sender Key is already available locally, moving security refreshes to throttled background syncs.

## [78.8 (beta)] - 2026-11-27 (versionCode 78)

### Battery, Wakeup & Memory Optimization
- **Zero Hardware Wakeup Alarms on Wi-Fi (`PollingPowerPolicy.kt`, `NotificationService.kt`)**: Removed unnecessary `ELAPSED_REALTIME_WAKEUP` alarms (`ACTION_ALARM_WAKE_POLL`) on Wi-Fi even when Power Save Mode is active (replaced with a lightweight 10s coroutine pause in deep idle). On cellular networks, hardware wakeup alarms are now scheduled strictly when the device actually enters Deep Doze (`PowerManager.isDeviceIdleMode`), listening for `ACTION_DEVICE_IDLE_MODE_CHANGED`, reusing a single cached `PendingIntent`, and using a `+20s` timeout margin to eliminate premature alarm cancellations and kernel IPC overhead.
- **Native Changelog Viewer Without Chromium (`ChangelogHtmlFormatter.kt`, `BaseActivity.kt`, `dialog_webview.xml`)**: Replaced the `WebView` changelog dialog with a native `ScrollView` + `TextView` (`HtmlCompat.fromHtml` with sanitized HTML formatting, selectable text, and clickable links), preventing the in-process Chromium engine from loading (~42 fewer persistent background threads and ~60–70 MB less Native Heap/ZRAM).

### CI/CD
- **GitHub Actions JDK 21 Setup Fix (`.github/workflows/android-ci.yml`)**: Switched `actions/setup-java@v5` to `distribution: corretto`, `java-version: '21'`, `check-latest: true` for valid SemVer resolution aligned with `gradle/gradle-daemon-jvm.properties` while preserving CVE-2026-114938 mitigation (`-XX:-UseBASE64Intrinsics`).

## [78.7 (beta)] - 2026-11-25 (versionCode 78)

### Security (`CVE-2026-114938`)
- **Build Toolchain & CI Patching**: Upgraded the Gradle daemon JVM toolchain (`gradle/gradle-daemon-jvm.properties`) to patched **Amazon Corretto `21.0.13.1+2-LTS`** and pinned GitHub Actions CI (`.github/workflows/android-ci.yml`) to patched **Eclipse Temurin `21.0.13.1`**.
- **JVM Defense-in-Depth**: Enabled `-XX:-UseBASE64Intrinsics` across Gradle daemon args (`gradle.properties`), JVM unit test tasks (`app/build.gradle.kts`), and CI (`JAVA_TOOL_OPTIONS`) to mitigate the x86-64 AVX-512 VBMI Base64 intrinsic vulnerability (`CVE-2026-114938`).
- **Defensive Base64 Validation (`SafeBase64.kt`)**: Added strict pre-decoding length, alphabet, and padding validation across all cryptographic helpers (`DoubleRatchetHelper`, `EcdhHelper`, `EncryptionHelper`, `IdentityKeyManager`, `SenderKeyHelper`), verified with dedicated unit tests (`SafeBase64UnitTest`).

### Battery & Energy Optimization
- **Deep Sleep-Friendly Background Service (`NotificationService.kt`, `PollingPowerPolicy.kt`)**: Removed the continuous `PARTIAL_WAKE_LOCK` previously held during the 25s passive HTTP long-poll wait; short processing WakeLocks (`<= 8s`) are now acquired only when real events arrive (messages, incoming calls, WebRTC signals, key updates).
- **Network & Screen-Off Power Adaptation**: Added `ConnectivityManager.NetworkCallback` to fully suspend background polling when offline, exponential backoff on transient network errors (`5s -> 60s`), and adaptive deep-idle pauses (`15s`/`20s`, strictly within the 45s incoming-call window) on cellular/Power Save when the screen is off.
- **Reduced Background Traffic & IPC Overhead**: Throttled fallback `E2eeSessionOrchestrator.syncDistributions()` (immediate on hints/messages; periodic fallback increased to 5 min screen-on / 15 min screen-off), tuned `WatchdogReceiver` interval from 15 min to 2 hours with corrected `triggerAtMillis` (`ServiceScheduler.kt`), cached `DeviceUtils.getDeviceId()` and `ApiClient` auth credentials/Tor reachability, and cached `AutoUpdateManager` package/directory metadata to avoid repeated `PackageManager` IPC and FUSE/`MediaProvider` calls.

### UI Efficiency & Memory/Resource Leak Fixes
- **Foreground Polling & Storage Optimization**: Added dirty-checking before writing to `EncryptedSharedPreferences` in `MainActivity` and `ChatActivity`, batched chat metadata updates with `apply()`, throttled in-chat key distribution syncs and `invalidateOptionsMenu()`, added instant home-list refresh via local broadcast, and enforced `MaintenanceChecker` throttling in `BaseActivity`.
- **Native Memory & Stream Cleanup**: Guaranteed `Model.close()`, `Recognizer.close()`, `MediaCodec.release()`, and `MediaExtractor.release()` in `AudioTranscriber`; wrapped `ContentResolver` streams in `.use {}` (`FileUtils`, `ChatBackgroundManager`, `MainActivity`); added `WebView.destroy()` on changelog dismissal (`BaseActivity`); suspended background video on `MainActivity.onPause()`; detached `RecyclerView.adapter` in `ChatActivity.onDestroy()`; and switched `ScreenshotDestroyer` to `applicationContext` with shared coroutine scopes.

## [78.6 (beta)] - 2026-11-24 (versionCode 78)

### Updates & UX
- **Floating Background Update Pill**: Added `AutoUpdateManager.UpdateProgressListener` and a top floating progress banner (`BaseActivity.kt`, `layout_global_update_banner.xml`) showing live progress during silent background downloads and completion, clickable from any main screen to open the channel changelog (`Beta`/`Stable`).
- **Immediate Foreground Update Check**: Updated `AutoUpdateManager.onActivityReady` to trigger an immediate server check when opening/resuming the app while keeping the 10-minute throttle for background service polling (`78.5 (beta)`).
- **Silent Auto-Updater (`AutoUpdateManager.kt`, `AutoUpdateEvaluator.kt`)**: Replaced blocking pre-download update dialogs with silent background APK downloads (Beta & Stable channels, `Range` resume support, Tor/proxy aware via `ApiClient`, dedicated notification channel, cryptographic APK signature verification), direct Android system installer prompt on app open, and automatic downloaded-APK cleanup via `BootReceiver` (`ACTION_MY_PACKAGE_REPLACED`) and `MyApplication` (`78.4 (beta)`).

### Localization
- **Automatic English & Italian Support**: Added full runtime localization (`values/strings.xml` default English, `values-it/strings.xml` Italian, `locales_config.xml` for Android 13+) across 1,000+ strings, all layouts, menus, dialogs, foreground services, notifications, and locale-aware date/time formatting (`78.3 (beta)`).

### Compatibility
- **Android 16 KB Page Size Support**: Upgraded `sqlcipher-android` to `4.9.0@aar` and aligned native libraries and uncompressed packaging (`useLegacyPackaging = false`) for full 16 KB device compatibility (`78.2 (beta)`).

## [78.1 (beta)] - 2026-11-18 (versionCode 78)

### Security & Cryptography
- X3DH asynchronous Zero-Knowledge session bootstrap (`secp256r1`) paired with Double Ratchet forward-secret messaging (`X3dhHelper.kt`, `DoubleRatchetHelper.kt`, `E2eeSessionOrchestrator.kt`).
- Group E2EE messaging using Sender Keys (`SenderKeyHelper.kt`).
- Encrypted local Room database via SQLCipher (`AppDatabase.kt`) with `dr_vault` and `trusted_identities` tables.
- Unified OkHttp networking stack (`ApiClient.kt`, `SecureGlideModule.kt`) with SPKI Certificate Pinning and fail-closed Tor SOCKS5 routing (`OrbotHelper.kt`).
- Anti-forensics & emergency protection: Panic Code, Dead Man's Switch (`PanicHelper.kt`), active screenshot detection (`ScreenshotDestroyer.kt`), biometric gate (`BiometricHelper.kt`), and root detection (`RootDetectionHelper.kt`).

### Media, Calls & AI
- Encrypted WebRTC voice calls with dual-account TURN fallback (`WebRtcClient.kt`, `MeteredcaManager.kt`).
- On-device offline audio transcription powered by native `whisper.cpp` JNI (`WhisperLib.kt`) and Vosk (`AudioTranscriber.kt`).
- Generative AI image & translation helpers (`AIImageHelper.kt`, `AIDialogHelper.kt`).

### Open-Source Release Packaging
- Added standardized project structure (`LICENSE` Apache-2.0, `NOTICE` mandatory attribution, `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `docs/`, `.github/`).
- Automated source sanitization and pre-push security audit pipeline.
