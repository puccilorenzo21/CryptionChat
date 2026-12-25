import React, { useMemo, useRef, useState } from 'react';
import { Download, Star, Trash2, Upload } from 'lucide-react';
import type { StickerItem, StickerSortMode } from '../../types';
import { Modal } from '../common/Modal';
import { useI18n } from '../common/i18n';

interface StickerModalProps {
  open: boolean;
  onClose: () => void;
  stickers: StickerItem[];
  stickerUrls: Record<string, string>;
  onSendSticker: (sticker: StickerItem) => void;
  onToggleFavorite: (id: string) => void;
  onDeleteSticker: (id: string) => void;
  onDeleteAll: () => void;
  onImportFiles: (files: File[]) => void;
  onExportZip: () => void;
}

export const StickerModal: React.FC<StickerModalProps> = ({
  open,
  onClose,
  stickers,
  stickerUrls,
  onSendSticker,
  onToggleFavorite,
  onDeleteSticker,
  onDeleteAll,
  onImportFiles,
  onExportZip,
}) => {
  const [tab, setTab] = useState<'all' | 'favorites' | 'recent'>('all');
  const [sort, setSort] = useState<StickerSortMode>('newest');
  const [preview, setPreview] = useState<StickerItem | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const { t, l } = useI18n();

  const visible = useMemo(() => {
    let list = [...stickers];
    if (tab === 'favorites') list = list.filter((s) => s.isFavorite);
    if (tab === 'recent') list = list.filter((s) => s.lastUsedAt !== null);

    list.sort((a, b) => {
      if (tab === 'recent') return (b.lastUsedAt || 0) - (a.lastUsedAt || 0);
      if (sort === 'newest') return b.addedAt - a.addedAt;
      if (sort === 'oldest') return a.addedAt - b.addedAt;
      if (sort === 'az') return a.name.localeCompare(b.name);
      return b.name.localeCompare(a.name);
    });
    return list;
  }, [stickers, tab, sort]);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={l('Stickers', 'Sticker')}
      size="md"
      headerActions={
        <>
          <input
            ref={fileRef}
            type="file"
            accept=".zip,image/webp,image/png,image/gif"
            multiple
            hidden
            onChange={(e) => {
              const files = Array.from(e.target.files || []);
              if (files.length) onImportFiles(files);
              e.target.value = '';
            }}
          />
          <button type="button" className="icon-btn" onClick={() => fileRef.current?.click()} title={l('Import ZIP / WebP / PNG', 'Importa ZIP / WebP / PNG')}>
            <Upload size={17} />
          </button>
          <button type="button" className="icon-btn" onClick={onExportZip} title={l('Export ZIP', 'Esporta ZIP')} disabled={stickers.length === 0}>
            <Download size={17} />
          </button>
          <button type="button" className="icon-btn icon-btn-danger" onClick={onDeleteAll} title={l('Delete All', 'Elimina tutti')} disabled={stickers.length === 0}>
            <Trash2 size={17} />
          </button>
        </>
      }
    >
      <div
        className="flex-col gap-3"
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          const files = Array.from(e.dataTransfer.files || []);
          if (files.length) onImportFiles(files);
        }}
      >
        <div className="flex items-center justify-between gap-2" style={{ flexWrap: 'wrap' }}>
          <div className="flex gap-1">
            <button type="button" className={`chip ${tab === 'all' ? 'active' : ''}`} onClick={() => setTab('all')}>{t('stickers_tab_all')}</button>
            <button type="button" className={`chip ${tab === 'favorites' ? 'active' : ''}`} onClick={() => setTab('favorites')}>{t('stickers_tab_favorites')}</button>
            <button type="button" className={`chip ${tab === 'recent' ? 'active' : ''}`} onClick={() => setTab('recent')}>{t('stickers_tab_recent')}</button>
          </div>
          <select className="select" style={{ width: 'auto', padding: '5px 10px', fontSize: 12 }} value={sort} onChange={(e) => setSort(e.target.value as StickerSortMode)}>
            <option value="newest">{l('Newest', 'Più recenti')}</option>
            <option value="oldest">{l('Oldest', 'Meno recenti')}</option>
            <option value="az">A–Z</option>
            <option value="za">Z–A</option>
          </select>
        </div>

        {visible.length === 0 ? (
          <div className="section-card flex-col items-center gap-2" style={{ textAlign: 'center', marginBottom: 0 }}>
            <div style={{ fontWeight: 600 }}>{l('No stickers here yet', 'Nessuno sticker qui')}</div>
            <div style={{ fontSize: 12, color: 'var(--color-on-surface-variant)' }}>
              {l(
                'Drag & drop `.zip` packs or `.webp`/`.png` stickers, or click Import above.',
                'Trascina pacchetti `.zip` o sticker `.webp`/`.png`, oppure premi Importa qui sopra.',
              )}
            </div>
          </div>
        ) : (
          <div className="sticker-grid">
            {visible.map((s) => (
              <button
                key={s.id}
                type="button"
                className="sticker-tile"
                onClick={() => {
                  onSendSticker(s);
                  onClose();
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setPreview(s);
                }}
                title={l(`${s.name} (Right-click for options)`, `${s.name} (Tasto destro per opzioni)`)}
              >
                {stickerUrls[s.id] ? (
                  <img src={stickerUrls[s.id]} alt={s.name} />
                ) : (
                  <span style={{ fontSize: 10 }}>{s.name}</span>
                )}
                {s.isFavorite && (
                  <Star size={12} fill="#FFC107" color="#FFC107" style={{ position: 'absolute', top: 4, right: 4 }} />
                )}
              </button>
            ))}
          </div>
        )}

        {preview && (
          <div className="section-card flex items-center justify-between gap-2" style={{ marginBottom: 0 }}>
            <span className="truncate" style={{ fontSize: 13, fontWeight: 600 }}>{preview.name}</span>
            <div className="flex gap-2">
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => onToggleFavorite(preview.id)}>
                <Star size={13} /> {preview.isFavorite ? l('Unfavorite', 'Rimuovi') : l('Favorite', 'Preferito')}
              </button>
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={() => {
                  onDeleteSticker(preview.id);
                  setPreview(null);
                }}
              >
                <Trash2 size={13} /> {l('Delete', 'Elimina')}
              </button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
};
