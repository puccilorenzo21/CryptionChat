/**
 * AppSettings, PanicConfig, PrivacySettings, GlassmorphismSettings, Language/Theme storage,
 * drafts, local-only pinned/starred message IDs, and `wipeAllLocalData()` for Panic / Self-Destruct.
 */

import type {
  AppSettings,
  GlassmorphismSettings,
  LanguageCode,
  NotificationSettings,
  PanicConfig,
  ProxySettings,
  ThemeMode,
  UserPrivacySettings,
} from '../types';
import { CRYPTO_CONSTANTS } from '../types';
import { loadSettingRecord, saveSettingRecord, wipeDatabase } from './indexedDb';
import {
  hashPanicCodePbkdf2,
  verifyPanicCode as verifyVaultPanicCode,
} from '../crypto/vault';
import { constantTimeEqualStr } from '../crypto/safeBase64';
import { defaultOutboxManager } from './outbox';

const SETTINGS_RECORD_ID = 'app_settings_v1';
const THEME_STORAGE_KEY = 'cc_theme';
const LANG_STORAGE_KEY = 'cc_lang';
const DEVICE_ID_STORAGE_KEY = 'cc_raw_device_id';
const DRAFTS_RECORD_ID = 'chat_drafts_v1';
const STARRED_RECORD_ID = 'local_starred_msgs_v1';
const PINNED_MSGS_RECORD_ID = 'local_pinned_msgs_v1';

export const DEFAULT_GLASS_SETTINGS: GlassmorphismSettings = {
  bgBlurRadius: 0,
  homeCardTransparency: 70,
  navBarTransparency: 80,
  chatInputTransparency: 80,
  toolbarTransparency: 100,
  chatCardTransparency: 15,
  chatCardReflection: 100,
  chatCardStrokeWidth: 0,
};

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  mentionSoundDurationSec: 10,
  respectSilentMode: false,
  showNotificationContent: false,
  enableDesktopNotifications: true,
};

export const DEFAULT_PRIVACY_SETTINGS: UserPrivacySettings = {
  sendReadReceipts: true,
  hideOnlineStatus: false,
  disableTypingIndicator: false,
  autoEnableZeroKnowledge: true,
  autoDownloadMedia: true,
};

export const DEFAULT_PROXY_SETTINGS: ProxySettings = {
  useSocks5Proxy: false,
  host: '127.0.0.1',
  port: 9050,
  disableCallsLowLeakMode: false,
};

export function createDefaultPanicConfig(now: number = Date.now()): PanicConfig {
  return {
    panicCodeHash: null,
    remoteKillCodeHash: null,
    deadManSwitchDays: 0,
    deleteAccountOnPanic: false,
    panicHotkey: 'Ctrl+Shift+X',
    blurOnUnfocus: false,
    camouflageEnabled: false,
    lastActiveAt: now,
  };
}

export function detectDefaultLanguage(): LanguageCode {
  try {
    const saved = localStorage.getItem(LANG_STORAGE_KEY);
    if (saved === 'it' || saved === 'en') return saved;
  } catch {
    // ignore
  }
  if (typeof navigator !== 'undefined' && typeof navigator.language === 'string') {
    return navigator.language.toLowerCase().startsWith('it') ? 'it' : 'en';
  }
  return 'en';
}

export function detectDefaultTheme(): ThemeMode {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark' || saved === 'oled') return saved;
  } catch {
    // ignore
  }
  return 'oled';
}

export function createDefaultSettings(): AppSettings {
  return {
    theme: detectDefaultTheme(),
    language: detectDefaultLanguage(),
    glass: { ...DEFAULT_GLASS_SETTINGS },
    notifications: { ...DEFAULT_NOTIFICATION_SETTINGS },
    privacy: { ...DEFAULT_PRIVACY_SETTINGS },
    proxy: { ...DEFAULT_PROXY_SETTINGS },
    panic: createDefaultPanicConfig(),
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
  };
}

