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
  DoubleRatchetState,
  EncryptedVaultRecord,
  FileMetadataV2,
  GroupMember,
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
  meteredcaService,
  tabCamouflage,
  voiceTranscriber,
  WebRtcCallController,
  type AudioOutputDevice,
  type ExtendedCallStats,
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

export interface AuthContextValue {
  session: AuthSession | null;
  isAuthenticated: boolean;
  isBootstrapping: boolean;
  isLocked: boolean;
  isBanned: boolean;
  bannedMessage: string | null;
  maintenanceInfo: UpdateInfo | null;
  deviceId: string | null;
  hasServerIdentityWarning: boolean;
  login: (email: string, password: string) => Promise<{ ok: boolean; error?: string; panicTriggered?: boolean }>;
  registerRequestCode: (username: string, email: string, password: string) => Promise<ApiResponse<null>>;
  registerVerifyCode: (username: string, email: string, password: string, code: string) => Promise<ApiResponse<null>>;
  requestPasswordReset: (email: string) => Promise<ApiResponse<null>>;
  submitPasswordReset: (email: string, code: string, newPassword: string) => Promise<ApiResponse<null>>;
  logout: () => Promise<void>;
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
  peerTrust: TrustRecord | null;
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
  getSafetyInfo: (peerUserId?: number) => Promise<SafetyVerificationInfo | null>;
  verifyPeerQr: (uri: string, peerUserId?: number) => Promise<boolean>;
  markPeerVerified: (peerUserId?: number) => Promise<TrustRecord | null>;
  acceptPeerKeyChange: (peerUserId?: number) => Promise<TrustRecord | null>;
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
  const [peerTrust, setPeerTrust] = useState<TrustRecord | null>(null);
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
  const settingsRef = useRef<AppSettings>(settings);
  const activeChatIdRef = useRef<number | null>(null);
  const chatsRef = useRef<ChatSummary[]>([]);
  const membersRef = useRef<GroupMember[]>([]);
  const membersByGroupRef = useRef<Map<number, GroupMember[]>>(new Map());
  const chatMetasRef = useRef<Record<number, LocalChatMeta>>({});
  const legacyKeysRef = useRef<Map<number, { keyHex: string; ivHex: string }>>(new Map());
  const callKeysRef = useRef<{ keyHex: string; ivHex: string; e2eeVersion: number } | null>(null);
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
  const hasServerIdentityMismatchRef = useRef(false);

