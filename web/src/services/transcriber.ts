/**
 * Browser voice-note transcription service:
 * - Web Speech API live dictation helper (opt-in privacy guard)
 * - AudioContext speech-energy VAD / segment analyzer (Whisper-ready)
 * - Pluggable neural engine registry (e.g. Transformers.js / Whisper WASM)
 * - IT/EN manual & fallback transcript persistence
 */

import type { LanguageCode, TranscriptionModelId } from '../types/models';
import {
  clearEncryptedTranscripts,
  loadEncryptedTranscripts,
  saveEncryptedTranscripts,
} from '../storage/indexedDb';

export interface SpeechSegment {
  startSec: number;
  endSec: number;
  energy: number;
}

export interface AudioEnergyAnalysis {
  durationSec: number;
  peakEnergy: number;
  hasSpeech: boolean;
  segments: SpeechSegment[];
}

export interface TranscriptRecord {
  messageId: string;
  text: string;
  lang: LanguageCode;
  source: 'whisper_wasm' | 'web_speech' | 'manual' | 'fallback';
  updatedAt: number;
}

export interface TranscriptionProgress {
  percent: number;
  stage: string;
}

export interface TranscribeOptions {
  lang: LanguageCode;
  modelId?: TranscriptionModelId;
  allowWebSpeechFallback?: boolean;
  onProgress?: (progress: TranscriptionProgress) => void;
}

export interface TranscriptionEngine {
  id: string;
  transcribe: (
    blob: Blob,
    options: TranscribeOptions,
    analysis: AudioEnergyAnalysis | null,
  ) => Promise<string>;
}

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

const LEGACY_TRANSCRIPTS_STORAGE_KEY = 'cc_transcripts_v1';

function getSpeechRecognitionCtor(): (new () => SpeechRecognitionLike) | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function isWebSpeechSupported(): boolean {
  return getSpeechRecognitionCtor() !== null;
}

export function speechLocaleForLang(lang: LanguageCode): string {
  return lang === 'it' ? 'it-IT' : 'en-US';
}

export class VoiceTranscriberService {
  private readonly engines = new Map<string, TranscriptionEngine>();
  private recognition: SpeechRecognitionLike | null = null;
  private memoryCache: Record<string, TranscriptRecord> | null = null;

  /** Registers a pluggable transcription backend (e.g., Whisper WASM / Transformers.js). */
  registerEngine(engine: TranscriptionEngine): void {
    this.engines.set(engine.id, engine);
  }

  unregisterEngine(engineId: string): void {
    this.engines.delete(engineId);
  }

  hasRegisteredEngine(): boolean {
    return this.engines.size > 0;
  }

  /** Analyzes decoded PCM speech energy for VAD and Whisper-ready chunking. */
  async analyzeAudioEnergy(blob: Blob): Promise<AudioEnergyAnalysis | null> {
    if (typeof window === 'undefined') return null;
    const AudioCtx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;

    let ctx: AudioContext | null = null;
    try {
      ctx = new AudioCtx();
      const buffer = await blob.arrayBuffer();
      const decoded = await ctx.decodeAudioData(buffer.slice(0));
      const samples = decoded.getChannelData(0);
      const sampleRate = decoded.sampleRate || 16_000;
      const frameSize = Math.max(1, Math.floor(sampleRate * 0.1)); // 100ms frames
      const threshold = 0.025;

      const segments: SpeechSegment[] = [];
      let peakEnergy = 0;
      let activeStart: number | null = null;
      let activePeak = 0;

      for (let offset = 0; offset < samples.length; offset += frameSize) {
        const end = Math.min(samples.length, offset + frameSize);
        let sumSq = 0;
        for (let i = offset; i < end; i++) {
          sumSq += samples[i] * samples[i];
        }
        const rms = Math.sqrt(sumSq / Math.max(1, end - offset));
        if (rms > peakEnergy) peakEnergy = rms;
        const timeSec = offset / sampleRate;

        if (rms >= threshold) {
          if (activeStart === null) {
            activeStart = timeSec;
            activePeak = rms;
          } else if (rms > activePeak) {
            activePeak = rms;
          }
        } else if (activeStart !== null) {
          segments.push({
            startSec: Math.round(activeStart * 100) / 100,
            endSec: Math.round(timeSec * 100) / 100,
            energy: Math.round(activePeak * 1000) / 1000,
          });
          activeStart = null;
          activePeak = 0;
        }
      }

      if (activeStart !== null) {
        segments.push({
          startSec: Math.round(activeStart * 100) / 100,
          endSec: Math.round(decoded.duration * 100) / 100,
          energy: Math.round(activePeak * 1000) / 1000,
        });
      }

      return {
        durationSec: Math.round(decoded.duration * 100) / 100,
        peakEnergy: Math.round(peakEnergy * 1000) / 1000,
        hasSpeech: segments.length > 0,
        segments,
      };
    } catch {
      return null;
    } finally {
      if (ctx) {
        void ctx.close().catch(() => undefined);
      }
    }
  }

