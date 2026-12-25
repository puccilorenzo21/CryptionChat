import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Lock, ShieldAlert, ShieldCheck } from 'lucide-react';
import type {
  ChatSummary,
  MainNavTab,
  Message,
  PollinationsModelId,
  PredefinedBackground,
  SafetyVerificationInfo,
  StickerItem,
  ThemeMode,
  UpdateInfo,
} from './types';
import { computeIdentityFingerprint } from './crypto';
import { useApp } from './state';
import {
  clearStickerPacks,
  deleteMediaCache,
  getMediaCache,
  loadAllStickerPacks,
  saveMediaCache,
  saveStickerPack,
} from './storage';
import { t as i18nT } from './i18n/strings';
import { I18nProvider } from './components/common/i18n';
import {
  audioRecorder,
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
  clearWebAuthnCredential,
  translateText,
  triggerZipDownload,
  verifyLockPin,
  verifyWebAuthnBiometric,
  voiceTranscriber,
} from './services';
import { AuthScreen } from './components/auth/AuthScreen';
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
import { ChatRoom } from './components/chat/ChatRoom';
import { ChatBackgroundModal, type BackgroundScope } from './components/chat/ChatBackgroundModal';
import { MediaViewerModal } from './components/chat/MediaViewerModal';
import { AiImageModal } from './components/chat/AiImageModal';
import { StickerModal } from './components/chat/StickerModal';
import { GroupInfoDrawer } from './components/modals/GroupInfoDrawer';
import { ProfileModal } from './components/modals/ProfileModal';
import { SafetyVerificationModal } from './components/modals/SafetyVerificationModal';
import { SettingsModal, type SettingsTabSection } from './components/modals/SettingsModal';
import { CallOverlay } from './components/modals/CallOverlay';
import { CameraCaptureModal } from './components/common/CameraCaptureModal';
import { QrScannerModal } from './components/common/QrScannerModal';
import { ImageEditorModal } from './components/common/ImageEditorModal';
import { DecoyScreen } from './components/common/DecoyScreen';
import { Modal } from './components/common/Modal';
import { ToastContainer, type ToastMessage } from './components/common/ToastContainer';
import { applyGlassmorphismVars, getChatDisplayName, resolveMediaUrl } from './components/common/format';

