/**
 * WebRTC voice call controller & Metered.ca dual-account TURN/STUN manager.
 * Aligned with web/docs/SPEC-API.md §4 (single-offer, 150ms ICE batching,
 * 2.5s disconnected ICE restart, 12h TURN cache, 2.5s timeout, GCM1 hooks).
 */

import type {
  CallSignal,
  CallSignalType,
  CallState,
  CallStats,
  CallStatus,
  IceServerConfig,
  NetworkQuality,
  TurnCredentials,
  WebRtcSignal,
  WebRtcSignalCandidate,
} from '../types/models';

import {
  clearEncryptedTurnCache,
  loadEncryptedTurnCache,
  saveEncryptedTurnCache,
} from '../storage/indexedDb';
import { api } from '../api/endpoints';

const CACHE_DURATION_MS = 12 * 60 * 60 * 1000; // 12 hours
const CALL_FETCH_TIMEOUT_MS = 2_500;
const LOLLO2_SOFT_LIMIT_BYTES = 400 * 1024 * 1024; // 400 MB soft cap on 500 MB trial

const LEGACY_ICE_CACHE_STORAGE_KEY = 'cc_metered_ice_cache_v1';
const LEGACY_USAGE_STORAGE_KEY = 'cc_metered_account2_usage_v1';

const ICE_CANDIDATE_BATCH_MS = 150;
const ICE_RESTART_DELAY_MS = 2_500;
const ICE_RESTART_MIN_INTERVAL_MS = 3_000;
const RECONNECTION_TIMEOUT_MS = 15_000;
const SIGNAL_MAX_RETRIES = 5;
const SIGNAL_RETRY_DELAY_MS = 1_000;
const STATS_POLL_INTERVAL_MS = 1_000;
const GRACE_PERIOD_MS = 10_000;

const BITRATE_SURVIVAL_BPS = 8_000;
const BITRATE_RELAY_SAFE_BPS = 24_000;
const BITRATE_UNLIMITED_BPS = 510_000;

export interface TurnCredentialsFetcher {
  (preferredApp: 'lollo2' | 'lollo1344', signal?: AbortSignal): Promise<{
    app_name: string;
    ice_servers: IceServerConfig[];
  } | null>;
}

export interface MeteredcaConfig {
  primaryAppName?: 'lollo2' | 'lollo1344';
  fallbackAppName?: 'lollo2' | 'lollo1344';
  fetchTurnCredentials?: TurnCredentialsFetcher;
}

interface StoredIceCache {
  appName: string;
  iceServers: IceServerConfig[];
  fetchedAt: number;
  source: TurnCredentials['source'];
  usageMonth?: string;
  usageBytes?: number;
}

