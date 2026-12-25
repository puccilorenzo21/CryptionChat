import React, { useState } from 'react';
import { Loader2, LogIn, Users } from 'lucide-react';
import { Modal } from '../common/Modal';
import { useI18n } from '../common/i18n';

interface CreateGroupModalProps {
  open: boolean;
  onClose: () => void;
  onCreateGroup: (name: string) => Promise<{ ok: boolean; error?: string }>;
  onJoinGroup: (code: string) => Promise<{ ok: boolean; error?: string }>;
  isItalian?: boolean;
}

export const CreateGroupModal: React.FC<CreateGroupModalProps> = ({
  open,
  onClose,
  onCreateGroup,
  onJoinGroup,
}) => {
  const { l } = useI18n();
  const [tab, setTab] = useState<'create' | 'join'>('create');
  const [groupName, setGroupName] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const extractCode = (raw: string): string => {
    const t = raw.trim();
    const m = t.match(/[?&]code=([A-Za-z0-9_-]+)/);
    return m ? m[1] : t;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res =
        tab === 'create'
          ? await onCreateGroup(groupName.trim())
          : await onJoinGroup(extractCode(inviteCode));
      if (res.ok) {
        setGroupName('');
        setInviteCode('');
        onClose();
      } else {
        setError(res.error || l('Operation failed', 'Operazione fallita'));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title={l('Groups', 'Gruppi')} size="sm">
      <div className="flex gap-2" style={{ marginBottom: 16 }}>
        <button
          type="button"
          className={`chip ${tab === 'create' ? 'active' : ''}`}
          style={{ flex: 1, justifyContent: 'center' }}
          onClick={() => {
            setTab('create');
            setError(null);
          }}
        >
          <Users size={14} /> {l('Create Group', 'Crea Gruppo')}
        </button>
        <button
          type="button"
          className={`chip ${tab === 'join' ? 'active' : ''}`}
          style={{ flex: 1, justifyContent: 'center' }}
          onClick={() => {
            setTab('join');
            setError(null);
          }}
        >
          <LogIn size={14} /> {l('Join Group', 'Unisciti')}
        </button>
      </div>

      <form onSubmit={handleSubmit} className="flex-col gap-3">
        {tab === 'create' ? (
          <div className="field-group">
            <label className="field-label">{l('Group name', 'Nome del gruppo')}</label>
            <input
              type="text"
              className="input"
              autoFocus
              value={groupName}
              onChange={(e) => setGroupName(e.target.value)}
              placeholder={l('e.g. Security Team', 'Es. Team Sicurezza')}
              required
            />
          </div>
        ) : (
          <div className="field-group">
            <label className="field-label">{l('Invite code or link', 'Codice o link di invito')}</label>
            <input
              type="text"
              className="input mono"
              autoFocus
              value={inviteCode}
              onChange={(e) => setInviteCode(e.target.value)}
              placeholder="A1B2C3D4 / join.php?code=..."
              required
            />
          </div>
        )}

        {error && (
          <div style={{ color: 'var(--color-error)', fontSize: 12.5, fontWeight: 600 }}>{error}</div>
        )}

        <button
          type="submit"
          className="btn btn-primary w-full"
          disabled={busy || (tab === 'create' ? !groupName.trim() : !inviteCode.trim())}
        >
          {busy && <Loader2 size={16} className="spin" />}
          {tab === 'create' ? l('Create E2EE Group', 'Crea Gruppo E2EE') : l('Join Group', 'Entra nel Gruppo')}
        </button>
      </form>
    </Modal>
  );
};
