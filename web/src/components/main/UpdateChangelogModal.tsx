import React from 'react';
import { RefreshCw, Sparkles } from 'lucide-react';
import type { UpdateInfo } from '../../types';
import { Modal } from '../common/Modal';
import { useI18n } from '../common/i18n';

interface UpdateChangelogModalProps {
  open: boolean;
  onClose: () => void;
  updateInfo: UpdateInfo | null;
  currentVersion: string;
  isBeta?: boolean;
  onReloadUpdate?: () => void;
}

/** Strip unsafe HTML tags/attributes while rendering changelog safely as plain structured lines. */
function parseChangelogLines(raw: string): string[] {
  const cleaned = raw
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '');
  return cleaned
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

export const UpdateChangelogModal: React.FC<UpdateChangelogModalProps> = ({
  open,
  onClose,
  updateInfo,
  currentVersion,
  isBeta = false,
  onReloadUpdate,
}) => {
  const { l } = useI18n();
  const lines = updateInfo?.changelog ? parseChangelogLines(updateInfo.changelog) : [];

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={
        <span className="flex items-center gap-2">
          <Sparkles size={18} color={isBeta ? 'var(--cc-beta-accent)' : 'var(--cc-stable-accent)'} />
          {l("What's New & Changelog", 'Novità e Changelog')}
        </span>
      }
      subtitle={`${l('Current', 'Attuale')}: ${currentVersion}${updateInfo ? ` • ${l('Latest', 'Ultima')}: ${updateInfo.versionName || `v${updateInfo.versionCode}`}` : ''}`}
      size="md"
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose}>{l('Close', 'Chiudi')}</button>
          {onReloadUpdate && (
            <button type="button" className="btn btn-primary" onClick={onReloadUpdate}>
              <RefreshCw size={15} /> {l('Reload / Update PWA', 'Ricarica / Aggiorna PWA')}
            </button>
          )}
        </>
      }
    >
      <div className="flex-col gap-2">
        <div className="flex items-center gap-2" style={{ marginBottom: 6, flexWrap: 'wrap' }}>
          <span className="badge" style={{ background: isBeta ? 'rgba(255,152,0,0.16)' : 'rgba(0,112,235,0.16)', color: isBeta ? 'var(--cc-beta-text)' : 'var(--cc-stable-text)' }}>
            {isBeta ? l('Beta Channel', 'Canale Beta') : l('Stable Channel', 'Canale Stabile')}
          </span>
          <span className="badge badge-verified">{l('E2EE v2 Multi-Device', 'E2EE v2 Multi-Dispositivo')}</span>
        </div>

        {lines.length > 0 ? (
          <div className="section-card flex-col gap-2" style={{ marginBottom: 0 }}>
            {lines.map((line, i) => (
              <div key={i} style={{ fontSize: 13.5, lineHeight: 1.5 }}>{line}</div>
            ))}
          </div>
        ) : (
          <div className="section-card flex-col gap-2" style={{ marginBottom: 0 }}>
            <div style={{ fontWeight: 700 }}>CryptionChat Web {currentVersion}</div>
            <div style={{ fontSize: 13, color: 'var(--color-on-surface-variant)' }}>
              • {l(
                'Simultaneous multi-device support (Android + Web) with QR Device Linking & CC-DEV-CERT-v1 certification.',
                'Supporto multi-dispositivo simultaneo (Android + Web) con collegamento QR e certificazione CC-DEV-CERT-v1.',
              )}
            </div>
            <div style={{ fontSize: 13, color: 'var(--color-on-surface-variant)' }}>
              • {l(
                'Full X3DH + Double Ratchet (DR1) fan-out, Group Sender Keys (SK1/SK2), and CTR2 64KB Encrypt-then-MAC attachments.',
                'Fan-out completo X3DH + Double Ratchet (DR1), Sender Keys gruppo (SK1/SK2) e allegati CTR2 64KB Encrypt-then-MAC.',
              )}
            </div>
            <div style={{ fontSize: 13, color: 'var(--color-on-surface-variant)' }}>
              • {l(
                'WebRTC E2EE voice calls, Desktop notifications, Voice transcription, Pollinations AI, Stickers ZIP & Panic triggers.',
                'Chiamate vocali E2EE WebRTC, notifiche desktop, trascrizione vocale, immagini AI Pollinations, sticker ZIP e trigger Panic.',
              )}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
};
