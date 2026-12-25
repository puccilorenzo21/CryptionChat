/**
 * Web Notifications & Web Audio mention alarm chime service.
 * Respects `enableDesktopNotifications`, `showNotificationContent`,
 * `respectSilentMode`, and `mentionSoundDurationSec`.
 */

import type { NotificationSettings } from '../types/models';

export interface ShowNotificationOptions {
  title: string;
  body?: string;
  previewText?: string | null;
  tag?: string;
  isMention?: boolean;
  onClick?: () => void;
  settings: NotificationSettings;
}

export function isNotificationApiSupported(): boolean {
  return typeof window !== 'undefined' && typeof Notification !== 'undefined';
}

export function getNotificationPermission(): NotificationPermission | 'unsupported' {
  if (!isNotificationApiSupported()) return 'unsupported';
  return Notification.permission;
}

export async function requestNotificationPermission(): Promise<NotificationPermission | 'unsupported'> {
  if (!isNotificationApiSupported()) return 'unsupported';
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

class MentionAlarmController {
  private ctx: AudioContext | null = null;
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private stopTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private active = false;

  isPlaying(): boolean {
    return this.active;
  }

  play(durationSec: number): void {
    const clampedSec = Math.max(3, Math.min(30, Math.round(durationSec || 10)));
    this.stop();
    if (typeof window === 'undefined') return;
    const AudioCtx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    try {
      this.ctx = new AudioCtx();
      if (this.ctx.state === 'suspended') {
        void this.ctx.resume().catch(() => undefined);
      }
      this.active = true;
      const pulse = () => {
        if (!this.ctx || !this.active) return;
        const now = this.ctx.currentTime;
        const osc = this.ctx.createOscillator();
        const gain = this.ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(880, now);
        osc.frequency.setValueAtTime(1174.66, now + 0.14);
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.linearRampToValueAtTime(0.11, now + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.36);
        osc.connect(gain);
        gain.connect(this.ctx.destination);
        osc.start(now);
        osc.stop(now + 0.38);
      };
      pulse();
      this.intervalId = setInterval(pulse, 850);
      this.stopTimeoutId = setTimeout(() => this.stop(), clampedSec * 1000);
    } catch {
      this.stop();
    }
  }

  stop(): void {
    this.active = false;
    if (this.intervalId !== null) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    if (this.stopTimeoutId !== null) {
      clearTimeout(this.stopTimeoutId);
      this.stopTimeoutId = null;
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => undefined);
      this.ctx = null;
    }
  }
}

export const mentionAlarm = new MentionAlarmController();

export function playSoftMessageChime(respectSilentMode = false): void {
  if (respectSilentMode || typeof window === 'undefined') return;
  const AudioCtx =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return;
  try {
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    const now = ctx.currentTime;
    osc.frequency.setValueAtTime(587.33, now);
    osc.frequency.exponentialRampToValueAtTime(880, now + 0.08);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.045, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.18);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.2);
    setTimeout(() => void ctx.close().catch(() => undefined), 260);
  } catch {
    // Ignore autoplay restriction
  }
}

export function showMessageNotification(options: ShowNotificationOptions): Notification | null {
  const { settings, isMention = false } = options;

  if (isMention && !settings.respectSilentMode) {
    mentionAlarm.play(settings.mentionSoundDurationSec);
  } else if (!settings.respectSilentMode) {
    playSoftMessageChime(false);
  }

  if (!settings.enableDesktopNotifications || !isNotificationApiSupported()) {
    return null;
  }
  if (Notification.permission !== 'granted') {
    return null;
  }

  const body = settings.showNotificationContent
    ? options.previewText || options.body || 'New encrypted message'
    : options.body || 'Encrypted message (Open to read)';

  try {
    const notification = new Notification(options.title, {
      body,
      icon: './icon-192.png',
      badge: './icon-192.png',
      tag: options.tag,
      silent: settings.respectSilentMode,
    });
    if (options.onClick) {
      notification.onclick = () => {
        try {
          window.focus();
        } catch {
          // ignore
        }
        options.onClick?.();
        notification.close();
      };
    }
    return notification;
  } catch {
    return null;
  }
}
