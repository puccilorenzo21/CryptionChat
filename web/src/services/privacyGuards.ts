/**
 * Browser anti-forensics & emergency privacy guard suite:
 * - Panic Code (SHA256 salted, Android PanicHelper parity) & Panic Phrase matcher
 * - Remote kill-switch command parser (/off, /reboot, /uninstall)
 * - Dead Man's Switch inactivity countdown & expiration checker
 * - 3-tap rapid panic trigger
 * - Screenshot / screen-capture deterrent (blur curtain + capture/DevTools shortcuts)
 * - Stealth / Tab Camouflage mode (document.title + favicon swap)
 * - App Lock gate: WebAuthn biometric + PIN/passcode salted hash verification
 */

import { CRYPTO_CONSTANTS } from '../types/crypto';
import { constantTimeEqualStr } from '../crypto/safeBase64';
import { hashPanicCodePbkdf2, verifyPanicCode as verifyVaultPanicCode } from '../crypto/vault';

const PANIC_HASH_PREFIX = 'SHA256:';
const PBKDF2_PREFIX = 'PBKDF2:';
const DAY_MS = 24 * 60 * 60 * 1000;
const PIN_PBKDF2_ITERATIONS = 600_000;
const PIN_MAX_FREE_ATTEMPTS = 5;
const PIN_LOCKOUT_SCHEDULE_MS = [30_000, 60_000, 300_000, 900_000];

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Hashes a panic code/phrase using salted PBKDF2-SHA256 (600,000 iterations). */
export async function hashPanicCode(code: string): Promise<string> {
  return hashPanicCodePbkdf2(code);
}

/** Constant-time check whether user input matches a stored PBKDF2 or legacy SHA256 panic code hash. */
export async function matchesPanicCode(
  input: string,
  storedHash: string | null | undefined,
): Promise<boolean> {
  if (!storedHash || !input) return false;
  return verifyVaultPanicCode(input, storedHash, { allowLegacyPlaintext: false });
}

/** Checks if a search/chat input equals a stored panic phrase hash (PBKDF2: or legacy SHA256:). */
export async function matchesPanicPhrase(
  input: string,
  storedPhraseOrHash: string | null | undefined,
): Promise<boolean> {
  const trimmed = input.trim();
  if (!trimmed || !storedPhraseOrHash) return false;
  if (storedPhraseOrHash.startsWith(PBKDF2_PREFIX) || storedPhraseOrHash.startsWith(PANIC_HASH_PREFIX)) {
    return verifyVaultPanicCode(trimmed, storedPhraseOrHash, { allowLegacyPlaintext: false });
  }
  return false;
}

/**
 * Matches incoming remote kill trigger (Android `PanicHelper.parseRemoteKillSuffix` parity).
 * Returns `""`, `"/off"`, `"/reboot"`, or `"/uninstall"` when triggered, else `null`.
 */
export function parseRemoteKillSuffix(
  decryptedText: string | null | undefined,
  remoteKillCode: string | null | undefined,
  senderUserId?: number | null,
  myUserId?: number | null,
): '' | '/off' | '/reboot' | '/uninstall' | null {
  if (
    senderUserId !== null &&
    senderUserId !== undefined &&
    myUserId !== null &&
    myUserId !== undefined &&
    senderUserId === myUserId
  ) {
    return null;
  }
  const killCode = remoteKillCode?.trim();
  if (!killCode) return null;
  const text = decryptedText?.trim();
  if (!text) return null;
  if (!text.toLowerCase().startsWith(killCode.toLowerCase())) return null;
  const suffix = text.slice(killCode.length).trim().toLowerCase();
  if (suffix === '' || suffix === '/off' || suffix === '/reboot' || suffix === '/uninstall') {
    return suffix;
  }
  return null;
}

export interface DeadManStatus {
  enabled: boolean;
  expired: boolean;
  daysRemaining: number;
  msRemaining: number;
  deadlineAt: number | null;
}

