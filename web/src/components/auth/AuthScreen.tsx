import React, { useState } from 'react';
import { ArrowLeft, Eye, EyeOff, Globe, Loader2, Server, ShieldCheck } from 'lucide-react';
import type { LanguageCode } from '../../types';
import { DEFAULT_BACKEND_URL, getPasswordStrength } from '../common/format';
import { useI18n } from '../common/i18n';
import { Modal } from '../common/Modal';

export type AuthViewMode = 'welcome' | 'login' | 'register' | 'verify' | 'forgot' | 'reset';

interface AuthScreenProps {
  language: LanguageCode;
  onChangeLanguage: (lang: LanguageCode) => void;
  backendUrl: string;
  onChangeBackendUrl: (url: string) => void;
  onLogin: (email: string, password: string) => Promise<{ ok: boolean; error?: string; panic?: boolean }>;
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

  const { t } = useI18n();
  const it = language === 'it';
  const strength = getPasswordStrength(mode === 'reset' ? newPassword : password);
  const usernameOk = /^[A-Za-z0-9_.-]{3,32}$/.test(username.trim());

  const resetMessages = () => {
    setError(null);
    setInfo(null);
  };

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();
    if (!email.trim() || !password) {
      setError(it ? 'Inserisci email e password.' : 'Email and password are required.');
      return;
    }
    setBusy(true);
    try {
      const res = await onLogin(email.trim(), password);
      if (!res.ok && !res.panic) {
        setError(res.error || (it ? 'Credenziali non valide.' : 'Invalid credentials.'));
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRegisterSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();
    if (!usernameOk) {
      setError(it ? 'Username: 3-32 caratteri (lettere, numeri, _, ., -).' : 'Username must be 3-32 valid characters.');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setError(it ? 'Email non valida.' : 'Invalid email address.');
      return;
    }
    if (password.length < 6) {
      setError(it ? 'Password minima 6 caratteri.' : 'Password must be at least 6 characters.');
      return;
    }
    setBusy(true);
    try {
      const res = await onRegisterRequestCode(username.trim(), email.trim(), password);
      if (res.ok) {
        setCode('');
        setMode('verify');
        setInfo(it ? 'Codice di verifica inviato via email.' : 'Verification code sent to your email.');
      } else {
        setError(res.error || (it ? 'Errore registrazione.' : 'Registration failed.'));
      }
    } finally {
      setBusy(false);
    }
  };

  const handleVerifySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();
    if (!/^\d{6}$/.test(code.trim())) {
      setError(it ? 'Il codice deve essere di 6 cifre.' : 'Code must be 6 digits.');
      return;
    }
    setBusy(true);
    try {
      const res = await onRegisterVerifyCode(username.trim(), email.trim(), password, code.trim());
      if (res.ok) {
        setInfo(it ? 'Account verificato! Ora puoi accedere.' : 'Account verified! You can now log in.');
        setMode('login');
      } else {
        setError(res.error || (it ? 'Codice errato.' : 'Invalid code.'));
      }
    } finally {
      setBusy(false);
    }
  };

