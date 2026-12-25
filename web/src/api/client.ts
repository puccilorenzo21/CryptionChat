/**
 * HTTP client targeting `/cc-backend` (configurable for custom/self-hosted backend URLs).
 * Implements form-urlencoded & multipart FormData builders, Bearer auth with single-flight
 * 401/ban guards, numeric-string/boolean normalization helpers, and RTT network monitor.
 */

import type { ApiResponse, ApiStatus, NetworkQuality, UpdateInfo } from '../types';

export function isLocalProxyHost(): boolean {
  if (typeof window === 'undefined') return true;
  const host = window.location.hostname;
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

export function getDefaultBackendUrl(): string {
  if (isLocalProxyHost()) return '/cc-backend';
  return window.location.hostname.endsWith('altervista.org')
    ? `${window.location.origin}/CryptionChat`
    : 'https://your-server.example.com/CryptionChat';
}

export const DEFAULT_BACKEND_URL = getDefaultBackendUrl();
export const BACKEND_URL_STORAGE_KEY = 'cc_backend_url';
export const DEFAULT_TIMEOUT_MS = 30_000;
export const UNIFIED_POLL_TIMEOUT_MS = 35_000;
export const UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;
export const MAINTENANCE_CHECK_INTERVAL_MS = 60_000;
export const MAINTENANCE_WHITELIST_USERNAMES = ['lollo', 'test'] as const;

function isLocalhostHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]';
}

/**
 * Validate backend URL to prevent leaking Bearer tokens over insecure HTTP or attacker origins.
 * Allows relative paths (starting with single `/`), `https://` URLs, and localhost `http://`.
 */
export function validateBackendBaseUrl(url: string): string {
  const trimmed = (url || '').trim().replace(/\/+$/, '');
  if (!trimmed) return getDefaultBackendUrl();
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid backend URL format');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Backend URL must not contain embedded credentials');
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol === 'https:') {
    return trimmed;
  }
  if (protocol === 'http:' && isLocalhostHostname(parsed.hostname)) {
    return trimmed;
  }
  throw new Error('Backend URL must use HTTPS (or HTTP localhost for development)');
}

function getBackendOrigin(url: string): string {
  if (url.startsWith('/') && typeof window !== 'undefined') {
    return window.location.origin;
  }
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

export function getBackendBaseUrl(): string {
  try {
    const saved = localStorage.getItem(BACKEND_URL_STORAGE_KEY)?.trim();
    if (saved) return validateBackendBaseUrl(saved);
  } catch {
    // ignore invalid saved value or restricted storage
  }
  return getDefaultBackendUrl();
}

export function setBackendBaseUrl(url: string): string {
  const defaultUrl = getDefaultBackendUrl();
  const normalized = validateBackendBaseUrl(url || defaultUrl);
  try {
    if (normalized === defaultUrl) {
      localStorage.removeItem(BACKEND_URL_STORAGE_KEY);
    } else {
      localStorage.setItem(BACKEND_URL_STORAGE_KEY, normalized);
    }
  } catch {
    // ignore storage errors
  }
  return normalized;
}

export function resetBackendBaseUrl(): string {
  return setBackendBaseUrl(getDefaultBackendUrl());
}

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;

/** Normalize a relative backend asset path (e.g. `profile_pictures/a.jpg`) using safe scheme rules. */
export function normalizeMediaUrl(
  pathOrUrl: string | null | undefined,
  baseUrl: string = getBackendBaseUrl(),
): string | null {
  if (!pathOrUrl) return null;
  const trimmed = pathOrUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('blob:')) {
    return trimmed;
  }
  if (trimmed.startsWith('data:')) {
    return SAFE_DATA_IMAGE_RE.test(trimmed) ? trimmed : null;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const protocol = parsed.protocol.toLowerCase();
      if (protocol === 'https:') return trimmed;
      if (protocol === 'http:' && isLocalhostHostname(parsed.hostname)) return trimmed;
      return null;
    } catch {
      return null;
    }
  }
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const cleanPath = trimmed.replace(/^\/+/, '');
  return `${cleanBase}/${cleanPath}`;
}

/** Coerce mysqli numeric strings / numbers to finite numbers. */
export function toNum(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return fallback;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof value === 'boolean') return value ? 1 : 0;
  return fallback;
}

/** Coerce nullable mysqli numeric strings / numbers. */
export function toNullableNum(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = toNum(value, Number.NaN);
  return Number.isFinite(n) ? n : null;
}

