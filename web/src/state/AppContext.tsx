/**
 * Full React Context & domain hooks integrating:
 * - `src/crypto` (`E2eeSessionOrchestrator`, `computeSharedAesKey`, `encryptCtr2Bytes`, `decryptFileBytes`, `encryptGcm1String`, `decryptDirectOrLegacy`)
 * - `src/api` (`api`, `CryptionChatApiClient`, `UnifiedPollController`, `sendEncryptedFile`, `downloadAndDecryptFile`)
 * - `src/storage` (encrypted IndexedDB, `OutboxManager`, `AppSettings`, `wipeAllLocalData`)
 * - `src/services` (`WebRtcCallController`, `MeteredcaService`, `tabCamouflage`, `parseRemoteKillSuffix`, `evaluateDeadManSwitch`)
 */

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  ApiResponse,
  AppSettings,
  AuthSession,
  BroadcastInfo,
  CallState,
  ChatSummary,
  DeviceBundle,
  DeviceInfo,
  DeviceLinkApproveResult,
  DeviceLinkInfo,
  DoubleRatchetState,
  EncryptedVaultRecord,
  FileMetadataV2,
  GroupMember,
  HistorySyncMessageItem,
  HistorySyncPayload,
  IdentityKeyPair,
  LocalChatMeta,
  Message,
  NetworkQuality,
  OneTimePreKey,
  ReadReceipt,
  SafetyVerificationInfo,
  SearchUserResult,
  SenderKeyRecord,
  SignedPreKey,
  SyncEventRecord,
  TrustRecord,
  UpdateInfo,
  UploadProgress,
} from '../types';
import { CRYPTO_CONSTANTS } from '../types';
import {
  api,
  ApiError,
  CryptionChatApiClient,
  defaultApiClient,
  downloadAndDecryptFile,
  formatUtcSqlTimestamp,
  getBackendBaseUrl,
  MAINTENANCE_CHECK_INTERVAL_MS,
  sendEncryptedFile,
  setBackendBaseUrl,
  UnifiedPollController,
  uploadGroupPictureWithProgress,
  uploadProfilePictureWithProgress,
} from '../api';
import {
  buildDeviceLinkQrUri,
  buildKeyBundleUploadPayload,
  buildOpksUploadJson,
  buildSpkSignedData,
  decryptDirectOrLegacy,
  decryptFileBytes,
  defaultInitialOpkId,
  defaultInitialSpkId,
  deriveLegacySharedAesKey,
  E2eeSessionOrchestrator,
  encryptCtr2Bytes,
  encryptGcm1String,
  ensureIdentityV2Signature,
  generateIdentityKeyPair,
  generateOpkBatch,
  generateSignedPreKey,
  verifyEcdsaDerB64,
  verifyRemoteIdentityKeys,
  type CryptoStateStore,
} from '../crypto';
import {
  clearMediaCache,
  clearUserDataOnly,
  defaultOutboxManager,
  deleteCryptoRecord,
  deleteStoredMessage,
  getCryptoRecord,
  getHashedDeviceId,
  getMediaCacheSize,
  getMessagesByGroup,
  getVaultEntry,
  hashPanicCode,
  isDeadManSwitchExpired,
  listCryptoRecordKeys,
  loadAllChatMeta,
  loadAuthSession,
  loadChats,
  loadDrafts,
  loadLastDistIdCursor,
  loadLastMessageIdCursor,
  loadLastSyncEventIdCursor,
  loadPinnedMessageIds,
  loadSettings,
  loadStarredMessageIds,
  replaceGroupMessages,
  saveAuthSession,
  saveChatMeta,
  saveChats,
  saveCryptoRecord,
  saveDraft,
  saveLastDistIdCursor,
  saveLastMessageIdCursor,
  saveLastSyncEventIdCursor,
  saveSettings,
  saveVaultEntry,
  setActiveStorageUser,
  togglePinnedMessage,
  toggleStarredMessage,
  updateSettings as persistUpdateSettings,
  upsertGroupMessages,
  verifyPanicCode,
  wipeAllLocalData,
  type StagedOutboxItem,
} from '../storage';
import {
  compressImageIfNeeded,
  meteredcaService,
  parseRemoteKillSuffix,
  pwaService,
  showMessageNotification,
  tabCamouflage,
  voiceTranscriber,
  WebRtcCallController,
  type AudioOutputDevice,
  type ExtendedCallStats,
  type PwaState,
} from '../services';
import { applyGlassmorphismVars } from '../components/common/format';

// ==================== Encrypted IndexedDB -> CryptoStateStore Adapter ====================

const CRYPTO_KEY_PREFIX = {
  IDENTITY: 'ik_bundle',
  SPK_CURRENT: 'spk_current',
  SPK_HISTORY: 'spk_history',
  OPKS: 'opk_pool',
  DR_SESSION: 'dr_',
  META: 'meta_',
} as const;

class IndexedDbCryptoStateStore implements CryptoStateStore {
  private readonly userId: number;
  private get p(): string {
    return `u${this.userId}_`;
  }

  constructor(userId = 0) {
    this.userId = userId;
  }

  getIdentity(): Promise<IdentityKeyPair | null> {
    return getCryptoRecord<IdentityKeyPair>(`${this.p}${CRYPTO_KEY_PREFIX.IDENTITY}`);
  }
  saveIdentity(identity: IdentityKeyPair): Promise<void> {
    return saveCryptoRecord(`${this.p}${CRYPTO_KEY_PREFIX.IDENTITY}`, identity);
  }
  getCurrentSpk(): Promise<SignedPreKey | null> {
    return getCryptoRecord<SignedPreKey>(`${this.p}${CRYPTO_KEY_PREFIX.SPK_CURRENT}`);
  }
  async getSpkHistory(): Promise<SignedPreKey[]> {
    return (await getCryptoRecord<SignedPreKey[]>(`${this.p}${CRYPTO_KEY_PREFIX.SPK_HISTORY}`)) ?? [];
  }
  async saveSpk(spk: SignedPreKey, history: SignedPreKey[]): Promise<void> {
    await saveCryptoRecord(`${this.p}${CRYPTO_KEY_PREFIX.SPK_CURRENT}`, spk);
    await saveCryptoRecord(`${this.p}${CRYPTO_KEY_PREFIX.SPK_HISTORY}`, history);
  }
  async getOpks(): Promise<OneTimePreKey[]> {
    return (await getCryptoRecord<OneTimePreKey[]>(`${this.p}${CRYPTO_KEY_PREFIX.OPKS}`)) ?? [];
  }
  saveOpks(opks: OneTimePreKey[]): Promise<void> {
    return saveCryptoRecord(`${this.p}${CRYPTO_KEY_PREFIX.OPKS}`, opks);
  }
  getTrust(peerUserId: number): Promise<TrustRecord | null> {
    return getCryptoRecord<TrustRecord>(`${this.p}trust_${peerUserId}`);
  }
  saveTrust(record: TrustRecord): Promise<void> {
    return saveCryptoRecord(`${this.p}trust_${record.peerUserId}`, record);
  }
  getDeviceTrust(peerUserId: number, deviceNum: number): Promise<TrustRecord | null> {
    const dev = deviceNum > 0 ? Math.trunc(deviceNum) : 1;
    const key = dev > 1 ? `${this.p}trust_${peerUserId}_d${dev}` : `${this.p}trust_${peerUserId}`;
    return getCryptoRecord<TrustRecord>(key);
  }
  saveDeviceTrust(record: TrustRecord): Promise<void> {
    const dev = record.deviceNum && record.deviceNum > 0 ? Math.trunc(record.deviceNum) : 1;
    const key =
      dev > 1 ? `${this.p}trust_${record.peerUserId}_d${dev}` : `${this.p}trust_${record.peerUserId}`;
    return saveCryptoRecord(key, { ...record, deviceNum: dev });
  }
  getDrSession(sessionHashKey: string): Promise<DoubleRatchetState | null> {
    return getCryptoRecord<DoubleRatchetState>(`${this.p}${CRYPTO_KEY_PREFIX.DR_SESSION}${sessionHashKey}`);
  }
  saveDrSession(sessionHashKey: string, state: DoubleRatchetState): Promise<void> {
    return saveCryptoRecord(`${this.p}${CRYPTO_KEY_PREFIX.DR_SESSION}${sessionHashKey}`, state);
  }
  deleteDrSession(sessionHashKey: string): Promise<void> {
    return deleteCryptoRecord(`${this.p}${CRYPTO_KEY_PREFIX.DR_SESSION}${sessionHashKey}`);
  }
  getSenderKey(stateKey: string): Promise<SenderKeyRecord | null> {
    return getCryptoRecord<SenderKeyRecord>(`${this.p}${stateKey}`);
  }
  saveSenderKey(stateKey: string, state: SenderKeyRecord): Promise<void> {
    return saveCryptoRecord(`${this.p}${stateKey}`, state);
  }
  deleteSenderKey(stateKey: string): Promise<void> {
    return deleteCryptoRecord(`${this.p}${stateKey}`);
  }
  getMeta(key: string): Promise<string | null> {
    return getCryptoRecord<string>(`${this.p}${CRYPTO_KEY_PREFIX.META}${key}`);
  }
  setMeta(key: string, value: string): Promise<void> {
    return saveCryptoRecord(`${this.p}${CRYPTO_KEY_PREFIX.META}${key}`, value);
  }
  async deleteMetaByPrefix(prefix: string): Promise<void> {
    const keys = await listCryptoRecordKeys(`${this.p}${CRYPTO_KEY_PREFIX.META}${prefix}`);
    await Promise.all(keys.map((k) => deleteCryptoRecord(k)));
  }
  deleteMetaKey(key: string): Promise<void> {
    return deleteCryptoRecord(`${this.p}${CRYPTO_KEY_PREFIX.META}${key}`);
  }
  async listMetaByPrefix(prefix: string): Promise<string[]> {
    const fullPrefix = `${this.p}${CRYPTO_KEY_PREFIX.META}`;
    const keys = await listCryptoRecordKeys(`${fullPrefix}${prefix}`);
    return keys.map((k) => (k.startsWith(fullPrefix) ? k.slice(fullPrefix.length) : k));
  }
  getVaultEntry(ciphertextHash: string): Promise<EncryptedVaultRecord | null> {
    return getVaultEntry(ciphertextHash);
  }
  saveVaultEntry(entry: EncryptedVaultRecord): Promise<void> {
    return saveVaultEntry(entry);
  }
}

// ==================== Helpers ====================

function tryParseFileMetadata(plaintext: string | null): FileMetadataV2 | null {
  if (!plaintext) return null;
  const trimmed = plaintext.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const parsed = JSON.parse(trimmed) as Partial<FileMetadataV2>;
    if (
      typeof parsed.name === 'string' &&
      typeof parsed.mime === 'string' &&
      typeof parsed.size === 'number' &&
      (parsed.msg_type === 'image' || parsed.msg_type === 'audio' || parsed.msg_type === 'file')
    ) {
      return parsed as FileMetadataV2;
    }
  } catch {
    // plain text message
  }
  return null;
}

function formatPreviewFromDecrypted(text: string | null, messageType?: string): string {
  const meta = tryParseFileMetadata(text);
  if (meta) {
    if (meta.msg_type === 'image') return meta.caption ? `📷 ${meta.caption}` : '📷 Photo';
    if (meta.msg_type === 'audio') return '🎵 Voice message';
    return `📎 ${meta.name}`;
  }
  if (text && text.trim()) {
    if (text.trim() === '[REQ_LOC]') return '📍 Location request';
    return text.trim().slice(0, 80);
  }
  if (messageType === 'image') return '📷 Photo';
  if (messageType === 'audio') return '🎵 Voice message';
  if (messageType === 'file') return '📎 File';
  return '🔒 Encrypted message';
}

function formatPrivateChatTitle(groupName: string, myUsername: string): string {
  if (!groupName.includes('&')) return groupName;
  const parts = groupName.split('&').map((p) => p.trim());
  const other = parts.find((p) => p.toLowerCase() !== myUsername.toLowerCase());
  return other || groupName;
}

function createInitialCallState(): CallState {
  return {
    status: 'idle',
    callId: null,
    groupId: null,
    peerUserId: null,
    peerUsername: '',
    peerAvatarUrl: null,
    isIncoming: false,
    isMuted: false,
    isSpeakerOn: true,
    protectIp: false,
    startedAt: null,
    connectedAt: null,
    statusLabel: null,
    error: null,
    stats: {
      rxKbps: 0,
      txKbps: 0,
      isHd: false,
      isRelay: false,
      networkQuality: 'GOOD',
    },
  };
}

// ==================== Context Types ====================

export interface DeviceLinkSessionState {
  pairId: string;
  pollSecret: string;
  qrUri: string;
  expiresAt: string;
}

export interface AuthContextValue {
  session: AuthSession | null;
  isAuthenticated: boolean;
  isBootstrapping: boolean;
  isLocked: boolean;
  isBanned: boolean;
  bannedMessage: string | null;
  maintenanceInfo: UpdateInfo | null;
  deviceId: string | null;
  deviceNum: number;
  isPrimary: boolean;
  deviceCertified: boolean;
  linkedDevices: DeviceInfo[];
  deviceLinkState: DeviceLinkSessionState | null;
  hasServerIdentityWarning: boolean;
  login: (email: string, password: string) => Promise<{ ok: boolean; error?: string; panicTriggered?: boolean }>;
  initDeviceLink: (deviceLabel?: string) => Promise<{ ok: boolean; qrUri?: string; pairId?: string; expiresAt?: string; error?: string }>;
  pollDeviceLink: () => Promise<{ status: 'pending' | 'approved' | 'expired' | 'error'; error?: string }>;
  cancelDeviceLink: () => void;
  listDevices: () => Promise<DeviceInfo[]>;
  revokeDevice: (targetDeviceNum: number) => Promise<ApiResponse<null>>;
  getDeviceLinkInfo: (pairId: string) => Promise<ApiResponse<DeviceLinkInfo>>;
  approveDeviceLink: (pairId: string) => Promise<ApiResponse<DeviceLinkApproveResult>>;
  certifySiblingDevice: (targetDeviceNum: number, devIkSignPubB64: string, devIkDhPubB64: string) => Promise<boolean>;
  syncHistoryToDevice: (targetDeviceNum: number, groupIds?: number[]) => Promise<{ ok: boolean; syncedGroups: number; syncedMessages: number }>;
  registerRequestCode: (username: string, email: string, password: string) => Promise<ApiResponse<null>>;
  registerVerifyCode: (username: string, email: string, password: string, code: string) => Promise<ApiResponse<null>>;
  requestPasswordReset: (email: string) => Promise<ApiResponse<null>>;
  submitPasswordReset: (email: string, code: string, newPassword: string) => Promise<ApiResponse<null>>;
  logout: (logoutAll?: boolean) => Promise<void>;
  deleteAccount: () => Promise<ApiResponse<null>>;
  changeUsername: (newUsername: string, password: string) => Promise<ApiResponse<{ new_username: string }>>;
  uploadProfilePicture: (file: File | Blob, onProgress?: (percent: number) => void) => Promise<ApiResponse<{ profile_picture_url: string }>>;
  removeProfilePicture: () => Promise<ApiResponse<null>>;
  lockApp: () => void;
  unlockApp: () => void;
  publishIdentityKeys: (forceOverwrite?: boolean) => Promise<boolean>;
  dismissServerIdentityWarning: () => void;
  rotatePreKeys: () => Promise<boolean>;
  regenerateFullIdentity: () => Promise<boolean>;
  triggerPanicWipe: (deleteAccount?: boolean) => Promise<void>;
  checkPanicInput: (input: string) => Promise<boolean>;
}

export interface ChatsContextValue {
  chats: ChatSummary[];
  chatMetas: Record<number, LocalChatMeta>;
  drafts: Record<number, string>;
  outboxItems: StagedOutboxItem[];
  totalUnread: number;
  isLoadingChats: boolean;
  broadcast: BroadcastInfo | null;
  dismissBroadcast: () => void;
  refreshChats: () => Promise<void>;
  searchUsers: (query: string) => Promise<SearchUserResult[]>;
  startPrivateChat: (peerUserId: number) => Promise<number | null>;
  createGroup: (groupName: string) => Promise<{ groupId: number; groupCode: string } | null>;
  joinGroup: (code: string) => Promise<{ ok: boolean; groupId?: number; error?: string }>;
  leaveGroup: (groupId: number) => Promise<ApiResponse<null>>;
  deleteGroup: (groupId: number) => Promise<ApiResponse<null>>;
  createInviteLink: (groupId: number) => Promise<ApiResponse<{ invite_code: string; share_url: string }>>;
  togglePinChat: (groupId: number) => Promise<void>;
  setDraft: (groupId: number, text: string) => Promise<void>;
  cancelOutboxItem: (clientId: string) => Promise<void>;
  drainOutbox: () => Promise<void>;
}

export interface ActiveChatContextValue {
  activeChatId: number | null;
  activeChat: ChatSummary | null;
  activeChatMeta: LocalChatMeta | null;
  messages: Message[];
  members: GroupMember[];
  typingUsers: string[];
  isLoadingMessages: boolean;
  activeUpload: UploadProgress | null;
  lastUploadError: string | null;
  clearUploadError: () => void;
  remoteKillNotice: string | null;
  clearRemoteKillNotice: () => void;
  peerTrust: TrustRecord | null;
  peerDevices: DeviceInfo[];
  starredMessageIds: number[];
  pinnedMessageIds: number[];
  openChat: (groupId: number) => Promise<void>;
  closeChat: () => void;
  refreshActiveChat: () => Promise<void>;
  sendMessage: (
    text: string,
    options?: {
      replyTo?: Message | null;
      isViewOnce?: boolean;
      mentionedUserIds?: number[];
    },
  ) => Promise<boolean>;
  sendFile: (
    file: File | Blob,
    options?: {
      fileName?: string;
      mimeType?: string;
      messageType?: 'image' | 'audio' | 'file';
      caption?: string | null;
      audioDurationMs?: number | null;
      replyTo?: Message | null;
      isViewOnce?: boolean;
      mentionedUserIds?: number[];
    },
  ) => Promise<boolean>;
  cancelActiveUpload: () => void;
  downloadAttachment: (
    msg: Message,
    onProgress?: (percent: number | null) => void,
    signal?: AbortSignal,
  ) => Promise<{ blob: Blob; url: string; mimeType: string; fileName: string }>;
  editMessage: (messageId: number, newText: string) => Promise<ApiResponse<null>>;
  deleteMessage: (messageId: number) => Promise<ApiResponse<null>>;
  deleteMessageLocal: (messageId: number) => Promise<void>;
  deleteZkMessage: (messageId: number) => Promise<ApiResponse<null>>;
  clearChatHistory: () => Promise<ApiResponse<null>>;
  reactToMessage: (messageId: number, emoji: string | null) => Promise<ApiResponse<null>>;
  markViewOnceOpened: (messageId: number) => Promise<ApiResponse<null>>;
  getMessageReadBy: (messageId: number) => Promise<ApiResponse<ReadReceipt[]>>;
  sendTyping: (isTyping: boolean) => void;
  toggleStarMessage: (messageId: number) => Promise<void>;
  togglePinMessage: (messageId: number) => Promise<void>;
  kickMember: (targetUserId: number) => Promise<ApiResponse<null>>;
  setMemberAdmin: (targetUserId: number, isAdmin: boolean) => Promise<ApiResponse<null>>;
  changeGroupName: (newName: string) => Promise<ApiResponse<{ new_name: string }>>;
  setAdminsOnlyChat: (adminsOnly: boolean) => Promise<ApiResponse<null>>;
  setAutoDeleteMinutes: (minutes: number) => Promise<ApiResponse<null>>;
  uploadGroupPicture: (file: File | Blob, onProgress?: (percent: number) => void) => Promise<ApiResponse<{ group_picture_url: string }>>;
  removeGroupPicture: () => Promise<ApiResponse<null>>;
  regenerateChatKeys: () => Promise<boolean>;
  getSafetyInfo: (peerUserId?: number, peerDeviceNum?: number) => Promise<SafetyVerificationInfo | null>;
  verifyPeerQr: (uri: string, peerUserId?: number, peerDeviceNum?: number) => Promise<boolean>;
  markPeerVerified: (peerUserId?: number, peerDeviceNum?: number) => Promise<TrustRecord | null>;
  acceptPeerKeyChange: (peerUserId?: number, peerDeviceNum?: number) => Promise<TrustRecord | null>;
}

export interface CallContextValue {
  callState: CallState;
  extendedStats: ExtendedCallStats;
  startCall: (params: {
    peerUserId: number;
    groupId: number;
    peerUsername: string;
    peerAvatarUrl?: string | null;
    protectIp?: boolean;
  }) => Promise<boolean>;
  answerCall: (protectIp?: boolean) => Promise<void>;
  endCall: () => Promise<void>;
  toggleMute: () => boolean;
  toggleSpeaker: () => boolean;
  setAudioElement: (el: HTMLAudioElement | null) => void;
  listAudioOutputDevices: () => Promise<AudioOutputDevice[]>;
  setAudioOutputDevice: (deviceId: string) => Promise<boolean>;
}

export interface SettingsContextValue {
  settings: AppSettings;
  backendUrl: string;
  cacheSizeBytes: number;
  isCamouflaged: boolean;
  pwaState: PwaState;
  checkPwaUpdates: () => Promise<boolean>;
  applyPwaUpdate: () => void;
  installPwa: () => Promise<boolean>;
  updateSettings: (patch: Partial<AppSettings>) => Promise<void>;
  setBackendUrl: (url: string) => void;
  setPanicCode: (rawCode: string | null) => Promise<void>;
  setRemoteKillCode: (rawCode: string | null) => Promise<void>;
  toggleCamouflage: (force?: boolean) => void;
  clearCache: () => Promise<void>;
  refreshCacheSize: () => Promise<void>;
  sendFeedback: (text: string) => Promise<ApiResponse<null>>;
}

