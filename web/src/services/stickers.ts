/**
 * JSZip sticker pack importer/exporter (`.zip`, WebP, and PNG packs)
 * with RIFF/WEBP & PNG magic-byte verification, sorting, and metadata helpers.
 */

import JSZip from 'jszip';
import type { StickerItem, StickerPack, StickerSortMode } from '../types/models';

export const DEFAULT_STICKER_ZIP_NAME = 'CryptionChat_Stickers.zip';
export const STICKER_MANIFEST_FILE = 'pack-manifest.json';
export const MAX_STICKER_ZIP_ENTRIES = 200;
export const MAX_STICKER_ENTRY_BYTES = 5 * 1024 * 1024; // 5 MiB per sticker
export const MAX_STICKER_TOTAL_BYTES = 50 * 1024 * 1024; // 50 MiB total decompressed

export type StickerPackSortMode = 'name' | 'date' | 'count';

export interface ImportedStickerEntry {
  item: StickerItem;
  bytes: Uint8Array;
  blob: Blob;
}

export interface StickerPackImportResult {
  pack: StickerPack;
  entries: ImportedStickerEntry[];
  skippedCount: number;
}

export interface StickerPackManifest {
  version: 1;
  id: string;
  name: string;
  createdAt: number;
  stickers: Array<{
    fileName: string;
    id: string;
    name: string;
    mimeType: string;
    isFavorite?: boolean;
    addedAt?: number;
  }>;
}

/** Validates WebP header (`RIFF....WEBP`) with optional minimum byte size. */
export function isValidWebpBytes(bytes: Uint8Array, minBytes = 12): boolean {
  if (bytes.byteLength < minBytes) return false;
  return (
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x45 && // E
    bytes[10] === 0x42 && // B
    bytes[11] === 0x50 // P
  );
}

/** Validates PNG signature (`89 50 4E 47 0D 0A 1A 0A`). */
export function isValidPngBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 8) return false;
  return (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  );
}

/** Validates GIF signature (`GIF87a` or `GIF89a`). */
export function isValidGifBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 6) return false;
  const header = String.fromCharCode(
    bytes[0],
    bytes[1],
    bytes[2],
    bytes[3],
    bytes[4],
    bytes[5],
  );
  return header === 'GIF87a' || header === 'GIF89a';
}

export function detectStickerMimeType(bytes: Uint8Array, fileName = ''): string | null {
  if (isValidWebpBytes(bytes)) return 'image/webp';
  if (isValidPngBytes(bytes)) return 'image/png';
  const lower = fileName.toLowerCase();
  if ((lower.endsWith('.gif') || !fileName) && isValidGifBytes(bytes)) {
    return 'image/gif';
  }
  return null;
}

function sanitizeDisplayLabel(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '')
    .trim()
    .slice(0, 80);
  return cleaned || fallback;
}

export function sanitizeStickerFileName(raw: string): string {
  const base = raw.split('/').pop()?.split('\\').pop() ?? 'sticker.webp';
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.{2,}/g, '.').slice(0, 80);
  return cleaned || 'sticker.webp';
}

