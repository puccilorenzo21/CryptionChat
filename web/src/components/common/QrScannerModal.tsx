import React, { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';
import { QrCode, Upload } from 'lucide-react';
import { Modal } from './Modal';
import { useI18n } from './i18n';

interface QrScannerModalProps {
  open: boolean;
  onClose: () => void;
  onScan: (payload: string) => void;
  title?: string;
  placeholder?: string;
}

interface BarcodeDetectorLike {
  detect(source: HTMLVideoElement | HTMLCanvasElement | ImageBitmap): Promise<Array<{ rawValue: string }>>;
}

function decodeCanvasWithJsQr(canvas: HTMLCanvasElement): string | null {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx || canvas.width === 0 || canvas.height === 0) return null;
  const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const code = jsQR(imgData.data, imgData.width, imgData.height, { inversionAttempts: 'attemptBoth' });
  return code?.data || null;
}

export const QrScannerModal: React.FC<QrScannerModalProps> = ({
  open,
  onClose,
  onScan,
  title,
  placeholder,
}) => {
  const { l } = useI18n();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [manual, setManual] = useState('');
  const [cameraSupported, setCameraSupported] = useState(true);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    let timer = 0;
    setCameraError(null);
    setUploadError(null);

    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraSupported(false);
      return;
    }
    setCameraSupported(true);

    const DetectorCtor = (
      window as unknown as {
        BarcodeDetector?: new (opts?: { formats: string[] }) => BarcodeDetectorLike;
      }
    ).BarcodeDetector;
    const detector = DetectorCtor ? new DetectorCtor({ formats: ['qr_code'] }) : null;

    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: 'environment' }, audio: false })
      .then((stream) => {
        if (!active) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) videoRef.current.srcObject = stream;

        const loop = async () => {
          if (!active || !videoRef.current) return;
          try {
            const video = videoRef.current;
            if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
              // Fast native BarcodeDetector when available
              if (detector) {
                try {
                  const found = await detector.detect(video);
                  if (found.length > 0 && found[0].rawValue) {
                    onScan(found[0].rawValue);
                    onClose();
                    return;
                  }
                } catch {
                  // Fall through to jsQR
                }
              }
              // Cross-browser jsQR canvas fallback (Firefox / Safari / Desktop)
              const canvas = canvasRef.current ?? document.createElement('canvas');
              canvasRef.current = canvas;
              const maxSide = 720;
              const scale = Math.min(1, maxSide / Math.max(video.videoWidth, video.videoHeight));
              canvas.width = Math.round(video.videoWidth * scale);
              canvas.height = Math.round(video.videoHeight * scale);
              const ctx = canvas.getContext('2d', { willReadFrequently: true });
              if (ctx) {
                ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
                const decoded = decodeCanvasWithJsQr(canvas);
                if (decoded) {
                  onScan(decoded);
                  onClose();
                  return;
                }
              }
            }
          } catch {
            // Keep scanning
          }
          timer = window.setTimeout(loop, 320);
        };
        timer = window.setTimeout(loop, 350);
      })
      .catch((err) => {
        if (active) setCameraError(err instanceof Error ? err.message : l('Camera unavailable', 'Fotocamera non disponibile'));
      });

    return () => {
      active = false;
      window.clearTimeout(timer);
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    };
  }, [open, onScan, onClose, l]);

  const handleImageFile = async (file: File) => {
    setUploadError(null);
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Image decode failed'));
        el.src = url;
      });
      const canvas = document.createElement('canvas');
      const maxSide = 1280;
      const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('Canvas unavailable');
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

      // Try native BarcodeDetector first if available
      const DetectorCtor = (
        window as unknown as {
          BarcodeDetector?: new (opts?: { formats: string[] }) => BarcodeDetectorLike;
        }
      ).BarcodeDetector;
      if (DetectorCtor) {
        try {
          const detector = new DetectorCtor({ formats: ['qr_code'] });
          const found = await detector.detect(canvas);
          if (found.length > 0 && found[0].rawValue) {
            onScan(found[0].rawValue);
            onClose();
            return;
          }
        } catch {
          // fallback to jsQR
        }
      }

      const decoded = decodeCanvasWithJsQr(canvas);
      if (decoded) {
        onScan(decoded);
        onClose();
      } else {
        setUploadError(l('No QR code detected in that image.', 'Nessun codice QR rilevato in questa immagine.'));
      }
    } catch {
      setUploadError(l('Failed to read image file.', 'Impossibile leggere il file immagine.'));
    } finally {
      URL.revokeObjectURL(url);
    }
  };

  const submitManual = (e: React.FormEvent) => {
    e.preventDefault();
    const val = manual.trim();
    if (!val) return;
    onScan(val);
    setManual('');
    onClose();
  };

  return (
    <Modal open={open} onClose={onClose} title={title ?? l('Scan QR Code', 'Scansiona Codice QR')} size="md">
      <div className="flex-col gap-4">
        {cameraSupported && !cameraError ? (
          <div style={{ position: 'relative', borderRadius: 16, overflow: 'hidden', background: '#000', aspectRatio: '4 / 3' }}>
            <video ref={videoRef} autoPlay playsInline muted style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
            <div
              style={{
                position: 'absolute',
                inset: '18%',
                border: '2px solid rgba(174,198,255,0.85)',
                borderRadius: 16,
                boxShadow: '0 0 0 9999px rgba(0,0,0,0.35)',
                pointerEvents: 'none',
              }}
            />
          </div>
        ) : (
          <div className="section-card flex-col items-center gap-2" style={{ textAlign: 'center', marginBottom: 0 }}>
            <QrCode size={32} color="var(--color-primary)" />
            <div style={{ fontSize: 13, color: 'var(--color-on-surface-variant)' }}>
              {cameraError ||
                l(
                  'Camera unavailable. Upload a QR image or paste the payload below.',
                  'Fotocamera non disponibile. Carica un’immagine QR o incolla il codice qui sotto.',
                )}
            </div>
          </div>
        )}

        <div className="flex-col gap-2">
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleImageFile(f);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            className="btn btn-tonal w-full"
            onClick={() => fileRef.current?.click()}
          >
            <Upload size={16} /> {l('Upload QR Image', 'Carica immagine QR')}
          </button>
          {uploadError && (
            <div style={{ color: 'var(--color-error)', fontSize: 12, fontWeight: 600 }}>{uploadError}</div>
          )}
        </div>

        <form onSubmit={submitManual} className="flex-col gap-2">
          <label className="field-label">
            {l('Or paste QR payload / invite code', 'Oppure incolla codice QR / invito')}
          </label>
          <div className="flex gap-2">
            <input
              type="text"
              className="input"
              value={manual}
              onChange={(e) => setManual(e.target.value)}
              placeholder={
                placeholder ??
                l(
                  'cryptionchat://verify?v=2&... or group invite code',
                  'cryptionchat://verify?v=2&... o codice invito gruppo',
                )
              }
            />
            <button type="submit" className="btn btn-primary" disabled={!manual.trim()}>
              {l('Submit', 'Conferma')}
            </button>
          </div>
        </form>
      </div>
    </Modal>
  );
};
