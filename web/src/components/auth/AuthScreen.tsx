import React, { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { ArrowLeft, Eye, EyeOff, Globe, Loader2, QrCode, RefreshCw, Server, ShieldCheck, Smartphone } from 'lucide-react';
import type { LanguageCode } from '../../types';
import { DEFAULT_BACKEND_URL, getPasswordStrength } from '../common/format';
import { useI18n } from '../common/i18n';
import { Modal } from '../common/Modal';

export type AuthViewMode = 'welcome' | 'login' | 'qr_login' | 'register' | 'verify' | 'forgot' | 'reset';

export interface QrLinkSession {
  pairId: string;
  pollSecret: string;
  qrUri: string;
  fingerprintShort: string;
  expiresAtMs: number;
}

interface AuthScreenProps {
  language: LanguageCode;
  onChangeLanguage: (lang: LanguageCode) => void;
  backendUrl: string;
  onChangeBackendUrl: (url: string) => void;
  onLogin: (email: string, password: string) => Promise<{ ok: boolean; error?: string; panic?: boolean }>;
  onInitQrLink?: () => Promise<QrLinkSession>;
  onPollQrLink?: (session: QrLinkSession) => Promise<'pending' | 'approved' | 'expired'>;
  onCancelQrLink?: () => void;
  onRegisterRequestCode: (username: string, email: string, password: string) => Promise<{ ok: boolean; error?: string }>;
  onRegisterVerifyCode: (username: string, email: string, password: string, code: string) => Promise<{ ok: boolean; error?: string }>;
  onForgotPassword: (email: string) => Promise<{ ok: boolean; error?: string }>;
  onResetPassword: (email: string, code: string, newPassword: string) => Promise<{ ok: boolean; error?: string }>;
  t?: (key: string, fallback?: string) => string;
}

export const AuthScreen: React.FC<AuthScreenProps> = ({
  language,
  onChangeLanguage,
  backendUrl,
  onChangeBackendUrl,
  onLogin,
  onInitQrLink,
  onPollQrLink,
  onCancelQrLink,
  onRegisterRequestCode,
  onRegisterVerifyCode,
  onForgotPassword,
  onResetPassword,
}) => {
  const [mode, setMode] = useState<AuthViewMode>('welcome');
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [code, setCode] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [serverOpen, setServerOpen] = useState(false);
  const [serverDraft, setServerDraft] = useState(backendUrl);

  // QR Device Link state
  const [qrSession, setQrSession] = useState<QrLinkSession | null>(null);
  const [qrImg, setQrImg] = useState<string | null>(null);
  const [qrStatus, setQrStatus] = useState<'idle' | 'loading' | 'pending' | 'expired' | 'error'>('idle');
  const [qrRemainingSec, setQrRemainingSec] = useState(0);
  const qrPollRef = useRef<number | null>(null);

  const { t, l } = useI18n();
  const strength = getPasswordStrength(mode === 'reset' ? newPassword : password);
  const usernameOk = /^[A-Za-z0-9_.-]{3,32}$/.test(username.trim());

  const resetMessages = () => {
    setError(null);
    setInfo(null);
  };

  const startQrLink = async () => {
    if (!onInitQrLink) return;
    if (qrPollRef.current) {
      window.clearInterval(qrPollRef.current);
      qrPollRef.current = null;
    }
    setQrStatus('loading');
    setQrSession(null);
    setQrImg(null);
    setError(null);
    try {
      const sess = await onInitQrLink();
      setQrSession(sess);
      const dataUrl = await QRCode.toDataURL(sess.qrUri, { width: 224, margin: 2 });
      setQrImg(dataUrl);
      setQrStatus('pending');
      setQrRemainingSec(Math.max(0, Math.floor((sess.expiresAtMs - Date.now()) / 1000)));
    } catch (err) {
      setQrStatus('error');
      setError(err instanceof Error ? err.message : l('Failed to initialize QR link.', 'Impossibile generare il codice QR.'));
    }
  };

  useEffect(() => {
    if (mode !== 'qr_login' || !onInitQrLink) {
      if (qrPollRef.current) {
        window.clearInterval(qrPollRef.current);
        qrPollRef.current = null;
      }
      return;
    }
    if (qrStatus === 'idle') void startQrLink();
  }, [mode, onInitQrLink]);

  useEffect(() => {
    if (mode !== 'qr_login' || !qrSession || qrStatus !== 'pending') return;
    const countdownId = window.setInterval(() => {
      const rem = Math.max(0, Math.floor((qrSession.expiresAtMs - Date.now()) / 1000));
      setQrRemainingSec(rem);
      if (rem === 0) setQrStatus('expired');
    }, 1000);

    let polling = false;
    qrPollRef.current = window.setInterval(() => {
      if (!onPollQrLink || polling) return;
      polling = true;
      void onPollQrLink(qrSession)
        .then((res) => {
          if (res === 'expired') setQrStatus('expired');
          else if (res === 'approved') {
            if (qrPollRef.current) window.clearInterval(qrPollRef.current);
            setInfo(l('Device linked! Signing you in...', 'Dispositivo collegato! Accesso in corso...'));
          }
        })
        .catch(() => {
          // keep polling until expiry
        })
        .finally(() => {
          polling = false;
        });
    }, 2500);

    return () => {
      window.clearInterval(countdownId);
      if (qrPollRef.current) {
        window.clearInterval(qrPollRef.current);
        qrPollRef.current = null;
      }
    };
  }, [mode, qrSession, qrStatus, onPollQrLink, l]);

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();
    if (!email.trim() || !password) {
      setError(l('Email and password are required.', 'Inserisci email e password.'));
      return;
    }
    setBusy(true);
    try {
      const res = await onLogin(email.trim(), password);
      if (!res.ok && !res.panic) {
        setError(res.error || l('Invalid credentials.', 'Credenziali non valide.'));
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRegisterSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();
    if (!usernameOk) {
      setError(l('Username must be 3-32 valid characters.', 'Username: 3-32 caratteri (lettere, numeri, _, ., -).'));
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setError(l('Invalid email address.', 'Email non valida.'));
      return;
    }
    if (password.length < 8) {
      setError(l('Password must be at least 8 characters.', 'Password minima 8 caratteri.'));
      return;
    }
    setBusy(true);
    try {
      const res = await onRegisterRequestCode(username.trim(), email.trim(), password);
      if (res.ok) {
        setCode('');
        setMode('verify');
        setInfo(l('Verification code sent to your email.', 'Codice di verifica inviato via email.'));
      } else {
        setError(res.error || l('Registration failed.', 'Errore registrazione.'));
      }
    } finally {
      setBusy(false);
    }
  };

  const handleVerifySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();
    if (!/^\d{6}$/.test(code.trim())) {
      setError(l('Code must be 6 digits.', 'Il codice deve essere di 6 cifre.'));
      return;
    }
    setBusy(true);
    try {
      const res = await onRegisterVerifyCode(username.trim(), email.trim(), password, code.trim());
      if (res.ok) {
        setInfo(l('Account verified! You can now log in.', 'Account verificato! Ora puoi accedere.'));
        setMode('login');
      } else {
        setError(res.error || l('Invalid code.', 'Codice errato.'));
      }
    } finally {
      setBusy(false);
    }
  };

  const handleForgotSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setError(l('Enter a valid email.', 'Inserisci un email valida.'));
      return;
    }
    setBusy(true);
    try {
      const res = await onForgotPassword(email.trim());
      if (res.ok) {
        setCode('');
        setMode('reset');
        setInfo(l('Recovery code sent to your email.', 'Codice di recupero inviato via email.'));
      } else {
        setError(res.error || l('Failed to send code.', 'Errore invio codice.'));
      }
    } finally {
      setBusy(false);
    }
  };

  const handleResetSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();
    if (!/^\d{6}$/.test(code.trim())) {
      setError(l('Code must be 6 digits.', 'Il codice deve essere di 6 cifre.'));
      return;
    }
    if (newPassword.length < 8) {
      setError(l('Password must be at least 8 characters.', 'La nuova password deve avere almeno 8 caratteri.'));
      return;
    }
    setBusy(true);
    try {
      const res = await onResetPassword(email.trim(), code.trim(), newPassword);
      if (res.ok) {
        setInfo(l('Password updated. Please log in.', 'Password aggiornata. Effettua il login.'));
        setPassword('');
        setMode('login');
      } else {
        setError(res.error || l('Reset failed.', 'Reset fallito.'));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-page">
      <div className="auth-topbar">
        <button
          type="button"
          className="chip"
          onClick={() => onChangeLanguage(language === 'it' ? 'en' : 'it')}
          title={l('Language', 'Lingua')}
        >
          <Globe size={14} /> {language.toUpperCase()}
        </button>
        <button
          type="button"
          className="icon-btn"
          onClick={() => {
            setServerDraft(backendUrl);
            setServerOpen(true);
          }}
          title={l('Server / Proxy settings', 'Impostazioni server / proxy')}
        >
          <Server size={18} />
        </button>
      </div>

      <div className="auth-card">
        {mode !== 'welcome' && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              resetMessages();
              if (mode === 'qr_login') onCancelQrLink?.();
              setQrStatus('idle');
              setMode(mode === 'verify' ? 'register' : mode === 'reset' ? 'forgot' : 'welcome');
            }}
            style={{ marginBottom: 8, marginLeft: -8 }}
          >
            <ArrowLeft size={16} /> {l('Back', 'Indietro')}
          </button>
        )}

        <img src="./icon-192.png" alt="CryptionChat" className="auth-logo" />

        {mode === 'welcome' && (
          <div className="flex-col gap-3" style={{ textAlign: 'center' }}>
            <h1 style={{ margin: 0, fontSize: 24, fontWeight: 700 }}>
              {t('auth_welcome')}
            </h1>
            <p style={{ margin: 0, fontSize: 13, color: 'var(--color-on-surface-variant)' }}>
              {l(
                'Zero-Knowledge End-to-End Encrypted Messaging (X3DH + Double Ratchet)',
                'Messaggistica Zero-Knowledge crittografata End-to-End (X3DH + Double Ratchet)',
              )}
            </p>
            <div className="flex items-center justify-center gap-2" style={{ marginTop: 4 }}>
              <span className="badge badge-verified">
                <ShieldCheck size={12} /> E2EE v2 · {l('Multi-Device', 'Multi-Dispositivo')}
              </span>
            </div>
            <div className="flex-col gap-2" style={{ marginTop: 14 }}>
              <button
                type="button"
                className="btn btn-primary w-full"
                onClick={() => {
                  resetMessages();
                  setMode('login');
                }}
              >
                {t('action_login')}
              </button>
              {onInitQrLink && (
                <button
                  type="button"
                  className="btn btn-tonal w-full"
                  onClick={() => {
                    resetMessages();
                    setQrStatus('idle');
                    setMode('qr_login');
                  }}
                >
                  <QrCode size={16} /> {l('Link with QR from phone', 'Collega con QR dal telefono')}
                </button>
              )}
              <button
                type="button"
                className="btn btn-outlined w-full"
                onClick={() => {
                  resetMessages();
                  setMode('register');
                }}
              >
                {t('action_register')}
              </button>
            </div>
          </div>
        )}

        {(mode === 'login' || mode === 'qr_login') && onInitQrLink && (
          <div className="flex gap-2" style={{ marginTop: 14 }}>
            <button
              type="button"
              className={`chip ${mode === 'login' ? 'active' : ''}`}
              style={{ flex: 1, justifyContent: 'center' }}
              onClick={() => {
                resetMessages();
                if (mode === 'qr_login') onCancelQrLink?.();
                setMode('login');
              }}
            >
              Email & Password
            </button>
            <button
              type="button"
              className={`chip ${mode === 'qr_login' ? 'active' : ''}`}
              style={{ flex: 1, justifyContent: 'center' }}
              onClick={() => {
                resetMessages();
                setQrStatus('idle');
                setMode('qr_login');
              }}
            >
              <QrCode size={13} /> {l('Link QR', 'QR Telefono')}
            </button>
          </div>
        )}

        {error && (
          <div
            style={{
              marginTop: 12,
              padding: '9px 12px',
              borderRadius: 12,
              background: 'var(--color-error-container)',
              color: 'var(--color-on-error-container)',
              fontSize: 12.5,
              fontWeight: 600,
            }}
          >
            {error}
          </div>
        )}
        {info && (
          <div
            style={{
              marginTop: 12,
              padding: '9px 12px',
              borderRadius: 12,
              background: 'var(--cc-verified-bg)',
              color: 'var(--cc-verified)',
              fontSize: 12.5,
              fontWeight: 600,
            }}
          >
            {info}
          </div>
        )}

        {mode === 'qr_login' && (
          <div className="flex-col items-center gap-3" style={{ marginTop: 16, textAlign: 'center' }}>
            <div className="flex items-center gap-2" style={{ fontSize: 13.5, fontWeight: 600 }}>
              <Smartphone size={16} color="var(--color-primary)" />
              {l('Scan from CryptionChat Android', 'Scansiona da CryptionChat Android')}
            </div>
            <div style={{ fontSize: 12, color: 'var(--color-on-surface-variant)', lineHeight: 1.45 }}>
              {l(
                'Open Settings → Linked Devices → Link Web Device on your phone and scan this QR code.',
                'Sul telefono apri Impostazioni → Dispositivi collegati → Collega dispositivo Web e inquadra il QR.',
              )}
            </div>

            {qrStatus === 'loading' && (
              <div style={{ padding: 48 }}>
                <Loader2 size={28} className="spin" />
              </div>
            )}

            {qrImg && qrStatus === 'pending' && (
              <>
                <div style={{ padding: 12, borderRadius: 18, background: '#FFFFFF', display: 'inline-flex' }}>
                  <img src={qrImg} alt={l('Device linking QR', 'QR collegamento dispositivo')} style={{ width: 212, height: 212 }} />
                </div>
                {qrSession?.fingerprintShort && (
                  <div className="section-card" style={{ marginBottom: 0, width: '100%', padding: '8px 12px' }}>
                    <div className="field-label">{l('Device Fingerprint', 'Impronta dispositivo')}</div>
                    <div className="mono" style={{ fontSize: 14, fontWeight: 700, letterSpacing: '0.08em' }}>
                      {qrSession.fingerprintShort}
                    </div>
                  </div>
                )}
                <div className="mono" style={{ fontSize: 12, color: 'var(--color-on-surface-variant)' }}>
                  {l('Expires in', 'Scade tra')} {Math.floor(qrRemainingSec / 60)}:{String(qrRemainingSec % 60).padStart(2, '0')}
                </div>
              </>
            )}

            {(qrStatus === 'expired' || qrStatus === 'error') && (
              <button type="button" className="btn btn-primary w-full" onClick={() => void startQrLink()}>
                <RefreshCw size={15} /> {l('Generate New QR Code', 'Genera nuovo codice QR')}
              </button>
            )}
          </div>
        )}

        {mode === 'login' && (
          <form onSubmit={handleLoginSubmit} className="flex-col gap-3" style={{ marginTop: 16 }}>
            <h2 style={{ margin: 0, fontSize: 19, textAlign: 'center' }}>{l('Log In', 'Accedi')}</h2>
            <div className="field-group">
              <label className="field-label">Email</label>
              <input
                type="email"
                className="input"
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@example.com"
                required
              />
            </div>
            <div className="field-group">
              <label className="field-label">Password</label>
              <div className="input-with-icon">
                <input
                  type={showPw ? 'text' : 'password'}
                  className="input"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  required
                />
                <button type="button" className="icon-btn icon-btn-sm input-trailing" onClick={() => setShowPw((s) => !s)}>
                  {showPw ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            </div>
            <div style={{ textAlign: 'right' }}>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  resetMessages();
                  setMode('forgot');
                }}
              >
                {t('action_forgot_password')}
              </button>
            </div>
            <button type="submit" className="btn btn-primary w-full" disabled={busy}>
              {busy && <Loader2 size={16} className="spin" />}
              {l('Log In', 'Accedi')}
            </button>
          </form>
        )}

        {mode === 'register' && (
          <form onSubmit={handleRegisterSubmit} className="flex-col gap-3" style={{ marginTop: 16 }}>
            <h2 style={{ margin: 0, fontSize: 19, textAlign: 'center' }}>{l('Create Account', 'Registrati')}</h2>
            <div className="field-group">
              <label className="field-label">Username</label>
              <input
                type="text"
                className="input"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="alice_e2ee"
                required
              />
              {username.trim().length > 0 && (
                <span style={{ fontSize: 11, color: usernameOk ? 'var(--cc-verified)' : 'var(--color-error)' }}>
                  {usernameOk
                    ? l('✓ Valid format', '✓ Formato valido')
                    : l('3-32 chars (a-z, 0-9, _, ., -)', '3-32 caratteri (a-z, 0-9, _, ., -)')}
                </span>
              )}
            </div>
            <div className="field-group">
              <label className="field-label">Email</label>
              <input
                type="email"
                className="input"
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@example.com"
                required
              />
            </div>
            <div className="field-group">
              <label className="field-label">Password</label>
              <div className="input-with-icon">
                <input
                  type={showPw ? 'text' : 'password'}
                  className="input"
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  required
                />
                <button type="button" className="icon-btn icon-btn-sm input-trailing" onClick={() => setShowPw((s) => !s)}>
                  {showPw ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
              {password.length > 0 && (
                <div>
                  <div className="strength-bars">
                    {[1, 2, 3, 4].map((n) => (
                      <span key={n} className={`strength-bar ${n <= strength.score ? `s${strength.score}` : ''}`} />
                    ))}
                  </div>
                  <span style={{ fontSize: 11, color: 'var(--color-on-surface-variant)' }}>{strength.label}</span>
                </div>
              )}
            </div>
            <button type="submit" className="btn btn-primary w-full" disabled={busy}>
              {busy && <Loader2 size={16} className="spin" />}
              {l('Send Verification Code', 'Invia codice di verifica')}
            </button>
          </form>
        )}

        {mode === 'verify' && (
          <form onSubmit={handleVerifySubmit} className="flex-col gap-3" style={{ marginTop: 16 }}>
            <h2 style={{ margin: 0, fontSize: 19, textAlign: 'center' }}>{t('verify_account_title')}</h2>
            <p style={{ margin: 0, fontSize: 12.5, color: 'var(--color-on-surface-variant)', textAlign: 'center' }}>
              {l(`Enter the 6-digit code sent to ${email}`, `Inserisci il codice a 6 cifre inviato a ${email}`)}
            </p>
            <input
              type="text"
              inputMode="numeric"
              maxLength={6}
              className="input mono"
              style={{ textAlign: 'center', fontSize: 22, letterSpacing: '0.28em' }}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="000000"
              required
            />
            <button type="submit" className="btn btn-primary w-full" disabled={busy}>
              {busy && <Loader2 size={16} className="spin" />}
              {l('Verify and Sign Up', 'Verifica e Registrati')}
            </button>
          </form>
        )}

        {mode === 'forgot' && (
          <form onSubmit={handleForgotSubmit} className="flex-col gap-3" style={{ marginTop: 16 }}>
            <h2 style={{ margin: 0, fontSize: 19, textAlign: 'center' }}>
              {t('title_forgot_password')}
            </h2>
            <p style={{ margin: 0, fontSize: 12.5, color: 'var(--color-on-surface-variant)', textAlign: 'center' }}>
              {l(
                'Enter your email address to receive a 6-digit recovery code.',
                'Inserisci la tua email per ricevere un codice di recupero a 6 cifre.',
              )}
            </p>
            <input
              type="email"
              className="input"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="name@example.com"
              required
            />
            <button type="submit" className="btn btn-primary w-full" disabled={busy}>
              {busy && <Loader2 size={16} className="spin" />}
              {l('Send Code', 'Invia codice')}
            </button>
          </form>
        )}

        {mode === 'reset' && (
          <form onSubmit={handleResetSubmit} className="flex-col gap-3" style={{ marginTop: 16 }}>
            <h2 style={{ margin: 0, fontSize: 19, textAlign: 'center' }}>
              {t('reset_password_title')}
            </h2>
            <div className="field-group">
              <label className="field-label">{l('Recovery code (6 digits)', 'Codice di recupero (6 cifre)')}</label>
              <input
                type="text"
                inputMode="numeric"
                maxLength={6}
                className="input mono"
                style={{ textAlign: 'center', fontSize: 18, letterSpacing: '0.2em' }}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="000000"
                required
              />
            </div>
            <div className="field-group">
              <label className="field-label">{l('New password', 'Nuova password')}</label>
              <input
                type={showPw ? 'text' : 'password'}
                className="input"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="••••••••"
                required
              />
              {newPassword.length > 0 && (
                <div className="strength-bars">
                  {[1, 2, 3, 4].map((n) => (
                    <span key={n} className={`strength-bar ${n <= strength.score ? `s${strength.score}` : ''}`} />
                  ))}
                </div>
              )}
            </div>
            <button type="submit" className="btn btn-primary w-full" disabled={busy}>
              {busy && <Loader2 size={16} className="spin" />}
              {l('Reset Password', 'Reimposta Password')}
            </button>
          </form>
        )}
      </div>

      <Modal
        open={serverOpen}
        onClose={() => setServerOpen(false)}
        title={l('Backend Server / Proxy', 'Server Backend / Proxy')}
        size="sm"
        footer={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => setServerDraft(DEFAULT_BACKEND_URL)}>
              {l('Reset Default', 'Ripristina Default')}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                onChangeBackendUrl(serverDraft.trim() || DEFAULT_BACKEND_URL);
                setServerOpen(false);
              }}
            >
              {l('Save', 'Salva')}
            </button>
          </>
        }
      >
        <div className="field-group">
          <label className="field-label">API Base URL</label>
          <input
            type="text"
            className="input mono"
            value={serverDraft}
            onChange={(e) => setServerDraft(e.target.value)}
            placeholder={DEFAULT_BACKEND_URL}
          />
          <p style={{ margin: '6px 0 0', fontSize: 12, color: 'var(--color-on-surface-variant)' }}>
            {l(
              'Use "/cc-backend" for the local Vite proxy (dev/preview), the same-origin Altervista URL in production, or a self-hosted CORS-enabled URL.',
              'Usa "/cc-backend" per il proxy Vite locale (dev/preview), l\'URL same-origin Altervista in produzione, oppure un server self-hosted.',
            )}
          </p>
        </div>
      </Modal>
    </div>
  );
};