const APP_VERSION = '79.1 (beta)';
const APP_VERSION_CODE = 79;
const JOIN_CODE_RE = /^[A-Za-z0-9_-]{4,64}$/;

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
  const app = useApp();
  const { auth, chats, activeChat, call, settings: settingsCtx, api, networkQuality, isPolling } = app;
  const s = settingsCtx.settings;
  const it = s.language === 'it';
  const tr = useCallback((key: Parameters<typeof i18nT>[1]) => i18nT(s.language, key), [s.language]);

  // Navigation & modal state
  const [navTab, setNavTab] = useState<MainNavTab>('chats');
  const [searchOpen, setSearchOpen] = useState(false);
  const [addGroupOpen, setAddGroupOpen] = useState(false);
  const [qrScanMode, setQrScanMode] = useState<'global' | 'safety' | null>(null);
  const [inviteChat, setInviteChat] = useState<ChatSummary | null>(null);
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [bugReportOpen, setBugReportOpen] = useState(false);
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
  const [safetyModal, setSafetyModal] = useState<{ open: boolean; peerUserId?: number; info: SafetyVerificationInfo | null; name: string }>({
    open: false,
    info: null,
    name: '',
  });
  const [mediaViewer, setMediaViewer] = useState<{
    open: boolean;
    url: string | null;
    type: 'image' | 'video' | 'audio' | 'text' | 'file';
    name?: string;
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

  // Stickers (in-session store backed by JSZip import/export)
  const [stickers, setStickers] = useState<StickerItem[]>([]);
  const stickerBlobsRef = useRef<Map<string, Blob>>(new Map());
  const [stickerUrls, setStickerUrls] = useState<Record<string, string>>({});

  // Audio recording state
  const [recActive, setRecActive] = useState(false);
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
      setRecDurationMs(st.durationMs);
      setRecLevels(st.waveformBars);
    });
  }, []);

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
      setSafetyModal({ open: false, info: null, name: '' });
      setMediaViewer({ open: false, url: null, type: 'image' });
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
        toast(it ? 'Codice invito non valido' : 'Invalid invite code', 'error');
        return;
      }
      void chats.joinGroup(joinCode).then((res) => {
        if (res.ok && res.groupId) {
          toast(it ? 'Entrato nel gruppo!' : 'Joined group!', 'success');
          void activeChat.openChat(res.groupId);
        } else if (res.error) {
          toast(res.error, 'error');
        }
      });
    }
  }, [auth.isAuthenticated]);

  // Load own fingerprint for Profile QR
  useEffect(() => {
    if (!profileOpen || !app.orchestrator || !auth.session) return;
    const uid = auth.session.userId;
    app.orchestrator
      .getIdentity()
      .then((id) => (id ? computeIdentityFingerprint(uid, id.ikSignPubB64, id.ikDhPubB64) : null))
      .then(setMyFingerprintHex)
      .catch(() => {});
  }, [profileOpen, app.orchestrator, auth.session]);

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
          toast(it ? 'Cattura schermo rilevata — contenuto oscurato.' : 'Capture shortcut detected — screen protected.', 'error');
        }
      },
    });
    return () => {
      window.removeEventListener('keydown', onKey);
      cleanupDeterrent();
    };
  }, [auth.isAuthenticated, s.panic.panicHotkey, s.panic.blurOnUnfocus, settingsCtx, toast, it]);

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
        toast(err instanceof Error ? err.message : 'Download failed', 'error');
        return null;
      } finally {
        inflightMediaDownloadsRef.current.delete(msg.id);
      }
    },
    [mediaUrls, activeChat, toast],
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
        name: peerName || (currentChat ? getChatDisplayName(currentChat, auth.session?.username) : 'Contact'),
      });
    },
    [activeChat, currentChat, auth.session?.username],
  );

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
    toast(it ? 'Sfondo aggiornato' : 'Background updated', 'success');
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
        if (!detectedMime) continue; // Reject SVG / HTML / spoofed non-sticker images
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
      toast(it ? `Importati ${added} sticker` : `Imported ${added} stickers`, 'success');
    } else {
      toast(it ? 'Nessuno sticker valido trovato' : 'No valid stickers found', 'error');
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
      toast(it ? 'Pack sticker esportato' : 'Sticker pack exported', 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Export failed', 'error');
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
          <div style={{ fontSize: 13, color: 'var(--color-on-surface-variant)' }}>Initializing encrypted vault...</div>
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
    <div className={`app-shell ${currentChat ? 'has-active-chat' : 'no-active-chat'} ${privacyBlurred ? 'app-blurred' : ''}`}>
      {/* Hidden WebRTC remote audio output */}
      <audio ref={remoteAudioRef} autoPlay playsInline style={{ display: 'none' }} />

      {/* Global home background */}
      {bgUrls.home && (
        <div className="bg-layer">
          <img src={bgUrls.home} alt="" className="bg-layer-media" />
          <div className="bg-layer-scrim" />
        </div>
      )}

      {/* Privacy Blur-on-Blur Curtain */}
      {privacyBlurred && (
        <div className="privacy-curtain">
          <Lock size={44} color="var(--color-primary)" />
          <div style={{ fontSize: 18, fontWeight: 700 }}>CryptionChat Protected</div>
          <div style={{ fontSize: 13, opacity: 0.78 }}>Return focus to reveal your encrypted chats.</div>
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
              toast(it ? 'Protocollo Panic eseguito' : 'Panic wipe executed', 'error');
              return 'panic';
            }
            const lockoutMs = getPinLockoutRemainingMs();
            if (lockoutMs > 0) {
              toast(
                it
                  ? `Troppi tentativi. Riprova tra ${Math.ceil(lockoutMs / 1000)}s.`
                  : `Too many attempts. Retry in ${Math.ceil(lockoutMs / 1000)}s.`,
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
                it
                  ? `PIN bloccato per ${Math.ceil(nextLock / 1000)}s.`
                  : `PIN locked for ${Math.ceil(nextLock / 1000)}s.`,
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
        appVersion={APP_VERSION}
        onSelectChat={(id) => {
          setGroupDrawerOpen(false);
          void activeChat.openChat(id);
        }}
        onOpenSearchUsers={() => setSearchOpen(true)}
        onOpenAddGroup={() => setAddGroupOpen(true)}
        onOpenQrScanner={() => setQrScanMode('global')}
        onToggleCamouflage={() => settingsCtx.toggleCamouflage()}
        onTriggerPanic={() => {
          if (window.confirm(it ? 'Eseguire Panic Wipe IMMEDIATO di tutti i dati locali?' : 'Execute IMMEDIATE Panic Wipe of all local data?')) {
            void auth.triggerPanicWipe();
          }
        }}
        onPinChat={(id) => void chats.togglePinChat(id)}
        onInviteGroup={(c) => setInviteChat(c)}
        onLeaveGroup={(c) => {
          if (window.confirm(`Leave ${c.group_name}?`)) void chats.leaveGroup(c.id);
        }}
        onDeleteChat={(c) => {
          if (window.confirm(`Delete ${getChatDisplayName(c, auth.session?.username)}? This is irreversible.`)) {
            void chats.deleteGroup(c.id);
          }
        }}
        onOpenProfileModal={() => setProfileOpen(true)}
        onUploadOwnAvatar={(file) => {
          setAvatarUploadProgress(5);
          void auth.uploadProfilePicture(file, (pct) => setAvatarUploadProgress(pct)).then((res) => {
            setAvatarUploadProgress(null);
            toast(res.status === 'success' ? 'Avatar updated' : res.message, res.status === 'success' ? 'success' : 'error');
          });
        }}
        onOpenAiAvatar={() => setAiModalTarget('avatar')}
        onRemoveOwnAvatar={() => void auth.removeProfilePicture().then(() => toast('Avatar removed', 'info'))}
        onOpenChangeUsername={() => setProfileOpen(true)}
        onLogout={() => void auth.logout()}
        onOpenSettingsSection={(sec) => {
          setSettingsSection(sec as SettingsTabSection);
          setSettingsOpen(true);
        }}
        onToggleTheme={cycleTheme}
        onToggleLanguage={() => void settingsCtx.updateSettings({ language: s.language === 'it' ? 'en' : 'it' })}
        onOpenChangelog={() => setChangelogOpen(true)}
        onOpenBugReport={() => setBugReportOpen(true)}
        onClearCache={() => void settingsCtx.clearCache().then(() => toast('Cache cleared', 'success'))}
        onDeleteAccount={() => {
          if (window.confirm('PERMANENTLY delete your CryptionChat account and all messages?')) {
            void auth.deleteAccount();
          }
        }}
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
              typingUsers={activeChat.typingUsers}
              currentUserId={auth.session.userId}
              currentUsername={auth.session.username}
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
              onReact={(id, emoji) => void activeChat.reactToMessage(id, emoji)}
              onFetchReadReceipts={async (id) => {
                const res = await activeChat.getMessageReadBy(id);
                return res.data || [];
              }}
              onForwardMessage={(msg, targetGroupId) => {
                const content = msg.decryptedText || msg.message;
                void activeChat.openChat(targetGroupId).then(() => activeChat.sendMessage(content));
                toast('Message forwarded', 'success');
              }}
              onTogglePinLocal={(id) => void activeChat.togglePinMessage(id)}
              onToggleStarLocal={(id) => void activeChat.toggleStarMessage(id)}
              onCopyMessage={(msg) => {
                const txt = msg.decryptedText || msg.message;
                void navigator.clipboard?.writeText(txt);
                void activeChat.reactToMessage(msg.id, '📋');
                toast('Copied', 'success');
              }}
              onTranslateMessage={(msg) => {
                const txt = msg.decryptedText || msg.message;
                if (!txt) return;
                void translateText(txt, 'auto', s.language).then((res) => {
                  setTranslations((prev) => ({ ...prev, [msg.id]: res }));
                }).catch(() => toast('Translation unavailable', 'error'));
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
                    toast(err instanceof Error ? err.message : 'Transcription failed', 'error');
                  } finally {
                    setTranscribingIds((p) => ({ ...p, [msg.id]: false }));
                  }
                })();
              }}
              onOpenMedia={(msg, url) => {
                const mime = msg.fileMetadata?.mime || msg.file_mime_type || '';
                const isVideo = mime.startsWith('video/');
                if (url) {
                  setMediaViewer({
                    open: true,
                    url,
                    type: isVideo ? 'video' : 'image',
                    name: msg.fileMetadata?.name || msg.file_name || 'Media',
                  });
                }
              }}
              onRequestDownloadMedia={(msg) => void ensureMediaLoaded(msg)}
              onOpenViewOnce={(msg) => {
                void (async () => {
                  const meta = msg.fileMetadata;
                  const t = meta?.msg_type || msg.message_type;
                  if (msg.file_id) {
                    const url = await ensureMediaLoaded(msg, { cacheUrl: false });
                    if (!url) return;
                    setMediaViewer({
                      open: true,
                      url,
                      type: meta?.mime?.startsWith('video/') ? 'video' : t === 'audio' ? 'audio' : 'image',
                      name: meta?.name || 'Ephemeral Media',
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
                if (files.length === 1 && files[0].type.startsWith('image/') && files[0].type !== 'image/webp' && !isViewOnce) {
                  setEditorFile(files[0]);
                  return;
                }
                for (const file of files) {
                  const messageType = file.type.startsWith('image/') ? 'image' : file.type.startsWith('audio/') ? 'audio' : 'file';
                  void activeChat.sendFile(file, {
                    fileName: file.name,
                    mimeType: file.type,
                    messageType,
                    isViewOnce,
                  });
                }
              }}
              onOpenCamera={() => setCameraOpen(true)}
              onOpenStickers={() => setStickerOpen(true)}
              onOpenAiImage={() => setAiModalTarget('chat')}
              onShareLocation={() => {
                navigator.geolocation?.getCurrentPosition(
                  (pos) => {
                    const url = `https://maps.google.com/?q=${pos.coords.latitude.toFixed(6)},${pos.coords.longitude.toFixed(6)}`;
                    void activeChat.sendMessage(url);
                  },
                  () => toast('Location permission denied', 'error'),
                );
              }}
              onRequestLocation={() => void activeChat.sendMessage('[REQ_LOC]')}
              onDeclineLocation={() => void activeChat.sendMessage(it ? 'Richiesta posizione rifiutata.' : 'Location request declined.')}
              onChangeAutoDelete={(mins) => void activeChat.setAutoDeleteMinutes(mins)}
              onTyping={activeChat.sendTyping}
              callsDisabled={s.proxy.disableCallsLowLeakMode}
              onStartCall={(protectIp) => {
                const other = activeChat.members.find((m) => m.user_id !== auth.session!.userId);
                if (!other) {
                  toast('Cannot resolve peer user ID yet', 'error');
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
              onRotateKeys={() => void activeChat.regenerateChatKeys().then((ok) => toast(ok ? 'Chat keys rotated!' : 'Rotation failed', ok ? 'success' : 'error'))}
              onClearChat={() => {
                if (window.confirm('Clear all messages in this chat?')) void activeChat.clearChatHistory();
              }}
              onSaveDraft={(val) => void chats.setDraft(currentChat.id, val)}
              recording={{
                active: recActive,
                durationMs: recDurationMs,
                levels: recLevels,
                onStart: () => void audioRecorder.start().catch((e) => toast(e instanceof Error ? e.message : 'Mic error', 'error')),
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
              onUpdateGroupName={(name) => void activeChat.changeGroupName(name).then(() => toast('Group renamed', 'success'))}
              onUploadGroupPicture={(file) => void activeChat.uploadGroupPicture(file).then(() => toast('Group photo updated', 'success'))}
              onOpenAiGroupPicture={() => setAiModalTarget('group')}
              onRemoveGroupPicture={() => void activeChat.removeGroupPicture().then(() => toast('Group photo removed', 'info'))}
              onToggleAdminsOnly={(val) => void activeChat.setAdminsOnlyChat(val)}
              onChangeAutoDelete={(mins) => void activeChat.setAutoDeleteMinutes(mins)}
              onPromoteMember={(uid, makeAdmin) => void activeChat.setMemberAdmin(uid, makeAdmin)}
              onKickMember={(uid) => {
                if (window.confirm('Kick this member?')) void activeChat.kickMember(uid);
              }}
              onVerifyMember={(uid) => {
                const m = activeChat.members.find((x) => x.user_id === uid);
                void handleOpenSafety(uid, m?.username);
              }}
              onOpenInvite={() => setInviteChat(currentChat)}
              onRotateSenderKey={() => void activeChat.regenerateChatKeys().then((ok) => toast(ok ? 'Keys rotated!' : 'Failed', ok ? 'success' : 'error'))}
              onLeaveGroup={() => {
                if (window.confirm('Leave this group?')) void chats.leaveGroup(currentChat.id);
              }}
              onDeleteGroup={() => {
                if (window.confirm('Delete permanently?')) void chats.deleteGroup(currentChat.id);
              }}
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
              Press <kbd className="mono" style={{ padding: '2px 6px', borderRadius: 5, background: 'var(--color-surface-high)' }}>Ctrl+K</kbd> to search users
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
          return { ok: false, error: 'Failed to create group' };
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
        onCopy={() => toast('Copied to clipboard', 'success')}
      />

      <UpdateChangelogModal
        open={changelogOpen}
        onClose={() => setChangelogOpen(false)}
        updateInfo={updateInfo}
        currentVersion={APP_VERSION}
        isBeta={s.isBetaChannel}
        onReloadUpdate={() => window.location.reload()}
      />

      <BugReportModal
        open={bugReportOpen}
        onClose={() => setBugReportOpen(false)}
        isItalian={it}
        onSubmit={async (category, details) => {
          const res = await settingsCtx.sendFeedback(`[${category.toUpperCase()}] ${details}`);
          if (res.status === 'success') {
            toast('Feedback sent!', 'success');
            return { ok: true };
          }
          return { ok: false, error: res.message };
        }}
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
        onUploadAvatar={(f) => {
          setAvatarUploadProgress(10);
          void auth.uploadProfilePicture(f, (pct) => setAvatarUploadProgress(pct)).then((res) => {
            setAvatarUploadProgress(null);
            toast(res.status === 'success' ? 'Avatar updated' : res.message, res.status === 'success' ? 'success' : 'error');
          });
        }}
        onRemoveAvatar={() => void auth.removeProfilePicture()}
        onOpenAiAvatar={() => setAiModalTarget('avatar')}
        onChangeUsername={async (name, pw) => {
          const res = await auth.changeUsername(name, pw);
          return { ok: res.status === 'success', error: res.message };
        }}
        onLogout={() => void auth.logout()}
        onCopy={() => toast('Fingerprint copied', 'success')}
      />

      <SafetyVerificationModal
        open={safetyModal.open}
        onClose={() => setSafetyModal((p) => ({ ...p, open: false }))}
        contactName={safetyModal.name}
        info={safetyModal.info}
        onMarkVerified={() => {
          void activeChat.markPeerVerified(safetyModal.peerUserId).then(() => {
            toast('Contact marked verified', 'success');
            void handleOpenSafety(safetyModal.peerUserId, safetyModal.name);
          });
        }}
        onAcceptKeyChange={() => {
          void activeChat.acceptPeerKeyChange(safetyModal.peerUserId).then(() => {
            toast('Key change accepted', 'info');
            void handleOpenSafety(safetyModal.peerUserId, safetyModal.name);
          });
        }}
        onRotateChatKeys={() => {
          void activeChat.regenerateChatKeys().then((ok) => {
            toast(ok ? 'Session keys rotated' : 'Failed', ok ? 'success' : 'error');
          });
        }}
        onVerifyQrPayload={async (payload) => {
          const ok = await activeChat.verifyPeerQr(payload, safetyModal.peerUserId);
          if (ok) {
            toast('QR matches pinned identity!', 'success');
            await handleOpenSafety(safetyModal.peerUserId, safetyModal.name);
            return { ok: true, message: 'QR verified! Contact identity matches.' };
          }
          toast('QR mismatch or invalid payload!', 'error');
          return { ok: false, message: 'QR mismatch or invalid payload.' };
        }}
        onOpenScanner={() => setQrScanMode('safety')}
        onCopy={() => toast('Safety number copied', 'success')}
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
          if (!isWebAuthnSupported()) return { ok: false, error: 'WebAuthn not supported in this browser.' };
          const ok = await registerWebAuthnBiometric(auth.session!.username);
          if (ok) {
            await settingsCtx.updateSettings({ biometricLockEnabled: true });
            return { ok: true };
          }
          return { ok: false, error: 'Passkey registration cancelled.' };
        }}
        onRotatePreKeys={async () => {
          await auth.rotatePreKeys();
        }}
        onResetIdentityKeys={async () => {
          if (window.confirm('Regenerate full Identity Key? Contacts will see a key-change warning.')) {
            await auth.regenerateFullIdentity();
            toast('Identity key regenerated', 'info');
          }
        }}
        onOpenBackgroundModal={() => {
          setBgIsChatContext(false);
          setBgModalOpen(true);
        }}
        onOpenChangelog={() => setChangelogOpen(true)}
        onOpenBugReport={() => setBugReportOpen(true)}
        onToggleCamouflage={() => settingsCtx.toggleCamouflage(true)}
        onTriggerPanic={() => {
          if (window.confirm('Execute EMERGENCY Panic Wipe now?')) void auth.triggerPanicWipe();
        }}
        onClearCache={() => void settingsCtx.clearCache().then(() => toast('Cache cleared', 'success'))}
        onDeleteAccount={() => {
          if (window.confirm('PERMANENTLY delete your account?')) void auth.deleteAccount();
        }}
        onLogout={() => void auth.logout()}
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
          toast('Background reset', 'info');
        }}
      />

      <AiImageModal
        open={aiModalTarget !== null}
        onClose={() => setAiModalTarget(null)}
        apiKey={s.pollinationsApiKey}
        model={s.pollinationsModel}
        title={aiModalTarget === 'avatar' ? 'Generate AI Avatar' : 'AI Image Generator'}
        applyLabel={aiModalTarget === 'chat' ? 'Send in Chat' : aiModalTarget === 'avatar' ? 'Set as Avatar' : 'Apply Wallpaper'}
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
        onDeleteAll={() => {
          if (window.confirm('Delete all imported stickers?')) {
            for (const key of stickerBlobsRef.current.keys()) {
              void deleteMediaCache(key).catch(() => {});
            }
            stickerBlobsRef.current.clear();
            void clearStickerPacks().catch(() => {});
            setStickers([]);
          }
        }}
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
          if (qrScanMode === 'safety') {
            void activeChat.verifyPeerQr(raw, safetyModal.peerUserId).then((ok) => {
              toast(ok ? 'QR verified successfully!' : 'QR mismatch!', ok ? 'success' : 'error');
            });
          } else if (raw.startsWith('cryptionchat://verify')) {
            toast('Safety QR scanned — open that contact chat to verify.', 'info');
          } else {
            const match = raw.match(/[?&]code=([A-Za-z0-9_-]{4,64})/);
            const code = match ? match[1] : raw.trim();
            if (!JOIN_CODE_RE.test(code)) {
              toast('Invalid QR code', 'error');
              return;
            }
            void chats.joinGroup(code).then((res) => {
              if (res.ok && res.groupId) {
                toast('Joined group!', 'success');
                void activeChat.openChat(res.groupId);
              } else {
                toast(res.error || 'Invalid QR code', 'error');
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

      <Modal
        open={auth.hasServerIdentityWarning}
        onClose={auth.dismissServerIdentityWarning}
        title={
          <span className="flex items-center gap-2" style={{ color: 'var(--color-error)' }}>
            <ShieldAlert size={20} />
            {it ? 'Chiave Identità Server Rilevata' : 'Existing Server Identity Detected'}
          </span>
        }
        size="sm"
        footer={
          <>
            <button type="button" className="btn btn-ghost" onClick={auth.dismissServerIdentityWarning}>
              {it ? 'Annulla (Mantieni Android)' : 'Keep Existing Keys'}
            </button>
            <button
              type="button"
              className="btn btn-danger-solid"
              onClick={() => {
                void auth.publishIdentityKeys(true).then((ok) => {
                  toast(
                    ok
                      ? (it ? 'Chiavi Web pubblicate sul server.' : 'Web identity keys published.')
                      : (it ? 'Pubblicazione chiavi fallita.' : 'Failed to publish keys.'),
                    ok ? 'success' : 'error',
                  );
                });
              }}
            >
              {it ? 'Sovrascrivi Chiavi Server' : 'Overwrite Server Keys'}
            </button>
          </>
        }
      >
        <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.55 }}>
          {it
            ? 'Questo account ha già un bundle di chiavi E2EE pubblicato sul server (probabilmente dall’app Android). Pubblicare le nuove chiavi Web sovrascriverà il bundle e genererà un avviso KEY_CHANGED sui dispositivi dei tuoi contatti.'
            : 'This account already has an E2EE identity bundle published on the server (likely from your Android device). Publishing new Web keys will overwrite it and trigger a KEY_CHANGED warning for your contacts.'}
        </p>
      </Modal>

      <ToastContainer toasts={toasts} onDismiss={(id) => setToasts((prev) => prev.filter((t) => t.id !== id))} />
    </div>
    </I18nProvider>
  );
};
