import React, { useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Modal } from './Modal';
import { useI18n } from './i18n';

export interface ConfirmModalProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
  title: string;
  message: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  /** When set, user must type one of these words (case-insensitive) to enable confirm. */
  requireTypedMatch?: string[];
  typedPromptLabel?: string;
  typedPlaceholder?: string;
}

export const ConfirmModal: React.FC<ConfirmModalProps> = ({
  open,
  onClose,
  onConfirm,
  title,
  message,
  confirmLabel,
  cancelLabel,
  danger = false,
  requireTypedMatch,
  typedPromptLabel,
  typedPlaceholder,
}) => {
  const { l } = useI18n();
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setTyped('');
      setBusy(false);
    }
  }, [open]);

  const required = requireTypedMatch && requireTypedMatch.length > 0;
  const typedOk =
    !required ||
    requireTypedMatch.some((word) => word.trim().toLowerCase() === typed.trim().toLowerCase());

  const handleConfirm = async () => {
    if (!typedOk || busy) return;
    setBusy(true);
    try {
      await onConfirm();
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={
        <span className="flex items-center gap-2" style={danger ? { color: 'var(--color-error)' } : undefined}>
          {danger && <AlertTriangle size={18} />}
          {title}
        </span>
      }
      size="sm"
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
            {cancelLabel ?? l('Cancel', 'Annulla')}
          </button>
          <button
            type="button"
            className={`btn ${danger ? 'btn-danger-solid' : 'btn-primary'}`}
            disabled={!typedOk || busy}
            onClick={() => void handleConfirm()}
          >
            {confirmLabel ?? (danger ? l('Confirm', 'Conferma') : l('OK', 'OK'))}
          </button>
        </>
      }
    >
      <div className="flex-col gap-3">
        <div style={{ fontSize: 13.5, lineHeight: 1.55, color: 'var(--color-on-surface)' }}>{message}</div>
        {required && (
          <div className="field-group">
            <label className="field-label">
              {typedPromptLabel ??
                l(
                  `Type "${requireTypedMatch[0]}" to confirm`,
                  `Scrivi "${requireTypedMatch[0]}" per confermare`,
                )}
            </label>
            <input
              type="text"
              className="input mono"
              autoFocus
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              placeholder={typedPlaceholder ?? requireTypedMatch[0]}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && typedOk) void handleConfirm();
              }}
            />
          </div>
        )}
      </div>
    </Modal>
  );
};
