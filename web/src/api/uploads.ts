/**
 * Encrypted attachment upload (`send_file`) with progress callback + `CTR2` hook,
 * and resumable Range-based `download.php` stream download with local IndexedDB cache
 * so self-sent attachments never re-download.
 */

import type { ApiResponse, FileMetadataV2, MessageType } from '../types';
import { ApiError } from './client';
import { api, type CryptionChatApi, type SendMessageResponseData } from './endpoints';
import { getMediaCache, saveMediaCache } from '../storage/indexedDb';

const DOWNLOAD_MAX_RETRIES = 6;
const DOWNLOAD_VIEW_ONCE_RETRIES = 3;
const MIN_ENCRYPTED_FILE_BYTES = 16;

export interface FileCryptoHooks {
  /** Encrypt metadata JSON string via DR1 / SK1 / SK2 / GCM1. */
  encryptMetadata: (metadataJson: string) => Promise<string>;
  /** Optional multi-device fan-out hook returning `envelopes_json` & `expected_devices`. */
  encryptMetadataEnvelopes?: (metadataJson: string) => Promise<{
    primaryEnvelope: string;
    envelopesJson?: string;
    expectedDevices?: string[];
  }>;
  /** Encrypt raw attachment bytes (typically `CTR2` chunked Encrypt-then-MAC). */
  encryptStream: (plainBytes: Uint8Array, fileKeyHex: string, fileIvHex: string) => Promise<Uint8Array>;
}

const SAFE_INLINE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'video/mp4',
  'video/webm',
  'audio/mpeg',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/aac',
  'audio/ogg',
  'audio/opus',
  'audio/wav',
  'audio/x-wav',
  'audio/webm',
]);

/** Restrict sender-declared MIME types to safe non-active inline media types (blocks SVG/HTML XSS). */
export function sanitizeBlobMimeType(mimeType: string | null | undefined): string {
  if (!mimeType) return 'application/octet-stream';
  const base = mimeType.split(';')[0].trim().toLowerCase();
  return SAFE_INLINE_MIME_TYPES.has(base) ? base : 'application/octet-stream';
}

/** Sanitize untrusted attachment filenames before saving or triggering download. */
export function sanitizeFileName(name: string | null | undefined, fallback = 'download.bin'): string {
  if (!name) return fallback;
  const baseName = name.split(/[/\\]/).pop() ?? '';
  const cleaned = baseName
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[:*?"<>|]/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 180);
  if (!cleaned) return fallback;
  return cleaned;
}

export interface FileDecryptHooks {
  /** Decrypt attachment bytes (`CTR2` strictly when e2eeVersion >= 2; `CTR1`/`CBC` only for legacy v1). */
  decryptStream: (
    encryptedBytes: Uint8Array,
    fileKeyHex: string,
    fileIvHex: string,
    e2eeVersion?: number,
  ) => Promise<Uint8Array>;
}

export interface SendEncryptedFileOptions {
  apiClient?: CryptionChatApi;
  userId: number;
  groupId: number;
  e2eeVersion: number;
  file: Blob | File;
  fileName?: string;
  mimeType?: string;
  messageType?: 'image' | 'audio' | 'file';
  caption?: string | null;
  audioDurationMs?: number | null;
  replyToMessageId?: number | null;
  isViewOnce?: boolean;
  mentionedUserIds?: number[];
  clientMsgId?: string;
  /** Optional local cache key (e.g. `local_<clientId>`) to store self-sent bytes immediately. */
  localCacheKey?: string;
  /** Group key/iv used only for legacy E2EE v1 chats. */
  legacyKeyHex?: string;
  legacyIvHex?: string;
  cryptoHooks: FileCryptoHooks;
  onProgress?: (loadedBytes: number, totalBytes: number, percent: number) => void;
  signal?: AbortSignal;
}

export interface SendEncryptedFileResult {
  response: ApiResponse<SendMessageResponseData>;
  metadata: FileMetadataV2;
  encryptedMetadata: string;
  cacheKey: string | null;
}

function randomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function inferMessageType(mimeType: string, fileName: string): 'image' | 'audio' | 'file' {
  const mime = mimeType.toLowerCase();
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  if (['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(ext)) return 'image';
  if (['m4a', 'mp3', 'ogg', 'opus', 'wav', 'webm', 'aac'].includes(ext)) return 'audio';
  return 'file';
}

export function buildFileCacheKey(fileId: number): string {
  return `file_${fileId}`;
}

async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(new Uint8Array(reader.result));
      } else {
        reject(new Error('Failed to read blob bytes'));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'));
    reader.readAsArrayBuffer(blob);
  });
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function isDisallowedDownloadContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const lower = contentType.toLowerCase();
  return lower.startsWith('text/') || lower.includes('html') || lower.includes('json');
}