/** Evaluates Dead Man's Switch inactivity status and countdown. */
export function evaluateDeadManSwitch(
  deadManSwitchDays: number,
  lastActiveAt: number,
  nowMs = Date.now(),
): DeadManStatus {
  if (!deadManSwitchDays || deadManSwitchDays <= 0) {
    return {
      enabled: false,
      expired: false,
      daysRemaining: 0,
      msRemaining: 0,
      deadlineAt: null,
    };
  }
  const thresholdMs = deadManSwitchDays * DAY_MS;
  const deadlineAt = lastActiveAt + thresholdMs;
  const msRemaining = Math.max(0, deadlineAt - nowMs);
  const expired = nowMs >= deadlineAt;
  const daysRemaining = expired ? 0 : Math.ceil(msRemaining / DAY_MS);
  return {
    enabled: true,
    expired,
    daysRemaining,
    msRemaining,
    deadlineAt,
  };
}

/** Detects 3 rapid taps/clicks within `windowMs` to trigger panic or restore camouflage. */
export class ThreeTapDetector {
  private readonly requiredTaps: number;
  private readonly windowMs: number;
  private timestamps: number[] = [];

  constructor(requiredTaps = 3, windowMs = 900) {
    this.requiredTaps = requiredTaps;
    this.windowMs = windowMs;
  }

  registerTap(nowMs = Date.now()): boolean {
    const cutoff = nowMs - this.windowMs;
    this.timestamps = this.timestamps.filter((t) => t >= cutoff);
    this.timestamps.push(nowMs);
    if (this.timestamps.length >= this.requiredTaps) {
      this.timestamps = [];
      return true;
    }
    return false;
  }

  reset(): void {
    this.timestamps = [];
  }
}

export type CaptureShortcutType =
  | 'print_screen'
  | 'macos_screenshot'
  | 'devtools'
  | 'print_page'
  | 'save_page';

export interface ScreenshotDeterrentOptions {
  enablePrivacyCurtain?: boolean;
  detectShortcuts?: boolean;
  onCurtainChange?: (hidden: boolean) => void;
  onShortcutDetected?: (kind: CaptureShortcutType, event: KeyboardEvent) => void;
}

/** Classifies keyboard events matching OS screenshot, print, save, or DevTools shortcuts. */
export function detectCaptureShortcut(event: KeyboardEvent): CaptureShortcutType | null {
  const key = event.key.toLowerCase();
  if (key === 'printscreen') return 'print_screen';
  if (event.metaKey && event.shiftKey && (key === '3' || key === '4' || key === '5')) {
    return 'macos_screenshot';
  }
  if (key === 'f12') return 'devtools';
  if ((event.ctrlKey || event.metaKey) && event.shiftKey && (key === 'i' || key === 'j' || key === 'c')) {
    return 'devtools';
  }
  if ((event.ctrlKey || event.metaKey) && key === 'p') return 'print_page';
  if ((event.ctrlKey || event.metaKey) && key === 's') return 'save_page';
  return null;
}

/** Installs visibility/blur curtain + screenshot/DevTools shortcut deterrents. Returns cleanup fn. */
export function installScreenshotDeterrent(options: ScreenshotDeterrentOptions): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => undefined;
  }
  const enableCurtain = options.enablePrivacyCurtain ?? true;
  const detectShortcuts = options.detectShortcuts ?? true;

  const handleVisibility = () => {
    if (!enableCurtain) return;
    options.onCurtainChange?.(document.hidden);
  };
  const handleBlur = () => {
    if (!enableCurtain) return;
    options.onCurtainChange?.(true);
  };
  const handleFocus = () => {
    if (!enableCurtain) return;
    options.onCurtainChange?.(false);
  };
  const handleKeyDown = (event: KeyboardEvent) => {
    if (!detectShortcuts) return;
    const match = detectCaptureShortcut(event);
    if (match) {
      if (match === 'print_page' || match === 'save_page') {
        event.preventDefault();
      }
      options.onShortcutDetected?.(match, event);
    }
  };

  document.addEventListener('visibilitychange', handleVisibility);
  window.addEventListener('blur', handleBlur);
  window.addEventListener('focus', handleFocus);
  window.addEventListener('keydown', handleKeyDown, { capture: true });

  return () => {
    document.removeEventListener('visibilitychange', handleVisibility);
    window.removeEventListener('blur', handleBlur);
    window.removeEventListener('focus', handleFocus);
    window.removeEventListener('keydown', handleKeyDown, { capture: true });
  };
}