  sessionRef.current = session;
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
    membersByGroupRef.current.clear();
    lastPeerIdentitySyncRef.current.clear();
    lastSeenKillMsgIdRef.current.clear();
    lastDistIdRef.current = 0;
    hasServerIdentityMismatchRef.current = false;
    setHasServerIdentityWarning(false);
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
    return () => {
      unsubOutbox();
      unsubRtc();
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

  const checkExistingServerIdentity = useCallback(async (userId: number, orch: E2eeSessionOrchestrator) => {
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
  }, []);

  const ensurePeerIdentityPinned = useCallback(
    async (peerUserId: number, options?: { force?: boolean }): Promise<TrustRecord | null> => {
      const s = sessionRef.current;
      const orch = orchestratorRef.current;
      if (!s || !orch || peerUserId <= 0 || peerUserId === s.userId) return null;
      const cached = await orch.getTrustRecord(peerUserId);
      const now = Date.now();
      const lastSync = lastPeerIdentitySyncRef.current.get(peerUserId) ?? 0;
      if (cached && !options?.force && now - lastSync < 60_000) {
        return cached;
      }
      lastPeerIdentitySyncRef.current.set(peerUserId, now);
      try {
        const res = await api.getIdentityKeys(s.userId, [peerUserId]);
        if (res.status === 'success' && res.data && res.data.length > 0) {
          const item = res.data.find((k) => k.user_id === peerUserId);
          if (item && (await verifyRemoteIdentityKeys(item))) {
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
      return cached ?? orch.getTrustRecord(peerUserId);
    },
    [],
  );

  /**
   * Fetch peer PreKeyBundle ONLY when no healthy DR session exists (or `force: true` for rekeys).
   * Prevents burning peer OPKs on every message send / key distribution (W-NEG-1).
   */
  const ensurePeerBundle = useCallback(
    async (peerUserId: number, options?: { force?: boolean }) => {
      const s = sessionRef.current;
      const orch = orchestratorRef.current;
      if (!s || !orch || peerUserId <= 0 || peerUserId === s.userId) return undefined;
      if (!options?.force && (await orch.hasHealthyPairwiseSession(peerUserId))) {
        return undefined;
      }
      const res = await api.getPrekeyBundle(s.userId, peerUserId);
      if (res.status === 'success' && res.data) {
        return res.data;
      }
      return undefined;
    },
    [],
  );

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

  const decryptMessagePayload = useCallback(
    async (
      groupId: number,
      senderUserId: number,
      ciphertext: string,
      isPrivateChat: boolean,
      options?: { messageId?: number; isViewOnce?: boolean },
    ): Promise<{ text: string | null; fileMetadata: FileMetadataV2 | null; error: string | null }> => {
      const orch = orchestratorRef.current;
      const s = sessionRef.current;
      if (!orch || !s || !ciphertext) {
        return { text: null, fileMetadata: null, error: null };
      }
      const fallback = legacyKeysRef.current.get(groupId);
      const isOwn = senderUserId === s.userId;
      try {
        const plain = await orch.decryptAnyMessage({
          payload: ciphertext,
          peerOrSenderUserId: isOwn && isPrivateChat
            ? resolvePeerIdForGroup(groupId) ?? senderUserId
            : senderUserId,
          groupId,
          isGroup: !isPrivateChat,
          fallbackKeyHex: fallback?.keyHex,
          fallbackIvHex: fallback?.ivHex,
          isOwnMessage: isOwn,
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
    ): Promise<boolean> => {
      const s = sessionRef.current;
      const orch = orchestratorRef.current;
      if (!s || !orch || recipientUserId <= 0 || recipientUserId === s.userId) return false;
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
          let maxDistId = lastDistIdRef.current;

          for (const dist of res.data) {
            if (dist.id > maxDistId) maxDistId = dist.id;
            try {
              if (
                (dist.dist_type === 'sender_key_request' ||
                  dist.dist_type === 'pairwise_rekey_request') &&
                !(await orch.getTrustRecord(dist.sender_id))
              ) {
                await ensurePeerIdentityPinned(dist.sender_id, { force: true });
              }
              const outcome = await orch.handleKeyDistribution(dist);

              if (outcome.action === 'identity_changed') {
                if (outcome.handled) {
                  ackIds.push(dist.id);
                  if (outcome.peerTrust && activeChatIdRef.current !== null) {
                    const activePeer = resolvePeerIdForGroup(activeChatIdRef.current);
                    if (activePeer === dist.sender_id) {
                      setPeerTrust(outcome.peerTrust.record);
                    }
                  }
                } else if (outcome.reason === 'invalid' || outcome.reason === 'stale') {
                  ackIds.push(dist.id);
                }
                continue;
              }

              if (outcome.action === 'sender_key_imported') {
                ackIds.push(dist.id);
                continue;
              }

              if (outcome.action === 'sender_key_ignored') {
                if (outcome.reason === 'undecryptable') {
                  const sent = await sendSignedRecoveryNotice(
                    'sender_key_request',
                    dist.group_id,
                    dist.sender_id,
                    0,
                    true,
                  );
                  if (sent) {
                    ackIds.push(dist.id);
                  }
                } else {
                  ackIds.push(dist.id);
                }
                continue;
              }

              if (outcome.action === 'pairwise_rekey') {
                ackIds.push(dist.id);
                continue;
              }

              if (outcome.action === 'sender_key_request') {
                if (outcome.cooldownSkipped || !outcome.handled || !outcome.recoveryRequest) {
                  ackIds.push(dist.id);
                  continue;
                }
                // W-NEG-4: ACK sender_key_request ONLY AFTER fulfilling!
                const targetGroupId = outcome.recoveryRequest.groupId;
                const peerBundle = await ensurePeerBundle(dist.sender_id, {
                  force: outcome.recoveryRequest.resetPairwise,
                });
                const payload = await orch.buildEncryptedSenderKeyDistribution(
                  targetGroupId,
                  dist.sender_id,
                  peerBundle,
                );
                if (payload) {
                  const sendRes = await api.sendKeyDistribution({
                    user_id: s.userId,
                    group_id: targetGroupId,
                    recipient_id: dist.sender_id,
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
                    );
                    ackIds.push(dist.id);
                  }
                }
                continue;
              }

              if (outcome.action === 'pairwise_rekey_request') {
                if (outcome.cooldownSkipped || !outcome.handled || !outcome.recoveryRequest) {
                  ackIds.push(dist.id);
                  continue;
                }
                // W-NEG-4: Fulfill pairwise_rekey_request by initiating fresh X3DH + sending pairwise_rekey BEFORE ACKing!
                await ensurePeerIdentityPinned(dist.sender_id, { force: true });
                const freshBundle = await ensurePeerBundle(dist.sender_id, { force: true });
                if (freshBundle) {
                  await orch.initiatePairwiseSession(freshBundle);
                  const rekeyControl = await orch.createPairwiseRekeyControl();
                  const encRekey = await orch.encryptPairwiseMessage(
                    dist.sender_id,
                    JSON.stringify(rekeyControl),
                  );
                  const sendRes = await api.sendKeyDistribution({
                    user_id: s.userId,
                    group_id: dist.group_id,
                    recipient_id: dist.sender_id,
                    epoch: dist.epoch,
                    dist_type: 'pairwise_rekey',
                    payload: encRekey,
                  });
                  if (sendRes.status === 'success') {
                    ackIds.push(dist.id);
                  }
                }
                continue;
              }

              // Ignored / undecryptable pairwise_rekey or unknown dist_type
              if (dist.dist_type === 'pairwise_rekey' && outcome.reason === 'undecryptable') {
                await sendSignedRecoveryNotice(
                  'pairwise_rekey_request',
                  dist.group_id,
                  dist.sender_id,
                  0,
                  true,
                );
                ackIds.push(dist.id);
              } else {
                ackIds.push(dist.id);
              }
            } catch {
              // continue processing remaining distributions
            }
          }

          if (ackIds.length > 0) {
            await api.ackKeyDistribution(s.userId, ackIds);
          }
          if (maxDistId > lastDistIdRef.current) {
            lastDistIdRef.current = maxDistId;
            pollControllerRef.current?.advanceDistCursor(maxDistId);
            await saveLastDistIdCursor(maxDistId);
          }
        } catch {
          // non-fatal background sync
        }
      });
    },
    [ensurePeerBundle, ensurePeerIdentityPinned, resolvePeerIdForGroup, sendSignedRecoveryNotice],
  );

  const ensureGroupSenderKeyDistributed = useCallback(
    async (groupId: number, groupMembers: GroupMember[], membershipEpoch: number) => {
      const s = sessionRef.current;
      const orch = orchestratorRef.current;
      if (!s || !orch) return;
      const memberIds = groupMembers.map((m) => m.user_id);
      const { peersNeedingDistribution, state } = await orch.ensureOwnSenderKey(
        groupId,
        memberIds,
        membershipEpoch,
      );
      for (const peerId of peersNeedingDistribution) {
        try {
          const peerBundle = await ensurePeerBundle(peerId);
          const dist = await orch.buildEncryptedSenderKeyDistribution(groupId, peerId, peerBundle);
          if (!dist) continue;
          const res = await api.sendKeyDistribution({
            user_id: s.userId,
            group_id: groupId,
            recipient_id: peerId,
            epoch: membershipEpoch,
            dist_type: 'sender_key',
            payload: dist.payload,
          });
          if (res.status === 'success') {
            await orch.markSenderKeyDistributed(groupId, peerId, state.chainId, membershipEpoch);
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
        const sendersToHeal = new Set<number>();
        for (const m of msgs) {
          if (m.user_id > 0 && m.user_id !== s.userId && m.decryptionError === 'undecryptable') {
            sendersToHeal.add(m.user_id);
          }
        }
        for (const peerId of sendersToHeal) {
          const trust = await orch.getTrustRecord(peerId);
          if (trust?.trustState === 'KEY_CHANGED') continue;
          await sendSignedRecoveryNotice(
            isPrivate ? 'pairwise_rekey_request' : 'sender_key_request',
            groupId,
            peerId,
            0,
            isPrivate,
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
        if (forceRotate) {
          await orch.clearPeerSessions(peerId);
        }
        const bundle = await ensurePeerBundle(peerId, { force: true });
        if (!bundle) return false;
        await orch.initiatePairwiseSession(bundle);
        const rekey = await orch.createPairwiseRekeyControl();
        const enc = await orch.encryptPairwiseMessage(peerId, JSON.stringify(rekey));
        const res = await api.sendKeyDistribution({
          user_id: s.userId,
          group_id: groupId,
          recipient_id: peerId,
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
        for (const peerId of rotated.peersNeedingDistribution) {
          const bundle = await ensurePeerBundle(peerId);
          const dist = await orch.buildEncryptedSenderKeyDistribution(groupId, peerId, bundle);
          if (dist) {
            const res = await api.sendKeyDistribution({
              user_id: s.userId,
              group_id: groupId,
              recipient_id: peerId,
              epoch,
              dist_type: 'sender_key',
              payload: dist.payload,
            });
            if (res.status === 'success') {
              await orch.markSenderKeyDistributed(groupId, peerId, rotated.state.chainId, epoch);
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

  // ==================== Chats & Messages Loading ====================

  const refreshChats = useCallback(async () => {
    const s = sessionRef.current;
    if (!s) return;
    setIsLoadingChats(true);
    try {
      const res = await api.getUserGroups(s.userId);
      if (res.status === 'success' && res.data) {
        const pinnedSet = new Set(settingsRef.current.pinnedChatIds);
        const enriched = res.data.map((chat) => ({
          ...chat,
          isPinned: pinnedSet.has(chat.id),
        }));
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

          const msgAuthorById = new Map<number, number>();
          for (const m of data.messages) msgAuthorById.set(m.id, m.user_id);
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
              isViewOnce: msg.is_view_once,
            });
            if (hadWatermark && dec.text) {
              await checkRemoteKillTrigger(groupId, msg.id, msg.user_id, dec.text);
            }
            let decryptedReplyText: string | null = null;
            if (msg.replyToMessageContent) {
              // W-NEG-8: Resolve reply-quote author instead of assuming msg.user_id.
              const matchedByName = msg.replyToUsername
                ? fetchedMembers.find(
                    (m) => m.username.toLowerCase() === msg.replyToUsername!.toLowerCase(),
                  )?.user_id
                : undefined;
              const replyAuthorId =
                (msg.replyToMessageId ? msgAuthorById.get(msg.replyToMessageId) : undefined) ??
                matchedByName ??
                msg.user_id;
              const repDec = await decryptMessagePayload(
                groupId,
                replyAuthorId,
                msg.replyToMessageContent,
                isPrivate,
                { messageId: msg.replyToMessageId ?? undefined, isViewOnce: msg.replyToIsViewOnce },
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

  const openChat = useCallback(
    async (groupId: number) => {
      setActiveChatId(groupId);
      activeChatIdRef.current = groupId;
      setMembers(membersByGroupRef.current.get(groupId) ?? []);
      setTypingUsers([]);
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

      try {
        if (stagedFile && item.stagedFileType) {
          const uploadRes = await sendEncryptedFile({
            userId: s.userId,
            groupId: item.groupId,
            e2eeVersion,
            file: new Blob([new Uint8Array(stagedFile.bytes)], { type: stagedFile.mimeType }),
            fileName: stagedFile.fileName,
            mimeType: stagedFile.mimeType,
            messageType: item.stagedFileType,
            caption: item.text || null,
            audioDurationMs: item.stagedAudioDurationMs,
            replyToMessageId: item.replyToMessageId,
            isViewOnce: item.isViewOnce,
            mentionedUserIds: item.mentionedUserIds,
            localCacheKey: `local_${item.clientId}`,
            legacyKeyHex: legacyKeysRef.current.get(item.groupId)?.keyHex,
            legacyIvHex: legacyKeysRef.current.get(item.groupId)?.ivHex,
            cryptoHooks: {
              encryptMetadata: async (json) => {
                if (e2eeVersion >= 2) {
                  if (hasServerIdentityMismatchRef.current || !(await orch.hasIdentity())) {
                    setHasServerIdentityWarning(true);
                    throw new Error('Publish your Web E2EE keys first to avoid Android KEY_CHANGED loops.');
                  }
                  if (isPrivate) {
                    const peerId = resolvePeerIdForGroup(item.groupId);
                    if (!peerId) throw new Error('Peer user not resolved');
                    const bundle = await ensurePeerBundle(peerId);
                    return orch.encryptPairwiseMessage(peerId, json, {
                      peerBundle: bundle,
                      skipVault: item.isViewOnce,
                    });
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
                  });
                }
                const legacy = legacyKeysRef.current.get(item.groupId);
                if (!legacy) throw new Error('Missing legacy group key');
                return encryptGcm1String(json, legacy.keyHex);
              },
              encryptStream: async (plain, keyHex) => encryptCtr2Bytes(plain, keyHex),
            },
          });
          if (uploadRes.response.status === 'success') {
            return { ok: true, encryptedPayload: uploadRes.encryptedMetadata };
          }
          return { ok: false, error: uploadRes.response.message };
        }

        let encrypted = item.encryptedPayload ?? null;
        if (!encrypted) {
          if (e2eeVersion >= 2) {
            if (hasServerIdentityMismatchRef.current || !(await orch.hasIdentity())) {
              setHasServerIdentityWarning(true);
              return {
                ok: false,
                error: 'Publish your Web E2EE keys first to avoid Android KEY_CHANGED loops.',
                permanentFailure: true,
              };
            }
            if (isPrivate) {
              const peerId = resolvePeerIdForGroup(item.groupId);
              if (!peerId) throw new Error('Peer user not resolved');
              const bundle = await ensurePeerBundle(peerId);
              encrypted = await orch.encryptPairwiseMessage(peerId, item.text, {
                peerBundle: bundle,
                fallbackKeyHex: legacyKeysRef.current.get(item.groupId)?.keyHex,
                skipVault: item.isViewOnce,
              });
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
          reply_to_message_id: item.replyToMessageId,
          is_view_once: item.isViewOnce,
          mentioned_users: item.mentionedUserIds,
        });
        if (res.status === 'success') {
          if (activeChatIdRef.current === item.groupId) {
            void loadAndSyncGroupMessages(item.groupId, false, {
              skipMembers: true,
              skipKeySync: true,
            });
          }
          return { ok: true, encryptedPayload: encrypted };
        }
        return { ok: false, error: res.message };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Encryption/send error';
        const isTofuBlock = msg.toLowerCase().includes('tofu fail-closed');
        return { ok: false, error: msg, permanentFailure: isTofuBlock };
      }
    },
    [ensureGroupSenderKeyDistributed, ensurePeerBundle, loadAndSyncGroupMessages, resolvePeerIdForGroup],
  );

  useEffect(() => {
    defaultOutboxManager.setSender(performOutboxSend);
  }, [performOutboxSend]);

  // ==================== WebRTC Call Hooks Wiring ====================

  const deriveCallKeys = useCallback(
    async (peerUserId: number, groupId: number) => {
      const chat = chatsRef.current.find((c) => c.id === groupId);
      const meta = chatMetasRef.current[groupId];
      const e2eeVersion = meta?.e2eeVersion ?? chat?.e2ee_version ?? 2;
      const orch = orchestratorRef.current;
      if (orch) {
        const identity = await orch.getIdentity();
        let trust = await orch.getTrustRecord(peerUserId);
        if (!trust) {
          trust = await ensurePeerIdentityPinned(peerUserId, { force: true });
        }
        if (trust?.trustState === 'KEY_CHANGED') {
          throw new Error('Peer identity key changed (TOFU block)');
        }
        if (identity && trust) {
          const derived = await deriveLegacySharedAesKey(identity.ikDhPrivB64, trust.ikDhPubB64);
          return { ...derived, e2eeVersion };
        }
      }
      if (e2eeVersion < 2) {
        const legacy = legacyKeysRef.current.get(groupId);
        if (legacy) return { ...legacy, e2eeVersion };
      }
      throw new Error('Missing E2EE call keys');
    },
    [ensurePeerIdentityPinned],
  );

  useEffect(() => {
    const rtc = rtcControllerRef.current;
    if (!rtc) return;
    rtc.setHooks({
      encryptSignal: async (json) => {
        const keys = callKeysRef.current;
        if (!keys) throw new Error('Missing call encryption keys');
        return encryptGcm1String(json, keys.keyHex);
      },
      decryptSignal: async (encrypted) => {
        const keys = callKeysRef.current;
        if (!keys) throw new Error('Missing call encryption keys');
        // W-SEC-4: Reject unauthenticated CBC downgrade on E2EE v2 WebRTC signaling.
        return decryptDirectOrLegacy(encrypted, keys.keyHex, keys.ivHex, {
          requireGcm1: keys.e2eeVersion >= 2,
        });
      },
      sendEncryptedSignal: async (callId, type, encryptedPayload) => {
        const s = sessionRef.current;
        if (!s) return;
        await api.sendSignal({
          call_id: callId,
          sender_id: s.userId,
          type,
          payload: encryptedPayload,
        });
      },
      initiateCall: async (peerUserId, groupId) => {
        const s = sessionRef.current;
        if (!s) return -1;
        const res = await api.initiateCall(s.userId, peerUserId, groupId);
        return res.status === 'success' && res.data ? res.data.call_id : -1;
      },
      endCallRemote: async (callId) => {
        const s = sessionRef.current;
        if (!s) return;
        await api.endCall(callId, s.userId);
        callKeysRef.current = null;
      },
      onActiveCallIdChange: (callId) => {
        // Immediately abort idle unified_poll so WebRTC signaling switches to 50ms mode!
        pollControllerRef.current?.setActiveCallId(callId ?? 0);
      },
    });
  }, []);

  // ==================== Start Realtime Poll ====================

  const startRealtime = useCallback(
    (authSession: AuthSession, initialDistId = 0) => {
      if (!pollControllerRef.current) {
        pollControllerRef.current = new UnifiedPollController(api);
      }
      lastDistIdRef.current = Math.max(0, initialDistId);
      const controller = pollControllerRef.current;
      controller.start({
        userId: authSession.userId,
        deviceId: authSession.deviceId,
        initialTimestamp: formatUtcSqlTimestamp(new Date(defaultApiClient.getServerNowMs())),
        initialDistId: lastDistIdRef.current,
        handlers: {
          onIncomingCall: (incoming) => {
            if (settingsRef.current.proxy.disableCallsLowLeakMode || settingsRef.current.proxy.useSocks5Proxy) {
              return;
            }
            void (async () => {
              try {
                callKeysRef.current = await deriveCallKeys(incoming.caller_id, incoming.group_id);
              } catch {
                // W-NEG-13: Fail closed — never ring when E2EE call keys cannot be derived / KEY_CHANGED.
                callKeysRef.current = null;
                return;
              }
              rtcControllerRef.current?.prepareIncomingCall({
                callId: incoming.call_id,
                callerId: incoming.caller_id,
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
            void rtcControllerRef.current?.endCall(false);
          },
          onMessages: (newMsgs) => {
            void refreshChats();
            const currentOpen = activeChatIdRef.current;
            if (currentOpen && newMsgs.some((m) => m.group_id === currentOpen)) {
              void loadAndSyncGroupMessages(currentOpen, false, {
                skipMembers: true,
                skipKeySync: true,
              });
            }
          },
          onLatestDistId: (latest) => {
            if (latest > lastDistIdRef.current) {
              lastDistIdRef.current = latest;
              void saveLastDistIdCursor(latest).catch(() => undefined);
            }
          },
          onKeyDistributionsAvailable: () => {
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
    [deriveCallKeys, loadAndSyncGroupMessages, refreshChats, syncKeyDistributions],
  );

  // ==================== Bootstrap on Mount ====================

  const loadUserScopedHydration = useCallback(async (userId: number) => {
    setActiveStorageUser(userId);
    const [loadedSettings, loadedDrafts, loadedStarred, loadedPinned, loadedChats, loadedMetas, cacheBytes, storedDistId] =
      await Promise.all([
        loadSettings(),
        loadDrafts(),
        loadStarredMessageIds(),
        loadPinnedMessageIds(),
        loadChats(),
        loadAllChatMeta(),
        getMediaCacheSize().catch(() => 0),
        loadLastDistIdCursor().catch(() => 0),
      ]);
    const metaMap: Record<number, LocalChatMeta> = {};
    for (const m of loadedMetas) metaMap[m.groupId] = m;
    chatMetasRef.current = metaMap;
    lastDistIdRef.current = storedDistId;
    return {
      loadedSettings,
      loadedDrafts,
      loadedStarred,
      loadedPinned,
      loadedChats,
      metaMap,
      cacheBytes,
      storedDistId,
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
          setSession(loadedSession);
          const userStore = new IndexedDbCryptoStateStore(loadedSession.userId);
          cryptoStoreRef.current = userStore;
          const orch = new E2eeSessionOrchestrator(loadedSession.userId, userStore);
          orchestratorRef.current = orch;
          setOrchestratorState(orch);

          await defaultOutboxManager.init(performOutboxSend, loadedSession.userId);
          await checkExistingServerIdentity(loadedSession.userId, orch);

          if (refreshedSettings.biometricLockEnabled || refreshedSettings.pinLockEnabled) {
            setIsLocked(true);
          }

          void api.fetchUpdateInfo().catch(() => undefined);
          void api.getBroadcast().then((b) => {
            if (!cancelled && b.status === 'success' && b.data?.isActive) setBroadcast(b.data);
          }).catch(() => undefined);
          void refreshChats();
          void syncKeyDistributions(0);
          void defaultOutboxManager.drain(performOutboxSend);
          startRealtime(loadedSession, hydrated.storedDistId);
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
      const res = await api.login({ email: email.trim(), password, device_id: devId });
      if (res.status === 'banned') {
        await handleBanned(res.message);
        return { ok: false, error: res.message };
      }
      if (res.status !== 'success' || !res.data) {
        return { ok: false, error: res.message || 'Login failed' };
      }
      const newSession: AuthSession = {
        userId: res.data.user_id,
        username: res.data.username,
        email: email.trim(),
        token: res.data.token,
        profilePictureUrl: res.data.profile_picture_url,
        isBetaTester: res.data.is_beta_tester,
        deviceId: devId,
        createdAt: Date.now(),
      };
      await saveAuthSession(newSession);
      const hydrated = await loadUserScopedHydration(newSession.userId);
      setSettings(hydrated.loadedSettings);
      setDrafts(hydrated.loadedDrafts);
      setStarredMap(hydrated.loadedStarred);
      setPinnedMsgMap(hydrated.loadedPinned);
      setChats(hydrated.loadedChats);
      setChatMetas(hydrated.metaMap);
      setCacheSizeBytes(hydrated.cacheBytes);

      sessionRef.current = newSession;
      setSession(newSession);
      setIsBanned(false);
      setBannedMessage(null);
      setIsLocked(false);

      const userStore = new IndexedDbCryptoStateStore(newSession.userId);
      cryptoStoreRef.current = userStore;
      const orch = new E2eeSessionOrchestrator(newSession.userId, userStore);
      orchestratorRef.current = orch;
      setOrchestratorState(orch);
      await defaultOutboxManager.init(performOutboxSend, newSession.userId);
      await checkExistingServerIdentity(newSession.userId, orch);
      await refreshChats();
      void syncKeyDistributions(0);
      void defaultOutboxManager.drain(performOutboxSend);
      void api.fetchUpdateInfo().catch(() => undefined);
      void api.getBroadcast().then((b) => {
        if (b.status === 'success' && b.data?.isActive) setBroadcast(b.data);
      }).catch(() => undefined);
      startRealtime(newSession, hydrated.storedDistId);
      void api.setUserStatus(
        newSession.userId,
        'online',
        hydrated.loadedSettings.privacy.hideOnlineStatus,
      ).catch(() => undefined);

      return { ok: true };
    },
    [
      checkExistingServerIdentity,
      deviceId,
      handleBanned,
      loadUserScopedHydration,
      performOutboxSend,
      refreshChats,
      startRealtime,
      syncKeyDistributions,
      triggerPanicWipe,
    ],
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

  const logout = useCallback(async () => {
    stopRealtime();
    const s = sessionRef.current;
    if (s) {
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
    if (hasServerIdentityWarning && !forceOverwrite) return false;
    const ensured = await orch.ensureLocalKeys();
    const res = await api.uploadKeyBundle(ensured.uploadPayload);
    if (res.status === 'success') {
      hasServerIdentityMismatchRef.current = false;
      setHasServerIdentityWarning(false);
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
      // W-NEG-12: Broadcast identity_changed notices to ALL chat peers (both 1-to-1 and groups).
      const notice = await orch.createMyIdentityChangedNotice(now);
      const noticeJson = JSON.stringify(notice);
      const notifiedPeers = new Set<number>();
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
          if (m.user_id <= 0 || m.user_id === s.userId || notifiedPeers.has(m.user_id)) continue;
          notifiedPeers.add(m.user_id);
          await orch.clearPeerSessions(m.user_id);
          void api
            .sendKeyDistribution({
              user_id: s.userId,
              group_id: chat.id,
              recipient_id: m.user_id,
              epoch: chat.membership_epoch,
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

      const chat = chatsRef.current.find((c) => c.id === groupId);
      const meta = chatMetasRef.current[groupId];
      const isPrivate = chat?.is_private_chat ?? meta?.isPrivateChat ?? false;
      const e2eeVersion = meta?.e2eeVersion ?? chat?.e2ee_version ?? 2;
      const fileName = options?.fileName ?? (file instanceof File ? file.name : 'attachment.bin');
      const abort = new AbortController();
      uploadAbortRef.current = abort;

      const localId = `up_${Date.now()}`;
      setActiveUpload({
        localId,
        groupId,
        fileName,
        percent: 0,
        loadedBytes: 0,
        totalBytes: file.size,
        cancellable: true,
      });

      try {
        const result = await sendEncryptedFile({
          userId: s.userId,
          groupId,
          e2eeVersion,
          file,
          fileName,
          mimeType: options?.mimeType,
          messageType: options?.messageType,
          caption: options?.caption,
          audioDurationMs: options?.audioDurationMs,
          replyToMessageId: options?.replyTo?.id ?? null,
          isViewOnce: options?.isViewOnce,
          mentionedUserIds: options?.mentionedUserIds,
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
                if (hasServerIdentityMismatchRef.current || !(await orch.hasIdentity())) {
                  setHasServerIdentityWarning(true);
                  throw new Error('Publish your Web E2EE keys first to avoid Android KEY_CHANGED loops.');
                }
                if (isPrivate) {
                  const peerId = resolvePeerIdForGroup(groupId);
                  if (!peerId) throw new Error('Peer user not resolved');
                  const bundle = await ensurePeerBundle(peerId);
                  return orch.encryptPairwiseMessage(peerId, json, {
                    peerBundle: bundle,
                    skipVault: options?.isViewOnce,
                  });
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
                });
              }
              const legacy = legacyKeysRef.current.get(groupId);
              if (!legacy) throw new Error('Missing legacy group key');
              return encryptGcm1String(json, legacy.keyHex);
            },
            encryptStream: async (plain, keyHex) => encryptCtr2Bytes(plain, keyHex),
          },
        });
        if (result.response.status === 'success') {
          await loadAndSyncGroupMessages(groupId);
          setCacheSizeBytes(await getMediaCacheSize().catch(() => 0));
          return true;
        }
        return false;
      } catch (err) {
        if (err instanceof ApiError && err.status === 'aborted') return false;
        return false;
      } finally {
        uploadAbortRef.current = null;
        setActiveUpload(null);
      }
    },
    [ensurePeerBundle, loadAndSyncGroupMessages, resolvePeerIdForGroup],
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
        if (hasServerIdentityMismatchRef.current || !(await orch.hasIdentity())) {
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
      const encrypted = await encryptForActiveChat(newText.trim());
      const res = await api.editMessage(s.userId, messageId, encrypted);
      if (res.status === 'success') {
        await loadAndSyncGroupMessages(groupId, false, { skipMembers: true, skipKeySync: true });
      }
      return res;
    },
    [encryptForActiveChat, loadAndSyncGroupMessages],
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
      hasServerIdentityWarning,
      login,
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
      hasServerIdentityWarning,
      login,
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

  const chatsValue: ChatsContextValue = useMemo(
    () => ({
      chats,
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
      chats,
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
      peerTrust,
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
      getSafetyInfo: async (peerUserId) => {
        const orch = orchestratorRef.current;
        const target = peerUserId ?? (activeChatIdRef.current ? resolvePeerIdForGroup(activeChatIdRef.current) : null);
        if (!orch || !target) return null;
        try {
          if (!(await orch.getTrustRecord(target))) {
            const pinned = await ensurePeerIdentityPinned(target);
            setPeerTrust(pinned);
          }
          if (!(await orch.hasIdentity())) {
            return null;
          }
          return await orch.getSafetyVerificationInfo(target);
        } catch {
          return null;
        }
      },
      verifyPeerQr: async (uri, peerUserId) => {
        const orch = orchestratorRef.current;
        const target = peerUserId ?? (activeChatIdRef.current ? resolvePeerIdForGroup(activeChatIdRef.current) : null);
        if (!orch || !target) return false;
        const ok = await orch.verifyPeerQr(uri, target);
        if (ok) {
          setPeerTrust(await orch.getTrustRecord(target));
        }
        return ok;
      },
      markPeerVerified: async (peerUserId) => {
        const orch = orchestratorRef.current;
        const target = peerUserId ?? (activeChatIdRef.current ? resolvePeerIdForGroup(activeChatIdRef.current) : null);
        if (!orch || !target) return null;
        const rec = await orch.confirmVerifiedIdentity(target);
        setPeerTrust(rec);
        return rec;
      },
      acceptPeerKeyChange: async (peerUserId) => {
        const orch = orchestratorRef.current;
        const target = peerUserId ?? (activeChatIdRef.current ? resolvePeerIdForGroup(activeChatIdRef.current) : null);
        if (!orch || !target) return null;
        const rec = await orch.acceptKeyChange(target);
        setPeerTrust(rec);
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
      peerTrust,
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
          callKeysRef.current = await deriveCallKeys(params.peerUserId, params.groupId);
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
          app_version: '79.1-web',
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