/** Coerce PHP/mysqli boolean encodings (`true`, `1`, `"1"`, `"true"`). */
export function toBool(value: unknown, fallback = false): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const norm = value.trim().toLowerCase();
    if (norm === '1' || norm === 'true' || norm === 'yes') return true;
    if (norm === '0' || norm === 'false' || norm === 'no' || norm === '') return false;
  }
  return fallback;
}

/**
 * Parse server UTC timestamp (`YYYY-MM-DD HH:mm:ss` without `Z`) explicitly as UTC.
 */
export function parseUtcTimestamp(ts: string | null | undefined): Date | null {
  if (!ts) return null;
  const trimmed = ts.trim();
  if (!trimmed) return null;
  const isoCandidate = trimmed.includes('T')
    ? trimmed.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(trimmed)
      ? trimmed
      : `${trimmed}Z`
    : `${trimmed.replace(' ', 'T')}Z`;
  const d = new Date(isoCandidate);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Format current UTC Date as SQL `YYYY-MM-DD HH:mm:ss`. */
export function formatUtcSqlTimestamp(date: Date = new Date()): string {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

export type FormParamValue = string | number | boolean | null | undefined;

/** Build `application/x-www-form-urlencoded` body required by `api.php` (`$_POST`). */
export function buildFormUrlEncoded(params: Record<string, FormParamValue>): URLSearchParams {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'boolean') {
      body.append(key, value ? 'true' : 'false');
    } else {
      body.append(key, String(value));
    }
  }
  return body;
}

export type MultipartParamValue = string | number | boolean | Blob | File | null | undefined;

/** Build `multipart/form-data` body for file/image uploads without setting Content-Type manually. */
export function buildFormData(
  params: Record<string, MultipartParamValue>,
  file?: { field: string; blob: Blob; filename: string },
): FormData {
  const fd = new FormData();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (value instanceof Blob) {
      const filename = value instanceof File ? value.name : 'blob.bin';
      fd.append(key, value, filename);
    } else if (typeof value === 'boolean') {
      fd.append(key, value ? 'true' : 'false');
    } else {
      fd.append(key, String(value));
    }
  }
  if (file) {
    fd.append(file.field, file.blob, file.filename);
  }
  return fd;
}

export class ApiError extends Error {
  readonly status: ApiStatus | 'network' | 'timeout' | 'aborted' | 'http';
  readonly httpStatus?: number;

  constructor(
    message: string,
    status: ApiStatus | 'network' | 'timeout' | 'aborted' | 'http' = 'error',
    httpStatus?: number,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.httpStatus = httpStatus;
  }
}

export interface NetworkSampleListener {
  (quality: NetworkQuality, rttMs: number | null): void;
}

/** Tracks browser online status and rolling HTTP RTT samples to emit network quality. */
export class NetworkMonitor {
  private readonly samples: number[] = [];
  private readonly maxSamples = 6;
  private consecutiveFailures = 0;
  private currentQuality: NetworkQuality;
  private lastRttMs: number | null = null;
  private readonly listeners = new Set<NetworkSampleListener>();
  private readonly handleOnline = () => this.onBrowserConnectivityChange(true);
  private readonly handleOffline = () => this.onBrowserConnectivityChange(false);
  private attached = false;

  constructor() {
    const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    this.currentQuality = isOnline ? 'GOOD' : 'DISCONNECTED';
  }

  attach(): void {
    if (this.attached || typeof window === 'undefined') return;
    window.addEventListener('online', this.handleOnline);
    window.addEventListener('offline', this.handleOffline);
    this.attached = true;
  }

  detach(): void {
    if (!this.attached || typeof window === 'undefined') return;
    window.removeEventListener('online', this.handleOnline);
    window.removeEventListener('offline', this.handleOffline);
    this.attached = false;
  }

  getQuality(): NetworkQuality {
    return this.currentQuality;
  }

  getAverageRttMs(): number | null {
    if (this.samples.length === 0) return this.lastRttMs;
    const sum = this.samples.reduce((acc, v) => acc + v, 0);
    return Math.round(sum / this.samples.length);
  }

  getLastRttMs(): number | null {
    return this.lastRttMs;
  }

  subscribe(listener: NetworkSampleListener): () => void {
    this.listeners.add(listener);
    listener(this.currentQuality, this.getAverageRttMs());
    return () => {
      this.listeners.delete(listener);
    };
  }

