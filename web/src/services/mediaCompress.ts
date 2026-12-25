/**
 * Client-side Canvas image resizing and JPEG/WebP compression.
 * Automatically skips GIFs, WebP stickers, and already-small images.
 */

export interface ImageCompressOptions {
  maxWidth?: number;
  maxHeight?: number;
  quality?: number;
  minBytesToCompress?: number;
  skipAnimationTypes?: boolean;
}

export interface CompressedImageResult {
  blob: Blob;
  fileName: string;
  mimeType: string;
  wasCompressed: boolean;
  originalBytes: number;
  outputBytes: number;
}

export async function compressImageIfNeeded(
  file: Blob | File,
  options: ImageCompressOptions = {},
): Promise<CompressedImageResult> {
  const originalName = file instanceof File ? file.name : 'image.jpg';
  const originalMime = file.type || 'image/jpeg';
  const originalBytes = file.size;
  const maxWidth = options.maxWidth ?? 1600;
  const maxHeight = options.maxHeight ?? 1600;
  const quality = options.quality ?? 0.85;
  const minBytes = options.minBytesToCompress ?? 350 * 1024;
  const skipAnim = options.skipAnimationTypes !== false;

  if (
    typeof document === 'undefined' ||
    !originalMime.startsWith('image/') ||
    (skipAnim && (originalMime === 'image/gif' || originalMime === 'image/webp')) ||
    originalBytes < minBytes
  ) {
    return {
      blob: file,
      fileName: originalName,
      mimeType: originalMime,
      wasCompressed: false,
      originalBytes,
      outputBytes: originalBytes,
    };
  }

  let objectUrl: string | null = null;
  try {
    objectUrl = URL.createObjectURL(file);
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Image decode failed'));
      el.src = objectUrl!;
    });

    const scale = Math.min(1, maxWidth / Math.max(1, img.width), maxHeight / Math.max(1, img.height));
    const targetW = Math.max(1, Math.round(img.width * scale));
    const targetH = Math.max(1, Math.round(img.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('2D canvas unavailable');
    }
    ctx.drawImage(img, 0, 0, targetW, targetH);

    const outMime = originalMime === 'image/png' && scale === 1 ? 'image/png' : 'image/jpeg';
    const compressed = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, outMime, outMime === 'image/jpeg' ? quality : undefined),
    );
    if (!compressed || compressed.size >= originalBytes) {
      return {
        blob: file,
        fileName: originalName,
        mimeType: originalMime,
        wasCompressed: false,
        originalBytes,
        outputBytes: originalBytes,
      };
    }

    const fileName =
      outMime === 'image/jpeg' && !/\.jpe?g$/i.test(originalName)
        ? originalName.replace(/\.[^.]+$/, '') + '.jpg'
        : originalName;

    return {
      blob: compressed,
      fileName,
      mimeType: outMime,
      wasCompressed: true,
      originalBytes,
      outputBytes: compressed.size,
    };
  } catch {
    return {
      blob: file,
      fileName: originalName,
      mimeType: originalMime,
      wasCompressed: false,
      originalBytes,
      outputBytes: originalBytes,
    };
  } finally {
    if (objectUrl) {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        // ignore
      }
    }
  }
}
