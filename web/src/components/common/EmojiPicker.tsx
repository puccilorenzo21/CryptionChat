import React, { useEffect, useMemo, useState } from 'react';
import { Clock, Flag, Heart, Loader2, Search, Smile, Utensils, X, Zap } from 'lucide-react';
import { searchEmojis } from '../../services/ai';
import { useI18n } from './i18n';

const RECENT_KEY = 'cc_recent_emojis_v1';

interface EmojiCategory {
  id: string;
  labelEn: string;
  labelIt: string;
  apiGroup?: string;
  icon: React.FC<{ size?: number }>;
  fallback: string[];
}

const CATEGORIES: EmojiCategory[] = [
  { id: 'recent', labelEn: 'Recent', labelIt: 'Recenti', icon: Clock, fallback: [] },
  {
    id: 'smileys',
    labelEn: 'Smileys',
    labelIt: 'Faccine',
    apiGroup: 'smileys-emotion',
    icon: Smile,
    fallback: [
      '😀', '😁', '😂', '🤣', '😃', '😄', '😅', '😆', '😉', '😊', '😍', '🥰', '😘', '😗', '😙', '😚',
      '😋', '😛', '😜', '🤪', '😝', '🤑', '🤗', '🤭', '🤫', '🤔', '🤐', '🤨', '😐', '😑', '😶', '😏',
      '😒', '🙄', '😬', '😌', '😔', '😪', '😴', '😷', '🤒', '🤕', '🤢', '🤮', '🤧', '🥵', '🥶', '🥴',
      '😵', '🤯', '🤠', '🥳', '😎', '🤓', '🧐', '😕', '😟', '🙁', '😲', '😳', '🥺', '😦', '😨', '😰',
      '😥', '😢', '😭', '😱', '😖', '😞', '😓', '😩', '😫', '🥱', '😤', '😡', '😠', '🤬', '😈', '💀',
      '👍', '👎', '👌', '🤌', '✌️', '🤞', '🤟', '🤘', '🤙', '👋', '👏', '🙌', '🙏', '🤝', '💪', '👀',
    ],
  },
  {
    id: 'hearts',
    labelEn: 'Hearts',
    labelIt: 'Cuori',
    apiGroup: 'symbols',
    icon: Heart,
    fallback: [
      '❤️', '🧡', '💛', '💚', '💙', '💜', '🖤', '🤍', '🤎', '💔', '❤️‍🔥', '💕', '💞', '💓', '💗', '💖',
      '💘', '💝', '💟', '✨', '⭐', '🌟', '💫', '🔥', '💯', '✅', '❌', '⚠️', '🔒', '🔓', '🔑', '🛡️',
      '🎉', '🎊', '🎈', '🎁', '🏆', '🥇', '🎯', '🚀', '💎', '🎵', '🎶', '🔔', '📌', '📍', '💬', '📋',
    ],
  },
  {
    id: 'food',
    labelEn: 'Food',
    labelIt: 'Cibo',
    apiGroup: 'food-drink',
    icon: Utensils,
    fallback: [
      '🍕', '🍔', '🍟', '🌭', '🍿', '🧂', '🥓', '🥚', '🍳', '🥞', '🧇', '🥐', '🍞', '🥖', '🥨', '🧀',
      '🍝', '🍜', '🍲', '🍛', '🍣', '🍱', '🍤', '🍙', '🍚', '🍦', '🍩', '🍪', '🎂', '🍰', '🍫', '🍬',
      '☕', '🍵', '🧃', '🥤', '🍺', '🍻', '🥂', '🍷', '🍎', '🍌', '🍓', '🍇', '🍉', '🍋', '🥑', '🌶️',
    ],
  },
  {
    id: 'nature',
    labelEn: 'Nature',
    labelIt: 'Natura',
    apiGroup: 'animals-nature',
    icon: Zap,
    fallback: [
      '🐶', '🐱', '🐭', '🐹', '🐰', '🦊', '🐻', '🐼', '🐨', '🐯', '🦁', '🐮', '🐷', '🐸', '🐵', '🐔',
      '🐧', '🐦', '🦅', '🦉', '🐺', '🦄', '🐝', '🦋', '🐢', '🐍', '🐙', '🐬', '🐳', '🦈', '🌸', '🌹',
      '🌻', '🌴', '🌵', '🍀', '🍁', '🌍', '🌙', '☀️', '⛈️', '❄️', '🌈', '🌊', '⚡', '☄️', '🪐', '🌌',
    ],
  },
  {
    id: 'flags',
    labelEn: 'Flags',
    labelIt: 'Bandiere',
    apiGroup: 'flags',
    icon: Flag,
    fallback: [
      '🇮🇹', '🇺🇸', '🇬🇧', '🇫🇷', '🇩🇪', '🇪🇸', '🇵🇹', '🇳🇱', '🇧🇪', '🇨🇭', '🇦🇹', '🇸🇪', '🇳🇴', '🇩🇰', '🇫🇮', '🇵🇱',
      '🇬🇷', '🇷🇴', '🇺🇦', '🇯🇵', '🇰🇷', '🇨🇳', '🇮🇳', '🇧🇷', '🇦🇷', '🇲🇽', '🇨🇦', '🇦🇺', '🇳🇿', '🇪🇺', '🏴', '🏁',
    ],
  },
];