/**
 * Encrypts file metadata + binary stream (`CTR2` in E2EE v2), uploads via single multipart
 * `send_file` with `XMLHttpRequest` progress, and stores self-sent plaintext locally so it
 * never needs to be re-downloaded.
 */
export async function sendEncryptedFile(
  options: SendEncryptedFileOptions,
): Promise<SendEncryptedFileResult> {
  const client = options.apiClient ?? api;
  const name =
    options.fileName ??
    (options.file instanceof File && options.file.name ? options.file.name : 'attachment.bin');
  const mime = options.mimeType ?? (options.file.type || 'application/octet-stream');
  const logicalType = options.messageType ?? inferMessageType(mime, name);
  const plainBytes = await readBlobBytes(options.file);

  const isV2 = options.e2eeVersion >= 2;
  const fileKeyHex = isV2 ? randomHex(32) : options.legacyKeyHex ?? '';
  const fileIvHex = isV2 ? randomHex(16) : options.legacyIvHex ?? '';
  if (!fileKeyHex || !fileIvHex) {
    throw new Error('Missing encryption keys for file upload');
  }

  const metadata: FileMetadataV2 = {
    name,
    mime,
    size: plainBytes.byteLength,
    duration: options.audioDurationMs ?? null,
    caption: options.caption ?? null,
    file_key: isV2 ? fileKeyHex : undefined,
    file_iv: isV2 ? fileIvHex : undefined,
    msg_type: logicalType,
  };

  const metaJson = JSON.stringify(metadata);
  let encryptedMetadata: string;
  let envelopesJson: string | undefined;
  let expectedDevices: string | undefined;
  if (options.cryptoHooks.encryptMetadataEnvelopes) {
    const fanout = await options.cryptoHooks.encryptMetadataEnvelopes(metaJson);
    encryptedMetadata = fanout.primaryEnvelope;
    envelopesJson = fanout.envelopesJson;
    expectedDevices =
      fanout.expectedDevices && fanout.expectedDevices.length > 0
        ? fanout.expectedDevices.join(',')
        : undefined;
  } else {
    encryptedMetadata = await options.cryptoHooks.encryptMetadata(metaJson);
  }
  const encryptedBytes = await options.cryptoHooks.encryptStream(plainBytes, fileKeyHex, fileIvHex);
  const encryptedCopy = new Uint8Array(encryptedBytes.byteLength);
  encryptedCopy.set(encryptedBytes);
  const encryptedBlob = new Blob([encryptedCopy], { type: 'application/octet-stream' });

  // SPEC-API §3.1: In E2EE v2 uploads HTTP multipart `message_type` MUST always be `'file'`.
  const wireMessageType: MessageType = isV2 ? 'file' : logicalType;

  const response = await client.sendFile({
    user_id: options.userId,
    group_id: options.groupId,
    encrypted_metadata: encryptedMetadata,
    envelopes_json: envelopesJson,
    client_msg_id: options.clientMsgId,
    expected_devices: expectedDevices,
    encrypted_file: encryptedBlob,
    message_type: wireMessageType,
    reply_to_message_id: options.replyToMessageId,
    is_view_once: options.isViewOnce,
    mentioned_users: options.mentionedUserIds,
    onProgress: options.onProgress,
    signal: options.signal,
  });

  // Cache self-sent plaintext locally (never persist view-once payloads after upload).
  let savedCacheKey: string | null = null;
  if (response.status === 'success' && !options.isViewOnce && options.localCacheKey) {
    try {
      await saveMediaCache(options.localCacheKey, plainBytes, mime, name);
      savedCacheKey = options.localCacheKey;
    } catch {
      // Cache write failure should not turn a successful upload into an error.
    }
  }

  return { response, metadata, encryptedMetadata, cacheKey: savedCacheKey };
}

