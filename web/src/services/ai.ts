/**
 * AI image generation (Pollinations), IT->EN/general translation (MyMemory),
 * and emoji search (emoji.family) routed through Vite/reverse proxies.
 * Aligned with web/docs/SPEC-API.md §5.
 */

import type { AiStylePreset, PollinationsModelId } from '../types/models';

export const POLLINATIONS_FREE_PROXY = '/pollinations-proxy';
export const POLLINATIONS_GEN_PROXY = '/pollinations-gen-proxy';
export const MYMEMORY_PROXY = '/mymemory-proxy';
export const EMOJI_PROXY = '/emoji-proxy';

function isLocalViteProxy(): boolean {
  if (typeof window === 'undefined') return true;
  const host = window.location.hostname;
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

function getPollinationsFreeBase(): string {
  return isLocalViteProxy() ? POLLINATIONS_FREE_PROXY : 'https://image.pollinations.ai';
}

function getPollinationsGenBase(): string {
  return isLocalViteProxy() ? POLLINATIONS_GEN_PROXY : 'https://gen.pollinations.ai';
}

function getMyMemoryBase(): string {
  return isLocalViteProxy() ? MYMEMORY_PROXY : 'https://api.mymemory.translated.net';
}

function getEmojiBase(): string {
  return isLocalViteProxy() ? EMOJI_PROXY : 'https://www.emoji.family';
}

export const AI_PROMPT_ENHANCEMENT_SUFFIX =
  'masterpiece, highly detailed, stunning wallpaper, best quality, 8k resolution, cinematic lighting, vibrant colors';

/** Exact 10 Android style presets from AIDialogHelper.kt:68-79. */
export const AI_STYLE_PRESETS: ReadonlyArray<AiStylePreset> = [
  {
    id: 'preset_cyberpunk',
    labelKey: 'ai_style_cyberpunk',
    prompt:
      'Neon cyberpunk portrait, futuristic city background, vibrant neon glow, hyperrealistic 8k render, octane render',
  },
  {
    id: 'preset_landscape',
    labelKey: 'ai_style_landscape',
    prompt:
      'Breathtaking minimalist vector landscape, warm sunset gradient, majestic mountains and pine trees, aesthetic flat design',
  },
  {
    id: 'preset_abstract',
    labelKey: 'ai_style_abstract',
    prompt:
      'Vaporwave abstract 3D geometric shapes, dark blue and purple neon gradient, fluid art, octane render',
  },
  {
    id: 'preset_space',
    labelKey: 'ai_style_space',
    prompt:
      'Deep space nebula, glowing cosmic dust, distant galaxies, photorealistic, cinematic lighting, 8k wallpaper',
  },
  {
    id: 'preset_rainy',
    labelKey: 'ai_style_lofi_rain',
    prompt:
      'Cozy rainy city night view through a wet glass window, blurry neon streetlights, lofi aesthetic, dark chill vibe',
  },
  {
    id: 'preset_anime',
    labelKey: 'ai_style_anime',
    prompt:
      'Aesthetic anime art style, japanese city street at dusk, cherry blossoms, Studio Ghibli inspired, vibrant colors',
  },
  {
    id: 'preset_3d_avatar',
    labelKey: 'ai_style_3d_render',
    prompt:
      'Cute 3D Pixar style character avatar, smooth clay lighting, vibrant colors, clean studio background, highly detailed',
  },
  {
    id: 'preset_fantasy',
    labelKey: 'ai_style_fantasy',
    prompt:
      'Epic dark fantasy kingdom, glowing magical runes, misty enchanted forest, dramatic cinematic lighting, concept art',
  },
  {
    id: 'preset_synthwave',
    labelKey: 'ai_style_synthwave',
    prompt:
      '80s synthwave retro sunset, grid landscape, neon palm trees, chrome reflections, vintage VHS aesthetic',
  },
  {
    id: 'preset_dark_gothic',
    labelKey: 'ai_style_gothic',
    prompt:
      'Dark gothic castle under a full moon, dramatic shadows, mysterious fog, dark academia aesthetic, ultra detailed',
  },
];

export const POLLINATIONS_MODELS: ReadonlyArray<{
  id: PollinationsModelId;
  labelKey: string;
  requiresKey: boolean;
}> = [
  { id: 'flux_free', labelKey: 'ai_model_flux_free', requiresKey: false },
  { id: 'kontext', labelKey: 'ai_model_kontext', requiresKey: true },
  { id: 'gptimage', labelKey: 'ai_model_gptimage', requiresKey: true },
  { id: 'gptimage-large', labelKey: 'ai_model_gptimage_large', requiresKey: true },
  { id: 'zimage', labelKey: 'ai_model_zimage', requiresKey: true },
  { id: 'klein', labelKey: 'ai_model_klein', requiresKey: true },
  { id: 'nova-canvas', labelKey: 'ai_model_nova_canvas', requiresKey: true },
  { id: 'flux', labelKey: 'ai_model_flux_pro', requiresKey: true },
];

export interface AiImageGenerationOptions {
  prompt: string;
  model?: PollinationsModelId;
  apiKey?: string | null;
  width?: number;
  height?: number;
  seed?: number;
  translateFromItalian?: boolean;
  enhancePrompt?: boolean;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface AiImageGenerationResult {
  blob: Blob;
  url: string;
  seed: number;
  model: PollinationsModelId;
  usedPrompt: string;
}

export interface PollinationsAccountInfo {
  name: string | null;
  imageUrl: string | null;
  totalBalance: number | null;
  allowanceBalance: number | null;
  paidBalance: number | null;
  usageCount: number;
  totalCostUsd: number;
}

export interface EmojiItem {
  emoji: string;
  annotation?: string;
  group?: string;
  subgroup?: string;
  tags?: string[];
}

export const FALLBACK_FLAG_EMOJIS: ReadonlyArray<EmojiItem> = [
  { emoji: '🇮🇹', annotation: 'Italy', group: 'flags' },
  { emoji: '🇺🇸', annotation: 'United States', group: 'flags' },
  { emoji: '🇬🇧', annotation: 'United Kingdom', group: 'flags' },
  { emoji: '🇫🇷', annotation: 'France', group: 'flags' },
  { emoji: '🇩🇪', annotation: 'Germany', group: 'flags' },
  { emoji: '🇪🇸', annotation: 'Spain', group: 'flags' },
  { emoji: '🇯🇵', annotation: 'Japan', group: 'flags' },
  { emoji: '🇧🇷', annotation: 'Brazil', group: 'flags' },
  { emoji: '🇨🇦', annotation: 'Canada', group: 'flags' },
  { emoji: '🇨🇭', annotation: 'Switzerland', group: 'flags' },
];

function randomSeed(): number {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return 100_000_000 + (buf[0] % 900_000_000);
}

/** Builds the proxied Pollinations image generation URL matching AIImageHelper.kt. */
export function buildPollinationsImageUrl(params: {
  prompt: string;
  model?: PollinationsModelId;
  apiKey?: string | null;
  width?: number;
  height?: number;
  seed?: number;
  enhancePrompt?: boolean;
}): { url: string; seed: number; effectiveModel: PollinationsModelId; fullPrompt: string } {
  const model: PollinationsModelId = params.model ?? 'flux_free';
  const apiKey = params.apiKey?.trim() ?? '';
  const useFree = model === 'flux_free' || apiKey.length === 0;
  const effectiveModel: PollinationsModelId = useFree ? 'flux_free' : model;

  const fullPrompt =
    params.enhancePrompt === false
      ? params.prompt.trim()
      : `${params.prompt.trim()}, ${AI_PROMPT_ENHANCEMENT_SUFFIX}`;

  // Matches Java URLEncoder + .replace("+", "%20")
  const encodedPrompt = encodeURIComponent(fullPrompt);
  const seed = params.seed ?? randomSeed();

  if (useFree) {
    const width = params.width ?? 1080;
    const height = params.height ?? 1920;
    const url = `${getPollinationsFreeBase()}/prompt/${encodedPrompt}?width=${width}&height=${height}&nologo=true&seed=${seed}&model=flux`;
    return { url, seed, effectiveModel, fullPrompt };
  }

  const width = params.width ?? 1024;
  const height = params.height ?? 1024;
  // Pass API key via Authorization: Bearer header in generateAiImage() — never leak keys in query URLs.
  const url = `${getPollinationsGenBase()}/image/${encodedPrompt}?model=${encodeURIComponent(model)}&width=${width}&height=${height}&seed=${seed}`;
  return { url, seed, effectiveModel, fullPrompt };
}

/** Builds the proxied MyMemory translation URL (normalizes `'auto'` to `'autodetect'`). */
export function buildMyMemoryTranslateUrl(
  text: string,
  fromLang: string,
  toLang: string,
): string {
  const encoded = encodeURIComponent(text);
  const normalizedFrom = fromLang.trim().toLowerCase() === 'auto' ? 'autodetect' : fromLang.trim();
  const normalizedTo = toLang.trim();
  return `${getMyMemoryBase()}/get?q=${encoded}&langpair=${encodeURIComponent(`${normalizedFrom}|${normalizedTo}`)}`;
}

/** Builds the proxied emoji.family search URL. */
export function buildEmojiSearchUrl(params: {
  query?: string;
  group?: string;
  includeVariations?: boolean;
}): string {
  const qs = new URLSearchParams();
  if (params.group) qs.set('group', params.group);
  if (params.query) qs.set('search', params.query);
  const shouldIncludeVariations =
    params.includeVariations ??
    (!params.group || params.group === 'smileys-emotion' || params.group === 'people-body');
  if (shouldIncludeVariations) {
    qs.set('includeVariations', 'true');
  }
  const queryString = qs.toString();
  return `${getEmojiBase()}/api/emojis${queryString ? `?${queryString}` : ''}`;
}

/** Translates text via MyMemory proxy; returns original text if network/parse fails. */
export async function translateText(
  text: string,
  fromLang = 'it',
  toLang = 'en',
  options?: { signal?: AbortSignal; fetchImpl?: typeof fetch; fallbackToOriginal?: boolean },
): Promise<string> {
  const trimmed = text.trim();
  if (!trimmed) return text;
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const fallback = options?.fallbackToOriginal ?? true;
  const url = buildMyMemoryTranslateUrl(trimmed, fromLang, toLang);
  try {
    const res = await fetchImpl(url, { method: 'GET', signal: options?.signal });
    if (!res.ok) {
      if (fallback) return text;
      throw new Error(`Translation failed (HTTP ${res.status})`);
    }
    const json = (await res.json()) as {
      responseStatus?: number;
      responseDetails?: string;
      responseData?: { translatedText?: string };
    };
    if (typeof json.responseStatus === 'number' && json.responseStatus !== 200) {
      if (fallback) return text;
      throw new Error(json.responseDetails || `Translation failed (status ${json.responseStatus})`);
    }
    const translated = json.responseData?.translatedText;
    if (typeof translated === 'string' && translated.trim().length > 0) {
      return translated;
    }
    return fallback ? text : '';
  } catch (err) {
    if (fallback) return text;
    throw err;
  }
}

/** Generates an image via Pollinations proxy (free Flux or PRO models with API key). */
export async function generateAiImage(
  options: AiImageGenerationOptions,
): Promise<AiImageGenerationResult> {
  const rawPrompt = options.prompt.trim();
  if (!rawPrompt) {
    throw new Error('Prompt is required.');
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const translatedPrompt = options.translateFromItalian
    ? await translateText(rawPrompt, 'it', 'en', {
        signal: options.signal,
        fetchImpl,
        fallbackToOriginal: true,
      })
    : rawPrompt;

  const built = buildPollinationsImageUrl({
    prompt: translatedPrompt,
    model: options.model,
    apiKey: options.apiKey,
    width: options.width,
    height: options.height,
    seed: options.seed,
    enhancePrompt: options.enhancePrompt,
  });

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 60_000);
  const onAbort = () => controller.abort();
  options.signal?.addEventListener('abort', onAbort, { once: true });

  const cleanApiKey = options.apiKey?.trim() ?? '';
  const headers: Record<string, string> = {
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    Pragma: 'no-cache',
  };
  if (built.effectiveModel !== 'flux_free' && cleanApiKey.length > 0) {
    headers.Authorization = `Bearer ${cleanApiKey}`;
  }

  try {
    const res = await fetchImpl(built.url, {
      method: 'GET',
      cache: 'no-store',
      headers,
      signal: controller.signal,
    });

    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      let serverMsg = bodyText || `HTTP ${res.status}`;
      try {
        const parsed = JSON.parse(bodyText) as { error?: { message?: string } };
        if (parsed.error?.message) serverMsg = parsed.error.message;
      } catch {
        // Keep raw body text
      }
      if (cleanApiKey.length > 0) {
        serverMsg = serverMsg.split(cleanApiKey).join('[REDACTED]');
      }
      if (res.status === 401) {
        throw new Error('HTTP 401: Invalid or unauthorized Pollinations API key.');
      }
      if (res.status === 402) {
        throw new Error(`HTTP 402: Insufficient credits in Pollinations wallet. ${serverMsg}`);
      }
      throw new Error(`HTTP ${res.status}: ${serverMsg}`);
    }

    const blob = await res.blob();
    if (!blob || blob.size === 0) {
      throw new Error('Empty image response from Pollinations.');
    }

    return {
      blob,
      url: built.url,
      seed: built.seed,
      model: built.effectiveModel,
      usedPrompt: built.fullPrompt,
    };
  } finally {
    clearTimeout(timeoutId);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

/** Verifies a Pollinations PRO API key and fetches account profile, balance & usage. */
export async function fetchPollinationsAccountInfo(
  apiKey: string,
  fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<PollinationsAccountInfo | null> {
  const key = apiKey.trim();
  if (!key) return null;

  const headers = { Authorization: `Bearer ${key}` };
  let name: string | null = null;
  let imageUrl: string | null = null;
  let totalBalance: number | null = null;
  let allowanceBalance: number | null = null;
  let paidBalance: number | null = null;
  let usageCount = 0;
  let totalCostUsd = 0;

  try {
    const profileRes = await fetchImpl(`${getPollinationsGenBase()}/account/profile`, { headers });
    if (profileRes.ok) {
      const json = (await profileRes.json()) as {
        name?: string;
        githubUsername?: string;
        image?: string;
      };
      name = (json.name && json.name.trim()) || (json.githubUsername && json.githubUsername.trim()) || null;
      imageUrl = json.image ?? null;
    }
  } catch {
    // Non-fatal
  }

  try {
    const balanceRes = await fetchImpl(`${getPollinationsGenBase()}/account/balance`, { headers });
    if (balanceRes.ok) {
      const json = (await balanceRes.json()) as {
        allowance?: number;
        pack?: number;
        total?: number;
        balance?: number;
      };
      if (
        typeof json.allowance === 'number' ||
        typeof json.pack === 'number' ||
        typeof json.total === 'number'
      ) {
        allowanceBalance = json.allowance ?? 0;
        paidBalance = json.pack ?? 0;
        totalBalance = json.total ?? -1;
      } else if (typeof json.balance === 'number') {
        totalBalance = json.balance;
      }
    }
  } catch {
    // Non-fatal
  }

  try {
    const usageRes = await fetchImpl(`${getPollinationsGenBase()}/account/key/usage`, { headers });
    if (usageRes.ok) {
      const json = (await usageRes.json()) as { usage?: Array<{ cost_usd?: number }> };
      if (Array.isArray(json.usage)) {
        usageCount = json.usage.length;
        for (const item of json.usage) {
          totalCostUsd += typeof item.cost_usd === 'number' ? item.cost_usd : 0;
        }
      }
    }
  } catch {
    // Non-fatal
  }

  if (name === null && totalBalance === null && usageCount === 0) {
    return null;
  }

  return {
    name,
    imageUrl,
    totalBalance,
    allowanceBalance,
    paidBalance,
    usageCount,
    totalCostUsd,
  };
}

/** Searches emojis via `/emoji-proxy` with built-in flags fallback. */
export async function searchEmojis(
  params: { query?: string; group?: string; includeVariations?: boolean },
  options?: { signal?: AbortSignal; fetchImpl?: typeof fetch },
): Promise<EmojiItem[]> {
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const url = buildEmojiSearchUrl(params);
  try {
    const res = await fetchImpl(url, { method: 'GET', signal: options?.signal });
    if (!res.ok) {
      return params.group === 'flags' ? [...FALLBACK_FLAG_EMOJIS] : [];
    }
    const json: unknown = await res.json();
    if (!Array.isArray(json)) return [];
    const items: EmojiItem[] = [];
    for (const entry of json) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      if (typeof rec.emoji === 'string' && rec.emoji.length > 0) {
        items.push({
          emoji: rec.emoji,
          annotation: typeof rec.annotation === 'string' ? rec.annotation : undefined,
          group: typeof rec.group === 'string' ? rec.group : undefined,
          subgroup: typeof rec.subgroup === 'string' ? rec.subgroup : undefined,
          tags: Array.isArray(rec.tags)
            ? rec.tags.filter((x): x is string => typeof x === 'string')
            : undefined,
        });
      }
    }
    return items;
  } catch {
    return params.group === 'flags' ? [...FALLBACK_FLAG_EMOJIS] : [];
  }
}
