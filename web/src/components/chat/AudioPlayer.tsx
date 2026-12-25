import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Pause, Play, Subtitles } from 'lucide-react';
import { formatDuration } from '../common/format';

interface AudioPlayerProps {
  src: string | null;
  durationSec?: number | null;
  transcript?: string | null;
  isTranscribing?: boolean;
  onTranscribe?: () => void;
  onRequestLoad?: () => void;
  loading?: boolean;
}

const SPEEDS = [1, 1.5, 2] as const;

export const AudioPlayer: React.FC<AudioPlayerProps> = ({
  src,
  durationSec,
  transcript,
  isTranscribing = false,
  onTranscribe,
  onRequestLoad,
  loading = false,
}) => {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const [curTime, setCurTime] = useState(0);
  const [totalTime, setTotalTime] = useState(durationSec || 0);
  const [speedIdx, setSpeedIdx] = useState(0);

  // Deterministic pseudo-waveform bars for crisp visual parity
  const bars = useMemo(() => {
    const seedStr = src || 'default';
    let seed = 0;
    for (let i = 0; i < seedStr.length; i++) seed = (seed * 31 + seedStr.charCodeAt(i)) >>> 0;
    return Array.from({ length: 28 }, (_, i) => {
      const v = Math.abs(Math.sin((i + 1) * 0.72 + seed * 0.01));
      return Math.round(22 + v * 72);
    });
  }, [src]);

  useEffect(() => {
    if (durationSec && durationSec > 0) setTotalTime(durationSec);
  }, [durationSec]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const onTime = () => {
      setCurTime(audio.currentTime);
      if (audio.duration && Number.isFinite(audio.duration)) {
        setTotalTime(audio.duration);
        setProgress(audio.currentTime / audio.duration);
      }
    };
    const onEnd = () => {
      setPlaying(false);
      setProgress(0);
      setCurTime(0);
    };
    const onPause = () => setPlaying(false);
    const onPlay = () => setPlaying(true);

    audio.addEventListener('timeupdate', onTime);
    audio.addEventListener('loadedmetadata', onTime);
    audio.addEventListener('ended', onEnd);
    audio.addEventListener('pause', onPause);
    audio.addEventListener('play', onPlay);
    return () => {
      audio.removeEventListener('timeupdate', onTime);
      audio.removeEventListener('loadedmetadata', onTime);
      audio.removeEventListener('ended', onEnd);
      audio.removeEventListener('pause', onPause);
      audio.removeEventListener('play', onPlay);
    };
  }, [src]);

  const togglePlay = () => {
    if (!src) {
      onRequestLoad?.();
      return;
    }
    const audio = audioRef.current;
    if (!audio) return;
    if (playing) audio.pause();
    else void audio.play().catch(() => {});
  };

  const seekAt = (ratio: number) => {
    const audio = audioRef.current;
    if (!audio || !audio.duration || !Number.isFinite(audio.duration)) return;
    audio.currentTime = Math.max(0, Math.min(1, ratio)) * audio.duration;
  };

  const cycleSpeed = () => {
    const nextIdx = (speedIdx + 1) % SPEEDS.length;
    setSpeedIdx(nextIdx);
    if (audioRef.current) audioRef.current.playbackRate = SPEEDS[nextIdx];
  };

  return (
    <div className="audio-player">
      {src && <audio ref={audioRef} src={src} preload="metadata" />}
      <div className="audio-player-row">
        <button type="button" className="audio-play-btn" onClick={togglePlay} aria-label={playing ? 'Pause' : 'Play'}>
          {loading ? <Loader2 size={18} className="spin" /> : playing ? <Pause size={18} /> : <Play size={18} style={{ marginLeft: 2 }} />}
        </button>

        <div
          className="audio-bars"
          role="slider"
          aria-label="Audio progress"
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

        <button type="button" className="audio-speed-btn" onClick={cycleSpeed} title="Playback speed">
          {SPEEDS[speedIdx]}x
        </button>
      </div>

      <div className="flex items-center justify-between" style={{ fontSize: 11, opacity: 0.85 }}>
        <span className="mono">
          {formatDuration(playing || curTime > 0 ? curTime : totalTime)}
        </span>
        {onTranscribe && (
          <button
            type="button"
            className="flex items-center gap-1"
            onClick={onTranscribe}
            disabled={isTranscribing}
            style={{ fontSize: 11, fontWeight: 600, opacity: 0.92 }}
            title="Transcribe voice message"
          >
            {isTranscribing ? <Loader2 size={12} className="spin" /> : <Subtitles size={13} />}
            {isTranscribing ? 'Transcribing...' : transcript ? 'Re-transcribe' : 'Transcribe'}
          </button>
        )}
      </div>

      {transcript && <div className="audio-transcript">{transcript}</div>}
    </div>
  );
};
