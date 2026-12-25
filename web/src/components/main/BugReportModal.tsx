import React, { useState } from 'react';
import { Bug, Lightbulb, Loader2 } from 'lucide-react';
import { Modal } from '../common/Modal';
import { useI18n } from '../common/i18n';

interface BugReportModalProps {
  open: boolean;
  onClose: () => void;
  onSubmit: (category: 'bug' | 'idea', details: string) => Promise<{ ok: boolean; error?: string }>;
  isItalian?: boolean;
}

export const BugReportModal: React.FC<BugReportModalProps> = ({
  open,
  onClose,
  onSubmit,
}) => {
  const { l } = useI18n();
  const [category, setCategory] = useState<'bug' | 'idea'>('bug');
  const [details, setDetails] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!details.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await onSubmit(category, details.trim());
      if (res.ok) {
        setDetails('');
        onClose();
      } else {
        setError(res.error || l('Failed to send feedback', 'Invio feedback fallito'));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title={l('Report a Problem / Suggest', 'Segnala un problema / Idea')} size="sm">
      <form onSubmit={handleSubmit} className="flex-col gap-3">
        <div className="flex gap-2">
          <button
            type="button"
            className={`chip ${category === 'bug' ? 'active' : ''}`}
            style={{ flex: 1, justifyContent: 'center' }}
            onClick={() => setCategory('bug')}
          >
            <Bug size={14} /> {l('Bug', 'Malfunzionamento')}
          </button>
          <button
            type="button"
            className={`chip ${category === 'idea' ? 'active' : ''}`}
            style={{ flex: 1, justifyContent: 'center' }}
            onClick={() => setCategory('idea')}
          >
            <Lightbulb size={14} /> {l('Feature Idea', 'Nuova Idea')}
          </button>
        </div>

        <div className="field-group">
          <div className="flex justify-between">
            <label className="field-label">{l('Details', 'Dettagli')}</label>
            <span className="mono" style={{ fontSize: 11, color: 'var(--color-on-surface-variant)' }}>
              {details.length}/500
            </span>
          </div>
          <textarea
            className="textarea"
            rows={5}
            maxLength={500}
            value={details}
            onChange={(e) => setDetails(e.target.value)}
            placeholder={l(
              'Describe the issue or idea. No keys, messages, or sensitive logs are attached.',
              'Descrivi il problema o il suggerimento. Nessun log o chiave privata viene allegata.',
            )}
            required
          />
        </div>

        {error && <div style={{ color: 'var(--color-error)', fontSize: 12.5 }}>{error}</div>}

        <button type="submit" className="btn btn-primary w-full" disabled={busy || !details.trim()}>
          {busy && <Loader2 size={16} className="spin" />}
          {l('Send Feedback', 'Invia Feedback')}
        </button>
      </form>
    </Modal>
  );
};