export interface DownloadEncryptedFileOptions {
  apiClient?: CryptionChatApi;
  userId: number;
  fileId: number;
  fileKeyHex: string;
  fileIvHex: string;
  mimeType?: string;
  fileName?: string;
  e2eeVersion?: number;
  isViewOnce?: boolean;
  /** Optional alternate cache key (e.g. from local self-sent upload). */
  localCacheKey?: string;
  decryptHooks: FileDecryptHooks;
  onProgress?: (loadedBytes: number, totalBytes: number | null, percent: number | null) => void;
  signal?: AbortSignal;
}

export interface DownloadEncryptedFileResult {
  bytes: Uint8Array;
  blob: Blob;
  mimeType: string;
  fileName: string;
  fromCache: boolean;
}

function parseContentRangeTotal(contentRange: string | null): number | null {
  if (!contentRange) return null;
  const match = /\/\s*(\d+)$/.exec(contentRange.trim());
  if (!match) return null;
  const total = Number(match[1]);
  return Number.isFinite(total) && total > 0 ? total : null;
}

/**
 * Downloads an encrypted attachment from `download.php` with resumable `Range` retries,
 * rejects PHP text/html/json error responses, decrypts via `decryptStream`, and caches
 * non-view-once results in encrypted IndexedDB `media_cache`.
 */
export async function downloadAndDecryptFile(
  options: DownloadEncryptedFileOptions,
): Promise<DownloadEncryptedFileResult> {
  const client = options.apiClient ?? api;
  const serverCacheKey = buildFileCacheKey(options.fileId);
  const mime = sanitizeBlobMimeType(options.mimeType);
  const fileName = sanitizeFileName(options.fileName, `file_${options.fileId}`);

  // 1. Check local cache first so self-sent or previously downloaded attachments skip network.
  if (!options.isViewOnce) {
    const keysToTry = [options.localCacheKey, serverCacheKey].filter(
      (k): k is string => Boolean(k),
    );
    for (const key of keysToTry) {
      const cached = await getMediaCache(key);
      if (cached) {
        const cachedCopy = new Uint8Array(cached.bytes.byteLength);
        cachedCopy.set(cached.bytes);
        const safeCachedMime = sanitizeBlobMimeType(cached.mimeType || mime);
        return {
          bytes: cachedCopy,
          blob: new Blob([cachedCopy], { type: safeCachedMime }),
          mimeType: safeCachedMime,
          fileName: sanitizeFileName(cached.fileName, fileName),
          fromCache: true,
        };
      }
    }
  }

  if (!options.fileKeyHex || !options.fileIvHex) {
    throw new Error('Missing encryption keys for file download');
  }

  const maxAttempts = options.isViewOnce ? DOWNLOAD_VIEW_ONCE_RETRIES : DOWNLOAD_MAX_RETRIES;
  let partial = new Uint8Array(0);
  let expectedTotal: number | null = null;
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const headers: Record<string, string> = {};
      if (partial.byteLength > 0) {
        headers.Range = `bytes=${partial.byteLength}-`;
      }

      const path = `download.php?user_id=${encodeURIComponent(String(options.userId))}&file_id=${encodeURIComponent(String(options.fileId))}`;
      const res = await client.client.fetchRaw(path, {
        headers,
        signal: options.signal,
        timeoutMs: 180_000,
      });

      // HTTP 416 Range Not Satisfiable -> reset partial buffer and restart from byte 0.
      if (res.status === 416) {
        partial = new Uint8Array(0);
        expectedTotal = null;
        continue;
      }

      if (res.status !== 200 && res.status !== 206) {
        throw new ApiError(`Download failed with HTTP ${res.status}`, 'http', res.status);
      }

      const contentType = res.headers.get('content-type');
      if (isDisallowedDownloadContentType(contentType)) {
        const err = new ApiError(
          `Server returned unexpected Content-Type (${contentType}) for binary download`,
          'error',
          res.status,
        );
        lastError = err;
        break;
      }

      if (res.status === 200 && partial.byteLength > 0) {
        // Server ignored Range and sent the full stream from offset 0.
        partial = new Uint8Array(0);
        expectedTotal = null;
      }

      const contentLengthHeader = res.headers.get('content-length');
      const contentLength = contentLengthHeader ? Number(contentLengthHeader) : Number.NaN;
      const rangeTotal = parseContentRangeTotal(res.headers.get('content-range'));
      if (rangeTotal !== null) {
        expectedTotal = rangeTotal;
      } else if (Number.isFinite(contentLength) && contentLength > 0) {
        expectedTotal = partial.byteLength + contentLength;
      }

      const chunks: Uint8Array[] = partial.byteLength > 0 ? [partial] : [];
      let loaded = partial.byteLength;

      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            chunks.push(value);
            loaded += value.byteLength;
            const percent =
              expectedTotal && expectedTotal > 0
                ? Math.min(100, Math.round((loaded / expectedTotal) * 100))
                : null;
            options.onProgress?.(loaded, expectedTotal, percent);
          }
        }
      } else {
        const buf = new Uint8Array(await res.arrayBuffer());
        chunks.push(buf);
        loaded += buf.byteLength;
        const percent =
          expectedTotal && expectedTotal > 0
            ? Math.min(100, Math.round((loaded / expectedTotal) * 100))
            : 100;
        options.onProgress?.(loaded, expectedTotal, percent);
      }

      partial = concatChunks(chunks);

      if (expectedTotal !== null && partial.byteLength < expectedTotal) {
        throw new ApiError(
          `Incomplete download (${partial.byteLength}/${expectedTotal} bytes)`,
          'network',
        );
      }

      if (partial.byteLength < MIN_ENCRYPTED_FILE_BYTES) {
        throw new ApiError(
          `Encrypted attachment too short (${partial.byteLength} bytes)`,
          'error',
        );
      }

      lastError = null;
      break;
    } catch (err) {
      if (options.signal?.aborted || (err instanceof ApiError && err.status === 'aborted')) {
        throw err;
      }
      lastError = err;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, Math.min(3_000, attempt * 500)));
      }
    }
  }

  if (lastError) {
    throw lastError;
  }

  const decrypted = await options.decryptHooks.decryptStream(
    partial,
    options.fileKeyHex,
    options.fileIvHex,
    options.e2eeVersion,
  );
  const decryptedCopy = new Uint8Array(decrypted.byteLength);
  decryptedCopy.set(decrypted);

  if (!options.isViewOnce) {
    try {
      await saveMediaCache(serverCacheKey, decryptedCopy, mime, fileName);
    } catch {
      // Non-fatal cache write failure
    }
  }

  return {
    bytes: decryptedCopy,
    blob: new Blob([decryptedCopy], { type: mime }),
    mimeType: mime,
    fileName,
    fromCache: false,
  };
}

