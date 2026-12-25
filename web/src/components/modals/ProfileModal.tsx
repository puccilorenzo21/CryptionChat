import React, { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { Camera, Copy, LogOut, Sparkles, Trash2 } from 'lucide-react';
import { Avatar } from '../common/Avatar';
import { useI18n } from '../common/i18n';
import { Modal } from '../common/Modal';
import { loadUserBio, saveUserBio } from '../../storage/indexedDb';

interface ProfileModalProps {
  open: boolean;
  onClose: () => void;
  userId: number;
  username: string;
  email?: string | null;
  avatarUrl: string | null;
  myFingerprintHex?: string | null;
  uploadProgress?: number | null;
  deviceNum?: number;
  isPrimary?: boolean;
  onUploadAvatar: (file: File) => void;
  onRemoveAvatar: () => void;
  onOpenAiAvatar: () => void;
  onChangeUsername: (newUsername: string, currentPassword: string) => Promise<{ ok: boolean; error?: string }>;
  onLogout: () => void;
  onCopy?: (text: string) => void;
}

export const ProfileModal: React.FC<ProfileModalProps> = ({
  open,
  onClose,
  userId,
  username,
  email,
  avatarUrl,
  myFingerprintHex,
  uploadProgress = null,
  deviceNum,
  isPrimary,
  onUploadAvatar,
  onRemoveAvatar,
  onOpenAiAvatar,
  onChangeUsername,
  onLogout,
  onCopy,
}) => {
  const [newUsername, setNewUsername] = useState(username);
  const [password, setPassword] = useState('');
  const [bioDraft, setBioDraft] = useState('');
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const { t, l } = useI18n();

  useEffect(() => {
    setNewUsername(username);
  }, [username, open]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    void (async () => {
      try {
        const legacyBio = localStorage.getItem('cc_local_bio');
        if (legacyBio !== null) {
          localStorage.removeItem('cc_local_bio');
          if (legacyBio) await saveUserBio(legacyBio);
        }
      } catch {
        // Ignore storage errors
      }
      const saved = await loadUserBio().catch(() => '');
      if (active) setBioDraft(saved);
    })();
    return () => {
      active = false;
    };
  }, [open, userId]);

  useEffect(() => {
    if (!open || !myFingerprintHex) {
      setQrDataUrl(null);
      return;
    }
    const payload = `cryptionchat://verify?v=2&uid=${userId}&fp=${myFingerprintHex}`;
    QRCode.toDataURL(payload, { width: 196, margin: 2 }).then(setQrDataUrl).catch(() => setQrDataUrl(null));
  }, [open, userId, myFingerprintHex]);

  const submitUsername = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg(null);
    if (newUsername.trim().length < 3) {
      setMsg({ kind: 'err', text: l('Username must be at least 3 characters.', 'L’username deve avere almeno 3 caratteri.') });
      return;
    }
    const res = await onChangeUsername(newUsername.trim(), password);
    if (res.ok) {
      setMsg({ kind: 'ok', text: l('Username updated!', 'Username aggiornato!') });
      setPassword('');
    } else {
      setMsg({ kind: 'err', text: res.error || l('Update failed', 'Aggiornamento fallito') });
    }
  };

  return (
    <Modal open={open} onClose={onClose} title={t('title_my_profile')} size="md">
      <div className="flex-col gap-4">
        <div className="flex-col items-center gap-2" style={{ textAlign: 'center' }}>
          <Avatar name={username} url={avatarUrl} size={96} uploadProgress={uploadProgress} />
          <div style={{ fontSize: 18, fontWeight: 700 }}>{username}</div>
          {email && <div style={{ fontSize: 12, color: 'var(--color-on-surface-variant)' }}>{email}</div>}
          {deviceNum !== undefined && (
            <span className="badge badge-verified">
              {l('Device', 'Dispositivo')} #{deviceNum} {isPrimary ? `(${l('Primary', 'Principale')})` : `(${l('Linked', 'Collegato')})`}
            </span>
          )}
          <div className="flex gap-2" style={{ marginTop: 4 }}>
            <input
              ref={fileRef}
              type="file"
              accept="image/jpeg,image/png,image/gif"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) onUploadAvatar(f);
                e.target.value = '';
              }}
            />
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => fileRef.current?.click()}>
              <Camera size={14} /> {l('Upload', 'Carica')}
            </button>
            <button type="button" className="btn btn-tonal btn-sm" onClick={() => { onClose(); onOpenAiAvatar(); }}>
              <Sparkles size={14} /> {l('AI Avatar', 'Avatar AI')}
            </button>
            <button type="button" className="btn btn-danger btn-sm" onClick={onRemoveAvatar} title={l('Remove avatar', 'Rimuovi foto')}>
              <Trash2 size={14} />
            </button>
          </div>
        </div>

        <div className="section-card flex-col gap-2" style={{ marginBottom: 0 }}>
          <label className="field-label">{l('Local Note / Bio (stored encrypted on this device)', 'Nota locale / Bio (salvata cifrata su questo dispositivo)')}</label>
          <input
            type="text"
            className="input"
            value={bioDraft}
            onChange={(e) => {
              const nextBio = e.target.value;
              setBioDraft(nextBio);
              void saveUserBio(nextBio).catch(() => undefined);
            }}
            placeholder={l('Optional personal note...', 'Nota personale opzionale...')}
          />
        </div>

        <form onSubmit={submitUsername} className="section-card flex-col gap-2" style={{ marginBottom: 0 }}>
          <div className="field-label">{l('Change Username', 'Cambia Username')}</div>
          <input
            type="text"
            className="input"
            value={newUsername}
            onChange={(e) => setNewUsername(e.target.value)}
            placeholder={l('New username', 'Nuovo username')}
            required
          />
          <input
            type="password"
            className="input"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={l('Current password to confirm', 'Password attuale per confermare')}
            required
          />
          {msg && (
            <div style={{ fontSize: 12, fontWeight: 600, color: msg.kind === 'ok' ? 'var(--cc-verified)' : 'var(--color-error)' }}>
              {msg.text}
            </div>
          )}
          <button type="submit" className="btn btn-primary btn-sm">{l('Update Username', 'Aggiorna Username')}</button>
        </form>

        {myFingerprintHex && (
          <div className="section-card flex-col items-center gap-3" style={{ textAlign: 'center', marginBottom: 0 }}>
            <div className="field-label">{l('My Identity Verification QR (E2EE v2)', 'Il mio QR di verifica identità (E2EE v2)')}</div>
            {qrDataUrl && (
              <div style={{ padding: 10, borderRadius: 14, background: '#fff', display: 'inline-flex' }}>
                <img src={qrDataUrl} alt={l('My Verification QR', 'Il mio QR di verifica')} style={{ width: 168, height: 168 }} />
              </div>
            )}
            <div className="mono" style={{ fontSize: 11.5, wordBreak: 'break-all', opacity: 0.85 }}>
              {myFingerprintHex}
            </div>
            <button
              type="button"
              className="btn btn-outlined btn-sm"
              onClick={() => {
                void navigator.clipboard?.writeText(myFingerprintHex);
                onCopy?.(myFingerprintHex);
              }}
            >
              <Copy size={13} /> {l('Copy Fingerprint', 'Copia Impronta')}
            </button>
          </div>
        )}

        <button type="button" className="btn btn-danger w-full" onClick={onLogout}>
          <LogOut size={16} /> {t('action_logout')}
        </button>
      </div>
    </Modal>
  );
};