function mergeSettings(partial: Partial<AppSettings> | null): AppSettings {
  const base = createDefaultSettings();
  if (!partial) return base;
  return {
    ...base,
    ...partial,
    glass: { ...base.glass, ...(partial.glass ?? {}) },
    notifications: { ...base.notifications, ...(partial.notifications ?? {}) },
    privacy: { ...base.privacy, ...(partial.privacy ?? {}) },
    proxy: { ...base.proxy, ...(partial.proxy ?? {}) },
    panic: { ...base.panic, ...(partial.panic ?? {}) },
    perChatBgKeys: { ...(partial.perChatBgKeys ?? {}) },
    pinnedChatIds: Array.isArray(partial.pinnedChatIds) ? [...partial.pinnedChatIds] : [],
  };
}

function mirrorThemeAndLanguage(settings: AppSettings): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, settings.theme);
    localStorage.setItem(LANG_STORAGE_KEY, settings.language);
  } catch {
    // ignore
  }
  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('data-theme', settings.theme);
    document.documentElement.lang = settings.language;
  }
}

export async function loadSettings(): Promise<AppSettings> {
  const stored = await loadSettingRecord<Partial<AppSettings>>(SETTINGS_RECORD_ID);
  const merged = mergeSettings(stored);
  mirrorThemeAndLanguage(merged);
  return merged;
}

export async function saveSettings(settings: AppSettings): Promise<AppSettings> {
  const merged = mergeSettings(settings);
  await saveSettingRecord(SETTINGS_RECORD_ID, merged);
  mirrorThemeAndLanguage(merged);
  return merged;
}

export async function updateSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
  const current = await loadSettings();
  const next = mergeSettings({
    ...current,
    ...patch,
    glass: patch.glass ? { ...current.glass, ...patch.glass } : current.glass,
    notifications: patch.notifications
      ? { ...current.notifications, ...patch.notifications }
      : current.notifications,
    privacy: patch.privacy ? { ...current.privacy, ...patch.privacy } : current.privacy,
    proxy: patch.proxy ? { ...current.proxy, ...patch.proxy } : current.proxy,
    panic: patch.panic ? { ...current.panic, ...patch.panic } : current.panic,
    perChatBgKeys: patch.perChatBgKeys ?? current.perChatBgKeys,
    pinnedChatIds: patch.pinnedChatIds ?? current.pinnedChatIds,
  });
  return saveSettings(next);
}

// ==================== Local device ID (persisted across logout, wiped on panic) ====================

const utf8Encoder = new TextEncoder();

