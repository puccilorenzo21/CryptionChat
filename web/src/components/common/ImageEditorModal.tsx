import React, { useEffect, useRef, useState } from 'react';
import {
  Crop,
  Eraser,
  Move,
  Pen,
  Send,
  Type,
  Undo2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { useI18n } from './i18n';

interface ImageEditorModalProps {
  open: boolean;
  file: File | null;
  onClose: () => void;
  onSend: (editedFile: File, caption: string) => void;
}

type EditorTool = 'pan' | 'pen' | 'eraser' | 'text' | 'crop';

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

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return { r: 255, g: 255, b: 255 };
  return {
    r: parseInt(clean.slice(0, 2), 16) || 0,
    g: parseInt(clean.slice(2, 4), 16) || 0,
    b: parseInt(clean.slice(4, 6), 16) || 0,
  };
}

function rgbToHex(r: number, g: number, b: number): string {
  const h = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`;
}

export const ImageEditorModal: React.FC<ImageEditorModalProps> = ({ open, file, onClose, onSend }) => {
  const { l } = useI18n();
  const baseCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const [tool, setTool] = useState<EditorTool>('pan');
  const [color, setColor] = useState('#FFFFFF');
  const [showRgb, setShowRgb] = useState(false);
  const [brushSize, setBrushSize] = useState(14);
  const [caption, setCaption] = useState('');
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [size, setSize] = useState({ w: 0, h: 0 });

  // History stores both base (for crop) and draw overlay (for eraser-safe strokes/text)
  const [history, setHistory] = useState<Array<{ base: string; overlay: string }>>([]);
  const [textModal, setTextModal] = useState<{ x: number; y: number; value: string } | null>(null);
  const [cropRect, setCropRect] = useState<{ x: number; y: number; w: number; h: number } | null>(null);

  const drawingRef = useRef(false);
  const panStartRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const cropStartRef = useRef<{ x: number; y: number } | null>(null);

  const rgb = hexToRgb(color);

  useEffect(() => {
    if (!open || !file) return;
    setCaption('');
    setTool('pan');
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setHistory([]);
    setTextModal(null);
    setCropRect(null);
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const base = baseCanvasRef.current;
      const overlay = drawCanvasRef.current;
      if (!base || !overlay) return;
      const maxDim = 1440;
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      const w = Math.round(img.width * scale);
      const h = Math.round(img.height * scale);
      base.width = w;
      base.height = h;
      overlay.width = w;
      overlay.height = h;
      setSize({ w, h });
      base.getContext('2d')?.drawImage(img, 0, 0, w, h);
      overlay.getContext('2d')?.clearRect(0, 0, w, h);
      setHistory([{ base: base.toDataURL('image/jpeg', 0.92), overlay: overlay.toDataURL('image/png') }]);
      URL.revokeObjectURL(url);
    };
    img.src = url;
  }, [open, file]);

  if (!open || !file) return null;

  const getCoords = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = drawCanvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * canvas.width,
      y: ((e.clientY - rect.top) / rect.height) * canvas.height,
    };
  };

  const pushHistory = () => {
    const base = baseCanvasRef.current;
    const overlay = drawCanvasRef.current;
    if (!base || !overlay) return;
    setHistory((prev) => [
      ...prev.slice(-12),
      { base: base.toDataURL('image/jpeg', 0.92), overlay: overlay.toDataURL('image/png') },
    ]);
  };

  const handleUndo = () => {
    if (history.length <= 1) return;
    const next = history.slice(0, -1);
    const snap = next[next.length - 1];
    const baseImg = new Image();
    const ovImg = new Image();
    let loaded = 0;
    const commit = () => {
      loaded++;
      if (loaded < 2) return;
      const base = baseCanvasRef.current;
      const overlay = drawCanvasRef.current;
      if (!base || !overlay) return;
      base.width = baseImg.width;
      base.height = baseImg.height;
      overlay.width = baseImg.width;
      overlay.height = baseImg.height;
      setSize({ w: baseImg.width, h: baseImg.height });
      base.getContext('2d')?.drawImage(baseImg, 0, 0);
      const ovCtx = overlay.getContext('2d');
      ovCtx?.clearRect(0, 0, overlay.width, overlay.height);
      ovCtx?.drawImage(ovImg, 0, 0);
      setHistory(next);
    };
    baseImg.onload = commit;
    ovImg.onload = commit;
    baseImg.src = snap.base;
    ovImg.src = snap.overlay;
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const overlay = drawCanvasRef.current;
    const ctx = overlay?.getContext('2d');
    if (!overlay || !ctx) return;

    if (tool === 'pan') {
      panStartRef.current = { x: e.clientX, y: e.clientY, ox: pan.x, oy: pan.y };
      overlay.setPointerCapture(e.pointerId);
      return;
    }

    const pt = getCoords(e);
    if (tool === 'pen' || tool === 'eraser') {
      drawingRef.current = true;
      ctx.globalCompositeOperation = tool === 'eraser' ? 'destination-out' : 'source-over';
      ctx.strokeStyle = tool === 'eraser' ? 'rgba(0,0,0,1)' : color;
      ctx.lineWidth = brushSize;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(pt.x, pt.y);
      ctx.lineTo(pt.x + 0.01, pt.y + 0.01);
      ctx.stroke();
      overlay.setPointerCapture(e.pointerId);
    } else if (tool === 'text') {
      setTextModal({ x: pt.x, y: pt.y, value: '' });
    } else if (tool === 'crop') {
      cropStartRef.current = pt;
      setCropRect({ x: pt.x, y: pt.y, w: 0, h: 0 });
      overlay.setPointerCapture(e.pointerId);
    }
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (tool === 'pan' && panStartRef.current) {
      setPan({
        x: panStartRef.current.ox + (e.clientX - panStartRef.current.x),
        y: panStartRef.current.oy + (e.clientY - panStartRef.current.y),
      });
      return;
    }
    if (drawingRef.current && (tool === 'pen' || tool === 'eraser')) {
      const ctx = drawCanvasRef.current?.getContext('2d');
      if (!ctx) return;
      const pt = getCoords(e);
      ctx.lineTo(pt.x, pt.y);
      ctx.stroke();
    } else if (tool === 'crop' && cropStartRef.current) {
      const start = cropStartRef.current;
      const end = getCoords(e);
      setCropRect({
        x: Math.max(0, Math.min(start.x, end.x)),
        y: Math.max(0, Math.min(start.y, end.y)),
        w: Math.abs(end.x - start.x),
        h: Math.abs(end.y - start.y),
      });
    }
  };

  const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const base = baseCanvasRef.current;
    const overlay = drawCanvasRef.current;
    if (panStartRef.current) {
      panStartRef.current = null;
      return;
    }
    if (!base || !overlay) return;
    if (drawingRef.current && (tool === 'pen' || tool === 'eraser')) {
      drawingRef.current = false;
      const ctx = overlay.getContext('2d');
      if (ctx) ctx.globalCompositeOperation = 'source-over';
      pushHistory();
    } else if (tool === 'crop' && cropStartRef.current) {
      const start = cropStartRef.current;
      const end = getCoords(e);
      cropStartRef.current = null;
      setCropRect(null);
      const x = Math.max(0, Math.min(start.x, end.x));
      const y = Math.max(0, Math.min(start.y, end.y));
      const w = Math.abs(end.x - start.x);
      const h = Math.abs(end.y - start.y);
      if (w > 40 && h > 40) {
        const tmpBase = document.createElement('canvas');
        tmpBase.width = w;
        tmpBase.height = h;
        tmpBase.getContext('2d')?.drawImage(base, x, y, w, h, 0, 0, w, h);

        const tmpOv = document.createElement('canvas');
        tmpOv.width = w;
        tmpOv.height = h;
        tmpOv.getContext('2d')?.drawImage(overlay, x, y, w, h, 0, 0, w, h);

        base.width = w;
        base.height = h;
        overlay.width = w;
        overlay.height = h;
        setSize({ w, h });
        base.getContext('2d')?.drawImage(tmpBase, 0, 0);
        overlay.getContext('2d')?.drawImage(tmpOv, 0, 0);
        setZoom(1);
        setPan({ x: 0, y: 0 });
        pushHistory();
      }
    }
  };

  const applyTextOverlay = () => {
    if (!textModal || !textModal.value.trim()) {
      setTextModal(null);
      return;
    }
    const ctx = drawCanvasRef.current?.getContext('2d');
    if (ctx) {
      ctx.globalCompositeOperation = 'source-over';
      ctx.font = `bold ${Math.max(24, brushSize * 2.4)}px sans-serif`;
      ctx.fillStyle = color;
      ctx.strokeStyle = 'rgba(0,0,0,0.65)';
      ctx.lineWidth = 4;
      ctx.strokeText(textModal.value.trim(), textModal.x, textModal.y);
      ctx.fillText(textModal.value.trim(), textModal.x, textModal.y);
      pushHistory();
    }
    setTextModal(null);
  };

  const handleSend = () => {
    const base = baseCanvasRef.current;
    const overlay = drawCanvasRef.current;
    if (!base || !overlay) return;
    const out = document.createElement('canvas');
    out.width = base.width;
    out.height = base.height;
    const ctx = out.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(base, 0, 0);
    ctx.drawImage(overlay, 0, 0);
    out.toBlob(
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

  const toolBtn = (id: EditorTool, icon: React.ReactNode, label: string) => (
    <button
      type="button"
      className={`icon-btn ${tool === id ? 'active' : ''}`}
      onClick={() => setTool((t) => (t === id ? 'pan' : id))}
      title={label}
      style={{ color: tool === id ? undefined : '#fff' }}
    >
      {icon}
    </button>
  );

  return (
    <div className="viewer-overlay" role="dialog" aria-modal="true">
      <div
        className="flex items-center justify-between gap-2"
        style={{ padding: '10px 14px', background: 'rgba(0,0,0,0.7)', flexWrap: 'wrap' }}
      >
        <button type="button" className="icon-btn" onClick={onClose} style={{ color: '#fff' }} aria-label={l('Close', 'Chiudi')}>
          <X size={22} />
        </button>
        <div className="flex items-center gap-1">
          {toolBtn('pan', <Move size={18} />, l('Pan / Move', 'Sposta'))}
          {toolBtn('crop', <Crop size={18} />, l('Crop (drag)', 'Ritaglia (trascina)'))}
          {toolBtn('text', <Type size={18} />, l('Text overlay', 'Testo sull’immagine'))}
          {toolBtn('pen', <Pen size={18} />, l('Brush', 'Pennello'))}
          {toolBtn('eraser', <Eraser size={18} />, l('Eraser', 'Gomma'))}
          <button
            type="button"
            className="icon-btn"
            onClick={() => setZoom((z) => Math.max(0.5, +(z - 0.25).toFixed(2)))}
            title={l('Zoom out', 'Riduci')}
            style={{ color: '#fff' }}
          >
            <ZoomOut size={18} />
          </button>
          <span className="mono" style={{ fontSize: 11, color: '#fff', minWidth: 38, textAlign: 'center' }}>
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            className="icon-btn"
            onClick={() => setZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)))}
            title={l('Zoom in', 'Ingrandisci')}
            style={{ color: '#fff' }}
          >
            <ZoomIn size={18} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={handleUndo}
            disabled={history.length <= 1}
            title={l('Undo', 'Annulla')}
            style={{ color: '#fff' }}
          >
            <Undo2 size={18} />
          </button>
        </div>
      </div>

      <div
        className="flex items-center justify-center"
        style={{ flex: 1, minHeight: 0, padding: 12, overflow: 'hidden', position: 'relative' }}
        onWheel={(e) => {
          setZoom((z) => Math.max(0.5, Math.min(4, +(z - e.deltaY * 0.0012).toFixed(2))));
        }}
      >
        <div
          style={{
            position: 'relative',
            display: 'inline-flex',
            maxWidth: '100%',
            maxHeight: '100%',
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            transformOrigin: 'center',
          }}
        >
          <canvas
            ref={baseCanvasRef}
            style={{
              maxWidth: '100%',
              maxHeight: 'calc(100vh - 200px)',
              objectFit: 'contain',
              borderRadius: 10,
              display: 'block',
            }}
          />
          <canvas
            ref={drawCanvasRef}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            style={{
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              borderRadius: 10,
              cursor:
                tool === 'pen' || tool === 'eraser'
                  ? 'crosshair'
                  : tool === 'crop'
                    ? 'cell'
                    : tool === 'text'
                      ? 'text'
                      : 'grab',
              touchAction: 'none',
            }}
          />
          {cropRect && size.w > 0 && size.h > 0 && (
            <div
              style={{
                position: 'absolute',
                left: `${(cropRect.x / size.w) * 100}%`,
                top: `${(cropRect.y / size.h) * 100}%`,
                width: `${(cropRect.w / size.w) * 100}%`,
                height: `${(cropRect.h / size.h) * 100}%`,
                border: '2px dashed #AEC6FF',
                background: 'rgba(174,198,255,0.16)',
                pointerEvents: 'none',
              }}
            />
          )}
        </div>

        {/* Inline styled Text Overlay Dialog (replaces window.prompt) */}
        {textModal && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              background: 'rgba(0,0,0,0.55)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 16,
              zIndex: 5,
            }}
          >
            <form
              className="section-card flex-col gap-3"
              style={{ width: '100%', maxWidth: 340, marginBottom: 0 }}
              onSubmit={(e) => {
                e.preventDefault();
                applyTextOverlay();
              }}
            >
              <div className="field-label">{l('Add text overlay', 'Aggiungi testo sull’immagine')}</div>
              <input
                type="text"
                className="input"
                autoFocus
                value={textModal.value}
                onChange={(e) => setTextModal({ ...textModal, value: e.target.value })}
                placeholder={l('Enter text...', 'Scrivi il testo...')}
              />
              <div className="flex justify-between gap-2">
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setTextModal(null)}>
                  {l('Cancel', 'Annulla')}
                </button>
                <button type="submit" className="btn btn-primary btn-sm" disabled={!textModal.value.trim()}>
                  {l('Add', 'Aggiungi')}
                </button>
              </div>
            </form>
          </div>
        )}
      </div>

      <div style={{ background: 'rgba(0,0,0,0.8)', padding: '10px 16px 16px', display: 'flex', flexDirection: 'column', gap: 10 }}>
        {(tool === 'pen' || tool === 'text' || tool === 'eraser') && (
          <div className="flex-col gap-2">
            <div className="flex items-center gap-2" style={{ flexWrap: 'wrap' }}>
              {tool !== 'eraser' && (
                <>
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
                        border: color.toLowerCase() === c.toLowerCase() ? '2px solid #AEC6FF' : '1px solid rgba(255,255,255,0.4)',
                      }}
                    />
                  ))}
                  <input
                    type="color"
                    value={color}
                    onChange={(e) => setColor(e.target.value)}
                    title={l('Custom color', 'Colore personalizzato')}
                    style={{ width: 28, height: 24, border: 'none', background: 'transparent', cursor: 'pointer' }}
                  />
                  <button
                    type="button"
                    className={`chip ${showRgb ? 'active' : ''}`}
                    style={{ padding: '2px 8px', fontSize: 11 }}
                    onClick={() => setShowRgb((v) => !v)}
                  >
                    RGB
                  </button>
                </>
              )}
              <input
                type="range"
                min={4}
                max={80}
                value={brushSize}
                onChange={(e) => setBrushSize(Number(e.target.value))}
                style={{ width: 110, marginLeft: 'auto' }}
              />
              <span className="mono" style={{ fontSize: 11, width: 34, color: '#fff' }}>{brushSize}px</span>
            </div>

            {showRgb && tool !== 'eraser' && (
              <div className="flex items-center gap-3" style={{ color: '#fff', fontSize: 11, flexWrap: 'wrap' }}>
                <label className="flex items-center gap-1">
                  R <input type="range" min={0} max={255} value={rgb.r} onChange={(e) => setColor(rgbToHex(Number(e.target.value), rgb.g, rgb.b))} style={{ width: 70 }} />
                  <span className="mono">{rgb.r}</span>
                </label>
                <label className="flex items-center gap-1">
                  G <input type="range" min={0} max={255} value={rgb.g} onChange={(e) => setColor(rgbToHex(rgb.r, Number(e.target.value), rgb.b))} style={{ width: 70 }} />
                  <span className="mono">{rgb.g}</span>
                </label>
                <label className="flex items-center gap-1">
                  B <input type="range" min={0} max={255} value={rgb.b} onChange={(e) => setColor(rgbToHex(rgb.r, rgb.g, Number(e.target.value)))} style={{ width: 70 }} />
                  <span className="mono">{rgb.b}</span>
                </label>
                <span className="mono" style={{ opacity: 0.8 }}>{color.toUpperCase()}</span>
              </div>
            )}
          </div>
        )}
        <div className="flex items-center gap-2">
          <input
            type="text"
            className="input"
            placeholder={l('Add a caption...', 'Aggiungi una didascalia...')}
            value={caption}
            onChange={(e) => setCaption(e.target.value)}
            style={{ borderRadius: 999, background: '#1A1D24', color: '#fff', borderColor: '#343841' }}
          />
          <button
            type="button"
            className="composer-fab"
            onClick={handleSend}
            aria-label={l('Send image', 'Invia immagine')}
          >
            <Send size={20} />
          </button>
        </div>
      </div>
    </div>
  );
};
