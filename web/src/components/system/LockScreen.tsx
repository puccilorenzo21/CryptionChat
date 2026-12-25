import React, { useEffect, useState } from 'react';
import { Delete, Fingerprint, Lock } from 'lucide-react';
import { useI18n } from '../common/i18n';

interface LockScreenProps {
  username?: string;
  pinEnabled: boolean;
  biometricEnabled: boolean;
  onUnlockPin: (pin: string) => Promise<'ok' | 'panic' | 'invalid'>;
  onUnlockBiometric: () => Promise<boolean>;
  onPanicLogout?: () => void;
  title?: string;
  subtitle?: string;
}

export const LockScreen: React.FC<LockScreenProps> = ({
  username,
  pinEnabled,
  biometricEnabled,
  onUnlockPin,
  onUnlockBiometric,
  onPanicLogout,
  title,
  subtitle,
}) => {
  const { t, l } = useI18n();
  const resolvedTitle = title ?? t('web_lock_pin_title');
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const trySubmit = async (candidate: string) => {
    if (!candidate || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await onUnlockPin(candidate);
      if (res === 'invalid') {
        setError('Invalid PIN');
        setPin('');
      } else if (res === 'panic') {
        setPin('');
      }
    } finally {
      setBusy(false);
    }
  };

  const pressDigit = (d: string) => {
    if (busy || pin.length >= 12) return;
    const next = pin + d;
    setPin(next);
    setError(null);
  };

  const handleBiometric = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const ok = await onUnlockBiometric();
      if (!ok) setError('Biometric verification failed or cancelled');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (biometricEnabled && !pinEnabled) {
      const t = window.setTimeout(() => {
        void handleBiometric();
      }, 200);
      return () => window.clearTimeout(t);
    }
  }, [biometricEnabled, pinEnabled]);

  useEffect(() => {
    if (!pinEnabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (/^[0-9]$/.test(e.key)) {
        setPin((p) => (p.length < 12 ? p + e.key : p));
        setError(null);
      } else if (e.key === 'Backspace') {
        setPin((p) => p.slice(0, -1));
      } else if (e.key === 'Enter' && pin.length > 0) {
        void trySubmit(pin);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pinEnabled, pin, busy]);

  const dotsCount = Math.max(4, Math.min(8, pin.length || 4));

  return (
    <div className="lock-screen-overlay" role="dialog" aria-modal="true">
      <div className="flex-col items-center gap-2" style={{ textAlign: 'center', maxWidth: 360 }}>
        <div
          style={{
            width: 68,
            height: 68,
            borderRadius: 22,
            background: 'var(--color-primary-container)',
            color: 'var(--color-on-primary-container)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            marginBottom: 8,
          }}
        >
          <Lock size={32} />
        </div>
        <h1 style={{ margin: 0, fontSize: 22, fontWeight: 700 }}>{resolvedTitle}</h1>
        <p style={{ margin: 0, fontSize: 13, color: 'var(--color-on-surface-variant)' }}>
          {subtitle || (username ? `@${username}` : l('Enter your PIN or use biometrics to unlock', 'Inserisci il PIN o usa la biometria per sbloccare'))}
        </p>

        {pinEnabled && (
          <>
            <div className="pin-dots">
              {Array.from({ length: dotsCount }).map((_, i) => (
                <span key={i} className={`pin-dot ${i < pin.length ? 'filled' : ''}`} />
              ))}
            </div>
            {error && (
              <div style={{ color: 'var(--color-error)', fontSize: 13, fontWeight: 600, marginBottom: 10 }}>
                {error}
              </div>
            )}
            <div className="pin-pad">
              {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => (
                <button key={d} type="button" className="pin-key" onClick={() => pressDigit(d)}>
                  {d}
                </button>
              ))}
              <button
                type="button"
                className="pin-key"
                onClick={() => setPin((p) => p.slice(0, -1))}
                aria-label="Backspace"
              >
                <Delete size={22} />
              </button>
              <button type="button" className="pin-key" onClick={() => pressDigit('0')}>
                0
              </button>
              <button
                type="button"
                className="pin-key"
                onClick={() => void trySubmit(pin)}
                style={{ background: 'var(--color-primary)', color: 'var(--color-on-primary)', fontSize: 15 }}
                disabled={!pin.length || busy}
              >
                OK
              </button>
            </div>
          </>
        )}

        {biometricEnabled && (
          <button
            type="button"
            className="btn btn-tonal"
            onClick={() => void handleBiometric()}
            disabled={busy}
            style={{ marginTop: 22 }}
          >
            <Fingerprint size={20} /> {l('Unlock with Biometrics / Passkey', 'Sblocca con Biometria / Passkey')}
          </button>
        )}

        {!pinEnabled && error && (
          <div style={{ color: 'var(--color-error)', fontSize: 13, marginTop: 10 }}>{error}</div>
        )}

        {onPanicLogout && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onPanicLogout}
            style={{ marginTop: 18, color: 'var(--color-error)' }}
          >
            {l('Sign out & Lock', 'Esci e Blocca')}
          </button>
        )}
      </div>
    </div>
  );
};
