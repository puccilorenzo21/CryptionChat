# CryptionChat Web — UI, UX, Features & Localization Specification (`SPEC-UI.md`)

> Derived strictly from the Android app audit (`docs/screenshots/01..12-*.png`, `res/values*`, `res/layout`, `res/menu`, `res/drawable`, `res/color`, `res/xml`, and `app/src/main/java/com/lollo1344/cryptionchat/*.kt`).  
> Baseline version in repo: `versionCode = 79`, `versionName = "79.1 (beta)"`.  
> Supported locales: `en`, `it` (`res/xml/locales_config.xml`).

---

## 1. Complete Screen & Navigation Map

### 1.1 High-Level Navigation Flow

```mermaid
flowchart TD
    Boot["App Launch / Auth Gate (AuthActivity)"]
    Boot -->|"user_id != -1 && biometric && locked"| BioUnlock["Local Unlock (Biometric / WebAuthn / PIN)"]
    Boot -->|"user_id != -1 && unlocked"| Main["Main Shell (MainActivity)"]
    Boot -->|"user_id == -1"| Welcome["Welcome Screen (AuthActivity)"]
    Boot -->|"Active Call"| Call["Call Screen / Modal (CallActivity)"]
    Boot -->|"maintenanceMode && !whitelist"| Maint["Maintenance Screen (MaintenanceActivity)"]
    Boot -->|"status == banned"| Banned["Banned Screen (BannedActivity)"]

    Welcome --> Login["Login (LoginActivity)"]
    Welcome --> Register["Register (RegisterActivity)"]
    Login --> Forgot["Forgot Password (ForgotPasswordActivity)"]
    Forgot --> Reset["Reset Password (ResetPasswordActivity)"]
    Reset --> Login
    Register --> Verify["Verify 6-Digit Code (VerifyCodeActivity)"]
    Verify --> Login
    Login -->|"Panic Code as password"| Wipe["Panic Wipe Protocol"]
    Login -->|"Success"| Main
    BioUnlock -->|"Success"| Main

    Main --> TabChats["Tab 1: Chats"]
    Main --> TabMe["Tab 2: Me (Profile)"]
    Main --> TabSettings["Tab 3: Settings"]

    TabChats --> Search["Search Users (SearchUserActivity)"]
    TabChats --> AddGroup["Add Group Dialog (Create / Join)"]
    TabChats --> QrScan["QR Invite Scanner"]
    TabChats --> ChatRoom["Chat Room (ChatActivity)"]
    TabChats --> GroupCtx["Chat/Group Context Menu (Pin / Invite / Leave / Delete)"]
    Search -->|"Panic Code on Enter"| Wipe
    Search --> ChatRoom

    ChatRoom --> CallType["Call Type Dialog (Normal vs IP-Protected Relay)"]
    CallType --> Call
    ChatRoom --> AttachSheet["Attach Sheet (Camera / Gallery / File / My Location / Request Location)"]
    ChatRoom --> ImgEditor["Image Preview & Editor Dialog"]
    ChatRoom --> ImgViewer["Fullscreen Zoomable Image Viewer"]
    ChatRoom --> StickerPicker["Sticker Picker Sheet (All / Favorites / Recent)"]
    StickerPicker --> StickerPreview["Sticker Preview Dialog"]
    ChatRoom --> Reactions["Reaction Quick Bar & Full Emoji Picker"]
    ChatRoom --> ReactionDetails["Reaction Details Modal"]
    ChatRoom --> ReadReceipts["Read Receipts Modal"]
    ChatRoom --> ViewOnce["View-Once Modals (Text / Photo / Audio / File)"]
    ChatRoom --> SafetyNum["Safety Number & QR Verification Sheet"]
    ChatRoom --> GroupSettings["Group Settings Dialog"]
    ChatRoom --> GroupMembers["Group Members Dialog"]
    ChatRoom --> RekeyChat["Chat Rekey / Sender Key Rotation Sheet"]
    ChatRoom --> BgSettingsChat["Chat Background Sheet (Per-chat)"]

    TabMe --> AiAvatar["AI Image Generator Dialog (Pollinations)"]
    TabMe --> ChangeUser["Change Username Dialog"]
    TabMe --> AvatarPreview["Avatar Zoom Modal"]

    TabSettings --> SecuritySheet["Security & Privacy Bottom Sheet"]
    SecuritySheet --> GlobalRekey["Regenerate Global E2EE Keys Sheet"]
    SecuritySheet --> ShizukuGuide["Shizuku / ADB Guide Modal (Android-only info)"]
    TabSettings --> BioToggle["Biometric / WebAuthn Toggle Dialog"]
    TabSettings --> NotifSettings["Mention Notification Settings Dialog"]
    TabSettings --> BgSettingsGlobal["App Background Sheet (Global Home/Chat)"]
    BgSettingsGlobal --> AiBg["AI Image Generator Dialog"]
    BgSettingsGlobal --> PredefBgs["Wallpaper Library Grid (Static + Live Video/GIF)"]
    TabSettings --> OledToggle["OLED Black Theme Dialog"]
    TabSettings --> VoiceModels["Voice Engine / Model Manager Sheet"]
    TabSettings --> GlassDialog["Transparency & Glass Effect Live Preview"]
    TabSettings --> ClearCache["Clear Cache Confirmation"]
    TabSettings --> RootTools["Advanced Tools (Root) [whitelisted dev only]"]
    TabSettings --> UpdateCheck["Force Update / Update Progress Screen"]
    TabSettings --> BetaDialog["Beta Program Dialog"]
    TabSettings --> FeedbackDialog["Report a Problem / Suggest Dialog"]
    TabSettings --> DeleteAccount["Delete Account Confirmation"]
    TabSettings --> Changelog["What's New & Changelog Modal"]
```

---

### 1.2 Screen & Modal Inventory

#### A. Global Chrome & System Overlays (`BaseActivity.kt`)
- **Global Network Status Banner** (`layout_global_network_banner.xml`):
  - Positioned floating just below the toolbar (`12dp` horizontal margins, `8dp` top margin below toolbar, `12dp` corner radius, `6dp` elevation).
  - Hidden on `CallActivity`, `BannedActivity`, `MaintenanceActivity`, and when status is `GOOD`.
  - `DISCONNECTED`: background `#93000A` (`error_container_dark`), text `#FFDAD6` (`on_error_container_dark`), icon `ic_signal_off`, message `network_status_disconnected`.
  - `POOR`: background `#433400` (`warning_container_dark`), text `#FFECB3` (`on_warning_container_dark`), icon `ic_signal_poor`, message `network_status_poor`.
- **Global Floating Update Pill** (`layout_global_update_banner.xml`):
  - Centered top pill (`230dp–360dp` width, `20dp` radius, `8dp` elevation, `1dp` colored stroke), click opens Changelog modal.
  - Beta accent `#FF9800` (stroke `#80FF9800`, text `#E65100` light / `#FFB74D` dark); Stable accent `#0070EB` (stroke `#800070EB`, text `#005BBF` light / `#70B1FF` dark).
  - Includes progress bar (`3.5dp` track, indeterminate or `0–100%`) and `What's new ›` hint.
- **Broadcast Notice Dialog**: Server-pushed system announcement shown via `MainActivity.checkForBroadcastMessage()`.

#### B. Public Auth Flow (`AuthActivity`, `LoginActivity`, `RegisterActivity`, `ForgotPasswordActivity`, `ResetPasswordActivity`, `VerifyCodeActivity`)
1. **Welcome / Local Unlock (`activity_auth.xml`)**:
   - Centered app logo (`120dp`), title `Welcome to CryptionChat` (`auth_welcome`).
   - Logged-out state: Elevated `Log In` button + Outlined `Sign Up` button.
   - Logged-in + Biometric locked state: Hides login/register buttons (work offline), shows centered `32dp` fingerprint icon button (`buttonBiometricLogin`) and auto-triggers unlock prompt after `150ms`.
   - Note: Checks `maintenanceMode` asynchronously on launch only if online and logged in (`lollo` and `test` are whitelisted).
2. **Login (`activity_login.xml`)**:
   - Toolbar with back arrow + title `Log In`.
   - Outlined Email input (`editTextEmail`), Outlined Password input with visibility toggle (`editTextPassword`).
   - **Panic Trigger #1**: Entering the saved Panic Code as password executes `PanicHelper.executePanicProtocol()`.
   - Right-aligned `Forgot password?` link.
   - Full-width `Log In` primary button. Handles `status == "banned"` redirect.
