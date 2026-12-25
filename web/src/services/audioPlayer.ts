/**
 * Singleton voice/audio note player supporting 1x / 1.5x / 2x playback speed,
 * seeking, duration tracking, MediaSession integration, and state subscription.
 */

export type PlaybackSpeed = 1 | 1.5 | 2;

export interface AudioPlayerMeta {
  title?: string;
  artist?: string;
  durationSec?: number;
}

export interface AudioPlayerState {
  activeId: string | null;
  isPlaying: boolean;
  isPaused: boolean;
  currentTime: number;
  duration: number;
  speed: PlaybackSpeed;
  error: string | null;
}

export type AudioPlayerListener = (state: AudioPlayerState) => void;

const SPEED_CYCLE: PlaybackSpeed[] = [1, 1.5, 2];

export class AudioPlayerService {
  private audio: HTMLAudioElement | null = null;
  private managedObjectUrl: string | null = null;
  private state: AudioPlayerState = {
    activeId: null,
    isPlaying: false,
    isPaused: false,
    currentTime: 0,
    duration: 0,
    speed: 1,
    error: null,
  };
  private readonly listeners = new Set<AudioPlayerListener>();

  getState(): AudioPlayerState {
    return { ...this.state };
  }

  subscribe(listener: AudioPlayerListener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  async play(id: string, source: string | Blob, meta?: AudioPlayerMeta): Promise<void> {
    const el = this.ensureAudio();
    if (!el) return;

    if (this.state.activeId !== id) {
      this.loadSource(el, id, source, meta);
    }

    el.playbackRate = this.state.speed;
    try {
      await el.play();
      this.state.isPlaying = true;
      this.state.isPaused = false;
      this.state.error = null;
      this.updateMediaSession(meta);
      this.emit();
    } catch (err) {
      this.state.error = err instanceof Error ? err.message : 'Audio playback failed';
      this.state.isPlaying = false;
      this.emit();
    }
  }

  pause(): void {
    if (!this.audio || !this.state.activeId) return;
    this.audio.pause();
    this.state.isPlaying = false;
    this.state.isPaused = true;
    this.emit();
  }

  async toggle(id: string, source: string | Blob, meta?: AudioPlayerMeta): Promise<void> {
    if (this.state.activeId === id && this.state.isPlaying) {
      this.pause();
      return;
    }
    await this.play(id, source, meta);
  }

  seek(timeSec: number): void {
    if (!this.audio || !Number.isFinite(timeSec)) return;
    const clamped = Math.max(0, Math.min(this.state.duration || timeSec, timeSec));
    this.audio.currentTime = clamped;
    this.state.currentTime = clamped;
    this.emit();
  }

  seekRatio(ratio: number): void {
    if (!Number.isFinite(ratio) || this.state.duration <= 0) return;
    const clamped = Math.max(0, Math.min(1, ratio));
    this.seek(clamped * this.state.duration);
  }

  setSpeed(speed: PlaybackSpeed): void {
    this.state.speed = speed;
    if (this.audio) {
      this.audio.playbackRate = speed;
    }
    this.emit();
  }

  cycleSpeed(): PlaybackSpeed {
    const idx = SPEED_CYCLE.indexOf(this.state.speed);
    const next = SPEED_CYCLE[(idx + 1) % SPEED_CYCLE.length];
    this.setSpeed(next);
    return next;
  }

  stop(): void {
    if (this.audio) {
      this.audio.pause();
      this.audio.currentTime = 0;
      this.audio.src = '';
    }
    this.revokeManagedUrl();
    this.state = {
      ...this.state,
      activeId: null,
      isPlaying: false,
      isPaused: false,
      currentTime: 0,
      duration: 0,
      error: null,
    };
    this.emit();
  }

  private loadSource(
    el: HTMLAudioElement,
    id: string,
    source: string | Blob,
    meta?: AudioPlayerMeta,
  ): void {
    this.revokeManagedUrl();
    let srcUrl: string;
    if (typeof source === 'string') {
      srcUrl = source;
    } else {
      srcUrl = URL.createObjectURL(source);
      this.managedObjectUrl = srcUrl;
    }
    el.src = srcUrl;
    this.state = {
      ...this.state,
      activeId: id,
      isPlaying: false,
      isPaused: false,
      currentTime: 0,
      duration: meta?.durationSec ?? 0,
      error: null,
    };
    this.emit();
  }

  private ensureAudio(): HTMLAudioElement | null {
    if (this.audio) return this.audio;
    if (typeof Audio === 'undefined') return null;

    const el = new Audio();
    el.preload = 'metadata';

    el.addEventListener('loadedmetadata', () => {
      if (Number.isFinite(el.duration) && el.duration > 0) {
        this.state.duration = el.duration;
        this.emit();
      }
    });

    el.addEventListener('timeupdate', () => {
      this.state.currentTime = el.currentTime;
      if (Number.isFinite(el.duration) && el.duration > 0) {
        this.state.duration = el.duration;
      }
      this.emit();
    });

    el.addEventListener('ended', () => {
      this.state.isPlaying = false;
      this.state.isPaused = false;
      this.state.currentTime = 0;
      this.emit();
    });

    el.addEventListener('error', () => {
      this.state.isPlaying = false;
      this.state.error = 'Failed to load audio';
      this.emit();
    });

    this.audio = el;
    return el;
  }

  private updateMediaSession(meta?: AudioPlayerMeta): void {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    try {
      const ms = navigator.mediaSession;
      if (typeof MediaMetadata !== 'undefined') {
        ms.metadata = new MediaMetadata({
          title: meta?.title ?? 'Voice Message',
          artist: meta?.artist ?? 'CryptionChat',
        });
      }
      ms.setActionHandler('play', () => {
        if (this.audio) {
          void this.audio.play().catch(() => undefined);
          this.state.isPlaying = true;
          this.state.isPaused = false;
          this.emit();
        }
      });
      ms.setActionHandler('pause', () => this.pause());
      ms.setActionHandler('stop', () => this.stop());
    } catch {
      // Ignore MediaSession errors in partial implementations
    }
  }

  private revokeManagedUrl(): void {
    if (this.managedObjectUrl) {
      URL.revokeObjectURL(this.managedObjectUrl);
      this.managedObjectUrl = null;
    }
  }

  private emit(): void {
    const snap = this.getState();
    for (const listener of this.listeners) listener(snap);
  }
}

export const audioPlayer = new AudioPlayerService();
