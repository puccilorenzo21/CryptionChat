import React from 'react';
import { Users } from 'lucide-react';
import { getInitials, resolveMediaUrl } from './format';

interface AvatarProps {
  name: string;
  url?: string | null;
  size?: number;
  isGroup?: boolean;
  isOnline?: boolean;
  uploadProgress?: number | null;
  onClick?: () => void;
  className?: string;
}

export const Avatar: React.FC<AvatarProps> = ({
  name,
  url,
  size = 44,
  isGroup = false,
  isOnline = false,
  uploadProgress = null,
  onClick,
  className = '',
}) => {
  const resolved = resolveMediaUrl(url);
  const [imgFailed, setImgFailed] = React.useState(false);

  React.useEffect(() => {
    setImgFailed(false);
  }, [resolved]);

  const ringSize = size + 10;
  const stroke = 3;
  const r = (ringSize - stroke) / 2;
  const circ = 2 * Math.PI * r;
  const dashOffset = uploadProgress !== null ? circ * (1 - Math.max(0, Math.min(100, uploadProgress)) / 100) : circ;

  const avatarEl = (
    <div
      className={`avatar ${className}`}
      style={{ width: size, height: size, fontSize: Math.max(12, Math.round(size * 0.36)) }}
    >
      {resolved && !imgFailed ? (
        <img
          src={resolved}
          alt={name}
          style={{ width: '100%', height: '100%', objectFit: 'cover' }}
          onError={() => setImgFailed(true)}
        />
      ) : isGroup ? (
        <Users size={Math.round(size * 0.48)} />
      ) : (
        <span>{getInitials(name)}</span>
      )}
    </div>
  );

  const inner = (
    <div className="avatar-wrap" style={{ width: size, height: size }}>
      {uploadProgress !== null && (
        <svg className="avatar-ring" width={ringSize} height={ringSize} style={{ inset: -5 }}>
          <circle
            cx={ringSize / 2}
            cy={ringSize / 2}
            r={r}
            fill="none"
            stroke="var(--color-outline-variant)"
            strokeWidth={stroke}
          />
          <circle
            cx={ringSize / 2}
            cy={ringSize / 2}
            r={r}
            fill="none"
            stroke="var(--color-primary)"
            strokeWidth={stroke}
            strokeDasharray={circ}
            strokeDashoffset={dashOffset}
            strokeLinecap="round"
            transform={`rotate(-90 ${ringSize / 2} ${ringSize / 2})`}
          />
        </svg>
      )}
      {avatarEl}
      {isOnline && (
        <span
          className="avatar-online-dot"
          style={{ width: Math.max(10, Math.round(size * 0.27)), height: Math.max(10, Math.round(size * 0.27)) }}
          aria-label="Online"
        />
      )}
    </div>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onClick();
        }}
        title={name}
        style={{ display: 'inline-flex', borderRadius: '50%' }}
      >
        {inner}
      </button>
    );
  }
  return inner;
};
