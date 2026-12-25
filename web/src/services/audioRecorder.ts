/**
 * Browser MediaRecorder voice-note recorder (Opus/WebM preferred)
 * with live Web Audio AnalyserNode waveform bars, duration counter, cancel & lock.
 */

export interface RecordedAudioNote {
  blob: Blob;
  mimeType: string;
  durationMs: number;
  waveformBars: number[];
  fileName: string;
}

export interface AudioRecorderState {
  isRecording: boolean;
  isLocked: boolean;
  durationMs: number;
  waveformBars: number[];
  error: string | null;
}

export interface AudioRecorderOptions {
  minDurationMs?: number;
  maxDurationMs?: number;
  waveformBarCount?: number;
}

export type AudioRecorderListener = (state: AudioRecorderState) => void;

const PREFERRED_MIME_TYPES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/mp4',
];

export function selectSupportedAudioMimeType(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return 'audio/webm';
  }
  for (const mime of PREFERRED_MIME_TYPES) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return '';
}

export function formatDurationMs(durationMs: number): string {
  const totalSec = Math.max(0, Math.floor(durationMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function extensionForMime(mime: string): string {
  const lower = mime.toLowerCase();
  if (lower.includes('ogg')) return 'ogg';
  if (lower.includes('mp4') || lower.includes('m4a')) return 'm4a';
  return 'webm';
}

export class AudioRecorderService {
  private readonly minDurationMs: number;
  private readonly maxDurationMs: number;
  private readonly barCount: number;

  private mediaRecorder: MediaRecorder | null = null;
  private stream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private chunks: Blob[] = [];
  private collectedLevels: number[] = [];

  private startedAt = 0;
  private timerId: ReturnType<typeof setInterval> | null = null;
  private sampleRafId: ReturnType<typeof setInterval> | null = null;
  private stopResolver: ((note: RecordedAudioNote | null) => void) | null = null;

  private state: AudioRecorderState = {
    isRecording: false,
    isLocked: false,
    durationMs: 0,
    waveformBars: [],
    error: null,
  };
  private readonly listeners = new Set<AudioRecorderListener>();

  constructor(options: AudioRecorderOptions = {}) {
    this.minDurationMs = options.minDurationMs ?? 1_000;
    this.maxDurationMs = options.maxDurationMs ?? 10 * 60 * 1000;
    this.barCount = options.waveformBarCount ?? 32;
  }

  getState(): AudioRecorderState {
    return { ...this.state, waveformBars: [...this.state.waveformBars] };
  }

  subscribe(listener: AudioRecorderListener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  async start(): Promise<boolean> {
    if (this.state.isRecording) return true;
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === 'undefined'
    ) {
      this.state = {
        ...this.state,
        error: 'Voice recording is not supported in this browser.',
      };
      this.emit();
      return false;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      this.stream = stream;

      const mimeType = selectSupportedAudioMimeType();
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 64_000 })
        : new MediaRecorder(stream);

      this.chunks = [];
      this.collectedLevels = [];
      this.mediaRecorder = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) this.chunks.push(ev.data);
      };

      recorder.onstop = () => {
        const resolver = this.stopResolver;
        this.stopResolver = null;
        if (!resolver) return;

        const durationMs = Math.max(0, Date.now() - this.startedAt);
        const resolvedMime = recorder.mimeType || mimeType || 'audio/webm';
        if (durationMs < this.minDurationMs || this.chunks.length === 0) {
          this.releaseResources();
          this.resetState();
          resolver(null);
          return;
        }

        const blob = new Blob(this.chunks, { type: resolvedMime });
        const ext = extensionForMime(resolvedMime);
        const fileName = `AUDIO_${Date.now()}.${ext}`;
        const bars = this.normalizeBars(this.collectedLevels, this.barCount);
        this.releaseResources();
        this.resetState();
        resolver({ blob, mimeType: resolvedMime, durationMs, waveformBars: bars, fileName });
      };

      this.setupAnalyser(stream);
      this.startedAt = Date.now();
      this.state = {
        isRecording: true,
        isLocked: false,
        durationMs: 0,
        waveformBars: Array.from({ length: this.barCount }, () => 0.08),
        error: null,
      };

      recorder.start(100);
      this.startTimers();
      this.emit();
      return true;
    } catch (err) {
      this.releaseResources();
      this.state = {
        isRecording: false,
        isLocked: false,
        durationMs: 0,
        waveformBars: [],
        error: err instanceof Error ? err.message : 'Microphone permission denied.',
      };
      this.emit();
      return false;
    }
  }

  lock(): void {
    if (!this.state.isRecording || this.state.isLocked) return;
    this.state.isLocked = true;
    this.emit();
  }

  async stop(): Promise<RecordedAudioNote | null> {
    if (!this.mediaRecorder || !this.state.isRecording) return null;
    if (this.mediaRecorder.state === 'inactive') {
      this.releaseResources();
      this.resetState();
      return null;
    }
    return await new Promise<RecordedAudioNote | null>((resolve) => {
      this.stopResolver = resolve;
      try {
        this.mediaRecorder?.stop();
      } catch {
        this.stopResolver = null;
        this.releaseResources();
        this.resetState();
        resolve(null);
      }
    });
  }

  cancel(): void {
    this.stopResolver = null;
    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      try {
        this.mediaRecorder.stop();
      } catch {
        // Ignore
      }
    }
    this.releaseResources();
    this.resetState();
  }

  private setupAnalyser(stream: MediaStream): void {
    if (typeof window === 'undefined') return;
    const AudioCtx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    try {
      const ctx = new AudioCtx();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      this.audioCtx = ctx;
      this.analyser = analyser;
    } catch {
      this.analyser = null;
    }
  }

  private startTimers(): void {
    this.timerId = setInterval(() => {
      if (!this.state.isRecording) return;
      const elapsed = Date.now() - this.startedAt;
      this.state.durationMs = elapsed;
      if (elapsed >= this.maxDurationMs) {
        void this.stop();
        return;
      }
      this.emit();
    }, 100);

    this.sampleRafId = setInterval(() => {
      if (!this.state.isRecording || !this.analyser) return;
      const buf = new Uint8Array(this.analyser.fftSize);
      this.analyser.getByteTimeDomainData(buf);
      let sumSquares = 0;
      for (let i = 0; i < buf.length; i++) {
        const centered = (buf[i] - 128) / 128;
        sumSquares += centered * centered;
      }
      const rms = Math.sqrt(sumSquares / buf.length);
      const level = Math.min(1, Math.max(0.06, rms * 3.5));
      this.collectedLevels.push(level);
      const tail = this.collectedLevels.slice(-this.barCount);
      const padded =
        tail.length < this.barCount
          ? [...Array.from({ length: this.barCount - tail.length }, () => 0.06), ...tail]
          : tail;
      this.state.waveformBars = padded;
      this.emit();
    }, 80);
  }

  private normalizeBars(levels: number[], targetCount: number): number[] {
    if (levels.length === 0) return Array.from({ length: targetCount }, () => 0.15);
    const out: number[] = [];
    const bucket = levels.length / targetCount;
    for (let i = 0; i < targetCount; i++) {
      const start = Math.floor(i * bucket);
      const end = Math.max(start + 1, Math.floor((i + 1) * bucket));
      let sum = 0;
      let count = 0;
      for (let j = start; j < end && j < levels.length; j++) {
        sum += levels[j];
        count++;
      }
      out.push(count > 0 ? Math.round((sum / count) * 100) / 100 : 0.12);
    }
    return out;
  }

  private releaseResources(): void {
    if (this.timerId !== null) {
      clearInterval(this.timerId);
      this.timerId = null;
    }
    if (this.sampleRafId !== null) {
      clearInterval(this.sampleRafId);
      this.sampleRafId = null;
    }
    this.mediaRecorder = null;
    this.chunks = [];
    this.analyser = null;
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => undefined);
      this.audioCtx = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
  }

  private resetState(): void {
    this.state = {
      isRecording: false,
      isLocked: false,
      durationMs: 0,
      waveformBars: [],
      error: null,
    };
    this.emit();
  }

  private emit(): void {
    const snap = this.getState();
    for (const listener of this.listeners) listener(snap);
  }
}

export const audioRecorder = new AudioRecorderService();
