import { DEFAULT_BACKEND_URL } from '../../api/client';
import type { ChatSummary, GlassmorphismSettings, Message } from '../../types';

export { DEFAULT_BACKEND_URL };
/** Default backend base URL (local proxy in dev, same-origin Altervista in production). */
export const DEFAULT_BACKEND_BASE = DEFAULT_BACKEND_URL;

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;

export function resolveMediaUrl(url: string | null | undefined, baseUrl = DEFAULT_BACKEND_BASE): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('blob:')) return trimmed;
  if (trimmed.startsWith('data:')) {
    return SAFE_DATA_IMAGE_RE.test(trimmed) ? trimmed : null;
  }
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const protocol = parsed.protocol.toLowerCase();
      const host = parsed.hostname.toLowerCase();
      const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
      if (protocol !== 'https:' && !(protocol === 'http:' && isLocal)) {
        return null;
      }
      if (
        host === 'your-server.example.com' &&
        parsed.pathname.startsWith('/CryptionChat/')
      ) {
        const rest = parsed.pathname.slice('/CryptionChat/'.length) + parsed.search + parsed.hash;
        return `${baseUrl.replace(/\/$/, '')}/${rest}`;
      }
      return trimmed;
    } catch {
      return null;
    }
  }
  return `${baseUrl.replace(/\/$/, '')}/${trimmed.replace(/^\/+/, '')}`;
}

