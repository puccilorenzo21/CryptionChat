import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Download, Lock, ShieldAlert, ShieldCheck } from 'lucide-react';
import type {
  ChatSummary,
  MainNavTab,
  Message,
  PollinationsModelId,
  PredefinedBackground,
  SafetyVerificationInfo,
  StickerItem,
  ThemeMode,
  TranscriptionModelId,
  UpdateInfo,
} from './types';
import { computeIdentityFingerprint, parseDeviceLinkQrUri, sha256Hex } from './crypto';
import { useApp } from './state';
import {
  clearStickerPacks,
  deleteMediaCache,
  getCryptoRecord,
  getMediaCache,
  listCryptoRecordKeys,
  loadAllStickerPacks,
  saveMediaCache,
  saveStickerPack,
} from './storage';
import { t as i18nT } from './i18n/strings';
import { I18nProvider } from './components/common/i18n';
import {
  audioRecorder,
  clearWebAuthnCredential,
  detectStickerMimeType,
  exportStickerPackToZip,
  generateAiImage,
  getPinLockoutRemainingMs,
  getStoredLockPinHash,
  hashLockPin,
  importStickerPackFromZip,
  installScreenshotDeterrent,
  isWebAuthnSupported,
  matchesHotkey,
  recordPinAttemptResult,
  registerWebAuthnBiometric,
  saveStoredLockPinHash,
  ThreeTapDetector,
  translateText,
  triggerZipDownload,
  verifyLockPin,
  verifyWebAuthnBiometric,
  voiceTranscriber,
} from './services';
import { requestNotificationPermission } from './services/notifications';
import {
  deleteTranscriptionModel,
  downloadTranscriptionModel,
  getCachedTranscriptionModelIds,
  isNeuralModelDownloadSupported,
} from './services/transcriber';
import { AuthScreen, type QrLinkSession } from './components/auth/AuthScreen';
import { BannedScreen } from './components/system/BannedScreen';
import { MaintenanceScreen } from './components/system/MaintenanceScreen';
import { LockScreen } from './components/system/LockScreen';
import { GlobalBanners } from './components/system/GlobalBanners';
import { Sidebar } from './components/main/Sidebar';
import { SearchUserModal } from './components/main/SearchUserModal';
import { CreateGroupModal } from './components/main/CreateGroupModal';
import { GroupInviteModal } from './components/main/GroupInviteModal';
import { UpdateChangelogModal } from './components/main/UpdateChangelogModal';
import { BugReportModal } from './components/main/BugReportModal';
import { ChatRoom, type OutboxBubbleItem } from './components/chat/ChatRoom';
import { ChatBackgroundModal, type BackgroundScope } from './components/chat/ChatBackgroundModal';
import { MediaViewerModal } from './components/chat/MediaViewerModal';
import { AiImageModal } from './components/chat/AiImageModal';
import { StickerModal } from './components/chat/StickerModal';
import { GroupInfoDrawer } from './components/modals/GroupInfoDrawer';
import { ProfileModal } from './components/modals/ProfileModal';
import { SafetyVerificationModal, type PeerDeviceBadge } from './components/modals/SafetyVerificationModal';
import { SettingsModal, type LinkedDeviceEntry, type SettingsTabSection } from './components/modals/SettingsModal';
import { CallOverlay } from './components/modals/CallOverlay';
import { CameraCaptureModal } from './components/common/CameraCaptureModal';
import { ConfirmModal } from './components/common/ConfirmModal';
import { DiagnosticsModal } from './components/common/DiagnosticsModal';
import { ErrorBoundary } from './components/common/ErrorBoundary';
import { QrScannerModal } from './components/common/QrScannerModal';
import { ImageEditorModal } from './components/common/ImageEditorModal';
import { DecoyScreen } from './components/common/DecoyScreen';
import { Modal } from './components/common/Modal';
import { ToastContainer, type ToastMessage } from './components/common/ToastContainer';
import { applyGlassmorphismVars, getChatDisplayName, parseUtcTimestamp, resolveMediaUrl } from './components/common/format';

const APP_VERSION = '79.6 (beta)';
const APP_VERSION_CODE = 79;
const JOIN_CODE_RE = /^[A-Za-z0-9_-]{4,64}$/;

interface ConfirmDialogState {
  open: boolean;
  title: string;
  message: React.ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  requireTypedMatch?: string[];
  typedPlaceholder?: string;
  onConfirm: () => void | Promise<void>;
}