export interface AppContextValue {
  apiClient: CryptionChatApiClient;
  api: typeof api;
  orchestrator: E2eeSessionOrchestrator | null;
  networkQuality: NetworkQuality;
  networkRttMs: number | null;
  isPolling: boolean;
  auth: AuthContextValue;
  chats: ChatsContextValue;
  activeChat: ActiveChatContextValue;
  call: CallContextValue;
  settings: SettingsContextValue;
  formatChatTitle: (chat: ChatSummary) => string;
  resolveMediaUrl: (pathOrUrl: string | null | undefined) => string | null;
}

const AppContext = createContext<AppContextValue | null>(null);

// ==================== Provider Implementation ====================

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [isBootstrapping, setIsBootstrapping] = useState(true);
  const [session, setSession] = useState<AuthSession | null>(null);
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [isLocked, setIsLocked] = useState(false);
  const [isBanned, setIsBanned] = useState(false);
  const [bannedMessage, setBannedMessage] = useState<string | null>(null);
  const [maintenanceInfo, setMaintenanceInfo] = useState<UpdateInfo | null>(null);
  const [hasServerIdentityWarning, setHasServerIdentityWarning] = useState(false);
  const [linkedDevices, setLinkedDevices] = useState<DeviceInfo[]>([]);
  const [deviceLinkState, setDeviceLinkState] = useState<DeviceLinkSessionState | null>(null);
  const [pwaState, setPwaState] = useState<PwaState>(() => pwaService.getState());

  const [settings, setSettings] = useState<AppSettings>(() => ({
    theme: 'oled',
    language: 'en',
    glass: {
      bgBlurRadius: 0,
      homeCardTransparency: 70,
      navBarTransparency: 80,
      chatInputTransparency: 80,
      toolbarTransparency: 100,
      chatCardTransparency: 15,
      chatCardReflection: 100,
      chatCardStrokeWidth: 0,
    },
    notifications: {
      mentionSoundDurationSec: 10,
      respectSilentMode: false,
      showNotificationContent: false,
      enableDesktopNotifications: true,
    },
    privacy: {
      sendReadReceipts: true,
      hideOnlineStatus: false,
      disableTypingIndicator: false,
      autoEnableZeroKnowledge: true,
      autoDownloadMedia: true,
    },
    proxy: {
      useSocks5Proxy: false,
      host: '127.0.0.1',
      port: 9050,
      disableCallsLowLeakMode: false,
    },
    panic: {
      panicCodeHash: null,
      remoteKillCodeHash: null,
      deadManSwitchDays: 0,
      deleteAccountOnPanic: false,
      panicHotkey: 'Ctrl+Shift+X',
      blurOnUnfocus: false,
      camouflageEnabled: false,
      lastActiveAt: Date.now(),
    },
    bgOpacity: 60,
    globalHomeBgKey: null,
    globalChatBgKey: null,
    perChatBgKeys: {},
    pinnedChatIds: [],
    biometricLockEnabled: false,
    pinLockEnabled: false,
    transcriptionModel: 'whisper_small_q5',
    allowWebSpeechFallback: false,
    pollinationsApiKey: null,
    pollinationsModel: 'flux_free',
    isBetaChannel: false,
  }));

  const [backendUrl, setBackendUrlState] = useState<string>(() => getBackendBaseUrl());
  const [cacheSizeBytes, setCacheSizeBytes] = useState(0);
  const [isCamouflaged, setIsCamouflaged] = useState(false);

  const [networkQuality, setNetworkQuality] = useState<NetworkQuality>('GOOD');
  const [networkRttMs, setNetworkRttMs] = useState<number | null>(null);
  const [isPolling, setIsPolling] = useState(false);

  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [chatMetas, setChatMetas] = useState<Record<number, LocalChatMeta>>({});
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [outboxItems, setOutboxItems] = useState<StagedOutboxItem[]>([]);
  const [isLoadingChats, setIsLoadingChats] = useState(false);
  const [broadcast, setBroadcast] = useState<BroadcastInfo | null>(null);

  const [activeChatId, setActiveChatId] = useState<number | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [members, setMembers] = useState<GroupMember[]>([]);
  const [typingUsers, setTypingUsers] = useState<string[]>([]);
  const [isLoadingMessages, setIsLoadingMessages] = useState(false);
  const [activeUpload, setActiveUpload] = useState<UploadProgress | null>(null);
  const [lastUploadError, setLastUploadError] = useState<string | null>(null);
  const [remoteKillNotice, setRemoteKillNotice] = useState<string | null>(null);
  const [peerTrust, setPeerTrust] = useState<TrustRecord | null>(null);
  const [peerDevices, setPeerDevices] = useState<DeviceInfo[]>([]);
  const [starredMap, setStarredMap] = useState<Record<number, number[]>>({});
  const [pinnedMsgMap, setPinnedMsgMap] = useState<Record<number, number[]>>({});

  const [callState, setCallState] = useState<CallState>(createInitialCallState);
  const [extendedStats, setExtendedStats] = useState<ExtendedCallStats>({
    ...createInitialCallState().stats,
    rttMs: null,
    packetLossPercent: 0,
  });

  // Mutable refs to keep callbacks stable & avoid stale closures inside poll/outbox/WebRTC loops.
  const sessionRef = useRef<AuthSession | null>(null);
  const linkedDevicesRef = useRef<DeviceInfo[]>([]);
  const settingsRef = useRef<AppSettings>(settings);
  const activeChatIdRef = useRef<number | null>(null);
  const chatsRef = useRef<ChatSummary[]>([]);
  const membersRef = useRef<GroupMember[]>([]);
  const membersByGroupRef = useRef<Map<number, GroupMember[]>>(new Map());
  const chatMetasRef = useRef<Record<number, LocalChatMeta>>({});
  const legacyKeysRef = useRef<Map<number, { keyHex: string; ivHex: string }>>(new Map());
  const callKeysRef = useRef<{ keyHex: string; ivHex: string; e2eeVersion: number } | null>(null);
  const callKeysMapRef = useRef<Map<string, { keyHex: string; ivHex: string; e2eeVersion: number }>>(
    new Map(),
  );
  const callPeerUserIdRef = useRef<number | null>(null);
  const callGroupIdRef = useRef<number | null>(null);
  const myDeviceNumRef = useRef<number>(1);
  const deviceDevicesCacheRef = useRef<Map<number, { fetchedAt: number; devices: Array<{ device_num: number; platform: string; is_primary: boolean; identity_sign_key: string; identity_dh_key: string; auth_by_device_num?: number | null; auth_cert_sig?: string | null; auth_cert_ts?: number | null }> }>>(new Map());
  const pendingLinkKeysRef = useRef<{
    pairId: string;
    pollSecret: string;
    deviceId: string;
    deviceLabel: string;
    identity: IdentityKeyPair;
    spk: SignedPreKey;
    opks: OneTimePreKey[];
  } | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const cryptoStoreRef = useRef<IndexedDbCryptoStateStore>(new IndexedDbCryptoStateStore());
  const orchestratorRef = useRef<E2eeSessionOrchestrator | null>(null);
  const [orchestratorState, setOrchestratorState] = useState<E2eeSessionOrchestrator | null>(null);
  const pollControllerRef = useRef<UnifiedPollController | null>(null);
  const rtcControllerRef = useRef<WebRtcCallController | null>(null);
  const lastTypingSentAtRef = useRef<number>(0);
  const lastPeerIdentitySyncRef = useRef<Map<number, number>>(new Map());
  const lastSeenKillMsgIdRef = useRef<Map<number, number>>(new Map());
  const lastDistIdRef = useRef<number>(0);
  const lastUnackedDistIdRef = useRef<number>(0);
  const lastUnackedDistSyncAtRef = useRef<number>(0);
  const lastMsgIdRef = useRef<number>(0);
  const lastSyncEventIdRef = useRef<number>(0);
  const hasServerIdentityMismatchRef = useRef(false);

  sessionRef.current = session;
  linkedDevicesRef.current = linkedDevices;
  myDeviceNumRef.current = session?.deviceNum && session.deviceNum > 0 ? session.deviceNum : 1;
  settingsRef.current = settings;
  activeChatIdRef.current = activeChatId;
  chatsRef.current = chats;
  membersRef.current = members;
  chatMetasRef.current = chatMetas;

  // ==================== Panic / Logout / Auth Guards ====================

  const stopRealtime = useCallback(() => {
    pollControllerRef.current?.stop();
    setIsPolling(false);
  }, []);

  const clearVolatileSessionState = useCallback(() => {
    orchestratorRef.current?.clearRuntimeCaches();
    orchestratorRef.current = null;
    setOrchestratorState(null);
    sessionRef.current = null;
    legacyKeysRef.current.clear();
    callKeysRef.current = null;
    callKeysMapRef.current.clear();
    callPeerUserIdRef.current = null;
    callGroupIdRef.current = null;
    myDeviceNumRef.current = 1;
    deviceDevicesCacheRef.current.clear();
    pendingLinkKeysRef.current = null;
    membersByGroupRef.current.clear();
    lastPeerIdentitySyncRef.current.clear();
    lastSeenKillMsgIdRef.current.clear();
    lastDistIdRef.current = 0;
    lastUnackedDistIdRef.current = 0;
    lastUnackedDistSyncAtRef.current = 0;
    lastMsgIdRef.current = 0;
    lastSyncEventIdRef.current = 0;
    hasServerIdentityMismatchRef.current = false;
    setHasServerIdentityWarning(false);
    setLinkedDevices([]);
    setDeviceLinkState(null);
    setPeerDevices([]);
    setLastUploadError(null);
    setRemoteKillNotice(null);
    voiceTranscriber.resetMemoryOnly();
    meteredcaService.resetMemoryOnly();
    defaultOutboxManager.resetMemoryOnly();
    setActiveStorageUser(null);
    setSession(null);
    setChats([]);
    setChatMetas({});
    chatMetasRef.current = {};
    setMessages([]);
    setMembers([]);
    membersRef.current = [];
    setActiveChatId(null);
    activeChatIdRef.current = null;
    setOutboxItems([]);
    setDrafts({});
    setStarredMap({});
    setPinnedMsgMap({});
    setPeerTrust(null);
    setTypingUsers([]);
    setIsLocked(false);
    setBroadcast(null);
  }, []);

  const triggerPanicWipe = useCallback(
    async (deleteAccountOverride?: boolean) => {
      stopRealtime();
      const s = sessionRef.current;
      const shouldDelete = deleteAccountOverride ?? settingsRef.current.panic.deleteAccountOnPanic;
      if (s) {
        try {
          await api.executeServerPanic(s.userId, shouldDelete);
        } catch {
          // Proceed with local wipe even if offline
        }
      }
      await rtcControllerRef.current?.endCall(false).catch(() => undefined);
      await wipeAllLocalData({ preserveDeviceId: false });
      clearVolatileSessionState();
      tabCamouflage.enable('calculator');
      setIsCamouflaged(true);
    },
    [clearVolatileSessionState, stopRealtime],
  );

  const handleUnauthorized = useCallback(async () => {
    stopRealtime();
    await rtcControllerRef.current?.endCall(false).catch(() => undefined);
    await clearUserDataOnly();
    clearVolatileSessionState();
  }, [clearVolatileSessionState, stopRealtime]);

  const handleBanned = useCallback(
    async (msg: string) => {
      stopRealtime();
      setBannedMessage(msg);
      setIsBanned(true);
      await rtcControllerRef.current?.endCall(false).catch(() => undefined);
      await wipeAllLocalData({ preserveDeviceId: true });
      clearVolatileSessionState();
    },
    [clearVolatileSessionState, stopRealtime],
  );

  // Wire defaultApiClient callbacks once.
  useEffect(() => {
    defaultApiClient.setCallbacks({
      getToken: () => sessionRef.current?.token ?? null,
      getUsername: () => sessionRef.current?.username ?? null,
      onUnauthorized: () => {
        void handleUnauthorized();
      },
      onBanned: (msg) => {
        void handleBanned(msg);
      },
      onMaintenance: (info) => {
        setMaintenanceInfo(info);
      },
      onBackendOriginChanged: () => {
        if (sessionRef.current) {
          void handleUnauthorized();
        }
      },
    });
    defaultApiClient.networkMonitor.attach();
    const unsubNet = defaultApiClient.networkMonitor.subscribe((q, rtt) => {
      setNetworkQuality(q);
      setNetworkRttMs(rtt);
    });
    return () => {
      unsubNet();
      defaultApiClient.networkMonitor.detach();
    };
  }, [handleBanned, handleUnauthorized]);

  // Subscribe to OutboxManager & WebRTC controller.
  useEffect(() => {
    const unsubOutbox = defaultOutboxManager.subscribe((items) => {
      setOutboxItems(items);
    });
    if (!rtcControllerRef.current) {
      rtcControllerRef.current = new WebRtcCallController(meteredcaService);
    }
    const rtc = rtcControllerRef.current;
    const unsubRtc = rtc.subscribe((nextState, nextExt) => {
      setCallState(nextState);
      setExtendedStats(nextExt);
    });
    pwaService.init();
    const unsubPwa = pwaService.subscribe((nextPwa) => {
      setPwaState(nextPwa);
    });
    return () => {
      unsubOutbox();
      unsubRtc();
      unsubPwa();
      defaultOutboxManager.dispose();
    };
  }, []);

  // Apply theme, language & glassmorphism CSS variables.
  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-theme', settings.theme);
      document.documentElement.lang = settings.language;
    }
    applyGlassmorphismVars(settings.glass, settings.bgOpacity);
  }, [settings.theme, settings.language, settings.glass, settings.bgOpacity]);

  // ==================== Crypto & Decryption Helpers ====================

  const refreshLinkedDevices = useCallback(async (): Promise<DeviceInfo[]> => {
    const s = sessionRef.current;
    if (!s) return [];
    try {
      const res = await api.listDevices();
      if (res.status === 'success' && res.data) {
        const list = res.data.devices;
        setLinkedDevices(list);
        const serverDevNum = res.data.my_device_num > 0 ? res.data.my_device_num : s.deviceNum ?? 1;
        myDeviceNumRef.current = serverDevNum;
        orchestratorRef.current?.setDeviceNum(serverDevNum);
        const me = list.find((d) => d.device_num === serverDevNum || d.is_current);
        const certified = me ? me.certified || me.is_primary : s.deviceCertified ?? serverDevNum === 1;
        const isPrimary = me ? me.is_primary : serverDevNum === 1;
        if (
          s.deviceNum !== serverDevNum ||
          s.deviceCertified !== certified ||
          s.isPrimary !== isPrimary ||
          s.activeDevicesCount !== list.length
        ) {
          const updated: AuthSession = {
            ...s,
            deviceNum: serverDevNum,
            isPrimary,
            deviceCertified: certified,
            activeDevicesCount: list.length,
          };
          sessionRef.current = updated;
          setSession(updated);
          void saveAuthSession(updated).catch(() => undefined);
        }
        return list;
      }
    } catch {
      // ignore offline
    }
    return [];
  }, []);

  const checkExistingServerIdentity = useCallback(
    async (userId: number, orch: E2eeSessionOrchestrator, deviceNum = 1) => {
      return orch.withBundleSyncLock(async () => {
        const localId = await orch.getIdentity();
        const localSpk = await orch.getCurrentSpk();
        let repairedSpk = false;
        // Repair any SPK that was previously signed under a different userId (legacy un-scoped IDB bug)
        if (localId && localSpk) {
          const spkSigOk = await verifyEcdsaDerB64(
            localId.ikSignPubB64,
            buildSpkSignedData(userId, localSpk.spkId, localSpk.spkPubB64, localSpk.spkCreatedAt),
            localSpk.spkSigB64,
          );
          if (!spkSigOk) {
            const now = Date.now();
            const repaired = await generateSignedPreKey(
              userId,
              localId,
              defaultInitialSpkId(now, localSpk.spkId),
              now,
            );
            await cryptoStoreRef.current.saveSpk(repaired, []);
            repairedSpk = true;
          }
        }

        // Secondary devices (deviceNum > 1) MUST NEVER trigger primary SERVER_MISMATCH!
        if (deviceNum > 1) {
          hasServerIdentityMismatchRef.current = false;
          setHasServerIdentityWarning(false);
          const ensured = await orch.ensureLocalKeys();
          let remoteMine: {
            identity_sign_key: string;
            identity_dh_key: string;
            identity_dh_sig_v2?: string | null;
          } | null = null;
          try {
            const devRes = await api.getIdentityKeysWithDevices(userId, [userId]);
            if (devRes.status === 'success' && devRes.data) {
              const mineList = devRes.data.devices_by_user[String(userId)] ?? [];
              remoteMine = mineList.find((d) => d.device_num === deviceNum) ?? null;
            }
          } catch {
            return;
          }
          const matchesLocal =
            remoteMine != null &&
            ensured.identity.ikSignPubB64 === remoteMine.identity_sign_key &&
            ensured.identity.ikDhPubB64 === remoteMine.identity_dh_key;
          const lastUploadedSpkRaw = await cryptoStoreRef.current.getMeta('uploaded_spk_id');
          const lastUploadedSpk = lastUploadedSpkRaw ? Number.parseInt(lastUploadedSpkRaw, 10) || 0 : 0;
          const countRes = await api.getPrekeyCount(userId).catch(() => null);
          const serverOpkCount =
            countRes && countRes.status === 'success' && countRes.data ? countRes.data.count : -1;

          if (
            !matchesLocal ||
            repairedSpk ||
            ensured.rotatedSpk ||
            !remoteMine?.identity_dh_sig_v2 ||
            ensured.spk.spkId !== lastUploadedSpk ||
            serverOpkCount === 0
          ) {
            const up = await api.uploadKeyBundle(ensured.uploadPayload).catch(() => null);
            if (up?.status === 'success') {
              await cryptoStoreRef.current.setMeta('uploaded_spk_id', String(ensured.spk.spkId));
              await orch.markPendingOpkBatchUploaded();
            }
          } else if (serverOpkCount > 0 && serverOpkCount < CRYPTO_CONSTANTS.LOW_OPK_THRESHOLD) {
            const batch = await orch.getOrCreatePendingOpkBatch(
              CRYPTO_CONSTANTS.DEFAULT_OPK_BATCH_SIZE,
            );
            const upOpk = await api.uploadPrekeys(userId, buildOpksUploadJson(batch)).catch(() => null);
            if (upOpk?.status === 'success') {
              await orch.markPendingOpkBatchUploaded();
            }
          }
          return;
        }

        let remote;
        try {
          remote = await api.getIdentityKeys(userId, [userId]);
        } catch {
          // W-NEG-2: NEVER generate/overwrite server identity on transient network errors!
          if (localId) {
            await orch.ensureLocalKeys();
          }
          return;
        }

        if (remote.status !== 'success' || !remote.data) {
          // W-NEG-2: Abort safely without uploading when server response is non-success.
          if (localId) {
            await orch.ensureLocalKeys();
          }
          return;
        }

        const remoteMine = remote.data.find((k) => k.user_id === userId) ?? null;
        if (remoteMine) {
          const matches =
            localId != null &&
            localId.ikSignPubB64 === remoteMine.identity_sign_key &&
            localId.ikDhPubB64 === remoteMine.identity_dh_key;
          if (matches) {
            hasServerIdentityMismatchRef.current = false;
            setHasServerIdentityWarning(false);
            const ensured = await orch.ensureLocalKeys();
            // Upload updated bundle if SPK rotated/repaired, v2 sig newly added, or server OPKs depleted.
            const lastUploadedSpkRaw = await cryptoStoreRef.current.getMeta('uploaded_spk_id');
            const lastUploadedSpk = lastUploadedSpkRaw ? Number.parseInt(lastUploadedSpkRaw, 10) || 0 : 0;
            const countRes = await api.getPrekeyCount(userId).catch(() => null);
            const serverOpkCount =
              countRes && countRes.status === 'success' && countRes.data ? countRes.data.count : -1;

            const needsFullBundleUpload =
              repairedSpk ||
              ensured.rotatedSpk ||
              !remoteMine.identity_dh_sig_v2 ||
              ensured.spk.spkId !== lastUploadedSpk ||
              serverOpkCount === 0;

            if (needsFullBundleUpload) {
              const up = await api.uploadKeyBundle(ensured.uploadPayload).catch(() => null);
              if (up?.status === 'success') {
                await cryptoStoreRef.current.setMeta('uploaded_spk_id', String(ensured.spk.spkId));
                await orch.markPendingOpkBatchUploaded();
              }
            } else if (serverOpkCount > 0 && serverOpkCount < CRYPTO_CONSTANTS.LOW_OPK_THRESHOLD) {
              const batch = await orch.getOrCreatePendingOpkBatch(
                CRYPTO_CONSTANTS.DEFAULT_OPK_BATCH_SIZE,
              );
              const upOpk = await api.uploadPrekeys(userId, buildOpksUploadJson(batch)).catch(() => null);
              if (upOpk?.status === 'success') {
                await orch.markPendingOpkBatchUploaded();
              }
            }
            return;
          }
          // Server has a DIFFERENT bundle than local IndexedDB (or local has none yet)
          hasServerIdentityMismatchRef.current = true;
          setHasServerIdentityWarning(true);
          return;
        }

        // Server genuinely returned success with NO identity record for this user -> safe to publish!
        const ensured = await orch.ensureLocalKeys();
        const up = await api.uploadKeyBundle(ensured.uploadPayload).catch(() => null);
        if (up?.status === 'success') {
          hasServerIdentityMismatchRef.current = false;
          setHasServerIdentityWarning(false);
          await cryptoStoreRef.current.setMeta('uploaded_spk_id', String(ensured.spk.spkId));
          await orch.markPendingOpkBatchUploaded();
        }
      });
    },
    [],
  );

  const ensurePeerIdentityPinned = useCallback(
    async (
      peerUserId: number,
      options?: { force?: boolean; deviceNum?: number },
    ): Promise<TrustRecord | null> => {
      const s = sessionRef.current;
      const orch = orchestratorRef.current;
      const targetDev = options?.deviceNum && options.deviceNum > 0 ? options.deviceNum : 1;
      if (!s || !orch || peerUserId <= 0) return null;
      if (peerUserId === s.userId && targetDev === myDeviceNumRef.current) return null;
      const cached = await orch.getTrustRecord(peerUserId, targetDev);
      const now = Date.now();
      const lastSync = lastPeerIdentitySyncRef.current.get(peerUserId) ?? 0;
      if (cached && !options?.force && now - lastSync < 60_000) {
        return cached;
      }
      lastPeerIdentitySyncRef.current.set(peerUserId, now);
      try {
        const res = await api.getIdentityKeysWithDevices(s.userId, [peerUserId]);
        if (res.status === 'success' && res.data) {
          const item = res.data.keys.find((k) => k.user_id === peerUserId);
          const devices = res.data.devices_by_user[String(peerUserId)] ?? [];
          if (devices.length > 0) {
            deviceDevicesCacheRef.current.set(peerUserId, { fetchedAt: now, devices });
            if (activeChatIdRef.current !== null && resolvePeerIdForGroupRef.current?.(activeChatIdRef.current) === peerUserId) {
              setPeerDevices(
                devices.map((d) => ({
                  device_num: d.device_num,
                  platform: d.platform,
                  device_label: d.is_primary ? 'Primary Device' : `Device #${d.device_num}`,
                  is_primary: d.is_primary,
                  is_current: peerUserId === s.userId && d.device_num === myDeviceNumRef.current,
                  is_online: false,
                  last_seen: null,
                  created_at: null,
                  identity_sign_key: d.identity_sign_key,
                  identity_dh_key: d.identity_dh_key,
                  auth_by_device_num: d.auth_by_device_num ?? null,
                  auth_cert_sig: d.auth_cert_sig ?? null,
                  auth_cert_ts: d.auth_cert_ts ?? null,
                  certified: Boolean(d.is_primary || d.auth_cert_sig),
                })),
              );
            }
          }
          let primarySignPub: string | null = item?.identity_sign_key ?? null;
          if (item && (await verifyRemoteIdentityKeys(item)) && peerUserId !== s.userId) {
            await orch.evaluatePeerIdentity(
              item.user_id,
              item.identity_sign_key,
              item.identity_dh_key,
              now,
              { deviceNum: 1 },
            );
          } else {
            const dev1 = devices.find((d) => d.is_primary || d.device_num === 1);
            if (dev1) {
              primarySignPub = dev1.identity_sign_key;
              if (peerUserId !== s.userId || myDeviceNumRef.current !== 1) {
                await orch.evaluatePeerIdentity(
                  peerUserId,
                  dev1.identity_sign_key,
                  dev1.identity_dh_key,
                  now,
                  { deviceNum: 1 },
                );
              }
            }
          }
          // Verify and pin all secondary devices via CC-DEV-CERT-v1 against pinned primary key.
          for (const d of devices) {
            if (d.device_num <= 1) continue;
            if (peerUserId === s.userId && d.device_num === myDeviceNumRef.current) continue;
            await orch.verifyAndPinDevice({
              userId: peerUserId,
              deviceNum: d.device_num,
              ikSignPubB64: d.identity_sign_key,
              ikDhPubB64: d.identity_dh_key,
              authByDeviceNum: d.auth_by_device_num ?? null,
              authCertSig: d.auth_cert_sig ?? null,
              authCertTs: d.auth_cert_ts ?? null,
              primaryIkSignPubB64: primarySignPub,
              nowMs: now,
            });
          }
          return orch.getTrustRecord(peerUserId, targetDev);
        }
      } catch {
        // Fallback to legacy getIdentityKeys if multi-device endpoint isn't available yet
        try {
          const fallbackRes = await api.getIdentityKeys(s.userId, [peerUserId]);
          if (fallbackRes.status === 'success' && fallbackRes.data && fallbackRes.data.length > 0) {
            const item = fallbackRes.data.find((k) => k.user_id === peerUserId);
            if (item && (await verifyRemoteIdentityKeys(item)) && targetDev === 1) {
              const evalRes = await orch.evaluatePeerIdentity(
                item.user_id,
                item.identity_sign_key,
                item.identity_dh_key,
                now,
              );
              return evalRes.record;
            }
          }
        } catch {
          // fall through to cached trust record
        }
      }
      return cached ?? orch.getTrustRecord(peerUserId, targetDev);
    },
    [],
  );

  /**
   * Fetch peer PreKeyBundle ONLY when no healthy DR session exists (or `force: true` for rekeys).
   * Prevents burning peer OPKs on every message send / key distribution (W-NEG-1).
   */
  const ensurePeerBundle = useCallback(
    async (
      peerUserId: number,
      options?: { force?: boolean; deviceNum?: number },
    ): Promise<DeviceBundle | undefined> => {
      const s = sessionRef.current;
      const orch = orchestratorRef.current;
      const targetDev = options?.deviceNum && options.deviceNum > 0 ? options.deviceNum : 1;
      if (!s || !orch || peerUserId <= 0) return undefined;
      if (peerUserId === s.userId && targetDev === myDeviceNumRef.current) return undefined;
      if (!options?.force && (await orch.hasHealthyPairwiseSession(peerUserId, targetDev))) {
        return undefined;
      }
      try {
        const dbRes = await api.getDeviceBundles([peerUserId], { popOpk: true });
        if (dbRes.status === 'success' && dbRes.data) {
          const matched = dbRes.data.devices.find(
            (d) => d.user_id === peerUserId && d.device_num === targetDev,
          );
          if (matched) return matched;
        }
      } catch {
        // Fallback below for dev 1 only
      }
      if (targetDev === 1 && peerUserId !== s.userId) {
        const res = await api.getPrekeyBundle(s.userId, peerUserId);
        if (res.status === 'success' && res.data) {
          return {
            ...res.data,
            device_num: 1,
            platform: res.data.platform ?? 'android',
            is_primary: true,
          };
        }
      }
      return undefined;
    },
    [],
  );

  const resolvePeerIdForGroupRef = useRef<((groupId: number) => number | null) | null>(null);

  const resolvePeerIdForGroup = useCallback(
    (groupId: number, groupMembers?: GroupMember[]): number | null => {
      const s = sessionRef.current;
      if (!s) return null;
      const meta = chatMetasRef.current[groupId];
      if (meta?.otherUserId && meta.otherUserId > 0) return meta.otherUserId;
      const list = groupMembers ?? membersByGroupRef.current.get(groupId) ?? [];
      const other = list.find((m) => m.user_id !== s.userId);
      return other?.user_id ?? null;
    },
    [],
  );
  resolvePeerIdForGroupRef.current = resolvePeerIdForGroup;

  const encryptPrivateFanoutEnvelopes = useCallback(
    async (
      groupId: number,
      plaintext: string,
      options?: { skipVault?: boolean; clientMsgId?: string | null; forceRefreshBundles?: boolean },
    ): Promise<{
      primaryEnvelope: string;
      envelopesJson?: string;
      expectedDevices: string[];
    }> => {
      const s = sessionRef.current;
      const orch = orchestratorRef.current;
      if (!s || !orch) throw new Error('Not authenticated');
      const peerId = resolvePeerIdForGroup(groupId);
      if (!peerId) throw new Error('Peer user not resolved');
      const myDev = myDeviceNumRef.current;

      await ensurePeerIdentityPinned(peerId, { force: options?.forceRefreshBundles });

      // Query active devices for both peer AND self (sibling devices receive own-sent DR1 copies!)
      const userIds = Array.from(new Set([peerId, s.userId]));
      const cachedPeerDevs = deviceDevicesCacheRef.current.get(peerId)?.devices ?? [];
      const cachedSelfDevs = deviceDevicesCacheRef.current.get(s.userId)?.devices ?? [];
      const excludePairs: string[] = [];
      if (!options?.forceRefreshBundles) {
        for (const [uid, list] of [
          [peerId, cachedPeerDevs],
          [s.userId, cachedSelfDevs],
        ] as const) {
          for (const d of list) {
            if (uid === s.userId && d.device_num === myDev) continue;
            if (await orch.hasHealthyPairwiseSession(uid, d.device_num)) {
              excludePairs.push(`${uid}:${d.device_num}`);
            }
          }
        }
      }

      let bundleDevices: DeviceBundle[] = [];
      try {
        const bRes = await api.getDeviceBundles(userIds, {
          excludePairs,
          popOpk: true,
        });
        if (bRes.status === 'success' && bRes.data) {
          bundleDevices = bRes.data.devices;
        }
      } catch {
        // Fallback to single-device peer bundle
      }

      const targetMap = new Map<string, { userId: number; deviceNum: number; bundle?: DeviceBundle }>();
      // Seed from known cached devices first so healthy sessions omitted by excludePairs stay included.
      for (const d of cachedPeerDevs) {
        targetMap.set(`${peerId}:${d.device_num}`, { userId: peerId, deviceNum: d.device_num });
      }
      for (const d of cachedSelfDevs) {
        if (d.device_num !== myDev) {
          targetMap.set(`${s.userId}:${d.device_num}`, { userId: s.userId, deviceNum: d.device_num });
        }
      }
      for (const b of bundleDevices) {
        if (b.user_id === s.userId && b.device_num === myDev) continue;
        targetMap.set(`${b.user_id}:${b.device_num}`, {
          userId: b.user_id,
          deviceNum: b.device_num,
          bundle: b,
        });
      }
      if (targetMap.size === 0) {
        const fallbackBundle = await ensurePeerBundle(peerId, {
          force: options?.forceRefreshBundles,
          deviceNum: 1,
        });
        targetMap.set(`${peerId}:1`, { userId: peerId, deviceNum: 1, bundle: fallbackBundle });
      }

      const targets = Array.from(targetMap.values());
      const { envelopes, expectedDevices } = await orch.encryptEnvelopesForDevices(
        targets,
        plaintext,
        {
          skipVault: options?.skipVault,
          clientMsgId: options?.clientMsgId,
        },
      );
      const envelopeKeys = Object.keys(envelopes);
      if (envelopeKeys.length === 0) {
        throw new Error('Failed to encrypt message for any recipient device');
      }
      const primaryKey =
        envelopes[`${peerId}:1`] !== undefined
          ? `${peerId}:1`
          : envelopeKeys.find((k) => k.startsWith(`${peerId}:`)) ?? envelopeKeys[0];
      return {
        primaryEnvelope: envelopes[primaryKey],
        envelopesJson: JSON.stringify(envelopes),
        expectedDevices,
      };
    },
    [ensurePeerBundle, ensurePeerIdentityPinned, resolvePeerIdForGroup],
  );

  const decryptMessagePayload = useCallback(
    async (
      groupId: number,
      senderUserId: number,
      ciphertext: string,
      isPrivateChat: boolean,
      options?: {
        messageId?: number;
        senderDeviceNum?: number;
        clientMsgId?: string | null;
        isViewOnce?: boolean;
      },
    ): Promise<{ text: string | null; fileMetadata: FileMetadataV2 | null; error: string | null }> => {
      const orch = orchestratorRef.current;
      const s = sessionRef.current;
      if (!orch || !s || !ciphertext) {
        return { text: null, fileMetadata: null, error: null };
      }
      const fallback = legacyKeysRef.current.get(groupId);
      const senderDev =
        options?.senderDeviceNum && options.senderDeviceNum > 0 ? options.senderDeviceNum : 1;
      const isExactSelf = senderUserId === s.userId && senderDev === myDeviceNumRef.current;
      try {
        const plain = await orch.decryptAnyMessage({
          payload: ciphertext,
          peerOrSenderUserId:
            isExactSelf && isPrivateChat
              ? resolvePeerIdForGroup(groupId) ?? senderUserId
              : senderUserId,
          senderDeviceNum: senderDev,
          clientMsgId: options?.clientMsgId,
          groupId,
          isGroup: !isPrivateChat,
          fallbackKeyHex: fallback?.keyHex,
          fallbackIvHex: fallback?.ivHex,
          isOwnMessage: isExactSelf,
          serverOrderingId: options?.messageId,
          skipVault: options?.isViewOnce,
        });
        if (plain === null) {
          return { text: null, fileMetadata: null, error: 'undecryptable' };
        }
        const fileMetadata = tryParseFileMetadata(plain);
        return { text: fileMetadata ? null : plain, fileMetadata, error: null };
      } catch (err) {
        return {
          text: null,
          fileMetadata: null,
          error: err instanceof Error ? err.message : 'undecryptable',
        };
      }
    },
    [resolvePeerIdForGroup],
  );

  const checkRemoteKillTrigger = useCallback(
    async (groupId: number, messageId: number, senderUserId: number, plaintext: string | null) => {
      const s = sessionRef.current;
      const remoteHash = settingsRef.current.panic.remoteKillCodeHash;
      if (!s || !remoteHash || !plaintext || senderUserId === s.userId) return;
      const lastSeen = lastSeenKillMsgIdRef.current.get(groupId) ?? 0;
      if (messageId <= lastSeen) return;
      lastSeenKillMsgIdRef.current.set(groupId, messageId);
      const trimmed = plaintext.trim();
      const suffixMatch = trimmed.match(/^(.+?)\s*(\/(?:off|reboot|uninstall))?$/i);
      const candidateCode = suffixMatch?.[1]?.trim() ?? trimmed;
      const matched = await verifyPanicCode(candidateCode, remoteHash);
      if (matched) {
        const cmd = parseRemoteKillSuffix(plaintext, candidateCode, senderUserId, s.userId);
        if (cmd === '/off' || cmd === '/reboot' || cmd === '/uninstall') {
          setRemoteKillNotice(
            `Remote command "${cmd}" is unsupported in browser; performing emergency wipe.`,
          );
        }
        await triggerPanicWipe();
      }
    },
    [triggerPanicWipe],
  );

  // ==================== Sender Key Distribution Sync & Recovery ====================

  const sendSignedRecoveryNotice = useCallback(
    async (
      type: 'sender_key_request' | 'pairwise_rekey_request',
      groupId: number,
      recipientUserId: number,
      failedChainId: number,
      resetPairwise: boolean,
      recipientDeviceNum = 1,
    ): Promise<boolean> => {
      const s = sessionRef.current;
      const orch = orchestratorRef.current;
      const dev = recipientDeviceNum > 0 ? recipientDeviceNum : 1;
      if (!s || !orch || recipientUserId <= 0) return false;
      if (recipientUserId === s.userId && dev === myDeviceNumRef.current) return false;
      const allowed = await orch.canSendRecoveryRequest(
        type,
        groupId,
        recipientUserId,
        failedChainId,
      );
      if (!allowed) return false;
      const reqPayload = await orch.createSignedRecoveryRequest(
        type,
        groupId,
        failedChainId,
        resetPairwise,
      );
      const res = await api.sendKeyDistribution({
        user_id: s.userId,
        group_id: groupId,
        recipient_id: recipientUserId,
        recipient_device_num: dev,
        epoch: chatMetasRef.current[groupId]?.membershipEpoch ?? 1,
        dist_type: type,
        payload: JSON.stringify(reqPayload),
      });
      if (res.status === 'success') {
        await orch.recordRecoveryRequestSent(type, groupId, recipientUserId, failedChainId);
        return true;
      }
      return false;
    },
    [],
  );

  const syncKeyDistributions = useCallback(
    async (groupId = 0) => {
      const s = sessionRef.current;
      const orch = orchestratorRef.current;
      if (!s || !orch) return;
      return orch.withDistSyncLock(async () => {
        try {
          const res = await api.fetchKeyDistributions(s.userId, groupId);
          if (res.status !== 'success' || !res.data || res.data.length === 0) return;
          const ackIds: number[] = [];
          const ackSet = new Set<number>();
          let firstUnackedId = Number.POSITIVE_INFINITY;
          let maxAckedId = lastDistIdRef.current;
          let shouldRefreshActive = false;

          for (const dist of res.data) {
            const senderDev =
              dist.sender_device_num && dist.sender_device_num > 0 ? dist.sender_device_num : 1;
            const markAcked = () => {
              ackIds.push(dist.id);
              ackSet.add(dist.id);
              if (dist.id > maxAckedId) maxAckedId = dist.id;
            };
            try {
              if (
                (dist.dist_type === 'sender_key_request' ||
                  dist.dist_type === 'pairwise_rekey_request') &&
                !(await orch.getTrustRecord(dist.sender_id, senderDev))
              ) {
                await ensurePeerIdentityPinned(dist.sender_id, { force: true, deviceNum: senderDev });
              }
              const outcome = await orch.handleKeyDistribution(dist);

              if (outcome.action === 'identity_changed') {
                if (outcome.handled) {
                  markAcked();
                  if (outcome.peerTrust && activeChatIdRef.current !== null && senderDev === 1) {
                    const activePeer = resolvePeerIdForGroup(activeChatIdRef.current);
                    if (activePeer === dist.sender_id) {
                      setPeerTrust(outcome.peerTrust.record);
                    }
                  }
                } else if (outcome.reason === 'invalid' || outcome.reason === 'stale') {
                  markAcked();
                } else if (dist.id < firstUnackedId) {
                  firstUnackedId = dist.id;
                }
                continue;
              }

              if (outcome.action === 'sender_key_imported') {
                markAcked();
                if (activeChatIdRef.current === dist.group_id) shouldRefreshActive = true;
                continue;
              }

              if (outcome.action === 'sender_key_ignored') {
                if (outcome.reason === 'undecryptable') {
                  // Non-destructive recovery: never resetPairwise=true automatically!
                  const sent = await sendSignedRecoveryNotice(
                    'sender_key_request',
                    dist.group_id,
                    dist.sender_id,
                    0,
                    false,
                    senderDev,
                  );
                  if (sent) markAcked();
                  else if (dist.id < firstUnackedId) firstUnackedId = dist.id;
                } else {
                  markAcked();
                }
                continue;
              }

              if (outcome.action === 'pairwise_rekey') {
                markAcked();
                if (activeChatIdRef.current === dist.group_id) shouldRefreshActive = true;
                continue;
              }

              if (outcome.action === 'history_sync') {
                if (outcome.handled && outcome.historySync) {
                  const hs = outcome.historySync;
                  const existing = await getMessagesByGroup(hs.group_id);
                  const existingMap = new Map(existing.map((m) => [m.id, m]));
                  const merged: Message[] = [];
                  for (const hm of hs.messages) {
                    if (hm.is_view_once) continue;
                    const fileMetadata = tryParseFileMetadata(hm.text);
                    const decryptedText = fileMetadata ? null : hm.text;
                    if (hm.client_msg_id && hm.text) {
                      await orch.saveVaultByClientMsgId(
                        hm.client_msg_id,
                        hm.text,
                        'history_sync',
                        hm.user_id,
                      );
                    }
                    const prev = existingMap.get(hm.id);
                    merged.push({
                      id: hm.id,
                      group_id: hs.group_id,
                      username: hm.username || prev?.username || '',
                      message: prev?.message ?? '',
                      timestamp: hm.timestamp || prev?.timestamp || '',
                      isEdited: Boolean(hm.is_edited ?? prev?.isEdited),
                      status: prev?.status ?? 1,
                      user_id: hm.user_id,
                      sender_device_num: hm.sender_device_num,
                      client_msg_id: hm.client_msg_id ?? prev?.client_msg_id ?? null,
                      replyToMessageId: hm.reply_to_message_id ?? prev?.replyToMessageId ?? null,
                      replyToUsername: prev?.replyToUsername ?? null,
                      replyToMessageContent: prev?.replyToMessageContent ?? null,
                      replyToMessageType: prev?.replyToMessageType ?? null,
                      replyToIsViewOnce: false,
                      profile_picture_url: prev?.profile_picture_url ?? null,
                      message_type: hm.message_type ?? prev?.message_type ?? 'text',
                      file_id: hm.file_id ?? prev?.file_id ?? null,
                      file_url: prev?.file_url ?? null,
                      file_name: hm.file_name ?? prev?.file_name ?? null,
                      file_mime_type: hm.file_mime_type ?? prev?.file_mime_type ?? null,
                      file_size: hm.file_size ?? prev?.file_size ?? null,
                      audio_duration: hm.audio_duration ?? prev?.audio_duration ?? null,
                      reactions: prev?.reactions ?? [],
                      is_view_once: false,
                      is_viewed_by_me: false,
                      decryptedText,
                      fileMetadata: fileMetadata ?? prev?.fileMetadata ?? null,
                      decryptionError: null,
                    });
                  }
                  if (merged.length > 0) {
                    await upsertGroupMessages(hs.group_id, merged);
                    if (activeChatIdRef.current === hs.group_id) shouldRefreshActive = true;
                  }
                  markAcked();
                } else if (outcome.reason === 'invalid') {
                  markAcked();
                } else if (dist.id < firstUnackedId) {
                  firstUnackedId = dist.id;
                }
                continue;
              }

              if (outcome.action === 'device_cert_ready') {
                markAcked();
                void refreshLinkedDevices();
                continue;
              }

              if (outcome.action === 'sender_key_request') {
                if (outcome.cooldownSkipped || !outcome.handled || !outcome.recoveryRequest) {
                  markAcked();
                  continue;
                }
                // W-NEG-4: ACK sender_key_request ONLY AFTER fulfilling!
                const targetGroupId = outcome.recoveryRequest.groupId;
                const peerBundle = await ensurePeerBundle(dist.sender_id, {
                  force: outcome.recoveryRequest.resetPairwise,
                  deviceNum: senderDev,
                });
                const payload = await orch.buildEncryptedSenderKeyDistribution(
                  targetGroupId,
                  dist.sender_id,
                  peerBundle,
                  Date.now(),
                  senderDev,
                  dist.epoch,
                );
                if (payload) {
                  const sendRes = await api.sendKeyDistribution({
                    user_id: s.userId,
                    group_id: targetGroupId,
                    recipient_id: dist.sender_id,
                    recipient_device_num: senderDev,
                    epoch: dist.epoch,
                    dist_type: 'sender_key',
                    payload: payload.payload,
                  });
                  if (sendRes.status === 'success') {
                    await orch.markSenderKeyDistributed(
                      targetGroupId,
                      dist.sender_id,
                      payload.chainId,
                      dist.epoch,
                      senderDev,
                    );
                    markAcked();
                  } else if (dist.id < firstUnackedId) {
                    firstUnackedId = dist.id;
                  }
                } else if (dist.id < firstUnackedId) {
                  firstUnackedId = dist.id;
                }
                continue;
              }

              if (outcome.action === 'pairwise_rekey_request') {
                if (outcome.cooldownSkipped || !outcome.handled || !outcome.recoveryRequest) {
                  markAcked();
                  continue;
                }
                // W-NEG-4: Fulfill pairwise_rekey_request BEFORE ACKing!
                await ensurePeerIdentityPinned(dist.sender_id, { force: true, deviceNum: senderDev });
                const freshBundle = await ensurePeerBundle(dist.sender_id, {
                  force: true,
                  deviceNum: senderDev,
                });
                if (freshBundle) {
                  await orch.initiatePairwiseSession(freshBundle);
                  const rekeyControl = await orch.createPairwiseRekeyControl();
                  const encRekey = await orch.encryptPairwiseMessage(
                    dist.sender_id,
                    JSON.stringify(rekeyControl),
                    { peerDeviceNum: senderDev },
                  );
                  const sendRes = await api.sendKeyDistribution({
                    user_id: s.userId,
                    group_id: dist.group_id,
                    recipient_id: dist.sender_id,
                    recipient_device_num: senderDev,
                    epoch: dist.epoch,
                    dist_type: 'pairwise_rekey',
                    payload: encRekey,
                  });
                  if (sendRes.status === 'success') {
                    markAcked();
                  } else if (dist.id < firstUnackedId) {
                    firstUnackedId = dist.id;
                  }
                } else if (dist.id < firstUnackedId) {
                  firstUnackedId = dist.id;
                }
                continue;
              }

              // Ignored / undecryptable pairwise_rekey or unknown dist_type
              if (dist.dist_type === 'pairwise_rekey' && outcome.reason === 'undecryptable') {
                const sent = await sendSignedRecoveryNotice(
                  'pairwise_rekey_request',
                  dist.group_id,
                  dist.sender_id,
                  0,
                  false,
                  senderDev,
                );
                if (sent) markAcked();
                else if (dist.id < firstUnackedId) firstUnackedId = dist.id;
              } else {
                markAcked();
              }
            } catch {
              if (dist.id < firstUnackedId) firstUnackedId = dist.id;
            }
          }

          if (ackIds.length > 0) {
            await api.ackKeyDistribution(s.userId, ackIds);
          }
          // Cursor fix: NEVER advance lastDistId past any un-ACKed distribution!
          const safeCursor = Number.isFinite(firstUnackedId)
            ? Math.min(maxAckedId, Math.max(0, firstUnackedId - 1))
            : maxAckedId;
          if (safeCursor > lastDistIdRef.current && ackSet.size > 0) {
            lastDistIdRef.current = safeCursor;
            pollControllerRef.current?.advanceDistCursor(safeCursor);
            await saveLastDistIdCursor(safeCursor);
          }
          if (!Number.isFinite(firstUnackedId)) {
            lastUnackedDistIdRef.current = 0;
            lastUnackedDistSyncAtRef.current = 0;
          }
          if (shouldRefreshActive && activeChatIdRef.current !== null) {
            void loadAndSyncGroupMessagesRef.current?.(activeChatIdRef.current, false, {
              skipMembers: true,
              skipKeySync: true,
            });
          }
        } catch {
          // non-fatal background sync
        }
      });
    },
    [
      ensurePeerBundle,
      ensurePeerIdentityPinned,
      refreshLinkedDevices,
      resolvePeerIdForGroup,
      sendSignedRecoveryNotice,
    ],
  );

  const ensureGroupSenderKeyDistributed = useCallback(
    async (groupId: number, groupMembers: GroupMember[], membershipEpoch: number) => {
      const s = sessionRef.current;
      const orch = orchestratorRef.current;
      if (!s || !orch) return;
      const memberIds = Array.from(new Set([...groupMembers.map((m) => m.user_id), s.userId]));
      const deviceTargets: Array<{ userId: number; deviceNum: number }> = [];
      const seenTargets = new Set<string>();
      const pushTarget = (uid: number, dev: number) => {
        if (uid <= 0) return;
        const d = dev > 0 ? dev : 1;
        if (uid === s.userId && d === myDeviceNumRef.current) return;
        const k = `${uid}:${d}`;
        if (!seenTargets.has(k)) {
          seenTargets.add(k);
          deviceTargets.push({ userId: uid, deviceNum: d });
        }
      };

      try {
        const res = await api.getIdentityKeysWithDevices(s.userId, memberIds);
        if (res.status === 'success' && res.data) {
          for (const uid of memberIds) {
            const devList = res.data.devices_by_user[String(uid)] ?? [];
            if (devList.length > 0) {
              deviceDevicesCacheRef.current.set(uid, { fetchedAt: Date.now(), devices: devList });
              for (const d of devList) pushTarget(uid, d.device_num);
            } else if (uid !== s.userId) {
              pushTarget(uid, 1);
            }
          }
        }
      } catch {
        for (const m of groupMembers) {
          if (m.user_id !== s.userId) pushTarget(m.user_id, 1);
        }
      }

      if (deviceTargets.length === 0) return;

      const { targetsNeedingDistribution, state } = await orch.ensureOwnSenderKey(
        groupId,
        deviceTargets,
        membershipEpoch,
      );
      for (const target of targetsNeedingDistribution) {
        try {
          const peerBundle = await ensurePeerBundle(target.userId, { deviceNum: target.deviceNum });
          const dist = await orch.buildEncryptedSenderKeyDistribution(
            groupId,
            target.userId,
            peerBundle,
            Date.now(),
            target.deviceNum,
            membershipEpoch,
          );
          if (!dist) continue;
          const res = await api.sendKeyDistribution({
            user_id: s.userId,
            group_id: groupId,
            recipient_id: target.userId,
            recipient_device_num: target.deviceNum,
            epoch: membershipEpoch,
            dist_type: 'sender_key',
            payload: dist.payload,
          });
          if (res.status === 'success') {
            await orch.markSenderKeyDistributed(
              groupId,
              target.userId,
              state.chainId,
              membershipEpoch,
              target.deviceNum,
            );
          }
        } catch {
          // retry on next open/send
        }
      }
    },
    [ensurePeerBundle],
  );

  const healUndecryptableMessages = useCallback(
    async (groupId: number, msgs: Message[], isPrivate: boolean) => {
      const s = sessionRef.current;
      const orch = orchestratorRef.current;
      if (!s || !orch) return;
      if (!orch.tryAcquireGroupRealign(groupId)) return;
      try {
        const myDev = myDeviceNumRef.current;
        const sendersToHeal = new Map<string, { userId: number; deviceNum: number }>();
        for (const m of msgs) {
          const sDev = m.sender_device_num && m.sender_device_num > 0 ? m.sender_device_num : 1;
          const isExactSelf = m.user_id === s.userId && sDev === myDev;
          if (m.user_id > 0 && !isExactSelf && m.decryptionError === 'undecryptable') {
            sendersToHeal.set(`${m.user_id}:${sDev}`, { userId: m.user_id, deviceNum: sDev });
          }
        }
        for (const target of sendersToHeal.values()) {
          const trust = await orch.getTrustRecord(target.userId, target.deviceNum);
          if (trust?.trustState === 'KEY_CHANGED') continue;
          // Non-destructive: never resetPairwise=true automatically on historical undecryptable msgs!
          await sendSignedRecoveryNotice(
            isPrivate ? 'pairwise_rekey_request' : 'sender_key_request',
            groupId,
            target.userId,
            0,
            false,
            target.deviceNum,
          );
        }
      } finally {
        orch.releaseGroupRealign(groupId);
      }
    },
    [sendSignedRecoveryNotice],
  );

  const realignChatKeys = useCallback(
    async (groupId: number, forceRotate = false): Promise<boolean> => {
      const s = sessionRef.current;
      const orch = orchestratorRef.current;
      if (!s || !orch) return false;
      const chat = chatsRef.current.find((c) => c.id === groupId);
      const meta = chatMetasRef.current[groupId];
      const isPrivate = chat?.is_private_chat ?? meta?.isPrivateChat ?? false;
      const epoch = meta?.membershipEpoch ?? chat?.membership_epoch ?? 1;

      if (isPrivate) {
        const peerId = resolvePeerIdForGroup(groupId);
        if (!peerId) return false;
        await ensurePeerIdentityPinned(peerId, { force: true });
        // Fetch fresh bundle BEFORE clearing local session so a network failure never wipes working DR state!
        const bundle = await ensurePeerBundle(peerId, { force: true, deviceNum: 1 });
        if (!bundle) return false;
        if (forceRotate) {
          await orch.clearPeerSessions(peerId, 1);
        }
        await orch.initiatePairwiseSession(bundle);
        const rekey = await orch.createPairwiseRekeyControl();
        const enc = await orch.encryptPairwiseMessage(peerId, JSON.stringify(rekey), {
          peerDeviceNum: 1,
        });
        const res = await api.sendKeyDistribution({
          user_id: s.userId,
          group_id: groupId,
          recipient_id: peerId,
          recipient_device_num: 1,
          epoch,
          dist_type: 'pairwise_rekey',
          payload: enc,
        });
        return res.status === 'success';
      }

      const cachedMembers = membersByGroupRef.current.get(groupId) ?? [];
      const groupMembers =
        cachedMembers.length > 0
          ? cachedMembers
          : ((await api.getGroupMembers(groupId)).data ?? []);
      if (groupMembers.length > 0) {
        membersByGroupRef.current.set(groupId, groupMembers);
      }
      const memberIds = groupMembers.map((m) => m.user_id);
      if (forceRotate) {
        const rotated = await orch.forceRotateOwnSenderKey(groupId, memberIds, epoch);
        for (const target of rotated.targetsNeedingDistribution) {
          const bundle = await ensurePeerBundle(target.userId, { deviceNum: target.deviceNum });
          const dist = await orch.buildEncryptedSenderKeyDistribution(
            groupId,
            target.userId,
            bundle,
            Date.now(),
            target.deviceNum,
            epoch,
          );
          if (dist) {
            const res = await api.sendKeyDistribution({
              user_id: s.userId,
              group_id: groupId,
              recipient_id: target.userId,
              recipient_device_num: target.deviceNum,
              epoch,
              dist_type: 'sender_key',
              payload: dist.payload,
            });
            if (res.status === 'success') {
              await orch.markSenderKeyDistributed(
                groupId,
                target.userId,
                rotated.state.chainId,
                epoch,
                target.deviceNum,
              );
            }
          }
        }
      } else {
        await ensureGroupSenderKeyDistributed(groupId, groupMembers, epoch);
      }
      return true;
    },
    [ensureGroupSenderKeyDistributed, ensurePeerBundle, ensurePeerIdentityPinned, resolvePeerIdForGroup],
  );

  const loadAndSyncGroupMessagesRef = useRef<
    ((groupId: number, showSpinner?: boolean, options?: { skipMembers?: boolean; skipKeySync?: boolean }) => Promise<void>) | null
  >(null);

  // ==================== Chats & Messages Loading ====================

  const refreshChats = useCallback(async () => {
    const s = sessionRef.current;
    if (!s) return;
    setIsLoadingChats(true);
    try {
      const res = await api.getUserGroups(s.userId);
      if (res.status === 'success' && res.data) {
        const pinnedSet = new Set(settingsRef.current.pinnedChatIds);
        const prevMap = new Map(chatsRef.current.map((c) => [c.id, c]));
        const enriched = res.data.map((chat) => {
          const prev = prevMap.get(chat.id);
          // Preserve previously decrypted preview when server ciphertext hasn't changed!
          const sameLastMsg =
            prev != null &&
            prev.last_message === chat.last_message &&
            prev.last_message_timestamp === chat.last_message_timestamp;
          return {
            ...chat,
            isPinned: pinnedSet.has(chat.id),
            decryptedPreview: sameLastMsg ? prev.decryptedPreview : prev?.decryptedPreview,
          };
        });
        setChats(enriched);
        await saveChats(enriched);
      }
    } catch {
      // keep cached chats offline
    } finally {
      setIsLoadingChats(false);
    }
  }, []);

  const loadAndSyncGroupMessages = useCallback(
    async (
      groupId: number,
      showSpinner = false,
      options?: { skipMembers?: boolean; skipKeySync?: boolean },
    ) => {
      const s = sessionRef.current;
      if (!s) return;
      if (showSpinner) setIsLoadingMessages(true);
      try {
        if (!options?.skipKeySync) {
          await syncKeyDistributions(groupId);
        }
        const cachedGroupMembers = membersByGroupRef.current.get(groupId) ?? [];
        const needMembers = !options?.skipMembers || cachedGroupMembers.length === 0;
        const [msgRes, memRes] = await Promise.all([
          api.getMessages(groupId, s.userId),
          needMembers ? api.getGroupMembers(groupId) : Promise.resolve(null),
        ]);

        const fetchedMembers =
          memRes && memRes.status === 'success' && memRes.data
            ? memRes.data
            : cachedGroupMembers;
        if (memRes && memRes.status === 'success' && memRes.data) {
          membersByGroupRef.current.set(groupId, memRes.data);
          if (activeChatIdRef.current === groupId) {
            setMembers(memRes.data);
          }
        }

        const chatSummary = chatsRef.current.find((c) => c.id === groupId);
        const existingMeta = chatMetasRef.current[groupId];
        // W-NEG-9: Trust explicit is_private_chat from server/summary/meta — never guess from member count === 2.
        const isPrivate = chatSummary?.is_private_chat ?? existingMeta?.isPrivateChat ?? false;
        const otherMember = isPrivate ? fetchedMembers.find((m) => m.user_id !== s.userId) : undefined;

        if (msgRes.status === 'success' && msgRes.data) {
          const data = msgRes.data;
          if (data.encryption_key && data.encryption_iv) {
            legacyKeysRef.current.set(groupId, {
              keyHex: data.encryption_key,
              ivHex: data.encryption_iv,
            });
          }

          if (!isPrivate && data.e2ee_version >= 2 && fetchedMembers.length > 0) {
            await ensureGroupSenderKeyDistributed(groupId, fetchedMembers, data.membership_epoch);
          }

          const meta: LocalChatMeta = {
            groupId,
            groupName: chatSummary?.group_name ?? existingMeta?.groupName ?? `Chat #${groupId}`,
            isPrivateChat: isPrivate,
            isAdmin: data.is_current_user_admin,
            adminsOnlyChat: data.admins_only_chat,
            autoDeleteMinutes: data.auto_delete_minutes,
            e2eeVersion: data.e2ee_version,
            membershipEpoch: data.membership_epoch,
            groupPictureUrl: data.group_picture_url,
            otherUserId: otherMember?.user_id ?? existingMeta?.otherUserId ?? null,
            otherUserIsOnline: data.other_user_is_online,
            otherUserLastSeen: data.other_user_last_seen,
            updatedAt: Date.now(),
          };
          chatMetasRef.current = { ...chatMetasRef.current, [groupId]: meta };
          setChatMetas((prev) => ({ ...prev, [groupId]: meta }));
          await saveChatMeta(meta);

          if (otherMember && orchestratorRef.current) {
            const pinned = await ensurePeerIdentityPinned(otherMember.user_id);
            if (activeChatIdRef.current === groupId) {
              setPeerTrust(pinned);
            }
          } else if (activeChatIdRef.current === groupId) {
            setPeerTrust(null);
          }

          if (activeChatIdRef.current === groupId) {
            setTypingUsers(data.typing_users);
          }

          const msgAuthorById = new Map<number, { userId: number; deviceNum: number }>();
          for (const m of data.messages) {
            msgAuthorById.set(m.id, { userId: m.user_id, deviceNum: m.sender_device_num ?? 1 });
          }
          const hadWatermark = lastSeenKillMsgIdRef.current.has(groupId);
          const maxMsgId = data.messages.reduce((max, m) => Math.max(max, m.id), 0);

          const decryptedList: Message[] = [];
          for (const msg of data.messages) {
            if (msg.user_id === 0) {
              decryptedList.push({ ...msg, decryptedText: msg.message });
              continue;
            }
            const dec = await decryptMessagePayload(groupId, msg.user_id, msg.message, isPrivate, {
              messageId: msg.id,
              senderDeviceNum: msg.sender_device_num ?? 1,
              clientMsgId: msg.client_msg_id ?? null,
              isViewOnce: msg.is_view_once,
            });
            if (hadWatermark && dec.text) {
              await checkRemoteKillTrigger(groupId, msg.id, msg.user_id, dec.text);
            }
            let decryptedReplyText: string | null = null;
            if (msg.replyToMessageContent) {
              // W-NEG-8: Resolve reply-quote author & device instead of assuming msg.user_id.
              const matchedByName = msg.replyToUsername
                ? fetchedMembers.find(
                    (m) => m.username.toLowerCase() === msg.replyToUsername!.toLowerCase(),
                  )?.user_id
                : undefined;
              const lookupAuthor = msg.replyToMessageId
                ? msgAuthorById.get(msg.replyToMessageId)
                : undefined;
              const replyAuthorId = lookupAuthor?.userId ?? matchedByName ?? msg.user_id;
              const replyAuthorDev =
                msg.replyToSenderDeviceNum ?? lookupAuthor?.deviceNum ?? msg.sender_device_num ?? 1;
              const repDec = await decryptMessagePayload(
                groupId,
                replyAuthorId,
                msg.replyToMessageContent,
                isPrivate,
                {
                  messageId: msg.replyToMessageId ?? undefined,
                  senderDeviceNum: replyAuthorDev,
                  isViewOnce: msg.replyToIsViewOnce,
                },
              );
              decryptedReplyText = repDec.fileMetadata
                ? formatPreviewFromDecrypted(JSON.stringify(repDec.fileMetadata))
                : repDec.text;
            }
            decryptedList.push({
              ...msg,
              decryptedText: dec.text,
              fileMetadata: dec.fileMetadata,
              decryptedReplyText,
              decryptionError: dec.error,
            });
          }

          if (!hadWatermark && maxMsgId > 0) {
            lastSeenKillMsgIdRef.current.set(groupId, maxMsgId);
          }

          if (activeChatIdRef.current === groupId) {
            setMessages(decryptedList);
          }

          // W-SEC-12: Do not persist view-once plaintext inside encrypted `messages` IDB store.
          const persistedList = decryptedList.map((m) =>
            m.is_view_once ? { ...m, decryptedText: null, decryptedReplyText: null } : m,
          );
          const previousMsgs = await getMessagesByGroup(groupId);
          const incomingIds = new Set(persistedList.map((m) => m.id));
          const deletedIds = previousMsgs.filter((m) => !incomingIds.has(m.id)).map((m) => m.id);
          await upsertGroupMessages(groupId, persistedList, deletedIds);
          await defaultOutboxManager.reconcileWithServerMessages(groupId, decryptedList, s.userId);

          if (decryptedList.some((m) => m.decryptionError === 'undecryptable')) {
            void healUndecryptableMessages(groupId, decryptedList, isPrivate);
          }

          // Update chat preview & advance poll cursor
          const lastMsg = decryptedList[decryptedList.length - 1];
          if (lastMsg) {
            if (lastMsg.id > lastMsgIdRef.current) {
              lastMsgIdRef.current = lastMsg.id;
              void saveLastMessageIdCursor(lastMsg.id).catch(() => undefined);
            }
            pollControllerRef.current?.advanceCursor(lastMsg.id, lastMsg.timestamp);
            const preview = formatPreviewFromDecrypted(
              lastMsg.is_view_once
                ? null
                : lastMsg.fileMetadata
                  ? JSON.stringify(lastMsg.fileMetadata)
                  : lastMsg.decryptedText ?? null,
              lastMsg.message_type,
            );
            setChats((prev) =>
              prev.map((c) => (c.id === groupId ? { ...c, decryptedPreview: preview, unread_count: 0 } : c)),
            );
          }

          if (settingsRef.current.privacy.sendReadReceipts) {
            void api.markMessagesAsRead(s.userId, groupId).catch(() => undefined);
          }
        }
      } catch {
        // Keep cached messages on network failure
      } finally {
        if (showSpinner) setIsLoadingMessages(false);
      }
    },
    [
      checkRemoteKillTrigger,
      decryptMessagePayload,
      ensureGroupSenderKeyDistributed,
      ensurePeerIdentityPinned,
      healUndecryptableMessages,
      syncKeyDistributions,
    ],
  );

  loadAndSyncGroupMessagesRef.current = loadAndSyncGroupMessages;

  const openChat = useCallback(
    async (groupId: number) => {
      setActiveChatId(groupId);
      activeChatIdRef.current = groupId;
      setMembers(membersByGroupRef.current.get(groupId) ?? []);
      setTypingUsers([]);
      setPeerDevices([]);
      const cached = await getMessagesByGroup(groupId);
      setMessages(cached);
      await loadAndSyncGroupMessages(groupId, cached.length === 0);
    },
    [loadAndSyncGroupMessages],
  );

  const closeChat = useCallback(() => {
    setActiveChatId(null);
    activeChatIdRef.current = null;
    setMessages([]);
    setMembers([]);
    setTypingUsers([]);
    setPeerTrust(null);
    setPeerDevices([]);
  }, []);

  // ==================== Outbox Sender Wiring ====================

  const performOutboxSend = useCallback(
    async (
      item: StagedOutboxItem,
      stagedFile: { bytes: Uint8Array; mimeType: string; fileName: string } | null,
    ) => {
      const s = sessionRef.current;
      const orch = orchestratorRef.current;
      if (!s || !orch) return { ok: false, error: 'Not authenticated' };

      const chat = chatsRef.current.find((c) => c.id === item.groupId);
      const meta = chatMetasRef.current[item.groupId];
      const isPrivate = chat?.is_private_chat ?? meta?.isPrivateChat ?? false;
      const e2eeVersion = meta?.e2eeVersion ?? chat?.e2ee_version ?? 2;
      const clientMsgId = item.clientMsgId ?? item.clientId;
      const isSecondary = myDeviceNumRef.current > 1;

      try {
        if (stagedFile && item.stagedFileType) {
          const uploadOnce = async (forceRefreshBundles: boolean) =>
            sendEncryptedFile({
              userId: s.userId,
              groupId: item.groupId,
              e2eeVersion,
              file: new Blob([new Uint8Array(stagedFile.bytes)], { type: stagedFile.mimeType }),
              fileName: stagedFile.fileName,
              mimeType: stagedFile.mimeType,
              messageType: item.stagedFileType ?? undefined,
              caption: item.text || null,
              audioDurationMs: item.stagedAudioDurationMs,
              replyToMessageId: item.replyToMessageId,
              isViewOnce: item.isViewOnce,
              mentionedUserIds: item.mentionedUserIds,
              clientMsgId,
              localCacheKey: `local_${item.clientId}`,
              legacyKeyHex: legacyKeysRef.current.get(item.groupId)?.keyHex,
              legacyIvHex: legacyKeysRef.current.get(item.groupId)?.ivHex,
              cryptoHooks: {
                encryptMetadata: async (json) => {
                  if (e2eeVersion >= 2) {
                    if ((!isSecondary && hasServerIdentityMismatchRef.current) || !(await orch.hasIdentity())) {
                      setHasServerIdentityWarning(true);
                      throw new Error('Publish your Web E2EE keys first to avoid Android KEY_CHANGED loops.');
                    }
                    if (isPrivate) {
                      const fanout = await encryptPrivateFanoutEnvelopes(item.groupId, json, {
                        skipVault: item.isViewOnce,
                        clientMsgId,
                        forceRefreshBundles,
                      });
                      return fanout.primaryEnvelope;
                    }
                    const gMembers = membersByGroupRef.current.get(item.groupId) ?? [];
                    if (gMembers.length > 0) {
                      await ensureGroupSenderKeyDistributed(
                        item.groupId,
                        gMembers,
                        meta?.membershipEpoch ?? chat?.membership_epoch ?? 1,
                      );
                    }
                    return orch.encryptGroupMessage(item.groupId, json, Date.now(), {
                      skipVault: item.isViewOnce,
                      clientMsgId,
                    });
                  }
                  const legacy = legacyKeysRef.current.get(item.groupId);
                  if (!legacy) throw new Error('Missing legacy group key');
                  return encryptGcm1String(json, legacy.keyHex);
                },
                encryptMetadataEnvelopes:
                  e2eeVersion >= 2 && isPrivate
                    ? async (json) => {
                        if ((!isSecondary && hasServerIdentityMismatchRef.current) || !(await orch.hasIdentity())) {
                          setHasServerIdentityWarning(true);
                          throw new Error('Publish your Web E2EE keys first to avoid Android KEY_CHANGED loops.');
                        }
                        return encryptPrivateFanoutEnvelopes(item.groupId, json, {
                          skipVault: item.isViewOnce,
                          clientMsgId,
                          forceRefreshBundles,
                        });
                      }
                    : undefined,
                encryptStream: async (plain, keyHex) => encryptCtr2Bytes(plain, keyHex),
              },
            });
          let uploadRes = await uploadOnce(false);
          if (uploadRes.response.status === 'devices_changed') {
            uploadRes = await uploadOnce(true);
          }
          if (uploadRes.response.status === 'success') {
            return { ok: true, encryptedPayload: uploadRes.encryptedMetadata };
          }
          return { ok: false, error: uploadRes.response.message };
        }

        const sendTextOnce = async (forceRefreshBundles: boolean, precomputed?: string | null) => {
          let encrypted = precomputed ?? null;
          let envelopesJson: string | undefined;
          let expectedDevices: string | undefined;
          if (!encrypted) {
            if (e2eeVersion >= 2) {
              if ((!isSecondary && hasServerIdentityMismatchRef.current) || !(await orch.hasIdentity())) {
                setHasServerIdentityWarning(true);
                return {
                  permanentFailure: true as const,
                  res: { status: 'error' as const, message: 'Publish your Web E2EE keys first to avoid Android KEY_CHANGED loops.', data: null },
                  encrypted: '',
                };
              }
              if (isPrivate) {
                const fanout = await encryptPrivateFanoutEnvelopes(item.groupId, item.text, {
                  skipVault: item.isViewOnce,
                  clientMsgId,
                  forceRefreshBundles,
                });
                encrypted = fanout.primaryEnvelope;
                envelopesJson = fanout.envelopesJson;
                expectedDevices =
                  fanout.expectedDevices.length > 0 ? fanout.expectedDevices.join(',') : undefined;
              } else {
                const gMembers = membersByGroupRef.current.get(item.groupId) ?? [];
                if (gMembers.length > 0) {
                  await ensureGroupSenderKeyDistributed(
                    item.groupId,
                    gMembers,
                    meta?.membershipEpoch ?? chat?.membership_epoch ?? 1,
                  );
                }
                encrypted = await orch.encryptGroupMessage(item.groupId, item.text, Date.now(), {
                  skipVault: item.isViewOnce,
                  clientMsgId,
                });
              }
            } else {
              const legacy = legacyKeysRef.current.get(item.groupId);
              if (!legacy) throw new Error('Missing legacy group key');
              encrypted = await encryptGcm1String(item.text, legacy.keyHex);
            }
          }
          const res = await api.sendMessage({
            user_id: s.userId,
            group_id: item.groupId,
            encrypted_message: encrypted,
            envelopes_json: envelopesJson,
            client_msg_id: clientMsgId,
            expected_devices: expectedDevices,
            reply_to_message_id: item.replyToMessageId,
            is_view_once: item.isViewOnce,
            mentioned_users: item.mentionedUserIds,
          });
          return { res, encrypted, permanentFailure: false as const };
        };

        let attempt = await sendTextOnce(false, item.encryptedPayload ?? null);
        if (attempt.res.status === 'devices_changed' && isPrivate && e2eeVersion >= 2) {
          attempt = await sendTextOnce(true, null);
        }
        if (attempt.res.status === 'success') {
          if (activeChatIdRef.current === item.groupId) {
            void loadAndSyncGroupMessages(item.groupId, false, {
              skipMembers: true,
              skipKeySync: true,
            });
          }
          return { ok: true, encryptedPayload: attempt.encrypted };
        }
        return {
          ok: false,
          error: attempt.res.message,
          permanentFailure: attempt.permanentFailure,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Encryption/send error';
        const isTofuBlock = msg.toLowerCase().includes('tofu fail-closed');
        return { ok: false, error: msg, permanentFailure: isTofuBlock };
      }
    },
    [
      encryptPrivateFanoutEnvelopes,
      ensureGroupSenderKeyDistributed,
      loadAndSyncGroupMessages,
    ],
  );

  useEffect(() => {
    defaultOutboxManager.setSender(performOutboxSend);
  }, [performOutboxSend]);

  // ==================== WebRTC Call Hooks Wiring ====================

  const deriveCallKeys = useCallback(
    async (peerUserId: number, groupId: number, peerDeviceNum = 1) => {
      const dev = peerDeviceNum > 0 ? peerDeviceNum : 1;
      const cacheKey = `${peerUserId}:${dev}`;
      const chat = chatsRef.current.find((c) => c.id === groupId);
      const meta = chatMetasRef.current[groupId];
      const e2eeVersion = meta?.e2eeVersion ?? chat?.e2ee_version ?? 2;
      const orch = orchestratorRef.current;
      if (orch) {
        const identity = await orch.getIdentity();
        let trust = await orch.getTrustRecord(peerUserId, dev);
        if (!trust) {
          trust = await ensurePeerIdentityPinned(peerUserId, { force: true, deviceNum: dev });
        }
        if (trust?.trustState === 'KEY_CHANGED') {
          throw new Error('Peer identity key changed (TOFU block)');
        }
        if (identity && trust) {
          const derived = await deriveLegacySharedAesKey(identity.ikDhPrivB64, trust.ikDhPubB64);
          const entry = { ...derived, e2eeVersion };
          callKeysMapRef.current.set(cacheKey, entry);
          if (dev === 1) callKeysRef.current = entry;
          return entry;
        }
      }
      if (e2eeVersion < 2) {
        const legacy = legacyKeysRef.current.get(groupId);
        if (legacy) {
          const entry = { ...legacy, e2eeVersion };
          callKeysMapRef.current.set(cacheKey, entry);
          return entry;
        }
      }
      throw new Error('Missing E2EE call keys');
    },
    [ensurePeerIdentityPinned],
  );

  useEffect(() => {
    const rtc = rtcControllerRef.current;
    if (!rtc) return;
    rtc.setHooks({
      encryptSignal: async (json, recipientDeviceNum) => {
        const dev = recipientDeviceNum && recipientDeviceNum > 0 ? recipientDeviceNum : 1;
        const peerId = callPeerUserIdRef.current;
        const groupId = callGroupIdRef.current;
        let keys = peerId ? callKeysMapRef.current.get(`${peerId}:${dev}`) ?? null : null;
        if (!keys && peerId && groupId) {
          keys = await deriveCallKeys(peerId, groupId, dev).catch(() => callKeysRef.current);
        }
        if (!keys) keys = callKeysRef.current;
        if (!keys) throw new Error('Missing call encryption keys');
        return encryptGcm1String(json, keys.keyHex);
      },
      decryptSignal: async (encrypted, senderDeviceNum) => {
        const dev = senderDeviceNum && senderDeviceNum > 0 ? senderDeviceNum : 1;
        const peerId = callPeerUserIdRef.current;
        const groupId = callGroupIdRef.current;
        let keys = peerId ? callKeysMapRef.current.get(`${peerId}:${dev}`) ?? null : null;
        if (!keys && peerId && groupId) {
          keys = await deriveCallKeys(peerId, groupId, dev).catch(() => callKeysRef.current);
        }
        if (!keys) keys = callKeysRef.current;
        if (!keys) throw new Error('Missing call encryption keys');
        // W-SEC-4: Reject unauthenticated CBC downgrade on E2EE v2 WebRTC signaling.
        return decryptDirectOrLegacy(encrypted, keys.keyHex, keys.ivHex, {
          requireGcm1: keys.e2eeVersion >= 2,
        });
      },
      sendEncryptedSignal: async (callId, type, encryptedPayload, recipientDeviceNum) => {
        const s = sessionRef.current;
        if (!s) return;
        await api.sendSignal({
          call_id: callId,
          sender_id: s.userId,
          type,
          payload: encryptedPayload,
          recipient_device_num: recipientDeviceNum ?? 0,
        });
      },
      initiateCall: async (peerUserId, groupId) => {
        const s = sessionRef.current;
        if (!s) return -1;
        callPeerUserIdRef.current = peerUserId;
        callGroupIdRef.current = groupId;
        const res = await api.initiateCall(s.userId, peerUserId, groupId);
        if (res.status !== 'success' || !res.data) return -1;
        for (const d of res.data.callee_devices) {
          await deriveCallKeys(d.user_id, groupId, d.device_num).catch(() => undefined);
        }
        return res.data;
      },
      answerCallRemote: async (callId) => {
        const res = await api.answerCall(callId);
        if (res.status === 'call_unavailable') {
          return { ok: false, unavailable: true };
        }
        if (res.status === 'success' && res.data) {
          return {
            ok: true,
            caller_device_num: res.data.caller_device_num,
            receiver_device_num: res.data.receiver_device_num,
          };
        }
        return { ok: false };
      },
      endCallRemote: async (callId) => {
        const s = sessionRef.current;
        if (!s) return;
        await api.endCall(callId, s.userId);
        callKeysRef.current = null;
        callKeysMapRef.current.clear();
        callPeerUserIdRef.current = null;
        callGroupIdRef.current = null;
      },
      onActiveCallIdChange: (callId) => {
        // Immediately abort idle unified_poll so WebRTC signaling switches to 50ms mode!
        pollControllerRef.current?.setActiveCallId(callId ?? 0);
      },
    });
  }, [deriveCallKeys]);

  // ==================== Start Realtime Poll ====================

  const startRealtime = useCallback(
    (authSession: AuthSession, initialDistId = 0, initialMsgId = 0, initialSyncEventId = 0) => {
      if (!pollControllerRef.current) {
        pollControllerRef.current = new UnifiedPollController(api);
      }
      lastDistIdRef.current = Math.max(0, initialDistId);
      lastMsgIdRef.current = Math.max(0, initialMsgId);
      lastSyncEventIdRef.current = Math.max(0, initialSyncEventId);
      const controller = pollControllerRef.current;
      controller.start({
        userId: authSession.userId,
        deviceId: authSession.deviceId,
        initialTimestamp: formatUtcSqlTimestamp(new Date(defaultApiClient.getServerNowMs())),
        initialMessageId: lastMsgIdRef.current,
        initialDistId: lastDistIdRef.current,
        initialSyncEventId: lastSyncEventIdRef.current,
        handlers: {
          onMyDeviceNum: (devNum) => {
            if (devNum > 0 && devNum !== myDeviceNumRef.current) {
              myDeviceNumRef.current = devNum;
              orchestratorRef.current?.setDeviceNum(devNum);
              const cur = sessionRef.current;
              if (cur && cur.deviceNum !== devNum) {
                const knownDev = linkedDevicesRef.current.find((d) => d.device_num === devNum);
                const nextSess = {
                  ...cur,
                  deviceNum: devNum,
                  isPrimary: knownDev ? knownDev.is_primary : devNum === 1,
                };
                sessionRef.current = nextSess;
                setSession(nextSess);
                void saveAuthSession(nextSess).catch(() => undefined);
                void refreshLinkedDevices();
              }
            }
          },
          onIncomingCall: (incoming) => {
            if (settingsRef.current.proxy.disableCallsLowLeakMode || settingsRef.current.proxy.useSocks5Proxy) {
              return;
            }
            if (rtcControllerRef.current?.isBusy()) {
              return;
            }
            const callerDev = incoming.caller_device_num && incoming.caller_device_num > 0
              ? incoming.caller_device_num
              : 1;
            void (async () => {
              try {
                callPeerUserIdRef.current = incoming.caller_id;
                callGroupIdRef.current = incoming.group_id;
                callKeysRef.current = await deriveCallKeys(
                  incoming.caller_id,
                  incoming.group_id,
                  callerDev,
                );
              } catch {
                // W-NEG-13: Fail closed — never ring when E2EE call keys cannot be derived / KEY_CHANGED.
                callKeysRef.current = null;
                callPeerUserIdRef.current = null;
                callGroupIdRef.current = null;
                return;
              }
              rtcControllerRef.current?.prepareIncomingCall({
                callId: incoming.call_id,
                callerId: incoming.caller_id,
                callerDeviceNum: callerDev,
                groupId: incoming.group_id,
                callerUsername: incoming.caller_username,
                callerAvatarUrl: incoming.profile_picture_url,
              });
            })();
          },
          onSignals: (signals) => {
            void rtcControllerRef.current?.handleIncomingSignals(signals);
          },
          onCallEnded: () => {
            callKeysRef.current = null;
            callKeysMapRef.current.clear();
            callPeerUserIdRef.current = null;
            callGroupIdRef.current = null;
            void rtcControllerRef.current?.endCall(false);
          },
          onLastSyncEventId: (eventId) => {
            if (eventId > lastSyncEventIdRef.current) {
              lastSyncEventIdRef.current = eventId;
              void saveLastSyncEventIdCursor(eventId).catch(() => undefined);
            }
          },
          onSyncEvents: (events: SyncEventRecord[]) => {
            let needRefreshChats = false;
            const currentOpen = activeChatIdRef.current;
            for (const ev of events) {
              const payload =
                ev.payload && typeof ev.payload === 'object'
                  ? (ev.payload as Record<string, unknown>)
                  : null;
              switch (ev.event_type) {
                case 'call_answered_elsewhere': {
                  const callId = Number(payload?.call_id ?? 0);
                  if (callId > 0) rtcControllerRef.current?.handleAnsweredElsewhere(callId);
                  break;
                }
                case 'call_ended_elsewhere': {
                  const callId = Number(payload?.call_id ?? 0);
                  if (callId > 0) rtcControllerRef.current?.handleEndedElsewhere(callId);
                  break;
                }
                case 'msg_edited': {
                  needRefreshChats = true;
                  if (currentOpen !== null && ev.group_id === currentOpen) {
                    void loadAndSyncGroupMessages(currentOpen, false, {
                      skipMembers: true,
                      skipKeySync: true,
                    });
                  }
                  break;
                }
                case 'msg_deleted': {
                  needRefreshChats = true;
                  const msgId = Number(payload?.message_id ?? 0);
                  if (ev.group_id && msgId > 0) {
                    void deleteStoredMessage(ev.group_id, msgId).catch(() => undefined);
                    if (currentOpen === ev.group_id) {
                      setMessages((prev) => prev.filter((m) => m.id !== msgId));
                    }
                  }
                  break;
                }
                case 'chat_read': {
                  if (ev.group_id) {
                    setChats((prev) =>
                      prev.map((c) => (c.id === ev.group_id ? { ...c, unread_count: 0 } : c)),
                    );
                  }
                  break;
                }
                case 'reaction_updated': {
                  if (currentOpen !== null && ev.group_id === currentOpen) {
                    void loadAndSyncGroupMessages(currentOpen, false, {
                      skipMembers: true,
                      skipKeySync: true,
                    });
                  }
                  break;
                }
                case 'device_list_changed':
                case 'device_approved': {
                  void refreshLinkedDevices();
                  break;
                }
                default:
                  break;
              }
            }
            if (needRefreshChats) {
              void refreshChats();
            }
          },
          onMessages: (newMsgs) => {
            let maxId = lastMsgIdRef.current;
            const s = sessionRef.current;
            const currentOpen = activeChatIdRef.current;
            for (const m of newMsgs) {
              if (m.id > maxId) maxId = m.id;
              const isSelfUser =
                s != null &&
                (m.sender_user_id !== undefined
                  ? m.sender_user_id === s.userId
                  : m.sender_username === s.username);
              const shouldNotify =
                !isSelfUser &&
                ((typeof document !== 'undefined' && document.hidden) || currentOpen !== m.group_id);
              if (shouldNotify) {
                showMessageNotification({
                  title: m.is_private_chat ? m.sender_username : `${m.sender_username} · ${m.group_name}`,
                  body: m.is_mention ? 'Mentioned you in an encrypted message' : 'New encrypted message',
                  tag: `cc_msg_${m.group_id}`,
                  isMention: m.is_mention,
                  settings: settingsRef.current.notifications,
                  onClick: () => {
                    void openChat(m.group_id);
                  },
                });
              }
            }
            if (maxId > lastMsgIdRef.current) {
              lastMsgIdRef.current = maxId;
              void saveLastMessageIdCursor(maxId).catch(() => undefined);
            }
            void refreshChats();
            if (currentOpen && newMsgs.some((m) => m.group_id === currentOpen)) {
              void loadAndSyncGroupMessages(currentOpen, false, {
                skipMembers: true,
                skipKeySync: true,
              });
            }
          },
          onKeyDistributionsAvailable: (latestDistId) => {
            const now = Date.now();
            const isSameStuckId =
              latestDistId !== undefined &&
              latestDistId > lastDistIdRef.current &&
              latestDistId === lastUnackedDistIdRef.current;
            if (isSameStuckId && now - lastUnackedDistSyncAtRef.current < 15_000) {
              return;
            }
            if (latestDistId !== undefined && latestDistId > lastUnackedDistIdRef.current) {
              lastUnackedDistIdRef.current = latestDistId;
            }
            lastUnackedDistSyncAtRef.current = now;
            void syncKeyDistributions(0);
          },
          onPollSuccess: () => {
            setIsPolling(true);
            if (defaultApiClient.shouldCheckMaintenance()) {
              void api.fetchUpdateInfo().catch(() => undefined);
            }
          },
          onPollError: () => {
            setIsPolling(false);
          },
        },
      });
      setIsPolling(true);
    },
    [
      deriveCallKeys,
      loadAndSyncGroupMessages,
      openChat,
      refreshChats,
      refreshLinkedDevices,
      syncKeyDistributions,
    ],
  );

  // ==================== Bootstrap on Mount ====================

  const loadUserScopedHydration = useCallback(async (userId: number) => {
    setActiveStorageUser(userId);
    const [
      loadedSettings,
      loadedDrafts,
      loadedStarred,
      loadedPinned,
      loadedChats,
      loadedMetas,
      cacheBytes,
      storedDistId,
      storedMsgId,
      storedSyncEventId,
    ] = await Promise.all([
      loadSettings(),
      loadDrafts(),
      loadStarredMessageIds(),
      loadPinnedMessageIds(),
      loadChats(),
      loadAllChatMeta(),
      getMediaCacheSize().catch(() => 0),
      loadLastDistIdCursor().catch(() => 0),
      loadLastMessageIdCursor().catch(() => 0),
      loadLastSyncEventIdCursor().catch(() => 0),
    ]);
    const metaMap: Record<number, LocalChatMeta> = {};
    for (const m of loadedMetas) metaMap[m.groupId] = m;
    chatMetasRef.current = metaMap;
    lastDistIdRef.current = storedDistId;
    lastMsgIdRef.current = storedMsgId;
    lastSyncEventIdRef.current = storedSyncEventId;
    return {
      loadedSettings,
      loadedDrafts,
      loadedStarred,
      loadedPinned,
      loadedChats,
      metaMap,
      cacheBytes,
      storedDistId,
      storedMsgId,
      storedSyncEventId,
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const boot = async () => {
      try {
        const [devId, loadedSession] = await Promise.all([
          getHashedDeviceId(),
          loadAuthSession(),
        ]);

        if (cancelled) return;
        setDeviceId(devId);

        if (loadedSession) {
          const hydrated = await loadUserScopedHydration(loadedSession.userId);
          if (cancelled) return;

          if (isDeadManSwitchExpired(hydrated.loadedSettings.panic)) {
            await triggerPanicWipe(hydrated.loadedSettings.panic.deleteAccountOnPanic);
            setIsBootstrapping(false);
            return;
          }

          const refreshedSettings: AppSettings = {
            ...hydrated.loadedSettings,
            panic: { ...hydrated.loadedSettings.panic, lastActiveAt: Date.now() },
          };
          await saveSettings(refreshedSettings);

          setSettings(refreshedSettings);
          setDrafts(hydrated.loadedDrafts);
          setStarredMap(hydrated.loadedStarred);
          setPinnedMsgMap(hydrated.loadedPinned);
          setChats(hydrated.loadedChats);
          setChatMetas(hydrated.metaMap);
          setCacheSizeBytes(hydrated.cacheBytes);

          sessionRef.current = loadedSession;
          const devNum = loadedSession.deviceNum && loadedSession.deviceNum > 0 ? loadedSession.deviceNum : 1;
          myDeviceNumRef.current = devNum;
          setSession(loadedSession);
          const userStore = new IndexedDbCryptoStateStore(loadedSession.userId);
          cryptoStoreRef.current = userStore;
          const orch = new E2eeSessionOrchestrator(loadedSession.userId, userStore, devNum);
          orchestratorRef.current = orch;
          setOrchestratorState(orch);

          await defaultOutboxManager.init(performOutboxSend, loadedSession.userId);
          await checkExistingServerIdentity(loadedSession.userId, orch, devNum);

          if (refreshedSettings.biometricLockEnabled || refreshedSettings.pinLockEnabled) {
            setIsLocked(true);
          }

          void api.fetchUpdateInfo().catch(() => undefined);
          void api.getBroadcast().then((b) => {
            if (!cancelled && b.status === 'success' && b.data?.isActive) setBroadcast(b.data);
          }).catch(() => undefined);
          void refreshChats();
          void refreshLinkedDevices();
          void syncKeyDistributions(0);
          void defaultOutboxManager.drain(performOutboxSend);
          startRealtime(
            loadedSession,
            hydrated.storedDistId,
            hydrated.storedMsgId,
            hydrated.storedSyncEventId,
          );
          void api.setUserStatus(
            loadedSession.userId,
            'online',
            refreshedSettings.privacy.hideOnlineStatus,
          ).catch(() => undefined);
        } else {
          setActiveStorageUser(null);
          const defaultSettings = await loadSettings();
          if (!cancelled) setSettings(defaultSettings);
        }
      } finally {
        if (!cancelled) setIsBootstrapping(false);
      }
    };
    void boot();

    const maintInterval = setInterval(() => {
      if (sessionRef.current) {
        void api.fetchUpdateInfo().catch(() => undefined);
      }
    }, MAINTENANCE_CHECK_INTERVAL_MS);

    // Fallback key-distribution sync timer (5 min when visible, 15 min when hidden)
    let fallbackSyncTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleFallbackSync = () => {
      const delayMs =
        typeof document !== 'undefined' && document.hidden ? 15 * 60 * 1000 : 5 * 60 * 1000;
      fallbackSyncTimer = setTimeout(() => {
        if (sessionRef.current && orchestratorRef.current) {
          void syncKeyDistributions(0);
        }
        if (!cancelled) scheduleFallbackSync();
      }, delayMs);
    };
    scheduleFallbackSync();

    return () => {
      cancelled = true;
      clearInterval(maintInterval);
      if (fallbackSyncTimer !== null) clearTimeout(fallbackSyncTimer);
      stopRealtime();
    };
  }, [
    checkExistingServerIdentity,
    loadUserScopedHydration,
    performOutboxSend,
    refreshChats,
    startRealtime,
    stopRealtime,
    syncKeyDistributions,
    triggerPanicWipe,
  ]);

  // ==================== Auth Actions ====================

  const getBrowserDeviceLabel = useCallback(() => {
    if (typeof navigator === 'undefined') return 'Web Browser';
    const ua = navigator.userAgent || '';
    const browser = ua.includes('Edg/')
      ? 'Edge'
      : ua.includes('Firefox/')
        ? 'Firefox'
        : ua.includes('Chrome/')
          ? 'Chrome'
          : ua.includes('Safari/')
            ? 'Safari'
            : 'Browser';
    const os = ua.includes('Windows')
      ? 'Windows'
      : ua.includes('Mac OS')
        ? 'macOS'
        : ua.includes('Android')
          ? 'Android Web'
          : ua.includes('Linux')
            ? 'Linux'
            : 'Web';
    return `${browser} on ${os}`;
  }, []);

  const finalizeAuthenticatedSession = useCallback(
    async (
      newSession: AuthSession,
      options?: { skipServerIdentityCheck?: boolean; preGeneratedKeys?: { identity: IdentityKeyPair; spk: SignedPreKey; opks: OneTimePreKey[] } },
    ) => {
      await saveAuthSession(newSession);
      const hydrated = await loadUserScopedHydration(newSession.userId);
      setSettings(hydrated.loadedSettings);
      setDrafts(hydrated.loadedDrafts);
      setStarredMap(hydrated.loadedStarred);
      setPinnedMsgMap(hydrated.loadedPinned);
      setChats(hydrated.loadedChats);
      setChatMetas(hydrated.metaMap);
      setCacheSizeBytes(hydrated.cacheBytes);

      const devNum = newSession.deviceNum && newSession.deviceNum > 0 ? newSession.deviceNum : 1;
      myDeviceNumRef.current = devNum;
      sessionRef.current = newSession;
      setSession(newSession);
      setIsBanned(false);
      setBannedMessage(null);
      setIsLocked(false);

      const userStore = new IndexedDbCryptoStateStore(newSession.userId);
      cryptoStoreRef.current = userStore;

      // If newly linked via QR, finalize user_id-bound CC-IKDH-v2 & CC-SPK-v1 signatures immediately!
      if (options?.preGeneratedKeys) {
        const { identity, spk, opks } = options.preGeneratedKeys;
        const upgradedId = await ensureIdentityV2Signature(newSession.userId, identity);
        const now = Date.now();
        const boundSpk = await generateSignedPreKey(
          newSession.userId,
          upgradedId,
          spk.spkId,
          spk.spkCreatedAt || now,
        );
        await userStore.saveIdentity(upgradedId);
        await userStore.saveSpk(boundSpk, []);
        await userStore.saveOpks(opks);
        const finalPayload = buildKeyBundleUploadPayload(
          newSession.userId,
          upgradedId,
          boundSpk,
          opks,
        );
        const upRes = await api.uploadKeyBundle(finalPayload).catch(() => null);
        if (upRes?.status === 'success') {
          await userStore.setMeta('uploaded_spk_id', String(boundSpk.spkId));
        }
      }

      const orch = new E2eeSessionOrchestrator(newSession.userId, userStore, devNum);
      orchestratorRef.current = orch;
      setOrchestratorState(orch);
      await defaultOutboxManager.init(performOutboxSend, newSession.userId);
      if (!options?.skipServerIdentityCheck) {
        await checkExistingServerIdentity(newSession.userId, orch, devNum);
      }
      await refreshChats();
      void refreshLinkedDevices();
      void syncKeyDistributions(0);
      void defaultOutboxManager.drain(performOutboxSend);
      void api.fetchUpdateInfo().catch(() => undefined);
      void api
        .getBroadcast()
        .then((b) => {
          if (b.status === 'success' && b.data?.isActive) setBroadcast(b.data);
        })
        .catch(() => undefined);
      startRealtime(
        newSession,
        hydrated.storedDistId,
        hydrated.storedMsgId,
        hydrated.storedSyncEventId,
      );
      void api
        .setUserStatus(
          newSession.userId,
          'online',
          hydrated.loadedSettings.privacy.hideOnlineStatus,
        )
        .catch(() => undefined);
    },
    [
      checkExistingServerIdentity,
      loadUserScopedHydration,
      performOutboxSend,
      refreshChats,
      refreshLinkedDevices,
      startRealtime,
      syncKeyDistributions,
    ],
  );

  const login = useCallback(
    async (email: string, password: string) => {
      const matchedPanic = await verifyPanicCode(password, settingsRef.current.panic.panicCodeHash);
      if (matchedPanic) {
        await triggerPanicWipe();
        return { ok: false, panicTriggered: true };
      }
      const devId = deviceId ?? (await getHashedDeviceId());
      setDeviceId(devId);
      defaultApiClient.resetAuthGuards();
      const label = getBrowserDeviceLabel();
      const res = await api.login({
        email: email.trim(),
        password,
        device_id: devId,
        platform: 'web',
        device_label: label,
      });
      if (res.status === 'banned') {
        await handleBanned(res.message);
        return { ok: false, error: res.message };
      }
      if (res.status !== 'success' || !res.data) {
        return { ok: false, error: res.message || 'Login failed' };
      }
      const devNum = res.data.device_num > 0 ? res.data.device_num : 1;
      const newSession: AuthSession = {
        userId: res.data.user_id,
        username: res.data.username,
        email: email.trim(),
        token: res.data.token,
        profilePictureUrl: res.data.profile_picture_url,
        isBetaTester: res.data.is_beta_tester,
        deviceId: devId,
        deviceNum: devNum,
        isPrimary: res.data.is_primary,
        deviceCertified: res.data.device_certified,
        activeDevicesCount: res.data.active_devices_count,
        platform: 'web',
        deviceLabel: label,
        createdAt: Date.now(),
      };
      await finalizeAuthenticatedSession(newSession);
      return { ok: true };
    },
    [deviceId, finalizeAuthenticatedSession, getBrowserDeviceLabel, handleBanned, triggerPanicWipe],
  );

  const initDeviceLink = useCallback(
    async (deviceLabel?: string) => {
      try {
        const devId = deviceId ?? (await getHashedDeviceId());
        setDeviceId(devId);
        const label = (deviceLabel?.trim() || getBrowserDeviceLabel()).slice(0, 60);
        const now = Date.now();
        const identity = await generateIdentityKeyPair(now);
        const spk = await generateSignedPreKey(0, identity, defaultInitialSpkId(now), now);
        const opks = await generateOpkBatch(
          defaultInitialOpkId(now),
          CRYPTO_CONSTANTS.DEFAULT_OPK_BATCH_SIZE,
          now,
        );
        const res = await api.linkDeviceInit({
          device_id: devId,
          platform: 'web',
          device_label: label,
          identity_sign_key: identity.ikSignPubB64,
          identity_dh_key: identity.ikDhPubB64,
          identity_dh_sig: identity.ikDhSigB64,
          identity_dh_sig_v2: identity.ikDhSigV2B64 ?? null,
          spk_id: spk.spkId,
          spk_pub: spk.spkPubB64,
          spk_sig: spk.spkSigB64,
          spk_created_at: spk.spkCreatedAt,
          opks_json: buildOpksUploadJson(opks),
        });
        if (res.status !== 'success' || !res.data) {
          return { ok: false, error: res.message || 'Unable to start device linking' };
        }
        const qrUri = await buildDeviceLinkQrUri(
          res.data.pair_id,
          identity.ikSignPubB64,
          label,
        );
        pendingLinkKeysRef.current = {
          pairId: res.data.pair_id,
          pollSecret: res.data.poll_secret,
          deviceId: devId,
          deviceLabel: label,
          identity,
          spk,
          opks,
        };
        setDeviceLinkState({
          pairId: res.data.pair_id,
          pollSecret: res.data.poll_secret,
          qrUri,
          expiresAt: res.data.expires_at,
        });
        return {
          ok: true,
          qrUri,
          pairId: res.data.pair_id,
          expiresAt: res.data.expires_at,
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Device link init error' };
      }
    },
    [deviceId, getBrowserDeviceLabel],
  );

  const pollDeviceLink = useCallback(async (): Promise<{
    status: 'pending' | 'approved' | 'expired' | 'error';
    error?: string;
  }> => {
    const pending = pendingLinkKeysRef.current;
    if (!pending) return { status: 'error', error: 'No active link session' };
    try {
      const res = await api.linkDevicePoll(pending.pairId, pending.pollSecret);
      if (res.status !== 'success' || !res.data) {
        return { status: 'error', error: res.message };
      }
      if (res.data.link_status === 'expired') {
        pendingLinkKeysRef.current = null;
        setDeviceLinkState(null);
        return { status: 'expired' };
      }
      if (
        res.data.link_status === 'approved' &&
        res.data.token &&
        res.data.user_id &&
        res.data.user_id > 0
      ) {
        defaultApiClient.resetAuthGuards();
        const devNum = res.data.device_num ?? 2;
        const newSession: AuthSession = {
          userId: res.data.user_id,
          username: res.data.username ?? '',
          email: res.data.email ?? null,
          token: res.data.token,
          profilePictureUrl: res.data.profile_picture_url ?? null,
          isBetaTester: Boolean(res.data.is_beta_tester),
          deviceId: pending.deviceId,
          deviceNum: devNum,
          isPrimary: Boolean(res.data.is_primary),
          deviceCertified: Boolean(res.data.device_certified),
          platform: 'web',
          deviceLabel: pending.deviceLabel,
          createdAt: Date.now(),
        };
        const keys = { identity: pending.identity, spk: pending.spk, opks: pending.opks };
        pendingLinkKeysRef.current = null;
        setDeviceLinkState(null);
        await finalizeAuthenticatedSession(newSession, {
          skipServerIdentityCheck: true,
          preGeneratedKeys: keys,
        });
        return { status: 'approved' };
      }
      return { status: 'pending' };
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : 'Poll failed' };
    }
  }, [finalizeAuthenticatedSession]);

  const cancelDeviceLink = useCallback(() => {
    pendingLinkKeysRef.current = null;
    setDeviceLinkState(null);
  }, []);

  const revokeDevice = useCallback(
    async (targetDeviceNum: number): Promise<ApiResponse<null>> => {
      const res = await api.revokeDevice(targetDeviceNum);
      if (res.status === 'success') {
        await refreshLinkedDevices();
      }
      return res;
    },
    [refreshLinkedDevices],
  );

  const getDeviceLinkInfo = useCallback(
    (pairId: string): Promise<ApiResponse<DeviceLinkInfo>> => api.linkDeviceInfo(pairId),
    [],
  );

  const certifySiblingDevice = useCallback(
    async (
      targetDeviceNum: number,
      devIkSignPubB64: string,
      devIkDhPubB64: string,
    ): Promise<boolean> => {
      const s = sessionRef.current;
      const orch = orchestratorRef.current;
      if (!s || !orch) return false;
      try {
        const { authCertSig, authCertTs } = await orch.signDeviceCertification(
          targetDeviceNum,
          devIkSignPubB64,
          devIkDhPubB64,
        );
        const res = await api.linkDeviceApprove({
          target_device_num: targetDeviceNum,
          auth_cert_sig: authCertSig,
          auth_cert_ts: authCertTs,
        });
        if (res.status === 'success') {
          void api
            .sendKeyDistribution({
              user_id: s.userId,
              group_id: 0,
              recipient_id: s.userId,
              recipient_device_num: targetDeviceNum,
              epoch: 1,
              dist_type: 'device_cert_ready',
              payload: JSON.stringify({
                device_num: targetDeviceNum,
                auth_by_device_num: myDeviceNumRef.current,
                auth_cert_ts: authCertTs,
              }),
            })
            .catch(() => undefined);
          await refreshLinkedDevices();
          return true;
        }
      } catch {
        // ignore
      }
      return false;
    },
    [refreshLinkedDevices],
  );

  const approveDeviceLink = useCallback(
    async (pairId: string): Promise<ApiResponse<DeviceLinkApproveResult>> => {
      const orch = orchestratorRef.current;
      const s = sessionRef.current;
      if (!orch || !s) return { status: 'error', message: 'Not authenticated', data: null };
      const infoRes = await api.linkDeviceInfo(pairId);
      if (infoRes.status !== 'success' || !infoRes.data) {
        return { status: 'error', message: infoRes.message || 'Invalid link request', data: null };
      }
      const info = infoRes.data;
      const { authCertSig, authCertTs } = await orch.signDeviceCertification(
        info.next_device_num,
        info.identity_sign_key,
        info.identity_dh_key,
      );
      const approveRes = await api.linkDeviceApprove({
        pair_id: pairId,
        auth_cert_sig: authCertSig,
        auth_cert_ts: authCertTs,
      });
      if (approveRes.status === 'success') {
        await refreshLinkedDevices();
      }
      return approveRes;
    },
    [refreshLinkedDevices],
  );

  const syncHistoryToDevice = useCallback(
    async (
      targetDeviceNum: number,
      groupIds?: number[],
    ): Promise<{ ok: boolean; syncedGroups: number; syncedMessages: number }> => {
      const s = sessionRef.current;
      const orch = orchestratorRef.current;
      if (!s || !orch || targetDeviceNum <= 0 || targetDeviceNum === myDeviceNumRef.current) {
        return { ok: false, syncedGroups: 0, syncedMessages: 0 };
      }
      const targets =
        groupIds && groupIds.length > 0 ? groupIds : chatsRef.current.map((c) => c.id);
      if (targets.length === 0) return { ok: true, syncedGroups: 0, syncedMessages: 0 };

      let targetBundle: DeviceBundle | undefined;
      try {
        targetBundle = await ensurePeerBundle(s.userId, { deviceNum: targetDeviceNum });
      } catch {
        targetBundle = undefined;
      }

      let syncedGroups = 0;
      let syncedMessages = 0;
      const CHUNK_SIZE = 50;

      for (const groupId of targets) {
        const stored = await getMessagesByGroup(groupId);
        const exportable: HistorySyncMessageItem[] = stored
          .filter(
            (m) =>
              !m.is_view_once &&
              (m.decryptedText != null || m.fileMetadata != null),
          )
          .slice(-100)
          .map((m) => ({
            id: m.id,
            group_id: groupId,
            user_id: m.user_id,
            sender_device_num: m.sender_device_num ?? 1,
            client_msg_id: m.client_msg_id ?? null,
            username: m.username,
            text: m.fileMetadata ? JSON.stringify(m.fileMetadata) : m.decryptedText ?? '',
            timestamp: m.timestamp,
            message_type: m.message_type,
            is_edited: m.isEdited,
            is_view_once: false,
            reply_to_message_id: m.replyToMessageId ?? null,
            file_id: m.file_id ?? null,
            file_name: m.file_name ?? null,
            file_mime_type: m.file_mime_type ?? null,
            file_size: m.file_size ?? null,
            audio_duration: m.audio_duration ?? null,
            file_key: m.fileMetadata?.file_key ?? null,
            file_iv: m.fileMetadata?.file_iv ?? null,
          }));
        if (exportable.length === 0) continue;
        const chat = chatsRef.current.find((c) => c.id === groupId);
        const meta = chatMetasRef.current[groupId];
        const isPrivate = chat?.is_private_chat ?? meta?.isPrivateChat ?? false;
        const totalChunks = Math.ceil(exportable.length / CHUNK_SIZE);
        let groupOk = false;

        for (let idx = 0; idx < totalChunks; idx++) {
          const slice = exportable.slice(idx * CHUNK_SIZE, (idx + 1) * CHUNK_SIZE);
          const payload: HistorySyncPayload = {
            type: 'history_sync',
            ver: 1,
            group_id: groupId,
            is_private_chat: isPrivate,
            chunk_index: idx,
            total_chunks: totalChunks,
            messages: slice,
          };
          try {
            const encrypted = await orch.encryptPairwiseMessage(
              s.userId,
              JSON.stringify(payload),
              {
                peerDeviceNum: targetDeviceNum,
                peerBundle: idx === 0 ? targetBundle : undefined,
                skipVault: true,
              },
            );
            const res = await api.sendKeyDistribution({
              user_id: s.userId,
              group_id: groupId,
              recipient_id: s.userId,
              recipient_device_num: targetDeviceNum,
              epoch: meta?.membershipEpoch ?? chat?.membership_epoch ?? 1,
              dist_type: 'history_sync',
              payload: encrypted,
            });
            if (res.status === 'success') {
              syncedMessages += slice.length;
              groupOk = true;
            }
          } catch {
            // stop current group if encryption fails
            break;
          }
        }
        if (groupOk) syncedGroups++;
      }
      return { ok: true, syncedGroups, syncedMessages };
    },
    [ensurePeerBundle],
  );

  const registerRequestCode = useCallback(
    async (username: string, email: string, password: string) => {
      const devId = deviceId ?? (await getHashedDeviceId());
      return api.registerRequestCode({ username: username.trim(), email: email.trim(), password, device_id: devId });
    },
    [deviceId],
  );

  const registerVerifyCode = useCallback(
    (username: string, email: string, password: string, code: string) =>
      api.registerVerifyCode({ username: username.trim(), email: email.trim(), password, code: code.trim() }),
    [],
  );

  const logout = useCallback(async (logoutAll = false) => {
    stopRealtime();
    const s = sessionRef.current;
    if (s) {
      await api.logout(logoutAll).catch(() => undefined);
      await api.setUserStatus(s.userId, 'offline').catch(() => undefined);
    }
    await rtcControllerRef.current?.endCall(true).catch(() => undefined);
    await clearUserDataOnly();
    clearVolatileSessionState();
  }, [clearVolatileSessionState, stopRealtime]);

  const deleteAccount = useCallback(async (): Promise<ApiResponse<null>> => {
    const s = sessionRef.current;
    if (!s) return { status: 'error', message: 'Not authenticated', data: null };
    const res = await api.deleteAccount(s.userId);
    if (res.status === 'success') {
      stopRealtime();
      await rtcControllerRef.current?.endCall(false).catch(() => undefined);
      await wipeAllLocalData({ preserveDeviceId: false });
      clearVolatileSessionState();
    }
    return res;
  }, [clearVolatileSessionState, stopRealtime]);

  const changeUsername = useCallback(async (newUsername: string, password: string) => {
    const s = sessionRef.current;
    if (!s) return { status: 'error' as const, message: 'Not authenticated', data: null };
    const res = await api.changeUsername({ user_id: s.userId, new_username: newUsername, password });
    if (res.status === 'success' && res.data) {
      const updated = { ...s, username: res.data.new_username };
      await saveAuthSession(updated);
      setSession(updated);
    }
    return res;
  }, []);

  const uploadProfilePic = useCallback(async (file: File | Blob, onProgress?: (percent: number) => void) => {
    const s = sessionRef.current;
    if (!s) return { status: 'error' as const, message: 'Not authenticated', data: null };
    const res = await uploadProfilePictureWithProgress(s.userId, file, onProgress);
    if (res.status === 'success' && res.data) {
      const updated = { ...s, profilePictureUrl: res.data.profile_picture_url };
      await saveAuthSession(updated);
      setSession(updated);
    }
    return res;
  }, []);

  const removeProfilePic = useCallback(async () => {
    const s = sessionRef.current;
    if (!s) return { status: 'error' as const, message: 'Not authenticated', data: null };
    const res = await api.removeProfilePicture(s.userId);
    if (res.status === 'success') {
      const updated = { ...s, profilePictureUrl: null };
      await saveAuthSession(updated);
      setSession(updated);
    }
    return res;
  }, []);

  const publishIdentityKeys = useCallback(async (forceOverwrite = false): Promise<boolean> => {
    const s = sessionRef.current;
    const orch = orchestratorRef.current;
    if (!s || !orch) return false;
    if (myDeviceNumRef.current === 1 && hasServerIdentityWarning && !forceOverwrite) return false;
    const ensured = await orch.ensureLocalKeys();
    const res = await api.uploadKeyBundle(ensured.uploadPayload);
    if (res.status === 'success') {
      hasServerIdentityMismatchRef.current = false;
      setHasServerIdentityWarning(false);
      await cryptoStoreRef.current.setMeta('uploaded_spk_id', String(ensured.spk.spkId));
      await orch.markPendingOpkBatchUploaded();
      return true;
    }
    return false;
  }, [hasServerIdentityWarning]);

  const rotatePreKeys = useCallback(async (): Promise<boolean> => {
    const s = sessionRef.current;
    const orch = orchestratorRef.current;
    if (!s || !orch) return false;
    const rotated = await orch.rotateSpkAndArchiveOpks();
    const res = await api.uploadKeyBundle(rotated.uploadPayload);
    if (res.status === 'success') {
      await cryptoStoreRef.current.setMeta('uploaded_spk_id', String(rotated.spk.spkId));
      return true;
    }
    return false;
  }, []);

  const regenerateFullIdentity = useCallback(async (): Promise<boolean> => {
    const s = sessionRef.current;
    const orch = orchestratorRef.current;
    if (!s || !orch) return false;
    const now = Date.now();
    const identity = await generateIdentityKeyPair(now, s.userId);
    const prevSpk = await orch.getCurrentSpk();
    const spk = await generateSignedPreKey(
      s.userId,
      identity,
      defaultInitialSpkId(now, prevSpk?.spkId ?? 0),
      now,
    );
    const prevOpks = await cryptoStoreRef.current.getOpks();
    const maxOpk = prevOpks.reduce((m, o) => Math.max(m, o.opkId), 0);
    const opks = await generateOpkBatch(
      maxOpk >= CRYPTO_CONSTANTS.MIN_VALID_OPK_ID ? maxOpk + 1 : defaultInitialOpkId(now),
      CRYPTO_CONSTANTS.DEFAULT_OPK_BATCH_SIZE,
      now,
    );
    await cryptoStoreRef.current.saveIdentity(identity);
    await cryptoStoreRef.current.saveSpk(spk, prevSpk ? [prevSpk] : []);
    await cryptoStoreRef.current.saveOpks(opks);
    orch.clearAllFailedX3dh();
    const payload = buildKeyBundleUploadPayload(s.userId, identity, spk, opks);
    const res = await api.uploadKeyBundle(payload);
    if (res.status === 'success') {
      hasServerIdentityMismatchRef.current = false;
      setHasServerIdentityWarning(false);
      await cryptoStoreRef.current.setMeta('uploaded_spk_id', String(spk.spkId));
      // W-NEG-12: Broadcast identity_changed notices to ALL active devices of chat peers AND own siblings.
      const notice = await orch.createMyIdentityChangedNotice(now);
      const noticeJson = JSON.stringify(notice);
      const peerGroupMap = new Map<number, { groupId: number; epoch: number }>();
      for (const chat of chatsRef.current) {
        let groupMembers = membersByGroupRef.current.get(chat.id) ?? [];
        if (groupMembers.length === 0) {
          const memRes = await api.getGroupMembers(chat.id).catch(() => null);
          if (memRes?.status === 'success' && memRes.data) {
            groupMembers = memRes.data;
            membersByGroupRef.current.set(chat.id, groupMembers);
          }
        }
        for (const m of groupMembers) {
          if (m.user_id > 0 && !peerGroupMap.has(m.user_id)) {
            peerGroupMap.set(m.user_id, { groupId: chat.id, epoch: chat.membership_epoch });
          }
        }
      }
      peerGroupMap.set(s.userId, { groupId: 0, epoch: 1 });
      const allUserIds = Array.from(peerGroupMap.keys());
      let devicesByUser: Record<string, Array<{ device_num: number }>> = {};
      try {
        const idRes = await api.getIdentityKeysWithDevices(s.userId, allUserIds);
        if (idRes.status === 'success' && idRes.data) {
          devicesByUser = idRes.data.devices_by_user;
        }
      } catch {
        // fall back to device_num=1 for peers below
      }
      const myDev = myDeviceNumRef.current;
      for (const uid of allUserIds) {
        const metaInfo = peerGroupMap.get(uid)!;
        const devList = devicesByUser[String(uid)] ?? (uid === s.userId ? [] : [{ device_num: 1 }]);
        for (const d of devList) {
          const devNum = d.device_num > 0 ? d.device_num : 1;
          if (uid === s.userId && devNum === myDev) continue;
          await orch.clearPeerSessions(uid, devNum);
          void api
            .sendKeyDistribution({
              user_id: s.userId,
              group_id: uid === s.userId ? 0 : metaInfo.groupId,
              recipient_id: uid,
              recipient_device_num: devNum,
              epoch: metaInfo.epoch,
              dist_type: 'identity_changed',
              payload: noticeJson,
            })
            .catch(() => undefined);
        }
      }
      return true;
    }
    return false;
  }, []);

  const checkPanicInput = useCallback(
    async (input: string): Promise<boolean> => {
      const matched = await verifyPanicCode(input, settingsRef.current.panic.panicCodeHash);
      if (matched) {
        await triggerPanicWipe();
        return true;
      }
      return false;
    },
    [triggerPanicWipe],
  );

  // ==================== Active Chat Messaging Actions ====================

  const sendMessage = useCallback(
    async (
      text: string,
      options?: { replyTo?: Message | null; isViewOnce?: boolean; mentionedUserIds?: number[] },
    ): Promise<boolean> => {
      const s = sessionRef.current;
      const groupId = activeChatIdRef.current;
      if (!s || !groupId || !text.trim()) return false;
      const item = await defaultOutboxManager.enqueueText({
        groupId,
        text: text.trim(),
        replyToMessageId: options?.replyTo?.id ?? null,
        replyToUsername: options?.replyTo?.username ?? null,
        replyToContent: options?.replyTo?.decryptedText ?? null,
        isViewOnce: options?.isViewOnce,
        mentionedUserIds: options?.mentionedUserIds,
      });
      await saveDraft(groupId, '');
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[groupId];
        return next;
      });
      const res = await defaultOutboxManager.drain(performOutboxSend);
      return res.sent > 0 || defaultOutboxManager.getAllItems().some((i) => i.clientId === item.clientId);
    },
    [performOutboxSend],
  );

  const sendFile = useCallback(
    async (
      file: File | Blob,
      options?: {
        fileName?: string;
        mimeType?: string;
        messageType?: 'image' | 'audio' | 'file';
        caption?: string | null;
        audioDurationMs?: number | null;
        replyTo?: Message | null;
        isViewOnce?: boolean;
        mentionedUserIds?: number[];
      },
    ): Promise<boolean> => {
      const s = sessionRef.current;
      const orch = orchestratorRef.current;
      const groupId = activeChatIdRef.current;
      if (!s || !orch || !groupId) return false;
      setLastUploadError(null);

      const chat = chatsRef.current.find((c) => c.id === groupId);
      const meta = chatMetasRef.current[groupId];
      const isPrivate = chat?.is_private_chat ?? meta?.isPrivateChat ?? false;
      const e2eeVersion = meta?.e2eeVersion ?? chat?.e2ee_version ?? 2;
      const isSecondary = myDeviceNumRef.current > 1;

      // Compress large static images before encryption (skips GIF/WebP/small images).
      let uploadBlob: Blob | File = file;
      let fileName = options?.fileName ?? (file instanceof File ? file.name : 'attachment.bin');
      let mimeType = options?.mimeType ?? (file.type || undefined);
      if ((options?.messageType === 'image' || file.type?.startsWith('image/')) && !options?.audioDurationMs) {
        const compressed = await compressImageIfNeeded(file).catch(() => null);
        if (compressed?.wasCompressed) {
          uploadBlob = compressed.blob;
          if (!options?.fileName) fileName = compressed.fileName;
          if (!options?.mimeType) mimeType = compressed.mimeType;
        }
      }

      const abort = new AbortController();
      uploadAbortRef.current = abort;
      const localId = `up_${Date.now()}`;
      const clientMsgId =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : localId;

      setActiveUpload({
        localId,
        groupId,
        fileName,
        percent: 0,
        loadedBytes: 0,
        totalBytes: uploadBlob.size,
        cancellable: true,
      });

      try {
        const doUpload = async (forceRefreshBundles: boolean) =>
          sendEncryptedFile({
            userId: s.userId,
            groupId,
            e2eeVersion,
            file: uploadBlob,
            fileName,
            mimeType,
            messageType: options?.messageType,
            caption: options?.caption,
            audioDurationMs: options?.audioDurationMs,
            replyToMessageId: options?.replyTo?.id ?? null,
            isViewOnce: options?.isViewOnce,
            mentionedUserIds: options?.mentionedUserIds,
            clientMsgId,
            localCacheKey: `local_${localId}`,
            legacyKeyHex: legacyKeysRef.current.get(groupId)?.keyHex,
            legacyIvHex: legacyKeysRef.current.get(groupId)?.ivHex,
            signal: abort.signal,
            onProgress: (loadedBytes, totalBytes, percent) => {
              setActiveUpload({
                localId,
                groupId,
                fileName,
                percent,
                loadedBytes,
                totalBytes,
                cancellable: true,
              });
            },
            cryptoHooks: {
              encryptMetadata: async (json) => {
                if (e2eeVersion >= 2) {
                  if ((!isSecondary && hasServerIdentityMismatchRef.current) || !(await orch.hasIdentity())) {
                    setHasServerIdentityWarning(true);
                    throw new Error('Publish your Web E2EE keys first to avoid Android KEY_CHANGED loops.');
                  }
                  if (isPrivate) {
                    const fanout = await encryptPrivateFanoutEnvelopes(groupId, json, {
                      skipVault: options?.isViewOnce,
                      clientMsgId,
                      forceRefreshBundles,
                    });
                    return fanout.primaryEnvelope;
                  }
                  const gMembers = membersByGroupRef.current.get(groupId) ?? [];
                  if (gMembers.length > 0) {
                    await ensureGroupSenderKeyDistributed(
                      groupId,
                      gMembers,
                      meta?.membershipEpoch ?? chat?.membership_epoch ?? 1,
                    );
                  }
                  return orch.encryptGroupMessage(groupId, json, Date.now(), {
                    skipVault: options?.isViewOnce,
                    clientMsgId,
                  });
                }
                const legacy = legacyKeysRef.current.get(groupId);
                if (!legacy) throw new Error('Missing legacy group key');
                return encryptGcm1String(json, legacy.keyHex);
              },
              encryptMetadataEnvelopes:
                e2eeVersion >= 2 && isPrivate
                  ? async (json) => {
                      if ((!isSecondary && hasServerIdentityMismatchRef.current) || !(await orch.hasIdentity())) {
                        setHasServerIdentityWarning(true);
                        throw new Error('Publish your Web E2EE keys first to avoid Android KEY_CHANGED loops.');
                      }
                      return encryptPrivateFanoutEnvelopes(groupId, json, {
                        skipVault: options?.isViewOnce,
                        clientMsgId,
                        forceRefreshBundles,
                      });
                    }
                  : undefined,
              encryptStream: async (plain, keyHex) => encryptCtr2Bytes(plain, keyHex),
            },
          });

        let result = await doUpload(false);
        if (result.response.status === 'devices_changed' && isPrivate && e2eeVersion >= 2) {
          result = await doUpload(true);
        }
        if (result.response.status === 'success') {
          await loadAndSyncGroupMessages(groupId);
          setCacheSizeBytes(await getMediaCacheSize().catch(() => 0));
          return true;
        }
        setLastUploadError(result.response.message || 'Upload failed');
        return false;
      } catch (err) {
        if (err instanceof ApiError && err.status === 'aborted') return false;
        setLastUploadError(err instanceof Error ? err.message : 'Upload failed');
        return false;
      } finally {
        uploadAbortRef.current = null;
        setActiveUpload(null);
      }
    },
    [
      encryptPrivateFanoutEnvelopes,
      ensureGroupSenderKeyDistributed,
      loadAndSyncGroupMessages,
    ],
  );

  const cancelActiveUpload = useCallback(() => {
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
    setActiveUpload(null);
  }, []);

  const downloadAttachment = useCallback(
    async (msg: Message, onProgress?: (percent: number | null) => void, signal?: AbortSignal) => {
      const s = sessionRef.current;
      if (!s || !msg.file_id) throw new Error('Attachment unavailable');
      const groupId = msg.group_id ?? activeChatIdRef.current ?? 0;
      const e2eeVersion =
        chatMetasRef.current[groupId]?.e2eeVersion ??
        chatsRef.current.find((c) => c.id === groupId)?.e2ee_version ??
        2;
      const legacy = legacyKeysRef.current.get(groupId);
      const fileKeyHex = msg.fileMetadata?.file_key || legacy?.keyHex || '';
      const fileIvHex = msg.fileMetadata?.file_iv || legacy?.ivHex || '';
      const downloaded = await downloadAndDecryptFile({
        userId: s.userId,
        fileId: msg.file_id,
        fileKeyHex,
        fileIvHex,
        e2eeVersion,
        mimeType: msg.fileMetadata?.mime || msg.file_mime_type || 'application/octet-stream',
        fileName: msg.fileMetadata?.name || msg.file_name || `file_${msg.file_id}`,
        isViewOnce: msg.is_view_once,
        localCacheKey: msg.localClientId ? `local_${msg.localClientId}` : undefined,
        signal,
        onProgress: onProgress ? (_l, _t, pct) => onProgress(pct) : undefined,
        decryptHooks: {
          decryptStream: async (enc, keyHex, ivHex, ver) =>
            decryptFileBytes(enc, keyHex, ivHex, { e2eeVersion: ver ?? e2eeVersion }),
        },
      });
      return {
        blob: downloaded.blob,
        url: URL.createObjectURL(downloaded.blob),
        mimeType: downloaded.mimeType,
        fileName: downloaded.fileName,
      };
    },
    [],
  );

  const encryptForActiveChat = useCallback(
    async (plaintext: string): Promise<string> => {
      const orch = orchestratorRef.current;
      const groupId = activeChatIdRef.current;
      if (!orch || !groupId) throw new Error('No active chat');
      const chat = chatsRef.current.find((c) => c.id === groupId);
      const meta = chatMetasRef.current[groupId];
      const isPrivate = chat?.is_private_chat ?? meta?.isPrivateChat ?? false;
      const e2eeVersion = meta?.e2eeVersion ?? chat?.e2ee_version ?? 2;
      if (e2eeVersion >= 2) {
        const isSecondary = myDeviceNumRef.current > 1;
        if ((!isSecondary && hasServerIdentityMismatchRef.current) || !(await orch.hasIdentity())) {
          setHasServerIdentityWarning(true);
          throw new Error('Publish your Web E2EE keys first to avoid Android KEY_CHANGED loops.');
        }
        if (isPrivate) {
          const peerId = resolvePeerIdForGroup(groupId);
          if (!peerId) throw new Error('Peer user not resolved');
          const bundle = await ensurePeerBundle(peerId);
          return orch.encryptPairwiseMessage(peerId, plaintext, { peerBundle: bundle });
        }
        const gMembers = membersByGroupRef.current.get(groupId) ?? [];
        if (gMembers.length > 0) {
          await ensureGroupSenderKeyDistributed(
            groupId,
            gMembers,
            meta?.membershipEpoch ?? chat?.membership_epoch ?? 1,
          );
        }
        return orch.encryptGroupMessage(groupId, plaintext);
      }
      const legacy = legacyKeysRef.current.get(groupId);
      if (!legacy) throw new Error('Missing legacy group key');
      return encryptGcm1String(plaintext, legacy.keyHex);
    },
    [ensureGroupSenderKeyDistributed, ensurePeerBundle, resolvePeerIdForGroup],
  );

  const editMessage = useCallback(
    async (messageId: number, newText: string) => {
      const s = sessionRef.current;
      const groupId = activeChatIdRef.current;
      if (!s || !groupId) return { status: 'error' as const, message: 'No active chat', data: null };
      const chat = chatsRef.current.find((c) => c.id === groupId);
      const meta = chatMetasRef.current[groupId];
      const isPrivate = chat?.is_private_chat ?? meta?.isPrivateChat ?? false;
      const e2eeVersion = meta?.e2eeVersion ?? chat?.e2ee_version ?? 2;
      let res: ApiResponse<null>;
      if (isPrivate && e2eeVersion >= 2) {
        const fanout = await encryptPrivateFanoutEnvelopes(groupId, newText.trim());
        res = await api.editMessage(
          s.userId,
          messageId,
          fanout.primaryEnvelope,
          fanout.envelopesJson,
          fanout.expectedDevices.length > 0 ? fanout.expectedDevices.join(',') : undefined,
        );
        if (res.status === 'devices_changed') {
          const retry = await encryptPrivateFanoutEnvelopes(groupId, newText.trim(), {
            forceRefreshBundles: true,
          });
          res = await api.editMessage(
            s.userId,
            messageId,
            retry.primaryEnvelope,
            retry.envelopesJson,
            retry.expectedDevices.length > 0 ? retry.expectedDevices.join(',') : undefined,
          );
        }
      } else {
        const encrypted = await encryptForActiveChat(newText.trim());
        res = await api.editMessage(s.userId, messageId, encrypted);
      }
      if (res.status === 'success') {
        await loadAndSyncGroupMessages(groupId, false, { skipMembers: true, skipKeySync: true });
      }
      return res;
    },
    [encryptForActiveChat, encryptPrivateFanoutEnvelopes, loadAndSyncGroupMessages],
  );

  const deleteMessage = useCallback(async (messageId: number) => {
    const s = sessionRef.current;
    const groupId = activeChatIdRef.current;
    if (!s || !groupId) return { status: 'error' as const, message: 'No active chat', data: null };
    const res = await api.deleteMessage(s.userId, messageId);
    if (res.status === 'success') {
      await deleteStoredMessage(groupId, messageId);
      setMessages((prev) => prev.filter((m) => m.id !== messageId));
    }
    return res;
  }, []);

  const deleteMessageLocal = useCallback(async (messageId: number) => {
    const groupId = activeChatIdRef.current;
    if (!groupId) return;
    await deleteStoredMessage(groupId, messageId);
    setMessages((prev) => prev.filter((m) => m.id !== messageId));
  }, []);

  const deleteZkMessage = useCallback(async (messageId: number) => {
    const s = sessionRef.current;
    const groupId = activeChatIdRef.current;
    if (!s || !groupId) return { status: 'error' as const, message: 'No active chat', data: null };
    const res = await api.deleteZkMessage(s.userId, messageId);
    if (res.status === 'success') {
      await deleteStoredMessage(groupId, messageId);
      setMessages((prev) => prev.filter((m) => m.id !== messageId));
    }
    return res;
  }, []);

  const clearChatHistory = useCallback(async () => {
    const groupId = activeChatIdRef.current;
    if (!groupId) return { status: 'error' as const, message: 'No active chat', data: null };
    const res = await api.deleteAllMessages(groupId);
    if (res.status === 'success') {
      await replaceGroupMessages(groupId, []);
      setMessages([]);
    }
    return res;
  }, []);

  const reactToMessage = useCallback(
    async (messageId: number, emoji: string | null) => {
      const s = sessionRef.current;
      const groupId = activeChatIdRef.current;
      if (!s || !groupId) return { status: 'error' as const, message: 'No active chat', data: null };
      const res = await api.reactToMessage(s.userId, messageId, emoji);
      if (res.status === 'success') {
        void loadAndSyncGroupMessages(groupId, false, { skipMembers: true, skipKeySync: true });
      }
      return res;
    },
    [loadAndSyncGroupMessages],
  );

  const markViewOnceOpened = useCallback(
    async (messageId: number) => {
      const s = sessionRef.current;
      const groupId = activeChatIdRef.current;
      if (!s || !groupId) return { status: 'error' as const, message: 'No active chat', data: null };
      const res = await api.markViewOnceOpened(s.userId, messageId);
      if (res.status === 'success') {
        setMessages((prev) =>
          prev.map((m) => (m.id === messageId ? { ...m, is_viewed_by_me: true, decryptedText: null } : m)),
        );
        void loadAndSyncGroupMessages(groupId, false, { skipMembers: true, skipKeySync: true });
      }
      return res;
    },
    [loadAndSyncGroupMessages],
  );

  const sendTyping = useCallback((isTyping: boolean) => {
    const s = sessionRef.current;
    const groupId = activeChatIdRef.current;
    if (!s || !groupId || settingsRef.current.privacy.disableTypingIndicator) return;
    const now = Date.now();
    if (isTyping && now - lastTypingSentAtRef.current < 3_000) return;
    lastTypingSentAtRef.current = now;
    void api.updateTypingStatus(s.userId, groupId, isTyping).catch(() => undefined);
  }, []);

  // ==================== Settings Actions ====================

  const handleUpdateSettings = useCallback(async (patch: Partial<AppSettings>) => {
    const next = await persistUpdateSettings(patch);
    settingsRef.current = next;
    setSettings(next);

    const s = sessionRef.current;
    if (s && patch.privacy) {
      void api.updatePrivacySettings({
        user_id: s.userId,
        send_read_receipts: next.privacy.sendReadReceipts,
        hide_online_status: next.privacy.hideOnlineStatus,
      }).catch(() => undefined);
    }
    if (s && patch.isBetaChannel !== undefined) {
      void api.updateBetaStatus(s.userId, next.isBetaChannel).catch(() => undefined);
    }
  }, []);

  const handleSetBackendUrl = useCallback((url: string) => {
    const normalized = setBackendBaseUrl(url);
    defaultApiClient.setBaseUrl(normalized);
    setBackendUrlState(normalized);
  }, []);

  const handleToggleCamouflage = useCallback((force?: boolean) => {
    const next = force ?? !tabCamouflage.isActive();
    if (next) tabCamouflage.enable('calculator');
    else tabCamouflage.disable();
    setIsCamouflaged(next);
  }, []);

  // ==================== Context Value ====================

  const activeChat = useMemo(
    () => chats.find((c) => c.id === activeChatId) ?? null,
    [chats, activeChatId],
  );

  const activeChatMeta = activeChatId !== null ? chatMetas[activeChatId] ?? null : null;

  const totalUnread = useMemo(
    () => chats.reduce((sum, c) => sum + (c.unread_count || 0), 0),
    [chats],
  );

  const formatChatTitle = useCallback(
    (chat: ChatSummary) => {
      if (!chat.is_private_chat) return chat.group_name;
      return formatPrivateChatTitle(chat.group_name, session?.username ?? '');
    },
    [session?.username],
  );

  const resolveMediaUrl = useCallback(
    (pathOrUrl: string | null | undefined) => defaultApiClient.mediaUrl(pathOrUrl),
    [],
  );

  const authValue: AuthContextValue = useMemo(
    () => ({
      session,
      isAuthenticated: session !== null,
      isBootstrapping,
      isLocked,
      isBanned,
      bannedMessage,
      maintenanceInfo,
      deviceId,
      deviceNum: session?.deviceNum && session.deviceNum > 0 ? session.deviceNum : 1,
      isPrimary: session?.isPrimary ?? (session?.deviceNum ?? 1) === 1,
      deviceCertified: session?.deviceCertified ?? (session?.deviceNum ?? 1) === 1,
      linkedDevices,
      deviceLinkState,
      hasServerIdentityWarning,
      login,
      initDeviceLink,
      pollDeviceLink,
      cancelDeviceLink,
      listDevices: refreshLinkedDevices,
      revokeDevice,
      getDeviceLinkInfo,
      approveDeviceLink,
      certifySiblingDevice,
      syncHistoryToDevice,
      registerRequestCode,
      registerVerifyCode,
      requestPasswordReset: (email) => api.requestPasswordReset(email.trim()),
      submitPasswordReset: (email, code, newPassword) =>
        api.submitPasswordReset({ email: email.trim(), code: code.trim(), new_password: newPassword }),
      logout,
      deleteAccount,
      changeUsername,
      uploadProfilePicture: uploadProfilePic,
      removeProfilePicture: removeProfilePic,
      lockApp: () => setIsLocked(true),
      unlockApp: () => setIsLocked(false),
      publishIdentityKeys,
      dismissServerIdentityWarning: () => setHasServerIdentityWarning(false),
      rotatePreKeys,
      regenerateFullIdentity,
      triggerPanicWipe,
      checkPanicInput,
    }),
    [
      session,
      isBootstrapping,
      isLocked,
      isBanned,
      bannedMessage,
      maintenanceInfo,
      deviceId,
      linkedDevices,
      deviceLinkState,
      hasServerIdentityWarning,
      login,
      initDeviceLink,
      pollDeviceLink,
      cancelDeviceLink,
      refreshLinkedDevices,
      revokeDevice,
      getDeviceLinkInfo,
      approveDeviceLink,
      certifySiblingDevice,
      syncHistoryToDevice,
      registerRequestCode,
      registerVerifyCode,
      logout,
      deleteAccount,
      changeUsername,
      uploadProfilePic,
      removeProfilePic,
      publishIdentityKeys,
      rotatePreKeys,
      regenerateFullIdentity,
      triggerPanicWipe,
      checkPanicInput,
    ],
  );

  const enrichedChats = useMemo(() => {
    const outboxByGroup = new Map<number, StagedOutboxItem>();
    for (const item of outboxItems) {
      outboxByGroup.set(item.groupId, item);
    }
    return chats.map((chat) => {
      const draftText = drafts[chat.id] ?? chat.draftText;
      const pending = outboxByGroup.get(chat.id);
      return {
        ...chat,
        draftText,
        pendingPreview: pending ? pending.text || pending.stagedFileName || null : null,
        pendingStatus: pending ? pending.status : null,
      };
    });
  }, [chats, drafts, outboxItems]);

  const chatsValue: ChatsContextValue = useMemo(
    () => ({
      chats: enrichedChats,
      chatMetas,
      drafts,
      outboxItems,
      totalUnread,
      isLoadingChats,
      broadcast,
      dismissBroadcast: () => setBroadcast(null),
      refreshChats,
      searchUsers: async (query) => {
        const s = sessionRef.current;
        if (!s || !query.trim()) return [];
        const res = await api.searchUsers(s.userId, query.trim());
        return res.status === 'success' && res.data ? res.data : [];
      },
      startPrivateChat: async (peerUserId) => {
        const s = sessionRef.current;
        if (!s) return null;
        const res = await api.startOrGetPrivateChat(s.userId, peerUserId, 2);
        if (res.status === 'success' && res.data) {
          await refreshChats();
          await openChat(res.data.group_id);
          return res.data.group_id;
        }
        return null;
      },
      createGroup: async (groupName) => {
        const s = sessionRef.current;
        if (!s) return null;
        const res = await api.createGroup(s.userId, groupName.trim(), 2);
        if (res.status === 'success' && res.data) {
          await refreshChats();
          return { groupId: res.data.group_id, groupCode: res.data.group_code };
        }
        return null;
      },
      joinGroup: async (code) => {
        const s = sessionRef.current;
        if (!s) return { ok: false, error: 'Not authenticated' };
        const res = await api.joinGroup(s.userId, code.trim());
        if (res.status === 'success' && res.data) {
          await refreshChats();
          return { ok: true, groupId: res.data.group_id };
        }
        return { ok: false, error: res.message };
      },
      leaveGroup: async (groupId) => {
        const s = sessionRef.current;
        if (!s) return { status: 'error', message: 'Not authenticated', data: null };
        const res = await api.leaveGroup(s.userId, groupId);
        if (res.status === 'success') {
          if (activeChatIdRef.current === groupId) closeChat();
          await refreshChats();
        }
        return res;
      },
      deleteGroup: async (groupId) => {
        const s = sessionRef.current;
        if (!s) return { status: 'error', message: 'Not authenticated', data: null };
        const res = await api.deleteGroup(s.userId, groupId);
        if (res.status === 'success') {
          if (activeChatIdRef.current === groupId) closeChat();
          await refreshChats();
        }
        return res;
      },
      createInviteLink: async (groupId) => {
        const s = sessionRef.current;
        if (!s) return { status: 'error', message: 'Not authenticated', data: null };
        return api.createInviteLink(s.userId, groupId);
      },
      togglePinChat: async (groupId) => {
        const current = new Set(settingsRef.current.pinnedChatIds);
        if (current.has(groupId)) current.delete(groupId);
        else current.add(groupId);
        const nextPinned = Array.from(current);
        await handleUpdateSettings({ pinnedChatIds: nextPinned });
        setChats((prev) => prev.map((c) => ({ ...c, isPinned: current.has(c.id) })));
      },
      setDraft: async (groupId, text) => {
        const next = await saveDraft(groupId, text);
        setDrafts(next);
      },
      cancelOutboxItem: async (clientId) => {
        await defaultOutboxManager.cancelItem(clientId);
      },
      drainOutbox: async () => {
        await defaultOutboxManager.drain(performOutboxSend);
      },
    }),
    [
      enrichedChats,
      chatMetas,
      drafts,
      outboxItems,
      totalUnread,
      isLoadingChats,
      broadcast,
      refreshChats,
      openChat,
      closeChat,
      handleUpdateSettings,
      performOutboxSend,
    ],
  );

  const activeChatValue: ActiveChatContextValue = useMemo(
    () => ({
      activeChatId,
      activeChat,
      activeChatMeta,
      messages,
      members,
      typingUsers,
      isLoadingMessages,
      activeUpload,
      lastUploadError,
      clearUploadError: () => setLastUploadError(null),
      remoteKillNotice,
      clearRemoteKillNotice: () => setRemoteKillNotice(null),
      peerTrust,
      peerDevices,
      starredMessageIds: activeChatId !== null ? starredMap[activeChatId] ?? [] : [],
      pinnedMessageIds: activeChatId !== null ? pinnedMsgMap[activeChatId] ?? [] : [],
      openChat,
      closeChat,
      refreshActiveChat: async () => {
        if (activeChatIdRef.current !== null) {
          await loadAndSyncGroupMessages(activeChatIdRef.current);
        }
      },
      sendMessage,
      sendFile,
      cancelActiveUpload,
      downloadAttachment,
      editMessage,
      deleteMessage,
      deleteMessageLocal,
      deleteZkMessage,
      clearChatHistory,
      reactToMessage,
      markViewOnceOpened,
      getMessageReadBy: async (messageId) => {
        const s = sessionRef.current;
        if (!s) return { status: 'error', message: 'Not authenticated', data: null };
        return api.getMessageReadBy(s.userId, messageId);
      },
      sendTyping,
      toggleStarMessage: async (messageId) => {
        const groupId = activeChatIdRef.current;
        if (groupId === null) return;
        const next = await toggleStarredMessage(groupId, messageId);
        setStarredMap((prev) => ({ ...prev, [groupId]: next }));
      },
      togglePinMessage: async (messageId) => {
        const groupId = activeChatIdRef.current;
        if (groupId === null) return;
        const next = await togglePinnedMessage(groupId, messageId);
        setPinnedMsgMap((prev) => ({ ...prev, [groupId]: next }));
      },
      kickMember: async (targetUserId) => {
        const s = sessionRef.current;
        const groupId = activeChatIdRef.current;
        if (!s || !groupId) return { status: 'error', message: 'No active chat', data: null };
        const res = await api.kickUser(groupId, s.userId, targetUserId);
        if (res.status === 'success') await loadAndSyncGroupMessages(groupId);
        return res;
      },
      setMemberAdmin: async (targetUserId, isAdmin) => {
        const s = sessionRef.current;
        const groupId = activeChatIdRef.current;
        if (!s || !groupId) return { status: 'error', message: 'No active chat', data: null };
        const res = await api.setAdminStatus({
          group_id: groupId,
          admin_user_id: s.userId,
          target_user_id: targetUserId,
          is_admin: isAdmin,
        });
        if (res.status === 'success') await loadAndSyncGroupMessages(groupId);
        return res;
      },
      changeGroupName: async (newName) => {
        const s = sessionRef.current;
        const groupId = activeChatIdRef.current;
        if (!s || !groupId) return { status: 'error', message: 'No active chat', data: null };
        const res = await api.changeGroupName(s.userId, groupId, newName.trim());
        if (res.status === 'success') await refreshChats();
        return res;
      },
      setAdminsOnlyChat: async (adminsOnly) => {
        const s = sessionRef.current;
        const groupId = activeChatIdRef.current;
        if (!s || !groupId) return { status: 'error', message: 'No active chat', data: null };
        const res = await api.setGroupChatMode(s.userId, groupId, adminsOnly);
        if (res.status === 'success') await loadAndSyncGroupMessages(groupId);
        return res;
      },
      setAutoDeleteMinutes: async (minutes) => {
        const groupId = activeChatIdRef.current;
        if (!groupId) return { status: 'error', message: 'No active chat', data: null };
        const res = await api.setAutoDelete(groupId, minutes);
        if (res.status === 'success') await loadAndSyncGroupMessages(groupId);
        return res;
      },
      uploadGroupPicture: async (file, onProgress) => {
        const s = sessionRef.current;
        const groupId = activeChatIdRef.current;
        if (!s || !groupId) return { status: 'error', message: 'No active chat', data: null };
        const res = await uploadGroupPictureWithProgress(s.userId, groupId, file, onProgress);
        if (res.status === 'success') {
          await refreshChats();
          await loadAndSyncGroupMessages(groupId);
        }
        return res;
      },
      removeGroupPicture: async () => {
        const s = sessionRef.current;
        const groupId = activeChatIdRef.current;
        if (!s || !groupId) return { status: 'error', message: 'No active chat', data: null };
        const res = await api.removeGroupPicture(s.userId, groupId);
        if (res.status === 'success') {
          await refreshChats();
          await loadAndSyncGroupMessages(groupId);
        }
        return res;
      },
      regenerateChatKeys: async () => {
        const s = sessionRef.current;
        const groupId = activeChatIdRef.current;
        if (!s || !groupId) return false;
        const e2eeVersion =
          chatMetasRef.current[groupId]?.e2eeVersion ??
          chatsRef.current.find((c) => c.id === groupId)?.e2ee_version ??
          2;
        if (e2eeVersion >= 2) {
          const ok = await realignChatKeys(groupId, true);
          if (ok) {
            await loadAndSyncGroupMessages(groupId, false, { skipMembers: false, skipKeySync: false });
          }
          return ok;
        }
        const res = await api.regenerateKeys(groupId, s.userId);
        if (res.status === 'success') {
          await loadAndSyncGroupMessages(groupId);
          return true;
        }
        return false;
      },
      getSafetyInfo: async (peerUserId, peerDeviceNum = 1) => {
        const orch = orchestratorRef.current;
        const target = peerUserId ?? (activeChatIdRef.current ? resolvePeerIdForGroup(activeChatIdRef.current) : null);
        if (!orch || !target) return null;
        try {
          if (!(await orch.getTrustRecord(target, peerDeviceNum))) {
            const pinned = await ensurePeerIdentityPinned(target, { deviceNum: peerDeviceNum });
            if (peerDeviceNum === 1) setPeerTrust(pinned);
          }
          if (!(await orch.hasIdentity())) {
            return null;
          }
          return await orch.getSafetyVerificationInfo(target, peerDeviceNum);
        } catch {
          return null;
        }
      },
      verifyPeerQr: async (uri, peerUserId, peerDeviceNum = 1) => {
        const orch = orchestratorRef.current;
        const target = peerUserId ?? (activeChatIdRef.current ? resolvePeerIdForGroup(activeChatIdRef.current) : null);
        if (!orch || !target) return false;
        const ok = await orch.verifyPeerQr(uri, target, peerDeviceNum);
        if (ok && peerDeviceNum === 1) {
          setPeerTrust(await orch.getTrustRecord(target, 1));
        }
        return ok;
      },
      markPeerVerified: async (peerUserId, peerDeviceNum = 1) => {
        const orch = orchestratorRef.current;
        const target = peerUserId ?? (activeChatIdRef.current ? resolvePeerIdForGroup(activeChatIdRef.current) : null);
        if (!orch || !target) return null;
        const rec = await orch.confirmVerifiedIdentity(target, Date.now(), peerDeviceNum);
        if (peerDeviceNum === 1) setPeerTrust(rec);
        return rec;
      },
      acceptPeerKeyChange: async (peerUserId, peerDeviceNum = 1) => {
        const orch = orchestratorRef.current;
        const target = peerUserId ?? (activeChatIdRef.current ? resolvePeerIdForGroup(activeChatIdRef.current) : null);
        if (!orch || !target) return null;
        const rec = await orch.acceptKeyChange(target, peerDeviceNum);
        if (peerDeviceNum === 1) setPeerTrust(rec);
        return rec;
      },
    }),
    [
      activeChatId,
      activeChat,
      activeChatMeta,
      messages,
      members,
      typingUsers,
      isLoadingMessages,
      activeUpload,
      lastUploadError,
      remoteKillNotice,
      peerTrust,
      peerDevices,
      starredMap,
      pinnedMsgMap,
      openChat,
      closeChat,
      loadAndSyncGroupMessages,
      sendMessage,
      sendFile,
      cancelActiveUpload,
      downloadAttachment,
      editMessage,
      deleteMessage,
      deleteMessageLocal,
      deleteZkMessage,
      clearChatHistory,
      reactToMessage,
      markViewOnceOpened,
      sendTyping,
      refreshChats,
      resolvePeerIdForGroup,
      ensurePeerIdentityPinned,
      realignChatKeys,
    ],
  );

  const callValue: CallContextValue = useMemo(
    () => ({
      callState,
      extendedStats,
      startCall: async (params) => {
        if (settingsRef.current.proxy.disableCallsLowLeakMode || settingsRef.current.proxy.useSocks5Proxy) {
          return false;
        }
        try {
          callPeerUserIdRef.current = params.peerUserId;
          callGroupIdRef.current = params.groupId;
          callKeysRef.current = await deriveCallKeys(params.peerUserId, params.groupId, 1);
          await rtcControllerRef.current?.startOutgoingCall(params);
          return true;
        } catch {
          return false;
        }
      },
      answerCall: async (protectIp) => {
        await rtcControllerRef.current?.answerIncomingCall(protectIp);
      },
      endCall: async () => {
        await rtcControllerRef.current?.endCall(true);
        callKeysRef.current = null;
        callKeysMapRef.current.clear();
        callPeerUserIdRef.current = null;
        callGroupIdRef.current = null;
      },
      toggleMute: () => rtcControllerRef.current?.toggleMute() ?? false,
      toggleSpeaker: () => rtcControllerRef.current?.toggleSpeaker() ?? true,
      setAudioElement: (el) => rtcControllerRef.current?.setAudioElement(el),
      listAudioOutputDevices: async () => (await rtcControllerRef.current?.listAudioOutputDevices()) ?? [],
      setAudioOutputDevice: async (id) => (await rtcControllerRef.current?.setAudioOutputDevice(id)) ?? false,
    }),
    [callState, extendedStats, deriveCallKeys],
  );

  const settingsValue: SettingsContextValue = useMemo(
    () => ({
      settings,
      backendUrl,
      cacheSizeBytes,
      isCamouflaged,
      pwaState,
      checkPwaUpdates: () => pwaService.checkForUpdates(),
      applyPwaUpdate: () => pwaService.applyUpdate(),
      installPwa: () => pwaService.promptInstall(),
      updateSettings: handleUpdateSettings,
      setBackendUrl: handleSetBackendUrl,
      setPanicCode: async (rawCode) => {
        const panicCodeHash = rawCode && rawCode.trim() ? await hashPanicCode(rawCode) : null;
        await handleUpdateSettings({ panic: { ...settingsRef.current.panic, panicCodeHash } });
      },
      setRemoteKillCode: async (rawCode) => {
        const remoteKillCodeHash = rawCode && rawCode.trim() ? await hashPanicCode(rawCode) : null;
        await handleUpdateSettings({ panic: { ...settingsRef.current.panic, remoteKillCodeHash } });
      },
      toggleCamouflage: handleToggleCamouflage,
      clearCache: async () => {
        await clearMediaCache();
        setCacheSizeBytes(0);
      },
      refreshCacheSize: async () => {
        setCacheSizeBytes(await getMediaCacheSize().catch(() => 0));
      },
      sendFeedback: async (text) => {
        const s = sessionRef.current;
        if (!s) return { status: 'error', message: 'Not authenticated', data: null };
        return api.sendFeedback({
          user_id: s.userId,
          username: s.username,
          feedback_text: text,
          app_version: '79.6-web',
          device_model: 'Browser',
          device_brand: 'Web',
          os_version: typeof navigator !== 'undefined' ? navigator.platform || 'Web' : 'Web',
        });
      },
    }),
    [
      settings,
      backendUrl,
      cacheSizeBytes,
      isCamouflaged,
      pwaState,
      handleUpdateSettings,
      handleSetBackendUrl,
      handleToggleCamouflage,
    ],
  );

  const value: AppContextValue = useMemo(
    () => ({
      apiClient: defaultApiClient,
      api,
      orchestrator: orchestratorState,
      networkQuality,
      networkRttMs,
      isPolling,
      auth: authValue,
      chats: chatsValue,
      activeChat: activeChatValue,
      call: callValue,
      settings: settingsValue,
      formatChatTitle,
      resolveMediaUrl,
    }),
    [
      orchestratorState,
      networkQuality,
      networkRttMs,
      isPolling,
      authValue,
      chatsValue,
      activeChatValue,
      callValue,
      settingsValue,
      formatChatTitle,
      resolveMediaUrl,
    ],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
};

// ==================== Exported Hooks ====================

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) {
    throw new Error('useApp must be used inside <AppProvider>');
  }
  return ctx;
}

export function useAuth(): AuthContextValue {
  return useApp().auth;
}

export function useChats(): ChatsContextValue {
  return useApp().chats;
}

export function useActiveChat(): ActiveChatContextValue {
  return useApp().activeChat;
}

export function useCallState(): CallContextValue {
  return useApp().call;
}

export function useSettings(): SettingsContextValue {
  return useApp().settings;
}