3. **Register (`activity_register.xml`)**:
   - Username, Email (validated), Password inputs with inline errors.
   - Submits Step 1 (`registerRequestCode`), handles `banned`, navigates to `VerifyCodeActivity`.
4. **Verify Code (`activity_verify_code.xml`)**:
   - 6-digit email verification code input + `Verify and Sign Up` button. On success redirects to `LoginActivity` clearing back stack.
5. **Forgot Password (`activity_forgot_password.xml`)**:
   - Back toolbar, description, Email input, `Send Code` button -> `ResetPasswordActivity`.
6. **Reset Password (`activity_reset_password.xml`)**:
   - Back toolbar, 6-digit Recovery Code + New Password inputs, `Reset Password` button -> `LoginActivity`.

#### C. Main Shell (`activity_main.xml`, `bottom_nav_menu.xml`, `main_menu.xml`)
- **Persistent Layering**: Custom background layer (`ImageView` / looping muted `VideoView` / black opacity overlay) behind transparent `AppBarLayout`, tab content, and `BottomNavigationView`.
- **Top Toolbar**: Title updates per tab (`CryptionChat` / `My Profile` / `Settings`). Right actions: `action_scan_qr` (`ic_camera` / QR icon in screenshot `01-chats.png`) and `action_search` (`user_search`).
- **Bottom Navigation Bar** (3 tabs, pill active indicator as seen in `01-chats.png`–`03-settings.png`):
  - `nav_chats` (`Chats`, `ic_chat_bubble`) — supports unread badge count.
  - `nav_me` (`Me`, `ic_person`).
  - `nav_settings` (`Settings`, `ic_settings`).
- **Tab 1 — Chats (`layout_chats`)**:
  - Grouped RecyclerView with section headers (`Pinned` / `Recent` via `item_group_header.xml`).
  - Chat/Group Card (`item_group.xml`, `16dp` radius, glassmorphic dynamic alpha/stroke/reflection):
    - `52dp` circular avatar (`ic_person` or `ic_group` fallback) + `14dp` bottom-end green online dot (`#4CAF50`). Clicking avatar opens zoom dialog.
    - Chat/Group name (for private chats formatted as `otherUser`, stripping current username & `&` delimiter).
    - Subtitle priority:
      1. Draft (`✏️ Draft: ...`, italic, error color)
      2. Pending offline message overlay (`⏳ You: ...` queued, or `✓ You: ...` `SENT_AWAITING_SYNC`)
      3. Decrypted last message preview (handles media JSON: `📷 Photo`, `🎥 Video`, `🎵 Voice message`, `📎 File: ...`, `[REQ_LOC]`, shared Maps link, ZK sync/disable notices, or `🔒 Encrypted message` fallback)
      4. Group code (`Code: ...`) or `No messages.`
    - Timestamp top-right, optional `14dp` pin icon left of timestamp, circular/pill unread badge (`#93000A` dark error container, `14dp` radius, min `24dp` width) bottom-right.
    - Long-press (with haptic click) context menu:
      - Public Group: Pin/Unpin, Create one-time invite (24h link + QR modal), Share permanent code (code/link + QR modal), Leave Group, Delete Group (requires typing `yes`/`si`).
      - Private Chat: Pin/Unpin, Delete Chat (irreversible for both).
  - Empty state: `80dp` chat bubble icon + `No active chats`.
  - FAB (`fabAddGroup`, `#4285F4` tint, white `+`, positioned above bottom nav): opens `dialog_add_group.xml` (`Create New Group` / `Join a Group`).
- **Search Users (`activity_search_user.xml`, `menu_search_user.xml`)**:
  - Auto-expanded search bar with `300ms` debounce live search.
  - **Panic Trigger #2**: Pressing Enter/Submit when query matches Panic Code triggers `PanicHelper.executePanicProtocol()`.
  - Tapping a user opens or creates the private chat and launches `ChatActivity`.
- **Tab 2 — Me / Profile (`layout_me`, screenshot `02-profile.png`)**:
  - `120dp` circular avatar inside `132dp` upload progress ring (`CircularProgressIndicator`), tap to zoom.
  - Bold username + `Active Account` label (`colorPrimary`).
  - Grouped Card (`16dp` radius) with 4 rows separated by subtle dividers:
    1. `Change Image` (file/gallery picker -> crop/upload)
    2. `Generate Profile Photo with AI` (blue accent, opens Pollinations AI dialog)
    3. `Remove Image` (error red)
    4. `Change Username` (requires new username ≥ 3 chars + current password confirmation via `dialog_change_username.xml`)
  - Tonal error `Log Out` button (`colorErrorContainer`).
- **Tab 3 — Settings (`layout_settings`, screenshot `03-settings.png`)**:
  - 4 grouped `16dp` rounded cards:
    - **Card 1 (Security)**: `Account, Privacy & Security` (opens bottom sheet), `Biometric Login` (toggle dialog).
    - **Card 2 (Personalization & AI)**: `Notifications & Sounds`, `App Background`, `OLED Black Theme`, `Voice Model (Vosk/Whisper)`. *(Note: `Transparency Customization` row also exists in screenshot `03-settings.png` and `MainActivity.showGlassmorphismSettingsDialog()` — include it in Web Settings!)*
    - **Card 3 (Storage & Dev)**: `Manage Storage (Clear Cache)`, `Advanced Tools (Root)` (hidden unless whitelisted user `lollo`/`test` on rooted device).
    - **Card 4 (System & Account)**: `Force Update`, `Beta Program`, `Report a Problem`, `Delete Account Permanently` (error red).
  - **App Info Footer Card** (`24dp` radius, `1dp` outline): `56dp` icon, `CryptionChat`, `Version X (Build Y)`, `Stable/Beta Channel • End-to-End Encryption`, tonal pill button `What's New & Changelog`, footer tagline.

#### D. Security & Privacy Bottom Sheet (`dialog_security_settings.xml`, screenshots `04..06`)
Modal bottom sheet with drag handle, header + close `X`, scrollable cards, sticky bottom `Cancel` + filled pill `Save` footer.
1. **Privacy & Visibility** card (`20dp` radius, `1dp` outline):
   - `Send read receipts` switch (default `true`; note ephemeral messages still notify on open).
   - `Hide online status and last seen` switch (`privacy_hide_online_status`).
   - `Disable "typing" indicator` switch (`privacy_disable_typing`).
2. **E2EE Encryption & Media** card:
   - `Auto-enable Zero Knowledge` switch (default `true`; resets manual local ZK blocks when enabled).
   - `Auto-download media` switch (default `true`).
   - Clickable highlighted sub-card (`14dp` radius, `1dp` `colorPrimary` border) `Manage or regenerate E2EE keys` with pill `Open` button -> opens `dialog_regenerate_keys.xml`:
     - Card 1 (`Recommended`): Rotate PreKeys (Signed & One-Time) — keeps Safety Number unchanged.
     - Card 2 (`Identity Change (Advanced)`): Regenerate Full Identity Key — resets sessions, triggers TOFU warnings for peers (requires confirmation dialog).
3. **Proxy Settings (Tor)** card:
   - `Use SOCKS5 Proxy` switch (fail-closed mode).
   - Expandable Host (default `127.0.0.1`) & Port (default `9050`) inputs.
   - Red warning text if enabled & Orbot unreachable.
4. **Emergency Triggers** card (crimson `colorErrorContainer` `#93000A` bg, `1dp` `colorError` border — screenshot `05`):
   - `Destruction Code (Panic Code)` + `?` help button + password-masked input (SHA-256 salted hash `SHA256:` stored in prefs).
   - `Remote Kill Switch (Via Chat)` + `?` help button + password-masked input (supports exact prefix + suffixes `/off`, `/reboot`, `/uninstall`; ignores self-sent messages).
   - Tonal button `Shizuku / ADB activation guide` (`dialog_shizuku_guide.xml`).
5. **Self-Destruct & Data** card (screenshot `06`):
   - `Dead Man's Switch`: slider `0..30` days (step `1`, `0` = `Disabled`, else `X days`).
   - `Total Destruction (Delete Account)` switch (default `false`; makes panic also delete server account).