  recordSuccess(rttMs: number): void {
    this.consecutiveFailures = 0;
    this.lastRttMs = Math.max(0, Math.round(rttMs));
    this.samples.push(this.lastRttMs);
    if (this.samples.length > this.maxSamples) this.samples.shift();

    const avg = this.getAverageRttMs() ?? this.lastRttMs;
    const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    const next: NetworkQuality = !isOnline ? 'DISCONNECTED' : avg > 1500 ? 'POOR' : 'GOOD';
    this.emitIfChanged(next, avg);
  }

  recordFailure(): void {
    this.consecutiveFailures += 1;
    const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    const next: NetworkQuality =
      !isOnline || this.consecutiveFailures >= 2 ? 'DISCONNECTED' : 'POOR';
    this.emitIfChanged(next, this.getAverageRttMs());
  }

  private onBrowserConnectivityChange(isOnline: boolean): void {
    if (!isOnline) {
      this.emitIfChanged('DISCONNECTED', null);
    } else {
      this.consecutiveFailures = 0;
      this.emitIfChanged('GOOD', this.getAverageRttMs());
    }
  }

  private emitIfChanged(next: NetworkQuality, rttMs: number | null): void {
    const changed = next !== this.currentQuality || rttMs !== this.lastRttMs;
    this.currentQuality = next;
    if (changed) {
      for (const listener of this.listeners) {
        listener(this.currentQuality, rttMs);
      }
    }
  }
}

export interface ApiClientCallbacks {
  getToken?: () => string | null;
  getUsername?: () => string | null;
  onUnauthorized?: (sentToken: string) => void;
  onBanned?: (message: string) => void;
  onMaintenance?: (info: UpdateInfo) => void;
  onBackendOriginChanged?: (prevBaseUrl: string, nextBaseUrl: string) => void;
}

export interface RequestOptions {
  auth?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  skipRtt?: boolean;
  headers?: Record<string, string>;
}

export interface MultipartRequestOptions extends RequestOptions {
  onProgress?: (loadedBytes: number, totalBytes: number, percent: number) => void;
}

function createAbortWithTimeout(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onExternalAbort = () => {
    controller.abort();
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || err.message.toLowerCase().includes('aborted'))
  );
}

function normalizeResponseEnvelope<T>(raw: unknown, httpStatus: number): ApiResponse<T> {
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const rawStatus = typeof obj.status === 'string' ? obj.status : httpStatus === 401 ? 'unauthorized' : 'error';
    const validStatus: ApiStatus =
      rawStatus === 'success' ||
      rawStatus === 'error' ||
      rawStatus === 'banned' ||
      rawStatus === 'unauthorized' ||
      rawStatus === 'ended' ||
      rawStatus === 'devices_changed' ||
      rawStatus === 'call_unavailable'
        ? rawStatus
        : 'error';
    const activeDevices = Array.isArray(obj.active_devices)
      ? obj.active_devices
          .filter((d): d is Record<string, unknown> => Boolean(d && typeof d === 'object'))
          .map((d) => ({
            user_id: toNum(d.user_id),
            device_num: toNum(d.device_num, 1),
          }))
      : undefined;
    return {
      status: validStatus,
      message: typeof obj.message === 'string' ? obj.message : '',
      data: (obj.data ?? null) as T | null,
      ...(activeDevices ? { active_devices: activeDevices } : {}),
    };
  }
  return {
    status: httpStatus === 401 ? 'unauthorized' : 'error',
    message: `Risposta server non valida (HTTP ${httpStatus})`,
    data: null,
  };
}

export class CryptionChatApiClient {
  private baseUrl: string;
  private callbacks: ApiClientCallbacks;
  readonly networkMonitor: NetworkMonitor;
  private handlingUnauthorizedToken: string | null = null;
  private handlingBanned = false;
  private lastMaintenanceCheckAt = 0;
  private serverClockOffsetMs = 0;

  constructor(baseUrl?: string, callbacks: ApiClientCallbacks = {}, networkMonitor?: NetworkMonitor) {
    this.baseUrl = baseUrl ? validateBackendBaseUrl(baseUrl) : getBackendBaseUrl();
    this.callbacks = callbacks;
    this.networkMonitor = networkMonitor ?? new NetworkMonitor();
  }

  getServerClockOffsetMs(): number {
    return this.serverClockOffsetMs;
  }

  getServerNowMs(): number {
    return Date.now() + this.serverClockOffsetMs;
  }

  private updateServerClockOffset(dateHeader: string | null): void {
    if (!dateHeader) return;
    const serverMs = Date.parse(dateHeader);
    if (Number.isFinite(serverMs)) {
      this.serverClockOffsetMs = serverMs - Date.now();
    }
  }