export type CamouflagePreset = 'calculator' | 'docs' | 'notes';

interface CamouflageMeta {
  title: string;
  faviconDataUri: string;
}

const CAMOUFLAGE_PRESETS: Record<CamouflagePreset, CamouflageMeta> = {
  calculator: {
    title: 'Calculator',
    faviconDataUri:
      'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="%23334155"/><rect x="6" y="5" width="20" height="7" rx="2" fill="%23cbd5e1"/><circle cx="10" cy="18" r="2" fill="%23e2e8f0"/><circle cx="16" cy="18" r="2" fill="%23e2e8f0"/><circle cx="22" cy="18" r="2" fill="%23f59e0b"/><circle cx="10" cy="24" r="2" fill="%23e2e8f0"/><circle cx="16" cy="24" r="2" fill="%23e2e8f0"/><circle cx="22" cy="24" r="2" fill="%23f59e0b"/></svg>',
  },
  docs: {
    title: 'Untitled document - Docs',
    faviconDataUri:
      'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect x="5" y="3" width="22" height="26" rx="3" fill="%232563eb"/><rect x="9" y="10" width="14" height="2.5" rx="1" fill="%23ffffff"/><rect x="9" y="15" width="14" height="2.5" rx="1" fill="%23ffffff"/><rect x="9" y="20" width="9" height="2.5" rx="1" fill="%23ffffff"/></svg>',
  },
  notes: {
    title: 'Meeting Notes',
    faviconDataUri:
      'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect x="4" y="4" width="24" height="24" rx="4" fill="%23eab308"/><rect x="8" y="10" width="16" height="2" rx="1" fill="%23422006"/><rect x="8" y="15" width="16" height="2" rx="1" fill="%23422006"/><rect x="8" y="20" width="11" height="2" rx="1" fill="%23422006"/></svg>',
  },
};

/** Manages Stealth / Tab Camouflage mode by swapping `document.title` & favicon. */
export class TabCamouflageController {
  private originalTitle: string | null = null;
  private originalFaviconHref: string | null = null;
  private active = false;
  private preset: CamouflagePreset = 'calculator';

  isActive(): boolean {
    return this.active;
  }

  getPreset(): CamouflagePreset {
    return this.preset;
  }

  enable(preset: CamouflagePreset = 'calculator'): void {
    if (typeof document === 'undefined') return;
    if (!this.active) {
      this.originalTitle = document.title;
      const iconLink = this.findIconLink();
      this.originalFaviconHref = iconLink?.getAttribute('href') ?? null;
    }
    this.active = true;
    this.preset = preset;
    const meta = CAMOUFLAGE_PRESETS[preset];
    document.title = meta.title;
    this.setFaviconHref(meta.faviconDataUri);
  }

  disable(): void {
    if (typeof document === 'undefined' || !this.active) return;
    if (this.originalTitle !== null) {
      document.title = this.originalTitle;
    }
    if (this.originalFaviconHref !== null) {
      this.setFaviconHref(this.originalFaviconHref);
    }
    this.active = false;
    this.originalTitle = null;
    this.originalFaviconHref = null;
  }

  toggle(preset: CamouflagePreset = this.preset): boolean {
    if (this.active) {
      this.disable();
      return false;
    }
    this.enable(preset);
    return true;
  }

  private findIconLink(): HTMLLinkElement | null {
    return document.querySelector<HTMLLinkElement>('link[rel="icon"], link[rel="shortcut icon"]');
  }

  private setFaviconHref(href: string): void {
    let link = this.findIconLink();
    if (!link) {
      link = document.createElement('link');
      link.rel = 'icon';
      document.head.appendChild(link);
    }
    link.href = href;
  }
}

export const tabCamouflage = new TabCamouflageController();

