import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { Copy, Globe, QrCode, RefreshCw, ShieldAlert, ShieldCheck, Smartphone } from 'lucide-react';
import type { SafetyVerificationInfo } from '../../types';
import { Modal } from '../common/Modal';
import { useI18n } from '../common/i18n';

export interface PeerDeviceBadge {
  deviceNum: number;
  platform: string;
  isPrimary?: boolean;
  certified?: boolean;
  trustState?: string;
}

interface SafetyVerificationModalProps {
  open: boolean;
  onClose: () => void;
  contactName: string;
  info: SafetyVerificationInfo | null;
  peerDevices?: PeerDeviceBadge[];
  onMarkVerified: () => void;
  onAcceptKeyChange: () => void;
  onRotateChatKeys: () => void;
  onVerifyQrPayload: (rawPayload: string) => Promise<{ ok: boolean; message: string }> | { ok: boolean; message: string };
  onOpenScanner: () => void;
  onCopy?: (text: string) => void;
}

export const SafetyVerificationModal: React.FC<SafetyVerificationModalProps> = ({
  open,
  onClose,
  contactName,
  info,
  peerDevices = [],
  onMarkVerified,
  onAcceptKeyChange,
  onRotateChatKeys,
  onVerifyQrPayload,
  onOpenScanner,
  onCopy,
}) => {
  const [qrUrl, setQrUrl] = useState<string | null>(null);
  const [pasteVal, setPasteVal] = useState('');
  const [scanResult, setScanResult] = useState<{ ok: boolean; message: string } | null>(null);
  const { t, l } = useI18n();

  useEffect(() => {
    if (!open || !info?.qrUri) {
      setQrUrl(null);
      return;
    }
    QRCode.toDataURL(info.qrUri, { width: 200, margin: 2 }).then(setQrUrl).catch(() => setQrUrl(null));
  }, [open, info?.qrUri]);

  useEffect(() => {
    if (!open) {
      setPasteVal('');
      setScanResult(null);
    }
  }, [open]);

  const chunks = info?.safetyNumber60 ? info.safetyNumber60.replace(/\s+/g, '').match(/.{1,5}/g) || [] : [];

  const statusBadge =
    info?.trustState === 'VERIFIED' ? (
      <span className="badge badge-verified"><ShieldCheck size={13} /> {l('Verified', 'Verificato')}</span>
    ) : info?.trustState === 'KEY_CHANGED' ? (
      <span className="badge badge-danger"><ShieldAlert size={13} /> {l('Key Changed (Blocked)', 'Chiave cambiata (Bloccato)')}</span>
    ) : (
      <span className="badge badge-unverified"><ShieldCheck size={13} /> {l('Unverified (TOFU)', 'Non verificato (TOFU)')}</span>
    );

  return (
    <Modal open={open} onClose={onClose} title={t('safety_number_title')} subtitle={contactName} size="md">
      {!info ? (
        <div style={{ padding: 28, textAlign: 'center', color: 'var(--color-on-surface-variant)' }}>
          {l('Establishing peer identity keys...', 'Recupero chiavi identità del contatto...')}
        </div>
      ) : (
        <div className="flex-col gap-4" style={{ textAlign: 'center' }}>
          <div className="flex justify-center">{statusBadge}</div>

          {peerDevices.length > 0 && (
            <div className="section-card flex-col gap-2" style={{ marginBottom: 0 }}>
              <div className="field-label">{l('Active Contact Devices', 'Dispositivi attivi del contatto')}</div>
              <div className="device-badge-row">
                {peerDevices.map((d) => {
                  const isWeb = d.platform?.toLowerCase() === 'web';
                  const isCert = !!d.certified;
                  const label = d.isPrimary
                    ? l(`Primary #${d.deviceNum}`, `Principale #${d.deviceNum}`)
                    : `${isWeb ? 'Web' : 'Android'} #${d.deviceNum}`;
                  return (
                    <span
                      key={d.deviceNum}
                      className={`badge ${isCert || d.isPrimary ? 'badge-verified' : 'badge-unverified'}`}
                    >
                      {isWeb ? <Globe size={11} /> : <Smartphone size={11} />}
                      {label} [{isCert ? l('Certified', 'Certificato') : d.isPrimary ? l('Primary', 'Primario') : 'TOFU'}]
                    </span>
                  );
                })}
              </div>
            </div>
          )}

          {info.safetyEmojis.length > 0 && (
            <div className="section-card" style={{ marginBottom: 0 }}>
              <div className="field-label" style={{ marginBottom: 8 }}>{l('66-Bit Safety Emojis', 'Emoji di sicurezza (66 bit)')}</div>
              <div style={{ fontSize: 26, letterSpacing: '0.16em' }}>{info.safetyEmojis.join(' ')}</div>
            </div>
          )}

          {chunks.length > 0 && (
            <div className="flex-col gap-2">
              <div className="flex items-center justify-between">
                <span className="field-label">{l('60-Digit Safety Number', 'Codice di sicurezza a 60 cifre')}</span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    void navigator.clipboard?.writeText(info.safetyNumber60);
                    onCopy?.(info.safetyNumber60);
                  }}
                >
                  <Copy size={13} /> {l('Copy', 'Copia')}
                </button>
              </div>
              <div className="safety-digits">
                {chunks.map((c, i) => (
                  <span key={i}>{c}</span>
                ))}
              </div>
            </div>
          )}

          {qrUrl && (
            <div className="flex-col items-center gap-2">
              <div style={{ padding: 12, borderRadius: 16, background: '#FFFFFF', display: 'inline-flex' }}>
                <img src={qrUrl} alt={l('Safety QR', 'QR di sicurezza')} style={{ width: 184, height: 184 }} />
              </div>
              <button type="button" className="btn btn-tonal btn-sm" onClick={onOpenScanner}>
                <QrCode size={15} /> {t('action_scan_contact_qr')}
              </button>
            </div>
          )}

          <div className="section-card flex-col gap-2" style={{ marginBottom: 0, textAlign: 'left' }}>
            <label className="field-label">{l("Or paste contact's QR payload to verify", 'Oppure incolla il payload QR del contatto')}</label>
            <div className="flex gap-2">
              <input
                type="text"
                className="input mono"
                value={pasteVal}
                onChange={(e) => setPasteVal(e.target.value)}
                placeholder="cryptionchat://verify?v=2&uid=..."
              />
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={!pasteVal.trim()}
                onClick={async () => {
                  const res = await onVerifyQrPayload(pasteVal.trim());
                  setScanResult(res);
                }}
              >
                {l('Verify', 'Verifica')}
              </button>
            </div>
            {scanResult && (
              <div style={{ fontSize: 12.5, fontWeight: 600, color: scanResult.ok ? 'var(--cc-verified)' : 'var(--color-error)' }}>
                {scanResult.message}
              </div>
            )}
          </div>

          <div className="flex-col gap-2">
            {info.trustState === 'KEY_CHANGED' ? (
              <button type="button" className="btn btn-danger-solid w-full" onClick={onAcceptKeyChange}>
                {t('action_accept_key_change')}
              </button>
            ) : (
              <button type="button" className="btn btn-primary w-full" onClick={onMarkVerified}>
                <ShieldCheck size={16} /> {t('action_mark_verified')}
              </button>
            )}
            <button type="button" className="btn btn-outlined w-full" onClick={onRotateChatKeys}>
              <RefreshCw size={15} /> {t('action_regen_chat_keys')}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
};