function readRecentEmojis(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    if (!raw) return ['👍', '❤️', '😂', '😲', '😢', '🙏', '🔥', '🎉'];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((x): x is string => typeof x === 'string' && x.length > 0).slice(0, 24);
    }
  } catch {
    // ignore
  }
  return ['👍', '❤️', '😂', '😲', '😢', '🙏', '🔥', '🎉'];
}

function recordRecentEmoji(emoji: string): string[] {
  const prev = readRecentEmojis().filter((e) => e !== emoji);
  const next = [emoji, ...prev].slice(0, 24);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}

interface EmojiPickerProps {
  onSelect: (emoji: string) => void;
  onClose?: () => void;
  compact?: boolean;
}

export const EmojiPicker: React.FC<EmojiPickerProps> = ({ onSelect, onClose, compact = false }) => {
  const { it, l } = useI18n();
  const [query, setQuery] = useState('');
  const [activeCat, setActiveCat] = useState<string>('smileys');
  const [recent, setRecent] = useState<string[]>(() => readRecentEmojis());
  const [customEmoji, setCustomEmoji] = useState('');
  const [remoteItems, setRemoteItems] = useState<string[] | null>(null);
  const [loading, setLoading] = useState(false);

  const currentCatObj = useMemo(
    () => CATEGORIES.find((c) => c.id === activeCat) || CATEGORIES[1],
    [activeCat],
  );

  // Query emoji.family proxy when searching or switching API category
  useEffect(() => {
    const q = query.trim();
    const group = !q ? currentCatObj.apiGroup : undefined;
    if (!q && activeCat === 'recent') {
      setRemoteItems(null);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setLoading(true);
      try {
        const res = await searchEmojis(
          q ? { query: q } : { group },
          { signal: controller.signal },
        );
        if (!controller.signal.aborted && res.length > 0) {
          setRemoteItems(res.slice(0, 120).map((e) => e.emoji));
        } else if (!controller.signal.aborted) {
          setRemoteItems(null);
        }
      } catch {
        if (!controller.signal.aborted) setRemoteItems(null);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, q ? 260 : 40);

    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [query, activeCat, currentCatObj.apiGroup]);

  const displayed = useMemo(() => {
    if (query.trim()) {
      if (remoteItems && remoteItems.length > 0) return remoteItems;
      // Offline fallback filter
      const all = Array.from(new Set(CATEGORIES.flatMap((c) => c.fallback)));
      return all.slice(0, 64);
    }
    if (activeCat === 'recent') return recent;
    if (remoteItems && remoteItems.length > 0) return remoteItems;
    return currentCatObj.fallback;
  }, [query, activeCat, recent, remoteItems, currentCatObj.fallback]);

  const pick = (em: string) => {
    const clean = em.trim();
    if (!clean) return;
    setRecent(recordRecentEmoji(clean));
    onSelect(clean);
  };

  return (
    <div
      className={`emoji-picker ${compact ? 'compact' : ''}`}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex items-center gap-2">
        <div className="input-with-icon input-with-icon-left" style={{ flex: 1 }}>
          <Search size={14} className="input-leading" />
          <input
            type="text"
            className="input"
            style={{ padding: '6px 10px 6px 32px', fontSize: 12.5, borderRadius: 999 }}
            placeholder={l('Search emoji...', 'Cerca emoji...')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoFocus={!compact}
          />
        </div>
        {onClose && (
          <button type="button" className="icon-btn icon-btn-sm" onClick={onClose} aria-label={l('Close', 'Chiudi')}>
            <X size={15} />
          </button>
        )}
      </div>

      {!query.trim() && (
        <div className="emoji-picker-cats">
          {CATEGORIES.map((c) => {
            const Icon = c.icon;
            return (
              <button
                key={c.id}
                type="button"
                className={`icon-btn icon-btn-sm ${activeCat === c.id ? 'active' : ''}`}
                title={it ? c.labelIt : c.labelEn}
                onClick={() => setActiveCat(c.id)}
              >
                <Icon size={15} />
              </button>
            );
          })}
        </div>
      )}

      <div className="emoji-picker-grid">
        {loading && displayed.length === 0 ? (
          <div className="flex justify-center" style={{ gridColumn: '1 / -1', padding: 18 }}>
            <Loader2 size={18} className="spin" />
          </div>
        ) : displayed.length === 0 ? (
          <div style={{ gridColumn: '1 / -1', padding: 16, textAlign: 'center', fontSize: 12, color: 'var(--color-on-surface-variant)' }}>
            {l('No emojis found', 'Nessuna emoji trovata')}
          </div>
        ) : (
          displayed.map((em, idx) => (
            <button
              key={`${em}_${idx}`}
              type="button"
              className="emoji-picker-cell"
              onClick={() => pick(em)}
            >
              {em}
            </button>
          ))
        )}
      </div>

      <form
        className="flex gap-1"
        onSubmit={(e) => {
          e.preventDefault();
          const trimmed = customEmoji.trim();
          if (!trimmed) return;
          // Grab first grapheme-like token safely
          const first = Array.from(trimmed).slice(0, 8).join('');
          pick(first);
          setCustomEmoji('');
        }}
      >
        <input
          type="text"
          className="input"
          style={{ padding: '4px 10px', fontSize: 12, borderRadius: 10 }}
          placeholder={l('Custom emoji...', 'Emoji personalizzata...')}
          value={customEmoji}
          onChange={(e) => setCustomEmoji(e.target.value)}
        />
        <button type="submit" className="btn btn-tonal btn-sm" disabled={!customEmoji.trim()}>
          {l('Use', 'Usa')}
        </button>
      </form>
    </div>
  );
};