/** Checks whether a keyboard event matches a shortcut string like `"Ctrl+Shift+X"`. */
export function matchesHotkey(event: KeyboardEvent, hotkey: string): boolean {
  const parts = hotkey
    .split('+')
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) return false;
  const needCtrl = parts.includes('ctrl') || parts.includes('control');
  const needShift = parts.includes('shift');
  const needAlt = parts.includes('alt');
  const needMeta = parts.includes('meta') || parts.includes('cmd');
  const keyPart = parts.find(
    (p) => !['ctrl', 'control', 'shift', 'alt', 'meta', 'cmd'].includes(p),
  );
  if (!keyPart) return false;
  return (
    event.ctrlKey === needCtrl &&
    event.shiftKey === needShift &&
    event.altKey === needAlt &&
    event.metaKey === needMeta &&
    event.key.toLowerCase() === keyPart
  );
}

const PIN_HASH_KEY = 'cc_app_lock_pin_hash_v1';
const PIN_ATTEMPTS_KEY = 'cc_app_lock_attempts_v1';
const WEBAUTHN_CRED_KEY = 'cc_webauthn_cred_id_v1';

/** Hashes a local app-lock PIN with PBKDF2-SHA256 (600,000 iterations, salt embedded). */
export async function hashLockPin(pin: string): Promise<string> {
  const saltBytes = crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(pin),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations: PIN_PBKDF2_ITERATIONS, hash: 'SHA-256' },
    keyMaterial,
    256,
  );
  return `PBKDF2:${PIN_PBKDF2_ITERATIONS}:${bytesToHex(saltBytes)}:${bytesToHex(new Uint8Array(bits))}`;
}

/** Verifies a PIN against `PBKDF2:<iter>:<saltHex>:<hashHex>` or legacy 3-part `PBKDF2:<saltHex>:<hashHex>`. */
export async function verifyLockPin(pin: string, storedHash: string | null): Promise<boolean> {
  if (!pin || !storedHash) return false;
  const parts = storedHash.split(':');
  let iterations = 100_000;
  let saltHex = '';
  let expectedHex = '';
  if (parts.length === 4 && parts[0] === 'PBKDF2') {
    iterations = Number.parseInt(parts[1], 10);
    if (!Number.isInteger(iterations) || iterations <= 0 || iterations > 5_000_000) return false;
    saltHex = parts[2];
    expectedHex = parts[3];
  } else if (parts.length === 3 && parts[0] === 'PBKDF2') {
    saltHex = parts[1];
    expectedHex = parts[2];
  } else {
    return false;
  }
  const saltMatches = saltHex.match(/.{1,2}/g);
  if (!saltMatches) return false;
  const saltBytes = new Uint8Array(saltMatches.map((b) => parseInt(b, 16)));
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(pin),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' },
    keyMaterial,
    256,
  );
  return constantTimeEqualStr(bytesToHex(new Uint8Array(bits)), expectedHex);
}

/** Returns remaining PIN lockout time in ms (0 if unlocked). */
export function getPinLockoutRemainingMs(nowMs: number = Date.now()): number {
  try {
    const raw = globalThis.localStorage?.getItem(PIN_ATTEMPTS_KEY);
    if (!raw) return 0;
    const parsed = JSON.parse(raw) as { failedCount?: number; lockedUntil?: number };
    const lockedUntil = typeof parsed.lockedUntil === 'number' ? parsed.lockedUntil : 0;
    return Math.max(0, lockedUntil - nowMs);
  } catch {
    return 0;
  }
}

export function recordPinAttemptResult(success: boolean, nowMs: number = Date.now()): number {
  try {
    if (success) {
      globalThis.localStorage?.removeItem(PIN_ATTEMPTS_KEY);
      return 0;
    }
    const raw = globalThis.localStorage?.getItem(PIN_ATTEMPTS_KEY);
    const prev = raw ? (JSON.parse(raw) as { failedCount?: number }) : {};
    const failedCount = (typeof prev.failedCount === 'number' ? prev.failedCount : 0) + 1;
    let lockedUntil = 0;
    if (failedCount >= PIN_MAX_FREE_ATTEMPTS) {
      const idx = Math.min(
        failedCount - PIN_MAX_FREE_ATTEMPTS,
        PIN_LOCKOUT_SCHEDULE_MS.length - 1,
      );
      lockedUntil = nowMs + PIN_LOCKOUT_SCHEDULE_MS[idx];
    }
    globalThis.localStorage?.setItem(
      PIN_ATTEMPTS_KEY,
      JSON.stringify({ failedCount, lockedUntil }),
    );
    return Math.max(0, lockedUntil - nowMs);
  } catch {
    return 0;
  }
}

