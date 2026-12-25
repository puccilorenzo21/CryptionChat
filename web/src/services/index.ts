/**
 * Barrel export for all CryptionChat Web browser services.
 */

export {
  MeteredcaService,
  meteredcaService,
  parseIceServersResponse,
  CallTonePlayer,
  WebRtcCallController,
  type TurnCredentialsFetcher,
  type MeteredcaConfig,
  type ExtendedCallStats,
  type WebRtcCallHooks,
  type AudioOutputDevice,
  type CallStateListener,
} from './webrtc';

export {
  AudioRecorderService,
  audioRecorder,
  selectSupportedAudioMimeType,
  formatDurationMs,
  type RecordedAudioNote,
  type AudioRecorderState,
  type AudioRecorderOptions,
  type AudioRecorderListener,
} from './audioRecorder';

export {
  AudioPlayerService,
  audioPlayer,
  type PlaybackSpeed,
  type AudioPlayerMeta,
  type AudioPlayerState,
  type AudioPlayerListener,
} from './audioPlayer';

export {
  VoiceTranscriberService,
  voiceTranscriber,
  isWebSpeechSupported,
  speechLocaleForLang,
  TRANSCRIPTION_MODEL_CATALOG,
  isNeuralModelDownloadSupported,
  getCachedTranscriptionModelIds,
  downloadTranscriptionModel,
  deleteTranscriptionModel,
  type TranscriptionModelDescriptor,
  type SpeechSegment,
  type AudioEnergyAnalysis,
  type TranscriptRecord,
  type TranscriptionProgress,
  type TranscribeOptions,
  type TranscriptionEngine,
} from './transcriber';

export {
  POLLINATIONS_FREE_PROXY,
  POLLINATIONS_GEN_PROXY,
  MYMEMORY_PROXY,
  EMOJI_PROXY,
  AI_PROMPT_ENHANCEMENT_SUFFIX,
  AI_STYLE_PRESETS,
  POLLINATIONS_MODELS,
  FALLBACK_FLAG_EMOJIS,
  buildPollinationsImageUrl,
  buildMyMemoryTranslateUrl,
  buildEmojiSearchUrl,
  translateText,
  generateAiImage,
  fetchPollinationsAccountInfo,
  searchEmojis,
  type AiImageGenerationOptions,
  type AiImageGenerationResult,
  type PollinationsAccountInfo,
  type EmojiItem,
} from './ai';

export {
  DEFAULT_STICKER_ZIP_NAME,
  STICKER_MANIFEST_FILE,
  isValidWebpBytes,
  isValidPngBytes,
  isValidGifBytes,
  detectStickerMimeType,
  sanitizeStickerFileName,
  MAX_STICKER_ZIP_ENTRIES,
  MAX_STICKER_ENTRY_BYTES,
  MAX_STICKER_TOTAL_BYTES,
  sortStickers,
  sortStickerPacks,
  exportStickerPackToZip,
  importStickerPackFromZip,
  triggerZipDownload,
  type StickerPackSortMode,
  type ImportedStickerEntry,
  type StickerPackImportResult,
  type StickerPackManifest,
} from './stickers';

export {
  hashPanicCode,
  matchesPanicCode,
  matchesPanicPhrase,
  parseRemoteKillSuffix,
  evaluateDeadManSwitch,
  ThreeTapDetector,
  detectCaptureShortcut,
  installScreenshotDeterrent,
  TabCamouflageController,
  tabCamouflage,
  matchesHotkey,
  hashLockPin,
  verifyLockPin,
  getPinLockoutRemainingMs,
  recordPinAttemptResult,
  resetPinAttempts,
  saveStoredLockPinHash,
  getStoredLockPinHash,
  isWebAuthnSupported,
  registerWebAuthnBiometric,
  verifyWebAuthnBiometric,
  clearWebAuthnCredential,
  type DeadManStatus,
  type CaptureShortcutType,
  type ScreenshotDeterrentOptions,
  type CamouflagePreset,
} from './privacyGuards';

export {
  isNotificationApiSupported,
  getNotificationPermission,
  requestNotificationPermission,
  mentionAlarm,
  playSoftMessageChime,
  showMessageNotification,
  type ShowNotificationOptions,
} from './notifications';

export {
  compressImageIfNeeded,
  type ImageCompressOptions,
  type CompressedImageResult,
} from './mediaCompress';

export { pwaService, type PwaState } from './pwa';
