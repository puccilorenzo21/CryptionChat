import React, { useEffect, useRef, useState } from 'react';
import {
  Camera,
  File as FileIcon,
  Image as ImageIcon,
  MapPin,
  Mic,
  Paperclip,
  Send,
  ShieldAlert,
  Smile,
  Sparkles,
  Square,
  Timer,
  Trash2,
  X,
} from 'lucide-react';
import type { GroupMember, Message, UploadProgress } from '../../types';
import { formatDuration } from '../common/format';
import { useI18n } from '../common/i18n';

interface MessageComposerProps {
  text: string;
  onChangeText: (val: string) => void;
  onSend: (opts: { isViewOnce: boolean; mentionedUserIds: number[] }) => void;
  onTyping?: (isTyping: boolean) => void;
  replyTo: Message | null;
  onClearReply: () => void;
  editingMessage: Message | null;
  onCancelEdit: () => void;
  adminsOnlyBlocked?: boolean;
  tofuBlocked?: boolean;
  autoDeleteMinutes?: number;
  onChangeAutoDelete?: (mins: number) => void;
  uploadProgress?: UploadProgress | null;
  onCancelUpload?: () => void;
  onPickFiles: (files: File[], isViewOnce: boolean) => void;
  onOpenCamera: () => void;
  onOpenStickers: () => void;
  onOpenAiImage: () => void;
  onShareLocation: () => void;
  onRequestLocation: () => void;
  members?: GroupMember[];
  isGroup?: boolean;
  recording: {
    active: boolean;
    durationMs: number;
    levels: number[];
    onStart: () => void;
    onStopSend: (isViewOnce: boolean) => void;
    onCancel: () => void;
  };
}

