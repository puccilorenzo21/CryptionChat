/**
 * Shared domain, API, realtime, call, media & UI TypeScript contracts for CryptionChat Web.
 * Strictly aligned with web/docs/SPEC-API.md and web/docs/SPEC-UI.md.
 */

import type { FileMetadataV2, SyncEventRecord } from './crypto';

export type ThemeMode = 'light' | 'dark' | 'oled';

export type LanguageCode = 'en' | 'it';

export type MainNavTab = 'chats' | 'me' | 'settings';

export type ApiStatus =
  | 'success'
  | 'error'
  | 'banned'
  | 'unauthorized'
  | 'ended'
  | 'devices_changed'
  | 'call_unavailable';

export interface ApiResponse<T = unknown> {
  status: ApiStatus;
  message: string;
  data: T | null;
  active_devices?: Array<{ user_id: number; device_num: number }>;
}

export type MessageType = 'text' | 'image' | 'audio' | 'file';

/**
 * Author's message status:
 * - `-1`: pending/offline queued (or non-author message on server)
 * - `0`: sent
 * - `1`: read by at least one member
 * - `2`: read by all other members
 */
export type MessageStatus = -1 | 0 | 1 | 2;

export type OutboxStatus = 0 | 1; // 0 = STATE_QUEUED, 1 = STATE_SENT_AWAITING_SYNC

export type NetworkQuality = 'GOOD' | 'POOR' | 'DISCONNECTED';

export type CallStatus =
  | 'idle'
  | 'ringing_incoming'
  | 'ringing_outgoing'
  | 'deriving_keys'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'ended'
  | 'failed';

export type CallSignalType =
  | 'offer'
  | 'answer'
  | 'candidate'
  | 'candidates_batch'
  | 'network_status'
  | 'call_status';

export type StickerSortMode = 'newest' | 'oldest' | 'az' | 'za';

export type TranscriptionModelId =
  | 'vosk'
  | 'whisper'
  | 'whisper_small_q5'
  | 'whisper_small_q8'
  | 'whisper_small'
  | 'whisper_turbo_q5'
  | 'hybrid';

export type PollinationsModelId =
  | 'flux_free'
  | 'kontext'
  | 'gptimage'
  | 'gptimage-large'
  | 'zimage'
  | 'klein'
  | 'nova-canvas'
  | 'flux';

export interface User {
  id: number;
  username: string;
  email?: string | null;
  profile_picture_url: string | null;
  is_beta_tester?: boolean;
  is_online?: boolean;
  last_seen?: string | null;
}

export interface SearchUserResult {
  id: number;
  username: string;
  profile_picture_url: string | null;
}

export interface AuthSession {
  userId: number;
  username: string;
  email?: string | null;
  token: string;
  profilePictureUrl: string | null;
  isBetaTester: boolean;
  deviceId: string;
  deviceNum?: number;
  isPrimary?: boolean;
  deviceCertified?: boolean;
  activeDevicesCount?: number;
  platform?: 'web' | 'android';
  deviceLabel?: string;
  createdAt: number;
}

/** Normalized group / private-chat summary item from `get_user_groups`. */
export interface ChatSummary {
  id: number;
  group_name: string;
  group_code: string | null;
  is_admin: boolean;
  is_private_chat: boolean;
  e2ee_version: number;
  membership_epoch: number;
  unread_count: number;
  profile_picture_url: string | null;
  group_picture_url: string | null;
  last_message_timestamp: string | null;
  last_message: string | null;
  last_message_sender_device_num?: number;
  last_message_client_msg_id?: string | null;
  is_online: boolean;
  /** Local UI enhancements */
  isPinned?: boolean;
  draftText?: string;
  decryptedPreview?: string;
  pendingPreview?: string | null;
  pendingStatus?: OutboxStatus | null;
}

export interface GroupInfo {
  id: number;
  group_name: string;
  group_code: string | null;
  is_admin: boolean;
  is_private_chat: boolean;
  e2ee_version: number;
  membership_epoch: number;
  auto_delete_minutes: number;
  admins_only_chat: boolean;
  group_picture_url: string | null;
  profile_picture_url?: string | null;
  encryption_key?: string;
  encryption_iv?: string;
  other_user_is_online?: boolean;
  other_user_last_seen?: string | null;
}

export interface GroupMember {
  user_id: number;
  username: string;
  is_admin: boolean;
  profile_picture_url: string | null;
  is_online: boolean;
  last_seen: string | null;
}

export interface MessageReaction {
  user_id: number;
  username: string;
  /** Note: `"📋"` is a special server-side copy-audit reaction. */
  reaction_emoji: string;
  profile_picture_url: string | null;
}

export interface ReadReceipt {
  username: string;
  read_at: string;
}