#### E. Chat Room (`activity_chat.xml`, `toolbar_chat.xml`, `chat_menu.xml`, screenshots `09..12`)
- **Background Layer**: Per-chat custom image/video -> fallback to global chat background -> fallback to surface color, with adjustable brightness/opacity overlay (`default opacity = 0.6`, overlay alpha `= 1 - opacity`).
- **Top Toolbar** (`toolbar_chat.xml`):
  - Back arrow, `40dp` circular avatar + title + subtitle (`Online`, `Last seen...`, `X is typing...`, `Multiple people are typing...`). Clicking title/avatar area opens Group Members / Chat Info.
  - Lock icon `🔒` shown next to title for encrypted chats (screenshot `09`).
  - Actions: `Group Settings` (groups only, `ifRoom`), `Call` (private chats only, `ifRoom`), overflow menu: `Security & Safety Number`, `Regenerate Encryption Keys`, `Chat Background`, `Clear Chat` (error tint).
- **TOFU Key-Change Banner** (injected dynamically below toolbar):
  - Blocks message, edit, and file sending when peer identity key changed; tapping opens Safety Number verification sheet.
- **Message List (`RecyclerView`, `stackFromEnd=true`, custom scrollbar)**:
  - **11 View Types** (`MessageAdapter.kt`): Date Header, Sent/Received Text, Sent/Received Image (with caption + circular download/upload progress), Sent/Received File (icon, filename up to 2 lines, size, circular progress), Sent/Received Audio (play/pause, seekbar, monospace duration, inline transcribe button + collapsible transcription progress/text), Sent/Received View-Once (`ic_view_once`, italic label: `Photo • Tap to view`, `File • Tap to view`, `Voice message • Tap to listen`, `Message • Tap to view`, `Opened` muted state).
  - **Swipe-to-Reply**: `ItemTouchHelper` swipe gesture reveals reply indicator (`reply_swipe_background.xml`) and populates `replyPreviewLayout`.
  - **Message Status Icons** (sent messages):
    - `-1`: `ic_clock` (outline gray) — pending/offline queued
    - `0`: `ic_check` (outline gray) — sent
    - `1`: `ic_check_all` (outline gray) — delivered
    - `2`: `ic_check_all` (`#FFC107` `read_receipt_yellow`) — read (clickable -> Read Receipts modal)
  - **Edited tag**: `(edited)` next to timestamp.
  - **Reactions**: Wrapping pill chips (`FlexboxLayout`, `view_reaction.xml`) below bubble; tap chip to open Reaction Details modal (`dialog_reaction_details.xml`).
  - **Location Messages**: Maps link preview + optional OSRM straight-line/road distance info; incoming `[REQ_LOC]` renders `Share` (tonal) + `Decline` (error text) buttons inline.
  - **Scroll-to-Bottom FAB**: `40dp` primary FAB (`ic_arrow_down`) shown when scrolled up.
- **Bottom Composer Stack (`layout_chatbox_container`)**:
  - `admins_only_banner`: Shown when group is admins-only and current user is not admin.
  - `uploadProgressLayout`: Label (`Uploading media...`), percentage, cancel `X`, linear progress bar.
  - `replyPreviewLayout`: `4dp` primary left bar, author name, 1-line truncated quote, close `X`; clickable to jump to quoted message.
  - **Input Row** (`text_input_card`, `28dp` pill radius, `3dp` elevation, `1dp` outline):
    - `buttonAttach` (`ic_attach_file`) -> Attach dialog (`Camera`, `Gallery`, `File`, `My Location`, `Request Location` — screenshot `10`).
    - `buttonSticker` (`ic_sticker`) -> Sticker Picker sheet.
    - `editTextMessage` (multiline up to 6 lines, `flagNoPersonalizedLearning`, `textNoSuggestions`, `@` triggers Mention picker including `@All`/`@Tutti`).
    - `buttonViewOnce` (checkable `①` icon `ic_view_once` -> `colorPrimary` when armed — screenshot `09` shows `1` button).
    - **Recording Overlay** (`recording_layout`, swaps over input row when recording): pulsing red mic icon, monospace `00:00` timer, delete trash button (when locked), hint `< Cancel | Lock ^`. Min duration `1000ms`.
  - **Action FAB (`48dp`)**: Swaps between `buttonRecordAudio` (`ic_mic`, secondaryContainer), `buttonSend` (`ic_send`, primary, when text entered), and `button_send_recording` (`ic_send`, primary, when locked recording).

#### F. Specialized Chat Modals
1. **Safety Number & QR Verification (`dialog_safety_number.xml`)**:
   - Contact name, TOFU status pill:
     - Verified: text `#66BB6A`, pill bg `#1F2E7D32`
     - Key Changed: text `#EF5350`, pill bg `#29C62828`, card stroke `#EF5350`
     - Unverified: text `#FFA726`, pill bg `#24EF6C00`
   - Safety Emojis (`28sp`), 60-digit Safety Number (4-per-row monospace + Copy button), white-framed `184dp` QR code + `Scan contact's QR`, action buttons (`Mark as Verified`, `Accept Key Change`, `Regenerate Chat Keys`, `Close`).
   - Group version shows epoch count + `Verify Members` / `Rotate Sender Key`.
2. **View-Once Modals** (`dialog_view_once_text/image/audio/file.xml`, screenshot `12`):
   - `①` icon + title (`Ephemeral Text` / `Photo` / `Audio` / `File`), content box (zoomable image / audio player / open file button), warning text, full-width crimson `Close & Destroy` button.
3. **Sticker Picker & Preview** (`dialog_sticker_picker.xml`, `dialog_sticker_preview.xml`):
   - Header actions: Scroll Top, Scroll Bottom, Sort/Filter (Newest, Oldest, A–Z, Z–A), Export ZIP, Import ZIP, Delete All (red).
   - 3 tabs: `All`, `Favorites ⭐`, `Recent 🕒`.
   - Grid of `90dp`-tall animated WebP stickers; click previews/sends, long-press opens preview dialog (`Send Sticker`, `Add/Remove Favorites`, `Delete Sticker`).
4. **Reactions & Emoji Picker** (`dialog_reactions.xml`):
   - Quick bar: `👍`, `❤️`, `😂`, `😲`, `😢`, `🙏` + expand button.
   - Full picker: live emoji search, category tabs, custom free emoji input, Copy Text / Edit Message / Delete Message quick actions integrated in the long-press flow.
5. **Image Preview & Editor** (`dialog_image_preview.xml`):
   - Pure `#000000` canvas, translucent `#80000000` top toolbar (`Close`, `Precision Zoom`, `Crop`, `Undo`, `Text`, `Pen/Brush`).
   - Expandable `#90000000` bottom panel: brush thickness slider (`5..80px`, default `25px`), 10 preset colors (`WHITE`, `BLACK`, `RED`, `#FF4081`, `#9C27B0`, `BLUE`, `CYAN`, `GREEN`, `YELLOW`, `#FF9800`) + custom RGB color picker modal.
   - Pill caption input + `52dp` Send FAB.
6. **Group Settings (`dialog_group_settings.xml`) & Group Members (`dialog_group_members.xml`)**:
   - Group avatar (`80dp` inside `92dp` progress ring) with `Change Image`, `Generate with AI`, `Remove Image`.
   - Group name edit field, `Only admins can send messages` switch, `Auto-delete Messages` slider (`0..60` minutes, step `1`, `0` = `Never`).
   - Group members list: avatar, username, admin crown icon (`ic_admin_crown`), scrolling online/last-seen marquee; long-press options: Verify Identity/Safety Number, Make/Remove Admin, Kick from group.
7. **Chat Rekey (`dialog_chat_rekey.xml`)**:
   - Private chat: New E2EE session (`X3DH + Double Ratchet`).
   - Group v2: Group Sender Key Rotation (`epoch` rotation).
   - Group v1 legacy: Symmetric key regeneration.
8. **Voice Call Type Dialog (`dialog_call_type.xml`)**:
   - `Normal Call (Recommended)` vs `IP-Protected Call (Relay Server)` vs `Cancel`. Blocked if Proxy/Tor is enabled (`call_error_tor_enabled`).