export const MessageComposer: React.FC<MessageComposerProps> = ({
  text,
  onChangeText,
  onSend,
  onTyping,
  replyTo,
  onClearReply,
  editingMessage,
  onCancelEdit,
  adminsOnlyBlocked = false,
  tofuBlocked = false,
  autoDeleteMinutes = 0,
  onChangeAutoDelete,
  uploadProgress = null,
  onCancelUpload,
  onPickFiles,
  onOpenCamera,
  onOpenStickers,
  onOpenAiImage,
  onShareLocation,
  onRequestLocation,
  members = [],
  isGroup = false,
  recording,
}) => {
  const [attachOpen, setAttachOpen] = useState(false);
  const [timerOpen, setTimerOpen] = useState(false);
  const [isViewOnce, setIsViewOnce] = useState(false);
  const [mentionedIds, setMentionedIds] = useState<number[]>([]);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const { t, l } = useI18n();

  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const docInputRef = useRef<HTMLInputElement | null>(null);
  const typingTimerRef = useRef<number | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const disabled = adminsOnlyBlocked || tofuBlocked;

  useEffect(() => {
    if (editingMessage || replyTo) textareaRef.current?.focus();
  }, [editingMessage, replyTo]);

  const handleTextChange = (val: string) => {
    onChangeText(val);
    if (onTyping) {
      onTyping(val.trim().length > 0);
      if (typingTimerRef.current) window.clearTimeout(typingTimerRef.current);
      typingTimerRef.current = window.setTimeout(() => onTyping(false), 3000);
    }
    if (isGroup) {
      const m = val.match(/(?:^|\s)@([A-Za-z0-9_.-]*)$/);
      setMentionQuery(m ? m[1].toLowerCase() : null);
    } else {
      setMentionQuery(null);
    }
  };

  const insertMention = (username: string, userId?: number) => {
    const replaced = text.replace(/(?:^|\s)@[A-Za-z0-9_.-]*$/, (match) =>
      match.startsWith(' ') ? ` @${username} ` : `@${username} `,
    );
    onChangeText(replaced);
    if (userId) setMentionedIds((prev) => (prev.includes(userId) ? prev : [...prev, userId]));
    setMentionQuery(null);
    textareaRef.current?.focus();
  };

  const handleSubmit = () => {
    if (disabled || !text.trim()) return;
    onSend({ isViewOnce, mentionedUserIds: mentionedIds });
    setIsViewOnce(false);
    setMentionedIds([]);
    setMentionQuery(null);
    if (typingTimerRef.current) window.clearTimeout(typingTimerRef.current);
    onTyping?.(false);
  };

  const filteredMembers = mentionQuery !== null
    ? members.filter((m) => m.username.toLowerCase().includes(mentionQuery)).slice(0, 6)
    : [];

  return (
    <div className="composer-stack">
      {adminsOnlyBlocked && (
        <div className="chat-banner warning" style={{ borderRadius: 12, border: 'none' }}>
          <ShieldAlert size={15} /> Only group admins can send messages in this group.
        </div>
      )}

      {uploadProgress && (
        <div className="composer-bar-preview" style={{ borderLeftColor: 'var(--color-accent)' }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="flex justify-between" style={{ fontSize: 12, fontWeight: 600 }}>
              <span className="truncate">Uploading {uploadProgress.fileName}...</span>
              <span className="mono">{Math.round(uploadProgress.percent)}%</span>
            </div>
            <div className="update-progress-track">
              <div className="update-progress-fill" style={{ width: `${uploadProgress.percent}%` }} />
            </div>
          </div>
          {uploadProgress.cancellable && onCancelUpload && (
            <button type="button" className="icon-btn icon-btn-sm" onClick={onCancelUpload}>
              <X size={16} />
            </button>
          )}
        </div>
      )}

      {(replyTo || editingMessage) && (
        <div className="composer-bar-preview">
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--color-primary)' }}>
              {editingMessage ? 'Editing message' : `Replying to ${replyTo?.username}`}
            </div>
            <div className="truncate" style={{ fontSize: 12.5, color: 'var(--color-on-surface-variant)' }}>
              {editingMessage
                ? editingMessage.decryptedText || editingMessage.message
                : replyTo?.decryptedText || replyTo?.message}
            </div>
          </div>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            onClick={editingMessage ? onCancelEdit : onClearReply}
          >
            <X size={16} />
          </button>
        </div>
      )}

      <input
        ref={imageInputRef}
        type="file"
        accept="image/*,video/*"
        multiple
        hidden
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          if (files.length) onPickFiles(files, isViewOnce);
          setIsViewOnce(false);
          e.target.value = '';
        }}
      />
      <input
        ref={docInputRef}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          if (files.length) onPickFiles(files, isViewOnce);
          setIsViewOnce(false);
          e.target.value = '';
        }}
      />

      <div className="composer-row">
        {recording.active ? (
          <div className="recording-pill">
            <span className="rec-dot" />
            <span className="mono" style={{ fontWeight: 700, minWidth: 44 }}>
              {formatDuration(recording.durationMs, true)}
            </span>
            <div className="rec-waveform">
              {(recording.levels.length ? recording.levels : Array.from({ length: 24 }, () => 18)).map((lvl, i) => (
                <span key={i} className="rec-wave-bar" style={{ height: `${Math.max(12, Math.min(100, lvl))}%` }} />
              ))}
            </div>
            <button type="button" className="icon-btn icon-btn-sm icon-btn-danger" onClick={recording.onCancel} title="Cancel recording">
              <Trash2 size={17} />
            </button>
          </div>
        ) : (
          <div className="composer-pill">
            {/* Mention autocomplete popover */}
            {mentionQuery !== null && (
              <div className="popover-menu" style={{ left: 8, width: 240 }}>
                <button type="button" className="popover-item" onClick={() => insertMention('All')}>
                  <strong>@All</strong> — notify everyone
                </button>
                {filteredMembers.map((m) => (
                  <button key={m.user_id} type="button" className="popover-item" onClick={() => insertMention(m.username, m.user_id)}>
                    @{m.username}
                  </button>
                ))}
              </div>
            )}

            {/* Attachment menu popover */}
            {attachOpen && (
              <div className="popover-menu" style={{ left: 0 }} onMouseLeave={() => setAttachOpen(false)}>
                <button type="button" className="popover-item" onClick={() => { setAttachOpen(false); onOpenCamera(); }}>
                  <Camera size={16} /> Camera
                </button>
                <button type="button" className="popover-item" onClick={() => { setAttachOpen(false); imageInputRef.current?.click(); }}>
                  <ImageIcon size={16} /> Photo / Video
                </button>
                <button type="button" className="popover-item" onClick={() => { setAttachOpen(false); docInputRef.current?.click(); }}>
                  <FileIcon size={16} /> Document
                </button>
                <button type="button" className="popover-item" onClick={() => { setAttachOpen(false); onOpenAiImage(); }}>
                  <Sparkles size={16} /> AI Image (Pollinations)
                </button>
                <button type="button" className="popover-item" onClick={() => { setAttachOpen(false); onShareLocation(); }}>
                  <MapPin size={16} /> My Location
                </button>
                <button type="button" className="popover-item" onClick={() => { setAttachOpen(false); onRequestLocation(); }}>
                  <MapPin size={16} /> Request Location
                </button>
              </div>
            )}

            {/* Ephemeral Auto-Delete Timer popover */}
            {timerOpen && onChangeAutoDelete && (
              <div className="popover-menu" style={{ right: 8 }} onMouseLeave={() => setTimerOpen(false)}>
                <div style={{ padding: '4px 10px', fontSize: 11, fontWeight: 700, color: 'var(--color-on-surface-variant)' }}>
                  Disappearing Messages
                </div>
                {[0, 1, 5, 15, 30, 60].map((mins) => (
                  <button
                    key={mins}
                    type="button"
                    className="popover-item"
                    style={{ justifyContent: 'space-between' }}
                    onClick={() => {
                      onChangeAutoDelete(mins);
                      setTimerOpen(false);
                    }}
                  >
                    <span>{mins === 0 ? 'Off (Never)' : `${mins} min`}</span>
                    {autoDeleteMinutes === mins && <span style={{ color: 'var(--color-primary)' }}>●</span>}
                  </button>
                ))}
              </div>
            )}

            <button
              type="button"
              className={`icon-btn icon-btn-sm ${attachOpen ? 'active' : ''}`}
              disabled={disabled}
              onClick={() => setAttachOpen((a) => !a)}
              title="Attach"
            >
              <Paperclip size={19} />
            </button>

            <button
              type="button"
              className="icon-btn icon-btn-sm"
              disabled={disabled}
              onClick={onOpenStickers}
              title="Stickers"
            >
              <Smile size={19} />
            </button>

            <textarea
              ref={textareaRef}
              className="composer-textarea"
              rows={1}
              disabled={disabled}
              value={text}
              onChange={(e) => handleTextChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  handleSubmit();
                } else if (e.key === 'Escape') {
                  if (editingMessage) onCancelEdit();
                  else if (replyTo) onClearReply();
                }
              }}
              placeholder={
                tofuBlocked
                  ? l('Messaging blocked until key change is reviewed', 'Invio bloccato finché non verifichi la nuova chiave')
                  : adminsOnlyBlocked
                    ? l('Admins only', 'Solo admin')
                    : t('hint_type_message')
              }
            />

            {onChangeAutoDelete && (
              <button
                type="button"
                className={`icon-btn icon-btn-sm ${autoDeleteMinutes > 0 ? 'active' : ''}`}
                disabled={disabled}
                onClick={() => setTimerOpen((t) => !t)}
                title={autoDeleteMinutes > 0 ? `Auto-delete: ${autoDeleteMinutes}m` : 'Disappearing timer'}
              >
                <Timer size={18} />
              </button>
            )}

            <button
              type="button"
              className={`icon-btn icon-btn-sm ${isViewOnce ? 'active' : ''}`}
              disabled={disabled}
              onClick={() => setIsViewOnce((v) => !v)}
              title="View-Once Ephemeral Message"
              style={{ fontWeight: 800, fontSize: 13 }}
            >
              ①
            </button>
          </div>
        )}

        {recording.active ? (
          <button
            type="button"
            className="composer-fab"
            onClick={() => {
              recording.onStopSend(isViewOnce);
              setIsViewOnce(false);
            }}
            aria-label="Stop and send recording"
          >
            {recording.durationMs < 1000 ? <Square size={18} /> : <Send size={20} />}
          </button>
        ) : text.trim().length > 0 || editingMessage ? (
          <button
            type="button"
            className="composer-fab"
            disabled={disabled}
            onClick={handleSubmit}
            aria-label="Send message"
          >
            <Send size={20} />
          </button>
        ) : (
          <button
            type="button"
            className="composer-fab mic"
            disabled={disabled}
            onClick={recording.onStart}
            aria-label="Record voice note"
          >
            <Mic size={20} />
          </button>
        )}
      </div>
    </div>
  );
};