export interface Message {
  id: number;
  group_id?: number;
  username: string;
  /** Raw ciphertext from server (`DR1:...`, `SK1:...`, `GCM1:...`, or legacy CBC). */
  message: string;
  /** UTC SQL timestamp `YYYY-MM-DD HH:mm:ss` (parse explicitly with 'Z'). */
  timestamp: string;
  isEdited: boolean;
  status: MessageStatus;
  user_id: number;
  /** Author's device number (1 = primary/legacy). */
  sender_device_num?: number;
  /** Client-generated UUID for cross-device deduplication & reconciliation. */
  client_msg_id?: string | null;
  replyToMessageId: number | null;
  replyToUsername: string | null;
  replyToMessageContent: string | null;
  replyToMessageType: MessageType | null;
  replyToIsViewOnce: boolean;
  replyToSenderDeviceNum?: number | null;
  profile_picture_url: string | null;
  message_type: MessageType;
  file_id: number | null;
  file_url: string | null;
  file_name: string | null;
  file_mime_type: string | null;
  file_size: number | null;
  audio_duration: number | null;
  reactions: MessageReaction[];
  is_view_once: boolean;
  is_viewed_by_me: boolean;
  /** Client-side resolved/decrypted fields */
  decryptedText?: string | null;
  decryptedReplyText?: string | null;
  fileMetadata?: FileMetadataV2 | null;
  decryptionError?: string | null;
  isLocalPending?: boolean;
  localClientId?: string;
}

export interface GetMessagesData {
  messages: Message[];
  auto_delete_minutes: number;
  typing_users: string[];
  is_current_user_admin: boolean;
  group_picture_url: string | null;
  admins_only_chat: boolean;
  e2ee_version: number;
  membership_epoch: number;
  encryption_key: string;
  encryption_iv: string;
  other_user_is_online: boolean;
  other_user_last_seen: string | null;
}

export interface LocalChatMeta {
  groupId: number;
  groupName: string;
  isPrivateChat: boolean;
  isAdmin: boolean;
  adminsOnlyChat: boolean;
  autoDeleteMinutes: number;
  e2eeVersion: number;
  membershipEpoch: number;
  groupPictureUrl: string | null;
  otherUserId?: number | null;
  otherUserIsOnline?: boolean;
  otherUserLastSeen?: string | null;
  updatedAt: number;
}

/** Offline outbox entry (`PendingMessageManager` parity). */
export interface OutboxItem {
  clientId: string;
  clientMsgId?: string;
  ownerUserId?: number | null;
  groupId: number;
  text: string;
  replyToMessageId?: number | null;
  replyToUsername?: string | null;
  replyToContent?: string | null;
  isViewOnce?: boolean;
  mentionedUserIds?: number[];
  encryptedPayload?: string | null;
  status: OutboxStatus;
  attempts: number;
  nextRetryAt: number;
  createdAt: number;
  lastError?: string | null;
}

export interface UnifiedPollIncomingCall {
  call_id: number;
  caller_id: number;
  caller_device_num?: number;
  group_id: number;
  caller_username: string;
  profile_picture_url: string | null;
}

export interface UnifiedPollMessage {
  id: number;
  group_id: number;
  group_name: string;
  is_private_chat: boolean;
  sender_username: string;
  sender_user_id?: number;
  sender_device_num?: number;
  client_msg_id?: string | null;
  encrypted_message: string;
  timestamp: string;
  isEdited: boolean;
  profile_picture_url: string | null;
  message_type: MessageType;
  replyToEncryptedContent: string | null;
  replyToUsername: string | null;
  replyToSenderDeviceNum?: number | null;
  is_view_once: boolean;
  is_mention: boolean;
}

export interface CallSignal {
  id: number;
  type: CallSignalType;
  sender_device_num?: number;
  recipient_device_num?: number;
  /** E2EE `GCM1:` encrypted JSON string (WebRtcSignal or candidate array). */
  payload: string;
}

export interface UnifiedPollData {
  incoming_call?: UnifiedPollIncomingCall;
  messages?: UnifiedPollMessage[];
  signals?: CallSignal[];
  call_ended?: boolean;
  has_key_distributions?: boolean;
  latest_dist_id?: number;
  sync_events?: SyncEventRecord[];
  last_sync_event_id?: number;
  my_device_num?: number;
}

export interface WebRtcSignalOfferAnswer {
  type: 'offer' | 'answer';
  sdp: string;
}

export interface WebRtcSignalCandidate {
  type: 'candidate';
  candidate: string;
  sdpMid: string | null;
  sdpMLineIndex: number | null;
}

export interface WebRtcSignalNetworkStatus {
  type: 'network_status';
  isNetworkPoor: boolean;
}

export interface WebRtcSignalCallStatus {
  type: 'call_status';
  callStatus: string;
}

export type WebRtcSignal =
  | WebRtcSignalOfferAnswer
  | WebRtcSignalCandidate
  | WebRtcSignalCandidate[]
  | WebRtcSignalNetworkStatus
  | WebRtcSignalCallStatus;

export interface CallStats {
  rxKbps: number;
  txKbps: number;
  isHd: boolean;
  isRelay: boolean;
  networkQuality: NetworkQuality;
}