  setBaseUrl(url: string): void {
    const prev = this.baseUrl;
    const next = validateBackendBaseUrl(url || getDefaultBackendUrl());
    this.baseUrl = next;
    if (getBackendOrigin(prev) !== getBackendOrigin(next)) {
      this.callbacks.onBackendOriginChanged?.(prev, next);
    }
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  setCallbacks(callbacks: Partial<ApiClientCallbacks>): void {
    this.callbacks = { ...this.callbacks, ...callbacks };
  }

  resetAuthGuards(): void {
    this.handlingUnauthorizedToken = null;
    this.handlingBanned = false;
  }

  buildUrl(relativePath: string): string {
    const clean = relativePath.replace(/^\/+/, '');
    return `${this.baseUrl}/${clean}`;
  }

  mediaUrl(relativeOrAbs: string | null | undefined): string | null {
    return normalizeMediaUrl(relativeOrAbs, this.baseUrl);
  }

  isMaintenanceWhitelisted(username?: string | null): boolean {
    const name = (username ?? this.callbacks.getUsername?.() ?? '').trim().toLowerCase();
    return (MAINTENANCE_WHITELIST_USERNAMES as readonly string[]).includes(name);
  }

  shouldCheckMaintenance(now: number = Date.now(), force = false): boolean {
    if (force) return true;
    return now - this.lastMaintenanceCheckAt >= MAINTENANCE_CHECK_INTERVAL_MS;
  }

  markMaintenanceChecked(now: number = Date.now()): void {
    this.lastMaintenanceCheckAt = now;
  }

  private getAuthHeaders(auth: boolean, extra?: Record<string, string>): { headers: Record<string, string>; sentToken: string | null } {
    const headers: Record<string, string> = { ...(extra ?? {}) };
    let sentToken: string | null = null;
    if (auth) {
      const token = this.callbacks.getToken?.() ?? null;
      if (token) {
        headers.Authorization = `Bearer ${token}`;
        sentToken = token;
      }
    }
    return { headers, sentToken };
  }

  private inspectAuthAndBan(
    httpStatus: number,
    response: ApiResponse<unknown>,
    sentToken: string | null,
  ): void {
    if (httpStatus === 401 || response.status === 'unauthorized') {
      const currentToken = this.callbacks.getToken?.() ?? null;
      if (
        sentToken &&
        currentToken === sentToken &&
        this.handlingUnauthorizedToken !== sentToken
      ) {
        this.handlingUnauthorizedToken = sentToken;
        this.callbacks.onUnauthorized?.(sentToken);
      }
      return;
    }

    if (response.status === 'banned' && !this.handlingBanned) {
      this.handlingBanned = true;
      this.callbacks.onBanned?.(response.message || 'Account o dispositivo bloccato.');
    }
  }

  /** Send a form-urlencoded action request to `POST api.php`. */
  async postAction<T = unknown>(
    action: string,
    params: Record<string, FormParamValue> = {},
    options: RequestOptions = {},
  ): Promise<ApiResponse<T>> {
    const useAuth = options.auth !== false;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const body = buildFormUrlEncoded({ action, ...params });
    const { headers, sentToken } = this.getAuthHeaders(useAuth, {
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      ...options.headers,
    });

    const { signal, cleanup, didTimeout } = createAbortWithTimeout(timeoutMs, options.signal);
    const start = performance.now();

    try {
      const res = await fetch(this.buildUrl('api.php'), {
        method: 'POST',
        headers,
        body: body.toString(),
        cache: 'no-store',
        signal,
      });

      const rtt = performance.now() - start;
      if (!options.skipRtt) this.networkMonitor.recordSuccess(rtt);
      this.updateServerClockOffset(res.headers.get('date'));

      let parsed: unknown = null;
      try {
        parsed = await res.json();
      } catch {
        parsed = null;
      }

      const envelope = normalizeResponseEnvelope<T>(parsed, res.status);
      if (useAuth || envelope.status === 'banned') {
        this.inspectAuthAndBan(res.status, envelope, sentToken);
      }
      return envelope;
    } catch (err) {
      if (didTimeout()) {
        if (!options.skipRtt) this.networkMonitor.recordFailure();
        throw new ApiError('Request timed out', 'timeout');
      }
      if (isAbortError(err) || options.signal?.aborted) {
        throw new ApiError('Request aborted', 'aborted');
      }
      if (!options.skipRtt) this.networkMonitor.recordFailure();
      throw new ApiError(err instanceof Error ? err.message : 'Network error', 'network');
    } finally {
      cleanup();
    }
  }

  /**
   * Send a `multipart/form-data` action to `POST api.php`.
   * Uses `XMLHttpRequest` when `onProgress` is supplied because `fetch()` has no upload progress.
   */
  async postMultipart<T = unknown>(
    action: string,
    formData: FormData,
    options: MultipartRequestOptions = {},
  ): Promise<ApiResponse<T>> {
    if (!formData.has('action')) {
      formData.append('action', action);
    }
    const useAuth = options.auth !== false;
    const timeoutMs = options.timeoutMs ?? UPLOAD_TIMEOUT_MS;
    const { headers, sentToken } = this.getAuthHeaders(useAuth, options.headers);

    if (options.onProgress && typeof XMLHttpRequest !== 'undefined') {
      return this.postMultipartXhr<T>(formData, headers, sentToken, useAuth, timeoutMs, options);
    }

    const { signal, cleanup, didTimeout } = createAbortWithTimeout(timeoutMs, options.signal);
    const start = performance.now();

    try {
      const res = await fetch(this.buildUrl('api.php'), {
        method: 'POST',
        headers,
        body: formData,
        cache: 'no-store',
        signal,
      });
      if (!options.skipRtt) this.networkMonitor.recordSuccess(performance.now() - start);
      this.updateServerClockOffset(res.headers.get('date'));
      let parsed: unknown = null;
      try {
        parsed = await res.json();
      } catch {
        parsed = null;
      }
      const envelope = normalizeResponseEnvelope<T>(parsed, res.status);
      if (useAuth || envelope.status === 'banned') {
        this.inspectAuthAndBan(res.status, envelope, sentToken);
      }
      return envelope;
    } catch (err) {
      if (didTimeout()) {
        if (!options.skipRtt) this.networkMonitor.recordFailure();
        throw new ApiError('Upload timed out', 'timeout');
      }
      if (isAbortError(err) || options.signal?.aborted) {
        throw new ApiError('Upload aborted', 'aborted');
      }
      if (!options.skipRtt) this.networkMonitor.recordFailure();
      throw new ApiError(err instanceof Error ? err.message : 'Upload failed', 'network');
    } finally {
      cleanup();
    }
  }

  private postMultipartXhr<T>(
    formData: FormData,
    headers: Record<string, string>,
    sentToken: string | null,
    useAuth: boolean,
    timeoutMs: number,
    options: MultipartRequestOptions,
  ): Promise<ApiResponse<T>> {
    return new Promise<ApiResponse<T>>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const start = performance.now();
      let settled = false;

      const finish = (cb: () => void) => {
        if (settled) return;
        settled = true;
        if (options.signal) {
          options.signal.removeEventListener('abort', onAbort);
        }
        cb();
      };

      const onAbort = () => {
        xhr.abort();
      };

      if (options.signal) {
        if (options.signal.aborted) {
          reject(new ApiError('Upload aborted', 'aborted'));
          return;
        }
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      xhr.open('POST', this.buildUrl('api.php'), true);
      xhr.timeout = timeoutMs;
      for (const [k, v] of Object.entries(headers)) {
        // Never manually set Content-Type on FormData so browser emits multipart boundary.
        if (k.toLowerCase() === 'content-type') continue;
        xhr.setRequestHeader(k, v);
      }

      xhr.upload.onprogress = (evt) => {
        if (evt.lengthComputable && evt.total > 0) {
          const percent = Math.min(100, Math.round((evt.loaded / evt.total) * 100));
          options.onProgress?.(evt.loaded, evt.total, percent);
        }
      };

      xhr.onload = () => {
        if (!options.skipRtt) this.networkMonitor.recordSuccess(performance.now() - start);
        let parsed: unknown = null;
        try {
          parsed = JSON.parse(xhr.responseText);
        } catch {
          parsed = null;
        }
        const envelope = normalizeResponseEnvelope<T>(parsed, xhr.status);
        if (useAuth || envelope.status === 'banned') {
          this.inspectAuthAndBan(xhr.status, envelope, sentToken);
        }
        finish(() => resolve(envelope));
      };

      xhr.onerror = () => {
        if (!options.skipRtt) this.networkMonitor.recordFailure();
        finish(() => reject(new ApiError('Upload network error', 'network')));
      };

      xhr.ontimeout = () => {
        if (!options.skipRtt) this.networkMonitor.recordFailure();
        finish(() => reject(new ApiError('Upload timed out', 'timeout')));
      };

      xhr.onabort = () => {
        finish(() => reject(new ApiError('Upload aborted', 'aborted')));
      };

      xhr.send(formData);
    });
  }

