import React, { useEffect, useRef, useState } from 'react';
import { Crop, Pen, Send, Type, Undo2, X } from 'lucide-react';

interface ImageEditorModalProps {
  open: boolean;
  file: File | null;
  onClose: () => void;
  onSend: (editedFile: File, caption: string) => void;
}

const PRESET_COLORS = [
  '#FFFFFF',
  '#000000',
  '#FF0000',
  '#FF4081',
  '#9C27B0',
  '#0000FF',
  '#00FFFF',
  '#00FF00',
  '#FFFF00',
  '#FF9800',
];

export const ImageEditorModal: React.FC<ImageEditorModalProps> = ({ open, file, onClose, onSend }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [tool, setTool] = useState<'none' | 'pen' | 'text' | 'crop'>('none');
  const [color, setColor] = useState('#FFFFFF');
  const [brushSize, setBrushSize] = useState(14);
  const [caption, setCaption] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [textDraft, setTextDraft] = useState('');
  const drawingRef = useRef(false);
  const cropStartRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (!open || !file) return;
    setCaption('');
    setTool('none');
    setHistory([]);
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const maxDim = 1440;
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      const ctx = canvas.getContext('2d');
      ctx?.drawImage(img, 0, 0, canvas.width, canvas.height);
      setHistory([canvas.toDataURL('image/jpeg', 0.92)]);
      URL.revokeObjectURL(url);
    };
    img.src = url;
  }, [open, file]);

  if (!open || !file) return null;

  const getCoords = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * canvas.width,
      y: ((e.clientY - rect.top) / rect.height) * canvas.height,
    };
  };

  const pushHistory = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    setHistory((prev) => [...prev.slice(-12), canvas.toDataURL('image/jpeg', 0.92)]);
  };

  const handleUndo = () => {
    if (history.length <= 1) return;
    const next = history.slice(0, -1);
    const prevUrl = next[next.length - 1];
    const img = new Image();
    img.onload = () => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      canvas.width = img.width;
      canvas.height = img.height;
      canvas.getContext('2d')?.drawImage(img, 0, 0);
      setHistory(next);
    };
    img.src = prevUrl;
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const pt = getCoords(e);

    if (tool === 'pen') {
      drawingRef.current = true;
      ctx.strokeStyle = color;
      ctx.lineWidth = brushSize;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(pt.x, pt.y);
      canvas.setPointerCapture(e.pointerId);
    } else if (tool === 'text') {
      const txt = textDraft.trim() || window.prompt('Enter text overlay:')?.trim() || '';
      if (txt) {
        ctx.font = `bold ${Math.max(24, brushSize * 2.4)}px sans-serif`;
        ctx.fillStyle = color;
        ctx.strokeStyle = 'rgba(0,0,0,0.6)';
        ctx.lineWidth = 3;
        ctx.strokeText(txt, pt.x, pt.y);
        ctx.fillText(txt, pt.x, pt.y);
        setTextDraft('');
        pushHistory();
      }
    } else if (tool === 'crop') {
      cropStartRef.current = pt;
      canvas.setPointerCapture(e.pointerId);
    }
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current || tool !== 'pen') return;
    const ctx = canvasRef.current?.getContext('2d');
    if (!ctx) return;
    const pt = getCoords(e);
    ctx.lineTo(pt.x, pt.y);
    ctx.stroke();
  };

  const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (drawingRef.current && tool === 'pen') {
      drawingRef.current = false;
      pushHistory();
    } else if (tool === 'crop' && cropStartRef.current) {
      const start = cropStartRef.current;
      const end = getCoords(e);
      cropStartRef.current = null;
      const x = Math.max(0, Math.min(start.x, end.x));
      const y = Math.max(0, Math.min(start.y, end.y));
      const w = Math.abs(end.x - start.x);
      const h = Math.abs(end.y - start.y);
      if (w > 40 && h > 40) {
        const tmp = document.createElement('canvas');
        tmp.width = w;
        tmp.height = h;
        tmp.getContext('2d')?.drawImage(canvas, x, y, w, h, 0, 0, w, h);
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d')?.drawImage(tmp, 0, 0);
        pushHistory();
      }
    }
  };

  const handleSend = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.toBlob(
      (blob) => {
        if (!blob) return;
        const outFile = new File([blob], file.name.replace(/\.[^.]+$/, '.jpg'), { type: 'image/jpeg' });
        onSend(outFile, caption.trim());
        onClose();
      },
      'image/jpeg',
      0.88,
    );
  };

  return (
    <div className="viewer-overlay" role="dialog" aria-modal="true">
      <div
        className="flex items-center justify-between"
        style={{ padding: '12px 16px', background: 'rgba(0,0,0,0.65)' }}
      >
        <button type="button" className="icon-btn" onClick={onClose} style={{ color: '#fff' }}>
          <X size={22} />
        </button>
        <div className="flex items-center gap-2">
          <button
            type="button"
            className={`icon-btn ${tool === 'crop' ? 'active' : ''}`}
            onClick={() => setTool((t) => (t === 'crop' ? 'none' : 'crop'))}
            title="Crop (drag region)"
            style={{ color: tool === 'crop' ? undefined : '#fff' }}
          >
            <Crop size={19} />
          </button>
          <button
            type="button"
            className={`icon-btn ${tool === 'text' ? 'active' : ''}`}
            onClick={() => setTool((t) => (t === 'text' ? 'none' : 'text'))}
            title="Text overlay"
            style={{ color: tool === 'text' ? undefined : '#fff' }}
          >
            <Type size={19} />
          </button>
          <button
            type="button"
            className={`icon-btn ${tool === 'pen' ? 'active' : ''}`}
            onClick={() => setTool((t) => (t === 'pen' ? 'none' : 'pen'))}
            title="Brush"
            style={{ color: tool === 'pen' ? undefined : '#fff' }}
          >
            <Pen size={19} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={handleUndo}
            disabled={history.length <= 1}
            title="Undo"
            style={{ color: '#fff' }}
          >
            <Undo2 size={19} />
          </button>
        </div>
      </div>

      <div className="flex items-center justify-center" style={{ flex: 1, minHeight: 0, padding: 12 }}>
        <canvas
          ref={canvasRef}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          style={{
            maxWidth: '100%',
            maxHeight: '100%',
            objectFit: 'contain',
            borderRadius: 10,
            cursor: tool === 'pen' ? 'crosshair' : tool === 'crop' ? 'cell' : tool === 'text' ? 'text' : 'default',
            touchAction: 'none',
          }}
        />
      </div>

      <div style={{ background: 'rgba(0,0,0,0.75)', padding: '10px 16px 16px', display: 'flex', flexDirection: 'column', gap: 10 }}>
        {(tool === 'pen' || tool === 'text') && (
          <div className="flex-col gap-2">
            <div className="flex items-center gap-2" style={{ flexWrap: 'wrap' }}>
              {PRESET_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setColor(c)}
                  style={{
                    width: 24,
                    height: 24,
                    borderRadius: '50%',
                    background: c,
                    border: color === c ? '2px solid #AEC6FF' : '1px solid rgba(255,255,255,0.4)',
                  }}
                />
              ))}
              <input
                type="color"
                value={color}
                onChange={(e) => setColor(e.target.value)}
                title="Custom color"
                style={{ width: 28, height: 24, border: 'none', background: 'transparent', cursor: 'pointer' }}
              />
              <input
                type="range"
                min={5}
                max={80}
                value={brushSize}
                onChange={(e) => setBrushSize(Number(e.target.value))}
                style={{ width: 110, marginLeft: 'auto' }}
              />
              <span className="mono" style={{ fontSize: 11, width: 32 }}>{brushSize}px</span>
            </div>
            {tool === 'text' && (
              <input
                type="text"
                className="input"
                placeholder="Type text then tap on image..."
                value={textDraft}
                onChange={(e) => setTextDraft(e.target.value)}
                style={{ background: '#1A1D24', color: '#fff', borderColor: '#343841' }}
              />
            )}
          </div>
        )}
        <div className="flex items-center gap-2">
          <input
            type="text"
            className="input"
            placeholder="Add a caption..."
            value={caption}
            onChange={(e) => setCaption(e.target.value)}
            style={{ borderRadius: 999, background: '#1A1D24', color: '#fff', borderColor: '#343841' }}
          />
          <button
            type="button"
            className="composer-fab"
            onClick={handleSend}
            aria-label="Send image"
          >
            <Send size={20} />
          </button>
        </div>
      </div>
    </div>
  );
};