#### G. Voice Call Screen (`activity_call.xml`, `CallActivity.kt`)
- Fullscreen `#000000` + blurred peer avatar backdrop (`alpha=0.6`) + `#A6000000` (65% black) scrim.
- Top badge: `ic_lock` + uppercase `E2E PROTECTED CALL` (`#A0AEC0`, `12sp`, bold, `letterSpacing=0.05`).
- Center: `160dp` circular avatar (`2dp` `#33FFFFFF` stroke, `12dp` elevation), `32sp` bold white username, status text (`Deriving E2EE keys...`, `Fetching keys...`, `Ringing...`, `Incoming call`, `Connecting...`, `Reconnecting...`, `No network...`).
- When active: `22sp` timer (`MM:SS` or `H:MM:SS`) + frosted stats pill (`bg_call_stats_pill.xml`: `#40000000`, `16dp` radius, `1dp` `#20FFFFFF` stroke) containing network signal icon (`GOOD`=blue `#0D47A1`, `POOR`=amber `#FFECB3`, `DISCONNECTED`=red `#BA1A1A`), green `HD` badge (`#4CAF50` bg, `#121212` text), monospace bitrate (`▼10 ▲220 kbps`).
- Controls row (`64dp` circular buttons): Mute (`ic_mic`/`ic_mic_off`) & Speaker (`ic_volume_up`). Unchecked: `#33FFFFFF` bg / white icon; Checked: `#FFFFFF` bg / `#121212` icon.
- Action row (`76dp` FABs): Red End Call (`#FF3B30`, `ic_call_end`) + Green Answer Call (`#34C759`, `ic_call`, incoming only).

#### H. Maintenance, Banned & Update Progress
- **Banned (`activity_banned.xml`)**: `100dp` error lock icon, `ACCESS DENIED`, explanatory message, `Close App` button (`colorErrorContainer`). Back button exits.
- **Maintenance (`activity_maintenance.xml`)**: `80dp` primary gear icon, `Maintenance in Progress`, clickable auto-linked message. Polls every `15s` until `maintenanceMode == false`, then waits `1s` and reloads Auth.
- **Update Progress (`activity_update_progress.xml`)**: Icon, title, wait text, progress bar + `X MB of Y MB (Z%)`, `Install` / `Retry` buttons. (Web maps to PWA Service Worker update prompt.)

#### I. Personalization & AI Modals
- **App Background (`dialog_background_settings.xml`, screenshot `08`)**: Full-width blue `Generate with AI` card button, side-by-side `Gallery` and `Library` buttons, `Background Opacity` slider (`default 60%`), red `Reset default background`. Applies to `Home Only`, `Chat Only`, or `Both` (or current chat when launched inside chat).
- **Wallpaper Library (`dialog_predefined_backgrounds.xml`)**: Grid of server-hosted static images, GIFs, and looping muted MP4/WebM/MKV live wallpapers with `LIVE` badge (`bg_live_badge.xml`, error red `12dp` pill).
- **AI Image Generator (`dialog_ai_generator.xml`)**: Settings gear button (Pollinations API Key + wallet/usage check + 8 models: `flux_free`, `kontext`, `gptimage`, `gptimage-large`, `zimage`, `klein`, `nova-canvas`, `flux`), prompt textarea, 10 single-select quick style chips (`Cyberpunk`, `Landscape`, `Abstract`, `Space`, `Lofi Rain`, `Anime`, `3D Render`, `Fantasy`, `80s Synthwave`, `Gothic`), `Generate Image` button, loading spinner (`5–10s`), `350dp` preview card, `Set as Background` tonal button.
- **Mention Notification Settings (`dialog_notification_settings.xml`, screenshot `07`)**: `Mention sound duration` slider (`3..30s`, step `1`, default `10s`), `Respect Silent/Do Not Disturb` switch, `Show notification content` switch (with privacy warning).
- **Voice Model Manager (`dialog_transcription_settings.xml`)**: Free storage indicator, 7 offline model options with status (`Installed (size)` / `Not installed`), download/redownload/remove actions, and per-model help button:
  - `vosk` (~45 MB, `vosk-model-small-it-0.22.zip`)
  - `whisper` Base (~148 MB, `ggml-base.bin`)
  - `whisper_small_q5` (~190 MB, recommended, `ggml-small-q5_1.bin`)
  - `whisper_small_q8` (~264 MB, `ggml-small-q8_0.bin`)
  - `whisper_small` Full (~488 MB, `ggml-small.bin`)
  - `whisper_turbo_q5` (~547 MB, `ggml-large-v3-turbo-q5_0.bin`)
  - `hybrid` (Vosk + Whisper Base side-by-side)
- **Transparency & Glass Effect (`MainActivity.showGlassmorphismSettingsDialog()` + `layout_fake_chat_preview.xml`)**: Live interactive fake chat preview overlay (`Lollo (Preview)`) behind floating sliders panel with `↺ Reset Defaults` and Save.
- **Report a Problem (`MainActivity.showFeedbackDialog()`)**: Radio/chip selector (`Malfunction / Bug 🐛`, `New Idea / Feature 💡`) + details text field. Note: `BugReporter.kt` itself is strictly local/anti-forensics (no logcat upload).
- **Advanced Tools (Root) (`dialog_root_tools.xml`)**: Whitelist-only (`lollo`/`test` on rooted Android) diagnostic shell; **N/A on Web** (can optionally show a safe Web Diagnostics panel for dev accounts: IndexedDB size, SW status, Crypto support, cache wipe).

---

## 2. Exhaustive Feature Checklist (Android → Web Mapping)