  /** Send a form-urlencoded POST to an auxiliary PHP script (e.g. `send_feedback.php`). */
  async postFormExternal<T = unknown>(
    path: string,
    params: Record<string, FormParamValue>,
    options: RequestOptions = {},
  ): Promise<ApiResponse<T>> {
    const useAuth = options.auth !== false;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const { headers, sentToken } = this.getAuthHeaders(useAuth, {
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      ...options.headers,
    });
    const { signal, cleanup, didTimeout } = createAbortWithTimeout(timeoutMs, options.signal);

    try {
      const res = await fetch(this.buildUrl(path), {
        method: 'POST',
        headers,
        body: buildFormUrlEncoded(params).toString(),
        cache: 'no-store',
        signal,
      });
      let parsed: unknown = null;
      try {
        parsed = await res.json();
      } catch {
        parsed = null;
      }
      const envelope = normalizeResponseEnvelope<T>(parsed, res.status);
      if (useAuth) this.inspectAuthAndBan(res.status, envelope, sentToken);
      return envelope;
    } catch (err) {
      if (didTimeout()) throw new ApiError('Request timed out', 'timeout');
      if (isAbortError(err) || options.signal?.aborted) throw new ApiError('Request aborted', 'aborted');
      throw new ApiError(err instanceof Error ? err.message : 'Network error', 'network');
    } finally {
      cleanup();
    }
  }

