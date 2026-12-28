// Shared UI controller types, constants, pure helpers, initial AppState, DOM bindings, and Toast factory.
// Platform-agnostic — communicates exclusively through injected PlatformBridge.

import {
  AVATAR_COLORS,
  MAX_NAME_LEN,
  generateDefaultName,
  isValidAvatarUrl,
  type AbMode,
  type AudioBufferPlaybackHandle,
  type NsMode,
  type NsStatusInfo,
  type RTCLiveStreamStats,
  type RTCPeerProfile,
  type VoiceProcessorHandle,
} from '@ridisc/core';
import type {
  NativeScreenSource,
  NativeWindowSource,
  PlatformBridge,
} from '@ridisc/platform';
import {
  DEFAULT_APP_BEHAVIOR,
  DEFAULT_RELAY_CONFIG,
  DEFAULT_TEXT_CHANNEL_ID,
  DEFAULT_VOICE_CHANNEL_ID,
  isValidReactionEmoji,
  type AppBehaviorConfig,
  type ChatAudioPayload,
  type ChatMessage,
  type ChatReplyRef,
  type CommunitySummary,
  type LocalIdentityInfo,
  type PeerPresence,
  type RelayConfig,
  type RoomAdmissionGrant,
} from '@ridisc/protocol';
import {
  isIosDevice,
  isMobileDevice,
  loadNumber,
  loadSavedPeerVolumes,
  loadStorage,
  migrateAudioDefaults,
  resolveScreenPresetKey,
} from './storage-device.js';

export interface MountedRiDiscApp {
  destroy(): Promise<void>;
}

export const QUICK_EMOJIS: readonly string[] = [
  '👍', '🔥', '😂', '❤️', '🚀', '👀',
  '🎉', '👏', '😮', '🤝', '💯', '⚡',
  '🎮', '🎧', '💻', '🧠', '✅', '❌',
];

export const MAX_MESSAGES_IN_RAM = 350;
export const INITIAL_CHAT_WINDOW = 80;
export const CHAT_PAGE_SIZE = 50;
export const WEB_DIALABLE_MULTIADDR_RE =
  /(?:^|\/)(?:ws|wss|webrtc|webrtc-direct|p2p-circuit|webtransport)(?:\/|$)/i;

export type RTCMeshExtendedHooks = {
  refreshReceiverLatencyHints?: () => void;
  triggerOnlineRecovery?: (opts?: { forceIceRestartAll?: boolean }) => void;
  setVoiceMonoMode?: (mono: boolean) => void;
  requestRenegotiate?: (peerId: string) => void;
  requestRemoteScreenStream?: (peerId: string) => void;
};

export type ExtendedLiveStreamStats = RTCLiveStreamStats & {
  playoutDelayMs?: number | null;
  jitterMs?: number | null;
};

export interface ParticipantView extends RTCPeerProfile {
  isSelf: boolean;
  connectionType?: string;
}

export interface RecordingState {
  active: boolean;
  recorder: MediaRecorder | null;
  stream: MediaStream | null;
  ownsStreamTracks: boolean;
  branchCleanup: (() => void) | null;
  chunks: Blob[];
  startedAt: number;
  timer: ReturnType<typeof setInterval> | null;
  peaks: number[];
  maxPeak: number;
  analyser: AnalyserNode | null;
  rafId: number;
  cancelled: boolean;
}

export interface ActiveRoomAuthSession {
  communityId: string;
  password: string;
  roomName: string;
  isOwner: boolean;
  roomSessionId: string;
  roomSessionKeyHex: string;
  ownerPeerId: string;
  ownerPublicKeyHex: string;
  admissionGrant: RoomAdmissionGrant;
}

export interface CachedMediaPreview {
  fileId: string;
  url: string;
  blobUrl: string;
  ownedObjectUrls?: string[];
  nativeMediaId?: string;
  nativeMediaUrl?: string;
  nativeTranscodeUrl?: string;
  nativeImageUrl?: string;
  nativeThumbUrl?: string;
  nativeVmetaUrl?: string;
  nativeVaudioUrl?: string;
  nativeVstreamUrl?: string;
  nativeUploadPromise?: Promise<boolean> | null;
  blob: Blob;
  size: number;
  mime: string;
  name: string;
  kind: 'image' | 'video';
}

export type ToastVariant = 'info' | 'ok' | 'warn' | 'err';

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export type ToastFn = (
  message: string,
  variant?: ToastVariant,
  duration?: number,
  action?: ToastAction
) => void;

export function runAudioDefaultsMigration(): void {
  if (
    loadStorage('lc_audio_v7') !== '1' ||
    loadStorage('lc_audio_v6') !== '1' ||
    loadStorage('lc_audio_v4') !== '1'
  ) {
    migrateAudioDefaults();
  }
}