| Category | Android Feature / Class | Key Behavior & Details | Web Implementation & Browser Adaptation |
| :--- | :--- | :--- | :--- |
| **Auth** | Email/Password Login (`LoginActivity`) | Checks Panic Code on password field, stores session/token, syncs prekeys | Web form + Panic Code interception before API call; token & encrypted keys stored in IndexedDB/memory (never plaintext `localStorage` for secrets) |
| **Auth** | Register + 6-digit Email Verify (`RegisterActivity`, `VerifyCodeActivity`) | 2-step signup with email validation & OTP | Same 2-step flow with 6-digit OTP input |
| **Auth** | Forgot / Reset Password (`ForgotPasswordActivity`, `ResetPasswordActivity`) | 6-digit email recovery code + new password | Same 2-step flow |
| **Auth** | Biometric Unlock (`BiometricHelper`, `AuthActivity`) | Fingerprint/Face/Device Credential offline unlock | **WebAuthn** (Passkey / platform authenticator `userVerification: "required"`) + fallback **local PIN/passphrase** lock screen (PBKDF2/AES-GCM key wrap) |
| **Auth** | Single-device / Ban / Maintenance (`BannedActivity`, `MaintenanceActivity`) | Polls `update_version.php` every 5m (15s on maintenance screen); whitelist `lollo`/`test` | Same checks via fetch polling; full-screen non-dismissible overlays |
| **Storage** | Encrypted Local DB (`AppDatabase` Room v4 + SQLCipher, `LocalMessageManager`) | Offline messages, reactions, view-once flags, edited/status state | **IndexedDB** encrypted at rest with **WebCrypto AES-256-GCM** (per-session or PIN-derived key) |
| **Storage** | Offline Outbox Queue (`PendingMessageManager`) | FIFO queue (`STATE_QUEUED=0`, `STATE_SENT_AWAITING_SYNC=1`), TTL `120s`, exponential backoff `2s..60s`, cancel queued send | **IndexedDB `pending_outbox` store** + `online` event listener + exponential backoff (`2s→60s`) + Background Sync API when supported |
| **Storage** | Local Group & Meta Caches (`LocalGroupCache`, `LocalChatMetaCache`) | Instant offline render of chats, members, admin flags, auto-delete, `e2eeVersion`, `membershipEpoch` | Encrypted IndexedDB object stores (`groups_cache`, `chat_meta_cache`, `members_cache`) |
| **Storage** | Local Attachment Cache & Staging (`BackgroundUploadManager`) | Zero re-download of own sent media; cache clear action | **OPFS** (Origin Private File System) or IndexedDB Blob store (encrypted chunks) + `Clear Cache` button |
| **Chats** | Chat & Group List (`MainActivity`, `GroupAdapter`) | Pinned vs Recent headers, online dot, drafts, pending preview, unread badges, long-press options | Same list in left sidebar pane (desktop) / main view (mobile); right-click + long-press context menu + hover quick actions |
| **Chats** | User Search (`SearchUserActivity`) | Live debounced (`300ms`) search + Panic Code on Enter | Instant debounced search bar/modal; Enter checks Panic Code |
| **Chats** | Groups CRUD & Invites (`MainActivity`, `ChatActivity`) | Create, join via code/QR/`join.php?code=`, 1-time 24h link, permanent code, pin, leave, delete (`type 'yes'/'si'`), admins-only mode, kick/promote admin, group photo/name | Full parity; URL query param `?code=` deep link handling + `getUserMedia` QR scanner (`jsQR`/`BarcodeDetector`) + Canvas QR generator |
| **Messaging** | Text, Edit, Delete, Copy (`ChatActivity`, `MessageAdapter`) | E2EE text, edit tag `(edited)`, delete for everyone, copy to clipboard | Full parity via `navigator.clipboard.writeText` |
| **Messaging** | Reply / Swipe-to-Reply & Jump | Swipe message -> quote bar; click quote scrolls & highlights original | Pointer drag/swipe on touch + desktop hover Reply button / double-click; smooth `scrollIntoView` + highlight pulse |
| **Messaging** | Mentions (`@user`, `@All`/`@Tutti`) | Autocomplete dialog on `@`, JSON array of IDs attached | Floating `@` mention popover keyboard-navigable (Arrow/Enter/Esc) |
| **Messaging** | Reactions & Emoji Picker | Quick bar `👍 ❤️ 😂 😲 😢 🙏`, searchable full emoji picker, custom emoji, reaction details modal | Same 6 quick emojis + categorized searchable picker + custom emoji input + modal viewer |
| **Messaging** | Read Receipts & Typing & Presence | 4 states (`-1` clock, `0` ✓, `1` ✓✓, `2` yellow ✓✓ `#FFC107`), Read By modal, privacy toggles | Full parity respecting `send_read_receipts`, `privacy_hide_online_status`, `privacy_disable_typing` |
| **Messaging** | Auto-Delete Timer (Groups) | Slider `0..60` min (`0` = Never) | Same slider in Group Settings; local expiry cleanup timer |
| **Messaging** | Ephemeral / View-Once (`Text`/`Image`/`Audio`/`File`) | Toggle `①` button; modal with `Close & Destroy` warning; marks opened on server & wipes local copy | Full parity; renders in-memory Blob URL revoked on modal close, warns on `visibilitychange`/blur |
| **Media** | Camera, Gallery, File Upload | Multipart/chunked upload with cancel & progress bar | `<input type="file">`, `getUserMedia` camera capture modal, Drag-and-Drop onto chat pane, chunked fetch upload with `AbortController` cancel |
| **Media** | Image Preview & Editor (`dialog_image_preview.xml`) | Crop, Zoom/Pan, Undo, Text overlay, Brush (`5..80px`, 10 colors + RGB picker), Caption | HTML5 `<canvas>` editor with crop rectangle, freehand brush, draggable text, undo stack, RGB picker, caption bar |
| **Media** | Fullscreen Image Viewer | Pinch-zoom / pan viewer | Lightbox modal with wheel zoom, pan, Esc to close |
| **Media** | Location Sharing & Requests | Static GPS pin (`maps.google.com/?q=`), `[REQ_LOC]` Share/Decline buttons, Haversine/OSRM distance | **Geolocation API** (`navigator.geolocation.getCurrentPosition`), same Share/Decline UI & static link; Leaflet/OSM link fallback |
| **Audio** | Voice Note Recorder (`AudioRecorderHelper`) | Hold-to-record, slide-left cancel, slide-up lock, `min 1000ms`, `AAC/m4a 44.1kHz 96kbps` | **`MediaRecorder` API** (`audio/webm;codecs=opus` or `audio/mp4` on Safari), click-or-hold toggle, timer, cancel/send, live waveform preview |
| **Audio** | Voice Note Player (`AudioPlayerService`) | Play/Pause/Seek, background notification MediaSession | HTML5 `<audio>` / Web Audio engine with single active player sync + **`navigator.mediaSession`** lock-screen controls |
| **Audio** | Offline Audio Transcription (`AudioTranscriber`) | Vosk IT (~45 MB), Whisper Base/Small Q5/Q8/Full/Large-v3-Turbo Q5, Hybrid | **Layered Web Strategy**: (1) **Transformers.js / Whisper WASM (WebGPU/WASM)** cached via Cache API/OPFS for offline private neural transcription matching Android model tiers (`tiny`/`base`/`small` quantized), (2) optional **Web Speech API** fallback notice (warn: sends audio to browser vendor — disabled by default for privacy unless user opts in), (3) graceful download/progress UI |
| **Stickers** | Sticker Picker & Favorites/Recent (`StickerAdapter`) | Tabs (`All`, `Favorites ⭐`, `Recent 🕒`), 4 sorts, animated WebP, preview/delete | IndexedDB sticker store supporting animated WebP/GIF/PNG, same 3 tabs & 4 sort modes |
| **Stickers** | ZIP Import / Export (`StickerZipManager`, `StickerExportService`) | Import/export `CryptionChat_Stickers.zip` with RIFF/WEBP header check | **`jszip` / `fflate`** in Web Worker validating `RIFF....WEBP` magic bytes, browser file download (`CryptionChat_Stickers.zip`) |
| **Stickers** | WhatsApp Auto-Importer (`WhatsAppStickerImporter`) | Scans `Android/media/com.whatsapp/...` | **Browser N/A** — replace with drag-and-drop multi-file `.webp`/`.zip` importer + hint instructing users to pick exported folder/ZIP via File Picker |
| **Calls** | WebRTC Audio Calls (`CallActivity`, `CallManager`, `WebRtcClient`) | Normal vs IP-Protected (Metered.ca TURN relay), Mute, Speaker, Timer, Network icon, HD badge, bitrate | **Browser `RTCPeerConnection` + `getUserMedia({ audio: true })`**, same call UI modal/overlay, `getStats()` bitrate/HD pill, `setSinkId()` speaker output chooser (where supported), audio tone via Web Audio API, `beforeunload` warning during call |
| **Security** | TOFU & Safety Number QR (`dialog_safety_number.xml`) | 60 digits, Safety Emojis, QR code display & scan, Verified / Unverified / Key Changed block | Full parity; canvas QR render + webcam QR scanner (`BarcodeDetector` / `jsQR`) + paste/import QR image |
| **Security** | Global & Per-Chat Rekey (`dialog_regenerate_keys.xml`, `dialog_chat_rekey.xml`) | Rotate PreKeys vs Reset Identity Key; Chat X3DH rekey / Sender Key epoch rotation | Full parity calling WebCrypto key generators & API endpoints |
| **Security** | Panic Code (`PanicHelper`) | SHA-256 (`CryptionChat-Panic-v1:`), Login password field + Search submit, wipes DB/prefs/files, optional server account delete | Full parity **+ Web hotkey** (e.g. customizable triple-Esc or `Ctrl+Shift+X` panic shortcut) + wipes IndexedDB, OPFS, Cache API, SW registrations, sessionStorage, localStorage, closes BroadcastChannels, redirects to blank/decoy URL (`about:blank` or neutral page) |
| **Security** | Remote Kill Switch (`PanicHelper.parseRemoteKillSuffix`) | Incoming message starting with passphrase triggers wipe; `/off`, `/reboot`, `/uninstall` | Full parity for **remote wipe**; `/off`, `/reboot`, `/uninstall` show web-inapplicable toast/log note (browsers cannot power off/uninstall OS apps) |
| **Security** | Dead Man's Switch (`slider_dead_man`, `0..30` days) | Auto-wipes if app unopened for X days | Tracks `last_active_ts` in encrypted IndexedDB; checked immediately on app launch (note: cannot run reliably while browser tab is closed — warn user clearly in UI) |
| **Security** | Anti-Screenshot (`FLAG_SECURE`, `ScreenshotDestroyer`) | Blocks capture + MediaStore watcher destroys screenshots (except `lollo`) | **Web Deterrents (browser cannot block OS screenshots)**: `blur` / `visibilitychange` / `mouseleave` privacy curtain (optional blur overlay + tab-camouflage title/favicon swap to e.g. "Notes" / "Google Docs"), `PrintScreen` / `Ctrl+P` / `Ctrl+S` deterrent listener, `@media print { display: none }`, view-once dynamic subtle watermark + blur-on-unfocus |
| **Security** | Hide App Quick Tile (`HideAppTileService`) | Disables launcher alias via Quick Settings Tile | **Tab Camouflage / Stealth Mode**: instant panic-key toggle swapping tab `<title>`, favicon, and showing benign decoy screen (e.g. calculator/notes) |
| **Security** | Tor / Orbot SOCKS5 Proxy (`OrbotHelper`) | Fails closed to `127.0.0.1:9050`, blocks calls | **Browser cannot configure SOCKS5 directly**: show informative **Tor Browser / System VPN** status card + `.onion`/proxy guidance & optional "Force low-leak mode (disable WebRTC IP leak / disable calls)" toggle |
| **Security** | Root Detection & Root Tools (`RootDetectionHelper`, `dialog_root_tools.xml`) | Checks `su`/Magisk/test-keys; whitelisted dev root shell | **Browser N/A**: omit root block; show optional Web Environment Info panel only for whitelisted dev accounts |
| **System** | Power Saver / Battery / Exact Alarm (`PowerSaverHelper`) | Exempts Android Doze & OEM autostart | **Browser N/A** — replace with Web Notification Permission card + PWA Install prompt ("Add to Home Screen for better persistence") |
| **System** | Auto-Update (`AutoUpdateManager`, `UpdateProgressActivity`) | Background APK download, signature check, floating update pill, changelog modal | **Service Worker / PWA update detection**: floating update pill when new version deployed (`Reload to update`) + Changelog modal using sanitized HTML (`ChangelogHtmlFormatter` rules / DOMPurify) |
| **System** | Background Notifications (`NotificationService`) | Mention alarm (`3..30s`), DND toggle, plaintext content toggle | **Web Notifications API** + Web Audio mention alarm chime (`3..30s` duration) + `show_notification_content` toggle (default `false`: generic `"Encrypted message"` preview) |
| **Personalization** | Custom Background & Opacity (`ChatBackgroundManager`) | Per-chat or global image/GIF/video + opacity slider (`default 60%`) | Blob stored in OPFS/IndexedDB + CSS `background-size: cover` / muted `<video autoplay loop playsInline>` + opacity scrim |
| **Personalization** | Glassmorphism 8-Slider Customizer | Blur, Toolbar, BottomNav, Chat Input, Bubble Alpha, Border Width, Reflection, Home Card Alpha | Real-time **CSS Custom Properties** (`--cc-blur`, `--cc-toolbar-alpha`, `--cc-bubble-alpha`, etc.) + `backdrop-filter: blur(...)` + live preview overlay |
| **Personalization** | OLED Black Theme | Switches dark surface to `#000000` | Light / Dark / OLED Black 3-way theme toggle (`data-theme="light|dark|oled"`) |
| **AI** | Pollinations Image Generator (`AIDialogHelper`, `AIImageHelper`) | Free Flux (`1080×1920`) & 7 PRO models (`1024×1024`, API key), 10 style chips, balance/usage lookup | Direct browser fetch (verify CORS or proxy via dev/server route) to `image.pollinations.ai` & `gen.pollinations.ai`, same 10 style prompts & key settings modal |
| **Feedback** | Report a Problem / Changelog | Bug/Idea chips -> server feedback; Changelog HTML formatter | Same modal + sanitized changelog modal (`DOMPurify` / strip `<head>`, `<style>`, `<script>`) |