  /** Fetch JSON from an auxiliary PHP or static JSON endpoint (`update.json`, `get_broadcast.php`, etc.). */
  async getJson<T = unknown>(
    path: string,
    options: RequestOptions & { cacheBust?: boolean } = {},
  ): Promise<T> {
    const useAuth = options.auth !== false;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const { headers } = this.getAuthHeaders(useAuth, options.headers);
    const sep = path.includes('?') ? '&' : '?';
    const fullPath = options.cacheBust ? `${path}${sep}t=${Date.now()}` : path;
    const { signal, cleanup, didTimeout } = createAbortWithTimeout(timeoutMs, options.signal);

    try {
      const res = await fetch(this.buildUrl(fullPath), {
        method: 'GET',
        headers,
        cache: 'no-store',
        signal,
      });
      if (!res.ok) {
        throw new ApiError(`HTTP ${res.status}`, 'http', res.status);
      }
      return (await res.json()) as T;
    } catch (err) {
      if (err instanceof ApiError) throw err;
      if (didTimeout()) throw new ApiError('Request timed out', 'timeout');
      if (isAbortError(err) || options.signal?.aborted) throw new ApiError('Request aborted', 'aborted');
      throw new ApiError(err instanceof Error ? err.message : 'Network error', 'network');
    } finally {
      cleanup();
    }
  }

  /** Fetch raw Response stream (used for `download.php` Range requests). */
  async fetchRaw(path: string, options: RequestOptions = {}): Promise<Response> {
    const useAuth = options.auth !== false;
    const timeoutMs = options.timeoutMs ?? 120_000;
    const { headers, sentToken } = this.getAuthHeaders(useAuth, options.headers);
    const { signal, cleanup, didTimeout } = createAbortWithTimeout(timeoutMs, options.signal);

    try {
      const res = await fetch(this.buildUrl(path), {
        method: 'GET',
        headers,
        cache: 'no-store',
        signal,
      });
      if (res.status === 401 && sentToken) {
        this.inspectAuthAndBan(401, { status: 'unauthorized', message: 'Unauthorized', data: null }, sentToken);
      }
      this.updateServerClockOffset(res.headers.get('date'));
      return res;
    } catch (err) {
      if (didTimeout()) throw new ApiError('Download timed out', 'timeout');
      if (isAbortError(err) || options.signal?.aborted) throw new ApiError('Download aborted', 'aborted');
      throw new ApiError(err instanceof Error ? err.message : 'Download failed', 'network');
    } finally {
      cleanup();
    }
  }

  /** Notify registered maintenance listener if maintenance mode is active for non-whitelisted users. */
  handleMaintenancePayload(info: UpdateInfo): boolean {
    if (info.maintenance_mode && !this.isMaintenanceWhitelisted()) {
      this.callbacks.onMaintenance?.(info);
      return true;
    }
    return false;
  }
}

export const defaultApiClient = new CryptionChatApiClient();
