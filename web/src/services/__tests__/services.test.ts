import { describe, expect, it, vi, beforeEach } from 'vitest';
import JSZip from 'jszip';
import {
  EN_STRINGS,
  IT_STRINGS,
  getMissingTranslationKeys,
  t,
  type TranslationKey,
} from '../../i18n/strings';
import {
  AI_STYLE_PRESETS,
  POLLINATIONS_MODELS,
  MeteredcaService,
  TabCamouflageController,
  ThreeTapDetector,
  audioPlayer,
  buildEmojiSearchUrl,
  buildMyMemoryTranslateUrl,
  buildPollinationsImageUrl,
  detectCaptureShortcut,
  evaluateDeadManSwitch,
  exportStickerPackToZip,
  formatDurationMs,
  hashLockPin,
  hashPanicCode,
  importStickerPackFromZip,
  isValidPngBytes,
  isValidWebpBytes,
  matchesHotkey,
  matchesPanicCode,
  matchesPanicPhrase,
  parseIceServersResponse,
  parseRemoteKillSuffix,
  sortStickerPacks,
  sortStickers,
  verifyLockPin,
  voiceTranscriber,
} from '../index';
import type { StickerPack } from '../../types/models';

function makeValidWebp(payloadLen = 140): Uint8Array {
  const bytes = new Uint8Array(Math.max(12, payloadLen));
  bytes[0] = 0x52; // R
  bytes[1] = 0x49; // I
  bytes[2] = 0x46; // F
  bytes[3] = 0x46; // F
  bytes[8] = 0x57; // W
  bytes[9] = 0x45; // E
  bytes[10] = 0x42; // B
  bytes[11] = 0x50; // P
  return bytes;
}

function makeValidPng(): Uint8Array {
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
}

describe('i18n completeness (EN & IT parity)', () => {
  it('has full parity between EN and IT dictionaries with 1000+ keys', () => {
    const enKeys = Object.keys(EN_STRINGS) as TranslationKey[];
    const itKeys = Object.keys(IT_STRINGS) as TranslationKey[];
    expect(enKeys.length).toBeGreaterThan(1000);
    expect(itKeys.length).toBe(enKeys.length);

    const diff = getMissingTranslationKeys();
    expect(diff.missingInIt).toEqual([]);
    expect(diff.missingInEn).toEqual([]);

    for (const key of enKeys) {
      expect(typeof EN_STRINGS[key]).toBe('string');
      expect(typeof IT_STRINGS[key]).toBe('string');
    }
  });

  it('interpolates Android positional and web brace placeholders', () => {
    expect(t('en', 'update_progress_stats', ['12.5', '25.0', 50])).toBe(
      'Downloaded 12.5 MB of 25.0 MB (50%)',
    );
    expect(t('it', 'notification_sound_duration_label', [10])).toBe(
      'Durata suono menzione: 10 secondi',
    );
    expect(t('en', 'web_dead_man_countdown', [7])).toBe('Auto-wipe in 7 days if inactive');
    expect(t('it', 'web_audio_speed_label', [1.5])).toBe('Velocità riproduzione: 1.5x');
    expect(t('en', 'app_name')).toBe('CryptionChat');
    expect(t('it', 'nav_settings')).toBe('Impostazioni');
  });
});