---

## 3. Exact Visual Design System

### 3.1 Color Tokens (`res/values/colors.xml`, `values-night/colors.xml`, `values/themes.xml`, `values-night/themes.xml`)

| Token (Semantic / CSS Var) | Light Theme (`Theme.CryptionChat`) | Dark Theme (`values-night`) | OLED Black (`.OLED`) |
| :--- | :--- | :--- | :--- |
| `--color-primary` | `#0D47A1` (Midnight Navy) | `#AEC6FF` (Cornflower Blue) | `#AEC6FF` |
| `--color-on-primary` | `#FFFFFF` (`#F6F6F6` in theme) | `#002E6C` | `#002E6C` |
| `--color-primary-container` | `#D4E3FF` | `#004494` | `#004494` |
| `--color-on-primary-container` | `#001C3A` | `#D4E3FF` | `#D4E3FF` |
| `--color-secondary` | `#546E7A` (Slate Grey) | `#BCC7D1` | `#BCC7D1` |
| `--color-on-secondary` | `#FFFFFF` | `#263841` | `#263841` |
| `--color-secondary-container` | `#DAE2E9` | `#3C505D` | `#3C505D` |
| `--color-on-secondary-container` | `#121F26` | `#DAE2E9` | `#DAE2E9` |
| `--color-tertiary` | `#455A64` (Blue Grey) | `#B0BEC5` | `#B0BEC5` |
| `--color-tertiary-container` | `#CFD8DC` | `#2F424C` | `#2F424C` |
| `--color-error` | `#BA1A1A` | `#FFB4AB` | `#FFB4AB` |
| `--color-on-error` | `#FFFFFF` | `#690005` | `#690005` |
| `--color-error-container` | `#FFDAD6` | `#93000A` | `#93000A` |
| `--color-on-error-container` | `#410002` | `#FFDAD6` | `#FFDAD6` |
| `--color-background` | `#F8F9FA` | `#121212` (Deep Charcoal) | `#000000` |
| `--color-surface` | `#F8F9FA` | `#000000` (theme override) / `#121212` | `#000000` |
| `--color-surface-container-lowest` | `#FFFFFF` (M3 default) | `#0D0E10` | `#000000` |
| `--color-surface-container-low` | `#F2F3F6` | `#17181B` | `#000000` |
| `--color-surface-container` | `#ECEDF0` | `#1D1F24` (cards in screenshots) | `#000000` (`#121417` recommended subtle card contrast on web or `1px` outline) |
| `--color-surface-container-high` | `#E6E8EC` | `#25272C` | `#0A0A0A` |
| `--color-surface-container-highest` | `#E0E2E5` | `#303037` | `#000000` |
| `--color-on-surface` | `#191C20` | `#E2E2E6` | `#E2E2E6` |
| `--color-on-surface-variant` | `#44474E` | `#C4C6CF` | `#C4C6CF` |
| `--color-outline` | `#74777F` | `#8E9099` | `#8E9099` |
| `--color-outline-variant` | `#C4C6CF` | `#44474E` | `#44474E` |
| `--color-inverse-surface` | `#2F3033` | `#E2E2E6` | `#E2E2E6` |
| `--color-inverse-on-surface` | `#F1F0F4` | `#2F3033` | `#2F3033` |
| `--color-inverse-primary` | `#AEC6FF` | `#0D47A1` | `#0D47A1` |

### 3.2 Special Functional & Status Colors
- **Read Receipt Double Check (`read_receipt_yellow`)**: `#FFC107`
- **Message Highlight (quote jump / search)**: `#400D47A1` (`rgba(13, 71, 161, 0.25)`)
- **Warning Banner**: Light `#FFECB3` / `#212121` · Dark `#433400` / `#FFECB3`
- **Online Indicator Dot**: `#4CAF50` with `2px` `--color-surface` ring
- **Main FAB (`fabAddGroup`)**: `#4285F4` background, `#FFFFFF` icon (confirmed in `01-chats.png` & `activity_main.xml`)
- **Call Actions**: Answer `#34C759` · End `#FF3B30` · HD Badge `#4CAF50` (text `#121212`) · E2E Header `#A0AEC0` · Normal button `#33FFFFFF` (white icon) · Active toggle `#FFFFFF` (`#121212` icon) · Call stats pill `#40000000` with `1px solid #20FFFFFF`
- **Update Channel Accents**:
  - Beta: accent `#FF9800`, stroke `#80FF9800`, text `#E65100` (light) / `#FFB74D` (dark)
  - Stable: accent `#0070EB`, stroke `#800070EB`, text `#005BBF` (light) / `#70B1FF` (dark)
  - Track: `#1F000000` (light) / `#26FFFFFF` (dark)
- **Safety Number / TOFU Pills**:
  - Verified: text `#66BB6A`, pill bg `#1F2E7D32`
  - Key Changed: text `#EF5350`, pill bg `#29C62828`, card border `#EF5350`
  - Unverified: text `#FFA726`, pill bg `#24EF6C00`
- **Image Editor Preset Palette**: `#FFFFFF`, `#000000`, `#FF0000`, `#FF4081`, `#9C27B0`, `#0000FF`, `#00FFFF`, `#00FF00`, `#FFFF00`, `#FF9800` + custom RGB sliders.

> **Screenshot Observation (`01..12-*.png`)**: The user's screenshots run Dark + **OLED Black Mode** (`#000000` root surface). Elevated cards inside the Security & Privacy bottom sheet (`04-security-privacy.png`–`06-self-destruct-data.png`) use charcoal `#1A1D24`–`#1E222A` with subtle `1px` slate border (`#383D47`), while the Emergency Triggers card uses rich crimson `#8C0009`/`#93000A` with bright red `#FF6B6B`/`#FFB4AB` accent border & header. Sent bubbles (`09-encrypted-chat.png`) are soft cornflower blue `#AEC6FF` with dark navy `#002E6C` text; received ephemeral bubbles (`11-ephemeral-message.png`) are slate `#3C505D` with `#DAE2E9` italic text. Unread/selected bottom-nav pill is subtle slate capsule.

### 3.3 Bubble Shapes, Elevation & Radii
- **Sent Text / File / View-Once Bubble** (`message_bubble_sent.xml`):
  - Background: `--color-primary`, Text: `--color-on-primary`.
  - Border radius: `24px 24px 8px 24px` (sharp tail bottom-right). Padding: `10px 16px`. Max width: `min(75%, 560px)`.