function randomShortId(prefix: string): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return `${prefix}_${Date.now()}_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function revokeObjectUrlIfBlob(url: string | null | undefined): void {
  if (url && url.startsWith('blob:')) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }
}

export const App: React.FC = () => {
  return (
    <ErrorBoundary>
      <AppInner />
    </ErrorBoundary>
  );
};

const AppInner: React.FC = () => {
  const app = useApp();
  const { auth, chats, activeChat, call, settings: settingsCtx, api, networkQuality, isPolling } = app;
  const s = settingsCtx.settings;
  const it = s.language === 'it';
  const tr = useCallback((key: Parameters<typeof i18nT>[1]) => i18nT(s.language, key), [s.language]);
  const loc = useCallback((en: string, itText: string) => (it ? itText : en), [it]);

  // Navigation & modal state
  const [navTab, setNavTab] = useState<MainNavTab>('chats');
  const [searchOpen, setSearchOpen] = useState(false);
  const [addGroupOpen, setAddGroupOpen] = useState(false);
  const [qrScanMode, setQrScanMode] = useState<'global' | 'safety' | 'link_device' | null>(null);
  const [inviteChat, setInviteChat] = useState<ChatSummary | null>(null);
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [bugReportOpen, setBugReportOpen] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [groupDrawerOpen, setGroupDrawerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsTabSection>('security');
  const [bgModalOpen, setBgModalOpen] = useState(false);
  const [bgIsChatContext, setBgIsChatContext] = useState(false);
  const [aiModalTarget, setAiModalTarget] = useState<'chat' | 'avatar' | 'group' | 'bg_home' | 'bg_chat' | 'bg_both' | null>(null);
  const [stickerOpen, setStickerOpen] = useState(false);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [editorFile, setEditorFile] = useState<File | null>(null);
  const [confirmState, setConfirmState] = useState<ConfirmDialogState>({
    open: false,
    title: '',
    message: '',
    onConfirm: () => undefined,
  });
  const [safetyModal, setSafetyModal] = useState<{
    open: boolean;
    peerUserId?: number;
    info: SafetyVerificationInfo | null;
    peerDevices: PeerDeviceBadge[];
    name: string;
  }>({
    open: false,
    info: null,
    peerDevices: [],
    name: '',
  });
  const [mediaViewer, setMediaViewer] = useState<{
    open: boolean;
    url: string | null;
    type: 'image' | 'video' | 'audio' | 'text' | 'file';
    name?: string;
    fileSize?: number | null;
    textContent?: string | null;
    isViewOnce?: boolean;
    messageId?: number;
  }>({ open: false, url: null, type: 'image' });

  // Runtime caches & UI state
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [privacyBlurred, setPrivacyBlurred] = useState(false);
  const [avatarUploadProgress, setAvatarUploadProgress] = useState<number | null>(null);
  const [predefinedBgs, setPredefinedBgs] = useState<PredefinedBackground[]>([]);
  const [bgUrls, setBgUrls] = useState<{ home: string | null; chat: string | null; perChat: Record<number, { url: string; isVideo: boolean }> }>({
    home: null,
    chat: null,
    perChat: {},
  });
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [mediaUrls, setMediaUrls] = useState<Record<number, string>>({});
  const [downloadProgress, setDownloadProgress] = useState<Record<number, number>>({});
  const [transcripts, setTranscripts] = useState<Record<number, string>>({});
  const [transcribingIds, setTranscribingIds] = useState<Record<number, boolean>>({});
  const [translations, setTranslations] = useState<Record<number, string>>({});
  const [myFingerprintHex, setMyFingerprintHex] = useState<string | null>(null);
  const [diagCounts, setDiagCounts] = useState<{ sessions?: number; prekeys?: number }>({});
  const [userCoords, setUserCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [dictating, setDictating] = useState(false);

  // Transcription model cache state
  const [modelCacheSizes, setModelCacheSizes] = useState<Record<string, number>>({});
  const [modelDownloading, setModelDownloading] = useState(false);
  const [modelDownloadPct, setModelDownloadPct] = useState(0);

  // Linked devices UI state
  const [devicesLoading, setDevicesLoading] = useState(false);

  // Stickers
  const [stickers, setStickers] = useState<StickerItem[]>([]);
  const stickerBlobsRef = useRef<Map<string, Blob>>(new Map());
  const [stickerUrls, setStickerUrls] = useState<Record<string, string>>({});

  // Audio recording state
  const [recActive, setRecActive] = useState(false);
  const [recLocked, setRecLocked] = useState(false);
  const [recDurationMs, setRecDurationMs] = useState(0);
  const [recLevels, setRecLevels] = useState<number[]>([]);

  // Audio output devices for call overlay
  const [outputDevices, setOutputDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedOutputId, setSelectedOutputId] = useState('');
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);

  const mediaUrlsRef = useRef<Record<number, string>>({});
  const bgUrlsRef = useRef<{ home: string | null; chat: string | null; perChat: Record<number, { url: string; isVideo: boolean }> }>({
    home: null,
    chat: null,
    perChat: {},
  });
  const stickerUrlsRef = useRef<Record<string, string>>({});
  const autoDownloadFailuresRef = useRef<Map<number, { count: number; nextRetryAt: number }>>(new Map());
  const inflightMediaDownloadsRef = useRef<Set<number>>(new Set());
  const threeTapRef = useRef<ThreeTapDetector>(new ThreeTapDetector(3, 900));

  const openConfirm = useCallback((cfg: Omit<ConfirmDialogState, 'open'>) => {
    setConfirmState({ ...cfg, open: true });
  }, []);

  useEffect(() => {
    mediaUrlsRef.current = mediaUrls;
  }, [mediaUrls]);
  useEffect(() => {
    bgUrlsRef.current = bgUrls;
  }, [bgUrls]);
  useEffect(() => {
    stickerUrlsRef.current = stickerUrls;
  }, [stickerUrls]);

  const toast = useCallback((text: string, kind: ToastMessage['kind'] = 'info') => {
    const id = randomShortId('t');
    setToasts((prev) => [...prev.slice(-3), { id, text, kind }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3400);
  }, []);

  // Surface upload errors & remote-kill web notices from AppContext
  useEffect(() => {
    if (activeChat.lastUploadError) {
      toast(activeChat.lastUploadError, 'error');
      activeChat.clearUploadError();
    }
  }, [activeChat.lastUploadError, activeChat.clearUploadError, toast]);

  useEffect(() => {
    if (activeChat.remoteKillNotice) {
      toast(activeChat.remoteKillNotice, 'info');
      activeChat.clearRemoteKillNotice();
    }
  }, [activeChat.remoteKillNotice, activeChat.clearRemoteKillNotice, toast]);

  // Wire remote audio element for WebRTC calls
  useEffect(() => {
    call.setAudioElement(remoteAudioRef.current);
  }, [call]);

  // Apply glassmorphism CSS custom properties live
  useEffect(() => {
    applyGlassmorphismVars(s.glass, s.bgOpacity);
  }, [s.glass, s.bgOpacity]);

  // Subscribe to Voice Recorder state
  useEffect(() => {
    return audioRecorder.subscribe((st) => {
      setRecActive(st.isRecording);
      setRecLocked(st.isLocked);
      setRecDurationMs(st.durationMs);
      setRecLevels(st.waveformBars);
    });
  }, []);

  // Refresh transcription model cache sizes when audio settings open
  useEffect(() => {
    if (!settingsOpen || settingsSection !== 'audio') return;
    void getCachedTranscriptionModelIds().then(setModelCacheSizes).catch(() => {});
  }, [settingsOpen, settingsSection]);

  // Note: Desktop notifications & mention chime are emitted directly by AppContext on incoming messages.

  // Persist helper for sticker pack metadata inside encrypted IndexedDB
  const persistStickerPack = useCallback(async (items: StickerItem[]) => {
    const now = Date.now();
    await saveStickerPack({
      id: 'default_pack',
      name: 'CryptionChat Stickers',
      stickers: items,
      createdAt: now,
      updatedAt: now,
    });
  }, []);

  // Wipe all volatile UI state, blob URLs, sticker/media/transcript caches on logout or account switch
  const activeUserId = auth.session?.userId ?? null;
  const prevUserIdRef = useRef<number | null>(null);
  useEffect(() => {
    if (prevUserIdRef.current !== null && prevUserIdRef.current !== activeUserId) {
      for (const u of Object.values(mediaUrlsRef.current)) revokeObjectUrlIfBlob(u);
      revokeObjectUrlIfBlob(bgUrlsRef.current.home);
      revokeObjectUrlIfBlob(bgUrlsRef.current.chat);
      for (const entry of Object.values(bgUrlsRef.current.perChat)) revokeObjectUrlIfBlob(entry.url);
      for (const u of Object.values(stickerUrlsRef.current)) revokeObjectUrlIfBlob(u);
      stickerBlobsRef.current.clear();
      autoDownloadFailuresRef.current.clear();
      inflightMediaDownloadsRef.current.clear();
      setMediaUrls({});
      setDownloadProgress({});
      setTranscripts({});
      setTranscribingIds({});
      setTranslations({});
      setMyFingerprintHex(null);
      setStickers([]);
      setStickerUrls({});
      setBgUrls({ home: null, chat: null, perChat: {} });
      setSafetyModal({ open: false, info: null, peerDevices: [], name: '' });
      setMediaViewer({ open: false, url: null, type: 'image' });
      setDictating(false);
    }
    prevUserIdRef.current = activeUserId;
  }, [activeUserId]);

  // Revoke remaining blob URLs on unmount
  useEffect(() => {
    return () => {
      for (const u of Object.values(mediaUrlsRef.current)) revokeObjectUrlIfBlob(u);
      revokeObjectUrlIfBlob(bgUrlsRef.current.home);
      revokeObjectUrlIfBlob(bgUrlsRef.current.chat);
      for (const entry of Object.values(bgUrlsRef.current.perChat)) revokeObjectUrlIfBlob(entry.url);
      for (const u of Object.values(stickerUrlsRef.current)) revokeObjectUrlIfBlob(u);
      voiceTranscriber.stopLiveDictation();
    };
  }, []);

  // Hydrate persisted sticker pack + encrypted transcripts per authenticated user
  useEffect(() => {
    if (!activeUserId) return;
    let cancelled = false;
    void (async () => {
      try {
        const storedTranscripts = await voiceTranscriber.hydrateFromEncryptedStorage();
        if (!cancelled) {
          const mapped: Record<number, string> = {};
          for (const [k, v] of Object.entries(storedTranscripts)) {
            const numId = Number(k);
            if (Number.isInteger(numId) && v?.text) mapped[numId] = v.text;
          }
          setTranscripts(mapped);
        }
      } catch {
        // ignore transcript hydration errors
      }
      try {
        const packs = await loadAllStickerPacks();
        const loadedItems: StickerItem[] = [];
        const loadedUrls: Record<string, string> = {};
        for (const pack of packs) {
          for (const st of pack.stickers) {
            const cached = await getMediaCache(st.blobKey);
            if (!cached) continue;
            const copy = new Uint8Array(cached.bytes.byteLength);
            copy.set(cached.bytes);
            const blob = new Blob([copy.buffer], { type: cached.mimeType || st.mimeType });
            stickerBlobsRef.current.set(st.id, blob);
            loadedUrls[st.id] = URL.createObjectURL(blob);
            loadedItems.push(st);
          }
        }
        if (!cancelled && loadedItems.length > 0) {
          setStickers(loadedItems);
          setStickerUrls(loadedUrls);
        } else if (cancelled) {
          for (const u of Object.values(loadedUrls)) revokeObjectUrlIfBlob(u);
        }
      } catch {
        // ignore IDB hydration errors
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeUserId]);

  useEffect(() => {
    if (!activeUserId) return;
    let cancelled = false;
    const hydrateBg = async (key: string | null | undefined): Promise<{ url: string; isVideo: boolean } | null> => {
      if (!key) return null;
      if (key.startsWith('http://') || key.startsWith('https://')) {
        const safe = resolveMediaUrl(key);
        if (!safe) return null;
        return { url: safe, isVideo: /\.(mp4|webm|mkv)(\?|$)/i.test(safe) };
      }
      const cached = await getMediaCache(key).catch(() => null);
      if (!cached) return null;
      const copy = new Uint8Array(cached.bytes.byteLength);
      copy.set(cached.bytes);
      const blob = new Blob([copy.buffer], { type: cached.mimeType });
      return { url: URL.createObjectURL(blob), isVideo: cached.mimeType.startsWith('video/') };
    };
    void (async () => {
      const home = await hydrateBg(s.globalHomeBgKey);
      const chatBg = await hydrateBg(s.globalChatBgKey);
      const perChat: Record<number, { url: string; isVideo: boolean }> = {};
      for (const [cid, bgKey] of Object.entries(s.perChatBgKeys || {})) {
        const entry = await hydrateBg(bgKey);
        if (entry) perChat[Number(cid)] = entry;
      }
      if (!cancelled) {
        setBgUrls((prev) => {
          if (prev.home && prev.home !== home?.url) revokeObjectUrlIfBlob(prev.home);
          if (prev.chat && prev.chat !== chatBg?.url) revokeObjectUrlIfBlob(prev.chat);
          for (const [k, v] of Object.entries(prev.perChat)) {
            if (perChat[Number(k)]?.url !== v.url) revokeObjectUrlIfBlob(v.url);
          }
          return { home: home?.url ?? null, chat: chatBg?.url ?? null, perChat };
        });
      } else {
        revokeObjectUrlIfBlob(home?.url);
        revokeObjectUrlIfBlob(chatBg?.url);
        for (const v of Object.values(perChat)) revokeObjectUrlIfBlob(v.url);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeUserId, s.globalHomeBgKey, s.globalChatBgKey, s.perChatBgKeys]);

  // Load predefined backgrounds & update info once authenticated
  useEffect(() => {
    if (!auth.isAuthenticated) return;
    api.fetchPredefinedBackgrounds().then(setPredefinedBgs).catch(() => {});
    api.fetchUpdateInfo().then((info) => {
      if (info && info.versionCode > APP_VERSION_CODE) setUpdateInfo(info);
    }).catch(() => {});
  }, [auth.isAuthenticated, api]);

  // Handle join deep link (?code=...)
  useEffect(() => {
    if (!auth.isAuthenticated) return;
    const params = new URLSearchParams(window.location.search);
    const joinCode = params.get('code')?.trim();
    if (joinCode) {
      window.history.replaceState({}, '', window.location.pathname);
      if (!JOIN_CODE_RE.test(joinCode)) {
        toast(loc('Invalid invite code', 'Codice invito non valido'), 'error');
        return;
      }
      void chats.joinGroup(joinCode).then((res) => {
        if (res.ok && res.groupId) {
          toast(loc('Joined group!', 'Entrato nel gruppo!'), 'success');
          void activeChat.openChat(res.groupId);
        } else if (res.error) {
          toast(res.error, 'error');
        }
      });
    }
  }, [auth.isAuthenticated]);

  // Load own fingerprint + safe E2EE counts for Profile QR & Diagnostics
  useEffect(() => {
    if ((!profileOpen && !diagnosticsOpen) || !app.orchestrator || !auth.session) return;
    const uid = auth.session.userId;
    app.orchestrator
      .getIdentity()
      .then((id) => (id ? computeIdentityFingerprint(uid, id.ikSignPubB64, id.ikDhPubB64) : null))
      .then(setMyFingerprintHex)
      .catch(() => {});
    if (diagnosticsOpen) {
      void (async () => {
        try {
          const drKeys = await listCryptoRecordKeys(`u${uid}_dr_`);
          const opks = (await getCryptoRecord<unknown[]>(`u${uid}_opk_pool`)) ?? [];
          setDiagCounts({ sessions: drKeys.length, prekeys: opks.length });
        } catch {
          setDiagCounts({});
        }
      })();
    }
  }, [profileOpen, diagnosticsOpen, app.orchestrator, auth.session]);

  // Load audio output devices during active calls
  useEffect(() => {
    if (call.callState.status === 'idle') return;
    call.listAudioOutputDevices().then((list) => {
      setOutputDevices(
        list.map((d) => ({
          deviceId: d.deviceId,
          kind: 'audiooutput' as MediaDeviceKind,
          label: d.label,
          groupId: '',
          toJSON: () => d,
        })),
      );
    }).catch(() => {});
  }, [call.callState.status, call]);

  // Global keyboard shortcuts (Ctrl+K search, Panic Hotkey) & screenshot deterrent
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (auth.isAuthenticated) setSearchOpen(true);
        return;
      }
      if (s.panic.panicHotkey && matchesHotkey(e, s.panic.panicHotkey)) {
        e.preventDefault();
        settingsCtx.toggleCamouflage(true);
      }
    };
    window.addEventListener('keydown', onKey);
    const cleanupDeterrent = installScreenshotDeterrent({
      enablePrivacyCurtain: s.panic.blurOnUnfocus,
      detectShortcuts: s.panic.blurOnUnfocus,
      onCurtainChange: (hidden: boolean) => setPrivacyBlurred(hidden),
      onShortcutDetected: () => {
        if (s.panic.blurOnUnfocus) {
          toast(loc('Capture shortcut detected — screen protected.', 'Cattura schermo rilevata — contenuto oscurato.'), 'error');
        }
      },
    });
    return () => {
      window.removeEventListener('keydown', onKey);
      cleanupDeterrent();
    };
  }, [auth.isAuthenticated, s.panic.panicHotkey, s.panic.blurOnUnfocus, settingsCtx, toast, loc]);

  // Derive failed outbox chat IDs & active chat outbox bubbles directly from AppContext
  const failedOutboxChatIds = useMemo(() => {
    const ids = new Set<number>();
    for (const item of chats.outboxItems) {
      if (item.status === 0 && item.lastError) ids.add(item.groupId);
    }
    return ids;
  }, [chats.outboxItems]);

  const activeOutboxBubbles = useMemo<OutboxBubbleItem[]>(() => {
    if (!activeChat.activeChatId) return [];
    return chats.outboxItems
      .filter((i) => i.groupId === activeChat.activeChatId && i.status === 0)
      .map((i) => ({
        id: i.clientId,
        text: i.text || (i.stagedFileName ? `📎 ${i.stagedFileName}` : loc('Attachment', 'Allegato')),
        createdAt: i.createdAt,
        status: i.lastError ? 'failed' : 'queued',
        error: i.lastError,
      }));
  }, [chats.outboxItems, activeChat.activeChatId, loc]);

  const linkedDeviceEntries = useMemo<LinkedDeviceEntry[]>(
    () =>
      auth.linkedDevices.map((d) => ({
        deviceNum: d.device_num,
        platform: d.platform,
        deviceLabel: d.device_label,
        isPrimary: d.is_primary,
        isCurrent: d.is_current,
        isOnline: d.is_online,
        lastSeen: d.last_seen,
        certified: d.certified,
      })),
    [auth.linkedDevices],
  );

  const peerDeviceBadges = useMemo<PeerDeviceBadge[]>(
    () =>
      activeChat.peerDevices.map((d) => ({
        deviceNum: d.device_num,
        platform: d.platform,
        isPrimary: d.is_primary,
        certified: d.certified,
      })),
    [activeChat.peerDevices],
  );

  const pwaState = settingsCtx.pwaState;

  const currentChat = activeChat.activeChat;
  const activeBgEntry = currentChat ? bgUrls.perChat[currentChat.id] : null;
  const effectiveChatBgUrl = activeBgEntry?.url || bgUrls.chat || null;
  const effectiveChatBgIsVideo = activeBgEntry?.isVideo || false;

  const ensureMediaLoaded = useCallback(
    async (msg: Message, options?: { cacheUrl?: boolean }): Promise<string | null> => {
      if (!msg.is_view_once && mediaUrls[msg.id]) return mediaUrls[msg.id];
      if (!msg.file_id) return null;
      if (inflightMediaDownloadsRef.current.has(msg.id)) return null;
      inflightMediaDownloadsRef.current.add(msg.id);
      try {
        const res = await activeChat.downloadAttachment(msg, (pct) => {
          setDownloadProgress((prev) => {
            const next = { ...prev };
            if (pct === null) delete next[msg.id];
            else next[msg.id] = pct;
            return next;
          });
        });
        autoDownloadFailuresRef.current.delete(msg.id);
        if (!msg.is_view_once && options?.cacheUrl !== false) {
          setMediaUrls((prev) => ({ ...prev, [msg.id]: res.url }));
        }
        return res.url;
      } catch (err) {
        const prev = autoDownloadFailuresRef.current.get(msg.id) ?? { count: 0, nextRetryAt: 0 };
        const count = prev.count + 1;
        autoDownloadFailuresRef.current.set(msg.id, {
          count,
          nextRetryAt: Date.now() + Math.min(60_000, count * 10_000),
        });
        toast(err instanceof Error ? err.message : loc('Download failed', 'Download fallito'), 'error');
        return null;
      } finally {
        inflightMediaDownloadsRef.current.delete(msg.id);
      }
    },
    [mediaUrls, activeChat, toast, loc],
  );

  // Auto-download images/audio when setting enabled (with failure cap & backoff)
  useEffect(() => {
    if (!s.privacy.autoDownloadMedia || !currentChat) return;
    const now = Date.now();
    for (const msg of activeChat.messages) {
      if (
        msg.is_view_once ||
        !msg.file_id ||
        mediaUrls[msg.id] ||
        downloadProgress[msg.id] !== undefined ||
        inflightMediaDownloadsRef.current.has(msg.id)
      ) {
        continue;
      }
      const fail = autoDownloadFailuresRef.current.get(msg.id);
      if (fail && (fail.count >= 3 || now < fail.nextRetryAt)) continue;
      const mime = msg.fileMetadata?.mime || msg.file_mime_type || '';
      const t = msg.fileMetadata?.msg_type || msg.message_type;
      if (t === 'image' || t === 'audio' || mime.startsWith('image/') || mime.startsWith('audio/')) {
        void ensureMediaLoaded(msg);
      }
    }
  }, [activeChat.messages, s.privacy.autoDownloadMedia, currentChat]);

  const handleOpenSafety = useCallback(
    async (peerUserId?: number, peerName?: string) => {
      const info = await activeChat.getSafetyInfo(peerUserId);
      setSafetyModal({
        open: true,
        peerUserId,
        info,
        peerDevices: peerDeviceBadges,
        name: peerName || (currentChat ? getChatDisplayName(currentChat, auth.session?.username) : loc('Contact', 'Contatto')),
      });
    },
    [activeChat, currentChat, auth.session?.username, loc, peerDeviceBadges],
  );

  // Linked Devices API helper wired directly to AppContext
  const refreshDevices = useCallback(async () => {
    setDevicesLoading(true);
    try {
      await auth.listDevices();
    } catch {
      // ignore
    } finally {
      setDevicesLoading(false);
    }
  }, [auth]);

  // (QR device link URIs are parsed and validated strictly via crypto.parseDeviceLinkQrUri)

  const handleApplyBackground = (
    url: string,
    isVideo: boolean,
    scope: BackgroundScope,
    persistedKey?: string,
  ) => {
    setBgUrls((prev) => {
      const next = { ...prev, perChat: { ...prev.perChat } };
      if (scope === 'chat' && currentChat) next.perChat[currentChat.id] = { url, isVideo };
      else if (scope === 'global_home') next.home = url;
      else if (scope === 'global_chat') next.chat = url;
      else {
        next.home = url;
        next.chat = url;
      }
      return next;
    });
    if (persistedKey) {
      if (scope === 'chat' && currentChat) {
        void settingsCtx.updateSettings({ perChatBgKeys: { ...s.perChatBgKeys, [currentChat.id]: persistedKey } });
      } else if (scope === 'global_home') {
        void settingsCtx.updateSettings({ globalHomeBgKey: persistedKey });
      } else if (scope === 'global_chat') {
        void settingsCtx.updateSettings({ globalChatBgKey: persistedKey });
      } else {
        void settingsCtx.updateSettings({ globalHomeBgKey: persistedKey, globalChatBgKey: persistedKey });
      }
    }
    toast(loc('Background updated', 'Sfondo aggiornato'), 'success');
  };

  const handlePersistAndApplyBgBlob = async (blob: Blob, scope: BackgroundScope, fileName = 'bg') => {
    const key = `bg_${scope}_${scope === 'chat' && currentChat ? currentChat.id : 'global'}`;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    await saveMediaCache(key, bytes, blob.type || 'image/jpeg', fileName).catch(() => {});
    const url = URL.createObjectURL(blob);
    handleApplyBackground(url, blob.type.startsWith('video/'), scope, key);
  };

  const handleImportStickers = async (files: File[]) => {
    let added = 0;
    const newItems: StickerItem[] = [];
    const newUrls: Record<string, string> = {};
    for (const file of files) {
      if (file.name.toLowerCase().endsWith('.zip')) {
        const res = await importStickerPackFromZip(file);
        for (const entry of res.entries) {
          const id = randomShortId('stk');
          const bytes = new Uint8Array(await entry.blob.arrayBuffer());
          await saveMediaCache(id, bytes, entry.item.mimeType || 'image/webp', entry.item.name).catch(() => {});
          stickerBlobsRef.current.set(id, entry.blob);
          newUrls[id] = URL.createObjectURL(entry.blob);
          newItems.push({
            ...entry.item,
            id,
            blobKey: id,
            isFavorite: false,
            addedAt: Date.now(),
            lastUsedAt: null,
          });
          added++;
        }
      } else {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const detectedMime = detectStickerMimeType(bytes, file.name);
        if (!detectedMime) continue;
        const id = randomShortId('stk');
        const safeBlob = new Blob([bytes.buffer], { type: detectedMime });
        await saveMediaCache(id, bytes, detectedMime, file.name).catch(() => {});
        stickerBlobsRef.current.set(id, safeBlob);
        newUrls[id] = URL.createObjectURL(safeBlob);
        newItems.push({
          id,
          name: file.name.replace(/[/\\:*?"<>|]/g, '_').slice(0, 80),
          mimeType: detectedMime,
          blobKey: id,
          size: bytes.byteLength,
          isFavorite: false,
          addedAt: Date.now(),
          lastUsedAt: null,
        });
        added++;
      }
    }
    if (added > 0) {
      setStickers((prev) => {
        const merged = [...newItems, ...prev];
        void persistStickerPack(merged);
        return merged;
      });
      setStickerUrls((prev) => ({ ...prev, ...newUrls }));
      toast(loc(`Imported ${added} stickers`, `Importati ${added} sticker`), 'success');
    } else {
      toast(loc('No valid stickers found', 'Nessuno sticker valido trovato'), 'error');
    }
  };

  const handleExportStickers = async () => {
    try {
      const blobsByKey: Record<string, Blob> = {};
      for (const st of stickers) {
        const blob = stickerBlobsRef.current.get(st.id);
        if (blob) blobsByKey[st.blobKey] = blob;
      }
      const now = Date.now();
      const zipBytes = await exportStickerPackToZip(
        {
          id: 'default_pack',
          name: 'CryptionChat Stickers',
          stickers,
          createdAt: now,
          updatedAt: now,
        },
        blobsByKey,
      );
      triggerZipDownload(zipBytes, 'CryptionChat_Stickers.zip');
      toast(loc('Sticker pack exported', 'Pack sticker esportato'), 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : loc('Export failed', 'Esportazione fallita'), 'error');
    }
  };

  const cycleTheme = () => {
    const order: ThemeMode[] = ['oled', 'dark', 'light'];
    const next = order[(order.indexOf(s.theme) + 1) % order.length];
    void settingsCtx.updateSettings({ theme: next });
  };

  const chatGroupInfo = useMemo(() => {
    if (!currentChat) return null;
    const meta = activeChat.activeChatMeta;
    return {
      id: currentChat.id,
      group_name: meta?.groupName || currentChat.group_name,
      group_code: currentChat.group_code,
      is_admin: meta?.isAdmin ?? currentChat.is_admin,
      is_private_chat: currentChat.is_private_chat,
      e2ee_version: meta?.e2eeVersion ?? currentChat.e2ee_version,
      membership_epoch: meta?.membershipEpoch ?? currentChat.membership_epoch,
      auto_delete_minutes: meta?.autoDeleteMinutes ?? 0,
      admins_only_chat: meta?.adminsOnlyChat ?? false,
      group_picture_url: meta?.groupPictureUrl ?? currentChat.group_picture_url,
      other_user_is_online: meta?.otherUserIsOnline ?? currentChat.is_online,
      other_user_last_seen: meta?.otherUserLastSeen ?? null,
    };
  }, [currentChat, activeChat.activeChatMeta]);

  const totalModelCachedBytes = useMemo(
    () => Object.values(modelCacheSizes).reduce((acc, b) => acc + b, 0),
    [modelCacheSizes],
  );
  const downloadedModelsMap = useMemo(() => {
    const m: Record<string, boolean> = {};
    for (const k of Object.keys(modelCacheSizes)) m[k] = true;
    return m;
  }, [modelCacheSizes]);

  // Early system gates
  if (settingsCtx.isCamouflaged) {
    return (
      <I18nProvider lang={s.language}>
        <DecoyScreen onExit={() => settingsCtx.toggleCamouflage(false)} />
      </I18nProvider>
    );
  }
  if (auth.isBanned) {
    return (
      <I18nProvider lang={s.language}>
        <BannedScreen message={auth.bannedMessage || undefined} onClose={() => window.location.reload()} />
      </I18nProvider>
    );
  }
  if (auth.maintenanceInfo?.maintenance_mode) {
    return (
      <I18nProvider lang={s.language}>
        <MaintenanceScreen
          message={auth.maintenanceInfo.maintenance_message}
          onRetry={() => void api.fetchUpdateInfo(true).then((info) => {
            if (!info.maintenance_mode) window.location.reload();
          })}
        />
      </I18nProvider>
    );
  }
  if (auth.isBootstrapping) {
    return (
      <I18nProvider lang={s.language}>
        <div className="auth-page" style={{ gap: 12 }}>
          <img src="./icon-192.png" alt="CryptionChat" className="auth-logo" />
          <div style={{ fontSize: 13, color: 'var(--color-on-surface-variant)' }}>
            {loc('Initializing encrypted vault...', 'Inizializzazione vault cifrato...')}
          </div>
        </div>
      </I18nProvider>
    );
  }
  if (!auth.isAuthenticated || !auth.session) {
    return (
      <I18nProvider lang={s.language}>
        <AuthScreen
          language={s.language}
          onChangeLanguage={(lang) => void settingsCtx.updateSettings({ language: lang })}
          backendUrl={settingsCtx.backendUrl}
          onChangeBackendUrl={settingsCtx.setBackendUrl}
          onLogin={async (email, password) => {
            const res = await auth.login(email, password);
            return { ok: res.ok, error: res.error, panic: res.panicTriggered };
          }}
          onInitQrLink={async (): Promise<QrLinkSession> => {
            const res = await auth.initDeviceLink();
            if (!res.ok || !res.qrUri || !res.pairId) {
              throw new Error(res.error || loc('Failed to initialize QR link.', 'Impossibile generare il codice QR.'));
            }
            const parsedQr = parseDeviceLinkQrUri(res.qrUri);
            const expMs = parseUtcTimestamp(res.expiresAt)?.getTime() ?? Date.now() + 5 * 60_000;
            return {
              pairId: res.pairId,
              pollSecret: '',
              qrUri: res.qrUri,
              fingerprintShort: parsedQr?.fp ?? '',
              expiresAtMs: Number.isFinite(expMs) ? expMs : Date.now() + 5 * 60_000,
            };
          }}
          onPollQrLink={async () => {
            const res = await auth.pollDeviceLink();
            if (res.status === 'approved') return 'approved';
            if (res.status === 'expired') return 'expired';
            return 'pending';
          }}
          onCancelQrLink={() => auth.cancelDeviceLink()}
          onRegisterRequestCode={async (u, e, p) => {
            const res = await auth.registerRequestCode(u, e, p);
            return { ok: res.status === 'success', error: res.message };
          }}
          onRegisterVerifyCode={async (u, e, p, code) => {
            const res = await auth.registerVerifyCode(u, e, p, code);
            return { ok: res.status === 'success', error: res.message };
          }}
          onForgotPassword={async (e) => {
            const res = await auth.requestPasswordReset(e);
            return { ok: res.status === 'success', error: res.message };
          }}
          onResetPassword={async (e, code, pw) => {
            const res = await auth.submitPasswordReset(e, code, pw);
            return { ok: res.status === 'success', error: res.message };
          }}
        />
        <ToastContainer toasts={toasts} onDismiss={(id) => setToasts((p) => p.filter((t) => t.id !== id))} />
      </I18nProvider>
    );
  }

  return (
    <I18nProvider lang={s.language}>
      <div
        className={`app-shell ${currentChat ? 'has-active-chat' : 'no-active-chat'} ${privacyBlurred ? 'app-blurred' : ''}`}
        onClick={(e) => {
          // Subtle 3-tap decoy trigger on empty shell area (only when tapping non-interactive backdrop)
          if (e.target === e.currentTarget && threeTapRef.current.registerTap()) {
            settingsCtx.toggleCamouflage(true);
          }
        }}
      >
        {/* Hidden WebRTC remote audio output */}
        <audio ref={remoteAudioRef} autoPlay playsInline style={{ display: 'none' }} />

        {/* Global home background */}
        {bgUrls.home && (
          <div className="bg-layer">
            <img src={bgUrls.home} alt="" className="bg-layer-media" />
            <div className="bg-layer-scrim" />
          </div>
        )}

        {/* Privacy Blur-on-Unfocus Curtain */}
        {privacyBlurred && (
          <div className="privacy-curtain">
            <Lock size={44} color="var(--color-primary)" />
            <div style={{ fontSize: 18, fontWeight: 700 }}>{loc('CryptionChat Protected', 'CryptionChat Protetto')}</div>
            <div style={{ fontSize: 13, opacity: 0.78 }}>
              {loc('Return focus to reveal your encrypted chats.', 'Torna alla finestra per visualizzare le chat cifrate.')}
            </div>
          </div>
        )}

        {/* App Lock Overlay */}
        {auth.isLocked && (
          <LockScreen
            username={auth.session.username}
            pinEnabled={s.pinLockEnabled}
            biometricEnabled={s.biometricLockEnabled}
            onUnlockPin={async (pin) => {
              if (await auth.checkPanicInput(pin)) {
                toast(loc('Panic wipe executed', 'Protocollo Panic eseguito'), 'error');
                return 'panic';
              }
              const lockoutMs = getPinLockoutRemainingMs();
              if (lockoutMs > 0) {
                toast(
                  loc(
                    `Too many attempts. Retry in ${Math.ceil(lockoutMs / 1000)}s.`,
                    `Troppi tentativi. Riprova tra ${Math.ceil(lockoutMs / 1000)}s.`,
                  ),
                  'error',
                );
                return 'invalid';
              }
              const stored = getStoredLockPinHash();
              if (stored && (await verifyLockPin(pin, stored))) {
                recordPinAttemptResult(true);
                auth.unlockApp();
                return 'ok';
              }
              const nextLock = recordPinAttemptResult(false);
              if (nextLock > 0) {
                toast(
                  loc(
                    `PIN locked for ${Math.ceil(nextLock / 1000)}s.`,
                    `PIN bloccato per ${Math.ceil(nextLock / 1000)}s.`,
                  ),
                  'error',
                );
              }
              return 'invalid';
            }}
            onUnlockBiometric={async () => {
              const ok = await verifyWebAuthnBiometric();
              if (ok) auth.unlockApp();
              return ok;
            }}
            onPanicLogout={() => void auth.logout()}
          />
        )}

        {/* Left Rail: Chats / Profile / Settings */}
        <Sidebar
          activeTab={navTab}
          onChangeTab={setNavTab}
          chats={chats.chats}
          activeChatId={activeChat.activeChatId}
          currentUsername={auth.session.username}
          currentAvatarUrl={auth.session.profilePictureUrl}
          avatarUploadProgress={avatarUploadProgress}
          language={s.language}
          theme={s.theme}
          networkQuality={networkQuality}
          isPolling={isPolling}
          deviceNum={auth.deviceNum}
          isPrimaryDevice={auth.isPrimary}
          activeDevicesCount={auth.linkedDevices.length || auth.session.activeDevicesCount || 1}
          failedOutboxChatIds={failedOutboxChatIds}
          canInstallPwa={pwaState.canInstall}
          onInstallPwa={() => void settingsCtx.installPwa()}
          onOpenDiagnostics={() => setDiagnosticsOpen(true)}
          appVersion={APP_VERSION}
          onSelectChat={(id) => {
            setGroupDrawerOpen(false);
            void activeChat.openChat(id);
          }}
          onOpenSearchUsers={() => setSearchOpen(true)}
          onOpenAddGroup={() => setAddGroupOpen(true)}
          onOpenQrScanner={() => setQrScanMode('global')}
          onToggleCamouflage={() => settingsCtx.toggleCamouflage()}
          onTriggerPanic={() =>
            openConfirm({
              title: loc('Emergency Panic Wipe', 'Panic Wipe di Emergenza'),
              message: loc(
                'Execute IMMEDIATE Panic Wipe of all local encrypted keys, messages, and session data?',
                'Eseguire il Panic Wipe IMMEDIATO di tutte le chiavi locali, messaggi e dati di sessione?',
              ),
              confirmLabel: loc('Wipe Now', 'Distruggi Ora'),
              danger: true,
              onConfirm: () => auth.triggerPanicWipe(),
            })
          }
          onPinChat={(id) => void chats.togglePinChat(id)}
          onInviteGroup={(c) => setInviteChat(c)}
          onLeaveGroup={(c) =>
            openConfirm({
              title: loc('Leave Group', 'Abbandona Gruppo'),
              message: loc(`Leave "${c.group_name}"?`, `Vuoi uscire da "${c.group_name}"?`),
              confirmLabel: loc('Leave', 'Esci'),
              danger: true,
              onConfirm: () => {
                void chats.leaveGroup(c.id);
              },
            })
          }
          onDeleteChat={(c) => {
            const name = getChatDisplayName(c, auth.session?.username);
            openConfirm({
              title: c.is_private_chat ? loc('Delete Chat', 'Elimina Chat') : loc('Delete Group', 'Elimina Gruppo'),
              message: c.is_private_chat
                ? loc(`Delete chat with "${name}"? This is irreversible.`, `Eliminare la chat con "${name}"? L’operazione è irreversibile.`)
                : loc(
                    `Permanently delete group "${name}" for ALL members? Type "yes" to confirm.`,
                    `Eliminare definitivamente il gruppo "${name}" per TUTTI i membri? Scrivi "si" per confermare.`,
                  ),
              confirmLabel: loc('Delete', 'Elimina'),
              danger: true,
              requireTypedMatch: c.is_private_chat ? undefined : ['si', 'sì', 'yes'],
              typedPlaceholder: it ? 'si' : 'yes',
              onConfirm: () => {
                void chats.deleteGroup(c.id);
              },
            });
          }}
          onOpenProfileModal={() => setProfileOpen(true)}
          onUploadOwnAvatar={(file) => {
            setAvatarUploadProgress(5);
            void auth.uploadProfilePicture(file, (pct) => setAvatarUploadProgress(pct)).then((res) => {
              setAvatarUploadProgress(null);
              toast(res.status === 'success' ? loc('Avatar updated', 'Avatar aggiornato') : res.message, res.status === 'success' ? 'success' : 'error');
            });
          }}
          onOpenAiAvatar={() => setAiModalTarget('avatar')}
          onRemoveOwnAvatar={() => void auth.removeProfilePicture().then(() => toast(loc('Avatar removed', 'Avatar rimosso'), 'info'))}
          onOpenChangeUsername={() => setProfileOpen(true)}
          onLogout={() => void auth.logout()}
          onOpenSettingsSection={(sec) => {
            setSettingsSection(sec as SettingsTabSection);
            setSettingsOpen(true);
            if (sec === 'devices') void refreshDevices();
          }}
          onToggleTheme={cycleTheme}
          onToggleLanguage={() => void settingsCtx.updateSettings({ language: s.language === 'it' ? 'en' : 'it' })}
          onOpenChangelog={() => setChangelogOpen(true)}
          onOpenBugReport={() => setBugReportOpen(true)}
          onClearCache={() => void settingsCtx.clearCache().then(() => toast(loc('Cache cleared', 'Cache svuotata'), 'success'))}
          onDeleteAccount={() =>
            openConfirm({
              title: loc('Delete Account Permanently', 'Elimina Account Definitivamente'),
              message: loc(
                'This will PERMANENTLY delete your CryptionChat account, keys, and all messages.',
                'Questa azione eliminerà DEFINITIVAMENTE il tuo account CryptionChat, le chiavi e tutti i messaggi.',
              ),
              confirmLabel: loc('Delete Account', 'Elimina Account'),
              danger: true,
              requireTypedMatch: ['si', 'sì', 'yes'],
              typedPlaceholder: it ? 'si' : 'yes',
              onConfirm: () => {
                void auth.deleteAccount();
              },
            })
          }
        />

        {/* Right Main Stage */}
        <main className="main-stage">
          {currentChat ? (
            <>
              <ChatRoom
                chat={currentChat}
                groupInfo={chatGroupInfo}
                members={activeChat.members}
                messages={activeChat.messages}
                outboxItems={activeOutboxBubbles}
                onRetryOutboxItem={() => {
                  void chats.drainOutbox();
                }}
                onCancelOutboxItem={(id) => {
                  void chats.cancelOutboxItem(id).then(() => toast(tr('pending_msg_cancelled_toast'), 'info'));
                }}
                typingUsers={activeChat.typingUsers}
                currentUserId={auth.session.userId}
                currentUsername={auth.session.username}
                userCoords={userCoords}
                trustState={activeChat.peerTrust?.trustState || 'UNVERIFIED'}
                backgroundUrl={effectiveChatBgUrl}
                backgroundIsVideo={effectiveChatBgIsVideo}
                allChats={chats.chats}
                pinnedLocalIds={activeChat.pinnedMessageIds}
                starredLocalIds={activeChat.starredMessageIds}
                mediaUrls={mediaUrls}
                downloadProgress={downloadProgress}
                transcripts={transcripts}
                transcribingIds={transcribingIds}
                translations={translations}
                uploadProgress={activeChat.activeUpload}
                onCancelUpload={activeChat.cancelActiveUpload}
                onBack={activeChat.closeChat}
                onSendMessage={(txt, opts) => {
                  const replyObj = opts.replyToMessageId
                    ? activeChat.messages.find((m) => m.id === opts.replyToMessageId) || null
                    : null;
                  void activeChat.sendMessage(txt, {
                    replyTo: replyObj,
                    isViewOnce: opts.isViewOnce,
                    mentionedUserIds: opts.mentionedUserIds,
                  });
                }}
                onEditMessage={(id, txt) => void activeChat.editMessage(id, txt)}
                onDeleteMessage={(id, forEveryone) => {
                  if (forEveryone) void activeChat.deleteMessage(id);
                  else void activeChat.deleteMessageLocal(id);
                }}
                onDeleteZkMessage={(id) =>
                  openConfirm({
                    title: loc('ZK Hard Delete', 'Distruzione ZK'),
                    message: loc(
                      'Permanently shred this Zero-Knowledge message on the server for everyone?',
                      'Distruggere irreversibilmente questo messaggio Zero-Knowledge sul server per tutti?',
                    ),
                    confirmLabel: loc('Shred', 'Distruggi'),
                    danger: true,
                    onConfirm: () => {
                      void activeChat.deleteZkMessage(id);
                    },
                  })
                }
                onReact={(id, emoji) => void activeChat.reactToMessage(id, emoji)}
                onFetchReadReceipts={async (id) => {
                  const res = await activeChat.getMessageReadBy(id);
                  return res.data || [];
                }}
                onForwardMessage={(msg, targetGroupId) => {
                  const content = msg.decryptedText || msg.message;
                  void activeChat.openChat(targetGroupId).then(() => activeChat.sendMessage(content));
                  toast(loc('Message forwarded', 'Messaggio inoltrato'), 'success');
                }}
                onTogglePinLocal={(id) => void activeChat.togglePinMessage(id)}
                onToggleStarLocal={(id) => void activeChat.toggleStarMessage(id)}
                onCopyMessage={(msg) => {
                  const txt = msg.decryptedText || msg.message;
                  void navigator.clipboard?.writeText(txt);
                  void activeChat.reactToMessage(msg.id, '📋');
                  toast(loc('Copied', 'Copiato'), 'success');
                }}
                onTranslateMessage={(msg) => {
                  const txt = msg.decryptedText || msg.message;
                  if (!txt) return;
                  void translateText(txt, 'auto', s.language).then((res) => {
                    setTranslations((prev) => ({ ...prev, [msg.id]: res }));
                  }).catch(() => toast(loc('Translation unavailable', 'Traduzione non disponibile'), 'error'));
                }}
                onTranscribeMessage={(msg) => {
                  void (async () => {
                    setTranscribingIds((p) => ({ ...p, [msg.id]: true }));
                    try {
                      const url = await ensureMediaLoaded(msg);
                      if (!url) return;
                      const blob = await fetch(url).then((r) => r.blob());
                      const rec = await voiceTranscriber.transcribeAudioBlob(String(msg.id), blob, {
                        lang: s.language,
                        modelId: s.transcriptionModel,
                        allowWebSpeechFallback: s.allowWebSpeechFallback,
                      });
                      setTranscripts((p) => ({ ...p, [msg.id]: rec.text }));
                    } catch (err) {
                      toast(err instanceof Error ? err.message : loc('Transcription failed', 'Trascrizione fallita'), 'error');
                    } finally {
                      setTranscribingIds((p) => ({ ...p, [msg.id]: false }));
                    }
                  })();
                }}
                onSaveTranscript={(msg, text) => {
                  voiceTranscriber.saveManualTranscript(String(msg.id), text, s.language);
                  setTranscripts((p) => ({ ...p, [msg.id]: text }));
                  toast(loc('Transcript saved', 'Trascrizione salvata'), 'success');
                }}
                onOpenMedia={(msg, url) => {
                  const mime = msg.fileMetadata?.mime || msg.file_mime_type || '';
                  const mType = msg.fileMetadata?.msg_type || msg.message_type;
                  const isVideo = mime.startsWith('video/');
                  const isImage = mType === 'image' || mime.startsWith('image/');
                  const isAudio = mType === 'audio' || mime.startsWith('audio/');
                  if (url) {
                    setMediaViewer({
                      open: true,
                      url,
                      type: isVideo ? 'video' : isImage ? 'image' : isAudio ? 'audio' : 'file',
                      name: msg.fileMetadata?.name || msg.file_name || loc('File', 'File'),
                      fileSize: msg.fileMetadata?.size || msg.file_size || null,
                    });
                  }
                }}
                onRequestDownloadMedia={(msg) => void ensureMediaLoaded(msg)}
                onOpenViewOnce={(msg) => {
                  void (async () => {
                    const meta = msg.fileMetadata;
                    const t = meta?.msg_type || msg.message_type;
                    const mime = meta?.mime || msg.file_mime_type || '';
                    if (msg.file_id) {
                      const url = await ensureMediaLoaded(msg, { cacheUrl: false });
                      if (!url) return;
                      const viewerType =
                        mime.startsWith('video/')
                          ? 'video'
                          : t === 'audio' || mime.startsWith('audio/')
                            ? 'audio'
                            : t === 'image' || mime.startsWith('image/')
                              ? 'image'
                              : 'file';
                      setMediaViewer({
                        open: true,
                        url,
                        type: viewerType,
                        name: meta?.name || msg.file_name || loc('Ephemeral File', 'File effimero'),
                        fileSize: meta?.size || msg.file_size || null,
                        isViewOnce: true,
                        messageId: msg.id,
                      });
                    } else {
                      setMediaViewer({
                        open: true,
                        url: null,
                        type: 'text',
                        textContent: msg.decryptedText || msg.message,
                        isViewOnce: true,
                        messageId: msg.id,
                      });
                    }
                  })();
                }}
                onPickFiles={(files, isViewOnce) => {
                  if (files.length === 1 && files[0].type.startsWith('image/') && files[0].type !== 'image/webp' && files[0].type !== 'image/gif' && !isViewOnce) {
                    setEditorFile(files[0]);
                    return;
                  }
                  void (async () => {
                    for (const file of files) {
                      const mimeType = file.type;
                      const messageType = mimeType.startsWith('image/') ? 'image' : mimeType.startsWith('audio/') ? 'audio' : 'file';
                      await activeChat.sendFile(file, {
                        fileName: file.name,
                        mimeType,
                        messageType,
                        isViewOnce,
                      });
                    }
                  })();
                }}
                onOpenCamera={() => setCameraOpen(true)}
                onOpenStickers={() => setStickerOpen(true)}
                onOpenAiImage={() => setAiModalTarget('chat')}
                onShareLocation={() => {
                  navigator.geolocation?.getCurrentPosition(
                    (pos) => {
                      setUserCoords({ lat: pos.coords.latitude, lng: pos.coords.longitude });
                      const acc = pos.coords.accuracy ? ` (±${Math.round(pos.coords.accuracy)}m)` : '';
                      const url = `https://maps.google.com/?q=${pos.coords.latitude.toFixed(6)},${pos.coords.longitude.toFixed(6)}${acc}`;
                      void activeChat.sendMessage(url);
                    },
                    () => toast(loc('Location permission denied', 'Permesso posizione negato'), 'error'),
                    { enableHighAccuracy: true, timeout: 10_000 },
                  );
                }}
                onRequestLocation={() => void activeChat.sendMessage('[REQ_LOC]')}
                onDeclineLocation={() => void activeChat.sendMessage(loc('Location request declined.', 'Richiesta posizione rifiutata.'))}
                onChangeAutoDelete={(mins) => void activeChat.setAutoDeleteMinutes(mins)}
                onTyping={activeChat.sendTyping}
                callsDisabled={s.proxy.disableCallsLowLeakMode}
                dictating={dictating}
                onToggleDictation={() => {
                  if (dictating) {
                    voiceTranscriber.stopLiveDictation();
                    setDictating(false);
                    return;
                  }
                  if (!s.allowWebSpeechFallback) {
                    toast(
                      loc(
                        'Enable Web Speech API fallback in Settings → Audio to use dictation.',
                        'Attiva il fallback Web Speech API in Impostazioni → Audio per la dettatura.',
                      ),
                      'info',
                    );
                    return;
                  }
                  const started = voiceTranscriber.startLiveDictation(s.language, {
                    onFinal: (chunk) => {
                      if (!chunk) return;
                      const prevDraft = currentChat.draftText || '';
                      void chats.setDraft(currentChat.id, `${prevDraft} ${chunk}`.trim());
                      toast(loc(`Dictated: ${chunk}`, `Dettato: ${chunk}`), 'info');
                    },
                    onError: (err) => {
                      setDictating(false);
                      toast(err, 'error');
                    },
                    onEnd: () => setDictating(false),
                  });
                  setDictating(started);
                }}
                onStartCall={(protectIp) => {
                  const other = activeChat.members.find((m) => m.user_id !== auth.session!.userId);
                  if (!other) {
                    toast(loc('Cannot resolve peer user ID yet', 'ID contatto non ancora disponibile'), 'error');
                    return;
                  }
                  void call.startCall({
                    peerUserId: other.user_id,
                    groupId: currentChat.id,
                    peerUsername: other.username,
                    peerAvatarUrl: other.profile_picture_url,
                    protectIp,
                  });
                }}
                onOpenSafetyModal={() => void handleOpenSafety()}
                onOpenBackgroundModal={() => {
                  setBgIsChatContext(true);
                  setBgModalOpen(true);
                }}
                onOpenGroupDrawer={() => setGroupDrawerOpen((o) => !o)}
                onRotateKeys={() =>
                  void activeChat.regenerateChatKeys().then((ok) =>
                    toast(ok ? loc('Chat keys rotated!', 'Chiavi chat ruotate!') : loc('Rotation failed', 'Rotazione fallita'), ok ? 'success' : 'error'),
                  )
                }
                onClearChat={() =>
                  openConfirm({
                    title: loc('Clear Chat History', 'Svuota cronologia chat'),
                    message: loc('Clear all messages in this chat?', 'Eliminare tutti i messaggi in questa chat?'),
                    confirmLabel: loc('Clear', 'Svuota'),
                    danger: true,
                    onConfirm: () => {
                      void activeChat.clearChatHistory();
                    },
                  })
                }
                onSaveDraft={(val) => void chats.setDraft(currentChat.id, val)}
                recording={{
                  active: recActive,
                  locked: recLocked,
                  durationMs: recDurationMs,
                  levels: recLevels,
                  onStart: () => void audioRecorder.start().catch((e) => toast(e instanceof Error ? e.message : loc('Mic error', 'Errore microfono'), 'error')),
                  onLock: () => audioRecorder.lock(),
                  onStopSend: (isViewOnce) => {
                    void audioRecorder.stop().then((note) => {
                      if (!note) return;
                      const ext = note.mimeType.includes('mp4') ? 'm4a' : 'webm';
                      void activeChat.sendFile(note.blob, {
                        fileName: `voice_${Date.now()}.${ext}`,
                        mimeType: note.mimeType,
                        messageType: 'audio',
                        audioDurationMs: note.durationMs,
                        isViewOnce,
                      });
                    });
                  },
                  onCancel: () => audioRecorder.cancel(),
                }}
              />

              <GroupInfoDrawer
                open={groupDrawerOpen}
                onClose={() => setGroupDrawerOpen(false)}
                chat={currentChat}
                groupInfo={chatGroupInfo}
                members={activeChat.members}
                currentUserId={auth.session.userId}
                currentUsername={auth.session.username}
                onUpdateGroupName={(name) => void activeChat.changeGroupName(name).then(() => toast(loc('Group renamed', 'Gruppo rinominato'), 'success'))}
                onUploadGroupPicture={(file) => void activeChat.uploadGroupPicture(file).then(() => toast(loc('Group photo updated', 'Foto gruppo aggiornata'), 'success'))}
                onOpenAiGroupPicture={() => setAiModalTarget('group')}
                onRemoveGroupPicture={() => void activeChat.removeGroupPicture().then(() => toast(loc('Group photo removed', 'Foto gruppo rimossa'), 'info'))}
                onToggleAdminsOnly={(val) => void activeChat.setAdminsOnlyChat(val)}
                onChangeAutoDelete={(mins) => void activeChat.setAutoDeleteMinutes(mins)}
                onPromoteMember={(uid, makeAdmin) => void activeChat.setMemberAdmin(uid, makeAdmin)}
                onKickMember={(uid) =>
                  openConfirm({
                    title: loc('Kick Member', 'Espelli membro'),
                    message: loc('Remove this member from the group?', 'Rimuovere questo membro dal gruppo?'),
                    confirmLabel: loc('Kick', 'Espelli'),
                    danger: true,
                    onConfirm: () => {
                      void activeChat.kickMember(uid);
                    },
                  })
                }
                onVerifyMember={(uid) => {
                  const m = activeChat.members.find((x) => x.user_id === uid);
                  void handleOpenSafety(uid, m?.username);
                }}
                onOpenInvite={() => setInviteChat(currentChat)}
                onRotateSenderKey={() =>
                  void activeChat.regenerateChatKeys().then((ok) =>
                    toast(ok ? loc('Keys rotated!', 'Chiavi ruotate!') : loc('Failed', 'Operazione fallita'), ok ? 'success' : 'error'),
                  )
                }
                onLeaveGroup={() =>
                  openConfirm({
                    title: loc('Leave Group', 'Abbandona Gruppo'),
                    message: loc('Leave this group?', 'Vuoi abbandonare questo gruppo?'),
                    confirmLabel: loc('Leave', 'Esci'),
                    danger: true,
                    onConfirm: () => {
                      void chats.leaveGroup(currentChat.id);
                    },
                  })
                }
                onDeleteGroup={() =>
                  openConfirm({
                    title: currentChat.is_private_chat ? loc('Delete Chat', 'Elimina Chat') : loc('Delete Group', 'Elimina Gruppo'),
                    message: currentChat.is_private_chat
                      ? loc('Delete this chat permanently?', 'Eliminare definitivamente questa chat?')
                      : loc(
                          'Delete this group permanently for ALL members? Type "yes" to confirm.',
                          'Eliminare definitivamente questo gruppo per TUTTI i membri? Scrivi "si" per confermare.',
                        ),
                    confirmLabel: loc('Delete', 'Elimina'),
                    danger: true,
                    requireTypedMatch: currentChat.is_private_chat ? undefined : ['si', 'sì', 'yes'],
                    typedPlaceholder: it ? 'si' : 'yes',
                    onConfirm: () => {
                      void chats.deleteGroup(currentChat.id);
                    },
                  })
                }
              />
            </>
          ) : (
            <div className="empty-hero">
              <img src="./icon-192.png" alt="CryptionChat" className="empty-hero-logo" />
              <h2 style={{ margin: 0, fontSize: 24, fontWeight: 700 }}>CryptionChat Web</h2>
              <p style={{ margin: 0, maxWidth: 380, color: 'var(--color-on-surface-variant)' }}>
                {tr('web_empty_select_chat')}
              </p>
              <span className="empty-hero-pill">
                <ShieldCheck size={15} color="var(--cc-verified)" /> X3DH · Double Ratchet · Sender Keys · CTR2
              </span>
              <div style={{ fontSize: 12, color: 'var(--color-on-surface-variant)' }}>
                {loc('Press', 'Premi')}{' '}
                <kbd className="mono" style={{ padding: '2px 6px', borderRadius: 5, background: 'var(--color-surface-high)' }}>Ctrl+K</kbd>{' '}
                {loc('to search users', 'per cercare utenti')}
              </div>
            </div>
          )}
        </main>

        {/* Global Overlays & Banners */}
        <GlobalBanners
          networkQuality={networkQuality}
          updateInfo={updateInfo}
          isBeta={s.isBetaChannel}
          onOpenChangelog={() => setChangelogOpen(true)}
          broadcast={chats.broadcast}
          onDismissBroadcast={chats.dismissBroadcast}
        />

        {pwaState.updateReady && (
          <div className="pwa-banner" role="status">
            <span>{loc('A new version of CryptionChat Web is ready.', 'Una nuova versione di CryptionChat Web è pronta.')}</span>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => settingsCtx.applyPwaUpdate()}>
              <Download size={14} /> {loc('Update now', 'Aggiorna ora')}
            </button>
          </div>
        )}

        <CallOverlay
          callState={call.callState}
          outputDevices={outputDevices}
          selectedOutputId={selectedOutputId}
          onSelectOutput={(id) => {
            setSelectedOutputId(id);
            void call.setAudioOutputDevice(id);
          }}
          onAnswer={() => void call.answerCall()}
          onEnd={() => void call.endCall()}
          onToggleMute={() => void call.toggleMute()}
          onToggleSpeaker={() => void call.toggleSpeaker()}
        />

        {/* Modals */}
        <SearchUserModal
          open={searchOpen}
          onClose={() => setSearchOpen(false)}
          isItalian={it}
          onSearch={chats.searchUsers}
          onCheckPanicCode={auth.checkPanicInput}
          onSelectUser={async (user) => {
            const gid = await chats.startPrivateChat(user.id);
            if (gid) void activeChat.openChat(gid);
          }}
        />

        <CreateGroupModal
          open={addGroupOpen}
          onClose={() => setAddGroupOpen(false)}
          isItalian={it}
          onCreateGroup={async (name) => {
            const res = await chats.createGroup(name);
            if (res) {
              void activeChat.openChat(res.groupId);
              return { ok: true };
            }
            return { ok: false, error: loc('Failed to create group', 'Creazione gruppo fallita') };
          }}
          onJoinGroup={async (code) => {
            const res = await chats.joinGroup(code);
            if (res.ok && res.groupId) void activeChat.openChat(res.groupId);
            return res;
          }}
        />

        <GroupInviteModal
          open={!!inviteChat}
          onClose={() => setInviteChat(null)}
          groupName={inviteChat?.group_name || ''}
          permanentCode={inviteChat?.group_code || null}
          onCreateOneTimeInvite={async () => {
            if (!inviteChat) return null;
            const res = await chats.createInviteLink(inviteChat.id);
            return res.data?.invite_code || null;
          }}
          onCopy={() => toast(loc('Copied to clipboard', 'Copiato negli appunti'), 'success')}
        />

        <UpdateChangelogModal
          open={changelogOpen}
          onClose={() => setChangelogOpen(false)}
          updateInfo={updateInfo}
          currentVersion={APP_VERSION}
          isBeta={s.isBetaChannel}
          onReloadUpdate={() => settingsCtx.applyPwaUpdate()}
        />

        <BugReportModal
          open={bugReportOpen}
          onClose={() => setBugReportOpen(false)}
          isItalian={it}
          onSubmit={async (category, details) => {
            const res = await settingsCtx.sendFeedback(`[${category.toUpperCase()}] ${details}`);
            if (res.status === 'success') {
              toast(loc('Feedback sent!', 'Feedback inviato!'), 'success');
              return { ok: true };
            }
            return { ok: false, error: res.message };
          }}
        />

        <DiagnosticsModal
          open={diagnosticsOpen}
          onClose={() => setDiagnosticsOpen(false)}
          info={{
            appVersion: APP_VERSION,
            appVersionCode: APP_VERSION_CODE,
            deviceNum: auth.deviceNum,
            isPrimary: auth.isPrimary,
            deviceCertified: auth.deviceCertified,
            activeDevicesCount: auth.linkedDevices.length || auth.session.activeDevicesCount || 1,
            fingerprintShort: myFingerprintHex ? `${myFingerprintHex.slice(0, 16)}…` : null,
            sessionCount: diagCounts.sessions,
            prekeyCount: diagCounts.prekeys,
            networkQuality,
            isPolling,
            backendUrl: settingsCtx.backendUrl,
            mediaCacheBytes: settingsCtx.cacheSizeBytes,
            outboxCount: chats.outboxItems.length,
          }}
          onRefresh={() => void settingsCtx.refreshCacheSize()}
          onCopy={() => toast(loc('Diagnostics copied', 'Report diagnostico copiato'), 'success')}
        />

        <ProfileModal
          open={profileOpen}
          onClose={() => setProfileOpen(false)}
          userId={auth.session.userId}
          username={auth.session.username}
          email={auth.session.email}
          avatarUrl={auth.session.profilePictureUrl}
          myFingerprintHex={myFingerprintHex}
          uploadProgress={avatarUploadProgress}
          deviceNum={auth.deviceNum}
          isPrimary={auth.isPrimary}
          onUploadAvatar={(f) => {
            setAvatarUploadProgress(10);
            void auth.uploadProfilePicture(f, (pct) => setAvatarUploadProgress(pct)).then((res) => {
              setAvatarUploadProgress(null);
              toast(res.status === 'success' ? loc('Avatar updated', 'Avatar aggiornato') : res.message, res.status === 'success' ? 'success' : 'error');
            });
          }}
          onRemoveAvatar={() => void auth.removeProfilePicture()}
          onOpenAiAvatar={() => setAiModalTarget('avatar')}
          onChangeUsername={async (name, pw) => {
            const res = await auth.changeUsername(name, pw);
            return { ok: res.status === 'success', error: res.message };
          }}
          onLogout={() => void auth.logout()}
          onCopy={() => toast(loc('Fingerprint copied', 'Impronta copiata'), 'success')}
        />

        <SafetyVerificationModal
          open={safetyModal.open}
          onClose={() => setSafetyModal((p) => ({ ...p, open: false }))}
          contactName={safetyModal.name}
          info={safetyModal.info}
          peerDevices={peerDeviceBadges.length > 0 ? peerDeviceBadges : safetyModal.peerDevices}
          onMarkVerified={() => {
            void activeChat.markPeerVerified(safetyModal.peerUserId).then(() => {
              toast(loc('Contact marked verified', 'Contatto segnato come verificato'), 'success');
              void handleOpenSafety(safetyModal.peerUserId, safetyModal.name);
            });
          }}
          onAcceptKeyChange={() => {
            void activeChat.acceptPeerKeyChange(safetyModal.peerUserId).then(() => {
              toast(loc('Key change accepted', 'Cambio chiave accettato'), 'info');
              void handleOpenSafety(safetyModal.peerUserId, safetyModal.name);
            });
          }}
          onRotateChatKeys={() => {
            void activeChat.regenerateChatKeys().then((ok) => {
              toast(ok ? loc('Session keys rotated', 'Chiavi sessione ruotate') : loc('Failed', 'Operazione fallita'), ok ? 'success' : 'error');
            });
          }}
          onVerifyQrPayload={async (payload) => {
            const ok = await activeChat.verifyPeerQr(payload, safetyModal.peerUserId);
            if (ok) {
              toast(loc('QR matches pinned identity!', 'Il QR corrisponde all’identità salvata!'), 'success');
              await handleOpenSafety(safetyModal.peerUserId, safetyModal.name);
              return { ok: true, message: loc('QR verified! Contact identity matches.', 'QR verificato! L’identità corrisponde.') };
            }
            toast(loc('QR mismatch or invalid payload!', 'QR non valido o non corrispondente!'), 'error');
            return { ok: false, message: loc('QR mismatch or invalid payload.', 'QR non valido o non corrispondente.') };
          }}
          onOpenScanner={() => setQrScanMode('safety')}
          onCopy={() => toast(loc('Safety number copied', 'Codice sicurezza copiato'), 'success')}
        />

        <SettingsModal
          open={settingsOpen}
          initialSection={settingsSection}
          onClose={() => setSettingsOpen(false)}
          settings={s}
          backendUrl={settingsCtx.backendUrl}
          onChangeBackendUrl={settingsCtx.setBackendUrl}
          onUpdateSettings={(patch) => void settingsCtx.updateSettings(patch)}
          onSetPanicCode={async (plain) => {
            await settingsCtx.setPanicCode(plain);
          }}
          onSetPanicPhrase={async (plain) => {
            await settingsCtx.setRemoteKillCode(plain);
          }}
          onSetupPin={async (pin) => {
            if (!pin) {
              saveStoredLockPinHash(null);
              await settingsCtx.updateSettings({ pinLockEnabled: false });
            } else {
              const h = await hashLockPin(pin);
              saveStoredLockPinHash(h);
              await settingsCtx.updateSettings({ pinLockEnabled: true });
            }
          }}
          onToggleWebAuthn={async (enable) => {
            if (!enable) {
              clearWebAuthnCredential();
              await settingsCtx.updateSettings({ biometricLockEnabled: false });
              return { ok: true };
            }
            if (!isWebAuthnSupported()) return { ok: false, error: loc('WebAuthn not supported in this browser.', 'WebAuthn non supportato in questo browser.') };
            const ok = await registerWebAuthnBiometric(auth.session!.username);
            if (ok) {
              await settingsCtx.updateSettings({ biometricLockEnabled: true });
              return { ok: true };
            }
            return { ok: false, error: loc('Passkey registration cancelled.', 'Registrazione passkey annullata.') };
          }}
          onRotatePreKeys={async () => {
            await auth.rotatePreKeys();
          }}
          onResetIdentityKeys={async () =>
            openConfirm({
              title: loc('Regenerate Identity Key', 'Rigenera Chiave Identità'),
              message: loc(
                'Regenerate full Identity Key? Contacts will see a key-change warning.',
                'Rigenerare la chiave identità completa? I tuoi contatti vedranno un avviso KEY_CHANGED.',
              ),
              confirmLabel: loc('Regenerate', 'Rigenera'),
              danger: true,
              onConfirm: async () => {
                await auth.regenerateFullIdentity();
                toast(loc('Identity key regenerated', 'Chiave identità rigenerata'), 'info');
              },
            })
          }
          onOpenBackgroundModal={() => {
            setBgIsChatContext(false);
            setBgModalOpen(true);
          }}
          onOpenChangelog={() => setChangelogOpen(true)}
          onOpenBugReport={() => setBugReportOpen(true)}
          onOpenDiagnostics={() => setDiagnosticsOpen(true)}
          onToggleCamouflage={() => settingsCtx.toggleCamouflage(true)}
          onTriggerPanic={() =>
            openConfirm({
              title: loc('Emergency Panic Wipe', 'Panic Wipe di Emergenza'),
              message: loc('Execute EMERGENCY Panic Wipe now?', 'Eseguire subito il Panic Wipe di EMERGENZA?'),
              confirmLabel: loc('Wipe Now', 'Distruggi Ora'),
              danger: true,
              onConfirm: () => auth.triggerPanicWipe(),
            })
          }
          onClearCache={() => void settingsCtx.clearCache().then(() => toast(loc('Cache cleared', 'Cache svuotata'), 'success'))}
          onDeleteAccount={() =>
            openConfirm({
              title: loc('Delete Account Permanently', 'Elimina Account Definitivamente'),
              message: loc('PERMANENTLY delete your account?', 'Eliminare DEFINITIVAMENTE il tuo account?'),
              confirmLabel: loc('Delete Account', 'Elimina Account'),
              danger: true,
              requireTypedMatch: ['si', 'sì', 'yes'],
              typedPlaceholder: it ? 'si' : 'yes',
              onConfirm: () => {
                void auth.deleteAccount();
              },
            })
          }
          onLogout={() => void auth.logout()}
          myDeviceNum={auth.deviceNum}
          isPrimaryDevice={auth.isPrimary}
          deviceCertified={auth.deviceCertified}
          devices={linkedDeviceEntries}
          devicesLoading={devicesLoading}
          onRefreshDevices={() => void refreshDevices()}
          onCertifyDevice={async (devNum) => {
            const dev = auth.linkedDevices.find((d) => d.device_num === devNum);
            if (!dev) return false;
            const ok = await auth.certifySiblingDevice(devNum, dev.identity_sign_key, dev.identity_dh_key);
            if (ok) {
              await refreshDevices();
              return true;
            }
            toast(loc('Certification failed', 'Certificazione fallita'), 'error');
            return false;
          }}
          onRevokeDevice={async (devNum) => {
            openConfirm({
              title: loc('Revoke Device', 'Scollega Dispositivo'),
              message: loc(`Revoke and log out device #${devNum}?`, `Scollegare e revocare il dispositivo #${devNum}?`),
              confirmLabel: loc('Revoke', 'Scollega'),
              danger: true,
              onConfirm: async () => {
                const res = await auth.revokeDevice(devNum);
                if (res.status === 'success') {
                  toast(loc(`Device #${devNum} revoked`, `Dispositivo #${devNum} scollegato`), 'info');
                  await refreshDevices();
                } else {
                  toast(res.message || loc('Revoke failed', 'Revoca fallita'), 'error');
                }
              },
            });
          }}
          onScanLinkQr={() => setQrScanMode('link_device')}
          onSyncHistory={async () => {
            const targets = auth.linkedDevices.filter((d) => !d.is_current);
            if (targets.length === 0) {
              toast(loc('No other active devices found.', 'Nessun altro dispositivo attivo trovato.'), 'info');
              return;
            }
            let totalMsgs = 0;
            for (const target of targets) {
              const res = await auth.syncHistoryToDevice(target.device_num);
              totalMsgs += res.syncedMessages;
            }
            toast(
              loc(`Synced ${totalMsgs} messages to linked devices.`, `Sincronizzati ${totalMsgs} messaggi sui dispositivi collegati.`),
              'success',
            );
          }}
          onToggleBetaProgram={async (enabled) => {
            await settingsCtx.updateSettings({ isBetaChannel: enabled });
          }}
          onRequestNotificationPermission={() => requestNotificationPermission()}
          canInstallPwa={pwaState.canInstall}
          onInstallPwa={() => void settingsCtx.installPwa()}
          pwaUpdateReady={pwaState.updateReady}
          onCheckPwaUpdate={async () => {
            const hasSwUpdate = await settingsCtx.checkPwaUpdates();
            const info = await api.fetchUpdateInfo(true).catch(() => null);
            if (info && info.versionCode > APP_VERSION_CODE) setUpdateInfo(info);
            if (hasSwUpdate) toast(loc('PWA update ready!', 'Aggiornamento PWA pronto!'), 'success');
          }}
          onApplyPwaUpdate={() => settingsCtx.applyPwaUpdate()}
          transcriptionManager={{
            selectedModel: s.transcriptionModel,
            cachedBytes: totalModelCachedBytes,
            downloading: modelDownloading,
            downloadProgress: modelDownloadPct,
            downloadedModels: downloadedModelsMap,
            onDownloadModel: isNeuralModelDownloadSupported()
              ? async (modelId: TranscriptionModelId) => {
                  setModelDownloading(true);
                  setModelDownloadPct(0);
                  try {
                    const ok = await downloadTranscriptionModel(modelId, (pct) => setModelDownloadPct(pct));
                    toast(
                      ok
                        ? loc('Model downloaded to cache.', 'Modello scaricato in cache.')
                        : loc('Offline neural engine is not bundled in this browser build.', 'Motore neurale offline non incluso in questa build web.'),
                      ok ? 'success' : 'error',
                    );
                    setModelCacheSizes(await getCachedTranscriptionModelIds());
                  } finally {
                    setModelDownloading(false);
                  }
                }
              : undefined,
            onDeleteModel: async (modelId: TranscriptionModelId) => {
              await deleteTranscriptionModel(modelId);
              setModelCacheSizes(await getCachedTranscriptionModelIds());
              toast(loc('Cached model deleted.', 'Modello rimosso dalla cache.'), 'info');
            },
          }}
        />

        <ChatBackgroundModal
          open={bgModalOpen}
          onClose={() => setBgModalOpen(false)}
          isChatContext={bgIsChatContext}
          bgOpacity={s.bgOpacity}
          onChangeOpacity={(val) => void settingsCtx.updateSettings({ bgOpacity: val })}
          predefined={predefinedBgs}
          onPickPredefined={(bg, scope) => handleApplyBackground(bg.url, bg.isLive, scope, bg.url)}
          onUploadFile={(file, scope) => {
            void handlePersistAndApplyBgBlob(file, scope, file.name);
          }}
          onOpenAiGenerator={(scope) => {
            setAiModalTarget(scope === 'chat' ? 'bg_chat' : scope === 'global_home' ? 'bg_home' : scope === 'global_chat' ? 'bg_chat' : 'bg_both');
          }}
          onResetBackground={(scope) => {
            setBgUrls((prev) => {
              const next = { ...prev, perChat: { ...prev.perChat } };
              if (scope === 'chat' && currentChat) delete next.perChat[currentChat.id];
              else if (scope === 'global_home') next.home = null;
              else if (scope === 'global_chat') next.chat = null;
              else {
                next.home = null;
                next.chat = null;
              }
              return next;
            });
            if (scope === 'chat' && currentChat) {
              const prevKey = s.perChatBgKeys[currentChat.id];
              if (prevKey && prevKey.startsWith('bg_')) void deleteMediaCache(prevKey).catch(() => {});
              const copy = { ...s.perChatBgKeys };
              delete copy[currentChat.id];
              void settingsCtx.updateSettings({ perChatBgKeys: copy });
            } else if (scope === 'global_home') {
              if (s.globalHomeBgKey?.startsWith('bg_')) void deleteMediaCache(s.globalHomeBgKey).catch(() => {});
              void settingsCtx.updateSettings({ globalHomeBgKey: null });
            } else if (scope === 'global_chat') {
              if (s.globalChatBgKey?.startsWith('bg_')) void deleteMediaCache(s.globalChatBgKey).catch(() => {});
              void settingsCtx.updateSettings({ globalChatBgKey: null });
            } else {
              if (s.globalHomeBgKey?.startsWith('bg_')) void deleteMediaCache(s.globalHomeBgKey).catch(() => {});
              if (s.globalChatBgKey?.startsWith('bg_')) void deleteMediaCache(s.globalChatBgKey).catch(() => {});
              void settingsCtx.updateSettings({ globalHomeBgKey: null, globalChatBgKey: null });
            }
            toast(loc('Background reset', 'Sfondo ripristinato'), 'info');
          }}
        />

        <AiImageModal
          open={aiModalTarget !== null}
          onClose={() => setAiModalTarget(null)}
          apiKey={s.pollinationsApiKey}
          model={s.pollinationsModel}
          title={aiModalTarget === 'avatar' ? loc('Generate AI Avatar', 'Genera Avatar AI') : loc('AI Image Generator', 'Generatore Immagini AI')}
          applyLabel={aiModalTarget === 'chat' ? loc('Send in Chat', 'Invia in Chat') : aiModalTarget === 'avatar' ? loc('Set as Avatar', 'Imposta come Avatar') : loc('Apply Wallpaper', 'Applica Sfondo')}
          onUpdateConfig={(apiKey, model) => void settingsCtx.updateSettings({ pollinationsApiKey: apiKey, pollinationsModel: model })}
          onGenerate={async (prompt, model: PollinationsModelId, apiKey) => {
            const res = await generateAiImage({
              prompt,
              model,
              apiKey,
              translateFromItalian: s.language === 'it',
            });
            return { blob: res.blob, url: res.url };
          }}
          onApply={(file, _previewUrl) => {
            if (aiModalTarget === 'chat') {
              void activeChat.sendFile(file, { fileName: file.name, mimeType: file.type, messageType: 'image' });
            } else if (aiModalTarget === 'avatar') {
              void auth.uploadProfilePicture(file);
            } else if (aiModalTarget === 'group') {
              void activeChat.uploadGroupPicture(file);
            } else if (aiModalTarget === 'bg_home') {
              void handlePersistAndApplyBgBlob(file, 'global_home', file.name);
            } else if (aiModalTarget === 'bg_chat') {
              void handlePersistAndApplyBgBlob(file, currentChat ? 'chat' : 'global_chat', file.name);
            } else {
              void handlePersistAndApplyBgBlob(file, 'both', file.name);
            }
          }}
        />

        <StickerModal
          open={stickerOpen}
          onClose={() => setStickerOpen(false)}
          stickers={stickers}
          stickerUrls={stickerUrls}
          onSendSticker={(st) => {
            const blob = stickerBlobsRef.current.get(st.id);
            if (!blob) return;
            void activeChat.sendFile(blob, {
              fileName: `sticker_${st.name.replace(/\.[^.]+$/, '')}.webp`,
              mimeType: st.mimeType || 'image/webp',
              messageType: 'image',
            });
            setStickers((prev) => {
              const next = prev.map((x) => (x.id === st.id ? { ...x, lastUsedAt: Date.now() } : x));
              void persistStickerPack(next);
              return next;
            });
          }}
          onToggleFavorite={(id) =>
            setStickers((prev) => {
              const next = prev.map((x) => (x.id === id ? { ...x, isFavorite: !x.isFavorite } : x));
              void persistStickerPack(next);
              return next;
            })
          }
          onDeleteSticker={(id) => {
            stickerBlobsRef.current.delete(id);
            void deleteMediaCache(id).catch(() => {});
            setStickers((prev) => {
              const next = prev.filter((x) => x.id !== id);
              void persistStickerPack(next);
              return next;
            });
          }}
          onDeleteAll={() =>
            openConfirm({
              title: loc('Delete All Stickers', 'Elimina tutti gli sticker'),
              message: loc('Delete all imported stickers?', 'Eliminare tutti gli sticker importati?'),
              confirmLabel: loc('Delete All', 'Elimina tutti'),
              danger: true,
              onConfirm: () => {
                for (const key of stickerBlobsRef.current.keys()) {
                  void deleteMediaCache(key).catch(() => {});
                }
                stickerBlobsRef.current.clear();
                void clearStickerPacks().catch(() => {});
                setStickers([]);
              },
            })
          }
          onImportFiles={(files) => void handleImportStickers(files)}
          onExportZip={() => void handleExportStickers()}
        />

        <CameraCaptureModal
          open={cameraOpen}
          onClose={() => setCameraOpen(false)}
          onCapture={(file) => setEditorFile(file)}
        />

        <ImageEditorModal
          open={!!editorFile}
          file={editorFile}
          onClose={() => setEditorFile(null)}
          onSend={(edited, caption) => {
            void activeChat.sendFile(edited, {
              fileName: edited.name,
              mimeType: edited.type,
              messageType: 'image',
              caption: caption || null,
            });
          }}
        />

        <QrScannerModal
          open={qrScanMode !== null}
          onClose={() => setQrScanMode(null)}
          onScan={(raw) => {
            if (qrScanMode === 'link_device' || raw.startsWith('cryptionchat://link')) {
              if (!auth.isPrimary) {
                toast(
                  loc(
                    'Only the primary device can approve and certify new devices.',
                    'Solo il dispositivo principale può approvare e certificare nuovi dispositivi.',
                  ),
                  'error',
                );
                return;
              }
              const parsed = parseDeviceLinkQrUri(raw);
              if (!parsed) {
                toast(loc('Invalid device-link QR code', 'Codice QR di collegamento non valido'), 'error');
                return;
              }
              void auth.getDeviceLinkInfo(parsed.pair).then(async (infoRes) => {
                const info = infoRes.data;
                if (infoRes.status !== 'success' || !info) {
                  toast(infoRes.message || loc('Link request expired or invalid', 'Richiesta di collegamento scaduta o non valida'), 'error');
                  return;
                }
                const computedFp = (await sha256Hex(info.identity_sign_key)).toLowerCase();
                if (!computedFp.startsWith(parsed.fp.toLowerCase())) {
                  toast(
                    loc(
                      'Fingerprint mismatch! QR code does not match server key. Linking aborted.',
                      'Impronta non corrispondente! Il QR non coincide con la chiave sul server. Collegamento annullato.',
                    ),
                    'error',
                  );
                  return;
                }
                openConfirm({
                  title: loc('Approve Linked Device', 'Approva dispositivo collegato'),
                  message: (
                    <div className="flex-col gap-1">
                      <div>
                        {loc(
                          `Link "${info.device_label || info.platform}" (${info.platform}) as Device #${info.next_device_num}?`,
                          `Collegare "${info.device_label || info.platform}" (${info.platform}) come Dispositivo #${info.next_device_num}?`,
                        )}
                      </div>
                      <div className="mono" style={{ fontSize: 12, color: 'var(--cc-verified)' }}>
                        ✓ FP: {computedFp.slice(0, 16)}
                      </div>
                    </div>
                  ),
                  confirmLabel: loc('Approve & Certify', 'Approva e Certifica'),
                  onConfirm: async () => {
                    const res = await auth.approveDeviceLink(parsed.pair);
                    if (res.status === 'success') {
                      toast(loc('Device linked & certified!', 'Dispositivo collegato e certificato!'), 'success');
                      await refreshDevices();
                    } else {
                      toast(res.message || loc('Failed to link device', 'Collegamento dispositivo fallito'), 'error');
                    }
                  },
                });
              });
            } else if (qrScanMode === 'safety') {
              void activeChat.verifyPeerQr(raw, safetyModal.peerUserId).then((ok) => {
                toast(ok ? loc('QR verified successfully!', 'QR verificato con successo!') : loc('QR mismatch!', 'QR non corrispondente!'), ok ? 'success' : 'error');
              });
            } else if (raw.startsWith('cryptionchat://verify')) {
              toast(loc('Safety QR scanned — open that contact chat to verify.', 'QR sicurezza rilevato — apri la chat del contatto per verificare.'), 'info');
            } else {
              const match = raw.match(/[?&]code=([A-Za-z0-9_-]{4,64})/);
              const code = match ? match[1] : raw.trim();
              if (!JOIN_CODE_RE.test(code)) {
                toast(loc('Invalid QR code', 'Codice QR non valido'), 'error');
                return;
              }
              void chats.joinGroup(code).then((res) => {
                if (res.ok && res.groupId) {
                  toast(loc('Joined group!', 'Entrato nel gruppo!'), 'success');
                  void activeChat.openChat(res.groupId);
                } else {
                  toast(res.error || loc('Invalid QR code', 'Codice QR non valido'), 'error');
                }
              });
            }
          }}
        />

        <MediaViewerModal
          open={mediaViewer.open}
          url={mediaViewer.url}
          type={mediaViewer.type}
          name={mediaViewer.name}
          fileSize={mediaViewer.fileSize}
          textContent={mediaViewer.textContent}
          isViewOnce={mediaViewer.isViewOnce}
          viewerWatermark={auth.session.username.toUpperCase()}
          onClose={() => {
            if (mediaViewer.isViewOnce) {
              revokeObjectUrlIfBlob(mediaViewer.url);
              if (mediaViewer.messageId) {
                void activeChat.markViewOnceOpened(mediaViewer.messageId);
                setMediaUrls((prev) => {
                  const next = { ...prev };
                  revokeObjectUrlIfBlob(next[mediaViewer.messageId!]);
                  delete next[mediaViewer.messageId!];
                  return next;
                });
              }
            }
            setMediaViewer({ open: false, url: null, type: 'image' });
          }}
        />

        {/* Legacy identity mismatch warning shown ONLY if primary device (#1) conflicts with server */}
        <Modal
          open={auth.hasServerIdentityWarning && (auth.session.deviceNum ?? 1) === 1}
          onClose={auth.dismissServerIdentityWarning}
          title={
            <span className="flex items-center gap-2" style={{ color: 'var(--color-error)' }}>
              <ShieldAlert size={20} />
              {loc('Existing Server Identity Detected', 'Chiave Identità Server Rilevata')}
            </span>
          }
          size="sm"
          footer={
            <>
              <button type="button" className="btn btn-ghost" onClick={auth.dismissServerIdentityWarning}>
                {loc('Keep Existing Keys', 'Annulla (Mantieni Android)')}
              </button>
              <button
                type="button"
                className="btn btn-danger-solid"
                onClick={() => {
                  void auth.publishIdentityKeys(true).then((ok) => {
                    toast(
                      ok
                        ? loc('Web identity keys published.', 'Chiavi Web pubblicate sul server.')
                        : loc('Failed to publish keys.', 'Pubblicazione chiavi fallita.'),
                      ok ? 'success' : 'error',
                    );
                  });
                }}
              >
                {loc('Overwrite Server Keys', 'Sovrascrivi Chiavi Server')}
              </button>
            </>
          }
        >
          <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.55 }}>
            {loc(
              'This account already has an E2EE identity bundle published on the server (likely from your Android device). Publishing new Web keys will overwrite it and trigger a KEY_CHANGED warning for your contacts.',
              'Questo account ha già un bundle di chiavi E2EE pubblicato sul server (probabilmente dall’app Android). Pubblicare le nuove chiavi Web sovrascriverà il bundle e genererà un avviso KEY_CHANGED sui dispositivi dei tuoi contatti.',
            )}
          </p>
        </Modal>

        <ConfirmModal
          open={confirmState.open}
          onClose={() => setConfirmState((p) => ({ ...p, open: false }))}
          title={confirmState.title}
          message={confirmState.message}
          confirmLabel={confirmState.confirmLabel}
          danger={confirmState.danger}
          requireTypedMatch={confirmState.requireTypedMatch}
          typedPlaceholder={confirmState.typedPlaceholder}
          onConfirm={confirmState.onConfirm}
        />

        <ToastContainer toasts={toasts} onDismiss={(id) => setToasts((prev) => prev.filter((t) => t.id !== id))} />
      </div>
    </I18nProvider>
  );
};
