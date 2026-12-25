import React from 'react';
import { RefreshCw, Wrench } from 'lucide-react';
import { useI18n } from '../common/i18n';

interface MaintenanceScreenProps {
  message?: string;
  onRetry?: () => void;
  checking?: boolean;
  title?: string;
  retryLabel?: string;
}

export const MaintenanceScreen: React.FC<MaintenanceScreenProps> = ({
  message,
  onRetry,
  checking = false,
  title,
  retryLabel,
}) => {
  const { t, l } = useI18n();
  const resolvedTitle = title ?? t('maintenance_title');
  const resolvedMsg = message ?? t('maintenance_default_message');
  const resolvedRetry = retryLabel ?? l('Check Status', 'Controlla Stato');
  return (
    <div className="auth-page" style={{ textAlign: 'center' }}>
      <div className="auth-card flex-col items-center gap-4">
        <div
          style={{
            width: 80,
            height: 80,
            borderRadius: '50%',
            background: 'var(--color-primary-container)',
            color: 'var(--color-on-primary-container)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <Wrench size={40} />
        </div>
        <h1 style={{ margin: 0, fontSize: 22, fontWeight: 700 }}>{resolvedTitle}</h1>
        <p style={{ margin: 0, color: 'var(--color-on-surface-variant)', lineHeight: 1.55 }}>{resolvedMsg}</p>
        <div style={{ fontSize: 12, color: 'var(--color-on-surface-variant)' }}>
          {l('Auto-checking every 15 seconds...', 'Controllo automatico ogni 15 secondi...')}
        </div>
        {onRetry && (
          <button type="button" className="btn btn-primary w-full" onClick={onRetry} disabled={checking}>
            <RefreshCw size={16} className={checking ? 'spin' : undefined} />
            {resolvedRetry}
          </button>
        )}
      </div>
    </div>
  );
};
