import React, { useState } from 'react';
import {
  Activity,
  Bell,
  CheckCircle2,
  Download,
  EyeOff,
  Flame,
  Globe,
  KeyRound,
  Loader2,
  LogOut,
  Mic,
  Palette,
  QrCode,
  RefreshCw,
  Server,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type {
  AppSettings,
  LanguageCode,
  PollinationsModelId,
  ThemeMode,
  TranscriptionModelId,
} from '../../types';
import { DEFAULT_BACKEND_URL } from '../../api/client';
import { isNeuralModelDownloadSupported, isWebSpeechSupported } from '../../services/transcriber';
import { formatBytes } from '../common/format';
import { Modal } from '../common/Modal';
import { useI18n } from '../common/i18n';

export type SettingsTabSection = 'devices' | 'appearance' | 'security' | 'emergency' | 'audio' | 'system';

export interface LinkedDeviceEntry {
  deviceNum: number;
  platform: string;
  deviceLabel: string;
  isPrimary: boolean;
  isCurrent: boolean;
  isOnline: boolean;
  lastSeen?: string | null;
  certified: boolean;
}

export interface TranscriptionModelManagerProps {
  selectedModel: TranscriptionModelId;
  cachedBytes?: number | null;
  downloading?: boolean;
  downloadProgress?: number;
  downloadedModels?: Record<string, boolean>;
  onDownloadModel?: (modelId: TranscriptionModelId) => Promise<void>;
  onDeleteModel?: (modelId: TranscriptionModelId) => Promise<void>;
}

interface SettingsModalProps {
  open: boolean;
  initialSection?: SettingsTabSection;
  onClose: () => void;
  settings: AppSettings;
  backendUrl: string;
  onChangeBackendUrl: (url: string) => void;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onSetPanicCode: (plain: string) => Promise<void>;
  onSetPanicPhrase: (plain: string) => Promise<void>;
  onSetupPin: (pin: string | null) => Promise<void>;
  onToggleWebAuthn: (enable: boolean) => Promise<{ ok: boolean; error?: string }>;
  onRotatePreKeys: () => Promise<void>;
  onResetIdentityKeys: () => Promise<void>;
  onOpenBackgroundModal: () => void;
  onOpenChangelog: () => void;
  onOpenBugReport: () => void;
  onOpenDiagnostics?: () => void;
  onToggleCamouflage: () => void;
  onTriggerPanic: () => void;
  onClearCache: () => void;
  onDeleteAccount: () => void;
  onLogout: () => void;
  // Multi-Device Linked Devices props
  myDeviceNum?: number;
  isPrimaryDevice?: boolean;
  deviceCertified?: boolean;
  devices?: LinkedDeviceEntry[];
  devicesLoading?: boolean;
  onRefreshDevices?: () => void;
  onCertifyDevice?: (deviceNum: number) => Promise<boolean>;
  onRevokeDevice?: (deviceNum: number) => Promise<void>;
  onScanLinkQr?: () => void;
  onSyncHistory?: () => Promise<void>;
  // Beta / PWA / Notifications / Transcription props
  onToggleBetaProgram?: (enabled: boolean) => Promise<void>;
  onRequestNotificationPermission?: () => Promise<string>;
  canInstallPwa?: boolean;
  onInstallPwa?: () => void;
  pwaUpdateReady?: boolean;
  onCheckPwaUpdate?: () => Promise<void>;
  onApplyPwaUpdate?: () => void;
  transcriptionManager?: TranscriptionModelManagerProps;
}

const DEFAULT_GLASS = {
  bgBlurRadius: 0,
  homeCardTransparency: 70,
  navBarTransparency: 80,
  chatInputTransparency: 80,
  toolbarTransparency: 100,
  chatCardTransparency: 15,
  chatCardReflection: 100,
  chatCardStrokeWidth: 0,
};

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  initialSection = 'security',
  onClose,
  settings,
  backendUrl,
  onChangeBackendUrl,
  onUpdateSettings,
  onSetPanicCode,
  onSetPanicPhrase,
  onSetupPin,
  onToggleWebAuthn,
  onRotatePreKeys,
  onResetIdentityKeys,
  onOpenBackgroundModal,
  onOpenChangelog,
  onOpenBugReport,
  onOpenDiagnostics,
  onToggleCamouflage,
  onTriggerPanic,
  onClearCache,
  onDeleteAccount,
  onLogout,
  myDeviceNum = 1,
  isPrimaryDevice = false,
  deviceCertified = false,
  devices = [],
  devicesLoading = false,
  onRefreshDevices,
  onCertifyDevice,
  onRevokeDevice,
  onScanLinkQr,
  onSyncHistory,
  onToggleBetaProgram,
  onRequestNotificationPermission,
  canInstallPwa = false,
  onInstallPwa,
  pwaUpdateReady = false,
  onCheckPwaUpdate,
  onApplyPwaUpdate,
  transcriptionManager,
}) => {
  const [section, setSection] = useState<SettingsTabSection>(initialSection);
  const [panicCodeDraft, setPanicCodeDraft] = useState('');
  const [panicPhraseDraft, setPanicPhraseDraft] = useState('');
  const [pinDraft, setPinDraft] = useState('');
  const [serverDraft, setServerDraft] = useState(backendUrl);
  const [notice, setNotice] = useState<string | null>(null);
  const [syncingHistory, setSyncingHistory] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const { t, l } = useI18n();

  React.useEffect(() => {
    if (open) {
      setSection(initialSection);
      setServerDraft(backendUrl);
      setNotice(null);
      if (initialSection === 'devices') onRefreshDevices?.();
    }
  }, [open, initialSection, backendUrl]);

  const showNotice = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(null), 3200);
  };

  const renderSwitch = (checked: boolean, onChange: () => void, label: string, desc?: string) => (
    <div className="flex items-center justify-between gap-3" style={{ padding: '6px 0' }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 13.5, fontWeight: 600 }}>{label}</div>
        {desc && <div style={{ fontSize: 11.5, color: 'var(--color-on-surface-variant)' }}>{desc}</div>}
      </div>
      <button type="button" role="switch" className="switch" aria-checked={checked} onClick={onChange}>
        <span className="switch-thumb" />
      </button>
    </div>
  );

  // Live Glassmorphism preview style calculations
  const g = settings.glass;
  const previewToolbarAlpha = Math.max(0.15, 1 - g.toolbarTransparency / 100);
  const previewBubbleAlpha = Math.max(0.25, (100 - g.chatCardTransparency) / 100);
  const previewInputAlpha = Math.max(0.15, (100 - g.chatInputTransparency) / 100);
  const previewBorder = `${g.chatCardStrokeWidth}px solid rgba(255,255,255,${(g.chatCardReflection / 100) * 0.45})`;

  return (
    <Modal open={open} onClose={onClose} title={t('security_settings_title')} size="lg">
      <div className="flex gap-2" style={{ flexWrap: 'wrap', marginBottom: 16 }}>
        {([
          ['devices', l('Devices', 'Dispositivi'), QrCode],
          ['security', t('sec_privacy_visibility'), Shield],
          ['emergency', t('sec_emergency_triggers'), Flame],
          ['appearance', l('Appearance', 'Aspetto'), Palette],
          ['audio', l('Notifications & AI', 'Notifiche e AI'), Bell],
          ['system', l('Server & Account', 'Server e Account'), Server],
        ] as const).map(([key, label, Icon]) => (
          <button
            key={key}
            type="button"
            className={`chip ${section === key ? 'active' : ''}`}
            onClick={() => {
              setSection(key);
              if (key === 'devices') onRefreshDevices?.();
            }}
          >
            <Icon size={13} /> {label}
          </button>
        ))}
      </div>

      {notice && (
        <div
          style={{
            marginBottom: 12,
            padding: '8px 12px',
            borderRadius: 10,
            background: 'var(--cc-verified-bg)',
            color: 'var(--cc-verified)',
            fontSize: 12.5,
            fontWeight: 600,
          }}
        >
          {notice}
        </div>
      )}

      {section === 'devices' && (
        <div className="flex-col gap-3">
          <div className="section-card flex-col gap-3">
            <div className="flex items-center justify-between gap-2" style={{ flexWrap: 'wrap' }}>
              <div>
                <div className="field-label">{l('Linked Devices', 'Dispositivi collegati')}</div>
                <div style={{ fontSize: 12, color: 'var(--color-on-surface-variant)' }}>
                  {l(
                    `This browser is Device #${myDeviceNum}${isPrimaryDevice ? ' (Primary)' : ' (Secondary)'}.`,
                    `Questo browser è il Dispositivo #${myDeviceNum}${isPrimaryDevice ? ' (Principale)' : ' (Collegato)'}.`,
                  )}
                </div>
              </div>
              <div className="flex gap-2">
                {onRefreshDevices && (
                  <button type="button" className="btn btn-secondary btn-sm" onClick={onRefreshDevices} disabled={devicesLoading}>
                    <RefreshCw size={14} className={devicesLoading ? 'spin' : undefined} /> {l('Refresh', 'Aggiorna')}
                  </button>
                )}
                {isPrimaryDevice && onScanLinkQr && (
                  <button type="button" className="btn btn-primary btn-sm" onClick={onScanLinkQr}>
                    <QrCode size={14} /> {l('Link another device (Scan QR)', 'Collega dispositivo (Scansiona QR)')}
                  </button>
                )}
              </div>
            </div>

            {onSyncHistory && (
              <button
                type="button"
                className="btn btn-tonal btn-sm"
                disabled={syncingHistory}
                onClick={() => {
                  setSyncingHistory(true);
                  void onSyncHistory()
                    .then(() => showNotice(l('History sync requested.', 'Sincronizzazione cronologia avviata.')))
                    .finally(() => setSyncingHistory(false));
                }}
              >
                {syncingHistory ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
                {l('Sync history with linked devices', 'Sincronizza cronologia con i dispositivi collegati')}
              </button>
            )}

            {devicesLoading && devices.length === 0 ? (
              <div className="flex justify-center" style={{ padding: 20 }}>
                <Loader2 size={22} className="spin" />
              </div>
            ) : devices.length === 0 ? (
              <div style={{ fontSize: 12.5, color: 'var(--color-on-surface-variant)', textAlign: 'center', padding: 14 }}>
                {l('Only this device is currently registered.', 'Solo questo dispositivo risulta registrato al momento.')}
              </div>
            ) : (
              <div className="flex-col gap-2">
                {devices.map((d) => {
                  const isWeb = d.platform?.toLowerCase() === 'web';
                  return (
                    <div key={d.deviceNum} className="linked-device-card">
                      <div className="linked-device-icon">
                        {isWeb ? <Globe size={18} /> : <Smartphone size={18} />}
                      </div>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div className="flex items-center gap-2" style={{ flexWrap: 'wrap' }}>
                          <span className="truncate" style={{ fontWeight: 700, fontSize: 13.5 }}>
                            {d.deviceLabel || `${isWeb ? 'Web Browser' : 'Android'} #${d.deviceNum}`}
                          </span>
                          <span className="mono" style={{ fontSize: 11, opacity: 0.72 }}>#{d.deviceNum}</span>
                          {d.isCurrent && (
                            <span className="badge badge-verified" style={{ padding: '1px 6px', fontSize: 10 }}>
                              {l('This device', 'Questo')}
                            </span>
                          )}
                          {d.certified || d.isPrimary ? (
                            <span className="badge badge-verified" style={{ padding: '1px 6px', fontSize: 10 }}>
                              <ShieldCheck size={10} /> {d.isPrimary ? l('Primary', 'Primario') : l('Certified', 'Certificato')}
                            </span>
                          ) : (
                            <span className="badge badge-unverified" style={{ padding: '1px 6px', fontSize: 10 }}>
                              <ShieldAlert size={10} /> {l('Uncertified', 'Non certificato')}
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--color-on-surface-variant)' }}>
                          {d.isOnline
                            ? l('Online now', 'Online ora')
                            : d.lastSeen
                              ? `${l('Last seen', 'Ultimo accesso')}: ${d.lastSeen}`
                              : l('Offline', 'Offline')}
                        </div>
                      </div>
                      <div className="flex items-center gap-1">
                        {!d.certified && !d.isPrimary && isPrimaryDevice && onCertifyDevice && (
                          <button
                            type="button"
                            className="btn btn-tonal btn-sm"
                            onClick={() =>
                              void onCertifyDevice(d.deviceNum).then((ok) => {
                                if (ok) showNotice(l('Device certified!', 'Dispositivo certificato!'));
                              })
                            }
                          >
                            <CheckCircle2 size={13} /> {l('Approve', 'Approva')}
                          </button>
                        )}
                        {(isPrimaryDevice || deviceCertified) && !d.isCurrent && (!d.isPrimary || isPrimaryDevice) && onRevokeDevice && (
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            onClick={() => void onRevokeDevice(d.deviceNum)}
                          >
                            <Trash2 size={13} /> {l('Revoke', 'Scollega')}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {section === 'security' && (
        <div className="flex-col gap-3">
          <div className="section-card">
            <div className="field-label" style={{ marginBottom: 8 }}>{l('Privacy & Visibility', 'Privacy e Visibilità')}</div>
            {renderSwitch(
              settings.privacy.sendReadReceipts,
              () => onUpdateSettings({ privacy: { ...settings.privacy, sendReadReceipts: !settings.privacy.sendReadReceipts } }),
              t('read_receipts_title'),
              l('Ephemeral view-once items still notify when opened.', 'I messaggi visualizzazione unica notificano sempre l’apertura.'),
            )}
            {renderSwitch(
              settings.privacy.hideOnlineStatus,
              () => onUpdateSettings({ privacy: { ...settings.privacy, hideOnlineStatus: !settings.privacy.hideOnlineStatus } }),
              l('Hide online status & last seen', 'Nascondi stato online e ultimo accesso'),
            )}
            {renderSwitch(
              settings.privacy.disableTypingIndicator,
              () => onUpdateSettings({ privacy: { ...settings.privacy, disableTypingIndicator: !settings.privacy.disableTypingIndicator } }),
              l('Disable typing indicator', 'Disattiva indicatore di scrittura'),
            )}
            {renderSwitch(
              settings.privacy.autoEnableZeroKnowledge,
              () => onUpdateSettings({ privacy: { ...settings.privacy, autoEnableZeroKnowledge: !settings.privacy.autoEnableZeroKnowledge } }),
              l('Auto-enable Zero Knowledge for new chats', 'Attiva Zero Knowledge automaticamente nelle nuove chat'),
              l('Prefer ephemeral/strict E2EE mode whenever creating chats.', 'Predilige la modalità Zero-Knowledge/E2EE stretta per le nuove chat.'),
            )}
            {renderSwitch(
              settings.privacy.autoDownloadMedia,
              () => onUpdateSettings({ privacy: { ...settings.privacy, autoDownloadMedia: !settings.privacy.autoDownloadMedia } }),
              l('Auto-download encrypted media', 'Download automatico media cifrati'),
            )}
          </div>

          <div className="section-card">
            <div className="field-label" style={{ marginBottom: 8 }}>{l('App Lock & Browser Anti-Forensics', 'Blocco App e Anti-Forensics')}</div>
            <div className="flex gap-2" style={{ marginBottom: 10 }}>
              <input
                type="password"
                className="input mono"
                inputMode="numeric"
                value={pinDraft}
                onChange={(e) => setPinDraft(e.target.value)}
                placeholder={settings.pinLockEnabled ? l('New PIN to change...', 'Nuovo PIN per cambiare...') : l('Set 4–8 digit PIN', 'Imposta PIN 4–8 cifre')}
              />
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!pinDraft.trim()}
                onClick={async () => {
                  await onSetupPin(pinDraft.trim());
                  setPinDraft('');
                  showNotice(l('App Lock PIN updated.', 'PIN di blocco aggiornato.'));
                }}
              >
                {l('Save PIN', 'Salva PIN')}
              </button>
              {settings.pinLockEnabled && (
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={async () => {
                    await onSetupPin(null);
                    showNotice(l('App Lock PIN disabled.', 'PIN di blocco disattivato.'));
                  }}
                >
                  {l('Disable', 'Disattiva')}
                </button>
              )}
            </div>

            {renderSwitch(
              settings.biometricLockEnabled,
              async () => {
                const res = await onToggleWebAuthn(!settings.biometricLockEnabled);
                if (!res.ok) showNotice(res.error || l('WebAuthn unavailable', 'WebAuthn non disponibile'));
              },
              l('WebAuthn Biometric Unlock', 'Sblocco Biometrico WebAuthn'),
              l('Use fingerprint / FaceID / platform passkey to unlock.', 'Usa impronta / FaceID / passkey di sistema per sbloccare.'),
            )}
            {renderSwitch(
              settings.panic.blurOnUnfocus,
              () => onUpdateSettings({ panic: { ...settings.panic, blurOnUnfocus: !settings.panic.blurOnUnfocus } }),
              l('Blur-on-Unfocus Privacy Curtain', 'Tendina Privacy su perdita focus'),
              l('Blurs messages & hides tab title whenever window loses focus or PrintScreen is pressed.', 'Sfoca le chat quando cambi finestra o premi Stamp.'),
            )}
            <button type="button" className="btn btn-secondary btn-sm" onClick={onToggleCamouflage} style={{ marginTop: 6 }}>
              <EyeOff size={14} /> {l('Activate Stealth Tab Camouflage (Calculator Decoy)', 'Attiva Camouflage Calcolatrice')}
            </button>
          </div>

          <div className="section-card flex-col gap-2">
            <div className="field-label">{l('E2EE Keys & Tor/VPN Guidance', 'Chiavi E2EE e Guida Tor/VPN')}</div>
            <div className="flex gap-2" style={{ flexWrap: 'wrap', marginBottom: 4 }}>
              <button type="button" className="btn btn-tonal btn-sm" onClick={() => void onRotatePreKeys().then(() => showNotice(l('PreKeys rotated.', 'PreKey ruotate.')))}>
                <RefreshCw size={14} /> {l('Rotate Signed & One-Time PreKeys', 'Ruota PreKey firmate e one-time')}
              </button>
              <button type="button" className="btn btn-danger btn-sm" onClick={() => void onResetIdentityKeys()}>
                <KeyRound size={14} /> {l('Regenerate Full Identity Key', 'Rigenera chiave identità completa')}
              </button>
            </div>
            <div style={{ padding: '10px 12px', borderRadius: 12, background: 'var(--color-surface-high)', fontSize: 12, lineHeight: 1.5, color: 'var(--color-on-surface-variant)' }}>
              <strong>{l('Tor / SOCKS5 Proxy on Web:', 'Tor / Proxy SOCKS5 su Web:')}</strong>{' '}
              {l(
                'Browsers cannot force a custom SOCKS5 socket like Android Orbot. For maximum anonymity, open CryptionChat Web inside Tor Browser or a system VPN with kill-switch, and enable Low-Leak Mode below.',
                'I browser non permettono di forzare un socket SOCKS5 come Orbot su Android. Per il massimo anonimato usa Tor Browser o una VPN di sistema con kill-switch e attiva la modalità Low-Leak qui sotto.',
              )}
            </div>
            {renderSwitch(
              settings.proxy.disableCallsLowLeakMode,
              () => onUpdateSettings({ proxy: { ...settings.proxy, disableCallsLowLeakMode: !settings.proxy.disableCallsLowLeakMode } }),
              l('Low-Leak Mode (Disable WebRTC Calls)', 'Modalità Low-Leak (Disattiva chiamate WebRTC)'),
              l('Recommended over Tor Browser / strict VPN to prevent IP leaks.', 'Consigliata con Tor Browser o VPN per evitare leak IP WebRTC.'),
            )}
          </div>
        </div>
      )}

      {section === 'emergency' && (
        <div className="flex-col gap-3">
          <div className="section-card danger-card flex-col gap-3">
            <div className="flex items-center gap-2" style={{ fontWeight: 700, fontSize: 15 }}>
              <Flame size={18} /> {t('sec_emergency_triggers')}
            </div>

            <div className="field-group">
              <label className="field-label">{l('Panic Code (Login / Search / Lock Screen)', 'Panic Code (Login / Ricerca / Schermata Blocco)')}</label>
              <div className="flex gap-2">
                <input
                  type="password"
                  className="input"
                  value={panicCodeDraft}
                  onChange={(e) => setPanicCodeDraft(e.target.value)}
                  placeholder={settings.panic.panicCodeHash ? l('Configured (enter new to replace)', 'Configurato (nuovo per sostituire)') : l('Set secret wipe code', 'Imposta codice distruzione')}
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={!panicCodeDraft.trim()}
                  onClick={async () => {
                    await onSetPanicCode(panicCodeDraft.trim());
                    setPanicCodeDraft('');
                    showNotice(l('Panic Code saved (PBKDF2 hashed).', 'Panic Code salvato (hash PBKDF2).'));
                  }}
                >
                  {l('Save', 'Salva')}
                </button>
              </div>
            </div>

            <div className="field-group">
              <label className="field-label">{t('remote_kill_code_title')}</label>
              <div className="flex gap-2">
                <input
                  type="password"
                  className="input"
                  value={panicPhraseDraft}
                  onChange={(e) => setPanicPhraseDraft(e.target.value)}
                  placeholder={settings.panic.remoteKillCodeHash ? l('Configured (enter new to replace)', 'Configurata (nuova per sostituire)') : l('Incoming trigger phrase', 'Frase trigger in arrivo')}
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={!panicPhraseDraft.trim()}
                  onClick={async () => {
                    await onSetPanicPhrase(panicPhraseDraft.trim());
                    setPanicPhraseDraft('');
                    showNotice(l('Remote Kill Switch saved.', 'Remote Kill Switch salvato.'));
                  }}
                >
                  {l('Save', 'Salva')}
                </button>
              </div>
            </div>

            <div className="field-group">
              <label className="field-label">{l('Panic Hotkey', 'Scorciatoia Panic')}</label>
              <input
                type="text"
                className="input mono"
                value={settings.panic.panicHotkey}
                onChange={(e) => onUpdateSettings({ panic: { ...settings.panic, panicHotkey: e.target.value } })}
                placeholder="Ctrl+Shift+X"
              />
            </div>

            {renderSwitch(
              settings.panic.deleteAccountOnPanic,
              () => onUpdateSettings({ panic: { ...settings.panic, deleteAccountOnPanic: !settings.panic.deleteAccountOnPanic } }),
              t('panic_delete_account_title'),
              l('When triggered, panic also deletes your account on the server.', 'Quando attivato, il panic elimina anche l’account dal server.'),
            )}

            <button type="button" className="btn btn-danger-solid w-full" onClick={onTriggerPanic}>
              <Flame size={16} /> {l('Execute Emergency Wipe Now', 'Esegui Wipe di Emergenza Ora')}
            </button>
          </div>

          <div className="section-card flex-col gap-2">
            <div className="flex justify-between">
              <label className="field-label">{t('dead_man_switch_title')}</label>
              <span className="mono" style={{ fontSize: 12 }}>
                {settings.panic.deadManSwitchDays === 0 ? l('Disabled', 'Disattivato') : `${settings.panic.deadManSwitchDays} ${l('days', 'giorni')}`}
              </span>
            </div>
            <input
              type="range"
              className="cc-range"
              min={0}
              max={30}
              step={1}
              value={settings.panic.deadManSwitchDays}
              onChange={(e) =>
                onUpdateSettings({ panic: { ...settings.panic, deadManSwitchDays: Number(e.target.value) } })
              }
            />
            <div style={{ fontSize: 11.5, color: 'var(--color-on-surface-variant)' }}>
              {l(
                'Evaluated on app launch in browsers (tabs cannot execute wipes while closed).',
                'Valutato all’apertura dell’app nel browser (le schede chiuse non possono eseguire wipe in background).',
              )}
            </div>
          </div>
        </div>
      )}

      {section === 'appearance' && (
        <div className="flex-col gap-3">
          <div className="section-card flex-col gap-3">
            <div className="field-label">{l('Theme', 'Tema')}</div>
            <div className="flex gap-2">
              {(['dark', 'oled', 'light'] as ThemeMode[]).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={`chip ${settings.theme === mode ? 'active' : ''}`}
                  style={{ flex: 1, justifyContent: 'center' }}
                  onClick={() => onUpdateSettings({ theme: mode })}
                >
                  {mode === 'oled' ? 'OLED Black' : mode === 'dark' ? l('Dark', 'Scuro') : l('Light', 'Chiaro')}
                </button>
              ))}
            </div>

            <div className="field-label">{l('Language', 'Lingua')}</div>
            <div className="flex gap-2">
              {([['it', 'Italiano'], ['en', 'English']] as Array<[LanguageCode, string]>).map(([code, label]) => (
                <button
                  key={code}
                  type="button"
                  className={`chip ${settings.language === code ? 'active' : ''}`}
                  style={{ flex: 1, justifyContent: 'center' }}
                  onClick={() => onUpdateSettings({ language: code })}
                >
                  {label}
                </button>
              ))}
            </div>

            <button type="button" className="btn btn-tonal btn-sm" onClick={() => { onClose(); onOpenBackgroundModal(); }}>
              <Sparkles size={14} /> {l('Open Wallpaper & AI Background Picker', 'Apri Sfondo e Generatore AI')}
            </button>
          </div>

          <div className="section-card flex-col gap-3">
            <div className="flex items-center justify-between">
              <span className="field-label">{l('Glassmorphism Live Preview & Controls', 'Anteprima Live Glassmorphism')}</span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => onUpdateSettings({ glass: { ...DEFAULT_GLASS } })}
              >
                {l('Reset Defaults', 'Ripristina Default')}
              </button>
            </div>

            {/* Live Fake-Chat Preview Card (parity with Android layout_fake_chat_preview.xml) */}
            <div className="glass-preview-stage" style={{ backdropFilter: `blur(${g.bgBlurRadius}px)` }}>
              <div
                className="glass-preview-toolbar"
                style={{ background: `rgba(17, 24, 39, ${previewToolbarAlpha})` }}
              >
                <span>Alice · E2EE</span>
                <span style={{ opacity: 0.75, fontSize: 10.5 }}>● Online</span>
              </div>
              <div className="glass-preview-messages">
                <div
                  className="glass-preview-bubble in"
                  style={{
                    background: `rgba(30, 41, 59, ${previewBubbleAlpha})`,
                    border: previewBorder,
                  }}
                >
                  {l('Hey! Glass looks clean ✨', 'Ehi! Che bella questa trasparenza ✨')}
                </div>
                <div
                  className="glass-preview-bubble out"
                  style={{
                    background: `rgba(174, 198, 255, ${previewBubbleAlpha})`,
                    border: previewBorder,
                  }}
                >
                  {l('100% live preview!', 'Anteprima in tempo reale!')}
                </div>
              </div>
              <div
                className="glass-preview-input"
                style={{ background: `rgba(15, 23, 42, ${previewInputAlpha})` }}
              >
                {l('Type a message...', 'Scrivi un messaggio...')}
              </div>
            </div>

            {([
              ['bgBlurRadius', l('Background Blur', 'Sfocatura sfondo'), 0, 30, 'px'],
              ['homeCardTransparency', l('Home Card Transparency', 'Trasparenza card home'), 0, 90, '%'],
              ['navBarTransparency', l('Bottom Nav Transparency', 'Trasparenza barra inferiore'), 0, 90, '%'],
              ['chatInputTransparency', l('Chat Input Transparency', 'Trasparenza barra scrittura'), 0, 90, '%'],
              ['toolbarTransparency', l('Toolbar Transparency', 'Trasparenza barra superiore'), 0, 100, '%'],
              ['chatCardTransparency', l('Message Bubble Transparency', 'Trasparenza fumetti chat'), 0, 70, '%'],
              ['chatCardReflection', l('Glass Edge Reflection', 'Riflesso bordo vetro'), 0, 100, '%'],
              ['chatCardStrokeWidth', l('Bubble Border Width', 'Spessore bordo fumetti'), 0, 4, 'px'],
            ] as const).map(([key, label, min, max, unit]) => (
              <div key={key} className="field-group">
                <div className="flex justify-between" style={{ fontSize: 12 }}>
                  <span>{label}</span>
                  <span className="mono">{settings.glass[key]}{unit}</span>
                </div>
                <input
                  type="range"
                  className="cc-range"
                  min={min}
                  max={max}
                  value={settings.glass[key]}
                  onChange={(e) =>
                    onUpdateSettings({ glass: { ...settings.glass, [key]: Number(e.target.value) } })
                  }
                />
              </div>
            ))}
          </div>
        </div>
      )}

      {section === 'audio' && (
        <div className="flex-col gap-3">
          <div className="section-card flex-col gap-2">
            <div className="field-label">{l('Notifications', 'Notifiche')}</div>
            {renderSwitch(
              settings.notifications.enableDesktopNotifications,
              () => {
                const next = !settings.notifications.enableDesktopNotifications;
                onUpdateSettings({
                  notifications: {
                    ...settings.notifications,
                    enableDesktopNotifications: next,
                  },
                });
                if (next && onRequestNotificationPermission) {
                  void onRequestNotificationPermission().then((perm) =>
                    showNotice(`${l('Notification permission', 'Permesso notifiche')}: ${perm}`),
                  );
                }
              },
              l('Desktop Notifications', 'Notifiche desktop'),
            )}
            {renderSwitch(
              settings.notifications.showNotificationContent,
              () =>
                onUpdateSettings({
                  notifications: {
                    ...settings.notifications,
                    showNotificationContent: !settings.notifications.showNotificationContent,
                  },
                }),
              t('notification_show_content_title'),
              l('Off by default for privacy ("Encrypted message").', 'Disattivato per privacy ("Messaggio cifrato").'),
            )}
            {renderSwitch(
              settings.notifications.respectSilentMode,
              () =>
                onUpdateSettings({
                  notifications: {
                    ...settings.notifications,
                    respectSilentMode: !settings.notifications.respectSilentMode,
                  },
                }),
              t('notification_respect_dnd_title'),
              l('Skip audio mention alarm when muted or focused.', 'Non riprodurre allarme sonoro se in silenzioso.'),
            )}
            <div className="field-group">
              <div className="flex justify-between" style={{ fontSize: 12 }}>
                <span>{l('Mention chime duration', 'Durata suono menzione (@)')}</span>
                <span className="mono">{settings.notifications.mentionSoundDurationSec}s</span>
              </div>
              <input
                type="range"
                className="cc-range"
                min={3}
                max={30}
                value={settings.notifications.mentionSoundDurationSec}
                onChange={(e) =>
                  onUpdateSettings({
                    notifications: {
                      ...settings.notifications,
                      mentionSoundDurationSec: Number(e.target.value),
                    },
                  })
                }
              />
            </div>
          </div>

          <div className="section-card flex-col gap-2">
            <div className="field-label flex items-center gap-1">
              <Mic size={13} /> {l('Audio Transcription & AI', 'Trascrizione Audio e AI')}
            </div>

            {isNeuralModelDownloadSupported() ? (
              <>
                <select
                  className="select"
                  value={settings.transcriptionModel}
                  onChange={(e) => onUpdateSettings({ transcriptionModel: e.target.value as TranscriptionModelId })}
                >
                  <option value="vosk">{l('Vosk IT (~45 MB tier)', 'Vosk IT (~45 MB)')}</option>
                  <option value="whisper">{l('Whisper Base (~148 MB tier)', 'Whisper Base (~148 MB)')}</option>
                  <option value="whisper_small_q5">{l('Whisper Small Q5 (Recommended)', 'Whisper Small Q5 (Consigliato)')}</option>
                  <option value="whisper_small_q8">Whisper Small Q8</option>
                  <option value="whisper_small">{l('Whisper Small Full', 'Whisper Small Completo')}</option>
                  <option value="whisper_turbo_q5">Whisper Large v3 Turbo Q5</option>
                  <option value="hybrid">{l('Hybrid (Vosk + Whisper)', 'Ibrido (Vosk + Whisper)')}</option>
                </select>

                {transcriptionManager && (
                  <div className="flex-col gap-2" style={{ padding: '8px 10px', borderRadius: 12, background: 'var(--color-surface-high)' }}>
                    <div className="flex items-center justify-between gap-2" style={{ fontSize: 12 }}>
                      <span>{l('Local model cache', 'Cache modello locale')}</span>
                      <span className="mono">
                        {transcriptionManager.cachedBytes ? formatBytes(transcriptionManager.cachedBytes) : '0 B'}
                      </span>
                    </div>
                    {transcriptionManager.downloading && (
                      <div className="update-progress-track">
                        <div className="update-progress-fill" style={{ width: `${Math.round(transcriptionManager.downloadProgress ?? 0)}%` }} />
                      </div>
                    )}
                    <div className="flex gap-2">
                      {transcriptionManager.onDownloadModel && (
                        <button
                          type="button"
                          className="btn btn-tonal btn-sm"
                          style={{ flex: 1 }}
                          disabled={transcriptionManager.downloading}
                          onClick={() => void transcriptionManager.onDownloadModel?.(settings.transcriptionModel)}
                        >
                          {transcriptionManager.downloading ? <Loader2 size={14} className="spin" /> : <Download size={14} />}
                          {transcriptionManager.downloadedModels?.[settings.transcriptionModel]
                            ? l('Re-download Model', 'Riscarica modello')
                            : l('Download Model', 'Scarica modello')}
                        </button>
                      )}
                      {transcriptionManager.onDeleteModel && (
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          disabled={transcriptionManager.downloading}
                          onClick={() => void transcriptionManager.onDeleteModel?.(settings.transcriptionModel)}
                        >
                          <Trash2 size={14} /> {l('Delete', 'Elimina')}
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </>
            ) : (
              <div
                className="flex-col gap-2"
                style={{
                  padding: '10px 12px',
                  borderRadius: 12,
                  background: 'var(--color-surface-high)',
                  fontSize: 12,
                  lineHeight: 1.5,
                  color: 'var(--color-on-surface-variant)',
                }}
              >
                <div className="flex items-center justify-between gap-2" style={{ flexWrap: 'wrap' }}>
                  <strong style={{ color: 'var(--color-on-surface)' }}>
                    {l('Offline Whisper WASM not bundled', 'Motore Whisper WASM offline non incluso')}
                  </strong>
                  <span className={`badge ${isWebSpeechSupported() ? 'badge-verified' : 'badge-unverified'}`}>
                    {isWebSpeechSupported()
                      ? l('Live Dictation available', 'Dettatura Live disponibile')
                      : l('Manual transcript mode', 'Modalità trascrizione manuale')}
                  </span>
                </div>
                <div>
                  {l(
                    'To preserve strict Content-Security-Policy headers and fast loading without COOP/COEP restrictions, offline neural models are disabled in the browser build. Use Live Dictation (Web Speech API) or add/edit transcripts manually directly on any voice note.',
                    'Per mantenere una Content-Security-Policy rigorosa e caricamento rapido senza vincoli COOP/COEP, i modelli neurali offline sono disabilitati nella versione web. Puoi usare la Dettatura Live (Web Speech API) oppure aggiungere/modificare la trascrizione manualmente direttamente su ogni vocale.',
                  )}
                </div>
                {transcriptionManager && (transcriptionManager.cachedBytes ?? 0) > 0 && transcriptionManager.onDeleteModel && (
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    style={{ alignSelf: 'flex-start' }}
                    onClick={() => void transcriptionManager.onDeleteModel?.(settings.transcriptionModel)}
                  >
                    <Trash2 size={14} /> {l('Clear old cached model', 'Rimuovi vecchia cache modello')} ({formatBytes(transcriptionManager.cachedBytes ?? 0)})
                  </button>
                )}
              </div>
            )}

            {renderSwitch(
              settings.allowWebSpeechFallback,
              () => onUpdateSettings({ allowWebSpeechFallback: !settings.allowWebSpeechFallback }),
              l('Allow Web Speech API fallback', 'Consenti fallback Web Speech API'),
              l('Warning: may route audio through browser vendor servers.', 'Attenzione: può inviare audio ai server del produttore del browser.'),
            )}
            <div className="field-group">
              <label className="field-label">{l('Default Pollinations AI Model', 'Modello AI Pollinations predefinito')}</label>
              <select
                className="select"
                value={settings.pollinationsModel}
                onChange={(e) => onUpdateSettings({ pollinationsModel: e.target.value as PollinationsModelId })}
              >
                <option value="flux_free">Flux (Free)</option>
                <option value="kontext">Kontext (Pro)</option>
                <option value="gptimage">GPT Image (Pro)</option>
                <option value="gptimage-large">GPT Image Large (Pro)</option>
                <option value="zimage">ZImage (Pro)</option>
                <option value="klein">Klein (Pro)</option>
                <option value="nova-canvas">Nova Canvas (Pro)</option>
                <option value="flux">Flux Pro</option>
              </select>
            </div>
          </div>
        </div>
      )}

      {section === 'system' && (
        <div className="flex-col gap-3">
          <div className="section-card flex-col gap-2">
            <label className="field-label">{l('Proxy / Backend Server URL', 'URL Server Backend / Proxy')}</label>
            <div className="flex gap-2">
              <input
                type="text"
                className="input mono"
                value={serverDraft}
                onChange={(e) => setServerDraft(e.target.value)}
                placeholder={DEFAULT_BACKEND_URL}
              />
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => {
                  onChangeBackendUrl(serverDraft.trim() || DEFAULT_BACKEND_URL);
                  showNotice(l('Server URL saved.', 'URL server salvato.'));
                }}
              >
                {l('Save', 'Salva')}
              </button>
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--color-on-surface-variant)' }}>
              {l(
                'Use "/cc-backend" for the local Vite proxy, the same-origin Altervista URL in production, or a self-hosted URL.',
                'Usa "/cc-backend" per il proxy Vite locale, l\'URL same-origin Altervista in produzione, oppure un server self-hosted.',
              )}
            </div>
          </div>

          <div className="section-card flex-col gap-2">
            <div className="field-label">{l('Updates & Beta Program', 'Aggiornamenti e Programma Beta')}</div>
            {renderSwitch(
              settings.isBetaChannel,
              () => {
                const next = !settings.isBetaChannel;
                if (onToggleBetaProgram) {
                  void onToggleBetaProgram(next).then(() =>
                    showNotice(next ? l('Enrolled in Beta channel.', 'Iscritto al canale Beta.') : l('Switched to Stable channel.', 'Passato al canale Stabile.')),
                  );
                } else {
                  onUpdateSettings({ isBetaChannel: next });
                }
              },
              t('beta_enroll_title'),
              l('Receive early multi-device & E2EE features before stable rollout.', 'Ricevi in anticipo le novità multi-dispositivo ed E2EE.'),
            )}
            <div className="flex gap-2" style={{ flexWrap: 'wrap' }}>
              {onCheckPwaUpdate && (
                <button
                  type="button"
                  className="btn btn-tonal btn-sm"
                  disabled={checkingUpdate}
                  onClick={() => {
                    setCheckingUpdate(true);
                    void onCheckPwaUpdate()
                      .then(() => showNotice(l('Checked for updates.', 'Verifica aggiornamenti completata.')))
                      .finally(() => setCheckingUpdate(false));
                  }}
                >
                  <RefreshCw size={14} className={checkingUpdate ? 'spin' : undefined} />
                  {l('Check Update', 'Controlla aggiornamenti')}
                </button>
              )}
              {pwaUpdateReady && onApplyPwaUpdate && (
                <button type="button" className="btn btn-primary btn-sm" onClick={onApplyPwaUpdate}>
                  <Download size={14} /> {l('Apply PWA Update', 'Applica aggiornamento PWA')}
                </button>
              )}
              {canInstallPwa && onInstallPwa && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={onInstallPwa}>
                  <Download size={14} /> {l('Install App', 'Installa App')}
                </button>
              )}
            </div>
          </div>

          <div className="grouped-card">
            {onOpenDiagnostics && (
              <button type="button" className="grouped-row" onClick={() => { onClose(); onOpenDiagnostics(); }}>
                <div className="grouped-row-icon"><Activity size={17} /></div>
                <div className="grouped-row-text"><div className="grouped-row-title">{l('Web Diagnostics', 'Diagnostica Web')}</div></div>
              </button>
            )}
            <button type="button" className="grouped-row" onClick={onOpenChangelog}>
              <div className="grouped-row-text"><div className="grouped-row-title">{l("What's New & Changelog", 'Novità e Changelog')}</div></div>
            </button>
            <button type="button" className="grouped-row" onClick={onOpenBugReport}>
              <div className="grouped-row-text"><div className="grouped-row-title">{l('Report a Problem / Suggest', 'Segnala un problema / Idea')}</div></div>
            </button>
            <button type="button" className="grouped-row" onClick={onClearCache}>
              <div className="grouped-row-text"><div className="grouped-row-title">{l('Clear Encrypted Media Cache', 'Svuota cache media cifrati')}</div></div>
            </button>
          </div>

          <div className="flex gap-2">
            <button type="button" className="btn btn-secondary" style={{ flex: 1 }} onClick={onLogout}>
              <LogOut size={15} /> {t('action_logout')}
            </button>
            <button type="button" className="btn btn-danger" style={{ flex: 1 }} onClick={onDeleteAccount}>
              <Trash2 size={15} /> {t('settings_delete_account')}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
};