function createId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${Date.now()}_${hex}`;
}

/** Sorts individual stickers by newest, oldest, A-Z, or Z-A. */
export function sortStickers(
  stickers: ReadonlyArray<StickerItem>,
  mode: StickerSortMode,
): StickerItem[] {
  const copy = [...stickers];
  switch (mode) {
    case 'newest':
      return copy.sort((a, b) => b.addedAt - a.addedAt);
    case 'oldest':
      return copy.sort((a, b) => a.addedAt - b.addedAt);
    case 'az':
      return copy.sort((a, b) => a.name.localeCompare(b.name));
    case 'za':
      return copy.sort((a, b) => b.name.localeCompare(a.name));
  }
}

/** Sorts sticker packs by name, date (newest first), or sticker count (highest first). */
export function sortStickerPacks(
  packs: ReadonlyArray<StickerPack>,
  mode: StickerPackSortMode,
): StickerPack[] {
  const copy = [...packs];
  switch (mode) {
    case 'name':
      return copy.sort((a, b) => a.name.localeCompare(b.name));
    case 'date':
      return copy.sort((a, b) => b.updatedAt - a.updatedAt);
    case 'count':
      return copy.sort((a, b) => b.stickers.length - a.stickers.length);
  }
}

/** Exports a sticker pack + binary payloads into a compressed ZIP archive. */
export async function exportStickerPackToZip(
  pack: StickerPack,
  blobsByKey: Record<string, Blob | Uint8Array>,
  options?: { compressionLevel?: number },
): Promise<Uint8Array> {
  const zip = new JSZip();
  const manifestEntries: StickerPackManifest['stickers'] = [];

  for (const sticker of pack.stickers) {
    const raw = blobsByKey[sticker.blobKey];
    if (!raw) continue;
    const ext =
      sticker.mimeType === 'image/png'
        ? '.png'
        : sticker.mimeType === 'image/gif'
          ? '.gif'
          : '.webp';
    const cleanBase = sanitizeStickerFileName(sticker.name);
    const fileName = cleanBase.toLowerCase().endsWith(ext) ? cleanBase : `${cleanBase}${ext}`;
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(await raw.arrayBuffer());

    zip.file(fileName, bytes, { binary: true });
    manifestEntries.push({
      fileName,
      id: sticker.id,
      name: sticker.name,
      mimeType: sticker.mimeType,
      isFavorite: sticker.isFavorite,
      addedAt: sticker.addedAt,
    });
  }

  const manifest: StickerPackManifest = {
    version: 1,
    id: pack.id,
    name: pack.name,
    createdAt: pack.createdAt,
    stickers: manifestEntries,
  };
  zip.file(STICKER_MANIFEST_FILE, JSON.stringify(manifest, null, 2));

  return await zip.generateAsync({
    type: 'uint8array',
    compression: 'DEFLATE',
    compressionOptions: { level: options?.compressionLevel ?? 9 },
  });
}

/** Imports a `.zip` sticker pack, validating WebP/PNG/GIF magic bytes on every file. */
export async function importStickerPackFromZip(
  zipInput: Blob | ArrayBuffer | Uint8Array,
  defaultPackName = 'Imported Stickers',
): Promise<StickerPackImportResult> {
  const zip = await JSZip.loadAsync(zipInput);
  const now = Date.now();

  let manifest: StickerPackManifest | null = null;
  const manifestFile = zip.file(STICKER_MANIFEST_FILE);
  if (manifestFile) {
    try {
      const parsed = JSON.parse(await manifestFile.async('string')) as Partial<StickerPackManifest>;
      if (parsed.version === 1 && typeof parsed.name === 'string' && Array.isArray(parsed.stickers)) {
        manifest = parsed as StickerPackManifest;
      }
    } catch {
      manifest = null;
    }
  }

  const metaByFile = new Map<string, StickerPackManifest['stickers'][number]>();
  if (manifest) {
    for (const m of manifest.stickers) {
      metaByFile.set(sanitizeStickerFileName(m.fileName), m);
    }
  }

  const entries: ImportedStickerEntry[] = [];
  let skippedCount = 0;
  let totalBytes = 0;

  const fileNames = Object.keys(zip.files).sort();
  if (fileNames.length > MAX_STICKER_ZIP_ENTRIES) {
    throw new Error(`Sticker ZIP exceeds maximum entry limit (${MAX_STICKER_ZIP_ENTRIES})`);
  }
  for (const path of fileNames) {
    const zipObj = zip.files[path];
    if (!zipObj || zipObj.dir) continue;
    const baseName = sanitizeStickerFileName(path);
    if (baseName === STICKER_MANIFEST_FILE) continue;
    const lower = baseName.toLowerCase();
    if (!lower.endsWith('.webp') && !lower.endsWith('.png') && !lower.endsWith('.gif')) {
      skippedCount++;
      continue;
    }

    const bytes = await zipObj.async('uint8array');
    if (bytes.byteLength > MAX_STICKER_ENTRY_BYTES) {
      skippedCount++;
      continue;
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_STICKER_TOTAL_BYTES) {
      throw new Error(`Sticker ZIP exceeds maximum total decompressed size (${MAX_STICKER_TOTAL_BYTES} bytes)`);
    }
    const mimeType = detectStickerMimeType(bytes, baseName);
    if (!mimeType) {
      skippedCount++;
      continue;
    }

    const meta = metaByFile.get(baseName);
    const id = createId('stk');
    const safeName = sanitizeStickerFileName(meta?.name ?? baseName);
    const blobKey = `sticker_${id}`;
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const blob = new Blob([ab], { type: mimeType });

    entries.push({
      item: {
        id,
        name: safeName,
        mimeType,
        blobKey,
        size: bytes.byteLength,
        isFavorite: Boolean(meta?.isFavorite),
        addedAt: typeof meta?.addedAt === 'number' ? meta.addedAt : now,
        lastUsedAt: null,
      },
      bytes,
      blob,
    });
  }

  const pack: StickerPack = {
    id: createId('pack'),
    name: sanitizeDisplayLabel(manifest?.name ?? defaultPackName, 'Imported Stickers'),
    stickers: entries.map((e) => e.item),
    createdAt: manifest?.createdAt ?? now,
    updatedAt: now,
  };

  return { pack, entries, skippedCount };
}

/** Triggers a browser download for a generated ZIP archive. */
export function triggerZipDownload(
  zipBytes: Uint8Array,
  fileName = DEFAULT_STICKER_ZIP_NAME,
): void {
  if (typeof document === 'undefined') return;
  const ab = zipBytes.buffer.slice(
    zipBytes.byteOffset,
    zipBytes.byteOffset + zipBytes.byteLength,
  ) as ArrayBuffer;
  const blob = new Blob([ab], { type: 'application/zip' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = sanitizeStickerFileName(fileName);
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