export function resetPinAttempts(): void {
  try {
    globalThis.localStorage?.removeItem(PIN_ATTEMPTS_KEY);
  } catch {
    // Ignore
  }
}

// Keep CRYPTO_CONSTANTS referenced if needed by consumers
void CRYPTO_CONSTANTS;

export function saveStoredLockPinHash(hash: string | null): void {
  try {
    if (!hash) globalThis.localStorage?.removeItem(PIN_HASH_KEY);
    else globalThis.localStorage?.setItem(PIN_HASH_KEY, hash);
  } catch {
    // Ignore
  }
}

export function getStoredLockPinHash(): string | null {
  try {
    return globalThis.localStorage?.getItem(PIN_HASH_KEY) ?? null;
  } catch {
    return null;
  }
}

export function isWebAuthnSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    typeof navigator.credentials?.create === 'function' &&
    typeof navigator.credentials?.get === 'function'
  );
}

function bufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Registers a local platform WebAuthn biometric credential and persists its credential ID. */
export async function registerWebAuthnBiometric(username: string): Promise<string | null> {
  if (!isWebAuthnSupported()) return null;
  try {
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    const userId = crypto.getRandomValues(new Uint8Array(16));
    const cred = (await navigator.credentials.create({
      publicKey: {
        challenge,
        rp: { name: 'CryptionChat Web' },
        user: {
          id: userId,
          name: username || 'cryptionchat-user',
          displayName: username || 'CryptionChat User',
        },
        pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
        authenticatorSelection: {
          authenticatorAttachment: 'platform',
          userVerification: 'required',
        },
        timeout: 60_000,
      },
    })) as PublicKeyCredential | null;
    if (!cred) return null;
    const credIdB64 = bufferToBase64(cred.rawId);
    globalThis.localStorage?.setItem(WEBAUTHN_CRED_KEY, credIdB64);
    return credIdB64;
  } catch {
    return null;
  }
}

function bytesToBase64UrlNoPad(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Prompts WebAuthn biometric verification strictly bound to the stored credential ID,
 * and validates clientDataJSON (`type`, exact `challenge`, and `origin`).
 * Note: without a remote RP verifier, WebAuthn provides a local OS presence lock gate.
 */
export async function verifyWebAuthnBiometric(): Promise<boolean> {
  if (!isWebAuthnSupported()) return false;
  try {
    const storedId = globalThis.localStorage?.getItem(WEBAUTHN_CRED_KEY);
    if (!storedId || storedId.trim().length === 0) {
      return false;
    }
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    const expectedChallengeB64Url = bytesToBase64UrlNoPad(challenge);
    const credBytes = base64ToBytes(storedId);

    const assertion = (await navigator.credentials.get({
      publicKey: {
        challenge,
        allowCredentials: [
          {
            type: 'public-key' as const,
            id: credBytes.buffer as ArrayBuffer,
          },
        ],
        userVerification: 'required',
        timeout: 60_000,
      },
    })) as PublicKeyCredential | null;

    if (!assertion) return false;
    if (bufferToBase64(assertion.rawId) !== storedId) return false;

    const clientDataBuf = assertion.response?.clientDataJSON;
    if (!clientDataBuf) return false;
    const clientDataText = new TextDecoder().decode(new Uint8Array(clientDataBuf));
    const clientData = JSON.parse(clientDataText) as {
      type?: string;
      challenge?: string;
      origin?: string;
    };
    if (clientData.type !== 'webauthn.get') return false;
    if (!clientData.challenge || !constantTimeEqualStr(clientData.challenge, expectedChallengeB64Url)) {
      return false;
    }
    if (typeof window !== 'undefined' && clientData.origin !== window.location.origin) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function clearWebAuthnCredential(): void {
  try {
    globalThis.localStorage?.removeItem(WEBAUTHN_CRED_KEY);
  } catch {
    // Ignore
  }
}
