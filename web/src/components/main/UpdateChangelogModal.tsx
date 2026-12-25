import React from 'react';
import { RefreshCw, Sparkles } from 'lucide-react';
import type { UpdateInfo } from '../../types';
import { Modal } from '../common/Modal';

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
  const lines = updateInfo?.changelog ? parseChangelogLines(updateInfo.changelog) : [];

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={
        <span className="flex items-center gap-2">
          <Sparkles size={18} color={isBeta ? 'var(--cc-beta-accent)' : 'var(--cc-stable-accent)'} />
          What's New & Changelog
        </span>
      }
      subtitle={`Current: ${currentVersion}${updateInfo ? ` • Latest: ${updateInfo.versionName || `v${updateInfo.versionCode}`}` : ''}`}
      size="md"
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose}>Close</button>
          {onReloadUpdate && (
            <button type="button" className="btn btn-primary" onClick={onReloadUpdate}>
              <RefreshCw size={15} /> Reload PWA
            </button>
          )}
        </>
      }
    >
      <div className="flex-col gap-2">
        <div className="flex items-center gap-2" style={{ marginBottom: 6 }}>
          <span className="badge" style={{ background: isBeta ? 'rgba(255,152,0,0.16)' : 'rgba(0,112,235,0.16)', color: isBeta ? 'var(--cc-beta-text)' : 'var(--cc-stable-text)' }}>
            {isBeta ? 'Beta Channel' : 'Stable Channel'}
          </span>
          <span className="badge badge-verified">E2EE v2 Wire-Compatible</span>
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
              • Full X3DH + Double Ratchet (DR1) & Group Sender Keys (SK1) wire compatibility with Android.
            </div>
            <div style={{ fontSize: 13, color: 'var(--color-on-surface-variant)' }}>
              • CTR2 64KB chunked Encrypt-then-MAC attachments, encrypted IndexedDB vault, and offline outbox.
            </div>
            <div style={{ fontSize: 13, color: 'var(--color-on-surface-variant)' }}>
              • WebRTC E2EE voice calls, Pollinations AI images, Stickers ZIP, Panic Code & Stealth Camouflage.
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
};
