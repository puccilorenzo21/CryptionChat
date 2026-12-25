import React, { useEffect, useState } from 'react';
import { Download, ExternalLink, File as FileIcon, Flame, X, ZoomIn, ZoomOut } from 'lucide-react';
import { AudioPlayer } from './AudioPlayer';
import { formatBytes } from '../common/format';
import { useI18n } from '../common/i18n';
import { sanitizeFileName } from '../../api/uploads';

interface MediaViewerModalProps {
  open: boolean;
  onClose: () => void;
  url: string | null;
  type: 'image' | 'video' | 'audio' | 'text' | 'file';
  name?: string;
  fileSize?: number | null;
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
  fileSize = null,
  textContent,
  isViewOnce = false,
  viewerWatermark = 'PRIVATE',
}) => {
  const [zoom, setZoom] = useState(1);
  const [blurred, setBlurred] = useState(false);
  const { t, l } = useI18n();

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

  const safeHref = url && (url.startsWith('blob:') || url.startsWith('https://')) ? url : null;

  const handleDownload = (allowViewOnceFile = false) => {
    if (!safeHref) return;
    if (isViewOnce && !allowViewOnceFile) return;
    const a = document.createElement('a');
    a.href = safeHref;
    a.download = sanitizeFileName(name, 'download');
    a.rel = 'noopener noreferrer';
    a.click();
  };

  const handleOpenInTab = () => {
    if (!safeHref) return;
    window.open(safeHref, '_blank', 'noopener,noreferrer');
  };

  return (
    <div className="viewer-overlay" role="dialog" aria-modal="true">
      <div
        className="flex items-center justify-between"
        style={{ padding: '12px 16px', background: 'rgba(0,0,0,0.65)', zIndex: 2 }}
      >
        <div className="flex items-center gap-2 truncate">
          {isViewOnce && (
            <span className="badge badge-danger">
              <Flame size={12} /> {l('View Once', 'Visualizzazione unica')}
            </span>
          )}
          <span className="truncate" style={{ fontWeight: 600 }}>
            {name || (isViewOnce ? l('Ephemeral Content', 'Contenuto effimero') : l('Media Viewer', 'Visualizzatore media'))}
          </span>
        </div>
        <div className="flex items-center gap-1">
          {type === 'image' && (
            <>
              <button
                type="button"
                className="icon-btn"
                style={{ color: '#fff' }}
                onClick={() => setZoom((z) => Math.max(0.5, z - 0.3))}
                aria-label={l('Zoom out', 'Riduci')}
              >
                <ZoomOut size={18} />
              </button>
              <button
                type="button"
                className="icon-btn"
                style={{ color: '#fff' }}
                onClick={() => setZoom((z) => Math.min(4, z + 0.3))}
                aria-label={l('Zoom in', 'Ingrandisci')}
              >
                <ZoomIn size={18} />
              </button>
            </>
          )}
          {!isViewOnce && safeHref && (
            <button
              type="button"
              className="icon-btn"
              style={{ color: '#fff' }}
              onClick={() => handleDownload(false)}
              title={l('Download', 'Scarica')}
            >
              <Download size={18} />
            </button>
          )}
          <button type="button" className="icon-btn" style={{ color: '#fff' }} onClick={onClose} aria-label={l('Close', 'Chiudi')}>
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

        {type === 'image' && safeHref && (
          <img
            src={safeHref}
            alt={name || l('Image', 'Immagine')}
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
        {type === 'video' && safeHref && (
          <video
            src={safeHref}
            controls
            autoPlay
            controlsList={isViewOnce ? 'nodownload' : undefined}
            style={{ maxWidth: '100%', maxHeight: '100%', borderRadius: 10 }}
          />
        )}
        {type === 'audio' && safeHref && (
          <div style={{ width: '100%', maxWidth: 420, padding: 20, borderRadius: 20, background: 'var(--color-surface-container)', color: 'var(--color-on-surface)' }}>
            <AudioPlayer src={safeHref} title={name} />
          </div>
        )}
        {type === 'file' && (
          <div
            className="flex-col items-center gap-4"
            style={{
              maxWidth: 420,
              width: '100%',
              padding: 28,
              borderRadius: 22,
              background: 'var(--color-surface-container)',
              color: 'var(--color-on-surface)',
              textAlign: 'center',
              zIndex: 1,
            }}
          >
            <div
              style={{
                width: 68,
                height: 68,
                borderRadius: 20,
                background: 'var(--color-primary-container)',
                color: 'var(--color-on-primary-container)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <FileIcon size={34} />
            </div>
            <div className="flex-col gap-1" style={{ width: '100%' }}>
              <div className="truncate" style={{ fontSize: 16, fontWeight: 700 }}>
                {name || l('Encrypted file', 'File cifrato')}
              </div>
              {fileSize !== null && fileSize > 0 && (
                <div className="mono" style={{ fontSize: 12.5, color: 'var(--color-on-surface-variant)' }}>
                  {formatBytes(fileSize)}
                </div>
              )}
            </div>
            {safeHref && (
              <div className="flex gap-2 w-full">
                <button
                  type="button"
                  className="btn btn-tonal"
                  style={{ flex: 1 }}
                  onClick={handleOpenInTab}
                >
                  <ExternalLink size={16} /> {l('Open', 'Apri')}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ flex: 1 }}
                  onClick={() => handleDownload(true)}
                >
                  <Download size={16} /> {l('Download', 'Scarica')}
                </button>
              </div>
            )}
            {isViewOnce && (
              <div style={{ fontSize: 11.5, color: 'var(--color-error)' }}>
                {l(
                  'Opening or closing destroys the ephemeral key reference in chat.',
                  'Chiudendo questo pannello il file effimero verrà segnato come aperto e rimosso dalla chat.',
                )}
              </div>
            )}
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
            {l(
              'Screenshots are deterred via focus blur & watermark. Content will be destroyed on close.',
              'Gli screenshot sono scoraggiati con sfocatura e watermark. Il contenuto sarà distrutto alla chiusura.',
            )}
          </div>
          <button type="button" className="btn btn-danger-solid" style={{ minWidth: 220 }} onClick={onClose}>
            {t('action_close_and_destroy')}
          </button>
        </div>
      )}
    </div>
  );
};
