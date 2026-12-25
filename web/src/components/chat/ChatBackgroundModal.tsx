import React, { useRef, useState } from 'react';
import { Image as ImageIcon, Sparkles, Trash2 } from 'lucide-react';
import type { PredefinedBackground } from '../../types';
import { Modal } from '../common/Modal';
import { useI18n } from '../common/i18n';

export type BackgroundScope = 'chat' | 'global_home' | 'global_chat' | 'both';

interface ChatBackgroundModalProps {
  open: boolean;
  onClose: () => void;
  scopeDefault?: BackgroundScope;
  bgOpacity: number;
  onChangeOpacity: (val: number) => void;
  predefined: PredefinedBackground[];
  onPickPredefined: (bg: PredefinedBackground, scope: BackgroundScope) => void;
  onUploadFile: (file: File, scope: BackgroundScope) => void;
  onOpenAiGenerator: (scope: BackgroundScope) => void;
  onResetBackground: (scope: BackgroundScope) => void;
  isChatContext?: boolean;
}

export const ChatBackgroundModal: React.FC<ChatBackgroundModalProps> = ({
  open,
  onClose,
  scopeDefault = 'both',
  bgOpacity,
  onChangeOpacity,
  predefined,
  onPickPredefined,
  onUploadFile,
  onOpenAiGenerator,
  onResetBackground,
  isChatContext = false,
}) => {
  const [scope, setScope] = useState<BackgroundScope>(isChatContext ? 'chat' : scopeDefault);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const { t, l } = useI18n();

  return (
    <Modal open={open} onClose={onClose} title={t('bg_settings_title')} size="md">
      <div className="flex-col gap-4">
        {!isChatContext && (
          <div className="flex gap-2" style={{ flexWrap: 'wrap' }}>
            {([
              ['both', l('Home & Chat', 'Home e Chat')],
              ['global_home', l('Home Only', 'Solo Home')],
              ['global_chat', l('Chat Only', 'Solo Chat')],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`chip ${scope === key ? 'active' : ''}`}
                onClick={() => setScope(key)}
              >
                {label}
              </button>
            ))}
          </div>
        )}

        <button
          type="button"
          className="btn btn-tonal w-full"
          style={{ minHeight: 46 }}
          onClick={() => {
            onClose();
            onOpenAiGenerator(isChatContext ? 'chat' : scope);
          }}
        >
          <Sparkles size={17} /> {l('Generate Wallpaper with AI', 'Genera sfondo con AI')}
        </button>

        <div className="flex gap-2">
          <input
            ref={fileRef}
            type="file"
            accept="image/*,video/mp4,video/webm"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onUploadFile(f, isChatContext ? 'chat' : scope);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            className="btn btn-secondary"
            style={{ flex: 1 }}
            onClick={() => fileRef.current?.click()}
          >
            <ImageIcon size={16} /> {l('Upload Gallery', 'Carica dalla galleria')}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            onClick={() => onResetBackground(isChatContext ? 'chat' : scope)}
          >
            <Trash2 size={16} /> {l('Reset', 'Ripristina')}
          </button>
        </div>

        <div className="field-group">
          <div className="flex justify-between">
            <label className="field-label">{l('Background Opacity / Brightness', 'Opacità / Luminosità sfondo')}</label>
            <span className="mono" style={{ fontSize: 12 }}>{bgOpacity}%</span>
          </div>
          <input
            type="range"
            className="cc-range"
            min={0}
            max={100}
            value={bgOpacity}
            onChange={(e) => onChangeOpacity(Number(e.target.value))}
          />
        </div>

        {predefined.length > 0 && (
          <div className="flex-col gap-2">
            <div className="field-label">{l('Wallpaper Library', 'Libreria sfondi')}</div>
            <div className="bg-grid">
              {predefined.map((bg) => (
                <button
                  key={bg.id}
                  type="button"
                  className="bg-tile"
                  onClick={() => onPickPredefined(bg, isChatContext ? 'chat' : scope)}
                  title={bg.name || l('Wallpaper', 'Sfondo')}
                >
                  {bg.isLive ? (
                    <video src={bg.url} autoPlay loop muted playsInline />
                  ) : (
                    <img src={bg.url} alt={bg.name || l('Wallpaper', 'Sfondo')} loading="lazy" />
                  )}
                  {bg.isLive && (
                    <span className="badge-live" style={{ position: 'absolute', top: 6, right: 6 }}>
                      LIVE
                    </span>
                  )}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
};
