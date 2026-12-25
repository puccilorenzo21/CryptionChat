import React, { useState } from 'react';
import {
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
  Reply,
  SmilePlus,
  Star,
  Trash2,
} from 'lucide-react';
import type { Message } from '../../types';
import { Avatar } from '../common/Avatar';
import { extractLocationCoords, formatBytes, formatTimeShort, isStickerMessage } from '../common/format';
import { useI18n } from '../common/i18n';
import { AudioPlayer } from './AudioPlayer';

const QUICK_EMOJIS = ['👍', '❤️', '😂', '😲', '😢', '🙏'];

interface MessageBubbleProps {
  message: Message;
  isMine: boolean;
  isGroup: boolean;
  isPinnedLocal?: boolean;
  isStarredLocal?: boolean;
  highlighted?: boolean;
  mediaUrl?: string | null;
  downloadProgress?: number | null;
  transcript?: string | null;
  isTranscribing?: boolean;
  translation?: string | null;
  onReply: (msg: Message) => void;
  onReact: (msg: Message, emoji: string) => void;
  onOpenReactionDetails: (msg: Message) => void;
  onOpenReadReceipts: (msg: Message) => void;
  onJumpToMessage: (messageId: number) => void;
  onOpenMedia: (msg: Message, url: string | null) => void;
  onRequestDownloadMedia: (msg: Message) => void;
  onOpenViewOnce: (msg: Message) => void;
  onTranscribe?: (msg: Message) => void;
  onTranslate: (msg: Message) => void;
  onForward: (msg: Message) => void;
  onPinLocal: (msg: Message) => void;
  onStarLocal: (msg: Message) => void;
  onCopy: (msg: Message) => void;
  onEdit: (msg: Message) => void;
  onDelete: (msg: Message, forEveryone: boolean) => void;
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
  isPinnedLocal = false,
  isStarredLocal = false,
  highlighted = false,
  mediaUrl = null,
  downloadProgress = null,
  transcript = null,
  isTranscribing = false,
  translation = null,
  onReply,
  onReact,
  onOpenReactionDetails,
  onOpenReadReceipts,
  onJumpToMessage,
  onOpenMedia,
  onRequestDownloadMedia,
  onOpenViewOnce,
  onTranscribe,
  onTranslate,
  onForward,
  onPinLocal,
  onStarLocal,
  onCopy,
  onEdit,
  onDelete,
  onShareLocation,
  onDeclineLocation,
}) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const [reactOpen, setReactOpen] = useState(false);
  const { t, l } = useI18n();

  const meta = message.fileMetadata;
  const effectiveType = meta?.msg_type || message.message_type;
  const displayText = message.decryptedText ?? (message.decryptionError ? '🔒 Unable to decrypt message' : message.message);
  const isSticker = isStickerMessage(message) && !message.is_view_once;
  const isImage = (effectiveType === 'image' || meta?.mime?.startsWith('image/')) && !isSticker;
  const isVideo = effectiveType === 'file' && meta?.mime?.startsWith('video/');
  const isAudio = effectiveType === 'audio' || meta?.mime?.startsWith('audio/');
  const locCoords = !message.is_view_once && effectiveType === 'text' ? extractLocationCoords(displayText) : null;
  const isLocRequest = !message.is_view_once && displayText === '[REQ_LOC]';

  // Aggregate visible reactions (exclude 📋 copy audit unless opened in details)
  const groupedReactions = React.useMemo(() => {
    const map = new Map<string, { emoji: string; count: number; mine: boolean }>();
    for (const r of message.reactions || []) {
      const existing = map.get(r.reaction_emoji);
      if (existing) {
        existing.count += 1;
        if (r.username === message.username && isMine) existing.mine = true;
      } else {
        map.set(r.reaction_emoji, { emoji: r.reaction_emoji, count: 1, mine: false });
      }
    }
    return Array.from(map.values());
  }, [message.reactions, message.username, isMine]);

  const renderStatusIcon = () => {
    if (!isMine) return null;
    if (message.isLocalPending || message.status === -1) return <Clock size={13} />;
    if (message.status === 0) return <Check size={14} />;
    if (message.status === 1) return <CheckCheck size={14} />;
    return <CheckCheck size={14} color="var(--cc-read-yellow)" />;
  };

  return (
    <div
      id={`msg-${message.id}`}
      className={`msg-row ${isMine ? 'sent' : 'received'} ${highlighted ? 'highlight' : ''}`}
      onContextMenu={(e) => {
        e.preventDefault();
        setMenuOpen((o) => !o);
      }}
    >
      {!isMine && isGroup && (
        <Avatar name={message.username} url={message.profile_picture_url} size={30} />
      )}

      <div className="msg-col">
        {!isMine && isGroup && <div className="msg-sender-name">{message.username}</div>}

        <div className="msg-bubble-wrap">
          <div
            className={`msg-bubble ${isMine ? 'sent' : 'received'} ${isSticker ? 'sticker-only' : ''} ${
              (isImage || isVideo) && !message.is_view_once ? 'image-bubble' : ''
            }`}
          >
            {message.replyToMessageId && (
              <button
                type="button"
                className="msg-reply-quote w-full"
                onClick={() => onJumpToMessage(message.replyToMessageId!)}
              >
                <span className="msg-reply-quote-author">{message.replyToUsername || 'Message'}</span>
                <span className="truncate">
                  {message.replyToIsViewOnce
                    ? '① View-once message'
                    : message.decryptedReplyText || message.replyToMessageContent || 'Quoted message'}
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
                    ? 'Opened'
                    : isImage
                      ? '① Photo • Tap to view'
                      : isAudio
                        ? '① Voice message • Tap to listen'
                        : message.file_id
                          ? '① File • Tap to view'
                          : '① Message • Tap to view'}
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
                      <img src={mediaUrl} alt={meta?.name || 'Image'} loading="lazy" />
                    )
                  ) : (
                    <div
                      className="flex-col items-center justify-center gap-2"
                      style={{ width: 220, height: 160, padding: 14, textAlign: 'center' }}
                    >
                      <Download size={24} />
                      <span style={{ fontSize: 12 }}>
                        {downloadProgress !== null ? `Downloading ${Math.round(downloadProgress)}%` : 'Tap to decrypt & view'}
                      </span>
                    </div>
                  )}
                </div>
                {meta?.caption && <div className="msg-text" style={{ padding: '6px 8px 2px' }}>{renderFormattedText(meta.caption)}</div>}
              </div>
            ) : isAudio ? (
              <AudioPlayer
                src={mediaUrl}
                durationSec={meta?.duration ? meta.duration / 1000 : message.audio_duration ? message.audio_duration / 1000 : null}
                loading={downloadProgress !== null && downloadProgress < 100}
                onRequestLoad={() => onRequestDownloadMedia(message)}
                transcript={transcript}
                isTranscribing={isTranscribing}
                onTranscribe={onTranscribe ? () => onTranscribe(message) : undefined}
              />
            ) : message.file_id ? (
              <div className="msg-file-card">
                <div className="msg-file-icon"><FileIcon size={20} /></div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="truncate" style={{ fontWeight: 600, fontSize: 13.5 }}>
                    {meta?.name || message.file_name || 'Encrypted file'}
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
                  title="Decrypt & Download"
                >
                  <Download size={17} />
                </button>
              </div>
            ) : isLocRequest ? (
              <div className="flex-col gap-2">
                <div className="flex items-center gap-2" style={{ fontWeight: 600 }}>
                  <MapPin size={16} /> {isMine ? 'Location requested' : 'Requested your location'}
                </div>
                {!isMine && (
                  <div className="flex gap-2">
                    <button type="button" className="btn btn-tonal btn-sm" onClick={onShareLocation}>Share</button>
                    <button type="button" className="btn btn-danger btn-sm" onClick={() => onDeclineLocation?.(message)}>Decline</button>
                  </div>
                )}
              </div>
            ) : locCoords ? (
              <a
                href={locCoords.url}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-2"
                style={{ fontWeight: 600, textDecoration: 'none' }}
              >
                <MapPin size={18} />
                <span>Shared location ({locCoords.lat.toFixed(4)}, {locCoords.lng.toFixed(4)})</span>
              </a>
            ) : (
              <div className="msg-text">{renderFormattedText(displayText)}</div>
            )}

            {translation && <div className="msg-translation">🌐 {translation}</div>}

            <div className="msg-meta">
              {isPinnedLocal && <Pin size={10} />}
              {isStarredLocal && <Star size={10} fill="currentColor" />}
              {message.isEdited && <span>{t('message_edited_tag')}</span>}
              <span>{formatTimeShort(message.timestamp)}</span>
              {isMine && (
                <span
                  className="msg-meta-status"
                  title="Read receipts"
                  onClick={() => !message.isLocalPending && onOpenReadReceipts(message)}
                >
                  {renderStatusIcon()}
                </span>
              )}
            </div>
          </div>

          {/* Desktop Hover Actions */}
          <div className="msg-hover-actions">
            <button type="button" className="icon-btn icon-btn-sm" onClick={() => setReactOpen((r) => !r)} title="React">
              <SmilePlus size={15} />
            </button>
            <button type="button" className="icon-btn icon-btn-sm" onClick={() => onReply(message)} title="Reply">
              <Reply size={15} />
            </button>
            <button type="button" className="icon-btn icon-btn-sm" onClick={() => setMenuOpen((m) => !m)} title="More">
              <Edit3 size={14} />
            </button>
          </div>

          {reactOpen && (
            <div
              className="popover-menu flex items-center gap-1"
              style={{ [isMine ? 'right' : 'left']: 0, minWidth: 'auto', padding: '4px 8px' }}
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
                  }}
                >
                  {em}
                </button>
              ))}
            </div>
          )}

          {menuOpen && (
            <div
              className="popover-menu"
              style={{ [isMine ? 'right' : 'left']: 0 }}
              onMouseLeave={() => setMenuOpen(false)}
            >
              <button type="button" className="popover-item" onClick={() => { onReply(message); setMenuOpen(false); }}>
                <Reply size={14} /> Reply
              </button>
              <button type="button" className="popover-item" onClick={() => { setReactOpen(true); setMenuOpen(false); }}>
                <SmilePlus size={14} /> Add reaction
              </button>
              {!message.is_view_once && (
                <>
                  <button type="button" className="popover-item" onClick={() => { onCopy(message); setMenuOpen(false); }}>
                    <Copy size={14} /> Copy
                  </button>
                  {effectiveType === 'text' && (
                    <button type="button" className="popover-item" onClick={() => { onTranslate(message); setMenuOpen(false); }}>
                      <Languages size={14} /> Translate
                    </button>
                  )}
                  <button type="button" className="popover-item" onClick={() => { onForward(message); setMenuOpen(false); }}>
                    <Forward size={14} /> Forward
                  </button>
                </>
              )}
              <button type="button" className="popover-item" onClick={() => { onPinLocal(message); setMenuOpen(false); }}>
                <Pin size={14} /> {isPinnedLocal ? 'Unpin locally' : 'Pin locally'}
              </button>
              <button type="button" className="popover-item" onClick={() => { onStarLocal(message); setMenuOpen(false); }}>
                <Star size={14} /> {isStarredLocal ? 'Unstar locally' : 'Star locally'}
              </button>
              {isMine && effectiveType === 'text' && !message.is_view_once && (
                <button type="button" className="popover-item" onClick={() => { onEdit(message); setMenuOpen(false); }}>
                  <Edit3 size={14} /> Edit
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
            </div>
          )}
        </div>

        {groupedReactions.length > 0 && (
          <div className="msg-reactions">
            {groupedReactions.map((r) => (
              <button
                key={r.emoji}
                type="button"
                className="reaction-chip"
                onClick={() => onOpenReactionDetails(message)}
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
