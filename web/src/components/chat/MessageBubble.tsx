import React, { useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCheck,
  Clock,
  Copy,
  Download,
  Edit3,
  Eye,
  File as FileIcon,
  Forward,
  Languages,
  MapPin,
  Pin,
  Plus,
  Reply,
  RotateCw,
  ShieldOff,
  SmilePlus,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import type { Message } from '../../types';
import { Avatar } from '../common/Avatar';
import { EmojiPicker } from '../common/EmojiPicker';
import {
  extractLocationCoords,
  formatBytes,
  formatDistance,
  formatTimeShort,
  haversineDistanceKm,
  isStickerMessage,
} from '../common/format';
import { useI18n } from '../common/i18n';
import { AudioPlayer } from './AudioPlayer';

const QUICK_EMOJIS = ['👍', '❤️', '😂', '😲', '😢', '🙏'];

export interface MessageBubbleProps {
  message: Message;
  isMine: boolean;
  isGroup: boolean;
  currentUserId?: number;
  currentUsername?: string;
  userCoords?: { lat: number; lng: number } | null;
  isPinnedLocal?: boolean;
  isStarredLocal?: boolean;
  highlighted?: boolean;
  mediaUrl?: string | null;
  downloadProgress?: number | null;
  transcript?: string | null;
  isTranscribing?: boolean;
  translation?: string | null;
  /** Optional offline outbox state metadata when rendering queued/failed messages. */
  outboxStatus?: 'queued' | 'sending' | 'failed';
  outboxError?: string | null;
  onRetryOutbox?: () => void;
  onCancelOutbox?: () => void;
  onReply: (msg: Message) => void;
  onReact: (msg: Message, emoji: string) => void;
  onOpenReactionDetails: (msg: Message) => void;
  onOpenReadReceipts: (msg: Message) => void;
  onJumpToMessage: (messageId: number) => void;
  onOpenMedia: (msg: Message, url: string | null) => void;
  onRequestDownloadMedia: (msg: Message) => void;
  onOpenViewOnce: (msg: Message) => void;
  onTranscribe?: (msg: Message) => void;
  onSaveTranscript?: (msg: Message, text: string) => void;
  onTranslate: (msg: Message) => void;
  onForward: (msg: Message) => void;
  onPinLocal: (msg: Message) => void;
  onStarLocal: (msg: Message) => void;
  onCopy: (msg: Message) => void;
  onEdit: (msg: Message) => void;
  onDelete: (msg: Message, forEveryone: boolean) => void;
  onDeleteZk?: (msg: Message) => void;
  onShareLocation?: () => void;
  onDeclineLocation?: (msg: Message) => void;
}

/** Safe inline text renderer for links, inline `code`, **bold**, and @mentions (zero innerHTML!). */
function renderFormattedText(text: string): React.ReactNode {
  const tokenRegex = /(https?:\/\/[^\s]+|`[^`]+`|\*\*[^*]+\*\*|@[A-Za-z0-9_.-]+)/g;
  const parts = text.split(tokenRegex);
  return parts.map((part, idx) => {
    if (!part) return null;
    if (/^https?:\/\//i.test(part)) {
      return (
        <a key={idx} href={part} target="_blank" rel="noopener noreferrer">
          {part}
        </a>
      );
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      return <code key={idx}>{part.slice(1, -1)}</code>;
    }
    if (part.startsWith('**') && part.endsWith('**') && part.length >= 4) {
      return <strong key={idx}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith('@') && part.length > 1) {
      return <span key={idx} className="msg-mention">{part}</span>;
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

export const MessageBubble: React.FC<MessageBubbleProps> = ({
  message,
  isMine,
  isGroup,
  currentUserId,
  currentUsername,
  userCoords = null,
  isPinnedLocal = false,
  isStarredLocal = false,
  highlighted = false,
  mediaUrl = null,
  downloadProgress = null,
  transcript = null,
  isTranscribing = false,
  translation = null,
  outboxStatus,
  outboxError,
  onRetryOutbox,
  onCancelOutbox,
  onReply,
  onReact,
  onOpenReactionDetails,
  onOpenReadReceipts,
  onJumpToMessage,
  onOpenMedia,
  onRequestDownloadMedia,
  onOpenViewOnce,
  onTranscribe,
  onSaveTranscript,
  onTranslate,
  onForward,
  onPinLocal,
  onStarLocal,
  onCopy,
  onEdit,
  onDelete,
  onDeleteZk,
  onShareLocation,
  onDeclineLocation,
}) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const [reactOpen, setReactOpen] = useState(false);
  const [fullEmojiOpen, setFullEmojiOpen] = useState(false);
  const [swipeX, setSwipeX] = useState(0);
  const { t, l } = useI18n();

  const touchStartRef = useRef<{ x: number; y: number; timer: number | null; moved: boolean } | null>(null);

  const meta = message.fileMetadata;
  const effectiveType = meta?.msg_type || message.message_type;
  const displayText =
    message.decryptedText ??
    (message.decryptionError ? `🔒 ${l('Unable to decrypt message', 'Impossibile decifrare il messaggio')}` : message.message);
  const isSticker = isStickerMessage(message) && !message.is_view_once;
  const isImage = (effectiveType === 'image' || meta?.mime?.startsWith('image/')) && !isSticker;
  const isVideo = effectiveType === 'file' && meta?.mime?.startsWith('video/');
  const isAudio = effectiveType === 'audio' || meta?.mime?.startsWith('audio/');
  const locCoords = !message.is_view_once && effectiveType === 'text' ? extractLocationCoords(displayText) : null;
  const isLocRequest = !message.is_view_once && displayText === '[REQ_LOC]';
  const isPending = !!outboxStatus || !!message.isLocalPending || message.status === -1;

  const distanceText = useMemo(() => {
    if (!locCoords || !userCoords) return null;
    return formatDistance(haversineDistanceKm(userCoords.lat, userCoords.lng, locCoords.lat, locCoords.lng));
  }, [locCoords, userCoords]);

  // Aggregate visible reactions with proper mine check against currentUserId / currentUsername
  const groupedReactions = useMemo(() => {
    const map = new Map<string, { emoji: string; count: number; mine: boolean }>();
    const normalizedMe = currentUsername?.trim().toLowerCase() || '';
    for (const r of message.reactions || []) {
      if (r.reaction_emoji === '📋') continue;
      const isMyReaction =
        (typeof currentUserId === 'number' && typeof (r as { user_id?: number }).user_id === 'number'
          ? (r as { user_id?: number }).user_id === currentUserId
          : false) ||
        (normalizedMe.length > 0 && r.username.trim().toLowerCase() === normalizedMe);
      const existing = map.get(r.reaction_emoji);
      if (existing) {
        existing.count += 1;
        if (isMyReaction) existing.mine = true;
      } else {
        map.set(r.reaction_emoji, { emoji: r.reaction_emoji, count: 1, mine: isMyReaction });
      }
    }
    return Array.from(map.values());
  }, [message.reactions, currentUserId, currentUsername]);

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (isPending || e.touches.length !== 1) return;
    const touch = e.touches[0];
    const timer = window.setTimeout(() => {
      if (touchStartRef.current && !touchStartRef.current.moved) {
        setMenuOpen(true);
        try {
          navigator.vibrate?.(18);
        } catch {
          // ignore
        }
      }
    }, 520);
    touchStartRef.current = { x: touch.clientX, y: touch.clientY, timer, moved: false };
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    const st = touchStartRef.current;
    if (!st || e.touches.length !== 1) return;
    const dx = e.touches[0].clientX - st.x;
    const dy = e.touches[0].clientY - st.y;
    if (Math.abs(dx) > 10 || Math.abs(dy) > 10) {
      st.moved = true;
      if (st.timer) {
        window.clearTimeout(st.timer);
        st.timer = null;
      }
    }
    if (dx > 8 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      setSwipeX(Math.min(64, dx));
    }
  };

  const handleTouchEnd = () => {
    const st = touchStartRef.current;
    if (st?.timer) window.clearTimeout(st.timer);
    if (swipeX >= 48) {
      onReply(message);
      try {
        navigator.vibrate?.(12);
      } catch {
        // ignore
      }
    }
    setSwipeX(0);
    touchStartRef.current = null;
  };

  const renderStatusIcon = () => {
    if (!isMine) return null;
    if (outboxStatus === 'failed') return <AlertCircle size={13} color="var(--color-error)" />;
    if (outboxStatus === 'queued' || outboxStatus === 'sending' || message.isLocalPending || message.status === -1) {
      return <Clock size={13} />;
    }
    if (message.status === 0) return <Check size={14} />;
    if (message.status === 1) return <CheckCheck size={14} />;
    return <CheckCheck size={14} color="var(--cc-read-yellow)" />;
  };

  return (
    <div
      id={`msg-${message.id}`}
      className={`msg-row ${isMine ? 'sent' : 'received'} ${highlighted ? 'highlight' : ''}`}
      onContextMenu={(e) => {
        if (isPending) return;
        e.preventDefault();
        setMenuOpen((o) => !o);
      }}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchEnd}
    >
      {!isMine && isGroup && (
        <Avatar name={message.username} url={message.profile_picture_url} size={30} />
      )}

      <div
        className="msg-col"
        style={
          swipeX > 0
            ? { transform: `translateX(${swipeX}px)`, transition: 'none' }
            : { transition: 'transform 160ms ease' }
        }
      >
        {!isMine && isGroup && <div className="msg-sender-name">{message.username}</div>}

        <div className="msg-bubble-wrap">
          {swipeX > 18 && (
            <span
              className="msg-swipe-reply-hint"
              style={{ opacity: Math.min(1, swipeX / 50) }}
              aria-hidden="true"
            >
              <Reply size={16} />
            </span>
          )}

          <div
            className={`msg-bubble ${isMine ? 'sent' : 'received'} ${isSticker ? 'sticker-only' : ''} ${
              (isImage || isVideo) && !message.is_view_once ? 'image-bubble' : ''
            } ${outboxStatus === 'failed' ? 'outbox-failed' : ''}`}
          >
            {message.replyToMessageId && (
              <button
                type="button"
                className="msg-reply-quote w-full"
                onClick={() => onJumpToMessage(message.replyToMessageId!)}
              >
                <span className="msg-reply-quote-author">{message.replyToUsername || l('Message', 'Messaggio')}</span>
                <span className="truncate">
                  {message.replyToIsViewOnce
                    ? `① ${l('View-once message', 'Messaggio visualizzazione unica')}`
                    : message.decryptedReplyText || message.replyToMessageContent || l('Quoted message', 'Messaggio citato')}
                </span>
              </button>
            )}

            {message.is_view_once ? (
              <div
                className={`msg-view-once ${message.is_viewed_by_me && !isMine ? 'opened' : ''}`}
                onClick={() => {
                  if (!(message.is_viewed_by_me && !isMine)) onOpenViewOnce(message);
                }}
              >
                <Eye size={18} />
                <span>
                  {message.is_viewed_by_me && !isMine
                    ? l('Opened', 'Aperto')
                    : isImage
                      ? `① ${l('Photo • Tap to view', 'Foto • Tocca per vedere')}`
                      : isAudio
                        ? `① ${l('Voice message • Tap to listen', 'Vocale • Tocca per ascoltare')}`
                        : isVideo
                          ? `① ${l('Video • Tap to view', 'Video • Tocca per vedere')}`
                          : message.file_id
                            ? `① ${l('File • Tap to view', 'File • Tocca per aprire')}`
                            : `① ${l('Message • Tap to view', 'Messaggio • Tocca per leggere')}`}
                </span>
              </div>
            ) : isSticker ? (
              <div
                style={{ width: 148, height: 148, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                onClick={() => (mediaUrl ? onOpenMedia(message, mediaUrl) : onRequestDownloadMedia(message))}
              >
                {mediaUrl ? (
                  <img src={mediaUrl} alt="Sticker" style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }} />
                ) : (
                  <button type="button" className="btn btn-secondary btn-sm">
                    <Download size={14} /> Sticker
                  </button>
                )}
              </div>
            ) : isImage || isVideo ? (
              <div>
                <div
                  className="msg-image-frame"
                  onClick={() => (mediaUrl ? onOpenMedia(message, mediaUrl) : onRequestDownloadMedia(message))}
                >
                  {mediaUrl ? (
                    isVideo ? (
                      <video src={mediaUrl} muted playsInline style={{ width: '100%' }} />
                    ) : (
                      <img src={mediaUrl} alt={meta?.name || l('Image', 'Immagine')} loading="lazy" />
                    )
                  ) : (
                    <div
                      className="flex-col items-center justify-center gap-2"
                      style={{ width: 220, height: 160, padding: 14, textAlign: 'center' }}
                    >
                      <Download size={24} />
                      <span style={{ fontSize: 12 }}>
                        {downloadProgress !== null
                          ? l(`Downloading ${Math.round(downloadProgress)}%`, `Download ${Math.round(downloadProgress)}%`)
                          : l('Tap to decrypt & view', 'Tocca per decifrare e aprire')}
                      </span>
                    </div>
                  )}
                </div>
                {meta?.caption && <div className="msg-text" style={{ padding: '6px 8px 2px' }}>{renderFormattedText(meta.caption)}</div>}
              </div>
            ) : isAudio ? (
              <AudioPlayer
                id={`msg-audio-${message.id}`}
                src={mediaUrl}
                title={l('Voice Message', 'Messaggio vocale')}
                artist={message.username}
                durationSec={meta?.duration ? meta.duration / 1000 : message.audio_duration ? message.audio_duration / 1000 : null}
                loading={downloadProgress !== null && downloadProgress < 100}
                onRequestLoad={() => onRequestDownloadMedia(message)}
                transcript={transcript}
                isTranscribing={isTranscribing}
                onTranscribe={onTranscribe ? () => onTranscribe(message) : undefined}
                onSaveTranscript={onSaveTranscript ? (txt) => onSaveTranscript(message, txt) : undefined}
              />
            ) : message.file_id ? (
              <div className="msg-file-card">
                <div className="msg-file-icon"><FileIcon size={20} /></div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="truncate" style={{ fontWeight: 600, fontSize: 13.5 }}>
                    {meta?.name || message.file_name || l('Encrypted file', 'File cifrato')}
                  </div>
                  <div style={{ fontSize: 11.5, opacity: 0.78 }}>
                    {formatBytes(meta?.size || message.file_size)}
                    {downloadProgress !== null && ` • ${Math.round(downloadProgress)}%`}
                  </div>
                </div>
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  onClick={() => (mediaUrl ? onOpenMedia(message, mediaUrl) : onRequestDownloadMedia(message))}
                  title={l('Decrypt & Download', 'Decifra e Scarica')}
                >
                  <Download size={17} />
                </button>
              </div>
            ) : isLocRequest ? (
              <div className="flex-col gap-2">
                <div className="flex items-center gap-2" style={{ fontWeight: 600 }}>
                  <MapPin size={16} />
                  {isMine ? l('Location requested', 'Posizione richiesta') : l('Requested your location', 'Ha richiesto la tua posizione')}
                </div>
                {!isMine && (
                  <div className="flex gap-2">
                    <button type="button" className="btn btn-tonal btn-sm" onClick={onShareLocation}>
                      {l('Share', 'Condividi')}
                    </button>
                    <button type="button" className="btn btn-danger btn-sm" onClick={() => onDeclineLocation?.(message)}>
                      {l('Decline', 'Rifiuta')}
                    </button>
                  </div>
                )}
              </div>
            ) : locCoords ? (
              <a
                href={locCoords.url}
                target="_blank"
                rel="noopener noreferrer"
                className="flex-col gap-1"
                style={{ fontWeight: 600, textDecoration: 'none' }}
              >
                <div className="flex items-center gap-2">
                  <MapPin size={18} />
                  <span>{l('Shared location', 'Posizione condivisa')}</span>
                </div>
                <div className="mono" style={{ fontSize: 11.5, opacity: 0.85 }}>
                  {locCoords.lat.toFixed(5)}, {locCoords.lng.toFixed(5)}
                </div>
                {(distanceText || locCoords.accuracyM !== undefined) && (
                  <div className="flex items-center gap-2" style={{ flexWrap: 'wrap', fontSize: 11 }}>
                    {distanceText && (
                      <span className="badge badge-verified" style={{ padding: '1px 7px', fontSize: 10.5 }}>
                        {l(`${distanceText} away`, `a ${distanceText}`)}
                      </span>
                    )}
                    {locCoords.accuracyM !== undefined && (
                      <span className="badge badge-unverified" style={{ padding: '1px 7px', fontSize: 10.5 }}>
                        ±{locCoords.accuracyM} m
                      </span>
                    )}
                  </div>
                )}
              </a>
            ) : (
              <div className="msg-text">{renderFormattedText(displayText)}</div>
            )}

            {translation && <div className="msg-translation">🌐 {translation}</div>}

            {outboxStatus && (
              <div className="flex items-center justify-between gap-2" style={{ marginTop: 6, fontSize: 11.5 }}>
                <span style={{ opacity: 0.9 }}>
                  {outboxStatus === 'failed'
                    ? outboxError || l('Send failed', 'Invio fallito')
                    : outboxStatus === 'sending'
                      ? l('Sending...', 'Invio in corso...')
                      : l('Queued offline', 'In coda offline')}
                </span>
                <div className="flex items-center gap-1">
                  {outboxStatus === 'failed' && onRetryOutbox && (
                    <button
                      type="button"
                      className="btn btn-tonal btn-sm"
                      style={{ minHeight: 24, padding: '0 8px', fontSize: 11 }}
                      onClick={onRetryOutbox}
                    >
                      <RotateCw size={11} /> {l('Retry', 'Riprova')}
                    </button>
                  )}
                  {onCancelOutbox && (
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      style={{ minHeight: 24, padding: '0 8px', fontSize: 11 }}
                      onClick={onCancelOutbox}
                      title={t('pending_msg_cancel_action')}
                    >
                      <X size={11} /> {l('Cancel', 'Annulla')}
                    </button>
                  )}
                </div>
              </div>
            )}

            <div className="msg-meta">
              {isPinnedLocal && <Pin size={10} />}
              {isStarredLocal && <Star size={10} fill="currentColor" />}
              {message.isEdited && <span>{t('message_edited_tag')}</span>}
              <span>{formatTimeShort(message.timestamp)}</span>
              {isMine && (
                <span
                  className="msg-meta-status"
                  title={l('Read receipts', 'Conferme di lettura')}
                  onClick={() => !isPending && onOpenReadReceipts(message)}
                >
                  {renderStatusIcon()}
                </span>
              )}
            </div>
          </div>

          {/* Desktop Hover Actions */}
          {!isPending && (
            <div className="msg-hover-actions">
              <button type="button" className="icon-btn icon-btn-sm" onClick={() => { setFullEmojiOpen(false); setReactOpen((r) => !r); }} title={l('React', 'Reagisci')}>
                <SmilePlus size={15} />
              </button>
              <button type="button" className="icon-btn icon-btn-sm" onClick={() => onReply(message)} title={l('Reply', 'Rispondi')}>
                <Reply size={15} />
              </button>
              <button type="button" className="icon-btn icon-btn-sm" onClick={() => setMenuOpen((m) => !m)} title={l('More', 'Altro')}>
                <Edit3 size={14} />
              </button>
            </div>
          )}

          {reactOpen && (
            <div
              className="popover-menu flex items-center gap-1"
              style={{ [isMine ? 'right' : 'left']: 0, minWidth: 'auto', padding: '4px 8px', zIndex: 40 }}
            >
              {QUICK_EMOJIS.map((em) => (
                <button
                  key={em}
                  type="button"
                  className="icon-btn icon-btn-sm"
                  style={{ fontSize: 18 }}
                  onClick={() => {
                    onReact(message, em);
                    setReactOpen(false);
                    setFullEmojiOpen(false);
                  }}
                >
                  {em}
                </button>
              ))}
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                title={l('All emojis', 'Tutte le emoji')}
                onClick={() => {
                  setReactOpen(false);
                  setFullEmojiOpen(true);
                }}
              >
                <Plus size={16} />
              </button>
            </div>
          )}

          {fullEmojiOpen && (
            <div
              style={{
                position: 'absolute',
                bottom: '100%',
                [isMine ? 'right' : 'left']: 0,
                marginBottom: 6,
                zIndex: 45,
              }}
            >
              <EmojiPicker
                compact
                onClose={() => setFullEmojiOpen(false)}
                onSelect={(em) => {
                  onReact(message, em);
                  setFullEmojiOpen(false);
                }}
              />
            </div>
          )}

          {menuOpen && (
            <div
              className="popover-menu"
              style={{ [isMine ? 'right' : 'left']: 0, zIndex: 42 }}
              onMouseLeave={() => setMenuOpen(false)}
            >
              <button type="button" className="popover-item" onClick={() => { onReply(message); setMenuOpen(false); }}>
                <Reply size={14} /> {l('Reply', 'Rispondi')}
              </button>
              <button type="button" className="popover-item" onClick={() => { setReactOpen(true); setMenuOpen(false); }}>
                <SmilePlus size={14} /> {l('Add reaction', 'Aggiungi reazione')}
              </button>
              {!message.is_view_once && (
                <>
                  <button type="button" className="popover-item" onClick={() => { onCopy(message); setMenuOpen(false); }}>
                    <Copy size={14} /> {l('Copy', 'Copia')}
                  </button>
                  {effectiveType === 'text' && (
                    <button type="button" className="popover-item" onClick={() => { onTranslate(message); setMenuOpen(false); }}>
                      <Languages size={14} /> {l('Translate', 'Traduci')}
                    </button>
                  )}
                  <button type="button" className="popover-item" onClick={() => { onForward(message); setMenuOpen(false); }}>
                    <Forward size={14} /> {l('Forward', 'Inoltra')}
                  </button>
                </>
              )}
              <button type="button" className="popover-item" onClick={() => { onPinLocal(message); setMenuOpen(false); }}>
                <Pin size={14} /> {isPinnedLocal ? l('Unpin locally', 'Rimuovi fissato') : l('Pin locally', 'Fissa in locale')}
              </button>
              <button type="button" className="popover-item" onClick={() => { onStarLocal(message); setMenuOpen(false); }}>
                <Star size={14} /> {isStarredLocal ? l('Unstar locally', 'Rimuovi stella') : l('Star locally', 'Aggiungi stella')}
              </button>
              {isMine && effectiveType === 'text' && !message.is_view_once && (
                <button type="button" className="popover-item" onClick={() => { onEdit(message); setMenuOpen(false); }}>
                  <Edit3 size={14} /> {l('Edit', 'Modifica')}
                </button>
              )}
              <button type="button" className="popover-item danger" onClick={() => { onDelete(message, false); setMenuOpen(false); }}>
                <Trash2 size={14} /> {l('Delete for me', 'Elimina per me')}
              </button>
              {isMine && (
                <button type="button" className="popover-item danger" onClick={() => { onDelete(message, true); setMenuOpen(false); }}>
                  <Trash2 size={14} /> {l('Delete for everyone', 'Elimina per tutti')}
                </button>
              )}
              {isMine && onDeleteZk && (
                <button type="button" className="popover-item danger" onClick={() => { onDeleteZk(message); setMenuOpen(false); }}>
                  <ShieldOff size={14} /> {l('ZK Shred (Hard Delete)', 'Distruzione ZK (Irreversibile)')}
                </button>
              )}
            </div>
          )}
        </div>

        {groupedReactions.length > 0 && (
          <div className="msg-reactions">
            {groupedReactions.map((r) => (
              <button
                key={r.emoji}
                type="button"
                className={`reaction-chip ${r.mine ? 'mine' : ''}`}
                onClick={() => onOpenReactionDetails(message)}
                title={r.mine ? l('Your reaction', 'La tua reazione') : undefined}
              >
                <span>{r.emoji}</span>
                {r.count > 1 && <span style={{ fontSize: 11, fontWeight: 700 }}>{r.count}</span>}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
