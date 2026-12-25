import React, { useEffect, useState } from 'react';
import { Activity, Copy, RefreshCw, ShieldCheck } from 'lucide-react';
import { Modal } from '../common/Modal';
import { formatBytes } from '../common/format';
import { useI18n } from '../common/i18n';

export interface WebDiagnosticsInfo {
  appVersion: string;
  appVersionCode: number;
  deviceNum?: number;
  isPrimary?: boolean;
  deviceCertified?: boolean;
  activeDevicesCount?: number;
  fingerprintShort?: string | null;
  sessionCount?: number;
  prekeyCount?: number;
  networkQuality?: string;
  isPolling?: boolean;
  backendUrl?: string;
  mediaCacheBytes?: number;
  outboxCount?: number;
}

interface DiagnosticsModalProps {
  open: boolean;
  onClose: () => void;
  info: WebDiagnosticsInfo;
  onCopy?: (summary: string) => void;
  onRefresh?: () => void;
}

interface RuntimeStatus {
  swState: string;
  idbOk: boolean;
  storageUsage: string;
  notificationPerm: string;
  online: boolean;
  secureContext: boolean;
}

export const DiagnosticsModal: React.FC<DiagnosticsModalProps> = ({
  open,
  onClose,
  info,
  onCopy,
  onRefresh,
}) => {
  const { l } = useI18n();
  const [rt, setRt] = useState<RuntimeStatus>({
    swState: 'checking...',
    idbOk: true,
    storageUsage: '—',
    notificationPerm: 'unknown',
    online: true,
    secureContext: false,
  });

  useEffect(() => {
    if (!open) return;
    let active = true;
    void (async () => {
      let swState = 'unsupported';
      try {
        if ('serviceWorker' in navigator) {
          const reg = await navigator.serviceWorker.getRegistration();
          if (!reg) swState = 'not registered';
          else if (reg.waiting) swState = 'update waiting';
          else if (reg.installing) swState = 'installing';
          else if (reg.active) swState = `active (${reg.active.state})`;
          else swState = 'registered';
        }
      } catch {
        swState = 'error';
      }

      let storageUsage = '—';
      try {
        if (navigator.storage?.estimate) {
          const est = await navigator.storage.estimate();
          storageUsage = `${formatBytes(est.usage || 0)} / ${formatBytes(est.quota || 0)}`;
        }
      } catch {
        storageUsage = 'unavailable';
      }

      const notificationPerm =
        typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';

      if (active) {
        setRt({
          swState,
          idbOk: typeof indexedDB !== 'undefined',
          storageUsage,
          notificationPerm,
          online: typeof navigator !== 'undefined' ? navigator.onLine : true,
          secureContext: typeof window !== 'undefined' ? window.isSecureContext : false,
        });
      }
    })();
    return () => {
      active = false;
    };
  }, [open, info]);

  const rows: Array<[string, string]> = [
    [l('App Version', 'Versione App'), `${info.appVersion} (code ${info.appVersionCode})`],
    [l('Device Number', 'Numero Dispositivo'), `#${info.deviceNum ?? 1} ${info.isPrimary ? '(Primary)' : '(Linked)'}`],
    [
      l('Device Certification', 'Certificazione Dispositivo'),
      info.deviceCertified ? l('Certified', 'Certificato') : l('Uncertified / TOFU', 'Non certificato / TOFU'),
    ],
    [l('Active Devices', 'Dispositivi Attivi'), String(info.activeDevicesCount ?? 1)],
    [l('Public Identity FP', 'Impronta Pubblica ID'), info.fingerprintShort || '—'],
    [l('E2EE Sessions / PreKeys', 'Sessioni E2EE / PreKey'), `${info.sessionCount ?? '—'} / ${info.prekeyCount ?? '—'}`],
    [l('Outbox Pending', 'Coda Offline'), String(info.outboxCount ?? 0)],
    [l('Media Cache Size', 'Dimensione Cache Media'), info.mediaCacheBytes !== undefined ? formatBytes(info.mediaCacheBytes) : '—'],
    [l('IndexedDB Encrypted Vault', 'Vault IndexedDB'), rt.idbOk ? l('Available', 'Disponibile') : l('Unavailable', 'Non disponibile')],
    [l('Storage Quota', 'Quota Storage'), rt.storageUsage],
    [l('Service Worker', 'Service Worker'), rt.swState],
    [l('Notifications Permission', 'Permesso Notifiche'), rt.notificationPerm],
    [l('Network / Polling', 'Rete / Polling'), `${rt.online ? 'Online' : 'Offline'} · ${info.networkQuality || 'GOOD'} · ${info.isPolling ? 'Active' : 'Idle'}`],
    [l('Secure Context (HTTPS)', 'Contesto Sicuro (HTTPS)'), rt.secureContext ? 'Yes' : 'No'],
    [l('Backend Endpoint', 'Endpoint Backend'), info.backendUrl || '—'],
  ];

  const handleCopy = () => {
    const text = rows.map(([k, v]) => `${k}: ${v}`).join('\n');
    void navigator.clipboard?.writeText(text);
    onCopy?.(text);
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={
        <span className="flex items-center gap-2">
          <Activity size={18} color="var(--color-primary)" />
          {l('Web Diagnostics', 'Diagnostica Web')}
        </span>
      }
      subtitle={l(
        'Safe read-only status (zero private keys or session tokens included).',
        'Stato sicuro in sola lettura (zero chiavi private o token di sessione).',
      )}
      size="md"
      footer={
        <>
          {onRefresh && (
            <button type="button" className="btn btn-tonal btn-sm" onClick={onRefresh}>
              <RefreshCw size={14} /> {l('Refresh', 'Aggiorna')}
            </button>
          )}
          <button type="button" className="btn btn-primary btn-sm" onClick={handleCopy}>
            <Copy size={14} /> {l('Copy report', 'Copia report')}
          </button>
        </>
      }
    >
      <div className="flex-col gap-2">
        <div className="badge badge-verified" style={{ alignSelf: 'flex-start' }}>
          <ShieldCheck size={13} /> {l('Zero-secret diagnostics', 'Diagnostica senza segreti')}
        </div>
        <div className="grouped-card" style={{ marginBottom: 0 }}>
          {rows.map(([label, val]) => (
            <div key={label} className="grouped-row" style={{ padding: '9px 14px' }}>
              <div className="grouped-row-text">
                <div style={{ fontSize: 12, color: 'var(--color-on-surface-variant)' }}>{label}</div>
                <div className="mono truncate" style={{ fontSize: 12.5, fontWeight: 600 }}>{val}</div>
              </div>
            </div>
          ))}
        </div>
      </div>
    </Modal>
  );
};
