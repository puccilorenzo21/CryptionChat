import React, { useEffect, useId, useMemo, useState } from 'react';
import { Check, Edit3, Loader2, Pause, Play, Subtitles, X } from 'lucide-react';
import { audioPlayer, type AudioPlayerState } from '../../services/audioPlayer';
import { isNeuralModelDownloadSupported } from '../../services/transcriber';
import { formatDuration } from '../common/format';
import { useI18n } from '../common/i18n';

interface AudioPlayerProps {
  id?: string;
  src: string | null;
  title?: string;
  artist?: string;
  durationSec?: number | null;
  transcript?: string | null;
  isTranscribing?: boolean;
  onTranscribe?: () => void;
  onSaveTranscript?: (text: string) => void;
  onRequestLoad?: () => void;
  loading?: boolean;
}

const BAR_COUNT = 28;
const waveformCache = new Map<string, number[]>();

function computeFallbackBars(seedStr: string): number[] {
  let seed = 0;
  for (let i = 0; i < seedStr.length; i++) seed = (seed * 31 + seedStr.charCodeAt(i)) >>> 0;
  return Array.from({ length: BAR_COUNT }, (_, i) => {
    const v = Math.abs(Math.sin((i + 1) * 0.72 + seed * 0.01));
    return Math.round(22 + v * 72);
  });
}

async function decodePeaks(src: string): Promise<number[] | null> {
  const cached = waveformCache.get(src);
  if (cached) return cached;
  if (typeof window === 'undefined') return null;
  const AudioCtx =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  let ctx: AudioContext | null = null;
  try {
    const res = await fetch(src);
    if (!res.ok) return null;
    const arr = await res.arrayBuffer();
    ctx = new AudioCtx();
    const audioBuf = await ctx.decodeAudioData(arr.slice(0));
    const channel = audioBuf.getChannelData(0);
    const blockSize = Math.max(1, Math.floor(channel.length / BAR_COUNT));
    const peaks: number[] = [];
    let maxPeak = 0.01;
    for (let i = 0; i < BAR_COUNT; i++) {
      let sum = 0;
      const start = i * blockSize;
      const end = Math.min(channel.length, start + blockSize);
      for (let j = start; j < end; j++) {
        sum += Math.abs(channel[j]);
      }
      const avg = end > start ? sum / (end - start) : 0;
      if (avg > maxPeak) maxPeak = avg;
      peaks.push(avg);
    }
    const normalized = peaks.map((p) => Math.max(14, Math.min(100, Math.round((p / maxPeak) * 100))));
    if (waveformCache.size > 150) {
      const oldest = waveformCache.keys().next().value;
      if (oldest) waveformCache.delete(oldest);
    }
    waveformCache.set(src, normalized);
    return normalized;
  } catch {
    return null;
  } finally {
    if (ctx) void ctx.close().catch(() => undefined);
  }
}

