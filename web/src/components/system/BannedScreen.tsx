import React from 'react';
import { ShieldOff } from 'lucide-react';
import { useI18n } from '../common/i18n';

interface BannedScreenProps {
  message?: string;
  onClose?: () => void;
  title?: string;
  closeLabel?: string;
}

export const BannedScreen: React.FC<BannedScreenProps> = ({
  message,
  onClose,
  title,
  closeLabel,
}) => {
  const { t } = useI18n();
  const resolvedTitle = title ?? t('banned_title');
  const resolvedMsg = message ?? t('banned_message');
  const resolvedClose = closeLabel ?? t('action_close_app');
  return (
    <div className="auth-page" style={{ textAlign: 'center' }}>
      <div className="auth-card flex-col items-center gap-4">
        <div
          style={{
            width: 88,
            height: 88,
            borderRadius: '50%',
            background: 'var(--color-error-container)',
            color: 'var(--color-on-error-container)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <ShieldOff size={44} />
        </div>
        <h1 style={{ margin: 0, fontSize: 24, fontWeight: 800, color: 'var(--color-error)', letterSpacing: '0.04em' }}>
          {resolvedTitle}
        </h1>
        <p style={{ margin: 0, color: 'var(--color-on-surface-variant)', lineHeight: 1.5 }}>{resolvedMsg}</p>
        <button
          type="button"
          className="btn btn-danger w-full"
          onClick={() => {
            if (onClose) onClose();
            else window.location.reload();
          }}
        >
          {resolvedClose}
        </button>
      </div>
    </div>
  );
};