- **Received Text / File / View-Once Bubble** (`message_bubble_received.xml`):
  - Background: `--color-secondary-container`, Text: `--color-on-secondary-container`.
  - Border radius: `24px 24px 24px 8px` (sharp tail bottom-left). Padding: `10px 16px`.
  - Preceded by `32px` circular avatar (bottom-aligned) and `12px` bold `--color-primary` sender name (in groups).
- **Image Bubble**: `18px` rounded card, `min 140×140px`, `max 260×320px` (on desktop scale gracefully up to `360×420px`), `object-fit: cover/contain`, optional caption footer inside bubble.
- **Audio Bubble**: `12px`–`16px` rounded card (`min-width: 250px`), `40px` circular Play/Pause filled button (`onPrimary` bg / `primary` icon for sent), custom seekbar, monospace `MM:SS` duration, `32px` transcribe icon button, collapsible divider + transcription progress bar/text.
- **Date Header Pill**: `--color-surface-container`, `16px` radius, `4px 12px` padding, centered.
- **Cards & Dialogs**: Chat list item cards `16px` radius · Settings grouped cards `16px` radius · Security sheet section cards `20px` radius · Bottom sheets top-corners `28px` radius · Chat input pill `28px` radius · App info footer card `24px` radius.

### 3.4 Glassmorphism & Transparency Defaults (`MainActivity.kt` lines 521–528, 755–762)
| Preference Key | Default (Reset) | Runtime Fallback Note | Web CSS Variable |
| :--- | :--- | :--- | :--- |
| `bg_blur_radius` | `0` | `0px` | `--cc-bg-blur` (`filter: blur(Npx)`) |
| `home_card_transparency` | `70` (%) | `GroupAdapter` fallback `75` | `--cc-home-card-alpha` (`(100 - val)/100`) |
| `nav_bar_transparency` | `80` (%) | `80` | `--cc-navbar-alpha` |
| `chat_input_transparency` | `80` (%) | `80` | `--cc-input-alpha` |
| `toolbar_transparency` | `100` (%) | `MainActivity.apply` fallback `80` | `--cc-toolbar-alpha` |
| `chat_card_transparency` | `15` (%) | `15` | `--cc-bubble-alpha` |
| `chat_card_reflection` | `100` (%) | `100` | `--cc-border-reflection-alpha` |
| `chat_card_stroke_width` | `0` (px/dp) | `0` | `--cc-border-width` |

### 3.5 Typography & Iconography
- **Font Stack**: Material 3 clean sans-serif — `'Inter', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif`; Monospace (timers, Safety Number, bitrate, terminal): `'JetBrains Mono', ui-monospace, 'Cascadia Code', monospace`.
- **Scale**: Headline Medium `28px` (App Bar `CryptionChat` / `My Profile` / `Settings`), Headline Small `24px` (Sheet titles), Title Large `20–22px` (Chat toolbar title, Dialog headers), Title Medium `16px` (Card titles, Chat name), Body Large `15–16px` (Messages, Settings rows), Body Medium `14px` (Chat preview, descriptions), Body Small `12px` (Subtitles, quotes), Label Medium `12px` (Date pills, badges, Safety emojis header), Label Small `11px` (Timestamps, `(edited)`, unread badge).
- **Iconography**: Vector Material-style icons matching `res/drawable/ic_*.xml` (`lucide-react` or inline Material Symbols SVGs): `lock`, `shield-check`, `fingerprint`, `qr-code`, `search`, `plus`, `message-circle`, `user`, `settings`, `phone`, `phone-off`, `mic`, `mic-off`, `volume-2`, `paperclip`, `smile-plus`, `circle-1` (View-Once), `send`, `check`, `check-check`, `clock`, `pin`, `crown` (admin), `trash-2`, `edit`, `copy`, `reply`, `download`, `image`, `camera`, `file`, `map-pin`, `sparkles`/`wand` (AI), `alert-triangle`, `wifi-off`, `wifi-low`, `x`, `arrow-left`, `arrow-down`, `play`, `pause`, `stop`, `crop`, `type`.

### 3.6 Responsive Layout Architecture (Desktop Split-Pane + Mobile)
- **Desktop (`>= 1024px`)**:
  - **2-Pane Split Layout** (Telegram/WhatsApp Web-inspired, preserving exact CryptionChat OLED/Glass aesthetic):
    - **Left Rail / Navigation + Sidebar (`340px–380px` fixed, resizable optional, `1px solid --color-outline-variant` subtle right divider)**:
      - Top header matching active tab (`CryptionChat` / `My Profile` / `Settings`) with QR Scan & Search icons.
      - Scrollable content area switching between Chats list (`Pinned` / `Recent` cards + floating `+` FAB inside rail), Me profile view, or Settings menu.
      - Bottom 3-tab navigation bar (`Chats`, `Me`, `Settings`) anchored cleanly to bottom of left rail (with pill active indicator & unread badge).
    - **Right Main Stage (`flex: 1`)**:
      - Active Chat Room (full-height with custom chat wallpaper, sticky toolbar, message stream, bottom composer Stack) OR empty state (`CryptionChat` emblem + `End-to-End Encrypted Zero-Knowledge Messaging` pill + keyboard shortcut hint `Ctrl+K Search`).
      - Optional right-side collapsible drawer (`360px`) for Group Members / Group Info / Safety Number Verification on wide viewports (`>= 1280px`), modals/bottom-sheets centered (`max-width: 520px`) on desktop.
  - **Global Banners**: Network status banner & update pill float centered-top inside main stage (never covering sidebar controls).
- **Tablet (`768px–1023px`)**: Compact 2-pane (`300px` sidebar + fluid chat stage); modals centered.
- **Mobile (`< 768px`)**: Exact 1:1 Android parity — single full-viewport pane; tapping a chat pushes Chat Room view with back arrow; Settings/Profile/Chats switch via bottom navigation bar; dialogs render as slide-up bottom sheets with drag handle.
- **Keyboard Shortcuts (Desktop UX Enhancement)**: `Ctrl+K` / `Cmd+K` Focus Search · `Enter` Send / `Shift+Enter` Newline · `Esc` Close modal or reply bar · Customizable Panic Hotkey (e.g. `Ctrl+Shift+X` or triple-`Esc` instant lock/camouflage/wipe).

---

## 4. Localization Architecture (`en` & `it`)

Both Android string files are 100% parallel (`1095` lines each: `app/src/main/res/values/strings.xml` and `app/src/main/res/values-it/strings.xml`). Ignore `values-b+ach` (Crowdin pseudo-locale).

### 4.1 Web i18n Convention
- Store as `src/i18n/en.json` and `src/i18n/it.json`, preserving **exact Android resource keys** and replacing positional placeholders (`%1$s`, `%1$d`, `%2$s`) with `{{0}}`/`{{1}}` or named interpolation via a lightweight `t(key, params)` helper.
- Auto-detect `navigator.language` (`it*` → `it`, otherwise `en`), allow manual switch in Settings (`Language / Lingua`), persist preference cleanly.
- Escape HTML tags safely — render HTML strings (`*_html`, `update_dialog_*_message`, `panic_help_message`) only through strict allowlist (`<b>`, `<i>`, `<u>`, `<br>`) or structured React JSX.

### 4.2 Key Localization Groups (Exact Key Reference)

