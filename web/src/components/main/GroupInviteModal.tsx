import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { Copy, RefreshCw } from 'lucide-react';
import { Modal } from '../common/Modal';
import { useI18n } from '../common/i18n';

interface GroupInviteModalProps {
  open: boolean;
  onClose: () => void;
  groupName: string;
  permanentCode: string | null;
  onCreateOneTimeInvite: () => Promise<string | null>;
  onCopy?: (text: string) => void;
}

export const GroupInviteModal: React.FC<GroupInviteModalProps> = ({
  open,
  onClose,
  groupName,
  permanentCode,
  onCreateOneTimeInvite,
  onCopy,
}) => {
  const { l } = useI18n();
  const [oneTimeCode, setOneTimeCode] = useState<string | null>(null);
  const [mode, setMode] = useState<'permanent' | 'onetime'>('permanent');
  const [qrUrl, setQrUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const activeCode = mode === 'onetime' ? oneTimeCode : permanentCode;
  const shareLink = activeCode
    ? `https://your-server.example.com/CryptionChat/join.php?code=${activeCode}`
    : '';

  useEffect(() => {
    if (!open || !shareLink) {
      setQrUrl(null);
      return;
    }
    QRCode.toDataURL(shareLink, { width: 210, margin: 2 }).then(setQrUrl).catch(() => setQrUrl(null));
  }, [open, shareLink]);

  const copyText = (val: string) => {
    void navigator.clipboard?.writeText(val);
    onCopy?.(val);
  };

  const generateOneTime = async () => {
    setBusy(true);
    try {
      const code = await onCreateOneTimeInvite();
      if (code) {
        setOneTimeCode(code);
        setMode('onetime');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title={l(`Invite to ${groupName}`, `Invita in ${groupName}`)} size="sm">
      <div className="flex-col items-center gap-4" style={{ textAlign: 'center' }}>
        <div className="flex gap-2">
          <button
            type="button"
            className={`chip ${mode === 'permanent' ? 'active' : ''}`}
            onClick={() => setMode('permanent')}
            disabled={!permanentCode}
          >
            {l('Permanent Code', 'Codice Permanente')}
          </button>
          <button
            type="button"
            className={`chip ${mode === 'onetime' ? 'active' : ''}`}
            onClick={() => (oneTimeCode ? setMode('onetime') : void generateOneTime())}
          >
            {l('One-Time (24h)', 'Monouso (24h)')}
          </button>
        </div>

        {qrUrl && (
          <div style={{ padding: 12, borderRadius: 16, background: '#FFFFFF', display: 'inline-flex' }}>
            <img src={qrUrl} alt={l('Invite QR', 'QR invito')} style={{ width: 184, height: 184 }} />
          </div>
        )}

        {activeCode ? (
          <div className="w-full flex-col gap-2">
            <div className="section-card flex items-center justify-between gap-2" style={{ marginBottom: 0 }}>
              <span className="mono truncate" style={{ fontSize: 16, fontWeight: 700 }}>{activeCode}</span>
              <button type="button" className="btn btn-tonal btn-sm" onClick={() => copyText(activeCode)}>
                <Copy size={14} /> {l('Code', 'Codice')}
              </button>
            </div>
            <button type="button" className="btn btn-outlined w-full" onClick={() => copyText(shareLink)}>
              <Copy size={15} /> {l('Copy Invite Link', 'Copia link invito')}
            </button>
          </div>
        ) : (
          <div style={{ fontSize: 13, color: 'var(--color-on-surface-variant)' }}>
            {l(
              'Admin permissions required to view or generate invite codes.',
              'Servono permessi admin per vedere o generare codici invito.',
            )}
          </div>
        )}

        <button type="button" className="btn btn-primary w-full" onClick={() => void generateOneTime()} disabled={busy}>
          <RefreshCw size={15} className={busy ? 'spin' : undefined} /> {l('Generate New 24h Invite', 'Genera nuovo invito 24h')}
        </button>
      </div>
    </Modal>
  );
};