async function sha256Hex(input: string): Promise<string> {
  const bytes = utf8Encoder.encode(input);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', copy.buffer));
  let hex = '';
  for (let i = 0; i < digest.length; i++) {
    hex += digest[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function getOrCreateRawDeviceId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_ID_STORAGE_KEY);
    if (existing && existing.length >= 8) return existing;
    let created: string;
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      created = crypto.randomUUID();
    } else {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      created = `web_${Date.now()}_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
    }
    localStorage.setItem(DEVICE_ID_STORAGE_KEY, created);
    return created;
  } catch {
    return 'web_ephemeral_device';
  }
}

/** 64-char lowercase salted SHA-256 device ID matching Android `DeviceUtils.kt`. */
export async function getHashedDeviceId(): Promise<string> {
  const raw = getOrCreateRawDeviceId();
  return sha256Hex(`${raw}${CRYPTO_CONSTANTS.DEVICE_ID_SALT}`);
}

// ==================== Panic Hash & Dead Man's Switch Helpers ====================

/** Hash panic / remote-kill code using salted PBKDF2-SHA256 (600,000 iterations). */
export async function hashPanicCode(code: string): Promise<string> {
  return hashPanicCodePbkdf2(code.trim());
}

/** Verify panic code in constant time (supports PBKDF2: default and legacy SHA256: hashes). */
export async function verifyPanicCode(input: string, storedHash: string | null): Promise<boolean> {
  const trimmed = input.trim();
  if (!storedHash || !trimmed) return false;
  if (storedHash.startsWith('PBKDF2:') || storedHash.startsWith('SHA256:')) {
    return verifyVaultPanicCode(trimmed, storedHash, { allowLegacyPlaintext: false });
  }
  void constantTimeEqualStr;
  return false;
}

export function isDeadManSwitchExpired(panic: PanicConfig, now: number = Date.now()): boolean {
  if (panic.deadManSwitchDays <= 0 || !panic.lastActiveAt) return false;
  const thresholdMs = panic.deadManSwitchDays * 24 * 60 * 60 * 1000;
  return now - panic.lastActiveAt > thresholdMs;
}

// ==================== Local Drafts, Pinned & Starred Messages ====================

export async function loadDrafts(): Promise<Record<number, string>> {
  return (await loadSettingRecord<Record<number, string>>(DRAFTS_RECORD_ID)) ?? {};
}

export async function saveDraft(groupId: number, text: string): Promise<Record<number, string>> {
  const drafts = await loadDrafts();
  if (!text) {
    delete drafts[groupId];
  } else {
    drafts[groupId] = text;
  }
  await saveSettingRecord(DRAFTS_RECORD_ID, drafts);
  return drafts;
}

export async function loadStarredMessageIds(): Promise<Record<number, number[]>> {
  return (await loadSettingRecord<Record<number, number[]>>(STARRED_RECORD_ID)) ?? {};
}

export async function toggleStarredMessage(
  groupId: number,
  messageId: number,
): Promise<number[]> {
  const map = await loadStarredMessageIds();
  const current = new Set(map[groupId] ?? []);
  if (current.has(messageId)) current.delete(messageId);
  else current.add(messageId);
  const nextList = Array.from(current).sort((a, b) => a - b);
  if (nextList.length === 0) delete map[groupId];
  else map[groupId] = nextList;
  await saveSettingRecord(STARRED_RECORD_ID, map);
  return nextList;
}

export async function loadPinnedMessageIds(): Promise<Record<number, number[]>> {
  return (await loadSettingRecord<Record<number, number[]>>(PINNED_MSGS_RECORD_ID)) ?? {};
}

export async function togglePinnedMessage(
  groupId: number,
  messageId: number,
): Promise<number[]> {
  const map = await loadPinnedMessageIds();
  const current = new Set(map[groupId] ?? []);
  if (current.has(messageId)) current.delete(messageId);
  else current.add(messageId);
  const nextList = Array.from(current).sort((a, b) => a - b);
  if (nextList.length === 0) delete map[groupId];
  else map[groupId] = nextList;
  await saveSettingRecord(PINNED_MSGS_RECORD_ID, map);
  return nextList;
}

// ==================== Full Local Wipe (Panic / Self-Destruct / Logout) ====================

export interface WipeOptions {
  /** Keep persistent raw device ID (recommended for normal logout, false for panic/wipe). */
  preserveDeviceId?: boolean;
  clearCaches?: boolean;
  clearServiceWorkers?: boolean;
  clearOpfs?: boolean;
}

export async function wipeAllLocalData(options: WipeOptions = {}): Promise<void> {
  const preservedDeviceId =
    options.preserveDeviceId && typeof localStorage !== 'undefined'
      ? localStorage.getItem(DEVICE_ID_STORAGE_KEY)
      : null;

  // 0. Stop outbox timers & drop in-memory queues immediately.
  defaultOutboxManager.resetMemoryOnly();

  // 1. Delete encrypted IndexedDB database completely.
  await wipeDatabase().catch(() => undefined);

  // 2. Clear sessionStorage & localStorage.
  try {
    sessionStorage.clear();
  } catch {
    // ignore
  }
  try {
    localStorage.clear();
    if (preservedDeviceId) {
      localStorage.setItem(DEVICE_ID_STORAGE_KEY, preservedDeviceId);
    }
  } catch {
    // ignore
  }

  // 3. Delete Cache API entries.
  if (options.clearCaches !== false && typeof caches !== 'undefined') {
    try {
      const names = await caches.keys();
      await Promise.all(names.map((name) => caches.delete(name)));
    } catch {
      // ignore
    }
  }

  // 4. Unregister Service Workers.
  if (options.clearServiceWorkers !== false && typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    try {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    } catch {
      // ignore
    }
  }

  // 5. Wipe OPFS if available.
  if (
    options.clearOpfs !== false &&
    typeof navigator !== 'undefined' &&
    typeof navigator.storage?.getDirectory === 'function'
  ) {
    try {
      const root = await navigator.storage.getDirectory();
      const entries = (root as unknown as { keys?: () => AsyncIterable<string> }).keys;
      if (typeof entries === 'function') {
        for await (const name of entries.call(root)) {
          await root.removeEntry(name, { recursive: true }).catch(() => undefined);
        }
      }
    } catch {
      // ignore
    }
  }
}
