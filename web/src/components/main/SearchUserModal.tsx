import React, { useEffect, useState } from 'react';
import { Loader2, Search } from 'lucide-react';
import type { SearchUserResult } from '../../types';
import { Avatar } from '../common/Avatar';
import { Modal } from '../common/Modal';

interface SearchUserModalProps {
  open: boolean;
  onClose: () => void;
  onSearch: (query: string) => Promise<SearchUserResult[]>;
  onSelectUser: (user: SearchUserResult) => Promise<void> | void;
  onCheckPanicCode?: (query: string) => Promise<boolean>;
  isItalian?: boolean;
}

export const SearchUserModal: React.FC<SearchUserModalProps> = ({
  open,
  onClose,
  onSearch,
  onSelectUser,
  onCheckPanicCode,
  isItalian = false,
}) => {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchUserResult[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setResults([]);
      return;
    }
    const trimmed = query.trim();
    if (!trimmed) {
      setResults([]);
      return;
    }
    const t = window.setTimeout(async () => {
      setLoading(true);
      try {
        const list = await onSearch(trimmed);
        setResults(list);
      } finally {
        setLoading(false);
      }
    }, 300);
    return () => window.clearTimeout(t);
  }, [query, open, onSearch]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) return;
    if (onCheckPanicCode) {
      const triggered = await onCheckPanicCode(trimmed);
      if (triggered) {
        onClose();
        return;
      }
    }
  };

  return (
    <Modal open={open} onClose={onClose} title={isItalian ? 'Cerca Utenti' : 'Search Users'} size="sm">
      <form onSubmit={handleSubmit} className="input-with-icon input-with-icon-left" style={{ marginBottom: 14 }}>
        <Search size={16} className="input-leading" />
        <input
          type="text"
          className="input"
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={isItalian ? 'Cerca username...' : 'Search username...'}
        />
      </form>

      {loading && (
        <div className="flex justify-center" style={{ padding: 20 }}>
          <Loader2 size={22} className="spin" />
        </div>
      )}

      {!loading && results.length > 0 && (
        <div className="flex-col gap-1">
          {results.map((u) => (
            <button
              key={u.id}
              type="button"
              className="grouped-row"
              style={{ borderRadius: 12, border: 'none' }}
              onClick={async () => {
                await onSelectUser(u);
                onClose();
              }}
            >
              <Avatar name={u.username} url={u.profile_picture_url} size={40} />
              <div className="grouped-row-text">
                <div className="grouped-row-title">{u.username}</div>
                <div className="grouped-row-sub">#{u.id}</div>
              </div>
            </button>
          ))}
        </div>
      )}

      {!loading && query.trim() && results.length === 0 && (
        <div style={{ textAlign: 'center', padding: 24, color: 'var(--color-on-surface-variant)' }}>
          {isItalian ? 'Nessun utente trovato' : 'No users found'}
        </div>
      )}
    </Modal>
  );
};