describe('Stickers ZIP import/export & sorting', () => {
  it('validates WebP and PNG magic bytes', () => {
    expect(isValidWebpBytes(makeValidWebp())).toBe(true);
    expect(isValidWebpBytes(new Uint8Array([1, 2, 3, 4]))).toBe(false);
    expect(isValidPngBytes(makeValidPng())).toBe(true);
    expect(isValidPngBytes(makeValidWebp())).toBe(false);
  });

  it('round-trips sticker packs through JSZip and skips invalid files', async () => {
    const webp = makeValidWebp(160);
    const png = makeValidPng();
    const pack: StickerPack = {
      id: 'pack_test',
      name: 'Cyber Cats',
      createdAt: 1700000000000,
      updatedAt: 1700000001000,
      stickers: [
        {
          id: 'stk_1',
          name: 'cat_one.webp',
          mimeType: 'image/webp',
          blobKey: 'blob_1',
          size: webp.byteLength,
          isFavorite: true,
          addedAt: 1000,
          lastUsedAt: null,
        },
        {
          id: 'stk_2',
          name: 'dog_two.png',
          mimeType: 'image/png',
          blobKey: 'blob_2',
          size: png.byteLength,
          isFavorite: false,
          addedAt: 2000,
          lastUsedAt: null,
        },
      ],
    };

    const zipBytes = await exportStickerPackToZip(pack, {
      blob_1: webp,
      blob_2: png,
    });
    expect(zipBytes.byteLength).toBeGreaterThan(0);

    // Inject an invalid file to confirm magic-byte filtering
    const zip = await JSZip.loadAsync(zipBytes);
    zip.file('fake.webp', new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]));
    const modifiedZip = await zip.generateAsync({ type: 'uint8array' });

    const imported = await importStickerPackFromZip(modifiedZip, 'Fallback');
    expect(imported.pack.name).toBe('Cyber Cats');
    expect(imported.entries).toHaveLength(2);
    expect(imported.skippedCount).toBe(1);
    expect(imported.entries[0].item.name).toBe('cat_one.webp');
    expect(imported.entries[0].item.isFavorite).toBe(true);
    expect(imported.entries[1].item.mimeType).toBe('image/png');
  });

  it('sorts packs (name/date/count) and stickers (newest/oldest/az/za)', () => {
    const packs: StickerPack[] = [
      { id: '1', name: 'Zulu', stickers: [], createdAt: 1, updatedAt: 100 },
      {
        id: '2',
        name: 'Alpha',
        stickers: [
          {
            id: 'a',
            name: 'b.webp',
            mimeType: 'image/webp',
            blobKey: 'ba',
            size: 10,
            isFavorite: false,
            addedAt: 20,
            lastUsedAt: null,
          },
          {
            id: 'b',
            name: 'a.webp',
            mimeType: 'image/webp',
            blobKey: 'bb',
            size: 10,
            isFavorite: false,
            addedAt: 10,
            lastUsedAt: null,
          },
        ],
        createdAt: 2,
        updatedAt: 50,
      },
    ];

    expect(sortStickerPacks(packs, 'name').map((p) => p.name)).toEqual(['Alpha', 'Zulu']);
    expect(sortStickerPacks(packs, 'date').map((p) => p.id)).toEqual(['1', '2']);
    expect(sortStickerPacks(packs, 'count').map((p) => p.id)).toEqual(['2', '1']);
    expect(sortStickers(packs[1].stickers, 'newest').map((s) => s.id)).toEqual(['a', 'b']);
    expect(sortStickers(packs[1].stickers, 'oldest').map((s) => s.id)).toEqual(['b', 'a']);
    expect(sortStickers(packs[1].stickers, 'az').map((s) => s.name)).toEqual(['a.webp', 'b.webp']);
    expect(sortStickers(packs[1].stickers, 'za').map((s) => s.name)).toEqual(['b.webp', 'a.webp']);
  });
});

