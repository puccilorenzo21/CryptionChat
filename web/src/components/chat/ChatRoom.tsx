import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  Forward,
  Image as ImageIcon,
  Info,
  Lock,
  MoreVertical,
  Phone,
  Pin,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import type {
  ChatSummary,
  GroupInfo,
  GroupMember,
  Message,
  ReadReceipt,
  TrustState,
  UploadProgress,
} from '../../types';
import { Avatar } from '../common/Avatar';
import { formatDateKey, formatDateLabel, getChatDisplayName } from '../common/format';
import { useI18n } from '../common/i18n';
import { Modal } from '../common/Modal';
import { MessageBubble } from './MessageBubble';
import { MessageComposer } from './MessageComposer';

interface ChatRoomProps {
  chat: ChatSummary;
  groupInfo: GroupInfo | null;
  members: GroupMember[];
  messages: Message[];
  typingUsers: string[];
  currentUserId: number;
  currentUsername: string;
  trustState?: TrustState;
  backgroundUrl?: string | null;
  backgroundIsVideo?: boolean;
  allChats: ChatSummary[];
  pinnedLocalIds: number[];
  starredLocalIds: number[];
  mediaUrls: Record<number, string>;
  downloadProgress: Record<number, number>;
  transcripts: Record<number, string>;
  transcribingIds: Record<number, boolean>;
  translations: Record<number, string>;
  uploadProgress: UploadProgress | null;
  onCancelUpload: () => void;
  onBack: () => void;
  onSendMessage: (text: string, opts: { replyToMessageId?: number | null; isViewOnce?: boolean; mentionedUserIds?: number[] }) => void;
  onEditMessage: (messageId: number, newText: string) => void;
  onDeleteMessage: (messageId: number, forEveryone: boolean) => void;
  onReact: (messageId: number, emoji: string) => void;
  onFetchReadReceipts: (messageId: number) => Promise<ReadReceipt[]>;
  onForwardMessage: (msg: Message, targetGroupId: number) => void;
  onTogglePinLocal: (messageId: number) => void;
  onToggleStarLocal: (messageId: number) => void;
  onCopyMessage: (msg: Message) => void;
  onTranslateMessage: (msg: Message) => void;
  onTranscribeMessage: (msg: Message) => void;
  onOpenMedia: (msg: Message, url: string | null) => void;
  onRequestDownloadMedia: (msg: Message) => void;
  onOpenViewOnce: (msg: Message) => void;
  onPickFiles: (files: File[], isViewOnce: boolean) => void;
  onOpenCamera: () => void;
  onOpenStickers: () => void;
  onOpenAiImage: () => void;
  onShareLocation: () => void;
  onRequestLocation: () => void;
  onDeclineLocation: (msg: Message) => void;
  onChangeAutoDelete: (minutes: number) => void;
  onTyping: (isTyping: boolean) => void;
  onStartCall: (protectIp: boolean) => void;
  onOpenSafetyModal: () => void;
  onOpenBackgroundModal: () => void;
  onOpenGroupDrawer: () => void;
  onRotateKeys: () => void;
  onClearChat: () => void;
  onSaveDraft: (text: string) => void;
  callsDisabled?: boolean;
  recording: {
    active: boolean;
    durationMs: number;
    levels: number[];
    onStart: () => void;
    onStopSend: (isViewOnce: boolean) => void;
    onCancel: () => void;
  };
}

