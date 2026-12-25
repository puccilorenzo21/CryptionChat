import React, { useRef, useState } from 'react';
import {
  Camera,
  Crown,
  KeyRound,
  LogOut,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  UserMinus,
  UserPlus,
  X,
} from 'lucide-react';
import type { ChatSummary, GroupInfo, GroupMember } from '../../types';
import { Avatar } from '../common/Avatar';
import { getChatDisplayName } from '../common/format';
import { useI18n } from '../common/i18n';

interface GroupInfoDrawerProps {
  open: boolean;
  onClose: () => void;
  chat: ChatSummary;
  groupInfo: GroupInfo | null;
  members: GroupMember[];
  currentUserId: number;
  currentUsername: string;
  onUpdateGroupName: (name: string) => void;
  onUploadGroupPicture: (file: File) => void;
  onOpenAiGroupPicture: () => void;
  onRemoveGroupPicture: () => void;
  onToggleAdminsOnly: (val: boolean) => void;
  onChangeAutoDelete: (minutes: number) => void;
  onPromoteMember: (userId: number, makeAdmin: boolean) => void;
  onKickMember: (userId: number) => void;
  onVerifyMember: (userId: number) => void;
  onOpenInvite: () => void;
  onRotateSenderKey: () => void;
  onLeaveGroup: () => void;
  onDeleteGroup: () => void;
}

