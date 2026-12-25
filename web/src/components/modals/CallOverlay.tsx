import React, { useEffect, useState } from 'react';
import { Lock, Mic, MicOff, Phone, PhoneOff, Volume2, VolumeX, Wifi, WifiOff } from 'lucide-react';
import type { CallState } from '../../types';
import { Avatar } from '../common/Avatar';
import { formatDuration, resolveMediaUrl } from '../common/format';
import { useI18n } from '../common/i18n';

interface CallOverlayProps {
  callState: CallState;
  outputDevices?: MediaDeviceInfo[];
  selectedOutputId?: string;
  onSelectOutput?: (deviceId: string) => void;
  onAnswer: () => void;
  onEnd: () => void;
  onToggleMute: () => void;
  onToggleSpeaker: () => void;
}

export const CallOverlay: React.FC<CallOverlayProps> = ({
  callState,
  outputDevices = [],
  selectedOutputId = '',
  onSelectOutput,
  onAnswer,
  onEnd,
  onToggleMute,
  onToggleSpeaker,
}) => {
  const [elapsedSec, setElapsedSec] = useState(0);
  const { t, l } = useI18n();

  useEffect(() => {
    if (callState.status !== 'connected' || !callState.connectedAt) {
      setElapsedSec(0);
      return;
    }
    const tick = () => setElapsedSec(Math.floor((Date.now() - callState.connectedAt!) / 1000));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [callState.status, callState.connectedAt]);

  if (callState.status === 'idle') return null;

  const isRingingIn = callState.status === 'ringing_incoming';
  const isActive = callState.status === 'connected';
  const backdrop = resolveMediaUrl(callState.peerAvatarUrl);

  const statusText =
    callState.statusLabel ||
    (callState.status === 'ringing_incoming'
      ? l('Incoming encrypted call...', 'Chiamata crittografata in arrivo...')
      : callState.status === 'ringing_outgoing'
        ? l('Ringing...', 'Squillando...')
        : callState.status === 'deriving_keys'
          ? l('Deriving E2EE keys...', 'Derivazione chiavi E2EE...')
          : callState.status === 'connecting'
            ? l('Connecting...', 'Connessione...')
            : callState.status === 'reconnecting'
              ? l('Reconnecting...', 'Riconnessione...')
              : callState.status === 'failed'
                ? callState.error || l('Call failed', 'Chiamata fallita')
                : callState.status === 'ended'
                  ? l('Call ended', 'Chiamata terminata')
                  : l('Connected', 'Connesso'));

  return (
    <div className="call-overlay" role="dialog" aria-modal="true">
      {backdrop && <img src={backdrop} alt="" className="call-backdrop" />}
      <div className="call-scrim" />

      <div className="call-content">
        <div className="call-e2e-badge">
          <Lock size={13} />
          {t('call_e2e_protected').toUpperCase()} {callState.protectIp ? '• RELAY' : ''}
        </div>
      </div>

      <div className="call-content">
        <div className={`call-avatar-ring ${isRingingIn || callState.status === 'ringing_outgoing' ? 'ringing' : ''}`}>
          <Avatar name={callState.peerUsername || l('Contact', 'Contatto')} url={callState.peerAvatarUrl} size={148} />
        </div>

        <h1 style={{ margin: '8px 0 0', fontSize: 30, fontWeight: 700 }}>{callState.peerUsername || l('Unknown', 'Sconosciuto')}</h1>
        <div style={{ fontSize: 15, color: 'rgba(255,255,255,0.82)' }}>{statusText}</div>

        {isActive && (
          <>
            <div className="mono" style={{ fontSize: 24, fontWeight: 600 }}>
              {formatDuration(elapsedSec)}
            </div>
            <div className="call-stats-pill">
              {callState.stats.networkQuality === 'DISCONNECTED' ? (
                <WifiOff size={14} color="#FF3B30" />
              ) : (
                <Wifi
                  size={14}
                  color={callState.stats.networkQuality === 'GOOD' ? '#60A5FA' : '#FFECB3'}
                />
              )}
              {callState.stats.isHd && <span className="badge-hd">HD</span>}
              <span className="mono">
                ▼{Math.round(callState.stats.rxKbps)} ▲{Math.round(callState.stats.txKbps)} kbps
              </span>
              {callState.stats.isRelay && (
                <span style={{ fontSize: 10, opacity: 0.8 }}>RELAY</span>
              )}
            </div>
          </>
        )}
      </div>

      <div className="call-content" style={{ gap: 20 }}>
        <div className="flex items-center gap-4">
          <button
            type="button"
            className={`call-ctrl-btn ${callState.isMuted ? 'active' : ''}`}
            onClick={onToggleMute}
            aria-label={callState.isMuted ? l('Unmute', 'Attiva microfono') : l('Mute', 'Muta microfono')}
          >
            {callState.isMuted ? <MicOff size={26} /> : <Mic size={26} />}
          </button>
          <button
            type="button"
            className={`call-ctrl-btn ${callState.isSpeakerOn ? 'active' : ''}`}
            onClick={onToggleSpeaker}
            aria-label={l('Speaker', 'Altoparlante')}
          >
            {callState.isSpeakerOn ? <Volume2 size={26} /> : <VolumeX size={26} />}
          </button>
        </div>

        {outputDevices.length > 1 && onSelectOutput && (
          <select
            className="select"
            value={selectedOutputId}
            onChange={(e) => onSelectOutput(e.target.value)}
            style={{ maxWidth: 260, background: 'rgba(0,0,0,0.55)', color: '#fff', borderColor: 'rgba(255,255,255,0.22)' }}
          >
            {outputDevices.map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label || `${l('Speaker', 'Uscita audio')} ${d.deviceId.slice(0, 6)}`}
              </option>
            ))}
          </select>
        )}

        <div className="flex items-center gap-6">
          <button type="button" className="call-action-fab end" onClick={onEnd} aria-label={l('End call', 'Termina chiamata')}>
            <PhoneOff size={30} />
          </button>
          {isRingingIn && (
            <button type="button" className="call-action-fab answer" onClick={onAnswer} aria-label={l('Answer call', 'Rispondi')}>
              <Phone size={30} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