describe('Privacy guards', () => {
  beforeEach(() => {
    document.title = 'CryptionChat Web';
    const existing = document.querySelector('link[rel="icon"]');
    if (existing) existing.remove();
    const icon = document.createElement('link');
    icon.rel = 'icon';
    icon.href = '/favicon.png';
    document.head.appendChild(icon);
  });

  it('hashes and verifies panic codes & phrases with salted PBKDF2-SHA256 (and rejects unprefixed plaintext)', async () => {
    const hash = await hashPanicCode('SecretWipe99');
    expect(hash.startsWith('PBKDF2:')).toBe(true);
    expect(await matchesPanicCode('SecretWipe99', hash)).toBe(true);
    expect(await matchesPanicCode('WrongCode', hash)).toBe(false);
    expect(await matchesPanicPhrase('  SecretWipe99  ', hash)).toBe(true);
    expect(await matchesPanicPhrase('red alert', 'Red Alert')).toBe(false);
  });

  it('parses remote kill suffixes and ignores self-sent messages', () => {
    expect(parseRemoteKillSuffix('KILL123', 'KILL123', 2, 1)).toBe('');
    expect(parseRemoteKillSuffix('kill123 /off', 'KILL123', 2, 1)).toBe('/off');
    expect(parseRemoteKillSuffix('KILL123 /reboot', 'KILL123', 2, 1)).toBe('/reboot');
    expect(parseRemoteKillSuffix('KILL123 /uninstall', 'KILL123', 2, 1)).toBe('/uninstall');
    expect(parseRemoteKillSuffix('KILL123 /invalid', 'KILL123', 2, 1)).toBeNull();
    expect(parseRemoteKillSuffix('KILL123', 'KILL123', 1, 1)).toBeNull();
  });

  it('evaluates Dead Man Switch countdown and expiration', () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const now = 1_700_000_000_000;
    expect(evaluateDeadManSwitch(0, now - 10 * dayMs, now).enabled).toBe(false);

    const active = evaluateDeadManSwitch(7, now - 2 * dayMs, now);
    expect(active.enabled).toBe(true);
    expect(active.expired).toBe(false);
    expect(active.daysRemaining).toBe(5);

    const expired = evaluateDeadManSwitch(3, now - 4 * dayMs, now);
    expect(expired.expired).toBe(true);
    expect(expired.daysRemaining).toBe(0);
  });

  it('handles 3-tap panic detector and hotkey/screenshot detection', () => {
    const detector = new ThreeTapDetector(3, 800);
    expect(detector.registerTap(100)).toBe(false);
    expect(detector.registerTap(300)).toBe(false);
    expect(detector.registerTap(600)).toBe(true);
    expect(detector.registerTap(700)).toBe(false);

    const printEv = new KeyboardEvent('keydown', { key: 'PrintScreen' });
    expect(detectCaptureShortcut(printEv)).toBe('print_screen');

    const macEv = new KeyboardEvent('keydown', { key: '4', metaKey: true, shiftKey: true });
    expect(detectCaptureShortcut(macEv)).toBe('macos_screenshot');

    const devtoolsEv = new KeyboardEvent('keydown', { key: 'I', ctrlKey: true, shiftKey: true });
    expect(detectCaptureShortcut(devtoolsEv)).toBe('devtools');

    const panicEv = new KeyboardEvent('keydown', { key: 'X', ctrlKey: true, shiftKey: true });
    expect(matchesHotkey(panicEv, 'Ctrl+Shift+X')).toBe(true);
  });

  it('switches tab title & favicon in TabCamouflageController and restores cleanly', () => {
    const camo = new TabCamouflageController();
    camo.enable('calculator');
    expect(camo.isActive()).toBe(true);
    expect(document.title).toBe('Calculator');
    expect(document.querySelector('link[rel="icon"]')?.getAttribute('href')).toContain(
      'data:image/svg+xml',
    );

    camo.enable('docs');
    expect(document.title).toBe('Untitled document - Docs');

    camo.disable();
    expect(camo.isActive()).toBe(false);
    expect(document.title).toBe('CryptionChat Web');
    expect(document.querySelector('link[rel="icon"]')?.getAttribute('href')).toBe('/favicon.png');
  });

  it('hashes and verifies local PIN using PBKDF2-SHA256', async () => {
    const hash = await hashLockPin('482910');
    expect(hash.startsWith('PBKDF2:')).toBe(true);
    expect(await verifyLockPin('482910', hash)).toBe(true);
    expect(await verifyLockPin('000000', hash)).toBe(false);
  });
});