function getCurrentMonthKey(): string {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

function purgeLegacyLocalStorageTurnKeys(): void {
  try {
    globalThis.localStorage?.removeItem(LEGACY_ICE_CACHE_STORAGE_KEY);
    globalThis.localStorage?.removeItem(LEGACY_USAGE_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

/** Parses TURN/STUN ICE server JSON, normalizing both string and string[] `urls` fields. */
export function parseIceServersResponse(raw: unknown): IceServerConfig[] {
  if (!Array.isArray(raw)) return [];
  const result: IceServerConfig[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const rawUrls = rec.urls;
    let urls: string | string[] | null = null;
    if (typeof rawUrls === 'string' && rawUrls.trim().length > 0) {
      urls = rawUrls.trim();
    } else if (Array.isArray(rawUrls)) {
      const cleaned = rawUrls.filter((u): u is string => typeof u === 'string' && u.trim().length > 0);
      if (cleaned.length > 0) urls = cleaned;
    }
    if (!urls) continue;
    const entry: IceServerConfig = { urls };
    if (typeof rec.username === 'string' && rec.username.length > 0) {
      entry.username = rec.username;
    }
    if (typeof rec.credential === 'string' && rec.credential.length > 0) {
      entry.credential = rec.credential;
    }
    result.push(entry);
  }
  return result;
}

function buildFallbackIceServers(): IceServerConfig[] {
  return [{ urls: 'stun:stun.relay.metered.ca:80' }];
}

/**
 * Dual-account Metered.ca TURN/STUN manager backed by authenticated
 * `api.php?action=get_turn_credentials` (zero client-embedded Metered API keys or static creds).
 * Caches credentials and monthly trial usage for 12h in encrypted, user-scoped IndexedDB,
 * falling back to stale cache then `stun:stun.relay.metered.ca:80`.
 */
export class MeteredcaService {
  private readonly primaryAppName: 'lollo2' | 'lollo1344';
  private readonly fallbackAppName: 'lollo2' | 'lollo1344';
  private readonly fetchTurnCredentialsImpl: TurnCredentialsFetcher;
  private memoryCache: StoredIceCache | null = null;
  private inFlightFetch: Promise<TurnCredentials | null> | null = null;
  private activeAppName: string | null = null;
  private usageMonth: string = getCurrentMonthKey();
  private usageBytes = 0;

  constructor(config: MeteredcaConfig = {}) {
    this.primaryAppName = config.primaryAppName ?? 'lollo2';
    this.fallbackAppName = config.fallbackAppName ?? 'lollo1344';
    this.fetchTurnCredentialsImpl =
      config.fetchTurnCredentials ??
      (async (preferredApp, signal) => {
        const res = await api.getTurnCredentials(preferredApp, signal);
        if (res.status !== 'success' || !res.data) return null;
        return {
          app_name: res.data.app_name,
          ice_servers: res.data.ice_servers,
        };
      });
  }

  getActiveAppName(): string | null {
    return this.activeAppName;
  }

  checkAndManageUsage(): boolean {
    const currentMonth = getCurrentMonthKey();
    if (this.usageMonth !== currentMonth) {
      this.usageMonth = currentMonth;
      this.usageBytes = 0;
      return true;
    }
    return this.usageBytes < LOLLO2_SOFT_LIMIT_BYTES;
  }

  addBytesUsed(bytes: number): void {
    if (bytes <= 0 || this.activeAppName !== this.primaryAppName) return;
    const currentMonth = getCurrentMonthKey();
    if (this.usageMonth !== currentMonth) {
      this.usageMonth = currentMonth;
      this.usageBytes = 0;
    }
    this.usageBytes += Math.floor(bytes);
    if (this.memoryCache) {
      this.memoryCache = {
        ...this.memoryCache,
        usageMonth: this.usageMonth,
        usageBytes: this.usageBytes,
      };
      void saveEncryptedTurnCache(this.memoryCache).catch(() => undefined);
    }
  }

  getBytesUsedThisMonth(): number {
    return this.usageMonth === getCurrentMonthKey() ? this.usageBytes : 0;
  }

  /** Clear volatile in-memory state on logout / account switch. */
  resetMemoryOnly(): void {
    this.memoryCache = null;
    this.inFlightFetch = null;
    this.activeAppName = null;
    this.usageMonth = getCurrentMonthKey();
    this.usageBytes = 0;
    purgeLegacyLocalStorageTurnKeys();
  }

  clearCache(): void {
    this.resetMemoryOnly();
    void clearEncryptedTurnCache().catch(() => undefined);
  }

  async preloadIceServers(): Promise<void> {
    try {
      const cached = await this.loadCache();
      const usePrimary = this.checkAndManageUsage();
      if (cached && this.isFresh(cached) && this.isCompatible(cached, usePrimary)) {
        return;
      }
      await this.getOrStartFetch(usePrimary);
    } catch {
      // Non-fatal background preload
    }
  }

  async fetchIceServers(forceRefresh = false): Promise<TurnCredentials> {
    const cached = await this.loadCache();
    const usePrimary = this.checkAndManageUsage();

    if (!forceRefresh && cached && this.isFresh(cached) && this.isCompatible(cached, usePrimary)) {
      this.activeAppName = cached.appName;
      return {
        appName: cached.appName,
        iceServers: cached.iceServers,
        fetchedAt: cached.fetchedAt,
        source: cached.source,
      };
    }

    const fetched = await this.withTimeout(this.getOrStartFetch(usePrimary), CALL_FETCH_TIMEOUT_MS);
    if (fetched && fetched.iceServers.length > 0) {
      this.activeAppName = fetched.appName;
      return fetched;
    }

    const stale = await this.loadCache();
    if (stale && stale.iceServers.length > 0 && this.isCompatible(stale, usePrimary)) {
      this.activeAppName = stale.appName;
      return {
        appName: stale.appName,
        iceServers: stale.iceServers,
        fetchedAt: stale.fetchedAt,
        source: stale.source,
      };
    }

    const chosenApp = usePrimary ? this.primaryAppName : this.fallbackAppName;
    this.activeAppName = chosenApp;
    return {
      appName: chosenApp,
      iceServers: buildFallbackIceServers(),
      fetchedAt: Date.now(),
      source: 'static_fallback',
    };
  }

  private getOrStartFetch(usePrimary: boolean): Promise<TurnCredentials | null> {
    if (this.inFlightFetch) return this.inFlightFetch;
    const promise = this.fetchInternal(usePrimary).finally(() => {
      this.inFlightFetch = null;
    });
    this.inFlightFetch = promise;
    return promise;
  }

  private async fetchInternal(usePrimary: boolean): Promise<TurnCredentials | null> {
    const preferred: 'lollo2' | 'lollo1344' = usePrimary ? this.primaryAppName : this.fallbackAppName;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      const res = await this.fetchTurnCredentialsImpl(preferred, controller.signal);
      if (!res) return null;
      const iceServers = parseIceServersResponse(res.ice_servers);
      if (iceServers.length === 0) return null;
      const appName = res.app_name || preferred;
      const source: TurnCredentials['source'] =
        appName === this.primaryAppName ? 'metered_primary' : 'metered_fallback';
      const entry: StoredIceCache = {
        appName,
        iceServers,
        fetchedAt: Date.now(),
        source,
        usageMonth: this.usageMonth,
        usageBytes: this.usageBytes,
      };
      this.saveCache(entry);
      return entry;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private isFresh(entry: StoredIceCache): boolean {
    const age = Date.now() - entry.fetchedAt;
    return age >= 0 && age < CACHE_DURATION_MS;
  }

  private isCompatible(entry: StoredIceCache, usePrimary: boolean): boolean {
    return entry.appName !== this.primaryAppName || usePrimary;
  }

  private async loadCache(): Promise<StoredIceCache | null> {
    purgeLegacyLocalStorageTurnKeys();
    if (this.memoryCache) return this.memoryCache;
    try {
      const parsed = await loadEncryptedTurnCache<Partial<StoredIceCache>>();
      if (
        parsed &&
        typeof parsed.appName === 'string' &&
        typeof parsed.fetchedAt === 'number' &&
        Array.isArray(parsed.iceServers) &&
        parsed.iceServers.length > 0
      ) {
        if (parsed.usageMonth === getCurrentMonthKey() && typeof parsed.usageBytes === 'number') {
          this.usageMonth = parsed.usageMonth;
          this.usageBytes = parsed.usageBytes;
        }
        this.memoryCache = {
          appName: parsed.appName,
          iceServers: parsed.iceServers,
          fetchedAt: parsed.fetchedAt,
          source: parsed.source ?? 'metered_primary',
          usageMonth: this.usageMonth,
          usageBytes: this.usageBytes,
        };
        return this.memoryCache;
      }
    } catch {
      // Ignore malformed cache
    }
    return null;
  }

  private saveCache(entry: StoredIceCache): void {
    this.memoryCache = entry;
    void saveEncryptedTurnCache(entry).catch(() => undefined);
  }

  private async withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        promise,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }
}

export const meteredcaService = new MeteredcaService();

/** Synthesizes ringtone, ringback, and hangup cues via Web Audio API. */
export class CallTonePlayer {
  private ctx: AudioContext | null = null;
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private activeMode: 'ringtone' | 'ringback' | null = null;

  startRingtone(): void {
    this.startLoop('ringtone', 2_400, () => {
      this.playTonePair(523.25, 659.25, 0.35, 0.08);
      setTimeout(() => {
        if (this.activeMode === 'ringtone') {
          this.playTonePair(659.25, 783.99, 0.45, 0.08);
        }
      }, 420);
    });
  }

  startRingback(): void {
    this.startLoop('ringback', 3_000, () => {
      this.playTone(425, 0.9, 0.06);
    });
  }

  playEndTone(): void {
    this.stop();
    this.playTone(480, 0.16, 0.06);
    setTimeout(() => this.playTone(360, 0.22, 0.06), 190);
  }

  stop(): void {
    this.activeMode = null;
    if (this.intervalId !== null) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => undefined);
      this.ctx = null;
    }
  }

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    const AudioCtx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    if (!this.ctx || this.ctx.state === 'closed') {
      try {
        this.ctx = new AudioCtx();
      } catch {
        return null;
      }
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => undefined);
    }
    return this.ctx;
  }

  private startLoop(mode: 'ringtone' | 'ringback', periodMs: number, playBurst: () => void): void {
    if (this.activeMode === mode) return;
    this.stop();
    this.activeMode = mode;
    playBurst();
    this.intervalId = setInterval(() => {
      if (this.activeMode === mode) playBurst();
    }, periodMs);
  }

  private playTone(freq: number, durationSec: number, gainLevel: number): void {
    const ctx = this.ensureContext();
    if (!ctx) return;
    try {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      const now = ctx.currentTime;
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(gainLevel, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + durationSec + 0.02);
    } catch {
      // Ignore autoplay blocks
    }
  }

  private playTonePair(freqA: number, freqB: number, durationSec: number, gainLevel: number): void {
    this.playTone(freqA, durationSec, gainLevel);
    this.playTone(freqB, durationSec, gainLevel * 0.7);
  }
}

