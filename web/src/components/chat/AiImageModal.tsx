import React, { useState } from 'react';
import { CheckCircle2, Loader2, Settings, Sparkles } from 'lucide-react';
import type { PollinationsModelId } from '../../types';
import { fetchPollinationsAccountInfo, type PollinationsAccountInfo } from '../../services/ai';
import { Avatar } from '../common/Avatar';
import { Modal } from '../common/Modal';
import { useI18n } from '../common/i18n';

const STYLE_PRESETS = [
  { id: 'preset_cyberpunk', labelEn: 'Cyberpunk', labelIt: 'Cyberpunk', prompt: 'Neon cyberpunk portrait, futuristic city background, vibrant neon glow, hyperrealistic 8k render, octane render' },
  { id: 'preset_landscape', labelEn: 'Landscape', labelIt: 'Paesaggio', prompt: 'Breathtaking minimalist vector landscape, warm sunset gradient, majestic mountains and pine trees, aesthetic flat design' },
  { id: 'preset_abstract', labelEn: 'Abstract', labelIt: 'Astratto', prompt: 'Vaporwave abstract 3D geometric shapes, dark blue and purple neon gradient, fluid art, octane render' },
  { id: 'preset_space', labelEn: 'Space', labelIt: 'Spazio', prompt: 'Deep space nebula, glowing cosmic dust, distant galaxies, photorealistic, cinematic lighting, 8k wallpaper' },
  { id: 'preset_rainy', labelEn: 'Lofi Rain', labelIt: 'Pioggia Lofi', prompt: 'Cozy rainy city night view through a wet glass window, blurry neon streetlights, lofi aesthetic, dark chill vibe' },
  { id: 'preset_anime', labelEn: 'Anime', labelIt: 'Anime', prompt: 'Aesthetic anime art style, japanese city street at dusk, cherry blossoms, Studio Ghibli inspired, vibrant colors' },
  { id: 'preset_3d_avatar', labelEn: '3D Render', labelIt: 'Render 3D', prompt: 'Cute 3D Pixar style character avatar, smooth clay lighting, vibrant colors, clean studio background, highly detailed' },
  { id: 'preset_fantasy', labelEn: 'Fantasy', labelIt: 'Fantasy', prompt: 'Epic dark fantasy kingdom, glowing magical runes, misty enchanted forest, dramatic cinematic lighting, concept art' },
  { id: 'preset_synthwave', labelEn: '80s Synthwave', labelIt: 'Synthwave 80s', prompt: '80s synthwave retro sunset, grid landscape, neon palm trees, chrome reflections, vintage VHS aesthetic' },
  { id: 'preset_dark_gothic', labelEn: 'Gothic', labelIt: 'Gotico', prompt: 'Dark gothic castle under a full moon, dramatic shadows, mysterious fog, dark academia aesthetic, ultra detailed' },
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
  applyLabel,
  title,
}) => {
  const { it, l } = useI18n();
  const [prompt, setPrompt] = useState('');
  const [selectedPreset, setSelectedPreset] = useState<string | null>(null);
  const [showKeyConfig, setShowKeyConfig] = useState(false);
  const [keyDraft, setKeyDraft] = useState(apiKey || '');
  const [modelDraft, setModelDraft] = useState<PollinationsModelId>(model);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ blob: Blob; url: string } | null>(null);
  const [verifyingKey, setVerifyingKey] = useState(false);
  const [accountInfo, setAccountInfo] = useState<PollinationsAccountInfo | null>(null);
  const [verifyError, setVerifyError] = useState<string | null>(null);

  const handleGenerate = async () => {
    const finalPrompt = prompt.trim();
    if (!finalPrompt) return;
    setBusy(true);
    setError(null);
    try {
      const res = await onGenerate(finalPrompt, modelDraft, keyDraft.trim() || null);
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : l('Generation failed', 'Generazione fallita'));
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyKey = async () => {
    const key = keyDraft.trim();
    if (!key) return;
    setVerifyingKey(true);
    setVerifyError(null);
    setAccountInfo(null);
    try {
      const info = await fetchPollinationsAccountInfo(key);
      if (info) setAccountInfo(info);
      else setVerifyError(l('Key invalid or account info unavailable.', 'Chiave non valida o dati account non disponibili.'));
    } catch {
      setVerifyError(l('Failed to verify Pollinations API key.', 'Verifica chiave Pollinations fallita.'));
    } finally {
      setVerifyingKey(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={
        <span className="flex items-center gap-2">
          <Sparkles size={18} color="var(--color-primary)" />
          {title ?? l('AI Image Generator', 'Generatore Immagini AI')}
        </span>
      }
      subtitle="Powered by Pollinations AI"
      size="md"
      headerActions={
        <button
          type="button"
          className={`icon-btn ${showKeyConfig ? 'active' : ''}`}
          onClick={() => setShowKeyConfig((s) => !s)}
          title={l('API Key & Model', 'Chiave API e Modello')}
        >
          <Settings size={18} />
        </button>
      }
    >
      <div className="flex-col gap-3">
        {showKeyConfig && (
          <div className="section-card flex-col gap-2" style={{ marginBottom: 0 }}>
            <div className="field-group">
              <label className="field-label">{l('Model', 'Modello')}</label>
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
              <label className="field-label">
                {l('Pollinations API Key (optional for Pro models)', 'Chiave API Pollinations (opzionale per modelli Pro)')}
              </label>
              <div className="flex gap-2">
                <input
                  type="password"
                  className="input mono"
                  value={keyDraft}
                  onChange={(e) => {
                    setKeyDraft(e.target.value);
                    setAccountInfo(null);
                    setVerifyError(null);
                  }}
                  placeholder={l('Leave blank for Free Flux', 'Lascia vuoto per Flux Gratis')}
                />
                <button
                  type="button"
                  className="btn btn-tonal btn-sm"
                  disabled={!keyDraft.trim() || verifyingKey}
                  onClick={() => void handleVerifyKey()}
                  style={{ flexShrink: 0 }}
                >
                  {verifyingKey ? <Loader2 size={14} className="spin" /> : <CheckCircle2 size={14} />}
                  {l('Verify key', 'Verifica chiave')}
                </button>
              </div>
            </div>

            {verifyError && (
              <div style={{ color: 'var(--color-error)', fontSize: 12 }}>{verifyError}</div>
            )}

            {accountInfo && (
              <div className="flex items-center gap-3" style={{ padding: '8px 10px', borderRadius: 12, background: 'var(--color-surface-high)' }}>
                <Avatar name={accountInfo.name || 'Pollinations'} url={accountInfo.imageUrl} size={40} />
                <div style={{ flex: 1, minWidth: 0, fontSize: 12 }}>
                  <div className="truncate" style={{ fontWeight: 700 }}>
                    {accountInfo.name || l('Verified Account', 'Account verificato')}
                  </div>
                  <div style={{ color: 'var(--color-on-surface-variant)' }}>
                    {accountInfo.totalBalance !== null && accountInfo.totalBalance >= 0
                      ? `${l('Pollen balance', 'Saldo Pollen')}: ${accountInfo.totalBalance.toFixed(2)}`
                      : accountInfo.allowanceBalance !== null || accountInfo.paidBalance !== null
                        ? `${l('Quest', 'Quest')}: ${(accountInfo.allowanceBalance ?? 0).toFixed(2)} · ${l('Paid', 'Acquistati')}: ${(accountInfo.paidBalance ?? 0).toFixed(2)}`
                        : l('Connected', 'Connesso')}
                  </div>
                  <div className="mono" style={{ fontSize: 11, opacity: 0.8 }}>
                    {l('Usage', 'Uso')}: {accountInfo.usageCount} req · ${accountInfo.totalCostUsd.toFixed(4)}
                  </div>
                </div>
              </div>
            )}

            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                onUpdateConfig(keyDraft.trim() || null, modelDraft);
                setShowKeyConfig(false);
              }}
            >
              {l('Save AI Settings', 'Salva impostazioni AI')}
            </button>
          </div>
        )}

        <div className="field-group">
          <label className="field-label">{l('Quick Styles', 'Stili rapidi')}</label>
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
                {it ? p.labelIt : p.labelEn}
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
            placeholder={l('Describe the image you want to generate...', 'Descrivi l’immagine che vuoi generare...')}
          />
        </div>

        <button
          type="button"
          className="btn btn-primary w-full"
          onClick={() => void handleGenerate()}
          disabled={busy || !prompt.trim()}
        >
          {busy ? <Loader2 size={16} className="spin" /> : <Sparkles size={16} />}
          {busy ? l('Generating (5–15s)...', 'Generazione (5–15s)...') : l('Generate Image', 'Genera Immagine')}
        </button>

        {error && <div style={{ color: 'var(--color-error)', fontSize: 12.5 }}>{error}</div>}

        {result && (
          <div className="flex-col gap-2">
            <div style={{ borderRadius: 14, overflow: 'hidden', maxHeight: 340, background: '#000', textAlign: 'center' }}>
              <img src={result.url} alt={l('Generated AI preview', 'Anteprima AI generata')} style={{ maxWidth: '100%', maxHeight: 340, objectFit: 'contain' }} />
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
              {applyLabel ?? l('Use Image', 'Usa Immagine')}
            </button>
          </div>
        )}
      </div>
    </Modal>
  );
};
