import React from 'react';
import { Megaphone, WifiLow, WifiOff } from 'lucide-react';
import type { BroadcastInfo, NetworkQuality, UpdateInfo } from '../../types';
import { useI18n } from '../common/i18n';
import { Modal } from '../common/Modal';

interface GlobalBannersProps {
  networkQuality: NetworkQuality;
  updateInfo?: UpdateInfo | null;
  isBeta?: boolean;
  onOpenChangelog?: () => void;
  broadcast?: BroadcastInfo | null;
  onDismissBroadcast?: () => void;
}

export const GlobalBanners: React.FC<GlobalBannersProps> = ({
  networkQuality,
  updateInfo,
  isBeta = false,
  onOpenChangelog,
  broadcast,
  onDismissBroadcast,
}) => {
  const { l } = useI18n();
  return (
    <>
      {networkQuality !== 'GOOD' && (
        <div
          className={`global-network-banner ${networkQuality === 'DISCONNECTED' ? 'disconnected' : 'poor'}`}
          role="status"
        >
          {networkQuality === 'DISCONNECTED' ? <WifiOff size={16} /> : <WifiLow size={16} />}
          <span>
            {networkQuality === 'DISCONNECTED'
              ? l('No connection — messages will queue offline', 'Nessuna connessione — i messaggi verranno messi in coda offline')
              : l('Weak connection — retrying in background', 'Connessione debole — nuovo tentativo in corso')}
          </span>
        </div>
      )}

      {networkQuality === 'GOOD' && updateInfo && (
        <div
          className={`global-update-pill ${isBeta ? 'beta' : ''}`}
          role="button"
          tabIndex={0}
          onClick={onOpenChangelog}
          onKeyDown={(e) => e.key === 'Enter' && onOpenChangelog?.()}
        >
          <div className="flex items-center justify-between gap-2">
            <span style={{ fontSize: 12, fontWeight: 700, color: isBeta ? 'var(--cc-beta-text)' : 'var(--cc-stable-text)' }}>
              {isBeta ? l('Beta Update', 'Aggiornamento Beta') : l('Update Available', 'Aggiornamento Disponibile')} {updateInfo.versionName || `v${updateInfo.versionCode}`}
            </span>
            <span style={{ fontSize: 11, color: 'var(--color-on-surface-variant)' }}>{l("What's new ›", 'Novità ›')}</span>
          </div>
          <div className="update-progress-track">
            <div className="update-progress-fill indeterminate" />
          </div>
        </div>
      )}

      <Modal
        open={!!broadcast && broadcast.isActive}
        onClose={() => onDismissBroadcast?.()}
        title={
          <span className="flex items-center gap-2">
            <Megaphone size={18} color="var(--color-primary)" />
            {broadcast?.messageTitle || l('Announcement', 'Annuncio')}
          </span>
        }
        size="sm"
        footer={
          <button type="button" className="btn btn-primary" onClick={() => onDismissBroadcast?.()}>
            {l('Got it', 'Ho capito')}
          </button>
        }
      >
        <p style={{ margin: 0, whiteSpace: 'pre-wrap', lineHeight: 1.55 }}>{broadcast?.messageText}</p>
      </Modal>
    </>
  );
};