describe('AI, Emoji & Metered.ca URL builders & helpers', () => {
  it('builds proxied Pollinations free and PRO URLs and exposes Android presets/models', () => {
    expect(AI_STYLE_PRESETS).toHaveLength(10);
    expect(POLLINATIONS_MODELS).toHaveLength(8);

    const free = buildPollinationsImageUrl({
      prompt: 'neon city',
      model: 'flux_free',
      seed: 123456789,
    });
    expect(free.url.startsWith('/pollinations-proxy/prompt/')).toBe(true);
    expect(free.url).toContain('width=1080&height=1920');
    expect(free.url).toContain('nologo=true&seed=123456789&model=flux');
    expect(free.effectiveModel).toBe('flux_free');

    const pro = buildPollinationsImageUrl({
      prompt: 'space cat',
      model: 'gptimage',
      apiKey: 'pk_test_123',
      seed: 987654321,
      enhancePrompt: false,
    });
    expect(pro.url.startsWith('/pollinations-gen-proxy/image/')).toBe(true);
    expect(pro.url).toContain('model=gptimage');
    expect(pro.url).toContain('width=1024&height=1024');
    // API key must NOT leak in query string (sent via Authorization: Bearer header instead).
    expect(pro.url).not.toContain('key=');
    expect(pro.url).not.toContain('pk_test_123');
  });

  it('builds proxied MyMemory and emoji.family URLs and handles autodetect/error status', async () => {
    const tr = buildMyMemoryTranslateUrl('ciao mondo', 'it', 'en');
    expect(tr).toBe('/mymemory-proxy/get?q=ciao%20mondo&langpair=it%7Cen');

    const trAuto = buildMyMemoryTranslateUrl('ciao', 'auto', 'en');
    expect(trAuto).toBe('/mymemory-proxy/get?q=ciao&langpair=autodetect%7Cen');

    const badStatusFetch = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            responseStatus: 403,
            responseDetails: "'AUTO' IS AN INVALID SOURCE LANGUAGE",
            responseData: { translatedText: "'AUTO' IS AN INVALID SOURCE LANGUAGE" },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );
    const { translateText } = await import('../ai');
    expect(
      await translateText('ciao', 'auto', 'en', {
        fetchImpl: badStatusFetch as unknown as typeof fetch,
        fallbackToOriginal: true,
      }),
    ).toBe('ciao');
    await expect(
      translateText('ciao', 'auto', 'en', {
        fetchImpl: badStatusFetch as unknown as typeof fetch,
        fallbackToOriginal: false,
      }),
    ).rejects.toThrow(/INVALID SOURCE LANGUAGE/);

    const em = buildEmojiSearchUrl({ query: 'rocket', group: 'smileys-emotion' });
    expect(em).toContain('/emoji-proxy/api/emojis?');
    expect(em).toContain('group=smileys-emotion');
    expect(em).toContain('search=rocket');
    expect(em).toContain('includeVariations=true');
  });

  it('fetches TURN credentials via authenticated backend proxy and caches in encrypted IDB', async () => {
    const parsed = parseIceServersResponse([
      { urls: 'stun:stun.relay.metered.ca:80' },
      { urls: ['turn:global.relay.metered.ca:80'], username: 'u', credential: 'p' },
    ]);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].urls).toBe('stun:stun.relay.metered.ca:80');
    expect(parsed[1].username).toBe('u');

    const mockFetcher = vi.fn().mockResolvedValue({
      app_name: 'lollo2',
      ice_servers: [
        { urls: 'stun:stun.relay.metered.ca:80' },
        { urls: ['turn:global.relay.metered.ca:443'], username: 'usr', credential: 'pwd' },
      ],
    });
    const svc = new MeteredcaService({
      fetchTurnCredentials: mockFetcher,
    });
    svc.clearCache();
    const creds = await svc.fetchIceServers();
    expect(creds.source).toBe('metered_primary');
    expect(creds.iceServers).toHaveLength(2);
    expect(mockFetcher).toHaveBeenCalledTimes(1);
    expect(mockFetcher).toHaveBeenCalledWith('lollo2', expect.any(AbortSignal));

    // Cached hit avoids second network call and does not leak to localStorage.
    const creds2 = await svc.fetchIceServers();
    expect(creds2.appName).toBe('lollo2');
    expect(mockFetcher).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('cc_metered_ice_cache_v1')).toBeNull();
  });

  it('formats durations, cycles audio speed, and persists manual transcripts', () => {
    expect(formatDurationMs(0)).toBe('00:00');
    expect(formatDurationMs(65_400)).toBe('01:05');

    audioPlayer.stop();
    expect(audioPlayer.getState().speed).toBe(1);
    expect(audioPlayer.cycleSpeed()).toBe(1.5);
    expect(audioPlayer.cycleSpeed()).toBe(2);
    expect(audioPlayer.cycleSpeed()).toBe(1);

    voiceTranscriber.clearAllTranscripts();
    const saved = voiceTranscriber.saveManualTranscript('msg_42', 'Ciao test', 'it');
    expect(saved.source).toBe('manual');
    expect(voiceTranscriber.getTranscript('msg_42')?.text).toBe('Ciao test');
    voiceTranscriber.deleteTranscript('msg_42');
    expect(voiceTranscriber.getTranscript('msg_42')).toBeNull();
  });
});