  const handleForgotSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setError(it ? 'Inserisci un email valida.' : 'Enter a valid email.');
      return;
    }
    setBusy(true);
    try {
      const res = await onForgotPassword(email.trim());
      if (res.ok) {
        setCode('');
        setMode('reset');
        setInfo(it ? 'Codice di recupero inviato via email.' : 'Recovery code sent to your email.');
      } else {
        setError(res.error || (it ? 'Errore invio codice.' : 'Failed to send code.'));
      }
    } finally {
      setBusy(false);
    }
  };

  const handleResetSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();
    if (!/^\d{6}$/.test(code.trim())) {
      setError(it ? 'Il codice deve essere di 6 cifre.' : 'Code must be 6 digits.');
      return;
    }
    if (newPassword.length < 6) {
      setError(it ? 'La nuova password deve avere almeno 6 caratteri.' : 'Password must be at least 6 characters.');
      return;
    }
    setBusy(true);
    try {
      const res = await onResetPassword(email.trim(), code.trim(), newPassword);
      if (res.ok) {
        setInfo(it ? 'Password aggiornata. Effettua il login.' : 'Password updated. Please log in.');
        setPassword('');
        setMode('login');
      } else {
        setError(res.error || (it ? 'Reset fallito.' : 'Reset failed.'));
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
          title="Language"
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
          title={it ? 'Impostazioni server / proxy' : 'Server / Proxy settings'}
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
              setMode(mode === 'verify' ? 'register' : mode === 'reset' ? 'forgot' : 'welcome');
            }}
            style={{ marginBottom: 8, marginLeft: -8 }}
          >
            <ArrowLeft size={16} /> {it ? 'Indietro' : 'Back'}
          </button>
        )}

        <img src="./icon-192.png" alt="CryptionChat" className="auth-logo" />

        {mode === 'welcome' && (
          <div className="flex-col gap-3" style={{ textAlign: 'center' }}>
            <h1 style={{ margin: 0, fontSize: 24, fontWeight: 700 }}>
              {t('auth_welcome')}
            </h1>
            <p style={{ margin: 0, fontSize: 13, color: 'var(--color-on-surface-variant)' }}>
              {it
                ? 'Messaggistica Zero-Knowledge crittografata End-to-End (X3DH + Double Ratchet)'
                : 'Zero-Knowledge End-to-End Encrypted Messaging (X3DH + Double Ratchet)'}
            </p>
            <div className="flex items-center justify-center gap-2" style={{ marginTop: 4 }}>
              <span className="badge badge-verified">
                <ShieldCheck size={12} /> E2EE v2 · P-256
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

        {mode === 'login' && (
          <form onSubmit={handleLoginSubmit} className="flex-col gap-3" style={{ marginTop: 16 }}>
            <h2 style={{ margin: 0, fontSize: 19, textAlign: 'center' }}>{it ? 'Accedi' : 'Log In'}</h2>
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
              {it ? 'Accedi' : 'Log In'}
            </button>
          </form>
        )}

        {mode === 'register' && (
          <form onSubmit={handleRegisterSubmit} className="flex-col gap-3" style={{ marginTop: 16 }}>
            <h2 style={{ margin: 0, fontSize: 19, textAlign: 'center' }}>{it ? 'Registrati' : 'Create Account'}</h2>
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
                    ? it ? '✓ Formato valido' : '✓ Valid format'
                    : it ? '3-32 caratteri (a-z, 0-9, _, ., -)' : '3-32 chars (a-z, 0-9, _, ., -)'}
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
              {it ? 'Invia codice di verifica' : 'Send Verification Code'}
            </button>
          </form>
        )}

        {mode === 'verify' && (
          <form onSubmit={handleVerifySubmit} className="flex-col gap-3" style={{ marginTop: 16 }}>
            <h2 style={{ margin: 0, fontSize: 19, textAlign: 'center' }}>{t('verify_account_title')}</h2>
            <p style={{ margin: 0, fontSize: 12.5, color: 'var(--color-on-surface-variant)', textAlign: 'center' }}>
              {it ? `Inserisci il codice a 6 cifre inviato a ${email}` : `Enter the 6-digit code sent to ${email}`}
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
              {it ? 'Verifica e Registrati' : 'Verify and Sign Up'}
            </button>
          </form>
        )}

        {mode === 'forgot' && (
          <form onSubmit={handleForgotSubmit} className="flex-col gap-3" style={{ marginTop: 16 }}>
            <h2 style={{ margin: 0, fontSize: 19, textAlign: 'center' }}>
              {t('title_forgot_password')}
            </h2>
            <p style={{ margin: 0, fontSize: 12.5, color: 'var(--color-on-surface-variant)', textAlign: 'center' }}>
              {it
                ? 'Inserisci la tua email per ricevere un codice di recupero a 6 cifre.'
                : 'Enter your email address to receive a 6-digit recovery code.'}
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
              {it ? 'Invia codice' : 'Send Code'}
            </button>
          </form>
        )}

        {mode === 'reset' && (
          <form onSubmit={handleResetSubmit} className="flex-col gap-3" style={{ marginTop: 16 }}>
            <h2 style={{ margin: 0, fontSize: 19, textAlign: 'center' }}>
              {t('reset_password_title')}
            </h2>
            <div className="field-group">
              <label className="field-label">{it ? 'Codice di recupero (6 cifre)' : 'Recovery code (6 digits)'}</label>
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
              <label className="field-label">{it ? 'Nuova password' : 'New password'}</label>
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
              {it ? 'Reimposta Password' : 'Reset Password'}
            </button>
          </form>
        )}
      </div>

      <Modal
        open={serverOpen}
        onClose={() => setServerOpen(false)}
        title={it ? 'Server Backend / Proxy' : 'Backend Server / Proxy'}
        size="sm"
        footer={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => setServerDraft(DEFAULT_BACKEND_URL)}>
              Reset Default
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                onChangeBackendUrl(serverDraft.trim() || DEFAULT_BACKEND_URL);
                setServerOpen(false);
              }}
            >
              {it ? 'Salva' : 'Save'}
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
            {it
              ? 'Usa "/cc-backend" per il proxy Vite locale (dev/preview), l\'URL same-origin Altervista in produzione, oppure un server self-hosted.'
              : 'Use "/cc-backend" for the local Vite proxy (dev/preview), the same-origin Altervista URL in production, or a self-hosted CORS-enabled URL.'}
          </p>
        </div>
      </Modal>
    </div>
  );
};