export const ChatRoom: React.FC<ChatRoomProps> = ({
  chat,
  groupInfo,
  members,
  messages,
  typingUsers,
  currentUserId,
  currentUsername,
  trustState = 'UNVERIFIED',
  backgroundUrl = null,
  backgroundIsVideo = false,
  allChats,
  pinnedLocalIds,
  starredLocalIds,
  mediaUrls,
  downloadProgress,
  transcripts,
  transcribingIds,
  translations,
  uploadProgress,
  onCancelUpload,
  onBack,
  onSendMessage,
  onEditMessage,
  onDeleteMessage,
  onReact,
  onFetchReadReceipts,
  onForwardMessage,
  onTogglePinLocal,
  onToggleStarLocal,
  onCopyMessage,
  onTranslateMessage,
  onTranscribeMessage,
  onOpenMedia,
  onRequestDownloadMedia,
  onOpenViewOnce,
  onPickFiles,
  onOpenCamera,
  onOpenStickers,
  onOpenAiImage,
  onShareLocation,
  onRequestLocation,
  onDeclineLocation,
  onChangeAutoDelete,
  onTyping,
  onStartCall,
  onOpenSafetyModal,
  onOpenBackgroundModal,
  onOpenGroupDrawer,
  onRotateKeys,
  onClearChat,
  onSaveDraft,
  callsDisabled = false,
  recording,
}) => {
  const [text, setText] = useState(chat.draftText || '');
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [editing, setEditing] = useState<Message | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [callDialogOpen, setCallDialogOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  const [highlightedId, setHighlightedId] = useState<number | null>(null);
  const [reactionDetailMsg, setReactionDetailMsg] = useState<Message | null>(null);
  const [readReceiptsModal, setReadReceiptsModal] = useState<{ open: boolean; list: ReadReceipt[]; loading: boolean }>({
    open: false,
    list: [],
    loading: false,
  });
  const [forwardMsg, setForwardMsg] = useState<Message | null>(null);

  const listRef = useRef<HTMLDivElement | null>(null);
  const { t, l } = useI18n();
  const displayName = getChatDisplayName(chat, currentUsername);
  const avatarUrl = chat.is_private_chat ? chat.profile_picture_url : (groupInfo?.group_picture_url || chat.group_picture_url);
  const tofuBlocked = chat.is_private_chat && trustState === 'KEY_CHANGED';
  const adminsOnlyBlocked = !chat.is_private_chat && !!groupInfo?.admins_only_chat && !(groupInfo?.is_admin || chat.is_admin);
  const autoDeleteMins = groupInfo?.auto_delete_minutes ?? 0;

  useEffect(() => {
    setText(chat.draftText || '');
    setReplyTo(null);
    setEditing(null);
    setSearchOpen(false);
    setSearchTerm('');
  }, [chat.id]);

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 220) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages.length, chat.id]);

  const pinnedMsg = useMemo(
    () => messages.find((m) => pinnedLocalIds.includes(m.id)) || null,
    [messages, pinnedLocalIds],
  );

  const visibleMessages = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return messages;
    return messages.filter((m) => (m.decryptedText || m.message || '').toLowerCase().includes(q));
  }, [messages, searchTerm]);

  const jumpToMessage = (id: number) => {
    const node = document.getElementById(`msg-${id}`);
    if (node) {
      node.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setHighlightedId(id);
      window.setTimeout(() => setHighlightedId(null), 1600);
    }
  };

  const subtitle = typingUsers.length === 1
    ? `${typingUsers[0]} is typing...`
    : typingUsers.length > 1
      ? 'Multiple people are typing...'
      : chat.is_private_chat
        ? (groupInfo?.other_user_is_online || chat.is_online)
          ? 'Online'
          : groupInfo?.other_user_last_seen
            ? `Last seen ${groupInfo.other_user_last_seen.slice(11, 16)} UTC`
            : 'End-to-End Encrypted'
        : `${members.length || ''} ${members.length ? 'members • ' : ''}Group E2EE v${groupInfo?.e2ee_version ?? chat.e2ee_version}`;

  const handleOpenReceipts = async (msg: Message) => {
    setReadReceiptsModal({ open: true, list: [], loading: true });
    try {
      const list = await onFetchReadReceipts(msg.id);
      setReadReceiptsModal({ open: true, list, loading: false });
    } catch {
      setReadReceiptsModal({ open: true, list: [], loading: false });
    }
  };

  return (
    <section
      className="chat-room"
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        const files = Array.from(e.dataTransfer.files || []);
        if (files.length && !tofuBlocked && !adminsOnlyBlocked) onPickFiles(files, false);
      }}
    >
      {backgroundUrl && (
        <div className="bg-layer">
          {backgroundIsVideo ? (
            <video src={backgroundUrl} className="bg-layer-media" autoPlay loop muted playsInline />
          ) : (
            <img src={backgroundUrl} alt="" className="bg-layer-media" />
          )}
          <div className="bg-layer-scrim" />
        </div>
      )}

      {dragging && (
        <div className="drop-overlay">
          <ImageIcon size={38} />
          <span>Drop files to encrypt & send</span>
        </div>
      )}

      {/* Topbar */}
      <header className="chat-topbar">
        <button type="button" className="icon-btn mobile-only" onClick={onBack} aria-label="Back">
          <ArrowLeft size={21} />
        </button>

        <button type="button" className="chat-topbar-info" onClick={onOpenGroupDrawer}>
          <Avatar
            name={displayName}
            url={avatarUrl}
            size={40}
            isGroup={!chat.is_private_chat}
            isOnline={chat.is_private_chat && (groupInfo?.other_user_is_online || chat.is_online)}
          />
          <div style={{ minWidth: 0, flex: 1 }}>
            <div className="chat-topbar-name truncate">
              <span className="truncate">{displayName}</span>
              <Lock size={13} color="var(--color-primary)" />
            </div>
            <div
              className={`chat-topbar-sub truncate ${
                typingUsers.length > 0 ? 'typing' : subtitle === 'Online' ? 'online' : ''
              }`}
            >
              {subtitle}
            </div>
          </div>
        </button>

        <div className="flex items-center gap-1" style={{ position: 'relative' }}>
          <button
            type="button"
            className="icon-btn"
            onClick={onOpenSafetyModal}
            title={`Security & Safety (${trustState})`}
          >
            {trustState === 'VERIFIED' ? (
              <ShieldCheck size={19} color="var(--cc-verified)" />
            ) : trustState === 'KEY_CHANGED' ? (
              <ShieldAlert size={19} color="var(--cc-key-changed)" />
            ) : (
              <ShieldCheck size={19} color="var(--cc-unverified)" />
            )}
          </button>

          {chat.is_private_chat && (
            <button
              type="button"
              className="icon-btn"
              disabled={callsDisabled || tofuBlocked}
              onClick={() => setCallDialogOpen(true)}
              title="Voice Call"
            >
              <Phone size={19} />
            </button>
          )}

          <button
            type="button"
            className={`icon-btn ${searchOpen ? 'active' : ''}`}
            onClick={() => setSearchOpen((s) => !s)}
            title="Search in chat"
          >
            <Search size={19} />
          </button>

          <button type="button" className="icon-btn" onClick={() => setMenuOpen((m) => !m)} title="Chat menu">
            <MoreVertical size={19} />
          </button>

          {menuOpen && (
            <div
              className="popover-menu"
              style={{ top: '100%', bottom: 'auto', right: 0, marginTop: 4 }}
              onMouseLeave={() => setMenuOpen(false)}
            >
              <button type="button" className="popover-item" onClick={() => { setMenuOpen(false); onOpenGroupDrawer(); }}>
                <Info size={15} /> {chat.is_private_chat ? 'Chat Info' : 'Group Info & Members'}
              </button>
              <button type="button" className="popover-item" onClick={() => { setMenuOpen(false); onOpenSafetyModal(); }}>
                <ShieldCheck size={15} /> Safety Number & QR
              </button>
              <button type="button" className="popover-item" onClick={() => { setMenuOpen(false); onOpenBackgroundModal(); }}>
                <ImageIcon size={15} /> Chat Background
              </button>
              <button type="button" className="popover-item" onClick={() => { setMenuOpen(false); onRotateKeys(); }}>
                <RefreshCw size={15} /> Regenerate Chat Keys
              </button>
              <button type="button" className="popover-item danger" onClick={() => { setMenuOpen(false); onClearChat(); }}>
                <Trash2 size={15} /> Clear Chat
              </button>
            </div>
          )}
        </div>
      </header>

      {/* TOFU Key-Changed Warning Banner */}
      {tofuBlocked && (
        <div className="chat-banner danger" role="alert">
          <ShieldAlert size={18} />
          <span style={{ flex: 1 }}>
            <strong>Identity key changed!</strong> Messaging is paused until you verify this contact.
          </span>
          <button type="button" className="btn btn-sm" style={{ background: '#fff', color: '#93000A' }} onClick={onOpenSafetyModal}>
            Verify
          </button>
        </div>
      )}

      {/* Pinned Local Message Banner */}
      {pinnedMsg && (
        <div className="chat-banner pin" onClick={() => jumpToMessage(pinnedMsg.id)}>
          <Pin size={15} color="var(--color-primary)" />
          <span className="truncate" style={{ flex: 1 }}>
            <strong>Pinned:</strong> {pinnedMsg.decryptedText || pinnedMsg.message}
          </span>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            onClick={(e) => {
              e.stopPropagation();
              onTogglePinLocal(pinnedMsg.id);
            }}
          >
            <X size={15} />
          </button>
        </div>
      )}

      {/* In-Chat Search Bar */}
      {searchOpen && (
        <div className="chat-search-bar">
          <Search size={15} color="var(--color-on-surface-variant)" />
          <input
            type="text"
            className="input"
            style={{ padding: '6px 10px' }}
            autoFocus
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Search decrypted messages..."
          />
          <span style={{ fontSize: 12, color: 'var(--color-on-surface-variant)' }}>
            {searchTerm ? `${visibleMessages.length}` : ''}
          </span>
          <button type="button" className="icon-btn icon-btn-sm" onClick={() => { setSearchTerm(''); setSearchOpen(false); }}>
            <X size={16} />
          </button>
        </div>
      )}

      {/* Message List */}
      <div
        ref={listRef}
        className="chat-messages"
        onScroll={(e) => {
          const el = e.currentTarget;
          setShowScrollBtn(el.scrollHeight - el.scrollTop - el.clientHeight > 260);
        }}
      >
        {visibleMessages.length === 0 ? (
          <div className="flex-col items-center justify-center gap-2" style={{ flex: 1, opacity: 0.72, textAlign: 'center' }}>
            <Lock size={34} color="var(--color-primary)" />
            <div style={{ fontWeight: 700 }}>End-to-End Encrypted</div>
            <div style={{ fontSize: 12.5, maxWidth: 320 }}>
              Messages in this chat are secured with {chat.is_private_chat ? 'X3DH + Double Ratchet (DR1)' : 'Group Sender Keys (SK1)'}.
            </div>
          </div>
        ) : (
          visibleMessages.map((msg, idx) => {
            const key = formatDateKey(msg.timestamp);
            const prevKey = idx > 0 ? formatDateKey(visibleMessages[idx - 1].timestamp) : '';
            const showDate = key && key !== prevKey;

            return (
              <React.Fragment key={msg.localClientId || msg.id}>
                {showDate && <div className="date-pill">{formatDateLabel(msg.timestamp, t('date_today'), t('date_yesterday'))}</div>}
                <MessageBubble
                  message={msg}
                  isMine={msg.user_id === currentUserId}
                  isGroup={!chat.is_private_chat}
                  isPinnedLocal={pinnedLocalIds.includes(msg.id)}
                  isStarredLocal={starredLocalIds.includes(msg.id)}
                  highlighted={highlightedId === msg.id}
                  mediaUrl={mediaUrls[msg.id] || null}
                  downloadProgress={downloadProgress[msg.id] ?? null}
                  transcript={transcripts[msg.id] || null}
                  isTranscribing={!!transcribingIds[msg.id]}
                  translation={translations[msg.id] || null}
                  onReply={(m) => { setEditing(null); setReplyTo(m); }}
                  onReact={(m, emoji) => onReact(m.id, emoji)}
                  onOpenReactionDetails={(m) => setReactionDetailMsg(m)}
                  onOpenReadReceipts={(m) => void handleOpenReceipts(m)}
                  onJumpToMessage={jumpToMessage}
                  onOpenMedia={onOpenMedia}
                  onRequestDownloadMedia={onRequestDownloadMedia}
                  onOpenViewOnce={onOpenViewOnce}
                  onTranscribe={onTranscribeMessage}
                  onTranslate={onTranslateMessage}
                  onForward={(m) => setForwardMsg(m)}
                  onPinLocal={(m) => onTogglePinLocal(m.id)}
                  onStarLocal={(m) => onToggleStarLocal(m.id)}
                  onCopy={onCopyMessage}
                  onEdit={(m) => {
                    setReplyTo(null);
                    setEditing(m);
                    setText(m.decryptedText || m.message);
                  }}
                  onDelete={(m, forEveryone) => onDeleteMessage(m.id, forEveryone)}
                  onShareLocation={onShareLocation}
                  onDeclineLocation={onDeclineLocation}
                />
              </React.Fragment>
            );
          })
        )}
      </div>

      {showScrollBtn && (
        <button
          type="button"
          className="scroll-bottom-fab"
          onClick={() => {
            if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
          }}
          aria-label="Scroll to bottom"
        >
          <ArrowDown size={20} />
        </button>
      )}

      {/* Composer */}
      <MessageComposer
        text={text}
        onChangeText={(val) => {
          setText(val);
          if (!editing) onSaveDraft(val);
        }}
        onSend={({ isViewOnce, mentionedUserIds }) => {
          if (editing) {
            onEditMessage(editing.id, text.trim());
            setEditing(null);
          } else {
            onSendMessage(text.trim(), {
              replyToMessageId: replyTo?.id ?? null,
              isViewOnce,
              mentionedUserIds,
            });
            setReplyTo(null);
          }
          setText('');
          onSaveDraft('');
        }}
        onTyping={onTyping}
        replyTo={replyTo}
        onClearReply={() => setReplyTo(null)}
        editingMessage={editing}
        onCancelEdit={() => {
          setEditing(null);
          setText('');
        }}
        adminsOnlyBlocked={adminsOnlyBlocked}
        tofuBlocked={tofuBlocked}
        autoDeleteMinutes={autoDeleteMins}
        onChangeAutoDelete={chat.is_private_chat || chat.is_admin || groupInfo?.is_admin ? onChangeAutoDelete : undefined}
        uploadProgress={uploadProgress}
        onCancelUpload={onCancelUpload}
        onPickFiles={onPickFiles}
        onOpenCamera={onOpenCamera}
        onOpenStickers={onOpenStickers}
        onOpenAiImage={onOpenAiImage}
        onShareLocation={onShareLocation}
        onRequestLocation={onRequestLocation}
        members={members}
        isGroup={!chat.is_private_chat}
        recording={recording}
      />

      {/* Call Type Picker Modal */}
      <Modal
        open={callDialogOpen}
        onClose={() => setCallDialogOpen(false)}
        title={t('call_dialog_title')}
        subtitle={l('All calls are encrypted end-to-end with GCM1 signaling.', 'Tutte le chiamate sono crittografate End-to-End con segnalazione GCM1.')}
        size="sm"
      >
        <div className="flex-col gap-2">
          <button
            type="button"
            className="btn btn-primary w-full"
            onClick={() => {
              setCallDialogOpen(false);
              onStartCall(false);
            }}
          >
            <Phone size={16} /> Normal Call (Recommended)
          </button>
          <button
            type="button"
            className="btn btn-tonal w-full"
            onClick={() => {
              setCallDialogOpen(false);
              onStartCall(true);
            }}
          >
            <ShieldCheck size={16} /> IP-Protected Call (Relay Only)
          </button>
          <button type="button" className="btn btn-ghost w-full" onClick={() => setCallDialogOpen(false)}>
            Cancel
          </button>
        </div>
      </Modal>

      {/* Reaction Details Modal */}
      <Modal
        open={!!reactionDetailMsg}
        onClose={() => setReactionDetailMsg(null)}
        title="Reactions"
        size="sm"
      >
        <div className="flex-col gap-2">
          {(reactionDetailMsg?.reactions || []).map((r, i) => (
            <div key={i} className="grouped-row" style={{ borderRadius: 12, border: 'none' }}>
              <Avatar name={r.username} url={r.profile_picture_url} size={34} />
              <div className="grouped-row-text">
                <div className="grouped-row-title">{r.username}</div>
                {r.reaction_emoji === '📋' && (
                  <div className="grouped-row-sub">Copied message (audit)</div>
                )}
              </div>
              <span style={{ fontSize: 22 }}>{r.reaction_emoji}</span>
            </div>
          ))}
        </div>
      </Modal>

      {/* Read Receipts Modal */}
      <Modal
        open={readReceiptsModal.open}
        onClose={() => setReadReceiptsModal({ open: false, list: [], loading: false })}
        title={t('read_by_title')}
        size="sm"
      >
        {readReceiptsModal.loading ? (
          <div style={{ textAlign: 'center', padding: 20 }}>...</div>
        ) : readReceiptsModal.list.length === 0 ? (
          <div style={{ textAlign: 'center', padding: 20, color: 'var(--color-on-surface-variant)' }}>{t('not_read_yet')}</div>
        ) : (
          <div className="flex-col gap-2">
            {readReceiptsModal.list.map((rr, i) => (
              <div key={i} className="flex justify-between" style={{ padding: '6px 4px' }}>
                <span style={{ fontWeight: 600 }}>{rr.username}</span>
                <span className="mono" style={{ fontSize: 12, color: 'var(--color-on-surface-variant)' }}>
                  {rr.read_at}
                </span>
              </div>
            ))}
          </div>
        )}
      </Modal>

      {/* Forward Message Modal */}
      <Modal
        open={!!forwardMsg}
        onClose={() => setForwardMsg(null)}
        title={
          <span className="flex items-center gap-2">
            <Forward size={18} /> Forward message
          </span>
        }
        size="sm"
      >
        <div className="flex-col gap-1">
          {allChats.map((c) => (
            <button
              key={c.id}
              type="button"
              className="grouped-row"
              style={{ borderRadius: 12, border: 'none' }}
              onClick={() => {
                if (forwardMsg) onForwardMessage(forwardMsg, c.id);
                setForwardMsg(null);
              }}
            >
              <Avatar
                name={getChatDisplayName(c, currentUsername)}
                url={c.is_private_chat ? c.profile_picture_url : c.group_picture_url}
                size={36}
                isGroup={!c.is_private_chat}
              />
              <span style={{ fontWeight: 600 }}>{getChatDisplayName(c, currentUsername)}</span>
            </button>
          ))}
        </div>
      </Modal>
    </section>
  );
};