export interface CallState {
  status: CallStatus;
  callId: number | null;
  groupId: number | null;
  peerUserId: number | null;
  callerDeviceNum?: number;
  receiverDeviceNum?: number;
  peerUsername: string;
  peerAvatarUrl: string | null;
  isIncoming: boolean;
  isMuted: boolean;
  isSpeakerOn: boolean;
  protectIp: boolean;
  startedAt: number | null;
  connectedAt: number | null;
  statusLabel: string | null;
  error: string | null;
  stats: CallStats;
}

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface TurnCredentials {
  appName: string;
  iceServers: IceServerConfig[];
  fetchedAt: number;
  source: 'metered_primary' | 'metered_fallback' | 'static_fallback';
}

export interface BroadcastInfo {
  messageId: number;
  messageTitle: string;
  messageText: string;
  isActive: boolean;
}

export interface UpdateInfo {
  versionCode: number;
  versionName?: string;
  changelog: string;
  isForced: boolean;
  minimumVersionCode: number;
  maintenance_mode: boolean;
  maintenance_message: string;
  isStrict?: boolean;
}

export interface BetaUpdateInfo {
  updateId: string;
  versionCode: number;
  versionName?: string;
  changelog: string;
  downloadUrl: string;
  minimumVersionCode?: number;
  isForced?: boolean;
  isStrict?: boolean;
}

export interface PredefinedBackground {
  id: string;
  url: string;
  name?: string;
  isLive: boolean;
  mimeType?: string;
}

export interface StickerItem {
  id: string;
  name: string;
  mimeType: string;
  blobKey: string;
  size: number;
  isFavorite: boolean;
  addedAt: number;
  lastUsedAt: number | null;
}

export interface StickerPack {
  id: string;
  name: string;
  stickers: StickerItem[];
  createdAt: number;
  updatedAt: number;
}

export interface GlassmorphismSettings {
  /** px blur (`0..30`, default `0`) */
  bgBlurRadius: number;
  /** transparency % (`0..100`, default `70`) */
  homeCardTransparency: number;
  /** transparency % (`0..100`, default `80`) */
  navBarTransparency: number;
  /** transparency % (`0..100`, default `80`) */
  chatInputTransparency: number;
  /** transparency % (`0..100`, default `100`) */
  toolbarTransparency: number;
  /** transparency % (`0..100`, default `15`) */
  chatCardTransparency: number;
  /** reflection % (`0..100`, default `100`) */
  chatCardReflection: number;
  /** stroke width in px (`0..4`, default `0`) */
  chatCardStrokeWidth: number;
}

export interface NotificationSettings {
  mentionSoundDurationSec: number; // 3..30, default 10
  respectSilentMode: boolean;
  showNotificationContent: boolean; // default false for privacy
  enableDesktopNotifications: boolean;
}

export interface ProxySettings {
  useSocks5Proxy: boolean;
  host: string;
  port: number;
  /** Web adaptation: disables WebRTC calls to avoid IP leak. */
  disableCallsLowLeakMode: boolean;
}

export interface UserPrivacySettings {
  sendReadReceipts: boolean;
  hideOnlineStatus: boolean;
  disableTypingIndicator: boolean;
  autoEnableZeroKnowledge: boolean;
  autoDownloadMedia: boolean;
}

export interface PanicConfig {
  /** Stored as `"SHA256:<hex>"` salted with `"CryptionChat-Panic-v1:"`. */
  panicCodeHash: string | null;
  /** Prefix trigger for incoming remote wipe messages. */
  remoteKillCodeHash: string | null;
  /** `0` = disabled, `1..30` days inactivity auto-wipe on launch. */
  deadManSwitchDays: number;
  /** If true, panic also calls `execute_server_panic` with `delete_account=true`. */
  deleteAccountOnPanic: boolean;
  /** Web adaptation: shortcut combination e.g. `"Ctrl+Shift+X"`. */
  panicHotkey: string;
  /** Web adaptation: blur viewport + swap title/favicon on window blur. */
  blurOnUnfocus: boolean;
  /** Web adaptation: instant decoy screen state. */
  camouflageEnabled: boolean;
  lastActiveAt: number;
}

export interface AiStylePreset {
  id: string;
  labelKey: string;
  prompt: string;
}

export interface AppSettings {
  theme: ThemeMode;
  language: LanguageCode;
  glass: GlassmorphismSettings;
  notifications: NotificationSettings;
  privacy: UserPrivacySettings;
  proxy: ProxySettings;
  panic: PanicConfig;
  bgOpacity: number; // 0..100, default 60
  globalHomeBgKey: string | null;
  globalChatBgKey: string | null;
  perChatBgKeys: Record<number, string>;
  pinnedChatIds: number[];
  biometricLockEnabled: boolean;
  pinLockEnabled: boolean;
  transcriptionModel: TranscriptionModelId;
  allowWebSpeechFallback: boolean;
  pollinationsApiKey: string | null;
  pollinationsModel: PollinationsModelId;
  isBetaChannel: boolean;
}

export interface FeedbackPayload {
  user_id: number;
  username: string;
  feedback_text: string;
  app_version: string;
  device_model: string;
  device_brand: string;
  os_version: string;
}

export interface UploadProgress {
  localId: string;
  groupId: number;
  fileName: string;
  percent: number; // 0..100
  loadedBytes: number;
  totalBytes: number;
  cancellable: boolean;
}
