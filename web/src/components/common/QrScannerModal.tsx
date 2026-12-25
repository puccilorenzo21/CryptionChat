import React, { useEffect, useRef, useState } from 'react';
import { QrCode } from 'lucide-react';
import { Modal } from './Modal';

interface QrScannerModalProps {
  open: boolean;
  onClose: () => void;
  onScan: (payload: string) => void;
  title?: string;
  placeholder?: string;
}

interface BarcodeDetectorLike {
  detect(source: HTMLVideoElement): Promise<Array<{ rawValue: string }>>;
}

export const QrScannerModal: React.FC<QrScannerModalProps> = ({
  open,
  onClose,
  onScan,
  title = 'Scan QR Code',
  placeholder = 'cryptionchat://verify?v=2&... or group invite code / link',
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [manual, setManual] = useState('');
  const [cameraSupported, setCameraSupported] = useState(true);
  const [cameraError, setCameraError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    let timer = 0;
    setCameraError(null);

    const DetectorCtor = (window as unknown as { BarcodeDetector?: new (opts?: { formats: string[] }) => BarcodeDetectorLike }).BarcodeDetector;
    if (!DetectorCtor || !navigator.mediaDevices?.getUserMedia) {
      setCameraSupported(false);
      return;
    }

    const detector = new DetectorCtor({ formats: ['qr_code'] });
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
            if (videoRef.current.readyState >= 2) {
              const found = await detector.detect(videoRef.current);
              if (found.length > 0 && found[0].rawValue) {
                onScan(found[0].rawValue);
                onClose();
                return;
              }
            }
          } catch {
            // keep scanning
          }
          timer = window.setTimeout(loop, 350);
        };
        timer = window.setTimeout(loop, 400);
      })
      .catch((err) => {
        if (active) setCameraError(err instanceof Error ? err.message : 'Camera unavailable');
      });

    return () => {
      active = false;
      window.clearTimeout(timer);
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    };
  }, [open, onScan, onClose]);

  const submitManual = (e: React.FormEvent) => {
    e.preventDefault();
    const val = manual.trim();
    if (!val) return;
    onScan(val);
    setManual('');
    onClose();
  };

  return (
    <Modal open={open} onClose={onClose} title={title} size="md">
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
              {cameraError || 'Live QR scanning requires BarcodeDetector support. Paste the QR payload or invite link below.'}
            </div>
          </div>
        )}

        <form onSubmit={submitManual} className="flex-col gap-2">
          <label className="field-label">Or paste QR payload / invite code</label>
          <div className="flex gap-2">
            <input
              type="text"
              className="input"
              value={manual}
              onChange={(e) => setManual(e.target.value)}
              placeholder={placeholder}
            />
            <button type="submit" className="btn btn-primary" disabled={!manual.trim()}>
              Submit
            </button>
          </div>
        </form>
      </div>
    </Modal>
  );
};
