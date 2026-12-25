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

export interface OutboxBubbleItem {
  id: string;
  text: string;
  createdAt: number;
  status: 'queued' | 'sending' | 'failed';
  error?: string | null;
}

interface ChatRoomProps {
  chat: ChatSummary;
  groupInfo: GroupInfo | null;
  members: GroupMember[];
  messages: Message[];
  outboxItems?: OutboxBubbleItem[];
  onRetryOutboxItem?: (id: string) => void;
  onCancelOutboxItem?: (id: string) => void;
  typingUsers: string[];
  currentUserId: number;
  currentUsername: string;
  userCoords?: { lat: number; lng: number } | null;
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
  onDeleteZkMessage?: (messageId: number) => void;
  onReact: (messageId: number, emoji: string) => void;
  onFetchReadReceipts: (messageId: number) => Promise<ReadReceipt[]>;
  onForwardMessage: (msg: Message, targetGroupId: number) => void;
  onTogglePinLocal: (messageId: number) => void;
  onToggleStarLocal: (messageId: number) => void;
  onCopyMessage: (msg: Message) => void;
  onTranslateMessage: (msg: Message) => void;
  onTranscribeMessage: (msg: Message) => void;
  onSaveTranscript?: (msg: Message, text: string) => void;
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
  dictating?: boolean;
  onToggleDictation?: () => void;
  recording: {
    active: boolean;
    locked?: boolean;
    durationMs: number;
    levels: number[];
    onStart: () => void;
    onLock?: () => void;
    onStopSend: (isViewOnce: boolean) => void;
    onCancel: () => void;
  };
}