| Domain | Representative Exact Android Keys | Notes (IT vs EN) |
| :--- | :--- | :--- |
| **App & Nav** | `app_name`, `nav_chats`, `nav_me`, `nav_settings`, `menu_scan_qr`, `menu_search_user`, `section_pinned`, `section_recent`, `main_no_active_chats` | `Chats`/`Chat`, `Me`/`Io`, `Settings`/`Impostazioni`, `Pinned`/`Fissate`, `Recent`/`Recenti` |
| **Auth Flow** | `auth_welcome`, `action_login`, `action_register`, `cd_login_fingerprint`, `hint_email`, `hint_password`, `hint_username`, `action_forgot_password`, `title_forgot_password`, `forgot_password_desc`, `action_send_code`, `reset_password_title`, `hint_recovery_code`, `hint_new_password`, `action_reset_password`, `verify_account_title`, `verify_account_desc`, `hint_verification_code`, `action_verify_and_register`, `code_must_be_6_digits` | Exact validation & toast strings (`login_email_password_required`, `register_email_invalid`, `verify_registration_complete`) |
| **States** | `banned_title`, `banned_message`, `action_close_app`, `maintenance_title`, `maintenance_default_message`, `network_status_disconnected`, `network_status_poor`, `network_offline_short` | Banned / Maintenance / Offline queue banner |
| **Profile** | `title_my_profile`, `profile_active_account`, `action_change_image`, `action_generate_ai_avatar`, `action_remove_image`, `action_change_username`, `hint_new_username`, `hint_current_password_confirm`, `action_logout`, `username_min_3`, `username_updated_toast` | Profile management & logout |
| **Settings** | `settings_account_privacy_security`, `settings_biometric_login`, `settings_notifications_sounds`, `settings_app_background`, `settings_oled_theme`, `settings_voice_model`, `settings_transparency_customization`, `settings_manage_storage`, `settings_root_tools`, `settings_force_update`, `settings_beta_program`, `settings_report_problem`, `settings_delete_account`, `settings_whats_new_changelog`, `settings_version_fmt`, `settings_build_type_fmt`, `settings_footer_brand` | Includes `oled_dialog_msg`, `biometric_*`, `clear_cache_*`, `reset_app_*`, `delete_account_*` |
| **Security & Panic** | `security_settings_title`, `security_settings_subtitle`, `sec_privacy_visibility`, `sec_send_read_receipts`, `sec_read_receipts_note`, `sec_hide_online_title`, `sec_hide_online_desc`, `sec_disable_typing_title`, `sec_disable_typing_desc`, `sec_e2ee_media_section`, `sec_auto_zk_title`, `sec_auto_download_title`, `sec_manage_keys_title`, `proxy_settings_title`, `use_proxy_switch`, `proxy_host_hint`, `proxy_port_hint`, `sec_tor_fail_closed`, `sec_tor_warning_disconnected`, `sec_emergency_triggers`, `panic_code_title`, `panic_code_desc`, `panic_code_hint`, `panic_help_title`, `panic_help_message`, `panic_executed`, `remote_kill_code_title`, `remote_kill_code_desc`, `remote_kill_code_hint`, `remote_kill_help_title`, `remote_kill_help_html`, `sec_self_destruct_data`, `dead_man_switch_title`, `dead_man_switch_desc`, `panic_delete_account_title`, `panic_delete_account_desc`, `state_disabled`, `days_fmt` | Preserve exact warning tone and command syntax (`/off`, `/reboot`, `/uninstall`) |
| **Safety Number & Rekey** | `safety_number_title`, `safety_number_subtitle`, `safety_emojis_label`, `safety_number_60_digits`, `safety_your_qr`, `safety_qr_desc`, `action_scan_contact_qr`, `action_mark_verified`, `action_accept_key_change`, `action_regen_chat_keys`, `safety_status_verified`, `safety_status_key_changed`, `safety_status_unverified`, `tofu_banner_single`, `tofu_banner_multi`, `tofu_input_blocked_hint`, `regen_keys_title`, `regen_rotate_prekey_*`, `regen_identity_*`, `rekey_private_*`, `rekey_group_*`, `rekey_legacy_*` | Critical E2EE verification UX |
| **Chat & Messages** | `hint_type_message`, `chat_only_admins_can_send`, `chat_uploading_media`, `chat_reply_to_placeholder`, `chat_slide_cancel_lock`, `chat_draft_prefix`, `chat_pending_prefix`, `chat_sent_sync_prefix`, `chat_encrypted_msg_preview`, `message_edited_tag`, `date_today`, `date_yesterday`, `reply_author_you`, `read_by_title`, `not_read_yet`, `read_at_fmt`, `copied_by_fmt`, `action_copy_text`, `action_edit_message`, `action_delete_message`, `delete_for_everyone_msg`, `typing_single_fmt`, `typing_multiple`, `mention_all`, `mention_dialog_title`, `screenshot_warning_message` | Confirm-delete keyword localized: `yes` (EN) / `si` (IT) (`confirm_type_yes_hint`, `delete_group_msg`) |
| **Attachments, View-Once, Location** | `attach_camera`, `action_gallery`, `attach_file`, `attach_my_location`, `attach_request_location`, `send_location_title`, `send_location_msg`, `action_share`, `action_decline`, `loc_requested_by_me`, `loc_requested_by_other`, `loc_distance_km`, `view_once_*_title`, `view_once_*_warning`, `view_once_*_tap`, `view_once_*_sent`, `view_once_opened`, `action_close_and_destroy`, `media_photo_label`, `media_video_label`, `media_voice_label`, `media_file_label` | Keep exact emoji prefixes (`📷`, `🎥`, `🎵`, `📎`, `📍`, `🔒`, `✏️`, `⏳`, `✓`) |
| **Groups** | `dialog_add_group_title`, `action_create_new_group`, `action_join_group`, `group_members_title`, `group_image_label`, `hint_group_name`, `group_only_admins_switch`, `group_auto_delete_label`, `auto_delete_never`, `auto_delete_after_mins`, `group_opt_*`, `group_invite_title`, `group_invite_desc`, `action_share_link_text`, `admin_opt_*` | Full group admin & invite strings |
| **Calls** | `call_dialog_title`, `call_dialog_desc`, `call_dialog_btn_normal`, `call_dialog_btn_protected`, `call_dialog_btn_cancel`, `call_e2e_protected`, `call_status_*`, `call_error_tor_enabled`, `call_ended_toast`, `call_mic_permission_denied`, `cd_mute`, `cd_speaker`, `cd_end_call`, `cd_answer_call` | Call modal & WebRTC status feedback |
| **Stickers & Reactions** | `stickers_tab_all`, `stickers_tab_favorites`, `stickers_tab_recent`, `stickers_sort_*`, `stickers_empty_*`, `stickers_delete_all_*`, `sticker_importing`, `sticker_imported_count`, `sticker_export_*`, `reactions_title`, `hint_search_emoji`, `hint_custom_emoji`, `action_show_more_emojis`, `action_hide_more_emojis`, `action_add_to_favorites_star`, `action_remove_from_favorites_star` | All 3 tabs & 4 sort labels |
| **Backgrounds, Glass & AI** | `bg_settings_title`, `bg_library_title`, `bg_library_subtitle`, `bg_opacity_fmt`, `action_reset_default_bg`, `glass_dialog_title`, `glass_section_*`, `glass_*_alpha`, `glass_blur_label`, `glass_stroke_width`, `glass_reflection`, `glass_reset_defaults`, `preview_chat_title`, `preview_msg_1`, `preview_msg_2`, `action_generate_with_ai`, `ai_generator_desc`, `ai_prompt_hint`, `ai_quick_styles`, `ai_style_*`, `ai_model_*`, `ai_error_401`, `ai_error_402`, `ai_total_balance_fmt`, `ai_key_usage_fmt` | Exact 10 style names & 8 Pollinations model labels |
| **Voice Models & Updates** | `voice_engine_title`, `voice_section_*`, `voice_vosk_*`, `voice_whisper_*`, `voice_hybrid_*`, `voice_status_*`, `voice_help_*`, `transcribe_*`, `update_*`, `beta_*`, `changelog_*`, `feedback_*` | Model descriptions, download states, feedback Bug/Idea chips |
| **Errors** | `err_download_generic`, `err_eof`, `err_timeout`, `err_unknown_host`, `err_bad_padding`, `err_illegal_block_size`, `err_missing_encryption_keys`, `err_http_server_code`, `err_file_missing_or_denied`, `msg_undecryptable`, `msg_content_unavailable` | Human-readable crypto & network error strings |

### 4.3 Web-Only Additions Needed (IT/EN)
Add clean keys under a `web_*` namespace for browser-specific adaptations:
- `web_lock_pin_title`, `web_lock_pin_setup`, `web_lock_pin_mismatch`, `web_webauthn_unlock`
- `web_camouflage_title`, `web_camouflage_toggle`, `web_panic_hotkey_label`, `web_blur_on_unfocus_title`, `web_blur_on_unfocus_desc`
- `web_tor_browser_notice`, `web_dead_man_browser_note`, `web_anti_screenshot_note`
- `web_transcription_web_speech_privacy_warning`, `web_transcription_wasm_loading`
- `web_sticker_drop_hint`, `web_pwa_install_title`, `web_pwa_update_ready`, `web_reload_to_update`
- `web_language_label`, `web_theme_label` (`light` / `dark` / `oled`), `web_empty_select_chat`
- `web_remote_kill_unsupported_cmd` (explaining `/off`, `/reboot`, `/uninstall` are Android-only)
