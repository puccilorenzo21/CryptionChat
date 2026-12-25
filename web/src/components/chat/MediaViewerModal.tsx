import React, { useEffect, useState } from 'react';
import { Download, Flame, X, ZoomIn, ZoomOut } from 'lucide-react';
import { AudioPlayer } from './AudioPlayer';
import { useI18n } from '../common/i18n';
import { sanitizeFileName } from '../../api/uploads';

interface MediaViewerModalProps {
  open: boolean;
  onClose: () => void;
  url: string | null;
  type: 'image' | 'video' | 'audio' | 'text' | 'file';
  name?: string;
  textContent?: string | null;
  isViewOnce?: boolean;
  viewerWatermark?: string;
}

export const MediaViewerModal: React.FC<MediaViewerModalProps> = ({
  open,
  onClose,
  url,
  type,
  name,
  textContent,
  isViewOnce = false,
  viewerWatermark = 'PRIVATE',
}) => {
  const [zoom, setZoom] = useState(1);
  const [blurred, setBlurred] = useState(false);
  const { t } = useI18n();

  useEffect(() => {
    if (!open) {
      setZoom(1);
      setBlurred(false);
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const onBlur = () => {
      if (isViewOnce) setBlurred(true);
    };
    const onFocus = () => setBlurred(false);

    window.addEventListener('keydown', onKey);
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
    };
  }, [open, isViewOnce, onClose]);

  if (!open) return null;

  const handleDownload = () => {
    if (!url || isViewOnce) return;
    if (!url.startsWith('blob:') && !url.startsWith('https://')) return;
    const a = document.createElement('a');
    a.href = url;
    a.download = sanitizeFileName(name, 'download');
    a.rel = 'noopener noreferrer';
    a.click();
  };

  return (
    <div className="viewer-overlay" role="dialog" aria-modal="true">
      <div
        className="flex items-center justify-between"
        style={{ padding: '12px 16px', background: 'rgba(0,0,0,0.65)', zIndex: 2 }}
      >
        <div className="flex items-center gap-2 truncate">
          {isViewOnce && <span className="badge badge-danger"><Flame size={12} /> View Once</span>}
          <span className="truncate" style={{ fontWeight: 600 }}>{name || (isViewOnce ? 'Ephemeral Content' : 'Media Viewer')}</span>
        </div>
        <div className="flex items-center gap-1">
          {type === 'image' && (
            <>
              <button type="button" className="icon-btn" style={{ color: '#fff' }} onClick={() => setZoom((z) => Math.max(0.5, z - 0.3))}>
                <ZoomOut size={18} />
              </button>
              <button type="button" className="icon-btn" style={{ color: '#fff' }} onClick={() => setZoom((z) => Math.min(4, z + 0.3))}>
                <ZoomIn size={18} />
              </button>
            </>
          )}
          {!isViewOnce && url && (
            <button type="button" className="icon-btn" style={{ color: '#fff' }} onClick={handleDownload} title="Download">
              <Download size={18} />
            </button>
          )}
          <button type="button" className="icon-btn" style={{ color: '#fff' }} onClick={onClose} aria-label="Close">
            <X size={20} />
          </button>
        </div>
      </div>

      <div
        className="flex items-center justify-center"
        style={{
          position: 'relative',
          flex: 1,
          minHeight: 0,
          overflow: 'auto',
          padding: 20,
          filter: blurred ? 'blur(26px)' : undefined,
          userSelect: isViewOnce ? 'none' : undefined,
        }}
        onContextMenu={(e) => isViewOnce && e.preventDefault()}
        onWheel={(e) => {
          if (type === 'image') {
            setZoom((z) => Math.max(0.5, Math.min(4, z - e.deltaY * 0.001)));
          }
        }}
      >
        {isViewOnce && (
          <div className="viewer-watermark">
            {Array.from({ length: 9 }).map((_, i) => (
              <span key={i}>{viewerWatermark}</span>
            ))}
          </div>
        )}

        {type === 'image' && url && (
          <img
            src={url}
            alt={name || 'Image'}
            draggable={!isViewOnce}
            style={{
              maxWidth: '100%',
              maxHeight: '100%',
              objectFit: 'contain',
              transform: `scale(${zoom})`,
              transition: 'transform 120ms ease',
              borderRadius: 10,
            }}
          />
        )}
        {type === 'video' && url && (
          <video
            src={url}
            controls
            autoPlay
            controlsList={isViewOnce ? 'nodownload' : undefined}
            style={{ maxWidth: '100%', maxHeight: '100%', borderRadius: 10 }}
          />
        )}
        {type === 'audio' && url && (
          <div style={{ width: '100%', maxWidth: 420, padding: 20, borderRadius: 20, background: 'var(--color-surface-container)', color: 'var(--color-on-surface)' }}>
            <AudioPlayer src={url} />
          </div>
        )}
        {type === 'text' && (
          <div
            style={{
              maxWidth: 520,
              width: '100%',
              padding: 24,
              borderRadius: 20,
              background: 'var(--color-surface-container)',
              color: 'var(--color-on-surface)',
              fontSize: 17,
              lineHeight: 1.55,
              whiteSpace: 'pre-wrap',
            }}
          >
            {textContent || ''}
          </div>
        )}
      </div>

      {isViewOnce && (
        <div style={{ padding: 16, background: 'rgba(0,0,0,0.85)', textAlign: 'center', zIndex: 2 }}>
          <div style={{ fontSize: 12, color: '#FFB4AB', marginBottom: 10 }}>
            Screenshots are deterred via focus blur & watermark. Content will be destroyed on close.
          </div>
          <button type="button" className="btn btn-danger-solid" style={{ minWidth: 220 }} onClick={onClose}>
            {t('action_close_and_destroy')}
          </button>
        </div>
      )}
    </div>
  );
};