  /**
   * Transcribes an audio Blob using a registered neural engine when present,
   * otherwise runs speech-energy VAD and returns a persisted fallback status record.
   */
  async transcribeAudioBlob(
    messageId: string,
    blob: Blob,
    options: TranscribeOptions,
  ): Promise<TranscriptRecord> {
    const existing = this.getTranscript(messageId);
    if (existing && existing.source === 'manual') return existing;

    options.onProgress?.({ percent: 15, stage: 'Analyzing audio...' });
    const analysis = await this.analyzeAudioEnergy(blob);

    if (analysis && !analysis.hasSpeech) {
      const noSpeechText =
        options.lang === 'it'
          ? 'Nessuna voce rilevata in questa nota vocale.'
          : 'No speech detected in this voice note.';
      options.onProgress?.({ percent: 100, stage: 'Done' });
      return this.saveTranscript({
        messageId,
        text: noSpeechText,
        lang: options.lang,
        source: 'fallback',
        updatedAt: Date.now(),
      });
    }

    const engine =
      (options.modelId ? this.engines.get(options.modelId) : undefined) ??
      this.engines.values().next().value;

    if (engine) {
      options.onProgress?.({ percent: 45, stage: 'Transcribing locally...' });
      const text = (await engine.transcribe(blob, options, analysis)).trim();
      options.onProgress?.({ percent: 100, stage: 'Done' });
      return this.saveTranscript({
        messageId,
        text,
        lang: options.lang,
        source: 'whisper_wasm',
        updatedAt: Date.now(),
      });
    }

    const fallbackMsg = options.allowWebSpeechFallback && isWebSpeechSupported()
      ? options.lang === 'it'
        ? 'Usa la dettatura Web Speech API durante la riproduzione o inserisci la trascrizione manuale.'
        : 'Use Web Speech dictation while playing or enter a manual transcript.'
      : options.lang === 'it'
        ? 'Modello Whisper locale non caricato: aggiungi una trascrizione manuale.'
        : 'Local Whisper model not loaded: add a manual transcript.';

    options.onProgress?.({ percent: 100, stage: 'Ready' });
    return this.saveTranscript({
      messageId,
      text: fallbackMsg,
      lang: options.lang,
      source: 'fallback',
      updatedAt: Date.now(),
    });
  }

  /** Starts opt-in live dictation via browser Web Speech API. */
  startLiveDictation(
    lang: LanguageCode,
    callbacks: {
      onInterim?: (text: string) => void;
      onFinal: (text: string) => void;
      onError?: (err: string) => void;
      onEnd?: () => void;
    },
  ): boolean {
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      callbacks.onError?.('Web Speech API is not supported in this browser.');
      return false;
    }
    this.stopLiveDictation();
    const rec = new Ctor();
    rec.lang = speechLocaleForLang(lang);
    rec.continuous = true;
    rec.interimResults = true;