export function isValidChatAudio(raw: unknown): raw is ChatAudioPayload {
  if (!raw || typeof raw !== 'object') return false;
  const a = raw as Record<string, unknown>;
  return (
    typeof a.dataUrl === 'string' &&
    a.dataUrl.length <= 2_200_000 &&
    /^data:audio\/(webm|ogg|mp4|mpeg|wav|aac|x-m4a)(?:;\s*[a-z0-9.=+_," -]+)*;base64,[A-Za-z0-9+/=]+$/i.test(
      a.dataUrl
    )
  );
}

export function cloneReactions(
  reactions?: Record<string, string[]> | null
): Record<string, string[]> {
  if (!reactions || typeof reactions !== 'object') return {};
  const cloned: Record<string, string[]> = {};
  for (const [emoji, peers] of Object.entries(reactions)) {
    if (!isValidReactionEmoji(emoji) || !Array.isArray(peers)) continue;
    const cleanPeers = Array.from(
      new Set(peers.filter((p): p is string => typeof p === 'string' && p.length > 0))
    );
    if (cleanPeers.length > 0) {
      cloned[emoji] = cleanPeers;
    }
  }
  return cloned;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array | null {
  try {
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export function isStandalonePwa(): boolean {
  if (typeof window === 'undefined') return false;
  const nav = navigator as Navigator & { standalone?: boolean };
  if (nav.standalone === true) return true;
  return Boolean(
    window.matchMedia?.('(display-mode: standalone)').matches ||
      window.matchMedia?.('(display-mode: window-controls-overlay)').matches
  );
}

export function createInitialAppState(bridge: PlatformBridge) {
  return {
    joined: false,
    peerId: '',
    identity: null as LocalIdentityInfo | null,
    activeCommunityId: null as string | null,
    roomName: 'RiDisc',
    roomPassword: '',
    hubMode: 'join' as 'create' | 'join',

    communities: [] as CommunitySummary[],
    appBehavior: { ...DEFAULT_APP_BEHAVIOR } as AppBehaviorConfig,
    relayConfig: { ...DEFAULT_RELAY_CONFIG } as RelayConfig,

    profile: {
      peerId: '',
      name:
        (loadStorage('lc_name') || generateDefaultName()).trim().slice(0, MAX_NAME_LEN) ||
        generateDefaultName(),
      color: (() => {
        const saved = loadStorage('lc_color', '') ?? '';
        return /^#[0-9a-fA-F]{6}$/.test(saved) ? saved : (AVATAR_COLORS[0] ?? '#5865f2');
      })(),
      avatar: (() => {
        const saved = loadStorage('lc_avatar', '') ?? '';
        return isValidAvatarUrl(saved) ? saved : null;
      })(),
      voiceChannel: null as string | null,
      muted: false,
      deafened: false,
      screenSharing: false,
      cameraOn: false,
      micAvailable: true,
      stateSeq: Date.now() * 100,
    } as RTCPeerProfile,

    prevMutedBeforeDeafen: false,
    isStartingScreen: false,
    isTogglingCamera: false,
    screenStartedAt: 0,

    activeTextChannel: DEFAULT_TEXT_CHANNEL_ID,
    activeDmPeerId: null as string | null,
    selectedMemberPeerId: null as string | null,
    dmPeerProfiles: new Map<string, { name: string; color: string; avatar: string | null }>(),
    activeVoiceView: DEFAULT_VOICE_CHANNEL_ID,
    sideChatOpen: loadStorage('lc_sidechat_open') === '1',
    membersOpen: loadStorage('lc_members_open') !== '0',

    peers: new Map<string, PeerPresence>(),
    peerPings: new Map<string, { state: string; rttMs: number | null }>(),
    speakingPeers: new Set<string>(),
    remoteVoiceStreams: new Map<string, MediaStream>(),
    remoteScreenStreams: new Map<string, MediaStream>(),
    remoteCameraStreams: new Map<string, MediaStream>(),
    remoteAudioEls: new Map<string, HTMLAudioElement>(),
    peerVolumes: new Map<string, number>(),
    savedPeerVolumes: loadSavedPeerVolumes(),

    rawMicStream: null as MediaStream | null,
    voiceProcessor: null as VoiceProcessorHandle | null,
    localVoiceStream: null as MediaStream | null,
    localScreenStream: null as MediaStream | null,
    localCameraStream: null as MediaStream | null,
    screenCaptureMode: (
      bridge.platform === 'desktop' &&
      typeof bridge.startNativeScreenCapture === 'function' &&
      typeof bridge.readNativeScreenFrame === 'function'
        ? 'native'
        : 'window'
    ) as 'native' | 'window',
    nativeScreens: [] as NativeScreenSource[],
    nativeWindows: [] as NativeWindowSource[],
    selectedNativeScreenIndex: 0,
    selectedNativeWindowHwnd: null as number | null,
    selectedScreenPreset: (() => {
      const desktopNative =
        bridge.platform === 'desktop' &&
        typeof bridge.startNativeScreenCapture === 'function' &&
        typeof bridge.readNativeScreenFrame === 'function';
      const raw = desktopNative
        ? loadStorage('lc_desktop_screen_preset', 'fast')
        : loadStorage('lc_screen_preset', 'fast');
      return resolveScreenPresetKey(raw, desktopNative);
    })(),
    desktopScreenFps: (() => {
      const saved = Number(loadStorage('lc_desktop_screen_fps', '60'));
      return (saved === 30 || saved === 60 || saved === 90 || saved === 120 ? saved : 60) as
        | 30
        | 60
        | 90
        | 120;
    })(),
    desktopScreenContentHint: (
      loadStorage('lc_desktop_screen_content', 'motion') === 'detail' ? 'detail' : 'motion'
    ) as 'motion' | 'detail',
    desktopScreenCodec: (() => {
      const raw = loadStorage('lc_desktop_screen_codec', 'auto');
      return (raw === 'h264' || raw === 'vp9' || raw === 'av1' ? raw : 'auto') as
        | 'auto'
        | 'h264'
        | 'vp9'
        | 'av1';
    })(),
    desktopScreenCaptureBackend: (() => {
      const raw = loadStorage('lc_desktop_screen_backend', 'auto');
      return (raw === 'dxgi' || raw === 'wgc' || raw === 'gdi' ? raw : 'auto') as
        | 'auto'
        | 'dxgi'
        | 'wgc'
        | 'gdi';
    })(),
    desktopScreenHdr: loadStorage('lc_desktop_screen_hdr') === '1',
    desktopScreenDynamicRes: loadStorage('lc_desktop_screen_dynres') === '1',
    desktopScreenAdaptivePlayout: loadStorage('lc_desktop_screen_playout', '1') !== '0',
    watchingStreamPeerId: null as string | null,
    pendingWatchPeerId: null as string | null,
    theaterMinimized: false,
    streamMuted: loadStorage('lc_stream_muted') === '1',
    streamVolume: loadNumber('lc_stream_vol', 1, 0, 1),
    streamFit: (loadStorage('lc_stream_fit') === 'fill' ? 'fill' : 'contain') as 'fill' | 'contain',
    screenIncludeAudio: (() => {
      const saved = loadStorage('lc_screen_audio');
      return saved === null ? !isMobileDevice() : saved !== '0';
    })(),

    messages: new Map<string, ChatMessage>(),
    deletedMsgIds: new Set<string>(),
    chatWindowSize: INITIAL_CHAT_WINDOW,
    loadingOlderMessages: false,
    exhaustedOlderChannels: new Set<string>(),
    signalingErrors: [] as string[],
    chatAudioChunks: new Map<
      string,
      { total: number; received: number; parts: (string | undefined)[]; createdAt: number;
        length: number; historySync: boolean }
    >(),
    unreadCounts: new Map<string, number>(),
    typingPeers: new Map<string, { name: string; channel: string; expiresAt: number }>(),
    replyTo: null as ChatReplyRef | null,
    pendingImage: null as string | null,
    pendingFile: null as File | null,

    recording: {
      active: false,
      recorder: null,
      stream: null,
      ownsStreamTracks: false,
      branchCleanup: null,
      chunks: [],
      startedAt: 0,
      timer: null,
      peaks: [],
      maxPeak: 0,
      analyser: null,
      rafId: 0,
      cancelled: false,
    } as RecordingState,

    activeAudioPlayer: {
      msgId: null as string | null,
      mode: null as 'webaudio' | 'html' | null,
      handle: null as AudioBufferPlaybackHandle | null,
      buffer: null as AudioBuffer | null,
      audio: null as HTMLAudioElement | null,
      blobUrl: null as string | null,
      tickTimer: null as ReturnType<typeof setInterval> | null,
      paused: false,
      pausedOffset: 0,
      duration: 0,
      speed: 1,
      playToken: 0,
    },

    audioSettings: {
      deviceId: loadStorage('lc_device_id', '') ?? '',
      outputDeviceId: loadStorage('lc_output_device_id', '') ?? '',
      studioMode: loadStorage('lc_studio') === '1',
      voiceBoost: loadStorage('lc_voice_boost') === '1',
      voiceSidetone: loadStorage('lc_voice_sidetone') === '1',
      micGain: loadNumber('lc_mic_gain', 1.0, 0, 4),
      outputVolume: loadNumber('lc_out_vol', 1.0, 0, 2.5),
      soundsEnabled: loadStorage('lc_sfx') !== '0',
      nsEnabled: loadStorage('lc_ns_enabled') === '1',
      nsIntensity: loadNumber('lc_ns_intensity', 0.85, 0, 1),
      nsMode: ((): NsMode => {
        const m = loadStorage('lc_ns_mode', 'fidelity');
        return m === 'adaptive' || m === 'balanced' || m === 'fidelity' ? m : 'fidelity';
      })(),
      voiceIsolation: loadStorage('lc_voice_isolation') !== '0',
    },

    micTestActive: false,
    abMode: 'processed' as AbMode,
    nsStatus: {
      status: 'disabled',
      enabled: false,
      intensity: 0.85,
      mode: 'fidelity',
      voiceIsolation: true,
      abMode: 'processed',
      simd: false,
      inferMs: 0,
      nrDb: 0,
      speechRatio: 0,
      framesProcessed: 0,
      error: null,
    } as NsStatusInfo,

    netStatus: {
      status: 'online' as 'online' | 'reconnecting' | 'offline',
      connectedPeers: 0,
      natStatus: 'unknown' as 'public' | 'private' | 'unknown',
    },
  };
}

export type AppState = ReturnType<typeof createInitialAppState>;

export function getDomById<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing DOM element #${id}`);
  return el as T;
}

export function getOptionalDomById<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

export function bindAppElements() {
  const $ = getDomById;
  return {
    topbarContext: $('topbar-context'),
    topbarRoomTitle: $('topbar-room-title'),
    roomToolsBar: $('room-tools-bar'),
    topbarActionsDivider: $('topbar-actions-divider'),
    btnRoomCopyPass: $('btn-room-copy-pass'),
    btnSwitchRoom: $('btn-switch-room'),
    chatUnreadBadge: $('chat-unread-badge'),
    btnTopSettings: $('btn-top-settings'),
    btnToggleMembers: $('btn-toggle-members'),
    membersDmBadge: $('members-dm-badge'),

    roomHub: $('room-hub'),
    hubAvatarBtn: $('hub-avatar-btn'),
    hubAvatarPreview: $('hub-avatar-preview'),
    hubAvatarInput: $<HTMLInputElement>('hub-avatar-input'),
    hubName: $<HTMLInputElement>('hub-name'),
    hubModeTabs: $('hub-mode-tabs'),
    hubRoomForm: $<HTMLFormElement>('hub-room-form'),
    hubRoomNameWrap: $('hub-room-name-wrap'),
    hubRoomNameLabel: $('hub-room-name-label'),
    hubRoomName: $<HTMLInputElement>('hub-room-name'),
    hubPassWrap: $('hub-pass-wrap'),
    hubPassLabel: $('hub-pass-label'),
    hubRoomPassword: $<HTMLInputElement>('hub-room-password'),
    btnToggleHubPass: $('btn-toggle-hub-pass'),
    hubError: $('hub-error'),
    btnHubSubmit: $<HTMLButtonElement>('btn-hub-submit'),

    voiceStage: $('voice-stage'),
    screenTheater: $('screen-theater'),
    theaterStreamerName: $('theater-streamer-name'),
    theaterSpotlightBadge: $('theater-spotlight-badge'),
    theaterStreamStats: $('theater-stream-stats'),
    theaterSwitcher: $('theater-switcher'),
    btnTheaterSpotlight: $('btn-theater-spotlight'),
    btnTheaterStopPeer: $('btn-theater-stop-peer'),
    screenVideo: $<HTMLVideoElement>('screen-video'),
    selfPreviewBanner: $('self-preview-banner'),
    btnStreamMute: $('btn-stream-mute'),
    streamVolume: $<HTMLInputElement>('stream-volume'),
    btnStreamFit: $('btn-stream-fit'),
    btnStreamPip: $('btn-stream-pip'),
    btnStreamFullscreen: $('btn-stream-fullscreen'),
    btnTheaterClose: $('btn-theater-close'),
    btnStopFromTheater: $('btn-stop-from-theater'),

    voiceEmptyPrompt: $('voice-empty-prompt'),
    voiceEmptyTitle: $('voice-empty-title'),
    btnJoinVoiceCta: $('btn-join-voice-cta'),
    voiceGrid: $('voice-grid'),
    voiceControlsBar: $('voice-controls-bar'),
    btnVcMute: $('btn-vc-mute'),
    btnVcDeafen: $('btn-vc-deafen'),
    btnVcCamera: $('btn-vc-camera'),
    btnVcScreen: $('btn-vc-screen'),
    vcScreenLabel: $('vc-screen-label'),
    vcScreenLabelShort: $('vc-screen-label-short'),
    btnVcSoundboard: $('btn-vc-soundboard'),
    vcSoundboardDot: $('vc-soundboard-dot'),
    btnVcWatchParty: $('btn-vc-watchparty'),
    vcWatchPartyDot: $('vc-watchparty-dot'),
    btnVcWhiteboard: $('btn-vc-whiteboard'),
    vcWhiteboardDot: $('vc-whiteboard-dot'),
    btnVcNotepad: $('btn-vc-notepad'),
    vcNotepadDot: $('vc-notepad-dot'),
    btnVcSidechat: $('btn-vc-sidechat'),
    btnVcLeave: $('btn-vc-leave'),

    watchPartyPanel: $('watch-party-panel'),
    wpLivePill: $('wp-live-pill'),
    wpTitle: $('wp-title'),
    wpRoleBadge: $('wp-role-badge'),
    wpOwnerSetup: $('wp-owner-setup'),
    btnWpPickFile: $('btn-wp-pick-file'),
    wpFileInput: $<HTMLInputElement>('wp-file-input'),
    wpUrlForm: $<HTMLFormElement>('wp-url-form'),
    wpUrlInput: $<HTMLInputElement>('wp-url-input'),
    btnWpSubmit: $<HTMLButtonElement>('btn-wp-submit'),
    wpRequestBar: $('wp-request-bar'),
    wpRequestText: $('wp-request-text'),
    btnWpRequestCancel: $<HTMLButtonElement>('btn-wp-request-cancel'),
    wpApprovalBanner: $('wp-approval-banner'),
    wpApprovalKicker: $('wp-approval-kicker'),
    wpApprovalName: $('wp-approval-name'),
    wpApprovalSub: $('wp-approval-sub'),
    btnWpApprovalAccept: $<HTMLButtonElement>('btn-wp-approval-accept'),
    btnWpApprovalReject: $<HTMLButtonElement>('btn-wp-approval-reject'),
    btnWpApprovalRejectX: $<HTMLButtonElement>('btn-wp-approval-reject-x'),
    btnWpEnd: $('btn-wp-end'),
    btnWpMinimize: $('btn-wp-minimize'),
    wpStage: $('wp-stage'),
    wpVideo: $<HTMLVideoElement>('wp-video'),
    wpIframe: $<HTMLIFrameElement>('wp-iframe'),
    wpViewerShield: $('wp-viewer-shield'),
    wpLockToast: $('wp-lock-toast'),
    btnWpUnmuteOverlay: $<HTMLButtonElement>('btn-wp-unmute-overlay'),
    wpEmpty: $('wp-empty'),
    wpEmptyCopy: $('wp-empty-copy'),
    wpTransferOverlay: $('wp-transfer-overlay'),
    wpTransferTitle: $('wp-transfer-title'),
    wpTransferFill: $('wp-transfer-fill'),
    wpTransferDetail: $('wp-transfer-detail'),
    btnWpMatchLocalFile: $('btn-wp-match-local-file'),
    wpMemberLocalFileInput: $<HTMLInputElement>('wp-member-local-file-input'),
    wpControlsBar: $('wp-controls-bar'),
    wpTransportGroup: $('wp-transport-group'),
    btnWpBack10: $<HTMLButtonElement>('btn-wp-back10'),
    btnWpPlayPause: $<HTMLButtonElement>('btn-wp-playpause'),
    btnWpFwd10: $<HTMLButtonElement>('btn-wp-fwd10'),
    wpTimeCur: $('wp-time-cur'),
    wpSeek: $<HTMLInputElement>('wp-seek'),
    wpTimeDur: $('wp-time-dur'),
    wpRateSelect: $<HTMLSelectElement>('wp-rate-select'),
    btnWpMute: $('btn-wp-mute'),
    wpVolume: $<HTMLInputElement>('wp-volume'),
    btnWpFullscreen: $('btn-wp-fullscreen'),

    whiteboardPanel: $('whiteboard-panel'),
    wbMetaLabel: $('wb-meta-label'),
    btnWbZoomOut: $('btn-wb-zoom-out'),
    btnWbZoomReset: $('btn-wb-zoom-reset'),
    wbZoomLabel: $('wb-zoom-label'),
    btnWbZoomIn: $('btn-wb-zoom-in'),
    btnWbAddBg: $('btn-wb-add-bg'),
    btnWbRemoveBg: $('btn-wb-remove-bg'),
    wbBgFileInput: $<HTMLInputElement>('wb-bg-file-input'),
    btnWbUndo: $('btn-wb-undo'),
    btnWbClear: $('btn-wb-clear'),
    btnWbExportPng: $('btn-wb-export-png'),
    btnWbClose: $('btn-wb-close'),
    wbCanvas: $<HTMLCanvasElement>('wb-canvas'),
    wbTextOverlay: $('wb-text-overlay'),
    wbTextInput: $<HTMLInputElement>('wb-text-input'),
    wbToolsGroup: $('wb-tools-group'),
    wbColorsGroup: $('wb-colors-group'),
    wbWidthsGroup: $('wb-widths-group'),

    notepadPanel: $('notepad-panel'),
    notepadTitle: $<HTMLInputElement>('notepad-title'),
    btnNotepadClose: $('btn-notepad-close'),
    btnNotepadChecklist: $('btn-notepad-checklist'),
    btnNotepadBullet: $('btn-notepad-bullet'),
    btnNotepadTime: $('btn-notepad-time'),
    btnNotepadCopy: $('btn-notepad-copy'),
    btnNotepadExport: $('btn-notepad-export'),
    btnNotepadClear: $('btn-notepad-clear'),
    notepadEditorsBar: $('notepad-editors-bar'),
    notepadCaretsLayer: $('notepad-carets-layer'),
    notepadTextarea: $<HTMLTextAreaElement>('notepad-textarea'),
    notepadStats: $('notepad-stats'),

    soundboardLiveBanner: $('soundboard-live-banner'),
    sbLiveEmoji: $('sb-live-emoji'),
    sbLiveName: $('sb-live-name'),
    sbLiveSender: $('sb-live-sender'),
    btnSbLiveSave: $('btn-sb-live-save'),
    btnSbLiveMutePeer: $('btn-sb-live-mute-peer'),
    sbLiveProgress: $('sb-live-progress'),

    soundboardPanel: $('soundboard-panel'),
    soundboardDropOverlay: $('soundboard-drop-overlay'),
    sbCountBadge: $('sb-count-badge'),
    btnSbMute: $('btn-sb-mute'),
    sbMasterVol: $<HTMLInputElement>('sb-master-vol'),
    sbMasterVolVal: $('sb-master-vol-val'),
    btnSbAdd: $('btn-sb-add'),
    btnSbClose: $('btn-sb-close'),
    soundboardLibraryView: $('soundboard-library-view'),
    sbPermBar: $('sb-perm-bar'),
    sbSearch: $<HTMLInputElement>('sb-search'),
    btnSbRandom: $<HTMLButtonElement>('btn-sb-random'),
    sbFilterTabs: $('sb-filter-tabs'),
    sbMutedPeers: $('sb-muted-peers'),
    sbGrid: $('sb-grid'),
    sbEmpty: $('sb-empty'),
    sbEmptyText: $('sb-empty-text'),
    sbStatusHint: $('sb-status-hint'),
    btnSbImportBulk: $('btn-sb-import-bulk'),
    sbFileInput: $<HTMLInputElement>('sb-file-input'),

    soundboardEditorView: $('soundboard-editor-view'),
    btnSbEditorBack: $('btn-sb-editor-back'),
    sbEditorTitle: $('sb-editor-title'),
    sbEditorFileMeta: $('sb-editor-file-meta'),
    btnSbPickFile: $('btn-sb-pick-file'),
    btnSbRecMic: $('btn-sb-rec-mic'),
    sbRecMicLabel: $('sb-rec-mic-label'),
    sbEditorFileInput: $<HTMLInputElement>('sb-editor-file-input'),
    sbTrimBox: $('sb-trim-box'),
    sbTrimRangeLabel: $('sb-trim-range-label'),
    btnSbEditorPreview: $('btn-sb-editor-preview'),
    sbTrimWave: $('sb-trim-wave'),
    sbTrimWindow: $('sb-trim-window'),
    sbTrimStart: $<HTMLInputElement>('sb-trim-start'),
    sbTrimEnd: $<HTMLInputElement>('sb-trim-end'),
    sbEditEmoji: $<HTMLInputElement>('sb-edit-emoji'),
    sbEditName: $<HTMLInputElement>('sb-edit-name'),
    sbEmojiGrid: $('sb-emoji-grid'),
    sbEditVol: $<HTMLInputElement>('sb-edit-vol'),
    sbEditVolVal: $('sb-edit-vol-val'),
    btnSbClearHotkey: $('btn-sb-clear-hotkey'),
    btnSbEditHotkey: $('btn-sb-edit-hotkey'),
    sbEditAsRoomWrap: $('sb-edit-as-room-wrap'),
    sbEditAsRoom: $<HTMLInputElement>('sb-edit-as-room'),
    sbEditorError: $('sb-editor-error'),
    btnSbEditorCancel: $('btn-sb-editor-cancel'),
    btnSbEditorSave: $('btn-sb-editor-save'),

    chatStage: $('chat-stage'),
    chatDropOverlay: $('chat-drop-overlay'),
    chatDropTitle: $('chat-drop-title'),
    btnChatBackGeral: $('btn-chat-back-geral'),
    sidechatHash: $('sidechat-hash'),
    sidechatDmAvatar: $('sidechat-dm-avatar'),
    sidechatTitleText: $('sidechat-title-text'),
    sidechatDmBadge: $('sidechat-dm-badge'),
    btnCloseSidechat: $('btn-close-sidechat'),
    btnChatSearch: $('btn-chat-search'),
    btnChatSearchClose: $('btn-chat-search-close'),
    chatSearch: $('chat-search'),
    chatSearchInput: $<HTMLInputElement>('chat-search-input'),
    chatSearchStatus: $('chat-search-status'),
    chatSearchResults: $('chat-search-results'),
    chatMessages: $('chat-messages'),
    typingBar: $('typing-bar'),
    replyBanner: $('reply-banner'),
    replyAuthor: $('reply-author'),
    replySnippet: $('reply-snippet'),
    imagePreviewBar: $('image-preview-bar'),
    imagePreviewThumb: $<HTMLImageElement>('image-preview-thumb'),
    filePreviewBar: $('file-preview-bar'),
    filePreviewExt: $('file-preview-ext'),
    filePreviewName: $('file-preview-name'),
    filePreviewSize: $('file-preview-size'),
    chatFileInput: $<HTMLInputElement>('chat-file-input'),
    chatInput: $<HTMLTextAreaElement>('chat-input'),
    composerBar: $('composer-bar'),
    btnRecordAudio: $('btn-record-audio'),
    audioRecordBar: $('audio-record-bar'),
    audioRecTimer: $('audio-rec-timer'),
    audioRecWave: $('audio-rec-wave'),
    btnCancelRecord: $('btn-cancel-record'),
    btnSendRecord: $('btn-send-record'),
    emojiPopover: $('emoji-popover'),

    membersSidebar: $('members-sidebar'),
    membersList: $('members-list'),
    remoteAudioContainer: $('remote-audio-container'),
    toastContainer: $('toast-container'),
    mobileBackdrop: $('mobile-backdrop'),

    modalScreen: $('modal-screen'),
    screenErrorBanner: $('screen-error-banner'),
    screenSourceBlock: $('screen-source-block'),
    screenModeTabs: $('screen-mode-tabs'),
    btnScreenModeNative: $('btn-screen-mode-native'),
    btnScreenModeWindow: $('btn-screen-mode-window'),
    screenMonitorWrap: $('screen-monitor-wrap'),
    screenMonitorSelect: $<HTMLSelectElement>('screen-monitor-select'),
    screenWindowWrap: $('screen-window-wrap'),
    screenWindowSelect: $<HTMLSelectElement>('screen-window-select'),
    btnRefreshWindows: $('btn-refresh-windows'),
    screenPresetGrid: $('screen-preset-grid'),
    screenAudioRow: $('screen-audio-row'),
    screenAudioToggle: $<HTMLInputElement>('screen-audio-toggle'),
    screenAudioLabel: $('screen-audio-label'),
    screenCodecGroup: $('screen-codec-group'),
    screenCodecStatus: $('screen-codec-status'),
    screenCaptureBackendGroup: $('screen-capture-backend-group'),
    optScreenHdr: $<HTMLInputElement>('opt-screen-hdr'),
    optScreenDynamicRes: $<HTMLInputElement>('opt-screen-dynamic-res'),
    optScreenAdaptivePlayout: $<HTMLInputElement>('opt-screen-adaptive-playout'),

    modalSettings: $('modal-settings'),
    settingsAvatarBtn: $('settings-avatar-btn'),
    settingsAvatarPreview: $('settings-avatar-preview'),
    settingsAvatarInput: $<HTMLInputElement>('settings-avatar-input'),
    btnSettingsAvatarPick: $('btn-settings-avatar-pick'),
    btnSettingsAvatarRemove: $('btn-settings-avatar-remove'),
    settingsName: $<HTMLInputElement>('settings-name'),
    settingsColors: $('settings-colors'),
    settingsMicSelect: $<HTMLSelectElement>('settings-mic-select'),
    settingsSpeakerSelect: $<HTMLSelectElement>('settings-speaker-select'),
    settingsMicGain: $<HTMLInputElement>('settings-mic-gain'),
    settingsMicGainVal: $('settings-mic-gain-val'),
    settingsOutVol: $<HTMLInputElement>('settings-out-vol'),
    settingsOutVolVal: $('settings-out-vol-val'),
    settingsMicMeter: $('settings-mic-meter'),
    optVoiceSidetone: $<HTMLInputElement>('opt-voice-sidetone'),
    btnSettingsMicTest: $<HTMLButtonElement>('btn-settings-mic-test'),
    settingsMicTestLabel: $('settings-mic-test-label'),
    settingsMicTestStatus: $('settings-mic-test-status'),
    optVoiceBoost: $<HTMLInputElement>('opt-voice-boost'),
    optStudio: $<HTMLInputElement>('opt-studio'),
    optSfx: $<HTMLInputElement>('opt-sfx'),
    nsStatusPill: $('ns-status-pill'),
    nsStatusDot: $('ns-status-dot'),
    nsStatusText: $('ns-status-text'),
    optNsEnabled: $<HTMLInputElement>('opt-ns-enabled'),
    nsControlsBody: $('ns-controls-body'),
    nsModeGroup: $('ns-mode-group'),
    settingsNsIntensity: $<HTMLInputElement>('settings-ns-intensity'),
    settingsNsIntensityVal: $('settings-ns-intensity-val'),
    optVoiceIsolation: $<HTMLInputElement>('opt-voice-isolation'),
    btnMicTest: $<HTMLButtonElement>('btn-mic-test'),
    abCompareGroup: $('ab-compare-group'),
    nsTelemetry: $('ns-telemetry'),
    settingsPlatformBadge: $('settings-platform-badge'),
    optPerfMode: $<HTMLInputElement>('opt-perf-mode'),
    desktopTrayRow: $('desktop-tray-row'),
    optMinimizeTray: $<HTMLInputElement>('opt-minimize-tray'),
    desktopAutostartRow: $('desktop-autostart-row'),
    optAutostart: $<HTMLInputElement>('opt-autostart'),
    webPwaInstallRow: $('web-pwa-install-row'),
    btnPwaInstall: $<HTMLButtonElement>('btn-pwa-install'),
    btnTopbarPwaInstall: $<HTMLButtonElement>('btn-topbar-pwa-install'),
    hubPwaInstallBtn: $<HTMLButtonElement>('hub-pwa-install-btn'),
    hubPwaInstallLabel: $('hub-pwa-install-label'),
    pwaUpdateBanner: $('pwa-update-banner'),
    btnPwaApplyUpdate: $<HTMLButtonElement>('btn-pwa-apply-update'),
    settingsNetDot: $('settings-net-dot'),
    settingsNetText: $('settings-net-text'),
    btnSettingsDiag: $('btn-settings-diag'),

    modalDiag: $('modal-diag'),
    diagLocalPeerId: $('diag-local-peerid'),
    btnCopyDiagPeerId: $('btn-copy-diag-peerid'),
    btnDiagReconnect: $('btn-diag-reconnect'),
    diagSummary: $('diag-summary'),
    diagBrowserCapsBlock: $('diag-browser-caps-block'),
    diagBrowserCaps: $('diag-browser-caps'),
    diagPeers: $('diag-peers'),
    diagAddrsErrors: $('diag-addrs-errors'),
    turnForm: $<HTMLFormElement>('turn-form'),
    turnUrl: $<HTMLInputElement>('turn-url'),
    turnUser: $<HTMLInputElement>('turn-user'),
    turnPass: $<HTMLInputElement>('turn-pass'),
    btnDiagExportId: $('btn-diag-export-id'),
    btnDiagImportId: $('btn-diag-import-id'),
    diagImportIdFile: $<HTMLInputElement>('diag-import-id-file'),
    diagIdPassForm: $<HTMLFormElement>('diag-id-pass-form'),
    diagIdPassword: $<HTMLInputElement>('diag-id-password'),
    btnDiagIdConfirm: $<HTMLButtonElement>('btn-diag-id-confirm'),
    btnDiagIdCancel: $('btn-diag-id-cancel'),

    modalLightbox: $('modal-lightbox'),
    lightboxShell: $('lightbox-shell'),
    lightboxStage: $('lightbox-stage'),
    lightboxCaption: $('lightbox-caption'),
    lightboxDownload: $<HTMLButtonElement>('lightbox-download'),
    lightboxClose: $<HTMLButtonElement>('lightbox-close'),
    lightboxLoading: $('lightbox-loading'),
    lightboxLoadingText: $('lightbox-loading-text'),
    lightboxImg: $<HTMLImageElement>('lightbox-img'),
    lightboxVideo: $<HTMLVideoElement>('lightbox-video'),
    lightboxNativePlayer: $('lightbox-native-player'),
    lightboxNativeCanvas: $<HTMLCanvasElement>('lightbox-native-canvas'),
    lightboxNativeAudio: $<HTMLAudioElement>('lightbox-native-audio'),
    lightboxNativePlay: $<HTMLButtonElement>('lightbox-native-play'),
    lightboxNativeTime: $('lightbox-native-time'),
    lightboxNativeSeek: $<HTMLInputElement>('lightbox-native-seek'),
    lightboxNativeMute: $<HTMLButtonElement>('lightbox-native-mute'),
    lightboxFallback: $('lightbox-fallback'),
    lightboxFallbackText: $('lightbox-fallback-text'),
    lightboxFallbackOpen: $<HTMLButtonElement>('lightbox-fallback-open'),
    lightboxFallbackDl: $<HTMLButtonElement>('lightbox-fallback-dl'),
  };
}

export type AppElements = ReturnType<typeof bindAppElements>;

export function createToast(toastContainer: HTMLElement): ToastFn {
  return function toast(
    message: string,
    variant: ToastVariant = 'info',
    duration = 3200,
    action?: ToastAction
  ): void {
    const el = document.createElement('div');
    el.className = `toast toast--${variant}${action ? ' toast--actionable' : ''}`;
    let dismissed = false;
    const dismiss = (): void => {
      if (dismissed) return;
      dismissed = true;
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.2s ease';
      setTimeout(() => el.remove(), 220);
    };
    if (action) {
      const span = document.createElement('span');
      span.textContent = message;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-action-btn';
      btn.textContent = action.label;
      btn.addEventListener('click', () => {
        action.onClick();
        dismiss();
      });
      el.appendChild(span);
      el.appendChild(btn);
    } else {
      el.textContent = message;
    }
    toastContainer.appendChild(el);
    setTimeout(dismiss, duration);
  };
}

export function createSpeakingDomSync(deps: {
  els: AppElements;
  state: AppState;
  isDestroyed: () => boolean;
}) {
  const { els, state, isDestroyed } = deps;
  const speakingDomCache = new Map<string, HTMLElement[]>();
  const pendingSpeakLevels = new Map<string, string>();
  const lastSpeakLevelByPeer = new Map<string, string>();
  let speakingDomDirty = true;
  let pendingMicMeterPct: number | null = null;
  let lastMicMeterPct = -1;
  let speakLevelRafId = 0;

  function rebuild(): void {
    speakingDomCache.clear();
    const collect = (root: HTMLElement): void => {
      const nodes = root.querySelectorAll<HTMLElement>('[data-speaking-id]');
      for (let i = 0; i < nodes.length; i += 1) {
        const el = nodes[i]!;
        const pid = el.dataset.speakingId;
        if (!pid) continue;
        let arr = speakingDomCache.get(pid);
        if (!arr) {
          arr = [];
          speakingDomCache.set(pid, arr);
        }
        arr.push(el);
      }
    };
    collect(els.voiceGrid);
    collect(els.membersList);
    speakingDomDirty = false;
  }

  function syncAll(): void {
    if (speakingDomDirty) rebuild();
    for (const [pid, nodes] of speakingDomCache) {
      const active = state.speakingPeers.has(pid);
      for (let i = 0; i < nodes.length; i += 1) {
        const el = nodes[i]!;
        el.classList.toggle('speaking', active);
        if (!active) el.style.setProperty('--speak-level', '0');
      }
    }
  }

  function markDirtyAndSync(): void {
    speakingDomDirty = true;
    syncAll();
  }

  function markDirty(): void {
    speakingDomDirty = true;
  }

  function flushFrame(): void {
    speakLevelRafId = 0;
    if (isDestroyed()) return;
    if (pendingSpeakLevels.size > 0) {
      if (speakingDomDirty) rebuild();
      for (const [pid, val] of pendingSpeakLevels) {
        if (lastSpeakLevelByPeer.get(pid) === val) continue;
        lastSpeakLevelByPeer.set(pid, val);
        const nodes = speakingDomCache.get(pid);
        if (!nodes) continue;
        for (let i = 0; i < nodes.length; i += 1) {
          nodes[i]!.style.setProperty('--speak-level', val);
        }
      }
      pendingSpeakLevels.clear();
    }
    if (pendingMicMeterPct !== null) {
      const pct = pendingMicMeterPct;
      pendingMicMeterPct = null;
      if (pct !== lastMicMeterPct && !els.modalSettings.classList.contains('hidden')) {
        lastMicMeterPct = pct;
        els.settingsMicMeter.style.width = `${pct}%`;
      }
    }
  }

  function scheduleFlush(): void {
    if (speakLevelRafId || isDestroyed()) return;
    if (typeof requestAnimationFrame === 'function') {
      speakLevelRafId = requestAnimationFrame(flushFrame);
    } else {
      flushFrame();
    }
  }

  function updateSpeaking(peerId: string, isSpeaking: boolean): void {
    if (speakingDomDirty) rebuild();
    const nodes = speakingDomCache.get(peerId);
    if (!nodes || nodes.length === 0) return;
    for (let i = 0; i < nodes.length; i += 1) {
      const el = nodes[i]!;
      el.classList.toggle('speaking', isSpeaking);
      if (!isSpeaking) el.style.setProperty('--speak-level', '0');
    }
    if (!isSpeaking) {
      lastSpeakLevelByPeer.set(peerId, '0');
      pendingSpeakLevels.delete(peerId);
    }
  }

  function updateLevel(peerId: string, level: number): void {
    const q = Math.round(level * 50) / 50;
    const val = q <= 0 ? '0' : q.toFixed(2);
    if (lastSpeakLevelByPeer.get(peerId) === val && !pendingSpeakLevels.has(peerId)) return;
    pendingSpeakLevels.set(peerId, val);
    scheduleFlush();
  }

  function updateMicMeter(pct: number): void {
    pendingMicMeterPct = pct;
    scheduleFlush();
  }

  function reset(): void {
    if (speakLevelRafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(speakLevelRafId);
      speakLevelRafId = 0;
    }
    speakingDomCache.clear();
    pendingSpeakLevels.clear();
    lastSpeakLevelByPeer.clear();
    pendingMicMeterPct = null;
    lastMicMeterPct = -1;
    speakingDomDirty = true;
  }

  return {
    markDirty,
    markDirtyAndSync,
    updateSpeaking,
    updateLevel,
    updateMicMeter,
    reset,
  };
}

export function createPwaInstallController(deps: {
  platform: 'web' | 'desktop';
  els: AppElements;
  toast: ToastFn;
}) {
  const { platform, els, toast } = deps;
  let deferredPwaPrompt: (() => Promise<'accepted' | 'dismissed' | void>) | null = null;
  let pendingPwaUpdateApply: (() => void) | null = null;
  let pwaInstalledNotified = false;

  function syncPwaInstallUi(): void {
    const isWeb = platform === 'web';
    const standalone = isWeb && isStandalonePwa();
    const hasNativePrompt = isWeb && !standalone && Boolean(deferredPwaPrompt);
    const showIosHint = isWeb && !standalone && !hasNativePrompt && isIosDevice();
    els.webPwaInstallRow.classList.toggle('hidden', !hasNativePrompt);
    els.btnTopbarPwaInstall.classList.toggle('hidden', !hasNativePrompt);
    els.hubPwaInstallBtn.classList.toggle('hidden', !hasNativePrompt && !showIosHint);
    els.hubPwaInstallLabel.textContent = showIosHint
      ? 'Adicionar à Tela de Início'
      : 'Instalar como Aplicativo';
  }

  function bind(): () => void {
    if (platform !== 'web') {
      syncPwaInstallUi();
      return () => {};
    }

    const onPwaInstallable = (ev: Event): void => {
      const detail = (
        ev as CustomEvent<{ prompt?: () => Promise<'accepted' | 'dismissed' | void> }>
      ).detail;
      if (detail && typeof detail.prompt === 'function') {
        deferredPwaPrompt = detail.prompt;
        syncPwaInstallUi();
      }
    };
    const onPwaInstalled = (): void => {
      deferredPwaPrompt = null;
      syncPwaInstallUi();
      if (!pwaInstalledNotified) {
        pwaInstalledNotified = true;
        toast(
          'RiDisc instalado! Agora você pode abrir direto como aplicativo.',
          'ok',
          4500
        );
      }
    };
    const onPwaUpdate = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ applyUpdate?: () => void }>).detail;
      pendingPwaUpdateApply =
        detail && typeof detail.applyUpdate === 'function'
          ? detail.applyUpdate
          : () => window.location.reload();
      els.pwaUpdateBanner.classList.remove('hidden');
    };
    const onDisplayModeChange = (): void => {
      syncPwaInstallUi();
    };

    const standaloneMql = window.matchMedia?.('(display-mode: standalone)') ?? null;
    const overlayMql = window.matchMedia?.('(display-mode: window-controls-overlay)') ?? null;

    window.addEventListener('ridisc:pwa-installable', onPwaInstallable);
    window.addEventListener('ridisc:pwa-installed', onPwaInstalled);
    window.addEventListener('appinstalled', onPwaInstalled);
    window.addEventListener('ridisc:pwa-update', onPwaUpdate);
    standaloneMql?.addEventListener?.('change', onDisplayModeChange);
    overlayMql?.addEventListener?.('change', onDisplayModeChange);

    const handlePwaInstallClick = async (): Promise<void> => {
      if (isStandalonePwa()) {
        syncPwaInstallUi();
        return;
      }
      if (deferredPwaPrompt) {
        const invokePrompt = deferredPwaPrompt;
        deferredPwaPrompt = null;
        syncPwaInstallUi();
        try {
          const outcome = await invokePrompt();
          if (outcome === 'accepted') {
            onPwaInstalled();
          }
        } catch {
          toast('Não foi possível abrir o instalador do aplicativo.', 'warn');
        }
        return;
      }
      if (isIosDevice()) {
        toast(
          'No Safari, toque em Compartilhar e escolha "Adicionar à Tela de Início".',
          'info',
          6500
        );
      }
    };

    const onInstallBtnClick = (): void => {
      void handlePwaInstallClick();
    };
    const onApplyUpdateClick = (): void => {
      els.pwaUpdateBanner.classList.add('hidden');
      const apply = pendingPwaUpdateApply;
      pendingPwaUpdateApply = null;
      if (apply) {
        apply();
      } else {
        window.location.reload();
      }
    };

    els.btnPwaInstall.addEventListener('click', onInstallBtnClick);
    els.btnTopbarPwaInstall.addEventListener('click', onInstallBtnClick);
    els.hubPwaInstallBtn.addEventListener('click', onInstallBtnClick);
    els.btnPwaApplyUpdate.addEventListener('click', onApplyUpdateClick);

    syncPwaInstallUi();
    window.dispatchEvent(new CustomEvent('ridisc:pwa-ready'));

    return () => {
      window.removeEventListener('ridisc:pwa-installable', onPwaInstallable);
      window.removeEventListener('ridisc:pwa-installed', onPwaInstalled);
      window.removeEventListener('appinstalled', onPwaInstalled);
      window.removeEventListener('ridisc:pwa-update', onPwaUpdate);
      standaloneMql?.removeEventListener?.('change', onDisplayModeChange);
      overlayMql?.removeEventListener?.('change', onDisplayModeChange);
      els.btnPwaInstall.removeEventListener('click', onInstallBtnClick);
      els.btnTopbarPwaInstall.removeEventListener('click', onInstallBtnClick);
      els.hubPwaInstallBtn.removeEventListener('click', onInstallBtnClick);
      els.btnPwaApplyUpdate.removeEventListener('click', onApplyUpdateClick);
    };
  }

  return { syncUi: syncPwaInstallUi, bind };
}
