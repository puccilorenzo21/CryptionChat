import React, { useState } from 'react';
import { Loader2, Settings, Sparkles } from 'lucide-react';
import type { PollinationsModelId } from '../../types';
import { Modal } from '../common/Modal';

const STYLE_PRESETS = [
  { id: 'preset_cyberpunk', label: 'Cyberpunk', prompt: 'Neon cyberpunk portrait, futuristic city background, vibrant neon glow, hyperrealistic 8k render, octane render' },
  { id: 'preset_landscape', label: 'Landscape', prompt: 'Breathtaking minimalist vector landscape, warm sunset gradient, majestic mountains and pine trees, aesthetic flat design' },
  { id: 'preset_abstract', label: 'Abstract', prompt: 'Vaporwave abstract 3D geometric shapes, dark blue and purple neon gradient, fluid art, octane render' },
  { id: 'preset_space', label: 'Space', prompt: 'Deep space nebula, glowing cosmic dust, distant galaxies, photorealistic, cinematic lighting, 8k wallpaper' },
  { id: 'preset_rainy', label: 'Lofi Rain', prompt: 'Cozy rainy city night view through a wet glass window, blurry neon streetlights, lofi aesthetic, dark chill vibe' },
  { id: 'preset_anime', label: 'Anime', prompt: 'Aesthetic anime art style, japanese city street at dusk, cherry blossoms, Studio Ghibli inspired, vibrant colors' },
  { id: 'preset_3d_avatar', label: '3D Render', prompt: 'Cute 3D Pixar style character avatar, smooth clay lighting, vibrant colors, clean studio background, highly detailed' },
  { id: 'preset_fantasy', label: 'Fantasy', prompt: 'Epic dark fantasy kingdom, glowing magical runes, misty enchanted forest, dramatic cinematic lighting, concept art' },
  { id: 'preset_synthwave', label: '80s Synthwave', prompt: '80s synthwave retro sunset, grid landscape, neon palm trees, chrome reflections, vintage VHS aesthetic' },
  { id: 'preset_dark_gothic', label: 'Gothic', prompt: 'Dark gothic castle under a full moon, dramatic shadows, mysterious fog, dark academia aesthetic, ultra detailed' },
];

const MODELS: Array<{ id: PollinationsModelId; label: string }> = [
  { id: 'flux_free', label: 'Flux (Free)' },
  { id: 'kontext', label: 'Kontext (Pro)' },
  { id: 'gptimage', label: 'GPT Image (Pro)' },
  { id: 'gptimage-large', label: 'GPT Image Large (Pro)' },
  { id: 'zimage', label: 'ZImage (Pro)' },
  { id: 'klein', label: 'Klein (Pro)' },
  { id: 'nova-canvas', label: 'Nova Canvas (Pro)' },
  { id: 'flux', label: 'Flux Pro' },
];

interface AiImageModalProps {
  open: boolean;
  onClose: () => void;
  apiKey: string | null;
  model: PollinationsModelId;
  onUpdateConfig: (apiKey: string | null, model: PollinationsModelId) => void;
  onGenerate: (prompt: string, model: PollinationsModelId, apiKey: string | null) => Promise<{ blob: Blob; url: string }>;
  onApply: (file: File, previewUrl: string) => void;
  applyLabel?: string;
  title?: string;
}

export const AiImageModal: React.FC<AiImageModalProps> = ({
  open,
  onClose,
  apiKey,
  model,
  onUpdateConfig,
  onGenerate,
  onApply,
  applyLabel = 'Use Image',
  title = 'AI Image Generator',
}) => {
  const [prompt, setPrompt] = useState('');
  const [selectedPreset, setSelectedPreset] = useState<string | null>(null);
  const [showKeyConfig, setShowKeyConfig] = useState(false);
  const [keyDraft, setKeyDraft] = useState(apiKey || '');
  const [modelDraft, setModelDraft] = useState<PollinationsModelId>(model);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ blob: Blob; url: string } | null>(null);

  const handleGenerate = async () => {
    const finalPrompt = prompt.trim();
    if (!finalPrompt) return;
    setBusy(true);
    setError(null);
    try {
      const res = await onGenerate(finalPrompt, modelDraft, keyDraft.trim() || null);
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Generation failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={
        <span className="flex items-center gap-2">
          <Sparkles size={18} color="var(--color-primary)" />
          {title}
        </span>
      }
      subtitle="Powered by Pollinations AI"
      size="md"
      headerActions={
        <button
          type="button"
          className={`icon-btn ${showKeyConfig ? 'active' : ''}`}
          onClick={() => setShowKeyConfig((s) => !s)}
          title="API Key & Model"
        >
          <Settings size={18} />
        </button>
      }
    >
      <div className="flex-col gap-3">
        {showKeyConfig && (
          <div className="section-card flex-col gap-2" style={{ marginBottom: 0 }}>
            <div className="field-group">
              <label className="field-label">Model</label>
              <select
                className="select"
                value={modelDraft}
                onChange={(e) => setModelDraft(e.target.value as PollinationsModelId)}
              >
                {MODELS.map((m) => (
                  <option key={m.id} value={m.id}>{m.label}</option>
                ))}
              </select>
            </div>
            <div className="field-group">
              <label className="field-label">Pollinations API Key (optional for Pro models)</label>
              <input
                type="password"
                className="input mono"
                value={keyDraft}
                onChange={(e) => setKeyDraft(e.target.value)}
                placeholder="Leave blank for Free Flux"
              />
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                onUpdateConfig(keyDraft.trim() || null, modelDraft);
                setShowKeyConfig(false);
              }}
            >
              Save AI Settings
            </button>
          </div>
        )}

        <div className="field-group">
          <label className="field-label">Quick Styles</label>
          <div className="flex gap-2" style={{ flexWrap: 'wrap' }}>
            {STYLE_PRESETS.map((p) => (
              <button
                key={p.id}
                type="button"
                className={`chip ${selectedPreset === p.id ? 'active' : ''}`}
                onClick={() => {
                  setSelectedPreset(p.id);
                  setPrompt(p.prompt);
                }}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>

        <div className="field-group">
          <label className="field-label">Prompt</label>
          <textarea
            className="textarea"
            rows={3}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="Describe the image you want to generate..."
          />
        </div>

        <button
          type="button"
          className="btn btn-primary w-full"
          onClick={() => void handleGenerate()}
          disabled={busy || !prompt.trim()}
        >
          {busy ? <Loader2 size={16} className="spin" /> : <Sparkles size={16} />}
          {busy ? 'Generating (5–15s)...' : 'Generate Image'}
        </button>

        {error && <div style={{ color: 'var(--color-error)', fontSize: 12.5 }}>{error}</div>}

        {result && (
          <div className="flex-col gap-2">
            <div style={{ borderRadius: 14, overflow: 'hidden', maxHeight: 340, background: '#000', textAlign: 'center' }}>
              <img src={result.url} alt="Generated AI preview" style={{ maxWidth: '100%', maxHeight: 340, objectFit: 'contain' }} />
            </div>
            <button
              type="button"
              className="btn btn-tonal w-full"
              onClick={() => {
                const file = new File([result.blob], `ai_${Date.now()}.jpg`, { type: result.blob.type || 'image/jpeg' });
                onApply(file, result.url);
                onClose();
              }}
            >
              {applyLabel}
            </button>
          </div>
        )}
      </div>
    </Modal>
  );
};