    rec.onresult = (ev) => {
      let interim = '';
      let finalChunk = '';
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const result = ev.results[i];
        const transcript = result[0]?.transcript ?? '';
        if (result.isFinal) finalChunk += transcript;
        else interim += transcript;
      }
      if (interim) callbacks.onInterim?.(interim.trim());
      if (finalChunk) callbacks.onFinal(finalChunk.trim());
    };
    rec.onerror = (ev) => {
      callbacks.onError?.(ev.error ?? 'Speech recognition error');
    };
    rec.onend = () => {
      this.recognition = null;
      callbacks.onEnd?.();
    };

    try {
      rec.start();
      this.recognition = rec;
      return true;
    } catch (err) {
      callbacks.onError?.(err instanceof Error ? err.message : 'Unable to start dictation');
      return false;
    }
  }

  stopLiveDictation(): void {
    if (!this.recognition) return;
    try {
      this.recognition.stop();
    } catch {
      // Ignore
    }
    this.recognition = null;
  }

  saveTranscript(record: TranscriptRecord): TranscriptRecord {
    const store = this.loadStore();
    store[record.messageId] = record;
    this.persistStore(store);
    return record;
  }

  saveManualTranscript(messageId: string, text: string, lang: LanguageCode): TranscriptRecord {
    return this.saveTranscript({
      messageId,
      text: text.trim(),
      lang,
      source: 'manual',
      updatedAt: Date.now(),
    });
  }

  getTranscript(messageId: string): TranscriptRecord | null {
    const store = this.loadStore();
    return store[messageId] ?? null;
  }

  deleteTranscript(messageId: string): void {
    const store = this.loadStore();
    if (!(messageId in store)) return;
    delete store[messageId];
    this.persistStore(store);
  }

  clearAllTranscripts(): void {
    this.memoryCache = {};
    try {
      globalThis.localStorage?.removeItem(LEGACY_TRANSCRIPTS_STORAGE_KEY);
    } catch {
      // Ignore
    }
    void clearEncryptedTranscripts().catch(() => undefined);
  }

  /** Clear volatile in-memory transcript cache & stop dictation (logout / account switch). */
  resetMemoryOnly(): void {
    this.stopLiveDictation();
    this.memoryCache = null;
  }

  /** Hydrate transcripts from encrypted user-scoped IndexedDB (and purge legacy plaintext localStorage). */
  async hydrateFromEncryptedStorage(): Promise<Record<string, TranscriptRecord>> {
    let loaded = (await loadEncryptedTranscripts<Record<string, TranscriptRecord>>()) ?? {};
    if (!loaded || typeof loaded !== 'object') loaded = {};
    try {
      const legacyRaw = globalThis.localStorage?.getItem(LEGACY_TRANSCRIPTS_STORAGE_KEY);
      if (legacyRaw) {
        globalThis.localStorage?.removeItem(LEGACY_TRANSCRIPTS_STORAGE_KEY);
        const legacyParsed = JSON.parse(legacyRaw) as Record<string, TranscriptRecord>;
        if (legacyParsed && typeof legacyParsed === 'object') {
          loaded = { ...legacyParsed, ...loaded };
          await saveEncryptedTranscripts(loaded);
        }
      }
    } catch {
      // Ignore malformed legacy entry
    }
    this.memoryCache = loaded;
    return { ...loaded };
  }

  private loadStore(): Record<string, TranscriptRecord> {
    if (this.memoryCache) return this.memoryCache;
    this.memoryCache = {};
    return this.memoryCache;
  }

  private persistStore(store: Record<string, TranscriptRecord>): void {
    this.memoryCache = store;
    void saveEncryptedTranscripts(store).catch(() => undefined);
  }
}

export const voiceTranscriber = new VoiceTranscriberService();