export interface ExtendedCallStats extends CallStats {
  rttMs: number | null;
  packetLossPercent: number;
}

export interface WebRtcCallHooks {
  /** Encrypts signaling JSON using GCM1 (does NOT advance Double Ratchet). */
  encryptSignal: (json: string, recipientDeviceNum?: number) => Promise<string>;
  /** Decrypts incoming GCM1 signaling payload to JSON string. */
  decryptSignal: (encrypted: string, senderDeviceNum?: number) => Promise<string>;
  /** Sends an already-encrypted signaling payload to `api.php?action=send_signal`. */
  sendEncryptedSignal: (
    callId: number,
    type: CallSignalType,
    encryptedPayload: string,
    recipientDeviceNum?: number,
  ) => Promise<void>;
  /** Calls `initiate_call` and returns `call_id` + active callee device list. */
  initiateCall?: (
    peerUserId: number,
    groupId: number,
  ) => Promise<{ call_id: number; caller_device_num?: number; callee_devices?: Array<{ user_id: number; device_num: number }> } | number>;
  /** Atomically claims an incoming call (`answer_call`) so sibling devices stop ringing. */
  answerCallRemote?: (
    callId: number,
  ) => Promise<{ ok: boolean; unavailable?: boolean; caller_device_num?: number; receiver_device_num?: number }>;
  /** Calls `end_call` on the backend. */
  endCallRemote?: (callId: number) => Promise<void>;
  /** Notifies the polling loop whenever `activeCallId` transitions so it can abort & switch speed. */
  onActiveCallIdChange?: (callId: number | null) => void;
}

export interface AudioOutputDevice {
  deviceId: string;
  label: string;
}

const DEFAULT_CALL_STATS: CallStats = {
  rxKbps: 0,
  txKbps: 0,
  isHd: false,
  isRelay: false,
  networkQuality: 'GOOD',
};

function createIdleCallState(): CallState {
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
    stats: { ...DEFAULT_CALL_STATS },
  };
}

export type CallStateListener = (state: CallState, extendedStats: ExtendedCallStats) => void;

/**
 * Audio-only WebRTC call controller matching Android `CallManager` & `WebRtcClient`.
 */
export class WebRtcCallController {
  private readonly metered: MeteredcaService;
  private readonly tonePlayer = new CallTonePlayer();
  private hooks: WebRtcCallHooks | null = null;
  private pc: RTCPeerConnection | null = null;
  private localStream: MediaStream | null = null;
  private remoteStream: MediaStream | null = null;
  private audioElement: HTMLAudioElement | null = null;

  private state: CallState = createIdleCallState();
  private extendedStats: ExtendedCallStats = {
    ...DEFAULT_CALL_STATS,
    rttMs: null,
    packetLossPercent: 0,
  };
  private readonly listeners = new Set<CallStateListener>();

  private initialOfferCreated = false;
  private isAnswered = false;
  private pendingOfferSdp: RTCSessionDescriptionInit | null = null;
  private deferredAnswerSdp: RTCSessionDescriptionInit | null = null;
  private targetCalleeDeviceNums: number[] = [];
  private targetCallerDeviceNum = 1;
  private readonly pendingRemoteCandidates: RTCIceCandidateInit[] = [];
  private readonly processedSignalIds = new Set<number>();