/** Parse server UTC SQL timestamps (`YYYY-MM-DD HH:mm:ss`) explicitly as UTC. */
export function parseUtcTimestamp(ts: string | null | undefined): Date | null {
  if (!ts) return null;
  const iso = ts.includes('T') ? (ts.endsWith('Z') ? ts : `${ts}Z`) : `${ts.replace(' ', 'T')}Z`;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function formatTimeShort(ts: string | null | undefined): string {
  const d = parseUtcTimestamp(ts);
  if (!d) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function formatDateKey(ts: string | null | undefined): string {
  const d = parseUtcTimestamp(ts);
  if (!d) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function formatDateLabel(ts: string | null | undefined, todayLabel: string, yesterdayLabel: string): string {
  const d = parseUtcTimestamp(ts);
  if (!d) return '';
  const now = new Date();
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(d, now)) return todayLabel;
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (sameDay(d, y)) return yesterdayLabel;
  return d.toLocaleDateString([], { day: '2-digit', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
}

export function formatChatListTime(ts: string | null | undefined, yesterdayLabel: string): string {
  const d = parseUtcTimestamp(ts);
  if (!d) return '';
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.getFullYear() === y.getFullYear() && d.getMonth() === y.getMonth() && d.getDate() === y.getDate()) {
    return yesterdayLabel;
  }
  return d.toLocaleDateString([], { day: '2-digit', month: '2-digit' });
}

export function formatDuration(msOrSec: number, isMs = false): string {
  const totalSec = Math.max(0, Math.floor(isMs ? msOrSec / 1000 : msOrSec));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val < 10 && idx > 0 ? val.toFixed(1) : Math.round(val)} ${units[idx]}`;
}

export function getChatDisplayName(chat: Pick<ChatSummary, 'group_name' | 'is_private_chat'>, currentUsername?: string): string {
  if (!chat.is_private_chat) return chat.group_name;
  const parts = chat.group_name.split('&').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 2 && currentUsername) {
    const other = parts.find((p) => p.toLowerCase() !== currentUsername.toLowerCase());
    if (other) return other;
  }
  return chat.group_name;
}

export function getInitials(name: string): string {
  const clean = name.trim();
  if (!clean) return '?';
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

export function getMessagePreview(raw: string | null | undefined, fileMeta?: { msg_type?: string; name?: string } | null): string {
  if (fileMeta) {
    if (fileMeta.msg_type === 'image') return '📷 Photo';
    if (fileMeta.msg_type === 'audio') return '🎵 Voice message';
    return `📎 ${fileMeta.name || 'File'}`;
  }
  if (!raw) return 'No messages';
  if (raw.startsWith('DR1:') || raw.startsWith('SK1:') || raw.startsWith('SK2:') || raw.startsWith('GCM1:')) return '🔒 Encrypted message';
  if (raw === '[REQ_LOC]') return '📍 Location request';
  if (raw.includes('maps.google.com/?q=')) return '📍 Shared location';
  if (raw.startsWith('{') && raw.includes('"msg_type"')) {
    try {
      const parsed = JSON.parse(raw) as { msg_type?: string; name?: string; mime?: string };
      if (parsed.mime?.startsWith('video/')) return '🎥 Video';
      if (parsed.msg_type === 'image') return '📷 Photo';
      if (parsed.msg_type === 'audio') return '🎵 Voice message';
      if (parsed.name) return `📎 ${parsed.name}`;
    } catch {
      // ignore
    }
  }
  return raw;
}

export function getPasswordStrength(password: string): { score: 0 | 1 | 2 | 3 | 4; label: string } {
  if (!password) return { score: 0, label: '' };
  let pts = 0;
  if (password.length >= 8) pts++;
  if (password.length >= 12) pts++;
  if (/[A-Z]/.test(password) && /[a-z]/.test(password)) pts++;
  if (/\d/.test(password) || /[^A-Za-z0-9]/.test(password)) pts++;
  const score = Math.min(4, Math.max(1, pts)) as 1 | 2 | 3 | 4;
  const labels = ['', 'Weak', 'Fair', 'Strong', 'Very strong'];
  return { score, label: labels[score] };
}

export function applyGlassmorphismVars(glass: GlassmorphismSettings, bgOpacity: number): void {
  const root = document.documentElement.style;
  root.setProperty('--cc-bg-blur', `${glass.bgBlurRadius}px`);
  root.setProperty('--cc-bg-opacity', String(Math.max(0, Math.min(1, bgOpacity / 100))));
  root.setProperty('--cc-home-card-alpha', String((100 - glass.homeCardTransparency) / 100));
  root.setProperty('--cc-navbar-alpha', String((100 - glass.navBarTransparency) / 100));
  root.setProperty('--cc-input-alpha', String((100 - glass.chatInputTransparency) / 100));
  root.setProperty('--cc-toolbar-alpha', String(glass.toolbarTransparency / 100));
  root.setProperty('--cc-bubble-alpha', String(Math.max(0.25, (100 - glass.chatCardTransparency) / 100)));
  root.setProperty('--cc-border-reflection-alpha', String((glass.chatCardReflection / 100) * 0.25));
  root.setProperty('--cc-border-width', `${glass.chatCardStrokeWidth}px`);
}

export function extractLocationCoords(text: string): { lat: number; lng: number; url: string; accuracyM?: number } | null {
  const match = text.match(/https?:\/\/(?:www\.)?maps\.google\.com\/\?q=([-\d.]+),([-\d.]+)/i);
  if (!match) return null;
  const accMatch = text.match(/(?:acc|accuracy|±)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*m/i);
  return {
    lat: Number(match[1]),
    lng: Number(match[2]),
    url: match[0],
    accuracyM: accMatch ? Math.round(Number(accMatch[1])) : undefined,
  };
}

export function haversineDistanceKm(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function formatDistance(km: number): string {
  if (!Number.isFinite(km) || km < 0) return '';
  if (km < 1) return `${Math.round(km * 1000)} m`;
  if (km < 10) return `${km.toFixed(1)} km`;
  return `${Math.round(km)} km`;
}

export function isStickerMessage(msg: Message): boolean {
  const meta = msg.fileMetadata;
  const mime = meta?.mime || msg.file_mime_type || '';
  const name = (meta?.name || msg.file_name || '').toLowerCase();
  return mime === 'image/webp' && (name.startsWith('sticker_') || name.endsWith('.webp'));
}
