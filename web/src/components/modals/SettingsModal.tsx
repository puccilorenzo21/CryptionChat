import React, { useState } from 'react';
import {
  Bell,
  EyeOff,
  Flame,
  KeyRound,
  LogOut,
  Mic,
  Palette,
  RefreshCw,
  Server,
  Shield,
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
import { Modal } from '../common/Modal';
import { useI18n } from '../common/i18n';

export type SettingsTabSection = 'appearance' | 'security' | 'emergency' | 'audio' | 'system';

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
  onToggleCamouflage: () => void;
  onTriggerPanic: () => void;
  onClearCache: () => void;
  onDeleteAccount: () => void;
  onLogout: () => void;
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
  onToggleCamouflage,
  onTriggerPanic,
  onClearCache,
  onDeleteAccount,
  onLogout,
}) => {
  const [section, setSection] = useState<SettingsTabSection>(initialSection);
  const [panicCodeDraft, setPanicCodeDraft] = useState('');
  const [panicPhraseDraft, setPanicPhraseDraft] = useState('');
  const [pinDraft, setPinDraft] = useState('');
  const [serverDraft, setServerDraft] = useState(backendUrl);
  const [notice, setNotice] = useState<string | null>(null);
  const { t, l } = useI18n();

  React.useEffect(() => {
    if (open) {
      setSection(initialSection);
      setServerDraft(backendUrl);
      setNotice(null);
    }
  }, [open, initialSection, backendUrl]);

  const showNotice = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(null), 3000);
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

  return (
    <Modal open={open} onClose={onClose} title={t('security_settings_title')} size="lg">
      <div className="flex gap-2" style={{ flexWrap: 'wrap', marginBottom: 16 }}>
        {([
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
            onClick={() => setSection(key)}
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

      {section === 'security' && (
        <div className="flex-col gap-3">
          <div className="section-card">
            <div className="field-label" style={{ marginBottom: 8 }}>Privacy & Visibility</div>
            {renderSwitch(
              settings.privacy.sendReadReceipts,
              () => onUpdateSettings({ privacy: { ...settings.privacy, sendReadReceipts: !settings.privacy.sendReadReceipts } }),
              'Send read receipts',
              'Ephemeral view-once items still notify when opened.',
            )}
            {renderSwitch(
              settings.privacy.hideOnlineStatus,
              () => onUpdateSettings({ privacy: { ...settings.privacy, hideOnlineStatus: !settings.privacy.hideOnlineStatus } }),
              'Hide online status & last seen',
            )}
            {renderSwitch(
              settings.privacy.disableTypingIndicator,
              () => onUpdateSettings({ privacy: { ...settings.privacy, disableTypingIndicator: !settings.privacy.disableTypingIndicator } }),
              'Disable typing indicator',
            )}
            {renderSwitch(
              settings.privacy.autoDownloadMedia,
              () => onUpdateSettings({ privacy: { ...settings.privacy, autoDownloadMedia: !settings.privacy.autoDownloadMedia } }),
              'Auto-download encrypted media',
            )}
          </div>

          <div className="section-card">
            <div className="field-label" style={{ marginBottom: 8 }}>App Lock & Browser Anti-Forensics</div>
            <div className="flex gap-2" style={{ marginBottom: 10 }}>
              <input
                type="password"
                className="input mono"
                inputMode="numeric"
                value={pinDraft}
                onChange={(e) => setPinDraft(e.target.value)}
                placeholder={settings.pinLockEnabled ? 'New PIN to change...' : 'Set 4–8 digit PIN'}
              />
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!pinDraft.trim()}
                onClick={async () => {
                  await onSetupPin(pinDraft.trim());
                  setPinDraft('');
                  showNotice('App Lock PIN updated.');
                }}
              >
                Save PIN
              </button>
              {settings.pinLockEnabled && (
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={async () => {
                    await onSetupPin(null);
                    showNotice('App Lock PIN disabled.');
                  }}
                >
                  Disable
                </button>
              )}
            </div>

            {renderSwitch(
              settings.biometricLockEnabled,
              async () => {
                const res = await onToggleWebAuthn(!settings.biometricLockEnabled);
                if (!res.ok) showNotice(res.error || 'WebAuthn unavailable');
              },
              'WebAuthn Biometric Unlock',
              'Use fingerprint / FaceID / platform passkey to unlock.',
            )}
            {renderSwitch(
              settings.panic.blurOnUnfocus,
              () => onUpdateSettings({ panic: { ...settings.panic, blurOnUnfocus: !settings.panic.blurOnUnfocus } }),
              'Blur-on-Blur Privacy Curtain',
              'Blurs messages & hides tab title whenever window loses focus or PrintScreen is pressed.',
            )}
            <button type="button" className="btn btn-secondary btn-sm" onClick={onToggleCamouflage} style={{ marginTop: 6 }}>
              <EyeOff size={14} /> Activate Stealth Tab Camouflage (Calculator Decoy)
            </button>
          </div>

          <div className="section-card">
            <div className="field-label" style={{ marginBottom: 8 }}>E2EE Keys & Low-Leak Mode</div>
            <div className="flex gap-2" style={{ flexWrap: 'wrap', marginBottom: 10 }}>
              <button type="button" className="btn btn-tonal btn-sm" onClick={() => void onRotatePreKeys().then(() => showNotice('PreKeys rotated.'))}>
                <RefreshCw size={14} /> Rotate Signed & One-Time PreKeys
              </button>
              <button type="button" className="btn btn-danger btn-sm" onClick={() => void onResetIdentityKeys()}>
                <KeyRound size={14} /> Regenerate Full Identity Key
              </button>
            </div>
            {renderSwitch(
              settings.proxy.disableCallsLowLeakMode,
              () => onUpdateSettings({ proxy: { ...settings.proxy, disableCallsLowLeakMode: !settings.proxy.disableCallsLowLeakMode } }),
              'Low-Leak Mode (Disable WebRTC Calls)',
              'Recommended over Tor Browser / strict VPN to prevent IP leaks.',
            )}
          </div>
        </div>
      )}

      {section === 'emergency' && (
        <div className="flex-col gap-3">
          <div className="section-card danger-card flex-col gap-3">
            <div className="flex items-center gap-2" style={{ fontWeight: 700, fontSize: 15 }}>
              <Flame size={18} /> Emergency Panic Triggers
            </div>

            <div className="field-group">
              <label className="field-label">Panic Code (Login / Search / Lock Screen)</label>
              <div className="flex gap-2">
                <input
                  type="password"
                  className="input"
                  value={panicCodeDraft}
                  onChange={(e) => setPanicCodeDraft(e.target.value)}
                  placeholder={settings.panic.panicCodeHash ? 'Configured (enter new to replace)' : 'Set secret wipe code'}
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={!panicCodeDraft.trim()}
                  onClick={async () => {
                    await onSetPanicCode(panicCodeDraft.trim());
                    setPanicCodeDraft('');
                    showNotice('Panic Code saved (SHA-256 salted hash).');
                  }}
                >
                  Save
                </button>
              </div>
            </div>

            <div className="field-group">
              <label className="field-label">Remote Kill Switch Phrase (Via Chat)</label>
              <div className="flex gap-2">
                <input
                  type="password"
                  className="input"
                  value={panicPhraseDraft}
                  onChange={(e) => setPanicPhraseDraft(e.target.value)}
                  placeholder={settings.panic.remoteKillCodeHash ? 'Configured (enter new to replace)' : 'Incoming trigger phrase'}
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={!panicPhraseDraft.trim()}
                  onClick={async () => {
                    await onSetPanicPhrase(panicPhraseDraft.trim());
                    setPanicPhraseDraft('');
                    showNotice('Remote Kill Switch saved.');
                  }}
                >
                  Save
                </button>
              </div>
            </div>

            <div className="field-group">
              <label className="field-label">Panic Hotkey</label>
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
              'Total Destruction (Delete Server Account)',
              'When triggered, panic also deletes your account on the server.',
            )}

            <button type="button" className="btn btn-danger-solid w-full" onClick={onTriggerPanic}>
              <Flame size={16} /> Execute Emergency Wipe Now
            </button>
          </div>

          <div className="section-card flex-col gap-2">
            <div className="flex justify-between">
              <label className="field-label">Dead Man's Switch (Inactivity Auto-Wipe)</label>
              <span className="mono" style={{ fontSize: 12 }}>
                {settings.panic.deadManSwitchDays === 0 ? 'Disabled' : `${settings.panic.deadManSwitchDays} days`}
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
              Evaluated on app launch in browsers (tabs cannot execute wipes while closed).
            </div>
          </div>
        </div>
      )}

      {section === 'appearance' && (
        <div className="flex-col gap-3">
          <div className="section-card flex-col gap-3">
            <div className="field-label">Theme</div>
            <div className="flex gap-2">
              {(['dark', 'oled', 'light'] as ThemeMode[]).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={`chip ${settings.theme === mode ? 'active' : ''}`}
                  style={{ flex: 1, justifyContent: 'center' }}
                  onClick={() => onUpdateSettings({ theme: mode })}
                >
                  {mode === 'oled' ? 'OLED Black' : mode === 'dark' ? 'Dark' : 'Light'}
                </button>
              ))}
            </div>

            <div className="field-label">Language</div>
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
              <Sparkles size={14} /> Open Wallpaper & AI Background Picker
            </button>
          </div>

          <div className="section-card flex-col gap-2">
            <div className="flex items-center justify-between">
              <span className="field-label">Glassmorphism Transparency Live Controls</span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => onUpdateSettings({ glass: { ...DEFAULT_GLASS } })}
              >
                Reset Defaults
              </button>
            </div>
            {([
              ['bgBlurRadius', 'Background Blur', 0, 30, 'px'],
              ['homeCardTransparency', 'Home Card Transparency', 0, 90, '%'],
              ['navBarTransparency', 'Bottom Nav Transparency', 0, 90, '%'],
              ['chatInputTransparency', 'Chat Input Transparency', 0, 90, '%'],
              ['toolbarTransparency', 'Toolbar Transparency', 0, 100, '%'],
              ['chatCardTransparency', 'Message Bubble Transparency', 0, 70, '%'],
              ['chatCardReflection', 'Glass Edge Reflection', 0, 100, '%'],
              ['chatCardStrokeWidth', 'Bubble Border Width', 0, 4, 'px'],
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
            <div className="field-label">Notifications</div>
            {renderSwitch(
              settings.notifications.enableDesktopNotifications,
              () =>
                onUpdateSettings({
                  notifications: {
                    ...settings.notifications,
                    enableDesktopNotifications: !settings.notifications.enableDesktopNotifications,
                  },
                }),
              'Desktop Notifications',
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
              'Show message preview in notifications',
              'Off by default for privacy ("Encrypted message").',
            )}
            <div className="field-group">
              <div className="flex justify-between" style={{ fontSize: 12 }}>
                <span>Mention chime duration</span>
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
            <div className="field-label flex items-center gap-1"><Mic size={13} /> Audio Transcription & AI</div>
            <select
              className="select"
              value={settings.transcriptionModel}
              onChange={(e) => onUpdateSettings({ transcriptionModel: e.target.value as TranscriptionModelId })}
            >
              <option value="vosk">Vosk IT (~45 MB tier)</option>
              <option value="whisper">Whisper Base (~148 MB tier)</option>
              <option value="whisper_small_q5">Whisper Small Q5 (Recommended)</option>
              <option value="whisper_small_q8">Whisper Small Q8</option>
              <option value="whisper_small">Whisper Small Full</option>
              <option value="whisper_turbo_q5">Whisper Large v3 Turbo Q5</option>
              <option value="hybrid">Hybrid (Vosk + Whisper)</option>
            </select>
            {renderSwitch(
              settings.allowWebSpeechFallback,
              () => onUpdateSettings({ allowWebSpeechFallback: !settings.allowWebSpeechFallback }),
              'Allow Web Speech API fallback',
              'Warning: may route audio through browser vendor servers.',
            )}
            <div className="field-group">
              <label className="field-label">Default Pollinations AI Model</label>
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
            <label className="field-label">Proxy / Backend Server URL</label>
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
                  showNotice('Server URL saved.');
                }}
              >
                Save
              </button>
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--color-on-surface-variant)' }}>
              {l(
                'Use "/cc-backend" for the local Vite proxy, the same-origin Altervista URL in production, or a self-hosted URL.',
                'Usa "/cc-backend" per il proxy Vite locale, l\'URL same-origin Altervista in produzione, oppure un server self-hosted.',
              )}
            </div>
          </div>

          <div className="grouped-card">
            <button type="button" className="grouped-row" onClick={onOpenChangelog}>
              <div className="grouped-row-text"><div className="grouped-row-title">What's New & Changelog</div></div>
            </button>
            <button type="button" className="grouped-row" onClick={onOpenBugReport}>
              <div className="grouped-row-text"><div className="grouped-row-title">Report a Problem / Suggest</div></div>
            </button>
            <button type="button" className="grouped-row" onClick={onClearCache}>
              <div className="grouped-row-text"><div className="grouped-row-title">Clear Encrypted Media Cache</div></div>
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
