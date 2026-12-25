import React, { useEffect, useRef, useState } from 'react';
import {
  Camera,
  ChevronLeft,
  ChevronUp,
  File as FileIcon,
  Image as ImageIcon,
  Lock,
  MapPin,
  Mic,
  Paperclip,
  Send,
  ShieldAlert,
  Smile,
  Sparkles,
  Square,
  Sticker,
  Timer,
  Trash2,
  X,
} from 'lucide-react';
import type { GroupMember, Message, UploadProgress } from '../../types';
import { EmojiPicker } from '../common/EmojiPicker';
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
  dictating = false,
  onToggleDictation,
  recording,
}) => {
  const [attachOpen, setAttachOpen] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [timerOpen, setTimerOpen] = useState(false);
  const [isViewOnce, setIsViewOnce] = useState(false);
  const [mentionedIds, setMentionedIds] = useState<number[]>([]);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [micGesture, setMicGesture] = useState<{ dx: number; dy: number; holding: boolean }>({
    dx: 0,
    dy: 0,
    holding: false,
  });
  const { t, l } = useI18n();

  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const docInputRef = useRef<HTMLInputElement | null>(null);
  const typingTimerRef = useRef<number | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const micPtrRef = useRef<{ startX: number; startY: number; startTs: number; pointerId: number; locked: boolean; cancelled: boolean } | null>(null);
  const suppressNextClickRef = useRef(false);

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

  const insertEmoji = (em: string) => {
    const el = textareaRef.current;
    if (!el) {
      handleTextChange(text + em);
      return;
    }
    const start = el.selectionStart ?? text.length;
    const end = el.selectionEnd ?? text.length;
    const next = text.slice(0, start) + em + text.slice(end);
    handleTextChange(next);
    window.requestAnimationFrame(() => {
      el.focus();
      const pos = start + em.length;
      el.setSelectionRange(pos, pos);
    });
  };

  const handleSubmit = () => {
    if (disabled || !text.trim()) return;
    onSend({ isViewOnce, mentionedUserIds: mentionedIds });
    setIsViewOnce(false);
    setMentionedIds([]);
    setMentionQuery(null);
    setEmojiOpen(false);
    if (typingTimerRef.current) window.clearTimeout(typingTimerRef.current);
    onTyping?.(false);
  };

  // Hold-to-record + Slide-left-to-cancel + Slide-up-to-lock (with desktop click fallback)
  const handleMicPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (disabled || recording.active) return;
    micPtrRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      startTs: Date.now(),
      pointerId: e.pointerId,
      locked: false,
      cancelled: false,
    };
    setMicGesture({ dx: 0, dy: 0, holding: true });
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    recording.onStart();
  };

  const handleMicPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const st = micPtrRef.current;
    if (!st || st.locked || st.cancelled) return;
    const dx = e.clientX - st.startX;
    const dy = e.clientY - st.startY;
    setMicGesture({ dx: Math.min(0, dx), dy: Math.min(0, dy), holding: true });

    if (dx <= -90) {
      st.cancelled = true;
      suppressNextClickRef.current = true;
      setMicGesture({ dx: 0, dy: 0, holding: false });
      recording.onCancel();
      micPtrRef.current = null;
    } else if (dy <= -65) {
      st.locked = true;
      suppressNextClickRef.current = true;
      setMicGesture({ dx: 0, dy: 0, holding: false });
      recording.onLock?.();
    }
  };

  const handleMicPointerUp = () => {
    const st = micPtrRef.current;
    setMicGesture({ dx: 0, dy: 0, holding: false });
    if (!st) return;
    const heldMs = Date.now() - st.startTs;
    micPtrRef.current = null;

    if (st.locked || st.cancelled) return;
    // Quick tap (< 380ms): treat as desktop click-to-record-and-lock fallback!
    if (heldMs < 380) {
      recording.onLock?.();
      suppressNextClickRef.current = true;
      return;
    }
    // Hold-and-release: stop & send (min 1s enforced by recorder)
    suppressNextClickRef.current = true;
    if (heldMs < 1000) {
      recording.onCancel();
    } else {
      recording.onStopSend(isViewOnce);
      setIsViewOnce(false);
    }
  };

  const filteredMembers =
    mentionQuery !== null
      ? members.filter((m) => m.username.toLowerCase().includes(mentionQuery)).slice(0, 6)
      : [];

  return (
    <div className="composer-stack">
      {adminsOnlyBlocked && (
        <div className="chat-banner warning" style={{ borderRadius: 12, border: 'none' }}>
          <ShieldAlert size={15} /> {l('Only group admins can send messages in this group.', 'Solo gli admin possono inviare messaggi in questo gruppo.')}
        </div>
      )}

      {uploadProgress && (
        <div className="composer-bar-preview" style={{ borderLeftColor: 'var(--color-accent)' }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="flex justify-between" style={{ fontSize: 12, fontWeight: 600 }}>
              <span className="truncate">{l(`Uploading ${uploadProgress.fileName}...`, `Caricamento ${uploadProgress.fileName}...`)}</span>
              <span className="mono">{Math.round(uploadProgress.percent)}%</span>
            </div>
            <div className="update-progress-track">
              <div className="update-progress-fill" style={{ width: `${uploadProgress.percent}%` }} />
            </div>
          </div>
          {uploadProgress.cancellable && onCancelUpload && (
            <button type="button" className="icon-btn icon-btn-sm" onClick={onCancelUpload} aria-label={l('Cancel upload', 'Annulla caricamento')}>
              <X size={16} />
            </button>
          )}
        </div>
      )}

      {(replyTo || editingMessage) && (
        <div className="composer-bar-preview">
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--color-primary)' }}>
              {editingMessage
                ? l('Editing message', 'Modifica messaggio')
                : l(`Replying to ${replyTo?.username}`, `Risposta a ${replyTo?.username}`)}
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
            aria-label={l('Cancel', 'Annulla')}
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

      {micGesture.holding && recording.active && !recording.locked && (
        <div className="rec-gesture-hint">
          <span style={{ opacity: Math.min(1, 0.7 + Math.abs(micGesture.dx) / 90), color: micGesture.dx < -45 ? 'var(--color-error)' : undefined }}>
            <ChevronLeft size={14} style={{ verticalAlign: 'middle' }} /> {l('Slide left to cancel', 'Scorri a sinistra per annullare')}
          </span>
          <span style={{ opacity: Math.min(1, 0.7 + Math.abs(micGesture.dy) / 65), color: micGesture.dy < -30 ? 'var(--color-primary)' : undefined }}>
            <ChevronUp size={14} style={{ verticalAlign: 'middle' }} /> {l('Slide up to lock', 'Scorri in alto per bloccare')}
          </span>
        </div>
      )}

      <div className="composer-row">
        {recording.active ? (
          <div className="recording-pill">
            <span className="rec-dot" />
            {recording.locked && (
              <span title={l('Recording locked', 'Registrazione bloccata')} style={{ color: 'var(--color-primary)', display: 'inline-flex' }}>
                <Lock size={14} />
              </span>
            )}
            <span className="mono" style={{ fontWeight: 700, minWidth: 44 }}>
              {formatDuration(recording.durationMs, true)}
            </span>
            <div className="rec-waveform">
              {(recording.levels.length ? recording.levels : Array.from({ length: 24 }, () => 18)).map((lvl, i) => (
                <span key={i} className="rec-wave-bar" style={{ height: `${Math.max(12, Math.min(100, lvl * (lvl <= 1 ? 100 : 1)))}%` }} />
              ))}
            </div>
            <button type="button" className="icon-btn icon-btn-sm icon-btn-danger" onClick={recording.onCancel} title={l('Cancel recording', 'Annulla registrazione')}>
              <Trash2 size={17} />
            </button>
          </div>
        ) : (
          <div className="composer-pill">
            {/* Mention autocomplete popover */}
            {mentionQuery !== null && (
              <div className="popover-menu" style={{ left: 8, width: 240 }}>
                <button type="button" className="popover-item" onClick={() => insertMention('All')}>
                  <strong>@All</strong> — {l('notify everyone', 'notifica tutti')}
                </button>
                {filteredMembers.map((m) => (
                  <button key={m.user_id} type="button" className="popover-item" onClick={() => insertMention(m.username, m.user_id)}>
                    @{m.username}
                  </button>
                ))}
              </div>
            )}

            {/* Full Searchable Emoji Picker popover */}
            {emojiOpen && (
              <div className="composer-emoji-popover">
                <EmojiPicker onSelect={insertEmoji} onClose={() => setEmojiOpen(false)} />
              </div>
            )}

            {/* Attachment menu popover */}
            {attachOpen && (
              <div className="popover-menu" style={{ left: 0 }} onMouseLeave={() => setAttachOpen(false)}>
                <button type="button" className="popover-item" onClick={() => { setAttachOpen(false); onOpenCamera(); }}>
                  <Camera size={16} /> {l('Camera', 'Fotocamera')}
                </button>
                <button type="button" className="popover-item" onClick={() => { setAttachOpen(false); imageInputRef.current?.click(); }}>
                  <ImageIcon size={16} /> {l('Photo / Video', 'Foto / Video')}
                </button>
                <button type="button" className="popover-item" onClick={() => { setAttachOpen(false); docInputRef.current?.click(); }}>
                  <FileIcon size={16} /> {l('Document', 'Documento')}
                </button>
                <button type="button" className="popover-item" onClick={() => { setAttachOpen(false); onOpenAiImage(); }}>
                  <Sparkles size={16} /> {l('AI Image (Pollinations)', 'Immagine AI (Pollinations)')}
                </button>
                <button type="button" className="popover-item" onClick={() => { setAttachOpen(false); onShareLocation(); }}>
                  <MapPin size={16} /> {l('My Location', 'La mia posizione')}
                </button>
                <button type="button" className="popover-item" onClick={() => { setAttachOpen(false); onRequestLocation(); }}>
                  <MapPin size={16} /> {l('Request Location', 'Richiedi posizione')}
                </button>
                {onToggleDictation && (
                  <button type="button" className="popover-item" onClick={() => { setAttachOpen(false); onToggleDictation(); }}>
                    <Mic size={16} /> {dictating ? l('Stop dictation', 'Ferma dettatura') : l('Voice dictation', 'Dettatura vocale')}
                  </button>
                )}
                <button type="button" className="popover-item mobile-only" onClick={() => { setAttachOpen(false); setEmojiOpen(false); onOpenStickers(); }}>
                  <Sticker size={16} /> {l('Stickers', 'Sticker')}
                </button>
                {onChangeAutoDelete && (
                  <button type="button" className="popover-item mobile-only" onClick={() => { setAttachOpen(false); setTimerOpen(true); }}>
                    <Timer size={16} /> {autoDeleteMinutes > 0 ? l(`Auto-delete: ${autoDeleteMinutes}m`, `Auto-eliminazione: ${autoDeleteMinutes}m`) : l('Disappearing timer', 'Timer scomparsa')}
                  </button>
                )}
                <button type="button" className="popover-item mobile-only" onClick={() => { setAttachOpen(false); setIsViewOnce((v) => !v); }}>
                  <span style={{ width: 16, textAlign: 'center', fontWeight: 800 }}>①</span> {isViewOnce ? l('View-Once: ON', 'Visualizzazione unica: ON') : l('View-Once', 'Visualizzazione unica')}
                </button>
              </div>
            )}

            {/* Ephemeral Auto-Delete Timer popover */}
            {timerOpen && onChangeAutoDelete && (
              <div className="popover-menu" style={{ right: 8 }} onMouseLeave={() => setTimerOpen(false)}>
                <div style={{ padding: '4px 10px', fontSize: 11, fontWeight: 700, color: 'var(--color-on-surface-variant)' }}>
                  {l('Disappearing Messages', 'Messaggi a scomparsa')}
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
                    <span>{mins === 0 ? l('Off (Never)', 'Disattivato (Mai)') : `${mins} min`}</span>
                    {autoDeleteMinutes === mins && <span style={{ color: 'var(--color-primary)' }}>●</span>}
                  </button>
                ))}
              </div>
            )}

            <button
              type="button"
              className={`icon-btn icon-btn-sm ${attachOpen ? 'active' : ''}`}
              disabled={disabled}
              onClick={() => {
                setEmojiOpen(false);
                setAttachOpen((a) => !a);
              }}
              title={l('Attach', 'Allega')}
            >
              <Paperclip size={19} />
            </button>

            <button
              type="button"
              className={`icon-btn icon-btn-sm ${emojiOpen ? 'active' : ''}`}
              disabled={disabled}
              onClick={() => {
                setAttachOpen(false);
                setEmojiOpen((o) => !o);
              }}
              title={l('Emojis', 'Emoji')}
            >
              <Smile size={19} />
            </button>

            <button
              type="button"
              className="icon-btn icon-btn-sm composer-secondary-action"
              disabled={disabled}
              onClick={() => {
                setEmojiOpen(false);
                onOpenStickers();
              }}
              title={l('Stickers', 'Sticker')}
            >
              <Sticker size={18} />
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
                  setEmojiOpen(false);
                  if (editingMessage) onCancelEdit();
                  else if (replyTo) onClearReply();
                }
              }}
              placeholder={
                dictating
                  ? l('Listening... speak now', 'In ascolto... parla ora')
                  : tofuBlocked
                    ? l('Verify key to send', 'Verifica chiave per scrivere')
                    : adminsOnlyBlocked
                      ? l('Admins only', 'Solo admin')
                      : t('hint_type_message')
              }
            />

            {onChangeAutoDelete && (
              <button
                type="button"
                className={`icon-btn icon-btn-sm composer-secondary-action ${autoDeleteMinutes > 0 ? 'active' : ''}`}
                disabled={disabled}
                onClick={() => setTimerOpen((o) => !o)}
                title={autoDeleteMinutes > 0 ? l(`Auto-delete: ${autoDeleteMinutes}m`, `Auto-eliminazione: ${autoDeleteMinutes}m`) : l('Disappearing timer', 'Timer scomparsa')}
              >
                <Timer size={18} />
              </button>
            )}

            <button
              type="button"
              className={`icon-btn icon-btn-sm ${isViewOnce ? 'active' : 'composer-secondary-action'}`}
              disabled={disabled}
              onClick={() => setIsViewOnce((v) => !v)}
              title={l('View-Once Ephemeral Message', 'Messaggio effimero visualizzazione unica')}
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
            aria-label={l('Stop and send recording', 'Ferma e invia vocale')}
          >
            {recording.durationMs < 1000 ? <Square size={18} /> : <Send size={20} />}
          </button>
        ) : text.trim().length > 0 || editingMessage ? (
          <button
            type="button"
            className="composer-fab"
            disabled={disabled}
            onClick={handleSubmit}
            aria-label={l('Send message', 'Invia messaggio')}
          >
            <Send size={20} />
          </button>
        ) : (
          <button
            type="button"
            className="composer-fab mic"
            disabled={disabled}
            onPointerDown={handleMicPointerDown}
            onPointerMove={handleMicPointerMove}
            onPointerUp={handleMicPointerUp}
            onPointerCancel={() => {
              micPtrRef.current = null;
              setMicGesture({ dx: 0, dy: 0, holding: false });
              recording.onCancel();
            }}
            onClick={(e) => {
              if (suppressNextClickRef.current) {
                suppressNextClickRef.current = false;
                e.preventDefault();
                return;
              }
              recording.onStart();
              recording.onLock?.();
            }}
            title={l('Tap to record or hold (slide left cancel / up lock)', 'Tocca o tieni premuto (sinistra annulla / su blocca)')}
            aria-label={l('Record voice note', 'Registra vocale')}
            style={{ touchAction: 'none' }}
          >
            <Mic size={20} />
          </button>
        )}
      </div>
    </div>
  );
};