export const AudioPlayer: React.FC<AudioPlayerProps> = ({
  id,
  src,
  title,
  artist,
  durationSec,
  transcript,
  isTranscribing = false,
  onTranscribe,
  onSaveTranscript,
  onRequestLoad,
  loading = false,
}) => {
  const { l } = useI18n();
  const autoId = useId();
  const playerId = id ?? src ?? autoId;

  const [playerState, setPlayerState] = useState<AudioPlayerState>(() => audioPlayer.getState());
  const [decodedBars, setDecodedBars] = useState<number[] | null>(() =>
    src ? waveformCache.get(src) ?? null : null,
  );
  const [editingTranscript, setEditingTranscript] = useState(false);
  const [transcriptDraft, setTranscriptDraft] = useState(transcript || '');

  useEffect(() => audioPlayer.subscribe(setPlayerState), []);

  useEffect(() => {
    setTranscriptDraft(transcript || '');
  }, [transcript]);

  // Decode real audio peaks when src becomes available
  useEffect(() => {
    if (!src) {
      setDecodedBars(null);
      return;
    }
    const cached = waveformCache.get(src);
    if (cached) {
      setDecodedBars(cached);
      return;
    }
    let active = true;
    void decodePeaks(src).then((peaks) => {
      if (active && peaks) setDecodedBars(peaks);
    });
    return () => {
      active = false;
    };
  }, [src]);

  const fallbackBars = useMemo(() => computeFallbackBars(src || playerId), [src, playerId]);
  const bars = decodedBars ?? fallbackBars;

  const isMineActive = playerState.activeId === playerId;
  const playing = isMineActive && playerState.isPlaying;
  const curTime = isMineActive ? playerState.currentTime : 0;
  const totalTime =
    isMineActive && playerState.duration > 0 ? playerState.duration : durationSec || 0;
  const progress = totalTime > 0 ? Math.max(0, Math.min(1, curTime / totalTime)) : 0;

  const togglePlay = () => {
    if (!src) {
      onRequestLoad?.();
      return;
    }
    void audioPlayer.toggle(playerId, src, {
      title: title || l('Voice Message', 'Messaggio vocale'),
      artist: artist || 'CryptionChat',
      durationSec: durationSec ?? undefined,
    });
  };

  const seekAt = (ratio: number) => {
    if (!src) return;
    const clamped = Math.max(0, Math.min(1, ratio));
    if (!isMineActive) {
      void audioPlayer
        .play(playerId, src, {
          title: title || l('Voice Message', 'Messaggio vocale'),
          artist: artist || 'CryptionChat',
          durationSec: durationSec ?? undefined,
        })
        .then(() => audioPlayer.seekRatio(clamped));
      return;
    }
    audioPlayer.seekRatio(clamped);
  };

  return (
    <div className="audio-player">
      <div className="audio-player-row">
        <button
          type="button"
          className="audio-play-btn"
          onClick={togglePlay}
          aria-label={playing ? l('Pause', 'Pausa') : l('Play', 'Riproduci')}
        >
          {loading ? (
            <Loader2 size={18} className="spin" />
          ) : playing ? (
            <Pause size={18} />
          ) : (
            <Play size={18} style={{ marginLeft: 2 }} />
          )}
        </button>

        <div
          className="audio-bars"
          role="slider"
          aria-label={l('Audio progress', 'Avanzamento audio')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress * 100)}
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            seekAt((e.clientX - rect.left) / rect.width);
          }}
        >
          {bars.map((h, i) => (
            <span
              key={i}
              className={`audio-bar ${i / bars.length <= progress ? 'played' : ''}`}
              style={{ height: `${h}%` }}
            />
          ))}
        </div>

        <button
          type="button"
          className="audio-speed-btn"
          onClick={() => audioPlayer.cycleSpeed()}
          title={l('Playback speed', 'Velocità di riproduzione')}
        >
          {playerState.speed}x
        </button>
      </div>

      <div className="flex items-center justify-between gap-2" style={{ fontSize: 11, opacity: 0.85 }}>
        <span className="mono">{formatDuration(playing || curTime > 0 ? curTime : totalTime)}</span>
        <div className="flex items-center gap-2">
          {onSaveTranscript && !editingTranscript && (
            <button
              type="button"
              className="flex items-center gap-1"
              onClick={() => {
                setTranscriptDraft(transcript || '');
                setEditingTranscript(true);
              }}
              style={{ fontSize: 11, fontWeight: 600, opacity: 0.9 }}
              title={transcript ? l('Edit transcript', 'Modifica trascrizione') : l('Add manual transcript', 'Aggiungi trascrizione manuale')}
            >
              <Edit3 size={11} />
              {!transcript && !isNeuralModelDownloadSupported() ? l('Add transcript', 'Trascrivi') : null}
            </button>
          )}
          {onTranscribe && isNeuralModelDownloadSupported() && (
            <button
              type="button"
              className="flex items-center gap-1"
              onClick={onTranscribe}
              disabled={isTranscribing}
              style={{ fontSize: 11, fontWeight: 600, opacity: 0.92 }}
              title={l('Transcribe voice message', 'Trascrivi messaggio vocale')}
            >
              {isTranscribing ? <Loader2 size={12} className="spin" /> : <Subtitles size={13} />}
              {isTranscribing
                ? l('Transcribing...', 'Trascrizione...')
                : transcript
                  ? l('Re-transcribe', 'Ritrascrivi')
                  : l('Transcribe', 'Trascrivi')}
            </button>
          )}
        </div>
      </div>

      {editingTranscript && onSaveTranscript ? (
        <form
          className="flex-col gap-1"
          style={{ marginTop: 4 }}
          onSubmit={(e) => {
            e.preventDefault();
            onSaveTranscript(transcriptDraft.trim());
            setEditingTranscript(false);
          }}
        >
          <textarea
            className="textarea"
            rows={2}
            style={{ fontSize: 12, minHeight: 54, padding: '6px 8px' }}
            value={transcriptDraft}
            onChange={(e) => setTranscriptDraft(e.target.value)}
          />
          <div className="flex justify-between gap-1">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setEditingTranscript(false)}
            >
              <X size={12} /> {l('Cancel', 'Annulla')}
            </button>
            <button type="submit" className="btn btn-tonal btn-sm">
              <Check size={12} /> {l('Save', 'Salva')}
            </button>
          </div>
        </form>
      ) : (
        transcript && <div className="audio-transcript">{transcript}</div>
      )}
    </div>
  );
};