export const ChatRoom: React.FC<ChatRoomProps> = ({
  chat,
  groupInfo,
  members,
  messages,
  outboxItems = [],
  onRetryOutboxItem,
  onCancelOutboxItem,
  typingUsers,
  currentUserId,
  currentUsername,
  userCoords = null,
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
  onDeleteZkMessage,
  onReact,
  onFetchReadReceipts,
  onForwardMessage,
  onTogglePinLocal,
  onToggleStarLocal,
  onCopyMessage,
  onTranslateMessage,
  onTranscribeMessage,
  onSaveTranscript,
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
  dictating = false,
  onToggleDictation,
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
  }, [messages.length, outboxItems.length, chat.id]);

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

  const subtitle =
    typingUsers.length === 1
      ? l(`${typingUsers[0]} is typing...`, `${typingUsers[0]} sta scrivendo...`)
      : typingUsers.length > 1
        ? l('Multiple people are typing...', 'Più persone stanno scrivendo...')
        : chat.is_private_chat
          ? (groupInfo?.other_user_is_online || chat.is_online)
            ? l('Online', 'Online')
            : groupInfo?.other_user_last_seen
              ? l(
                  `Last seen ${groupInfo.other_user_last_seen.slice(11, 16)} UTC`,
                  `Ultimo accesso ${groupInfo.other_user_last_seen.slice(11, 16)} UTC`,
                )
              : l('End-to-End Encrypted', 'Crittografia End-to-End')
          : `${members.length || ''} ${members.length ? l('members • ', 'membri • ') : ''}${l('Group', 'Gruppo')} E2EE v${groupInfo?.e2ee_version ?? chat.e2ee_version}`;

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
          <span>{l('Drop files to encrypt & send', 'Rilascia i file per cifrarli e inviarli')}</span>
        </div>
      )}

      {/* Topbar */}
      <header className="chat-topbar">
        <button type="button" className="icon-btn mobile-only" onClick={onBack} aria-label={l('Back', 'Indietro')}>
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
            title={l(`Security & Safety (${trustState})`, `Sicurezza e Verifica (${trustState})`)}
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
              title={callsDisabled ? t('call_error_tor_enabled') : l('Voice Call', 'Chiamata Vocale')}
            >
              <Phone size={19} />
            </button>
          )}

          <button
            type="button"
            className={`icon-btn ${searchOpen ? 'active' : ''}`}
            onClick={() => setSearchOpen((s) => !s)}
            title={l('Search in chat', 'Cerca in chat')}
          >
            <Search size={19} />
          </button>

          <button type="button" className="icon-btn" onClick={() => setMenuOpen((m) => !m)} title={l('Chat menu', 'Menu chat')}>
            <MoreVertical size={19} />
          </button>

          {menuOpen && (
            <div
              className="popover-menu"
              style={{ top: '100%', bottom: 'auto', right: 0, marginTop: 4 }}
              onMouseLeave={() => setMenuOpen(false)}
            >
              <button type="button" className="popover-item" onClick={() => { setMenuOpen(false); onOpenGroupDrawer(); }}>
                <Info size={15} /> {chat.is_private_chat ? l('Chat Info', 'Info Chat') : l('Group Info & Members', 'Info Gruppo e Membri')}
              </button>
              <button type="button" className="popover-item" onClick={() => { setMenuOpen(false); onOpenSafetyModal(); }}>
                <ShieldCheck size={15} /> {l('Safety Number & QR', 'Codice Sicurezza e QR')}
              </button>
              <button type="button" className="popover-item" onClick={() => { setMenuOpen(false); onOpenBackgroundModal(); }}>
                <ImageIcon size={15} /> {l('Chat Background', 'Sfondo Chat')}
              </button>
              <button type="button" className="popover-item" onClick={() => { setMenuOpen(false); onRotateKeys(); }}>
                <RefreshCw size={15} /> {l('Regenerate Chat Keys', 'Rigenera Chiavi Chat')}
              </button>
              <button type="button" className="popover-item danger" onClick={() => { setMenuOpen(false); onClearChat(); }}>
                <Trash2 size={15} /> {l('Clear Chat', 'Svuota Chat')}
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
            <strong>{l('Identity key changed!', 'Chiave identità cambiata!')}</strong>{' '}
            {l('Messaging is paused until you verify this contact.', 'L’invio è sospeso finché non verifichi questo contatto.')}
          </span>
          <button type="button" className="btn btn-sm" style={{ background: '#fff', color: '#93000A' }} onClick={onOpenSafetyModal}>
            {l('Verify', 'Verifica')}
          </button>
        </div>
      )}

      {/* Pinned Local Message Banner */}
      {pinnedMsg && (
        <div className="chat-banner pin" onClick={() => jumpToMessage(pinnedMsg.id)}>
          <Pin size={15} color="var(--color-primary)" />
          <span className="truncate" style={{ flex: 1 }}>
            <strong>{l('Pinned', 'Fissato')}:</strong> {pinnedMsg.decryptedText || pinnedMsg.message}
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
            placeholder={l('Search decrypted messages...', 'Cerca nei messaggi decifrati...')}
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
        {visibleMessages.length === 0 && outboxItems.length === 0 ? (
          <div className="flex-col items-center justify-center gap-2" style={{ flex: 1, opacity: 0.72, textAlign: 'center' }}>
            <Lock size={34} color="var(--color-primary)" />
            <div style={{ fontWeight: 700 }}>{l('End-to-End Encrypted', 'Crittografia End-to-End')}</div>
            <div style={{ fontSize: 12.5, maxWidth: 320 }}>
              {l(
                `Messages in this chat are secured with ${chat.is_private_chat ? 'X3DH + Double Ratchet (DR1)' : 'Group Sender Keys (SK1/SK2)'}.`,
                `I messaggi in questa chat sono protetti con ${chat.is_private_chat ? 'X3DH + Double Ratchet (DR1)' : 'Sender Keys di gruppo (SK1/SK2)'}.`,
              )}
            </div>
          </div>
        ) : (
          <>
            {visibleMessages.map((msg, idx) => {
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
                    currentUserId={currentUserId}
                    currentUsername={currentUsername}
                    userCoords={userCoords}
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
                    onSaveTranscript={onSaveTranscript}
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
                    onDeleteZk={onDeleteZkMessage ? (m) => onDeleteZkMessage(m.id) : undefined}
                    onShareLocation={onShareLocation}
                    onDeclineLocation={onDeclineLocation}
                  />
                </React.Fragment>
              );
            })}

            {/* Pending / Failed Offline Outbox Bubbles */}
            {!searchTerm && outboxItems.map((item) => {
              const fakeMsg: Message = {
                id: -item.createdAt,
                localClientId: item.id,
                group_id: chat.id,
                user_id: currentUserId,
                username: currentUsername,
                message: item.text,
                decryptedText: item.text,
                message_type: 'text',
                timestamp: new Date(item.createdAt).toISOString().slice(0, 19).replace('T', ' '),
                isEdited: false,
                status: -1,
                replyToMessageId: null,
                replyToUsername: null,
                replyToMessageContent: null,
                replyToMessageType: null,
                replyToIsViewOnce: false,
                profile_picture_url: null,
                file_id: null,
                file_url: null,
                file_name: null,
                file_mime_type: null,
                file_size: null,
                audio_duration: null,
                reactions: [],
                is_view_once: false,
                is_viewed_by_me: false,
                isLocalPending: true,
              };
              return (
                <MessageBubble
                  key={`outbox-${item.id}`}
                  message={fakeMsg}
                  isMine
                  isGroup={!chat.is_private_chat}
                  currentUserId={currentUserId}
                  currentUsername={currentUsername}
                  outboxStatus={item.status}
                  outboxError={item.error}
                  onRetryOutbox={onRetryOutboxItem ? () => onRetryOutboxItem(item.id) : undefined}
                  onCancelOutbox={onCancelOutboxItem ? () => onCancelOutboxItem(item.id) : undefined}
                  onReply={() => {}}
                  onReact={() => {}}
                  onOpenReactionDetails={() => {}}
                  onOpenReadReceipts={() => {}}
                  onJumpToMessage={() => {}}
                  onOpenMedia={() => {}}
                  onRequestDownloadMedia={() => {}}
                  onOpenViewOnce={() => {}}
                  onTranslate={() => {}}
                  onForward={() => {}}
                  onPinLocal={() => {}}
                  onStarLocal={() => {}}
                  onCopy={() => {}}
                  onEdit={() => {}}
                  onDelete={() => {}}
                />
              );
            })}
          </>
        )}
      </div>

      {showScrollBtn && (
        <button
          type="button"
          className="scroll-bottom-fab"
          onClick={() => {
            if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
          }}
          aria-label={l('Scroll to bottom', 'Scorri in fondo')}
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
        dictating={dictating}
        onToggleDictation={onToggleDictation}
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
            <Phone size={16} /> {t('call_dialog_btn_normal')}
          </button>
          <button
            type="button"
            className="btn btn-tonal w-full"
            onClick={() => {
              setCallDialogOpen(false);
              onStartCall(true);
            }}
          >
            <ShieldCheck size={16} /> {t('call_dialog_btn_protected')}
          </button>
          <button type="button" className="btn btn-ghost w-full" onClick={() => setCallDialogOpen(false)}>
            {t('call_dialog_btn_cancel')}
          </button>
        </div>
      </Modal>

      {/* Reaction Details Modal */}
      <Modal
        open={!!reactionDetailMsg}
        onClose={() => setReactionDetailMsg(null)}
        title={l('Reactions', 'Reazioni')}
        size="sm"
      >
        <div className="flex-col gap-2">
          {(reactionDetailMsg?.reactions || []).map((r, i) => (
            <div key={i} className="grouped-row" style={{ borderRadius: 12, border: 'none' }}>
              <Avatar name={r.username} url={r.profile_picture_url} size={34} />
              <div className="grouped-row-text">
                <div className="grouped-row-title">{r.username}</div>
                {r.reaction_emoji === '📋' && (
                  <div className="grouped-row-sub">{l('Copied message (audit)', 'Messaggio copiato (audit)')}</div>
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
            <Forward size={18} /> {l('Forward message', 'Inoltra messaggio')}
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
