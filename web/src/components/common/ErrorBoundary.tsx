import React from 'react';
import { AlertTriangle, Copy, RefreshCw } from 'lucide-react';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message || 'Unexpected rendering error',
    };
  }

  componentDidCatch(_error: Error, _info: React.ErrorInfo): void {
    // Keep error handling strictly local (zero telemetry, zero secret logging).
  }

  private getIsItalian(): boolean {
    try {
      const lang = typeof navigator !== 'undefined' ? navigator.language || '' : '';
      return lang.toLowerCase().startsWith('it');
    } catch {
      return false;
    }
  }

  render(): React.ReactNode {
    if (!this.state.hasError) return this.props.children;
    const it = this.getIsItalian();
    const safeSummary = this.state.message.slice(0, 300);

    return (
      <div className="auth-page" style={{ textAlign: 'center' }}>
        <div className="auth-card flex-col items-center gap-4">
          <div
            style={{
              width: 72,
              height: 72,
              borderRadius: '50%',
              background: 'var(--color-error-container)',
              color: 'var(--color-on-error-container)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <AlertTriangle size={36} />
          </div>
          <h1 style={{ margin: 0, fontSize: 21, fontWeight: 700 }}>
            {it ? 'Si è verificato un errore' : 'Something went wrong'}
          </h1>
          <p style={{ margin: 0, fontSize: 13, color: 'var(--color-on-surface-variant)', lineHeight: 1.5 }}>
            {it
              ? 'L’interfaccia ha incontrato un problema imprevisto. Le tue chiavi e i tuoi messaggi cifrati restano al sicuro in locale.'
              : 'The interface encountered an unexpected error. Your keys and encrypted messages remain safe locally.'}
          </p>
          <div
            className="mono"
            style={{
              width: '100%',
              padding: '10px 12px',
              borderRadius: 10,
              background: 'var(--color-surface-high)',
              fontSize: 11.5,
              textAlign: 'left',
              wordBreak: 'break-word',
              maxHeight: 110,
              overflow: 'auto',
            }}
          >
            {safeSummary}
          </div>
          <div className="flex gap-2 w-full">
            <button
              type="button"
              className="btn btn-secondary"
              style={{ flex: 1 }}
              onClick={() => {
                void navigator.clipboard?.writeText(`CryptionChat Web UI Error: ${safeSummary}`);
              }}
            >
              <Copy size={15} /> {it ? 'Copia errore' : 'Copy error'}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              style={{ flex: 1 }}
              onClick={() => window.location.reload()}
            >
              <RefreshCw size={15} /> {it ? 'Ricarica app' : 'Reload app'}
            </button>
          </div>
        </div>
      </div>
    );
  }
}