  private readonly outgoingCandidateBuffer: WebRtcSignalCandidate[] = [];
  private candidateBatchTimer: ReturnType<typeof setTimeout> | null = null;
  private iceRestartTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private statsIntervalTimer: ReturnType<typeof setInterval> | null = null;

  private lastIceRestartAtMs = 0;
  private prevBytesRx = 0;
  private prevBytesTx = 0;
  private prevPacketsLost = 0;
  private prevPacketsRecv = 0;
  private prevStatsTimestamp = 0;
  private poorTrafficTicks = 0;
  private currentAppliedBitrateBps = -1;
  private activeSessionToken = 0;

  constructor(metered: MeteredcaService = meteredcaService, hooks?: WebRtcCallHooks) {
    this.metered = metered;
    if (hooks) this.hooks = hooks;
  }

  setHooks(hooks: WebRtcCallHooks): void {
    this.hooks = hooks;
  }

  setAudioElement(el: HTMLAudioElement | null): void {
    this.audioElement = el;
    if (el && this.remoteStream) {
      el.srcObject = this.remoteStream;
      void el.play().catch(() => undefined);
    }
  }

  getState(): CallState {
    return { ...this.state, stats: { ...this.state.stats } };
  }

  isBusy(): boolean {
    return this.state.status !== 'idle' && this.state.status !== 'ended' && this.state.status !== 'failed';
  }

  getExtendedStats(): ExtendedCallStats {
    return { ...this.extendedStats };
  }

  subscribe(listener: CallStateListener): () => void {
    this.listeners.add(listener);
    listener(this.getState(), this.getExtendedStats());
    return () => {
      this.listeners.delete(listener);
    };
  }