export const GroupInfoDrawer: React.FC<GroupInfoDrawerProps> = ({
  open,
  onClose,
  chat,
  groupInfo,
  members,
  currentUserId,
  currentUsername,
  onUpdateGroupName,
  onUploadGroupPicture,
  onOpenAiGroupPicture,
  onRemoveGroupPicture,
  onToggleAdminsOnly,
  onChangeAutoDelete,
  onPromoteMember,
  onKickMember,
  onVerifyMember,
  onOpenInvite,
  onRotateSenderKey,
  onLeaveGroup,
  onDeleteGroup,
}) => {
  const [nameDraft, setNameDraft] = useState(groupInfo?.group_name || chat.group_name);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const { t, l } = useI18n();

  if (!open) return null;

  const isAdmin = !chat.is_private_chat && (groupInfo?.is_admin || chat.is_admin);
  const displayName = getChatDisplayName(chat, currentUsername);
  const autoDelete = groupInfo?.auto_delete_minutes ?? 0;

  return (
    <aside className="side-drawer">
      <div className="sidebar-header">
        <h2 style={{ margin: 0, fontSize: 17, fontWeight: 700 }}>
          {chat.is_private_chat ? l('Chat Info', 'Info Chat') : l('Group Info', 'Info Gruppo')}
        </h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label={l('Close', 'Chiudi')}>
          <X size={20} />
        </button>
      </div>

      <div className="sidebar-body" style={{ padding: 14 }}>
        <div className="flex-col items-center gap-2" style={{ marginBottom: 16, textAlign: 'center' }}>
          <Avatar
            name={displayName}
            url={chat.is_private_chat ? chat.profile_picture_url : (groupInfo?.group_picture_url || chat.group_picture_url)}
            size={84}
            isGroup={!chat.is_private_chat}
            isOnline={chat.is_private_chat && chat.is_online}
          />
          <div style={{ fontSize: 18, fontWeight: 700 }}>{displayName}</div>
          <span className="badge badge-verified">
            <KeyRound size={11} /> E2EE v{groupInfo?.e2ee_version ?? chat.e2ee_version}
            {!chat.is_private_chat && ` · Epoch ${groupInfo?.membership_epoch ?? chat.membership_epoch}`}
          </span>

          {isAdmin && (
            <div className="flex gap-2" style={{ marginTop: 6 }}>
              <input
                ref={fileRef}
                type="file"
                accept="image/jpeg,image/png"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) onUploadGroupPicture(f);
                  e.target.value = '';
                }}
              />
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => fileRef.current?.click()}>
                <Camera size={14} /> {l('Photo', 'Foto')}
              </button>
              <button type="button" className="btn btn-tonal btn-sm" onClick={onOpenAiGroupPicture}>
                <Sparkles size={14} /> AI
              </button>
              <button type="button" className="btn btn-danger btn-sm" onClick={onRemoveGroupPicture} title={l('Remove photo', 'Rimuovi foto')}>
                <Trash2 size={14} />
              </button>
            </div>
          )}
        </div>

        {isAdmin && (
          <div className="section-card flex-col gap-3">
            <div className="field-group">
              <label className="field-label">{l('Group Name', 'Nome del gruppo')}</label>
              <div className="flex gap-2">
                <input
                  type="text"
                  className="input"
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={!nameDraft.trim()}
                  onClick={() => onUpdateGroupName(nameDraft.trim())}
                >
                  {l('Save', 'Salva')}
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2">
              <div>
                <div style={{ fontSize: 13.5, fontWeight: 600 }}>{l('Only admins can send', 'Solo gli admin possono scrivere')}</div>
                <div style={{ fontSize: 11.5, color: 'var(--color-on-surface-variant)' }}>{l('Broadcast mode', 'Modalità annuncio')}</div>
              </div>
              <button
                type="button"
                role="switch"
                className="switch"
                aria-checked={!!groupInfo?.admins_only_chat}
                onClick={() => onToggleAdminsOnly(!groupInfo?.admins_only_chat)}
              >
                <span className="switch-thumb" />
              </button>
            </div>
          </div>
        )}

        <div className="section-card flex-col gap-3">
          <div className="field-group">
            <div className="flex justify-between">
              <label className="field-label">{l('Auto-Delete Timer', 'Timer auto-eliminazione')}</label>
              <span className="mono" style={{ fontSize: 12 }}>
                {autoDelete === 0 ? l('Never', 'Mai') : `${autoDelete} min`}
              </span>
            </div>
            <input
              type="range"
              className="cc-range"
              min={0}
              max={60}
              step={1}
              value={autoDelete}
              onChange={(e) => onChangeAutoDelete(Number(e.target.value))}
            />
          </div>

          <button type="button" className="btn btn-tonal w-full btn-sm" onClick={onRotateSenderKey}>
            <RefreshCw size={14} /> {chat.is_private_chat ? l('Rekey Double Ratchet', 'Rigenera Double Ratchet') : l('Rotate Sender Key (Epoch +1)', 'Ruota Sender Key (Epoch +1)')}
          </button>

          {!chat.is_private_chat && (
            <button type="button" className="btn btn-secondary w-full btn-sm" onClick={onOpenInvite}>
              <UserPlus size={14} /> {l('Invite Link & QR Code', 'Link di invito e QR')}
            </button>
          )}
        </div>

        <div className="section-card">
          <div className="field-label" style={{ marginBottom: 8 }}>
            {t('group_members_title')} ({members.length})
          </div>
          <div className="flex-col gap-1">
            {members.map((m) => (
              <div key={m.user_id} className="grouped-row" style={{ padding: '8px 4px', border: 'none' }}>
                <Avatar name={m.username} url={m.profile_picture_url} size={36} isOnline={m.is_online} />
                <div className="grouped-row-text">
                  <div className="grouped-row-title flex items-center gap-1" style={{ fontSize: 13.5 }}>
                    <span className="truncate">{m.username}</span>
                    {m.is_admin && <Crown size={13} color="#FFC107" />}
                  </div>
                  <div className="grouped-row-sub">
                    {m.is_online ? l('Online', 'Online') : m.last_seen ? `${m.last_seen.slice(11, 16)} UTC` : l('Offline', 'Offline')}
                  </div>
                </div>
                {m.user_id !== currentUserId && (
                  <div className="flex gap-1">
                    <button
                      type="button"
                      className="icon-btn icon-btn-sm"
                      title={l('Verify Safety Number', 'Verifica codice sicurezza')}
                      onClick={() => onVerifyMember(m.user_id)}
                    >
                      <ShieldCheck size={15} />
                    </button>
                    {isAdmin && (
                      <>
                        <button
                          type="button"
                          className="icon-btn icon-btn-sm"
                          title={m.is_admin ? l('Remove admin', 'Rimuovi admin') : l('Make admin', 'Promuovi admin')}
                          onClick={() => onPromoteMember(m.user_id, !m.is_admin)}
                        >
                          <Crown size={15} color={m.is_admin ? '#FFC107' : undefined} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn icon-btn-sm icon-btn-danger"
                          title={l('Kick member', 'Espelli membro')}
                          onClick={() => onKickMember(m.user_id)}
                        >
                          <UserMinus size={15} />
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>

        <div className="flex-col gap-2">
          {!chat.is_private_chat && (
            <button type="button" className="btn btn-secondary w-full" onClick={onLeaveGroup}>
              <LogOut size={15} /> {l('Leave Group', 'Abbandona Gruppo')}
            </button>
          )}
          <button type="button" className="btn btn-danger w-full" onClick={onDeleteGroup}>
            <Trash2 size={15} /> {chat.is_private_chat ? l('Delete Chat', 'Elimina Chat') : l('Delete Group', 'Elimina Gruppo')}
          </button>
        </div>
      </div>
    </aside>
  );
};
