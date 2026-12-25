import React, { useEffect } from 'react';
import { X } from 'lucide-react';

interface ModalProps {
  open: boolean;
  onClose: () => void;
  title?: React.ReactNode;
  subtitle?: React.ReactNode;
  size?: 'sm' | 'md' | 'lg' | 'full';
  headerActions?: React.ReactNode;
  footer?: React.ReactNode;
  dismissable?: boolean;
  children: React.ReactNode;
  bodyStyle?: React.CSSProperties;
}

export const Modal: React.FC<ModalProps> = ({
  open,
  onClose,
  title,
  subtitle,
  size = 'md',
  headerActions,
  footer,
  dismissable = true,
  children,
  bodyStyle,
}) => {
  useEffect(() => {
    if (!open || !dismissable) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, dismissable, onClose]);

  if (!open) return null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      onMouseDown={(e) => {
        if (dismissable && e.target === e.currentTarget) onClose();
      }}
    >
      <div className={`modal-card modal-${size}`}>
        <div className="modal-handle" />
        {(title || headerActions || dismissable) && (
          <div className="modal-header">
            <div style={{ minWidth: 0, flex: 1 }}>
              {title && <h2 className="modal-title truncate">{title}</h2>}
              {subtitle && <p className="modal-subtitle">{subtitle}</p>}
            </div>
            <div className="flex items-center gap-1">
              {headerActions}
              {dismissable && (
                <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
                  <X size={20} />
                </button>
              )}
            </div>
          </div>
        )}
        <div className="modal-body" style={bodyStyle}>
          {children}
        </div>
        {footer && <div className="modal-footer">{footer}</div>}
      </div>
    </div>
  );
};