  async listAudioOutputDevices(): Promise<AudioOutputDevice[]> {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
      return [];
    }
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices
      .filter((d) => d.kind === 'audiooutput')
      .map((d, idx) => ({
        deviceId: d.deviceId,
        label: d.label || `Audio Output ${idx + 1}`,
      }));
  }

  async setAudioOutputDevice(deviceId: string): Promise<boolean> {
    if (!this.audioElement) return false;
    const sinkEl = this.audioElement as HTMLAudioElement & {
      setSinkId?: (id: string) => Promise<void>;
    };
    if (typeof sinkEl.setSinkId !== 'function') return false;
    try {
      await sinkEl.setSinkId(deviceId);
      return true;
    } catch {
      return false;
    }
  }

  toggleMute(muted?: boolean): boolean {
    const next = muted ?? !this.state.isMuted;
    this.state.isMuted = next;
    this.localStream?.getAudioTracks().forEach((track) => {
      track.enabled = !next;
    });
    this.emit();
    return next;
  }

  toggleSpeaker(speakerOn?: boolean): boolean {
    const next = speakerOn ?? !this.state.isSpeakerOn;
    this.state.isSpeakerOn = next;
    if (this.audioElement) {
      this.audioElement.muted = !next;
      this.audioElement.volume = next ? 1 : 0.25;
    }
    this.emit();
    return next;
  }

  /** Initiates an outgoing E2EE audio call with single-offer negotiation. */
  async startOutgoingCall(params: {
    peerUserId: number;
    groupId: number;
    peerUsername: string;
    peerAvatarUrl?: string | null;
    protectIp?: boolean;
  }): Promise<void> {
    if (!this.hooks) throw new Error('WebRtcCallHooks not configured');
    this.cleanupSession(false);
    const token = ++this.activeSessionToken;

    this.state = {
      ...createIdleCallState(),
      status: 'ringing_outgoing',
      groupId: params.groupId,
      peerUserId: params.peerUserId,
      peerUsername: params.peerUsername,
      peerAvatarUrl: params.peerAvatarUrl ?? null,
      isIncoming: false,
      protectIp: Boolean(params.protectIp),
      startedAt: Date.now(),
      statusLabel: 'Ringing...',
    };
    this.isAnswered = true;
    this.emit();
    this.tonePlayer.startRingback();

    try {
      const initPromise = this.hooks.initiateCall
        ? this.hooks.initiateCall(params.peerUserId, params.groupId)
        : Promise.resolve(-1);
      const pcPromise = this.initPeerConnection(token, Boolean(params.protectIp));

      const [initResult] = await Promise.all([initPromise, pcPromise]);
      if (token !== this.activeSessionToken || !this.pc) return;

      const callId = typeof initResult === 'number' ? initResult : initResult.call_id;
      if (typeof initResult !== 'number') {
        this.state.callerDeviceNum = initResult.caller_device_num;
        this.targetCalleeDeviceNums = (initResult.callee_devices ?? []).map((d) => d.device_num);
      } else {
        this.targetCalleeDeviceNums = [];
      }

      if (callId > 0) {
        this.state.callId = callId;
        this.hooks.onActiveCallIdChange?.(callId);
      }

      if (!this.initialOfferCreated) {
        this.initialOfferCreated = true;
        const offer = await this.pc.createOffer({ offerToReceiveAudio: true });
        if (token !== this.activeSessionToken || !this.pc) return;
        await this.pc.setLocalDescription(offer);

        if (this.state.callId && this.state.callId > 0) {
          await this.sendSignal('offer', { type: 'offer', sdp: offer.sdp ?? '' });
        } else {
          this.pendingOfferSdp = offer;
        }
      }

      if (this.pendingOfferSdp && this.state.callId && this.state.callId > 0) {
        const offer = this.pendingOfferSdp;
        this.pendingOfferSdp = null;
        await this.sendSignal('offer', { type: 'offer', sdp: offer.sdp ?? '' });
      }
      this.flushCandidateBuffer();
      this.emit();
    } catch (err) {
      if (token !== this.activeSessionToken) return;
      this.state.status = 'failed';
      this.state.error = err instanceof Error ? err.message : 'Call initialization failed';
      this.emit();
      this.tonePlayer.stop();
    }
  }

  /** Registers an incoming call and preloads TURN/STUN credentials while ringing. */
  prepareIncomingCall(params: {
    callId: number;
    callerId: number;
    callerDeviceNum?: number;
    groupId: number;
    callerUsername: string;
    callerAvatarUrl?: string | null;
    protectIp?: boolean;
  }): void {
    // Busy guard: never tear down an already active/ringing call!
    if (this.isBusy() && this.state.callId !== params.callId) {
      return;
    }
    this.cleanupSession(false);
    this.activeSessionToken++;
    this.targetCallerDeviceNum = params.callerDeviceNum && params.callerDeviceNum > 0 ? params.callerDeviceNum : 1;
    this.targetCalleeDeviceNums = [];
    this.state = {
      ...createIdleCallState(),
      status: 'ringing_incoming',
      callId: params.callId,
      groupId: params.groupId,
      peerUserId: params.callerId,
      callerDeviceNum: this.targetCallerDeviceNum,
      peerUsername: params.callerUsername,
      peerAvatarUrl: params.callerAvatarUrl ?? null,
      isIncoming: true,
      protectIp: Boolean(params.protectIp),
      startedAt: Date.now(),
      statusLabel: 'Incoming call',
    };
    this.isAnswered = false;
    this.hooks?.onActiveCallIdChange?.(params.callId);
    this.tonePlayer.startRingtone();
    void this.metered.preloadIceServers();
    this.emit();
  }

  /** Accepts the ringing incoming call, atomically claiming it on server when supported. */
  async answerIncomingCall(protectIp?: boolean): Promise<void> {
    if (!this.state.isIncoming || !this.state.callId) return;
    const token = this.activeSessionToken;
    const callId = this.state.callId;

    if (this.hooks?.answerCallRemote) {
      const claim: {
        ok: boolean;
        unavailable?: boolean;
        caller_device_num?: number;
        receiver_device_num?: number;
      } = await this.hooks.answerCallRemote(callId).catch(() => ({ ok: false, unavailable: false }));
      if (token !== this.activeSessionToken) return;
      if (claim.unavailable) {
        this.cleanupSession(true);
        this.state.status = 'ended';
        this.state.statusLabel = 'Answered on another device';
        this.tonePlayer.stop();
        this.hooks.onActiveCallIdChange?.(null);
        this.emit();
        return;
      }
      if (claim.caller_device_num) this.targetCallerDeviceNum = claim.caller_device_num;
      if (claim.receiver_device_num) this.state.receiverDeviceNum = claim.receiver_device_num;
    }

    this.isAnswered = true;
    if (typeof protectIp === 'boolean') this.state.protectIp = protectIp;
    this.state.status = 'connecting';
    this.state.statusLabel = 'Connecting...';
    this.tonePlayer.stop();
    this.emit();

    try {
      if (!this.pc) {
        await this.initPeerConnection(token, this.state.protectIp);
      }
      if (token !== this.activeSessionToken || !this.pc) return;

      if (this.deferredAnswerSdp) {
        const answer = this.deferredAnswerSdp;
        this.deferredAnswerSdp = null;
        await this.sendSignal('answer', { type: 'answer', sdp: answer.sdp ?? '' });
      } else if (this.pc.remoteDescription && !this.pc.localDescription) {
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        await this.sendSignal('answer', { type: 'answer', sdp: answer.sdp ?? '' });
      }
    } catch (err) {
      if (token !== this.activeSessionToken) return;
      this.state.status = 'failed';
      this.state.error = err instanceof Error ? err.message : 'Failed to answer call';
      this.emit();
    }
  }

  /** Feeds incoming consumed-once encrypted signals from `unified_poll`. */
  async handleIncomingSignals(signals: CallSignal[]): Promise<void> {
    if (!this.hooks || signals.length === 0) return;
    const token = this.activeSessionToken;

    for (const sig of signals) {
      if (this.processedSignalIds.has(sig.id)) continue;
      this.processedSignalIds.add(sig.id);

      let parsed: WebRtcSignal;
      try {
        const plain = await this.hooks.decryptSignal(sig.payload, sig.sender_device_num);
        parsed = JSON.parse(plain) as WebRtcSignal;
      } catch {
        continue;
      }
      if (
        !this.state.isIncoming &&
        sig.sender_device_num &&
        sig.sender_device_num > 0 &&
        !Array.isArray(parsed) &&
        parsed.type === 'answer'
      ) {
        // Lock outgoing call to the callee device that actually answered!
        this.state.receiverDeviceNum = sig.sender_device_num;
        this.targetCalleeDeviceNums = [sig.sender_device_num];
      }

      if (token !== this.activeSessionToken) return;

      if (Array.isArray(parsed)) {
        for (const cand of parsed) {
          await this.applyRemoteCandidate(cand);
        }
        continue;
      }

      switch (parsed.type) {
        case 'offer': {
          if (!this.pc) {
            await this.initPeerConnection(token, this.state.protectIp);
          }
          if (!this.pc) return;
          await this.pc.setRemoteDescription({ type: 'offer', sdp: parsed.sdp });
          await this.drainRemoteCandidates();
          const answer = await this.pc.createAnswer();
          await this.pc.setLocalDescription(answer);
          if (this.isAnswered) {
            await this.sendSignal('answer', { type: 'answer', sdp: answer.sdp ?? '' });
          } else {
            this.deferredAnswerSdp = answer;
          }
          break;
        }
        case 'answer': {
          if (!this.pc) break;
          if (this.pc.signalingState === 'have-local-offer') {
            await this.pc.setRemoteDescription({ type: 'answer', sdp: parsed.sdp });
            await this.drainRemoteCandidates();
            this.tonePlayer.stop();
          }
          break;
        }
        case 'candidate': {
          await this.applyRemoteCandidate(parsed);
          break;
        }
        case 'network_status': {
          this.state.stats.networkQuality = parsed.isNetworkPoor ? 'POOR' : 'GOOD';
          this.emit();
          break;
        }
        case 'call_status': {
          this.state.statusLabel = parsed.callStatus;
          this.emit();
          break;
        }
      }
    }
  }

  /** Ends or rejects the current call and notifies backend. */
  async endCall(notifyRemote = true): Promise<void> {
    const activeCallId = this.state.callId;
    const shouldPlayTone = this.state.status !== 'idle' && this.state.status !== 'ended';
    if (shouldPlayTone) this.tonePlayer.playEndTone();
    else this.tonePlayer.stop();

    this.cleanupSession(true);
    this.state.status = 'ended';
    this.emit();

    if (notifyRemote && activeCallId && activeCallId > 0 && this.hooks?.endCallRemote) {
      await this.hooks.endCallRemote(activeCallId).catch(() => undefined);
    }
    this.hooks?.onActiveCallIdChange?.(null);
  }

  /** Marks call ended remotely (e.g. `unified_poll` returned `call_ended: true`). */
  handleRemoteCallEnded(): void {
    void this.endCall(false);
  }

  /** Stops ringing silently when another sibling device accepted or ended this call. */
  handleAnsweredElsewhere(callId: number): void {
    if (this.state.callId !== callId) return;
    if (this.state.status !== 'ringing_incoming') return;
    this.tonePlayer.stop();
    this.cleanupSession(true);
    this.state.status = 'ended';
    this.state.statusLabel = 'Answered on another device';
    this.hooks?.onActiveCallIdChange?.(null);
    this.emit();
  }

  handleEndedElsewhere(callId: number): void {
    if (this.state.callId !== callId) return;
    void this.endCall(false);
  }

  /** Resets state to `idle` after showing ended state briefly. */
  resetToIdle(): void {
    this.cleanupSession(true);
    this.state = createIdleCallState();
    this.extendedStats = { ...DEFAULT_CALL_STATS, rttMs: null, packetLossPercent: 0 };
    this.emit();
  }

  private async initPeerConnection(token: number, protectIp: boolean): Promise<void> {
    const turnCreds = await this.metered.fetchIceServers();
    if (token !== this.activeSessionToken) return;

    const pc = new RTCPeerConnection({
      iceServers: turnCreds.iceServers,
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
      iceCandidatePoolSize: 1,
      iceTransportPolicy: protectIp ? 'relay' : 'all',
    });
    this.pc = pc;

    if (typeof navigator !== 'undefined' && navigator.mediaDevices?.getUserMedia) {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
      if (token !== this.activeSessionToken) {
        stream.getTracks().forEach((t) => t.stop());
        pc.close();
        return;
      }
      this.localStream = stream;
      for (const track of stream.getAudioTracks()) {
        track.enabled = !this.state.isMuted;
        pc.addTrack(track, stream);
      }
    }

    pc.onicecandidate = (event) => {
      if (!event.candidate || token !== this.activeSessionToken) return;
      this.enqueueCandidate({
        type: 'candidate',
        candidate: event.candidate.candidate,
        sdpMid: event.candidate.sdpMid,
        sdpMLineIndex: event.candidate.sdpMLineIndex,
      });
    };

    pc.ontrack = (event) => {
      if (token !== this.activeSessionToken) return;
      const [stream] = event.streams;
      this.remoteStream = stream ?? new MediaStream([event.track]);
      if (this.audioElement) {
        this.audioElement.srcObject = this.remoteStream;
        void this.audioElement.play().catch(() => undefined);
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (token !== this.activeSessionToken) return;
      this.handleIceStateChange(pc.iceConnectionState);
    };
  }

  private handleIceStateChange(iceState: RTCIceConnectionState): void {
    switch (iceState) {
      case 'connected':
      case 'completed': {
        this.clearReconnectTimers();
        this.tonePlayer.stop();
        const now = Date.now();
        if (!this.state.connectedAt) this.state.connectedAt = now;
        this.state.status = 'connected';
        this.state.statusLabel = 'Connected';
        this.state.stats.networkQuality = 'GOOD';
        this.startStatsLoop();
        this.emit();
        break;
      }
      case 'disconnected': {
        this.state.status = 'reconnecting';
        this.state.statusLabel = 'Reconnecting...';
        this.state.stats.networkQuality = 'POOR';
        this.scheduleIceRestart();
        this.scheduleReconnectTimeout();
        this.emit();
        break;
      }
      case 'failed': {
        this.state.status = 'reconnecting';
        this.state.stats.networkQuality = 'DISCONNECTED';
        if (!this.state.isIncoming) {
          void this.triggerIceRestart('ICE failed');
        }
        this.scheduleReconnectTimeout();
        this.emit();
        break;
      }
      case 'closed': {
        this.clearReconnectTimers();
        break;
      }
      default:
        break;
    }
  }

  private scheduleIceRestart(): void {
    if (this.state.isIncoming || this.iceRestartTimer !== null) return;
    this.iceRestartTimer = setTimeout(() => {
      this.iceRestartTimer = null;
      if (
        this.pc &&
        (this.pc.iceConnectionState === 'disconnected' || this.pc.iceConnectionState === 'failed')
      ) {
        void this.triggerIceRestart('disconnected > 2.5s');
      }
    }, ICE_RESTART_DELAY_MS);
  }

  private scheduleReconnectTimeout(): void {
    if (this.reconnectTimeoutTimer !== null) return;
    this.reconnectTimeoutTimer = setTimeout(() => {
      this.reconnectTimeoutTimer = null;
      if (
        this.pc &&
        (this.pc.iceConnectionState === 'disconnected' || this.pc.iceConnectionState === 'failed')
      ) {
        void this.endCall(true);
      }
    }, RECONNECTION_TIMEOUT_MS);
  }

  private async triggerIceRestart(reason: string): Promise<void> {
    if (!this.pc || this.state.isIncoming) return;
    const now = Date.now();
    if (now - this.lastIceRestartAtMs < ICE_RESTART_MIN_INTERVAL_MS) return;
    this.lastIceRestartAtMs = now;

    this.state.statusLabel = `Retrying connection (${reason})...`;
    this.emit();
    await this.sendSignal('call_status', {
      type: 'call_status',
      callStatus: 'Retrying connection...',
    });
    try {
      this.pc.restartIce();
      const offer = await this.pc.createOffer({ iceRestart: true });
      await this.pc.setLocalDescription(offer);
      await this.sendSignal('offer', { type: 'offer', sdp: offer.sdp ?? '' });
    } catch {
      // Wait for reconnect timeout or subsequent attempt
    }
  }

  private enqueueCandidate(candidate: WebRtcSignalCandidate): void {
    this.outgoingCandidateBuffer.push(candidate);
    if (this.candidateBatchTimer !== null) return;
    this.candidateBatchTimer = setTimeout(() => {
      this.candidateBatchTimer = null;
      this.flushCandidateBuffer();
    }, ICE_CANDIDATE_BATCH_MS);
  }

  private flushCandidateBuffer(): void {
    if (!this.state.callId || this.state.callId <= 0 || this.outgoingCandidateBuffer.length === 0) {
      return;
    }
    const batch = this.outgoingCandidateBuffer.splice(0, this.outgoingCandidateBuffer.length);
    if (batch.length === 1) {
      void this.sendSignal('candidate', batch[0]);
    } else {
      void this.sendSignal('candidates_batch', batch);
    }
  }

  private async applyRemoteCandidate(cand: WebRtcSignalCandidate): Promise<void> {
    const init: RTCIceCandidateInit = {
      candidate: cand.candidate,
      sdpMid: cand.sdpMid,
      sdpMLineIndex: cand.sdpMLineIndex,
    };
    if (!this.pc || !this.pc.remoteDescription) {
      this.pendingRemoteCandidates.push(init);
      return;
    }
    try {
      await this.pc.addIceCandidate(init);
    } catch {
      // Ignore late/stale ICE candidates
    }
  }

  private async drainRemoteCandidates(): Promise<void> {
    if (!this.pc || !this.pc.remoteDescription) return;
    const queued = this.pendingRemoteCandidates.splice(0, this.pendingRemoteCandidates.length);
    for (const cand of queued) {
      try {
        await this.pc.addIceCandidate(cand);
      } catch {
        // Ignore stale candidate
      }
    }
  }

  private async sendSignal(type: CallSignalType, payload: WebRtcSignal): Promise<void> {
    if (!this.hooks || !this.state.callId || this.state.callId <= 0) return;
    const callId = this.state.callId;
    const rawJson = JSON.stringify(payload);
    // Outgoing caller fans out per callee device; incoming callee targets caller's device.
    const recipients: number[] = this.state.isIncoming
      ? [this.targetCallerDeviceNum > 0 ? this.targetCallerDeviceNum : 1]
      : this.targetCalleeDeviceNums.length > 0
        ? this.targetCalleeDeviceNums
        : [0];

    for (const recipientDev of recipients) {
      let encrypted: string;
      try {
        encrypted = await this.hooks.encryptSignal(rawJson, recipientDev > 0 ? recipientDev : undefined);
      } catch {
        continue;
      }
      for (let attempt = 1; attempt <= SIGNAL_MAX_RETRIES; attempt++) {
        try {
          await this.hooks.sendEncryptedSignal(callId, type, encrypted, recipientDev);
          break;
        } catch {
          if (attempt < SIGNAL_MAX_RETRIES) {
            await new Promise((resolve) => setTimeout(resolve, SIGNAL_RETRY_DELAY_MS));
          }
        }
      }
    }
  }

  private startStatsLoop(): void {
    if (this.statsIntervalTimer !== null) return;
    this.statsIntervalTimer = setInterval(() => {
      void this.pollStats();
    }, STATS_POLL_INTERVAL_MS);
  }

  private async pollStats(): Promise<void> {
    if (!this.pc) return;
    try {
      const report = await this.pc.getStats();
      let bytesRx = 0;
      let bytesTx = 0;
      let packetsLost = 0;
      let packetsRecv = 0;
      let timestamp = 0;
      let rttMs: number | null = null;
      let isRelay = false;

      report.forEach((stat) => {
        if (stat.type === 'inbound-rtp' && (stat as { kind?: string }).kind === 'audio') {
          const s = stat as RTCInboundRtpStreamStats;
          bytesRx = s.bytesReceived ?? 0;
          packetsLost = s.packetsLost ?? 0;
          packetsRecv = s.packetsReceived ?? 0;
          timestamp = s.timestamp ?? Date.now();
        } else if (stat.type === 'outbound-rtp' && (stat as { kind?: string }).kind === 'audio') {
          const s = stat as RTCOutboundRtpStreamStats;
          bytesTx = s.bytesSent ?? 0;
          if (!timestamp) timestamp = s.timestamp ?? Date.now();
        } else if (stat.type === 'candidate-pair') {
          const p = stat as RTCIceCandidatePairStats;
          if (p.state === 'succeeded' || p.nominated) {
            if (typeof p.currentRoundTripTime === 'number') {
              rttMs = Math.round(p.currentRoundTripTime * 1000);
            }
            const localCand = p.localCandidateId ? report.get(p.localCandidateId) : undefined;
            const remoteCand = p.remoteCandidateId ? report.get(p.remoteCandidateId) : undefined;
            const localType = (localCand as { candidateType?: string } | undefined)?.candidateType;
            const remoteType = (remoteCand as { candidateType?: string } | undefined)?.candidateType;
            if (localType === 'relay' || remoteType === 'relay') isRelay = true;
          }
        }
      });

      if (this.prevStatsTimestamp > 0 && timestamp > this.prevStatsTimestamp) {
        const dtMs = timestamp - this.prevStatsTimestamp;
        const deltaRx = Math.max(0, bytesRx - this.prevBytesRx);
        const deltaTx = Math.max(0, bytesTx - this.prevBytesTx);
        const rxKbps = Math.round((deltaRx * 8) / dtMs);
        const txKbps = Math.round((deltaTx * 8) / dtMs);

        const deltaLost = Math.max(0, packetsLost - this.prevPacketsLost);
        const deltaRecv = Math.max(0, packetsRecv - this.prevPacketsRecv);
        const totalPkts = deltaLost + deltaRecv;
        const lossPct = totalPkts > 0 ? Math.round((deltaLost / totalPkts) * 1000) / 10 : 0;

        this.metered.addBytesUsed(deltaRx + deltaTx);

        if (rxKbps < 2 && txKbps < 2) this.poorTrafficTicks++;
        else if (this.poorTrafficTicks > 0) this.poorTrafficTicks--;

        const isGrace =
          this.state.connectedAt !== null && Date.now() - this.state.connectedAt < GRACE_PERIOD_MS;
        const forceSurvival = !isGrace && this.poorTrafficTicks >= 10;
        await this.adjustAudioBitrate(forceSurvival, isRelay, this.state.protectIp);

        const isHd = !forceSurvival && !isRelay && !this.state.protectIp && (rxKbps > 40 || txKbps > 40);
        const networkQuality: NetworkQuality =
          lossPct >= 15 || (rttMs !== null && rttMs >= 450)
            ? 'POOR'
            : this.state.status === 'reconnecting'
              ? 'POOR'
              : 'GOOD';

        this.state.stats = { rxKbps, txKbps, isHd, isRelay, networkQuality };
        this.extendedStats = { ...this.state.stats, rttMs, packetLossPercent: lossPct };
        this.emit();
      }

      this.prevBytesRx = bytesRx;
      this.prevBytesTx = bytesTx;
      this.prevPacketsLost = packetsLost;
      this.prevPacketsRecv = packetsRecv;
      this.prevStatsTimestamp = timestamp;
    } catch {
      // Ignore stats errors on closing peer connection
    }
  }

  private async adjustAudioBitrate(
    forceSurvival: boolean,
    isRelay: boolean,
    protectIp: boolean,
  ): Promise<void> {
    if (!this.pc) return;
    const targetBps = forceSurvival
      ? BITRATE_SURVIVAL_BPS
      : isRelay || protectIp
        ? BITRATE_RELAY_SAFE_BPS
        : BITRATE_UNLIMITED_BPS;
    if (targetBps === this.currentAppliedBitrateBps) return;
    for (const sender of this.pc.getSenders()) {
      if (sender.track?.kind !== 'audio') continue;
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) continue;
      params.encodings[0].maxBitrate = targetBps;
      try {
        await sender.setParameters(params);
        this.currentAppliedBitrateBps = targetBps;
      } catch {
        // Ignore browser encoding param refusal
      }
    }
  }

  private clearReconnectTimers(): void {
    if (this.iceRestartTimer !== null) {
      clearTimeout(this.iceRestartTimer);
      this.iceRestartTimer = null;
    }
    if (this.reconnectTimeoutTimer !== null) {
      clearTimeout(this.reconnectTimeoutTimer);
      this.reconnectTimeoutTimer = null;
    }
  }

  private cleanupSession(resetRemoteStatus: boolean): void {
    this.clearReconnectTimers();
    if (this.candidateBatchTimer !== null) {
      clearTimeout(this.candidateBatchTimer);
      this.candidateBatchTimer = null;
    }
    if (this.statsIntervalTimer !== null) {
      clearInterval(this.statsIntervalTimer);
      this.statsIntervalTimer = null;
    }

    this.outgoingCandidateBuffer.length = 0;
    this.pendingRemoteCandidates.length = 0;
    this.processedSignalIds.clear();
    this.pendingOfferSdp = null;
    this.deferredAnswerSdp = null;
    this.targetCalleeDeviceNums = [];
    this.initialOfferCreated = false;
    this.prevBytesRx = 0;
    this.prevBytesTx = 0;
    this.prevPacketsLost = 0;
    this.prevPacketsRecv = 0;
    this.prevStatsTimestamp = 0;
    this.poorTrafficTicks = 0;
    this.currentAppliedBitrateBps = -1;

    if (this.pc) {
      this.pc.onicecandidate = null;
      this.pc.ontrack = null;
      this.pc.oniceconnectionstatechange = null;
      try {
        this.pc.close();
      } catch {
        // Ignore
      }
      this.pc = null;
    }
    if (this.localStream) {
      this.localStream.getTracks().forEach((t) => t.stop());
      this.localStream = null;
    }
    this.remoteStream = null;
    if (this.audioElement) {
      this.audioElement.srcObject = null;
    }
    if (resetRemoteStatus) {
      this.state.callId = null;
    }
  }

  private emit(): void {
    const snap = this.getState();
    const ext = this.getExtendedStats();
    for (const listener of this.listeners) {
      listener(snap, ext);
    }
  }
}

export type { CallStatus };