/** Alias self-sent cached media under its assigned server `file_id` once known. */
export async function promoteLocalMediaCache(
  localCacheKey: string,
  fileId: number,
): Promise<boolean> {
  const cached = await getMediaCache(localCacheKey);
  if (!cached) return false;
  await saveMediaCache(buildFileCacheKey(fileId), cached.bytes, cached.mimeType, cached.fileName);
  return true;
}

/** Upload profile picture with progress reporting. */
export function uploadProfilePictureWithProgress(
  userId: number,
  file: Blob | File,
  onProgress?: (percent: number) => void,
  signal?: AbortSignal,
  apiClient: CryptionChatApi = api,
): Promise<ApiResponse<{ profile_picture_url: string }>> {
  return apiClient.uploadProfilePicture(
    userId,
    file,
    file instanceof File ? file.name : 'avatar.jpg',
    onProgress ? (_loaded, _total, percent) => onProgress(percent) : undefined,
    signal,
  );
}

/** Upload group picture with progress reporting. */
export function uploadGroupPictureWithProgress(
  userId: number,
  groupId: number,
  file: Blob | File,
  onProgress?: (percent: number) => void,
  signal?: AbortSignal,
  apiClient: CryptionChatApi = api,
): Promise<ApiResponse<{ group_picture_url: string }>> {
  return apiClient.uploadGroupPicture(
    userId,
    groupId,
    file,
    file instanceof File ? file.name : 'group.jpg',
    onProgress ? (_loaded, _total, percent) => onProgress(percent) : undefined,
    signal,
  );
}
