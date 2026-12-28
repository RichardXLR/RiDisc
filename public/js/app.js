import {
  AVATAR_COLORS,
  MAX_FILE_SIZE,
  compressAvatarFile,
  compressImageFile,
  escapeHtml,
  formatEta,
  formatFileSize,
  formatFullTimestamp,
  formatMessageText,
  formatTime,
  formatTransferSpeed,
  generateDefaultName,
  generateFileId,
  generateMsgId,
  generatePeerId,
  getFileExtBadge,
  getInitials,
  isValidAvatarUrl,
} from './utils.js';
import { AudioEngine } from './audio.js';
import {
  SignalingClient,
  createRoomWithPassword,
  joinRoomWithPassword,
} from './signaling.js';
import { RTCMesh, SCREEN_PRESETS } from './rtc.js';
import { FileTransferManager } from './file-transfer.js';
import { initThemeStudio } from './theme.js';

// ---------------------------------------------------------------------------
// Static Channel Definitions (Chat Geral + Chamada de Voz dentro de cada sala)
// ---------------------------------------------------------------------------
const SESSION_ROOM_KEY = 'ridisc_session_room';
const MAX_NAME_LEN = 16;

const TEXT_CHANNELS = [
  { id: 'geral', name: 'geral', topic: 'Chat geral em tempo real via WebRTC P2P' },
];

const VOICE_CHANNELS = [
  { id: 'voz-principal', name: 'Chamada de Voz' },
];

const QUICK_EMOJIS = [
  '👍', '🔥', '😂', '❤️', '🚀', '👀',
  '🎉', '👏', '😮', '🤝', '💯', '⚡',
  '🎮', '🎧', '💻', '🧠', '✅', '❌',
];

const HOVER_REACTIONS = ['👍', '🔥', '😂', '❤️'];

// ---------------------------------------------------------------------------
// Safe Storage Helpers (quota-safe persistence for all user preferences)
// ---------------------------------------------------------------------------
function loadStorage(key, fallback = null) {
  try {
    const val = localStorage.getItem(key);
    return val === null ? fallback : val;
  } catch {
    return fallback;
  }
}

function saveStorage(key, val) {
  try {
    if (val === null || val === undefined) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, String(val));
    }
    return true;
  } catch {
    return false;
  }
}

function removeStorage(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

function loadNumber(key, fallback, min, max) {
  const raw = loadStorage(key);
  if (raw === null) return fallback;
  const v = Number(raw);
  return Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback;
}

function normalizePeerKey(name) {
  return String(name || '').trim().toLowerCase();
}

function loadSavedPeerVolumes() {
  try {
    const raw = JSON.parse(loadStorage('lc_peer_volumes', '{}') || '{}');
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const out = {};
      for (const [k, v] of Object.entries(raw)) {
        const num = Number(v);
        if (k && Number.isFinite(num)) {
          out[k] = Math.max(0, Math.min(2.5, num));
        }
      }
      return out;
    }
  } catch {
    // ignore
  }
  return {};
}

// ---------------------------------------------------------------------------
// One-Time Audio v2 Migration (unlocks loud broadcast defaults for existing users)
// ---------------------------------------------------------------------------
const AUDIO_V2_DEFAULTS = {
  studioMode: true,
  voiceBoost: true,
  micGain: 2.2,
  outputVolume: 1.35,
};

if (loadStorage('lc_audio_v2') !== '1') {
  saveStorage('lc_studio', '1');
  saveStorage('lc_voice_boost', '1');
  saveStorage('lc_mic_gain', String(AUDIO_V2_DEFAULTS.micGain));
  saveStorage('lc_out_vol', String(AUDIO_V2_DEFAULTS.outputVolume));
  saveStorage('lc_audio_v2', '1');
  saveStorage('lc_audio_v3', '1');
} else if (loadStorage('lc_audio_v3') !== '1') {
  saveStorage('lc_studio', '1');
  saveStorage('lc_audio_v3', '1');
}

if (loadStorage('lc_audio_v4') !== '1') {
  saveStorage('lc_ns_enabled', '1');
  saveStorage('lc_voice_isolation', '1');
  saveStorage('lc_studio', '1');
  saveStorage('lc_sfx', '1');
  saveStorage('lc_ns_mode', 'fidelity');
  saveStorage('lc_audio_v4', '1');
}

// ---------------------------------------------------------------------------
// Application State
// ---------------------------------------------------------------------------
const state = {
  joined: false,
  peerId: generatePeerId(),
  room: '',
  roomName: 'Sala RiDisc',
  roomToken: '',
  roomPassword: '',
  hubMode: 'create', // 'create' | 'join'
  profile: {
    name: (loadStorage('lc_name') || generateDefaultName()).trim().slice(0, MAX_NAME_LEN) || generateDefaultName(),
    color: (() => {
      const saved = loadStorage('lc_color', '');
      return /^#[0-9a-fA-F]{6}$/.test(saved) ? saved : AVATAR_COLORS[0];
    })(),
    avatar: (() => {
      const saved = loadStorage('lc_avatar', '');
      return isValidAvatarUrl(saved) ? saved : null;
    })(),
    voiceChannel: null,
    muted: false,
    deafened: false,
    screenSharing: false,
    micAvailable: true,
    stateSeq: 1,
  },
  prevMutedBeforeDeafen: false,
  isStartingScreen: false,
  screenStartedAt: 0,

  viewMode: 'voice', // centered audio & screen stage
  activeTextChannel: 'geral',
  activeDmPeerId: null, // null = #geral | remotePeerId = Chat Privado
  selectedMemberPeerId: null, // expanded member row showing "Chat Privado"
  dmPeerProfiles: new Map(), // peerId -> { name, color, avatar }
  activeVoiceView: 'voz-principal',
  sideChatOpen: loadStorage('lc_sidechat_open') === '1',
  membersOpen: loadStorage('lc_members_open') !== '0',

  peers: new Map(), // peerId -> profile
  peerPings: new Map(), // peerId -> { state, rttMs }
  speakingPeers: new Set(),
  remoteVoiceStreams: new Map(),
  remoteScreenStreams: new Map(),
  remoteAudioEls: new Map(),
  peerVolumes: new Map(),
  savedPeerVolumes: loadSavedPeerVolumes(),

  rawMicStream: null,
  voiceProcessor: null,
  localVoiceStream: null,
  localScreenStream: null,
  selectedScreenPreset: 'ultra',
  watchingStreamPeerId: null, // 'local' | remotePeerId | null
  theaterMinimized: false,
  streamMuted: loadStorage('lc_stream_muted') === '1',
  streamVolume: loadNumber('lc_stream_vol', 1, 0, 1),
  streamFit: loadStorage('lc_stream_fit') === 'fill' ? 'fill' : 'contain',
  screenIncludeAudio: loadStorage('lc_screen_audio') !== '0',

  messages: new Map(), // msgId -> msg
  deletedMsgIds: new Set(),
  chatAudioChunks: new Map(), // msgId -> { total, parts[] }
  unreadCounts: new Map(),
  typingPeers: new Map(), // peerId -> { name, channel, expiresAt }
  replyTo: null,
  pendingImage: null,
  pendingFile: null,

  recording: {
    active: false,
    recorder: null,
    stream: null,
    chunks: [],
    startedAt: 0,
    timer: null,
    peaks: [],
    audioCtx: null,
    analyser: null,
    rafId: 0,
    cancelled: false,
  },
  activeAudioPlayer: {
    msgId: null,
    audio: null,
    speed: 1,
  },

  audioSettings: {
    deviceId: loadStorage('lc_device_id', ''),
    studioMode: loadStorage('lc_studio') !== '0',
    voiceBoost: loadStorage('lc_voice_boost') !== '0',
    micGain: loadNumber('lc_mic_gain', AUDIO_V2_DEFAULTS.micGain, 0, 4),
    outputVolume: loadNumber('lc_out_vol', AUDIO_V2_DEFAULTS.outputVolume, 0, 2.5),
    soundsEnabled: loadStorage('lc_sfx') !== '0',
    nsEnabled: loadStorage('lc_ns_enabled') !== '0',
    nsIntensity: loadNumber('lc_ns_intensity', 0.85, 0, 1),
    nsMode: (() => {
      const m = loadStorage('lc_ns_mode', 'fidelity');
      return ['adaptive', 'fidelity', 'balanced'].includes(m) ? m : 'fidelity';
    })(),
    voiceIsolation: loadStorage('lc_voice_isolation') !== '0',
  },

  micTestActive: false,
  abMode: 'processed',
  nsStatus: { status: 'disabled' },

  serverMeta: {
    mode: 'memory',
    region: 'local',
    rttMs: 0,
    status: 'connecting',
  },
};

const audio = new AudioEngine();
audio.setSoundsEnabled(state.audioSettings.soundsEnabled);

let signaling = null;
let rtc = null;
let lastTypingBroadcast = 0;
let statsInterval = null;
let diagRefreshTimer = null;

const fileTransfer = new FileTransferManager({
  localPeerId: state.peerId,
  getRtc: () => rtc,
  onUpdate: (fileId, st) => updateFileCardDOM(fileId, st),
  onToast: (msg, variant, dur) => toast(msg, variant, dur),
});
let settingsNameTimer = null;
let micReacquireSeq = 0;
let themeStudio = null;

// ---------------------------------------------------------------------------
// DOM References
// ---------------------------------------------------------------------------
const $ = (id) => document.getElementById(id);

const els = {
  btnRoomCopyPass: $('btn-room-copy-pass'),
  btnSwitchRoom: $('btn-switch-room'),
  chatUnreadBadge: $('chat-unread-badge'),
  btnTopSettings: $('btn-top-settings'),
  btnToggleMembers: $('btn-toggle-members'),
  membersDmBadge: $('members-dm-badge'),

  roomHub: $('room-hub'),
  hubAvatarBtn: $('hub-avatar-btn'),
  hubAvatarPreview: $('hub-avatar-preview'),
  hubAvatarInput: $('hub-avatar-input'),
  hubName: $('hub-name'),
  hubModeTabs: $('hub-mode-tabs'),
  hubRoomForm: $('hub-room-form'),
  hubRoomNameWrap: $('hub-room-name-wrap'),
  hubRoomName: $('hub-room-name'),
  hubPassLabel: $('hub-pass-label'),
  hubRoomPassword: $('hub-room-password'),
  btnToggleHubPass: $('btn-toggle-hub-pass'),
  hubError: $('hub-error'),
  btnHubSubmit: $('btn-hub-submit'),

  voiceStage: $('voice-stage'),
  screenTheater: $('screen-theater'),
  theaterStreamerName: $('theater-streamer-name'),
  theaterSwitcher: $('theater-switcher'),
  screenVideo: $('screen-video'),
  selfPreviewBanner: $('self-preview-banner'),
  btnStreamMute: $('btn-stream-mute'),
  streamVolume: $('stream-volume'),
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
  btnVcScreen: $('btn-vc-screen'),
  vcScreenLabel: $('vc-screen-label'),
  btnVcSidechat: $('btn-vc-sidechat'),
  btnVcLeave: $('btn-vc-leave'),

  chatStage: $('chat-stage'),
  chatDropOverlay: $('chat-drop-overlay'),
  chatDropTitle: $('chat-drop-title'),
  btnChatBackGeral: $('btn-chat-back-geral'),
  sidechatHash: $('sidechat-hash'),
  sidechatDmAvatar: $('sidechat-dm-avatar'),
  sidechatTitleText: $('sidechat-title-text'),
  sidechatDmBadge: $('sidechat-dm-badge'),
  btnCloseSidechat: $('btn-close-sidechat'),
  chatMessages: $('chat-messages'),
  typingBar: $('typing-bar'),
  replyBanner: $('reply-banner'),
  replyAuthor: $('reply-author'),
  replySnippet: $('reply-snippet'),
  imagePreviewBar: $('image-preview-bar'),
  imagePreviewThumb: $('image-preview-thumb'),
  filePreviewBar: $('file-preview-bar'),
  filePreviewExt: $('file-preview-ext'),
  filePreviewName: $('file-preview-name'),
  filePreviewSize: $('file-preview-size'),
  chatFileInput: $('chat-file-input'),
  chatInput: $('chat-input'),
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

  // Modals
  modalScreen: $('modal-screen'),
  screenErrorBanner: $('screen-error-banner'),
  screenPresetGrid: $('screen-preset-grid'),
  screenAudioToggle: $('screen-audio-toggle'),

  modalSettings: $('modal-settings'),
  settingsAvatarBtn: $('settings-avatar-btn'),
  settingsAvatarPreview: $('settings-avatar-preview'),
  settingsAvatarInput: $('settings-avatar-input'),
  btnSettingsAvatarPick: $('btn-settings-avatar-pick'),
  btnSettingsAvatarRemove: $('btn-settings-avatar-remove'),
  settingsName: $('settings-name'),
  settingsColors: $('settings-colors'),
  settingsMicSelect: $('settings-mic-select'),
  settingsMicGain: $('settings-mic-gain'),
  settingsMicGainVal: $('settings-mic-gain-val'),
  settingsOutVol: $('settings-out-vol'),
  settingsOutVolVal: $('settings-out-vol-val'),
  settingsMicMeter: $('settings-mic-meter'),
  optVoiceBoost: $('opt-voice-boost'),
  optStudio: $('opt-studio'),
  optSfx: $('opt-sfx'),
  nsStatusPill: $('ns-status-pill'),
  nsStatusDot: $('ns-status-dot'),
  nsStatusText: $('ns-status-text'),
  optNsEnabled: $('opt-ns-enabled'),
  nsControlsBody: $('ns-controls-body'),
  nsModeGroup: $('ns-mode-group'),
  settingsNsIntensity: $('settings-ns-intensity'),
  settingsNsIntensityVal: $('settings-ns-intensity-val'),
  optVoiceIsolation: $('opt-voice-isolation'),
  btnMicTest: $('btn-mic-test'),
  abCompareGroup: $('ab-compare-group'),
  nsTelemetry: $('ns-telemetry'),
  settingsNetDot: $('settings-net-dot'),
  settingsNetText: $('settings-net-text'),
  btnSettingsDiag: $('btn-settings-diag'),

  modalDiag: $('modal-diag'),
  diagSummary: $('diag-summary'),
  diagPeers: $('diag-peers'),
  turnForm: $('turn-form'),
  turnUrl: $('turn-url'),
  turnUser: $('turn-user'),
  turnPass: $('turn-pass'),

  modalLightbox: $('modal-lightbox'),
  lightboxImg: $('lightbox-img'),
};

// ---------------------------------------------------------------------------
// Toast, Avatar & Peer Volume Helpers
// ---------------------------------------------------------------------------
function toast(message, variant = 'info', duration = 3200) {
  const el = document.createElement('div');
  el.className = `toast toast--${variant}`;
  el.textContent = message;
  els.toastContainer.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.2s ease';
    setTimeout(() => el.remove(), 220);
  }, duration);
}

function renderAvatarInner(name, avatar) {
  if (isValidAvatarUrl(avatar)) {
    return `<img class="avatar-img" src="${escapeHtml(avatar)}" alt="${escapeHtml(name)}" />`;
  }
  return escapeHtml(getInitials(name));
}

function renderAvatarPickerPreview(previewEl, pickBtn, removeBtn, { name, color, avatar }) {
  if (!previewEl) return;
  const hasAvatar = isValidAvatarUrl(avatar);
  previewEl.style.background = color || AVATAR_COLORS[0];
  previewEl.innerHTML = renderAvatarInner(name || '?', hasAvatar ? avatar : null);
  if (pickBtn) pickBtn.textContent = hasAvatar ? 'Alterar foto' : 'Escolher imagem';
  if (removeBtn) removeBtn.classList.toggle('hidden', !hasAvatar);
}

function syncAvatarPickers(overrideName = null) {
  const profileView = {
    name: overrideName !== null ? overrideName : state.profile.name,
    color: state.profile.color,
    avatar: state.profile.avatar,
  };
  renderAvatarPickerPreview(els.hubAvatarPreview, null, null, {
    ...profileView,
    name:
      overrideName !== null
        ? overrideName
        : els.hubName?.value?.trim() || state.profile.name,
  });
  renderAvatarPickerPreview(
    els.settingsAvatarPreview,
    els.btnSettingsAvatarPick,
    els.btnSettingsAvatarRemove,
    {
      ...profileView,
      name:
        overrideName !== null
          ? overrideName
          : !els.modalSettings.classList.contains('hidden') && els.settingsName.value.trim()
            ? els.settingsName.value.trim()
            : state.profile.name,
    }
  );
}

function savePeerVolumesMap() {
  const entries = Object.entries(state.savedPeerVolumes);
  if (entries.length > 100) {
    state.savedPeerVolumes = Object.fromEntries(entries.slice(-100));
  }
  saveStorage('lc_peer_volumes', JSON.stringify(state.savedPeerVolumes));
}

function getPeerVolume(peerId) {
  if (state.peerVolumes.has(peerId)) {
    return state.peerVolumes.get(peerId);
  }
  const peer = state.peers.get(peerId);
  const key = normalizePeerKey(peer?.name);
  if (key && Object.prototype.hasOwnProperty.call(state.savedPeerVolumes, key)) {
    const saved = state.savedPeerVolumes[key];
    state.peerVolumes.set(peerId, saved);
    return saved;
  }
  return 1;
}

function setPeerVolume(peerId, vol) {
  const clamped = Math.max(0, Math.min(2.5, Number(vol)));
  if (!Number.isFinite(clamped)) return;
  state.peerVolumes.set(peerId, clamped);
  const peer = state.peers.get(peerId);
  const key = normalizePeerKey(peer?.name);
  if (key) {
    state.savedPeerVolumes[key] = clamped;
    savePeerVolumesMap();
  }
}

// ---------------------------------------------------------------------------
// URL Cleanup & Access Gate Lifecycle
// ---------------------------------------------------------------------------
function cleanRoomFromUrl() {
  try {
    const url = new URL(window.location.href);
    const debugVal = url.searchParams.get('debug');
    const cleanSearch = debugVal !== null ? `?debug=${encodeURIComponent(debugVal)}` : '';
    const target = `/${cleanSearch}${url.hash || ''}`;
    if (url.pathname !== '/' || url.search !== cleanSearch) {
      window.history.replaceState(null, '', target);
    }
  } catch {
    // ignore
  }
}

// ---------------------------------------------------------------------------
// Direct-Entry Room Hub & Session Lifecycle (Create / Join with Password)
// ---------------------------------------------------------------------------
function saveSessionRoom({ roomId, roomName, roomToken, password = '' }) {
  try {
    sessionStorage.setItem(
      SESSION_ROOM_KEY,
      JSON.stringify({ roomId, roomName, roomToken, password })
    );
  } catch {
    // ignore
  }
}

function loadSessionRoom() {
  try {
    const raw = JSON.parse(sessionStorage.getItem(SESSION_ROOM_KEY) || 'null');
    if (raw && raw.roomId && raw.roomToken) return raw;
  } catch {
    // ignore
  }
  return null;
}

function clearSessionRoom() {
  try {
    sessionStorage.removeItem(SESSION_ROOM_KEY);
  } catch {
    // ignore
  }
}

function setHubMode(mode) {
  state.hubMode = mode === 'join' ? 'join' : 'create';
  const isCreate = state.hubMode === 'create';
  els.hubModeTabs?.querySelectorAll('[data-hub-mode]').forEach((btn) => {
    const active = btn.dataset.hubMode === state.hubMode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  els.hubRoomNameWrap?.classList.toggle('hidden', !isCreate);
  if (els.hubPassLabel) {
    els.hubPassLabel.textContent = isCreate
      ? 'Crie uma senha para a sala'
      : 'Senha da sala';
  }
  if (els.hubRoomPassword) {
    els.hubRoomPassword.placeholder = isCreate
      ? 'Digite a senha que os amigos vão usar...'
      : 'Digite a senha criada pelo anfitrião...';
  }
  if (els.btnHubSubmit) {
    els.btnHubSubmit.textContent = isCreate ? 'Criar e Entrar na Sala' : 'Entrar na Sala';
  }
  els.hubError?.classList.add('hidden');
}

function showHubError(message) {
  if (!els.hubError) return;
  els.hubError.textContent = message;
  els.hubError.classList.remove('hidden', 'is-shake');
  void els.hubError.offsetWidth;
  els.hubError.classList.add('is-shake');
  els.hubRoomPassword?.focus();
}

function disconnectFromRoom(errorMessage = '') {
  stopActiveAudioPlayback();
  cancelAudioRecording();
  clearSessionRoom();

  if (signaling) {
    signaling.stop(true);
    signaling = null;
  }
  if (state.profile.voiceChannel) {
    leaveVoiceChannel({ silent: true });
  }
  if (rtc) {
    rtc.destroy();
    rtc = null;
  }

  state.joined = false;
  state.room = '';
  state.roomName = 'Sala RiDisc';
  state.roomToken = '';
  state.roomPassword = '';
  state.peers.clear();
  state.peerPings.clear();
  state.speakingPeers.clear();
  state.remoteVoiceStreams.clear();
  state.remoteScreenStreams.clear();
  state.messages.clear();
  state.deletedMsgIds.clear();
  state.chatAudioChunks.clear();
  state.unreadCounts.clear();
  state.typingPeers.clear();
  state.activeDmPeerId = null;
  state.selectedMemberPeerId = null;
  state.dmPeerProfiles.clear();
  state.activeTextChannel = 'geral';
  state.watchingStreamPeerId = null;
  state.theaterMinimized = false;
  clearAllRemoteAudioEls();

  if (els.hubName) els.hubName.value = state.profile.name;
  syncAvatarPickers(state.profile.name);
  renderAll();

  if (errorMessage) {
    showHubError(errorMessage);
  }
}

function connectToRoom({ roomId, roomName = 'Sala RiDisc', roomToken, password = '' }) {
  if (!roomId || !roomToken) {
    disconnectFromRoom('Informe a senha para entrar ou criar uma sala.');
    return;
  }

  stopActiveAudioPlayback();
  cancelAudioRecording();

  if (signaling) {
    signaling.stop(false);
    signaling = null;
  }
  if (state.profile.voiceChannel) {
    leaveVoiceChannel({ silent: true });
  }
  if (rtc) {
    rtc.destroy();
    rtc = null;
  }

  state.room = roomId;
  state.roomName = roomName || 'Sala RiDisc';
  state.roomToken = roomToken;
  state.roomPassword = password || '';
  saveSessionRoom({ roomId, roomName: state.roomName, roomToken, password: state.roomPassword });

  state.peers.clear();
  state.peerPings.clear();
  state.remoteVoiceStreams.clear();
  state.remoteScreenStreams.clear();
  state.messages.clear();
  state.deletedMsgIds.clear();
  state.chatAudioChunks.clear();
  state.unreadCounts.clear();
  state.typingPeers.clear();
  state.activeDmPeerId = null;
  state.selectedMemberPeerId = null;
  state.dmPeerProfiles.clear();
  state.activeTextChannel = 'geral';
  state.watchingStreamPeerId = null;
  state.theaterMinimized = false;
  clearAllRemoteAudioEls();

  const customIce = loadSavedTurnConfig();

  signaling = new SignalingClient({
    room: state.room,
    roomName: state.roomName,
    peerId: state.peerId,
    roomToken: state.roomToken,
    getProfile: () => ({ ...state.profile }),
    onPeers: handleSignalingPeers,
    onSignals: (signals) => rtc?.handleSignals(signals),
    onMessages: handleIncomingMessages,
    onMeta: (meta) => {
      state.serverMeta = { ...state.serverMeta, ...meta };
      if (meta.roomName) state.roomName = meta.roomName;
      renderNetworkStatus();
    },
    onStatus: (status) => {
      state.serverMeta.status = status;
      renderNetworkStatus();
    },
    onUnauthorized: () =>
      disconnectFromRoom('Sessão da sala encerrada. Digite a senha para entrar novamente.'),
  });

  rtc = new RTCMesh({
    localPeerId: state.peerId,
    signaling,
    getLocalProfile: () => ({ ...state.profile }),
    getRecentMessages: (remotePeerId) => getRecentMessagesForPeer(remotePeerId).slice(-30),
    onDataMessage: handleP2PDataMessage,
    onPeerStateChange: handlePeerStateChange,
    onRemoteVoiceStream: handleRemoteVoiceStream,
    onRemoteScreenStream: handleRemoteScreenStream,
    onPeerConnectionChange: handlePeerConnectionChange,
    onFileData: (pid, buf) => fileTransfer.handleBinaryChunk(pid, buf),
    onFileChannelClose: (pid) => fileTransfer.handlePeerDisconnected(pid),
    customIceServers: customIce,
  });

  state.joined = true;
  signaling.start();

  renderAll();
  toast(
    state.roomPassword
      ? `Conectado à ${state.roomName}! Compartilhe a senha para outros entrarem.`
      : `Conectado à ${state.roomName}!`,
    'ok'
  );
  joinVoiceChannel('voz-principal');
}

function bumpStateSeq() {
  state.profile.stateSeq = (state.profile.stateSeq || 0) + 1;
}

function broadcastProfileUpdate() {
  bumpStateSeq();
  rtc?.broadcastState();
  signaling?.syncNow('sync');
  renderVoiceStage();
  renderMembers();
  if (state.messages.size > 0) {
    renderChatMessages({ stickBottom: false });
  }
}

function handleSignalingPeers(peerList) {
  const seenRemote = new Set();
  let visualProfileChanged = false;

  for (const p of peerList) {
    if (p.peerId === state.peerId) continue;
    seenRemote.add(p.peerId);
    const prev = state.peers.get(p.peerId);
    const incomingSeq = Number(p.stateSeq) || 0;
    const prevSeq = Number(prev?.stateSeq) || 0;
    if (!prev || incomingSeq >= prevSeq) {
      const next = { ...prev, ...p, stateSeq: incomingSeq };
      if (
        prev &&
        (prev.avatar !== next.avatar || prev.color !== next.color || prev.name !== next.name)
      ) {
        visualProfileChanged = true;
      }
      state.peers.set(p.peerId, next);
      if (state.remoteAudioEls.has(p.peerId)) {
        updateRemotePeerOutputGain(p.peerId);
      }
    }
  }

  rtc?.reconcilePeers(peerList);

  // Prune peers removed from both signaling and WebRTC
  for (const pid of Array.from(state.peers.keys())) {
    if (!seenRemote.has(pid) && !rtc?.peers.has(pid)) {
      state.peers.delete(pid);
      state.peerPings.delete(pid);
      state.speakingPeers.delete(pid);
      cleanupRemotePeerMedia(pid);
    }
  }

  renderChannels();
  renderMembers();
  renderVoiceStage();
  renderNetworkStatus();
  if (visualProfileChanged && state.messages.size > 0) {
    renderChatMessages({ stickBottom: false });
  }
}

function handlePeerStateChange(peerId, profile) {
  let visualProfileChanged = false;
  if (!profile) {
    state.peers.delete(peerId);
    state.peerPings.delete(peerId);
    state.speakingPeers.delete(peerId);
    cleanupRemotePeerMedia(peerId);
  } else {
    const prev = state.peers.get(peerId);
    const next = { ...prev, ...profile };
    if (
      prev &&
      (prev.avatar !== next.avatar || prev.color !== next.color || prev.name !== next.name)
    ) {
      visualProfileChanged = true;
    }
    state.peers.set(peerId, next);
    if (state.remoteAudioEls.has(peerId)) {
      updateRemotePeerOutputGain(peerId);
    }
    if (
      prev?.voiceChannel !== profile.voiceChannel &&
      profile.voiceChannel &&
      profile.voiceChannel === state.profile.voiceChannel
    ) {
      audio.play('join');
    }
  }
  renderChannels();
  renderMembers();
  renderVoiceStage();
  if (visualProfileChanged && state.messages.size > 0) {
    renderChatMessages({ stickBottom: false });
  }
}

function handlePeerConnectionChange(peerId, connState, rttMs) {
  state.peerPings.set(peerId, { state: connState, rttMs });
  renderNetworkStatus();
  renderVoiceStage();
}

function handleP2PDataMessage(fromPeerId, msg) {
  if (!msg || !msg.type) return;
  if (fileTransfer.handleControlMessage(fromPeerId, msg)) return;

  if (msg.type === 'chat' && msg.message) {
    handleIncomingMessages([msg.message]);
  } else if (msg.type === 'chat-chunk' && msg.msgId && typeof msg.chunk === 'string') {
    const total = Math.max(1, Math.min(200, Number(msg.total) || 1));
    const idx = Number(msg.index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= total) return;
    let acc = state.chatAudioChunks.get(msg.msgId);
    if (!acc) {
      acc = { total, received: 0, parts: new Array(total) };
      state.chatAudioChunks.set(msg.msgId, acc);
    }
    if (acc.parts[idx] === undefined) {
      acc.parts[idx] = msg.chunk;
      acc.received += 1;
    }
    if (acc.received >= acc.total) {
      state.chatAudioChunks.delete(msg.msgId);
      try {
        const parsed = JSON.parse(acc.parts.join(''));
        if (parsed && parsed.id) handleIncomingMessages([parsed]);
      } catch {
        // ignore malformed chunked chat message
      }
    }
  } else if (msg.type === 'chat-delete' && msg.msgId) {
    applyMessageDeleteLocally(msg.msgId, fromPeerId);
  } else if (msg.type === 'history-sync' && Array.isArray(msg.messages)) {
    handleIncomingMessages(msg.messages, { silent: true });
  } else if (msg.type === 'react' && msg.msgId && msg.emoji) {
    applyReactionLocally(msg.msgId, msg.emoji, fromPeerId);
  } else if (msg.type === 'typing' && msg.channel) {
    const peer = state.peers.get(fromPeerId);
    state.typingPeers.set(fromPeerId, {
      name: msg.name || peer?.name || 'Alguém',
      channel: msg.channel,
      expiresAt: Date.now() + 3000,
    });
    renderTypingBar();
  }
}

// ---------------------------------------------------------------------------
// Voice & Screen Share Media Handlers
// ---------------------------------------------------------------------------
function buildMicConstraints() {
  const s = state.audioSettings;
  const studio = Boolean(s.studioMode);
  return {
    audio: {
      deviceId: s.deviceId ? { exact: s.deviceId } : undefined,
      echoCancellation: true,
      noiseSuppression: !s.nsEnabled && !studio,
      autoGainControl: true,
      channelCount: { ideal: studio ? 2 : 1 },
      sampleRate: { ideal: 48000 },
      sampleSize: { ideal: 16 },
    },
    video: false,
  };
}

function configureLocalVoiceTrack(track) {
  if (!track) return;
  track.enabled = !state.profile.muted && !state.profile.deafened;
  try {
    track.contentHint = state.audioSettings.studioMode ? 'music' : 'speech';
  } catch {
    // ignore unsupported contentHint
  }
}

function setLocalMicEnabled(enabled) {
  if (state.localVoiceStream) {
    for (const t of state.localVoiceStream.getAudioTracks()) {
      t.enabled = enabled;
    }
  }
  if (state.rawMicStream) {
    for (const t of state.rawMicStream.getAudioTracks()) {
      t.enabled = enabled;
    }
  }
}

function releaseLocalMic() {
  state.micTestActive = false;
  state.abMode = 'processed';
  state.nsStatus = { status: state.audioSettings.nsEnabled ? 'disabled' : 'disabled' };
  if (state.voiceProcessor) {
    state.voiceProcessor.setMicTest?.(false);
    state.voiceProcessor.destroy();
    state.voiceProcessor = null;
  }
  if (state.rawMicStream) {
    for (const t of state.rawMicStream.getTracks()) t.stop();
    state.rawMicStream = null;
  }
  if (state.localVoiceStream) {
    for (const t of state.localVoiceStream.getTracks()) t.stop();
    state.localVoiceStream = null;
  }
  renderNsUi();
}

function setupProcessedLocalMic(rawStream) {
  state.rawMicStream = rawStream;
  let processor = null;
  try {
    processor = audio.createVoiceProcessor(rawStream, {
      inputGain: state.audioSettings.micGain,
      voiceBoost: state.audioSettings.voiceBoost,
      channelCount: state.audioSettings.studioMode ? 2 : 1,
      nsEnabled: state.audioSettings.nsEnabled,
      nsIntensity: state.audioSettings.nsIntensity,
      nsMode: state.audioSettings.nsMode,
      voiceIsolation: state.audioSettings.voiceIsolation,
      onNsStatus: handleNsStatusUpdate,
    });
  } catch {
    processor = null;
  }

  if (processor && processor.stream && processor.stream.getAudioTracks().length > 0) {
    state.voiceProcessor = processor;
    state.localVoiceStream = processor.stream;
  } else {
    processor?.destroy?.();
    state.voiceProcessor = null;
    state.localVoiceStream = rawStream;
  }

  configureLocalVoiceTrack(rawStream.getAudioTracks()[0]);
  configureLocalVoiceTrack(state.localVoiceStream.getAudioTracks()[0]);
  audio.attachMonitor(state.peerId, state.localVoiceStream, { isLocal: true });
}

async function acquireRawMicStream() {
  try {
    return await navigator.mediaDevices.getUserMedia(buildMicConstraints());
  } catch (err) {
    if (
      state.audioSettings.deviceId &&
      (err?.name === 'OverconstrainedError' || err?.name === 'NotFoundError')
    ) {
      state.audioSettings.deviceId = '';
      saveStorage('lc_device_id', '');
      return navigator.mediaDevices.getUserMedia(buildMicConstraints());
    }
    throw err;
  }
}

async function reacquireLocalMicIfNeeded() {
  if (!state.profile.voiceChannel || (!state.localVoiceStream && !state.rawMicStream)) {
    return;
  }
  const reqId = ++micReacquireSeq;
  try {
    const newRawStream = await acquireRawMicStream();
    if (reqId !== micReacquireSeq || !state.profile.voiceChannel) {
      for (const t of newRawStream.getTracks()) t.stop();
      return;
    }
    releaseLocalMic();
    setupProcessedLocalMic(newRawStream);
    rtc?.setLocalVoiceStream(state.localVoiceStream);
  } catch {
    if (reqId === micReacquireSeq) {
      toast('Não foi possível alternar as configurações de microfone.', 'warn');
    }
  }
}

async function joinVoiceChannel(channelId) {
  audio.ensureContext();
  const prevChannel = state.profile.voiceChannel;

  if (prevChannel === channelId) {
    state.viewMode = 'voice';
    state.activeVoiceView = channelId;
    renderAll();
    return;
  }

  // Acquire microphone only when first entering voice
  if (!state.localVoiceStream) {
    try {
      const rawStream = await acquireRawMicStream();
      if (!state.joined || !state.roomToken) {
        for (const t of rawStream.getTracks()) t.stop();
        return;
      }
      setupProcessedLocalMic(rawStream);
      state.profile.micAvailable = true;
    } catch (err) {
      if (!state.joined || !state.roomToken) return;
      releaseLocalMic();
      state.profile.micAvailable = false;
      state.profile.muted = true;
      toast(
        'Entrou sem microfone (modo ouvinte). Você ainda pode ouvir a sala e transmitir sua tela.',
        'warn',
        4500
      );
    }
  }

  if (!state.joined || !state.roomToken) return;

  state.profile.voiceChannel = channelId;
  bumpStateSeq();
  state.viewMode = 'voice';
  state.activeVoiceView = channelId;

  audio.play('join');

  rtc?.setVoiceBitrate(state.audioSettings.studioMode ? 256_000 : 160_000);
  rtc?.setLocalVoiceStream(state.localVoiceStream);
  rtc?.syncMediaToAllPeers();
  rtc?.broadcastState();
  signaling?.boost(6000);
  signaling?.syncNow('sync');

  renderAll();
}

function leaveVoiceChannel({ silent = false } = {}) {
  if (!state.profile.voiceChannel) return;

  if (state.localScreenStream) {
    stopScreenShare({ silent: true });
  }

  releaseLocalMic();
  audio.detachMonitor(state.peerId);
  state.speakingPeers.delete(state.peerId);

  state.profile.voiceChannel = null;
  state.profile.screenSharing = false;
  bumpStateSeq();
  state.watchingStreamPeerId = null;
  state.theaterMinimized = false;

  // Stop playing all remote voice/screen streams
  for (const pid of Array.from(state.remoteVoiceStreams.keys())) {
    cleanupRemotePeerMedia(pid);
  }
  for (const pid of Array.from(state.remoteScreenStreams.keys())) {
    cleanupRemotePeerMedia(pid);
  }

  rtc?.setLocalVoiceStream(null);
  rtc?.setLocalScreenStream(null);
  rtc?.broadcastState();
  signaling?.syncNow('sync');

  if (!silent) {
    audio.play('leave');
    toast('Você saiu da sala de voz.', 'info');
  }
  renderAll();
}

function toggleMute() {
  audio.ensureContext();
  if (!state.profile.micAvailable && state.profile.voiceChannel) {
    toast('Nenhum microfone disponível neste dispositivo.', 'warn');
    return;
  }
  state.profile.muted = !state.profile.muted;
  if (!state.profile.muted && state.profile.deafened) {
    state.profile.deafened = false;
    applyDeafenToAudioElements();
  }
  setLocalMicEnabled(!state.profile.muted && !state.profile.deafened);
  if (state.profile.muted) {
    state.speakingPeers.delete(state.peerId);
    updateSpeakingDOM(state.peerId, false);
    updateSpeakingLevelDOM(state.peerId, 0);
  }
  audio.play(state.profile.muted ? 'mute' : 'unmute');
  bumpStateSeq();
  rtc?.broadcastState();
  signaling?.syncNow('sync');
  renderControls();
  renderChannels();
  renderVoiceStage();
}

function toggleDeafen() {
  audio.ensureContext();
  state.profile.deafened = !state.profile.deafened;
  if (state.profile.deafened) {
    state.prevMutedBeforeDeafen = state.profile.muted;
    state.profile.muted = true;
  } else {
    state.profile.muted = state.prevMutedBeforeDeafen;
  }

  setLocalMicEnabled(!state.profile.muted && !state.profile.deafened);
  if (state.profile.deafened || state.profile.muted) {
    state.speakingPeers.delete(state.peerId);
    updateSpeakingDOM(state.peerId, false);
    updateSpeakingLevelDOM(state.peerId, 0);
  }
  applyDeafenToAudioElements();
  audio.play(state.profile.deafened ? 'deafen' : 'unmute');
  bumpStateSeq();
  rtc?.broadcastState();
  signaling?.syncNow('sync');
  renderControls();
  renderChannels();
  renderVoiceStage();
}

function computeRemoteVoiceGain(pid) {
  if (state.profile.deafened) return 0;
  const peerVol = getPeerVolume(pid);
  return Math.max(0, Math.min(4.5, peerVol * state.audioSettings.outputVolume));
}

function updateRemotePeerOutputGain(pid) {
  const targetGain = computeRemoteVoiceGain(pid);
  const audioEl = state.remoteAudioEls.get(pid);
  let routedViaWebAudio = false;

  if (typeof audio.setRemoteVoiceGain === 'function') {
    routedViaWebAudio = Boolean(audio.setRemoteVoiceGain(pid, targetGain));
  }

  // If AudioContext became running after initial attach failed or wasn't created, attach now
  if (
    !routedViaWebAudio &&
    audio.ctx?.state === 'running' &&
    typeof audio.attachRemoteVoice === 'function'
  ) {
    const stream = state.remoteVoiceStreams.get(pid);
    if (stream) {
      const res = audio.attachRemoteVoice(pid, stream, targetGain);
      routedViaWebAudio = Boolean(res?.routedViaWebAudio);
    }
  }

  if (routedViaWebAudio) {
    if (audioEl) audioEl.muted = true;
  } else if (audioEl) {
    audioEl.muted = state.profile.deafened;
    audioEl.volume = Math.min(1, targetGain);
  }
}

function applyDeafenToAudioElements() {
  for (const pid of state.remoteAudioEls.keys()) {
    updateRemotePeerOutputGain(pid);
  }
  if (state.watchingStreamPeerId && state.watchingStreamPeerId !== 'local') {
    els.screenVideo.muted = state.profile.deafened || state.streamMuted;
  }
}

function showScreenModalError(html) {
  if (!html) {
    els.screenErrorBanner.classList.add('hidden');
    els.screenErrorBanner.innerHTML = '';
    return;
  }
  els.screenErrorBanner.innerHTML = html;
  els.screenErrorBanner.classList.remove('hidden');
}

async function openScreenShareModal() {
  if (state.isStartingScreen) return;
  if (state.localScreenStream) {
    // Ignore accidental double-click right after starting
    if (performance.now() - state.screenStartedAt < 700) return;
    stopScreenShare();
    return;
  }
  renderScreenPresets();
  els.screenAudioToggle.checked = state.screenIncludeAudio;
  if (!window.isSecureContext) {
    showScreenModalError(
      '<strong>Contexto inseguro (HTTP):</strong> navegadores exigem <code>https://</code> (como na Vercel) ou <code>http://localhost</code> para capturar a tela.'
    );
  } else if (!navigator.mediaDevices?.getDisplayMedia) {
    showScreenModalError(
      '<strong>Captura de tela indisponível neste navegador:</strong> abra o RiDisc no Chrome, Brave, Edge ou Firefox no desktop.'
    );
  } else {
    showScreenModalError('');
  }
  els.modalScreen.classList.remove('hidden');
}

async function attachLocalScreenStream(stream) {
  const videoTrack = stream.getVideoTracks()[0];
  if (!videoTrack || videoTrack.readyState === 'ended') {
    for (const t of stream.getTracks()) t.stop();
    toast('A captura de vídeo foi encerrada pelo sistema antes de iniciar.', 'err', 4500);
    return;
  }

  state.localScreenStream = stream;
  state.screenStartedAt = performance.now();
  state.profile.screenSharing = true;
  bumpStateSeq();
  // Never auto-open full theater — show clickable live preview card in the voice grid
  state.viewMode = 'voice';
  state.activeVoiceView = state.profile.voiceChannel;

  const preset = SCREEN_PRESETS[state.selectedScreenPreset] || SCREEN_PRESETS.ultra;
  const vSettings = videoTrack.getSettings?.() || {};
  const isMonitorCapture = vSettings.displaySurface === 'monitor';

  // IMPORTANT: On Windows WGC/DXGI Entire Screen (`monitor`), calling applyConstraints({ frameRate: { min: 60 } })
  // can restart or terminate desktop capture! Only apply gentle `ideal` frameRate on non-monitor sources if low.
  if (!isMonitorCapture && (!vSettings.frameRate || vSettings.frameRate < 60)) {
    await videoTrack
      .applyConstraints({
        frameRate: { ideal: preset.frameRate },
      })
      .catch(() => {});
  }

  try {
    videoTrack.contentHint = 'motion';
  } catch {
    // ignore unsupported contentHint
  }

  // Ensure screen/system audio stays clean without voice DSP (never force sampleRate/channelCount on Windows WASAPI loopback)
  const screenAudioTrack = stream.getAudioTracks()[0];
  if (screenAudioTrack) {
    try {
      screenAudioTrack.contentHint = 'music';
    } catch {
      // ignore
    }
    screenAudioTrack
      .applyConstraints({
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      })
      .catch(() => {});
  }

  videoTrack.addEventListener('ended', () => {
    // Only stop if this exact stream is still the active local screen stream
    if (state.localScreenStream === stream) {
      stopScreenShare();
    }
  });

  rtc?.setLocalScreenStream(stream, state.selectedScreenPreset);
  rtc?.broadcastState();
  signaling?.boost(6000);
  signaling?.syncNow('sync');

  audio.play('stream-start');
  toast('Transmissão de tela iniciada!', 'ok');
  renderAll();
}

async function startScreenShare() {
  if (state.isStartingScreen) return;
  audio.ensureContext();

  if (!navigator.mediaDevices?.getDisplayMedia) {
    showScreenModalError(
      '<strong>Captura de tela indisponível neste navegador.</strong> Abra <code>' +
        escapeHtml(window.location.href) +
        '</code> no Chrome, Brave, Edge ou Firefox no desktop.'
    );
    return;
  }

  state.isStartingScreen = true;
  const preset = SCREEN_PRESETS[state.selectedScreenPreset] || SCREEN_PRESETS.ultra;
  const includeAudio = els.screenAudioToggle.checked;
  const startedAt = performance.now();

  let stream = null;
  let lastErr = null;
  let audioDroppedFallback = false;

  try {
    // IMPORTANT: Keep primary getDisplayMedia 100% compatible with Windows Entire Screen (WGC/DXGI)
    // and Windows WASAPI system audio loopback:
    // - Do NOT force width/height/resizeMode/cursor/min constraints (can break Entire Screen / DPI monitors)
    // - Do NOT force sampleRate/channelCount on system audio (throws NotReadableError on 44.1kHz/Bluetooth audio)
    // - Do NOT pass selfBrowserSurface:'exclude' which causes picker issues on some Chromium/Brave builds
    const audioConstraint = includeAudio
      ? {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        }
      : false;

    const isUserCancel = (err) => {
      if (!err) return false;
      if (err.name === 'NotAllowedError') return true;
      if (err.name === 'AbortError' && performance.now() - startedAt > 350) return true;
      return false;
    };

    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          frameRate: { ideal: preset.frameRate },
        },
        audio: audioConstraint,
        surfaceSwitching: 'include',
        systemAudio: 'include',
      });
    } catch (err) {
      lastErr = err;
      if (!isUserCancel(err)) {
        // Fallback 1: plain audio:true/false without extended displayMedia options
        try {
          stream = await navigator.mediaDevices.getDisplayMedia({
            video: {
              frameRate: { ideal: preset.frameRate },
            },
            audio: includeAudio ? true : false,
          });
          lastErr = null;
        } catch (err2) {
          lastErr = err2;
          if (!isUserCancel(err2)) {
            // Fallback 2: video-only (critical when Windows WASAPI system audio loopback throws NotReadableError on Entire Screen!)
            try {
              stream = await navigator.mediaDevices.getDisplayMedia({
                video: {
                  frameRate: { ideal: preset.frameRate },
                },
                audio: false,
              });
              lastErr = null;
              audioDroppedFallback = includeAudio;
            } catch (err3) {
              lastErr = err3;
              if (!isUserCancel(err3)) {
                // Fallback 3: bare minimum { video: true, audio: false }
                try {
                  stream = await navigator.mediaDevices.getDisplayMedia({
                    video: true,
                    audio: false,
                  });
                  lastErr = null;
                  audioDroppedFallback = includeAudio;
                } catch (err4) {
                  lastErr = err4;
                }
              }
            }
          }
        }
      }
    }

    if (!stream) {
      const elapsed = performance.now() - startedAt;
      const errName = lastErr?.name || 'Error';
      console.warn('[RiDisc] getDisplayMedia falhou:', errName, lastErr?.message);

      if (errName === 'AbortError' || (errName === 'NotAllowedError' && elapsed > 450)) {
        els.modalScreen.classList.add('hidden');
        toast('Seleção de tela cancelada.', 'info');
        return;
      }

      if (errName === 'NotReadableError') {
        showScreenModalError(
          `<strong>Não foi possível iniciar a captura de tela (${escapeHtml(errName)}).</strong><br>` +
            `Se selecionou <strong>Tela inteira</strong> com áudio do sistema, desmarque a opção de áudio abaixo (ou no seletor do Windows) e clique em <strong>Transmitir</strong> novamente.`
        );
      } else {
        showScreenModalError(
          `<strong>Não foi possível abrir o seletor de tela (${escapeHtml(errName)}).</strong><br>` +
            `Abra <code>${escapeHtml(window.location.href)}</code> no <strong>Chrome, Brave, Edge ou Firefox</strong> no desktop.`
        );
      }
      els.modalScreen.classList.remove('hidden');
      toast('Não foi possível iniciar a captura de tela (veja o aviso no modal).', 'warn', 4500);
      return;
    }

    els.modalScreen.classList.add('hidden');
    showScreenModalError('');

    if (audioDroppedFallback) {
      toast('Tela inteira iniciada sem áudio do sistema (dispositivo de áudio bloqueou captura).', 'warn', 4500);
    }

    // Join voice room after capture succeeds (preserves user gesture above!)
    if (!state.profile.voiceChannel) {
      await joinVoiceChannel(state.activeVoiceView || 'voz-principal');
    }

    await attachLocalScreenStream(stream);
  } finally {
    state.isStartingScreen = false;
  }
}

function stopScreenShare({ silent = false } = {}) {
  if (!state.localScreenStream) return;
  const oldStream = state.localScreenStream;
  state.localScreenStream = null;
  state.profile.screenSharing = false;
  bumpStateSeq();

  for (const t of oldStream.getTracks()) t.stop();

  if (state.watchingStreamPeerId === 'local') {
    state.watchingStreamPeerId = null;
  }

  rtc?.setLocalScreenStream(null);
  rtc?.broadcastState();
  signaling?.syncNow('sync');

  if (!silent) {
    audio.play('stream-stop');
    toast('Transmissão de tela encerrada.', 'info');
  }
  renderAll();
}

function handleRemoteVoiceStream(peerId, stream) {
  if (!stream || stream.getAudioTracks().length === 0) {
    state.remoteVoiceStreams.delete(peerId);
    audio.detachMonitor(peerId);
    audio.detachRemoteVoice?.(peerId);
    const oldEl = state.remoteAudioEls.get(peerId);
    if (oldEl) {
      oldEl.srcObject = null;
      oldEl.remove();
      state.remoteAudioEls.delete(peerId);
    }
    updateSpeakingDOM(peerId, false);
    updateSpeakingLevelDOM(peerId, 0);
    return;
  }

  state.remoteVoiceStreams.set(peerId, stream);
  let audioEl = state.remoteAudioEls.get(peerId);
  if (!audioEl) {
    audioEl = document.createElement('audio');
    audioEl.autoplay = true;
    audioEl.playsInline = true;
    els.remoteAudioContainer.appendChild(audioEl);
    state.remoteAudioEls.set(peerId, audioEl);
  }
  if (audioEl.srcObject !== stream) {
    audioEl.srcObject = stream;
  }

  const targetGain = computeRemoteVoiceGain(peerId);
  const ctx = audio.ensureContext();
  let res = { routedViaWebAudio: false, hasNode: false };
  try {
    if (typeof audio.attachRemoteVoice === 'function') {
      res = audio.attachRemoteVoice(peerId, stream, targetGain) || res;
    }
  } catch {
    res = { routedViaWebAudio: false, hasNode: false };
  }

  if (res.routedViaWebAudio && ctx?.state === 'running') {
    // Muted element keeps Chromium decoding WebRTC audio while Web Audio outputs boosted + limited gain
    audioEl.muted = true;
  } else {
    audioEl.muted = state.profile.deafened;
    audioEl.volume = Math.min(1, targetGain);
    if (ctx && ctx.state !== 'running') {
      ctx
        .resume()
        .then(() => {
          if (ctx.state === 'running' && state.remoteAudioEls.get(peerId) === audioEl) {
            updateRemotePeerOutputGain(peerId);
          }
        })
        .catch(() => {});
    }
  }

  audioEl.play().catch(() => {});
  audio.attachMonitor(peerId, stream, { isLocal: false });
}

function handleRemoteScreenStream(peerId, stream) {
  if (!stream || stream.getVideoTracks().length === 0) {
    state.remoteScreenStreams.delete(peerId);
    if (state.watchingStreamPeerId === peerId) {
      state.watchingStreamPeerId = null;
    }
    renderVoiceStage();
    renderChannels();
    return;
  }

  const wasNew = !state.remoteScreenStreams.has(peerId);
  state.remoteScreenStreams.set(peerId, stream);

  // Never auto-open full transmission — display live preview card until user clicks it
  if (wasNew) {
    const peer = state.peers.get(peerId);
    audio.play('stream-start');
    toast(`${peer?.name || 'Alguém'} está transmitindo a tela — clique na prévia para assistir.`, 'ok', 4200);
  }

  renderVoiceStage();
  renderChannels();
}

function cleanupRemotePeerMedia(peerId) {
  handleRemoteVoiceStream(peerId, null);
  handleRemoteScreenStream(peerId, null);
}

function clearAllRemoteAudioEls() {
  for (const [pid, el] of state.remoteAudioEls) {
    audio.detachMonitor(pid);
    audio.detachRemoteVoice?.(pid);
    el.srcObject = null;
    el.remove();
  }
  state.remoteAudioEls.clear();
  audio.detachAllRemoteVoice?.();
}

function pickFallbackStreamPeerId() {
  if (state.localScreenStream) return 'local';
  const firstRemote = state.remoteScreenStreams.keys().next().value;
  return firstRemote || null;
}

// ---------------------------------------------------------------------------
// Chat Messaging & Reactions
// ---------------------------------------------------------------------------
function getSortedMessages(channelId = null) {
  const arr = Array.from(state.messages.values()).filter(
    (m) => m && !m.deleted && !state.deletedMsgIds.has(m.id)
  );
  const filtered = channelId ? arr.filter((m) => m.channel === channelId) : arr;
  filtered.sort((a, b) => a.ts - b.ts);
  return filtered;
}

function isValidChatAudio(raw) {
  if (!raw || typeof raw !== 'object') return false;
  return (
    typeof raw.dataUrl === 'string' &&
    raw.dataUrl.length <= 2_200_000 &&
    /^data:audio\/(webm|ogg|mp4|mpeg|wav)(?:;[a-z0-9.=+_-]+)*;base64,[A-Za-z0-9+/=]+$/i.test(
      raw.dataUrl
    )
  );
}

function formatAudioDuration(sec = 0) {
  const total = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function getDmChannelId(peerA, peerB) {
  return `dm_${[peerA, peerB].sort().join('__')}`;
}

function isDmChannel(channelId) {
  return typeof channelId === 'string' && channelId.startsWith('dm_');
}

function getDmPartnerPeerId(msgOrChannel) {
  if (!msgOrChannel) return null;
  if (typeof msgOrChannel === 'object') {
    if (msgOrChannel.toPeerId) {
      return msgOrChannel.peerId === state.peerId
        ? msgOrChannel.toPeerId
        : msgOrChannel.peerId;
    }
    return getDmPartnerPeerId(msgOrChannel.channel);
  }
  if (!isDmChannel(msgOrChannel)) return null;
  const parts = msgOrChannel.slice(3).split('__');
  if (parts.length !== 2) return null;
  return parts[0] === state.peerId ? parts[1] : parts[0];
}

function getPeerProfileCached(peerId) {
  const live = state.peers.get(peerId);
  if (live) {
    state.dmPeerProfiles.set(peerId, {
      name: live.name,
      color: live.color,
      avatar: live.avatar || null,
    });
    return live;
  }
  return (
    state.dmPeerProfiles.get(peerId) || {
      peerId,
      name: 'Participante',
      color: AVATAR_COLORS[0],
      avatar: null,
    }
  );
}

function getRecentMessagesForPeer(remotePeerId) {
  const dmCh = remotePeerId ? getDmChannelId(state.peerId, remotePeerId) : null;
  const arr = Array.from(state.messages.values()).filter((m) => {
    if (!m || m.deleted || state.deletedMsgIds.has(m.id)) return false;
    if (!isDmChannel(m.channel) && !m.toPeerId) return true;
    return Boolean(dmCh && m.channel === dmCh);
  });
  arr.sort((a, b) => a.ts - b.ts);
  return arr;
}

function openPrivateChat(targetPeerId) {
  if (!targetPeerId || targetPeerId === state.peerId) return;
  const dmChannel = getDmChannelId(state.peerId, targetPeerId);
  getPeerProfileCached(targetPeerId);

  if (state.activeTextChannel !== dmChannel) {
    clearReply();
  }
  state.activeDmPeerId = targetPeerId;
  state.activeTextChannel = dmChannel;
  state.selectedMemberPeerId = null;
  state.unreadCounts.set(dmChannel, 0);
  state.sideChatOpen = true;
  saveStorage('lc_sidechat_open', '1');

  if (window.innerWidth <= 1024) {
    closeMobileDrawers();
  } else if (window.innerWidth < 1360) {
    state.membersOpen = false;
    saveStorage('lc_members_open', '0');
  }

  renderHeaderAndLayout();
  renderChatHeader();
  renderChannels();
  renderControls();
  renderMembers();
  renderChatMessages({ stickBottom: true, forceScroll: true });
  renderTypingBar();
  els.chatInput.focus();
}

function openGeneralChat() {
  if (state.activeTextChannel !== 'geral') {
    clearReply();
  }
  state.activeDmPeerId = null;
  state.activeTextChannel = 'geral';
  state.unreadCounts.set('geral', 0);

  renderChatHeader();
  renderChannels();
  renderMembers();
  renderChatMessages({ stickBottom: true, forceScroll: true });
  renderTypingBar();
  els.chatInput.focus();
}

function broadcastChatMessageP2P(msg) {
  if (!rtc) return;
  const targetDmPeer = msg.toPeerId || getDmPartnerPeerId(msg);
  const sendObj = (payload) => {
    if (targetDmPeer) {
      rtc.sendToPeerById(targetDmPeer, payload);
    } else {
      rtc.broadcast(payload);
    }
  };

  const serialized = JSON.stringify(msg);
  // Chromium SCTP DataChannel max single message size is ~256 KB; chunk larger messages (e.g. long voice notes)
  if (serialized.length <= 160_000) {
    sendObj({ type: 'chat', message: msg });
    return;
  }
  const chunkSize = 32_000;
  const total = Math.ceil(serialized.length / chunkSize);
  for (let i = 0; i < total; i += 1) {
    sendObj({
      type: 'chat-chunk',
      msgId: msg.id,
      index: i,
      total,
      chunk: serialized.slice(i * chunkSize, (i + 1) * chunkSize),
    });
  }
}

function handleIncomingMessages(msgList, { silent = false } = {}) {
  let changedActiveChannel = false;
  let playedSound = false;
  let dmUnreadChanged = false;

  for (const m of msgList) {
    if (!m || !m.id) continue;

    // Strict client-side privacy guard for Private Chat (DM) messages
    const isPrivate = Boolean(m.toPeerId) || isDmChannel(m.channel);
    if (isPrivate && m.peerId !== state.peerId && m.toPeerId !== state.peerId) {
      const partner = getDmPartnerPeerId(m.channel);
      if (!partner || (m.peerId !== partner && m.peerId !== state.peerId)) continue;
    }

    // Handle server/P2P deletion tombstone
    if (m.deleted) {
      state.deletedMsgIds.add(m.id);
      const prev = state.messages.get(m.id);
      if (prev) {
        if (state.activeAudioPlayer.msgId === m.id) stopActiveAudioPlayback();
        state.messages.delete(m.id);
        if (prev.channel === state.activeTextChannel) changedActiveChannel = true;
      }
      continue;
    }

    if (state.deletedMsgIds.has(m.id)) continue;

    if (isPrivate && m.peerId && m.peerId !== state.peerId) {
      state.dmPeerProfiles.set(m.peerId, {
        name: m.name || 'Participante',
        color: m.color || AVATAR_COLORS[0],
        avatar: m.avatar || null,
      });
    }

    const existing = state.messages.get(m.id);
    const isNew = !existing;

    // Merge reactions cleanly if updating existing message
    if (existing) {
      if (m.updatedAt && (!existing.updatedAt || m.updatedAt >= existing.updatedAt)) {
        state.messages.set(m.id, { ...existing, ...m });
        if (m.channel === state.activeTextChannel) changedActiveChannel = true;
      }
      continue;
    }

    state.messages.set(m.id, m);

    const viewingThisChannel =
      (state.viewMode === 'text' || state.sideChatOpen) &&
      m.channel === state.activeTextChannel;

    if (viewingThisChannel) {
      changedActiveChannel = true;
    } else if (!silent && m.peerId !== state.peerId) {
      const prevUnread = state.unreadCounts.get(m.channel) || 0;
      state.unreadCounts.set(m.channel, prevUnread + 1);
      if (isPrivate) {
        dmUnreadChanged = true;
        if (isNew) {
          toast(`Mensagem privada de ${m.name || 'Participante'}`, 'info', 4000);
        }
      }
    }

    if (isNew && !silent && !playedSound && m.peerId !== state.peerId) {
      audio.play('message');
      playedSound = true;
    }
  }

  if (changedActiveChannel) {
    renderChatMessages({ stickBottom: true });
  }
  if (dmUnreadChanged) {
    renderMembers();
  }
  renderChannels();
}

function applyMessageDeleteLocally(msgId, actorPeerId) {
  const msg = state.messages.get(msgId);
  if (!msg) {
    state.deletedMsgIds.add(msgId);
    return;
  }
  // Enforce author-only deletion
  if (msg.peerId !== actorPeerId) return;
  if (state.activeAudioPlayer.msgId === msgId) {
    stopActiveAudioPlayback();
  }
  if (state.replyTo?.id === msgId) {
    clearReply();
  }
  state.deletedMsgIds.add(msgId);
  state.messages.delete(msgId);
  if (msg.channel === state.activeTextChannel) {
    renderChatMessages({ stickBottom: false });
  }
}

function deleteChatMessage(msgId) {
  const msg = state.messages.get(msgId);
  if (!msg || msg.peerId !== state.peerId) return;
  const dmTarget = msg.toPeerId || getDmPartnerPeerId(msg);
  applyMessageDeleteLocally(msgId, state.peerId);
  if (dmTarget) {
    rtc?.sendToPeerById(dmTarget, { type: 'chat-delete', msgId });
  } else {
    rtc?.broadcast({ type: 'chat-delete', msgId });
  }
  signaling?.sendDelete(msgId);
}

async function sendChatMessage({ audioPayload = null } = {}) {
  const rawText = audioPayload ? '' : els.chatInput.value.trim();
  const image = audioPayload ? null : state.pendingImage;
  const pendingFile = audioPayload ? null : state.pendingFile;
  if (!rawText && !image && !pendingFile && !audioPayload) return;

  let fileMeta = null;
  if (pendingFile) {
    const fileId = generateFileId();
    fileMeta = {
      id: fileId,
      name: pendingFile.name || 'arquivo',
      size: pendingFile.size,
      mime: pendingFile.type || 'application/octet-stream',
      ownerPeerId: state.peerId,
    };
    fileTransfer.registerLocalFile(fileId, pendingFile, fileMeta);
  }

  const dmTarget = state.activeDmPeerId || null;
  const channel = dmTarget ? getDmChannelId(state.peerId, dmTarget) : state.activeTextChannel;

  const msg = {
    id: generateMsgId(),
    channel,
    peerId: state.peerId,
    toPeerId: dmTarget,
    name: state.profile.name,
    color: state.profile.color,
    avatar: state.profile.avatar || null,
    text: rawText,
    image: image || null,
    audio: audioPayload || null,
    file: fileMeta,
    replyTo: state.replyTo ? { ...state.replyTo } : null,
    reactions: {},
    ts: Date.now(),
  };

  // Clear composer immediately (optimistic UI)
  if (!audioPayload) {
    els.chatInput.value = '';
    els.chatInput.style.height = '32px';
    els.chatInput.style.overflowY = 'hidden';
    clearPendingImage();
    clearPendingFile();
  }
  clearReply();

  state.messages.set(msg.id, msg);
  renderChatMessages({ stickBottom: true, forceScroll: true });

  // 1. Instant P2P delivery over WebRTC DataChannels (auto-chunked if > 160 KB)
  broadcastChatMessageP2P(msg);
  // 2. Also buffer in Vercel Serverless so newcomers / solo tabs sync seamlessly
  signaling?.sendChat(msg);
}

// ---------------------------------------------------------------------------
// Chat Voice Message Recorder & Custom Audio Player
// ---------------------------------------------------------------------------
function pickRecorderMimeType() {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/ogg;codecs=opus',
    'audio/webm',
    'audio/mp4',
  ];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported?.(mime)) return mime;
  }
  return '';
}

function cleanupRecordingResources() {
  const rec = state.recording;
  clearInterval(rec.timer);
  rec.timer = null;
  if (rec.rafId) {
    cancelAnimationFrame(rec.rafId);
    rec.rafId = 0;
  }
  if (rec.stream) {
    for (const t of rec.stream.getTracks()) {
      try {
        t.stop();
      } catch {
        // ignore
      }
    }
    rec.stream = null;
  }
  if (rec.audioCtx) {
    rec.audioCtx.close().catch(() => {});
    rec.audioCtx = null;
  }
  rec.analyser = null;
  rec.recorder = null;
  rec.active = false;
  els.audioRecordBar?.classList.add('hidden');
  els.composerBar?.classList.remove('hidden');
}

function normalizeWaveformPeaks(rawPeaks, targetBars = 24) {
  if (!Array.isArray(rawPeaks) || rawPeaks.length === 0) {
    return Array.from({ length: targetBars }, (_, i) =>
      Math.round(24 + 28 * Math.abs(Math.sin(i * 0.55 + 0.6)))
    );
  }
  const out = [];
  for (let i = 0; i < targetBars; i += 1) {
    const start = Math.floor((i * rawPeaks.length) / targetBars);
    const end = Math.max(start + 1, Math.floor(((i + 1) * rawPeaks.length) / targetBars));
    let peak = 0;
    for (let j = start; j < end && j < rawPeaks.length; j += 1) {
      if (rawPeaks[j] > peak) peak = rawPeaks[j];
    }
    out.push(Math.max(12, Math.min(100, Math.round(peak))));
  }
  return out;
}

async function startAudioRecording() {
  const rec = state.recording;
  if (rec.active) return;
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    toast('Gravação de áudio não suportada neste navegador.', 'err');
    return;
  }

  let stream = null;
  try {
    const devId = state.audioSettings.deviceId;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: devId ? { exact: devId } : undefined,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
    } catch {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    }
  } catch {
    toast('Não foi possível acessar o microfone para gravar áudio.', 'err');
    return;
  }

  const mimeType = pickRecorderMimeType();
  let recorder;
  try {
    const opts = { audioBitsPerSecond: 32000 };
    if (mimeType) opts.mimeType = mimeType;
    recorder = new MediaRecorder(stream, opts);
  } catch {
    try {
      recorder = new MediaRecorder(stream);
    } catch {
      for (const t of stream.getTracks()) t.stop();
      toast('Falha ao iniciar gravador de áudio.', 'err');
      return;
    }
  }

  rec.active = true;
  rec.cancelled = false;
  rec.stream = stream;
  rec.recorder = recorder;
  rec.chunks = [];
  rec.peaks = [];
  rec.startedAt = performance.now();

  // Lightweight live level meter for visual feedback & message waveform
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) {
      const ctx = new AC();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      rec.audioCtx = ctx;
      rec.analyser = analyser;
      const buf = new Uint8Array(analyser.fftSize);
      const bars = els.audioRecWave ? Array.from(els.audioRecWave.children) : [];
      let lastSampleTs = 0;

      const tickWave = (now) => {
        if (!rec.active || !rec.analyser) return;
        rec.analyser.getByteTimeDomainData(buf);
        let maxAmp = 0;
        for (let i = 0; i < buf.length; i += 1) {
          const v = Math.abs(buf[i] - 128) / 128;
          if (v > maxAmp) maxAmp = v;
        }
        const levelPct = Math.min(100, Math.round(Math.pow(maxAmp, 0.72) * 145));
        if (now - lastSampleTs >= 85) {
          lastSampleTs = now;
          rec.peaks.push(Math.max(10, levelPct));
          for (let b = 0; b < bars.length; b += 1) {
            const histIdx = rec.peaks.length - 1 - (bars.length - 1 - b);
            const h = histIdx >= 0 ? Math.max(4, Math.round((rec.peaks[histIdx] / 100) * 18)) : 4;
            bars[b].style.height = `${h}px`;
          }
        }
        rec.rafId = requestAnimationFrame(tickWave);
      };
      rec.rafId = requestAnimationFrame(tickWave);
    }
  } catch {
    // non-fatal visualizer error
  }

  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) rec.chunks.push(ev.data);
  };

  recorder.onstop = async () => {
    const wasCancelled = rec.cancelled;
    const elapsedSec = Math.max(0.4, (performance.now() - rec.startedAt) / 1000);
    const chunks = rec.chunks.slice();
    const rawPeaks = rec.peaks.slice();
    const actualMime = recorder.mimeType || mimeType || 'audio/webm';
    cleanupRecordingResources();

    if (wasCancelled || chunks.length === 0) return;

    const blob = new Blob(chunks, { type: actualMime });
    if (blob.size < 256) {
      toast('Áudio muito curto para enviar.', 'warn');
      return;
    }

    const dataUrl = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
      reader.onerror = () => resolve('');
      reader.readAsDataURL(blob);
    });

    if (!dataUrl || dataUrl.length > 2_200_000) {
      toast('Áudio grande demais (limite ~3 minutos).', 'err');
      return;
    }

    const audioPayload = {
      dataUrl,
      duration: Number(elapsedSec.toFixed(1)),
      peaks: normalizeWaveformPeaks(rawPeaks, 24),
    };
    await sendChatMessage({ audioPayload });
  };

  els.composerBar?.classList.add('hidden');
  els.audioRecordBar?.classList.remove('hidden');
  if (els.audioRecTimer) els.audioRecTimer.textContent = '0:00';

  rec.timer = setInterval(() => {
    const sec = Math.floor((performance.now() - rec.startedAt) / 1000);
    if (els.audioRecTimer) els.audioRecTimer.textContent = formatAudioDuration(sec);
    if (sec >= 180) {
      finishAndSendAudioRecording();
    }
  }, 250);

  recorder.start(200);
}

function cancelAudioRecording() {
  const rec = state.recording;
  if (!rec.active) return;
  rec.cancelled = true;
  try {
    if (rec.recorder && rec.recorder.state !== 'inactive') {
      rec.recorder.stop();
    } else {
      cleanupRecordingResources();
    }
  } catch {
    cleanupRecordingResources();
  }
}

function finishAndSendAudioRecording() {
  const rec = state.recording;
  if (!rec.active) return;
  rec.cancelled = false;
  try {
    if (rec.recorder && rec.recorder.state !== 'inactive') {
      rec.recorder.stop();
    } else {
      cleanupRecordingResources();
    }
  } catch {
    cleanupRecordingResources();
  }
}

function updateAudioCardUI(msgId, { playing = false, currentTime = 0, duration = 0, speed = 1 } = {}) {
  const card = els.chatMessages?.querySelector(`[data-audio-card="${CSS.escape(msgId)}"]`);
  if (!card) return;
  const playBtn = card.querySelector('[data-audio-toggle]');
  if (playBtn) {
    playBtn.classList.toggle('is-playing', playing);
    playBtn.setAttribute('aria-label', playing ? 'Pausar áudio' : 'Reproduzir áudio');
    playBtn.innerHTML = playing
      ? '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>'
      : '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>';
  }
  const timeEl = card.querySelector('[data-audio-time]');
  if (timeEl) {
    const dur = duration || Number(card.dataset.duration) || 0;
    timeEl.textContent = playing || currentTime > 0
      ? `${formatAudioDuration(currentTime)} / ${formatAudioDuration(dur)}`
      : formatAudioDuration(dur);
  }
  const speedBtn = card.querySelector('[data-audio-speed]');
  if (speedBtn) speedBtn.textContent = `${speed}x`;

  const bars = card.querySelectorAll('.msg-audio-bar');
  const ratio = duration > 0 ? Math.max(0, Math.min(1, currentTime / duration)) : 0;
  const litCount = Math.round(ratio * bars.length);
  bars.forEach((b, i) => b.classList.toggle('is-played', i < litCount));
}

function stopActiveAudioPlayback() {
  const ap = state.activeAudioPlayer;
  if (ap.audio) {
    const oldId = ap.msgId;
    const oldDur = ap.audio.duration || 0;
    ap.audio.pause();
    ap.audio.src = '';
    ap.audio = null;
    ap.msgId = null;
    if (oldId) updateAudioCardUI(oldId, { playing: false, currentTime: 0, duration: oldDur, speed: ap.speed });
  }
}

function toggleChatAudioPlay(msgId) {
  const msg = state.messages.get(msgId);
  if (!msg || !isValidChatAudio(msg.audio)) return;
  const ap = state.activeAudioPlayer;

  if (ap.msgId === msgId && ap.audio) {
    if (ap.audio.paused) {
      ap.audio.play().catch(() => {});
      updateAudioCardUI(msgId, {
        playing: true,
        currentTime: ap.audio.currentTime,
        duration: Number.isFinite(ap.audio.duration) ? ap.audio.duration : msg.audio.duration,
        speed: ap.speed,
      });
    } else {
      ap.audio.pause();
      updateAudioCardUI(msgId, {
        playing: false,
        currentTime: ap.audio.currentTime,
        duration: Number.isFinite(ap.audio.duration) ? ap.audio.duration : msg.audio.duration,
        speed: ap.speed,
      });
    }
    return;
  }

  stopActiveAudioPlayback();
  const el = new Audio(msg.audio.dataUrl);
  el.playbackRate = ap.speed || 1;
  ap.msgId = msgId;
  ap.audio = el;

  const getDur = () => (Number.isFinite(el.duration) && el.duration > 0 ? el.duration : msg.audio.duration);
  el.addEventListener('timeupdate', () => {
    if (ap.msgId !== msgId) return;
    updateAudioCardUI(msgId, {
      playing: !el.paused,
      currentTime: el.currentTime,
      duration: getDur(),
      speed: ap.speed,
    });
  });
  el.addEventListener('ended', () => {
    if (ap.msgId !== msgId) return;
    updateAudioCardUI(msgId, { playing: false, currentTime: 0, duration: getDur(), speed: ap.speed });
    ap.audio = null;
    ap.msgId = null;
  });

  el.play().catch(() => {
    toast('Não foi possível reproduzir este áudio.', 'warn');
  });
  updateAudioCardUI(msgId, { playing: true, currentTime: 0, duration: msg.audio.duration, speed: ap.speed });
}

function seekChatAudio(msgId, ratio) {
  const clamped = Math.max(0, Math.min(1, ratio));
  const ap = state.activeAudioPlayer;
  if (ap.msgId !== msgId || !ap.audio) {
    toggleChatAudioPlay(msgId);
  }
  if (ap.msgId === msgId && ap.audio) {
    const msg = state.messages.get(msgId);
    const dur = Number.isFinite(ap.audio.duration) && ap.audio.duration > 0 ? ap.audio.duration : msg?.audio?.duration || 0;
    if (dur > 0) {
      ap.audio.currentTime = clamped * dur;
      updateAudioCardUI(msgId, {
        playing: !ap.audio.paused,
        currentTime: ap.audio.currentTime,
        duration: dur,
        speed: ap.speed,
      });
    }
  }
}

function cycleChatAudioSpeed(msgId) {
  const speeds = [1, 1.5, 2];
  const ap = state.activeAudioPlayer;
  const next = speeds[(speeds.indexOf(ap.speed) + 1) % speeds.length];
  ap.speed = next;
  if (ap.audio) ap.audio.playbackRate = next;
  const msg = state.messages.get(msgId);
  updateAudioCardUI(msgId, {
    playing: ap.msgId === msgId && ap.audio && !ap.audio.paused,
    currentTime: ap.msgId === msgId && ap.audio ? ap.audio.currentTime : 0,
    duration: msg?.audio?.duration || 0,
    speed: next,
  });
}

function renderAudioCardHtml(msgId, audioObj) {
  if (!isValidChatAudio(audioObj)) return '';
  const safeMsgId = escapeHtml(msgId);
  const ap = state.activeAudioPlayer;
  const isThis = ap.msgId === msgId && ap.audio;
  const isPlaying = Boolean(isThis && !ap.audio.paused);
  const dur = Number(audioObj.duration) || 1;
  const cur = isThis ? ap.audio.currentTime || 0 : 0;
  const peaks = normalizeWaveformPeaks(audioObj.peaks, 24);
  const litCount = dur > 0 ? Math.round((cur / dur) * peaks.length) : 0;
  const barsHtml = peaks
    .map((p, idx) => {
      const h = Math.max(4, Math.round((p / 100) * 22));
      return `<span class="msg-audio-bar ${idx < litCount ? 'is-played' : ''}" style="height:${h}px"></span>`;
    })
    .join('');

  return `
    <div class="msg-audio-card" data-audio-card="${safeMsgId}" data-duration="${dur}">
      <button type="button" class="msg-audio-play ${isPlaying ? 'is-playing' : ''}" data-audio-toggle="${safeMsgId}" aria-label="${isPlaying ? 'Pausar áudio' : 'Reproduzir áudio'}">
        ${
          isPlaying
            ? '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>'
            : '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>'
        }
      </button>
      <div class="msg-audio-track">
        <div class="msg-audio-bars" data-audio-seek="${safeMsgId}">${barsHtml}</div>
        <div class="msg-audio-meta">
          <span data-audio-time>${isPlaying || cur > 0 ? `${formatAudioDuration(cur)} / ${formatAudioDuration(dur)}` : formatAudioDuration(dur)}</span>
          <button type="button" class="msg-audio-speed" data-audio-speed="${safeMsgId}" title="Velocidade">${ap.speed}x</button>
        </div>
      </div>
    </div>
  `;
}

function applyReactionLocally(msgId, emoji, actorPeerId) {
  const msg = state.messages.get(msgId);
  if (!msg) return;
  if (!msg.reactions) msg.reactions = {};
  const list = msg.reactions[emoji] ? [...msg.reactions[emoji]] : [];
  const idx = list.indexOf(actorPeerId);
  if (idx >= 0) list.splice(idx, 1);
  else list.push(actorPeerId);

  if (list.length === 0) delete msg.reactions[emoji];
  else msg.reactions[emoji] = list;

  msg.updatedAt = Date.now();
  if (msg.channel === state.activeTextChannel) {
    renderChatMessages({ stickBottom: false });
  }
}

function toggleReaction(msgId, emoji) {
  const msg = state.messages.get(msgId);
  const dmTarget = msg ? msg.toPeerId || getDmPartnerPeerId(msg) : null;
  applyReactionLocally(msgId, emoji, state.peerId);
  if (dmTarget) {
    rtc?.sendToPeerById(dmTarget, { type: 'react', msgId, emoji });
  } else {
    rtc?.broadcast({ type: 'react', msgId, emoji });
  }
  signaling?.sendReaction(msgId, emoji);
}

function setReplyTo(msg) {
  state.replyTo = {
    id: msg.id,
    name: msg.name,
    text:
      msg.text ||
      (msg.audio
        ? `[Áudio ${formatAudioDuration(msg.audio.duration)}]`
        : msg.file
          ? `[Arquivo: ${msg.file.name}]`
          : msg.image
            ? '[Imagem]'
            : ''),
  };
  els.replyAuthor.textContent = msg.name;
  els.replySnippet.textContent = state.replyTo.text.slice(0, 90);
  els.replyBanner.classList.remove('hidden');
  els.chatInput.focus();
}

function clearReply() {
  state.replyTo = null;
  els.replyBanner.classList.add('hidden');
}

function clearPendingImage() {
  state.pendingImage = null;
  els.imagePreviewBar.classList.add('hidden');
  els.imagePreviewThumb.src = '';
  els.chatFileInput.value = '';
}

function clearPendingFile() {
  state.pendingFile = null;
  els.filePreviewBar?.classList.add('hidden');
  els.chatFileInput.value = '';
}

async function handleFileSelected(file) {
  if (!file) return;
  if (file.size <= 0) {
    toast('O arquivo selecionado está vazio.', 'warn');
    return;
  }
  if (file.size > MAX_FILE_SIZE) {
    toast(`Arquivo muito grande (${formatFileSize(file.size)}). Limite máximo: 4 GB.`, 'err', 4500);
    return;
  }

  // Small images (<= 5 MB) preview & send inline; any other file or large image uses ultra-fast 4 GB P2P streaming
  if (file.type && file.type.startsWith('image/') && file.size <= 5 * 1024 * 1024) {
    try {
      clearPendingFile();
      const dataUrl = await compressImageFile(file);
      state.pendingImage = dataUrl;
      els.imagePreviewThumb.src = dataUrl;
      els.imagePreviewBar.classList.remove('hidden');
      els.chatInput.focus();
      return;
    } catch {
      // Fallback cleanly to P2P binary file transfer if image compression fails
    }
  }

  clearPendingImage();
  state.pendingFile = file;
  if (els.filePreviewExt) els.filePreviewExt.textContent = getFileExtBadge(file.name);
  if (els.filePreviewName) els.filePreviewName.textContent = file.name;
  if (els.filePreviewSize) els.filePreviewSize.textContent = `${formatFileSize(file.size)} · P2P direto até 4 GB`;
  els.filePreviewBar?.classList.remove('hidden');
  els.chatInput.focus();
}

// ---------------------------------------------------------------------------
// Speaking Ring Fast DOM Updater (zero re-render thrashing)
// ---------------------------------------------------------------------------
audio.speakingCallback = (id, isSpeaking) => {
  if (id === state.peerId && (state.profile.muted || state.profile.deafened)) {
    isSpeaking = false;
  }
  if (isSpeaking) state.speakingPeers.add(id);
  else state.speakingPeers.delete(id);
  updateSpeakingDOM(id, isSpeaking);
};

audio.meterCallback = (level) => {
  if (!els.modalSettings.classList.contains('hidden')) {
    const pct = state.profile.muted ? 0 : Math.min(100, Math.round(level * 100));
    els.settingsMicMeter.style.width = `${pct}%`;
  }
};

audio.levelCallback = (id, level) => {
  const effective =
    id === state.peerId && (state.profile.muted || state.profile.deafened)
      ? 0
      : Math.max(0, Math.min(1, Number(level) || 0));
  updateSpeakingLevelDOM(id, effective);
};

function updateSpeakingDOM(peerId, isSpeaking) {
  const nodes = document.querySelectorAll(`[data-speaking-id="${peerId}"]`);
  for (const el of nodes) {
    el.classList.toggle('speaking', isSpeaking);
    if (!isSpeaking) {
      el.style.setProperty('--speak-level', '0');
    }
  }
}

function updateSpeakingLevelDOM(peerId, level) {
  const nodes = document.querySelectorAll(`[data-speaking-id="${peerId}"]`);
  const val = String(level);
  for (const el of nodes) {
    el.style.setProperty('--speak-level', val);
  }
}

function formatBitrate(kbps) {
  const n = Number(kbps) || 0;
  if (n >= 1000) return `${(n / 1000).toFixed(1)} Mbps`;
  return `${Math.round(n)} kbps`;
}

function formatCodecLabel(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const cleaned = raw.replace(/^(video|audio)\//i, '').trim();
  if (!cleaned) return '';
  if (/^opus$/i.test(cleaned)) return 'Opus HD';
  return cleaned.toUpperCase();
}

// ---------------------------------------------------------------------------
// UI Rendering
// ---------------------------------------------------------------------------
function renderAll() {
  renderHeaderAndLayout();
  renderChannels();
  renderControls();
  renderChatMessages({ stickBottom: true });
  renderVoiceStage();
  renderMembers();
  renderNetworkStatus();
}

function renderHeaderAndLayout() {
  els.voiceStage.classList.remove('hidden');

  if (!state.joined) {
    els.chatStage.classList.add('hidden');
    els.chatStage.classList.remove('is-sidechat');
    els.membersSidebar.classList.add('hidden');
    els.btnToggleMembers.classList.add('hidden');
    els.btnSwitchRoom?.classList.add('hidden');
    els.btnRoomCopyPass?.classList.add('hidden');
    return;
  }

  els.btnToggleMembers.classList.remove('hidden');
  els.btnSwitchRoom?.classList.remove('hidden');
  els.btnRoomCopyPass?.classList.toggle('hidden', !state.roomPassword);

  if (state.sideChatOpen) {
    els.chatStage.classList.remove('hidden');
    els.chatStage.classList.add('is-sidechat');
  } else {
    els.chatStage.classList.add('hidden');
    els.chatStage.classList.remove('is-sidechat');
  }

  els.membersSidebar.classList.toggle('hidden', !state.membersOpen);
  els.btnToggleMembers.classList.toggle('active', state.membersOpen);
}

function getAllParticipants() {
  return [
    { ...state.profile, peerId: state.peerId, isSelf: true },
    ...Array.from(state.peers.values()).map((p) => ({ ...p, isSelf: false })),
  ];
}

function getActiveScreenStreamers() {
  const list = [];
  if (state.localScreenStream) {
    list.push({ peerId: 'local', name: `${state.profile.name} (você)`, stream: state.localScreenStream });
  }
  for (const [pid, stream] of state.remoteScreenStreams) {
    const peer = state.peers.get(pid);
    list.push({ peerId: pid, name: peer?.name || 'Participante', stream });
  }
  return list;
}

const lastHtmlCache = new Map();

function setHtmlIfChanged(el, key, html) {
  if (lastHtmlCache.get(key) === html) return false;
  lastHtmlCache.set(key, html);
  el.innerHTML = html;
  return true;
}

function renderChatHeader() {
  if (state.activeDmPeerId) {
    const partner = getPeerProfileCached(state.activeDmPeerId);
    els.btnChatBackGeral?.classList.remove('hidden');
    els.sidechatHash?.classList.add('hidden');
    if (els.sidechatDmAvatar) {
      els.sidechatDmAvatar.classList.remove('hidden');
      els.sidechatDmAvatar.style.background = partner.color || AVATAR_COLORS[0];
      els.sidechatDmAvatar.innerHTML = renderAvatarInner(partner.name, partner.avatar);
    }
    if (els.sidechatTitleText) els.sidechatTitleText.textContent = partner.name;
    els.sidechatDmBadge?.classList.remove('hidden');
    if (els.chatInput) els.chatInput.placeholder = `Mensagem para ${partner.name}`;
    if (els.chatDropTitle) els.chatDropTitle.textContent = `Solte para enviar para ${partner.name}`;
  } else {
    els.btnChatBackGeral?.classList.add('hidden');
    els.sidechatHash?.classList.remove('hidden');
    els.sidechatDmAvatar?.classList.add('hidden');
    if (els.sidechatTitleText) els.sidechatTitleText.textContent = 'geral';
    els.sidechatDmBadge?.classList.add('hidden');
    if (els.chatInput) els.chatInput.placeholder = 'Conversar em #geral';
    if (els.chatDropTitle) els.chatDropTitle.textContent = 'Solte para enviar no #geral';
  }
}

function renderChannels() {
  let totalUnread = 0;
  let dmUnreadTotal = 0;
  for (const [chId, count] of state.unreadCounts) {
    const n = Number(count) || 0;
    if (n <= 0) continue;
    totalUnread += n;
    if (isDmChannel(chId)) dmUnreadTotal += n;
  }

  if (totalUnread > 0 && (!state.sideChatOpen || dmUnreadTotal > 0)) {
    const badgeCount = state.sideChatOpen
      ? totalUnread - (state.unreadCounts.get(state.activeTextChannel) || 0)
      : totalUnread;
    if (badgeCount > 0) {
      els.chatUnreadBadge.textContent = badgeCount > 99 ? '99+' : String(badgeCount);
      els.chatUnreadBadge.classList.remove('hidden');
    } else {
      els.chatUnreadBadge.classList.add('hidden');
    }
  } else {
    els.chatUnreadBadge.classList.add('hidden');
  }

  if (els.membersDmBadge) {
    if (dmUnreadTotal > 0 && state.joined) {
      els.membersDmBadge.textContent = dmUnreadTotal > 99 ? '99+' : String(dmUnreadTotal);
      els.membersDmBadge.classList.remove('hidden');
    } else {
      els.membersDmBadge.classList.add('hidden');
    }
  }
}

function renderControls() {
  const { muted, deafened, screenSharing } = state.profile;

  const setToggleIcons = (btn, isOff, onSel, offSel) => {
    btn.classList.toggle('is-off', isOff);
    btn.setAttribute('aria-pressed', String(isOff));
    btn.querySelector(onSel)?.classList.toggle('hidden', isOff);
    btn.querySelector(offSel)?.classList.toggle('hidden', !isOff);
  };

  setToggleIcons(els.btnVcMute, muted, '.ico-mic', '.ico-mic-off');
  setToggleIcons(els.btnVcDeafen, deafened, '.ico-headset', '.ico-headset-off');

  els.btnVcScreen.classList.toggle('is-live', screenSharing);
  els.vcScreenLabel.textContent = screenSharing ? 'Parar Tela' : 'Transmitir Tela';
  els.btnVcSidechat.classList.toggle('active', state.sideChatOpen);
}

function renderVoiceStage() {
  if (state.viewMode !== 'voice') return;

  if (!state.joined) {
    els.roomHub?.classList.remove('hidden');
    els.screenTheater.classList.add('hidden');
    els.voiceStage.classList.remove('has-theater', 'controls-visible');
    els.screenTheater.classList.remove('controls-visible');
    document.body.classList.remove('theater-active');
    if (els.screenVideo.srcObject) els.screenVideo.srcObject = null;
    els.voiceEmptyPrompt.classList.add('hidden');
    els.voiceGrid.classList.add('hidden');
    els.voiceControlsBar.classList.add('hidden');
    return;
  }

  els.roomHub?.classList.add('hidden');
  els.voiceGrid.classList.remove('hidden');

  const ch = VOICE_CHANNELS.find((c) => c.id === state.activeVoiceView) || VOICE_CHANNELS[0];
  const isConnectedHere = state.profile.voiceChannel === ch.id;
  const participants = getAllParticipants().filter((u) => u.voiceChannel === ch.id);

  // Screen Share Theater — ONLY opens when the user explicitly clicks a live stream preview
  const streamers = isConnectedHere ? getActiveScreenStreamers() : [];
  let activeStreamObj = null;
  if (!state.theaterMinimized && state.watchingStreamPeerId) {
    activeStreamObj =
      streamers.find((s) => s.peerId === state.watchingStreamPeerId) || null;
    if (!activeStreamObj) {
      state.watchingStreamPeerId = null;
    }
  }

  if (activeStreamObj) {
    const enteringTheater = !els.voiceStage.classList.contains('has-theater');
    els.screenTheater.classList.remove('hidden');
    els.voiceStage.classList.add('has-theater');
    document.body.classList.add('theater-active');
    if (enteringTheater && state.membersOpen) {
      state.membersOpen = false;
      els.membersSidebar.classList.add('hidden');
      els.btnToggleMembers.classList.remove('active');
    }
    els.theaterStreamerName.textContent = activeStreamObj.name;
    els.selfPreviewBanner.classList.toggle('hidden', activeStreamObj.peerId !== 'local');

    // Set mute/volume BEFORE calling play() to avoid browser autoplay rejections
    if (activeStreamObj.peerId === 'local') {
      els.screenVideo.muted = true;
    } else {
      els.screenVideo.muted = state.profile.deafened || state.streamMuted;
      els.screenVideo.volume = state.streamVolume;
    }

    if (els.screenVideo.srcObject !== activeStreamObj.stream) {
      els.screenVideo.disableRemotePlayback = true;
      els.screenVideo.playbackRate = 1.0;
      els.screenVideo.srcObject = activeStreamObj.stream;
      els.screenVideo.play().catch(() => {
        // Fallback: start muted if autoplay policy blocked unmuted stream audio
        if (!els.screenVideo.muted) {
          els.screenVideo.muted = true;
          state.streamMuted = true;
          els.btnStreamMute.classList.add('is-off');
          els.screenVideo.play().catch(() => {});
          toast('Vídeo iniciado sem som pelo navegador — clique no alto-falante da transmissão para ativar.', 'info', 4000);
        }
      });
    } else if (els.screenVideo.paused) {
      els.screenVideo.play().catch(() => {});
    }

    // Stream switcher pills if > 1 streamer
    const switcherHtml =
      streamers.length > 1
        ? streamers
            .map(
              (s) =>
                `<button class="theater-btn ${s.peerId === activeStreamObj.peerId ? 'active' : ''}" data-watch-stream="${s.peerId}">${escapeHtml(s.name)}</button>`
            )
            .join('')
        : '';
    setHtmlIfChanged(els.theaterSwitcher, 'theaterSwitcher', switcherHtml);
  } else {
    els.screenTheater.classList.add('hidden');
    els.voiceStage.classList.remove('has-theater', 'controls-visible');
    els.screenTheater.classList.remove('controls-visible');
    document.body.classList.remove('theater-active');
    if (els.screenVideo.srcObject) {
      els.screenVideo.srcObject = null;
    }
  }

  // Empty prompt vs Participant Grid
  if (!isConnectedHere) {
    els.voiceEmptyPrompt.classList.remove('hidden');
    els.voiceEmptyTitle.textContent = state.roomName || ch.name;
    els.voiceControlsBar.classList.add('hidden');
  } else {
    els.voiceEmptyPrompt.classList.add('hidden');
    els.voiceControlsBar.classList.remove('hidden');
  }

  // Avoid interrupting an active volume slider drag
  if (!document.activeElement?.matches?.('[data-peer-vol]')) {
    const micPct = Math.round(state.audioSettings.micGain * 100);
    const micGainText = micPct > 100 ? `Microfone +${micPct}%` : `Microfone ${micPct}%`;

    const gridHtml = participants
      .map((u) => {
        const speaking = state.speakingPeers.has(u.peerId);
        const isLive = u.isSelf
          ? Boolean(state.localScreenStream)
          : state.remoteScreenStreams.has(u.peerId);
        const volPct = Math.round(getPeerVolume(u.peerId) * 100);

        let footerHtml = '';
        if (u.isSelf) {
          const isMutedOrOff = !u.micAvailable || u.muted || u.deafened;
          const selfStatusText = !u.micAvailable
            ? 'Modo ouvinte'
            : u.deafened
              ? 'Áudio ensurdecido'
              : u.muted
                ? 'Microfone mutado'
                : micGainText;
          const micIconSvg = isMutedOrOff
            ? `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="2" y1="2" x2="22" y2="22"/><path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2M5 10v2a7 7 0 0 0 12 5M15 9.34V5a3 3 0 0 0-5.68-1.33M9 9v3a3 3 0 0 0 5.12 2.12M12 19v3"/></svg>`
            : `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2M12 19v3"/></svg>`;

          footerHtml = `
            <div class="self-mic-row ${isMutedOrOff ? 'is-muted' : ''}">
              <span class="self-mic-label">${micIconSvg}<span data-self-mic-label>${escapeHtml(selfStatusText)}</span></span>
              <span class="self-mic-bar" aria-hidden="true"><span class="self-mic-fill"></span></span>
            </div>
          `;
        } else if (isConnectedHere) {
          footerHtml = `
            <div class="peer-vol-row">
              <span class="peer-vol-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
                  <path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>
                </svg>
              </span>
              <input type="range" min="0" max="250" value="${volPct}" style="--range-pct:${Math.min(100, (volPct / 250) * 100)}%" data-peer-vol="${u.peerId}" aria-label="Volume de ${escapeHtml(u.name)}" />
              <span class="peer-vol-pct">${volPct}%</span>
            </div>
          `;
        } else {
          footerHtml = '<span class="peer-vol-hint">Entre na sala para ajustar volume</span>';
        }

        const watchId = u.isSelf ? 'local' : u.peerId;
        const safeWatchId = escapeHtml(watchId);

        return `
          <div class="voice-card ${u.isSelf ? 'is-self' : ''} ${speaking ? 'speaking' : ''} ${isLive ? 'voice-card--live' : ''}" data-speaking-id="${u.peerId}">
            ${
              isLive
                ? `<video class="voice-card-preview-video" data-preview-stream="${safeWatchId}" autoplay playsinline muted></video>
                   <div class="voice-card-preview-scrim" aria-hidden="true"></div>`
                : ''
            }
            <div class="voice-card-head">
              <div class="voice-card-badges">
                ${u.muted ? '<span class="vc-chip vc-chip--danger">Mudo</span>' : ''}
                ${u.deafened ? '<span class="vc-chip vc-chip--danger">Surdo</span>' : ''}
                ${!u.micAvailable ? '<span class="vc-chip">Ouvinte</span>' : ''}
                ${
                  isLive
                    ? `<button class="vc-chip vc-chip--live" data-watch-stream="${safeWatchId}">AO VIVO</button>`
                    : ''
                }
              </div>
            </div>
            <div class="voice-card-body ${isLive ? 'voice-card-body--live' : ''}" ${isLive ? `data-watch-stream="${safeWatchId}" role="button" tabindex="0" title="Clique para assistir a transmissão"` : ''}>
              <div class="avatar avatar--lg ${speaking ? 'speaking' : ''}" data-speaking-id="${u.peerId}" style="background:${escapeHtml(u.color)}">
                ${renderAvatarInner(u.name, u.avatar)}
              </div>
              <div class="voice-card-name">
                <span>${escapeHtml(u.name)}</span>
                ${u.isSelf ? '<span class="voice-card-you">você</span>' : ''}
              </div>
              ${isLive ? '<span class="voice-card-watch-hint">Clique para assistir</span>' : ''}
            </div>
            <div class="voice-card-footer">
              ${footerHtml}
            </div>
          </div>
        `;
      })
      .join('');

    setHtmlIfChanged(els.voiceGrid, 'voiceGrid', gridHtml);
  }

  syncPreviewVideos(streamers, Boolean(activeStreamObj));
  renderControls();
}

function syncPreviewVideos(streamers, theaterActive) {
  const vids = els.voiceGrid?.querySelectorAll('video[data-preview-stream]');
  if (!vids || vids.length === 0) return;

  const streamMap = new Map(streamers.map((s) => [s.peerId, s.stream]));
  for (const vid of vids) {
    const targetId = vid.dataset.previewStream;
    const stream = !theaterActive ? streamMap.get(targetId) || null : null;
    vid.muted = true;
    vid.disableRemotePlayback = true;
    if (stream) {
      if (vid.srcObject !== stream) {
        vid.srcObject = stream;
      }
      if (vid.paused) {
        vid.play().catch(() => {});
      }
    } else if (vid.srcObject) {
      vid.srcObject = null;
    }
  }
}

function formatFileStatusLine(fileMeta, st) {
  const baseSize = formatFileSize(fileMeta.size);
  if (!st) {
    return fileTransfer.hasLocalFile(fileMeta.id)
      ? `${baseSize} · Pronto para enviar P2P`
      : `${baseSize} · Download P2P direto`;
  }
  if (st.status === 'connecting') return `${baseSize} · Conectando P2P...`;
  if (st.status === 'downloading' || st.status === 'uploading') {
    const verb = st.status === 'uploading' ? 'Enviando' : 'Baixando';
    const pct = Math.round(st.progress || 0);
    const spd = st.speed > 0 ? ` · ${formatTransferSpeed(st.speed)}` : '';
    const eta = st.eta > 0 ? ` · ${formatEta(st.eta)}` : '';
    return `${verb} ${pct}%${spd}${eta}`;
  }
  if (st.status === 'done') {
    const spd = st.speed > 0 ? ` · ${formatTransferSpeed(st.speed)}` : '';
    return `${baseSize} · Concluído${spd}`;
  }
  if (st.status === 'cancelled') return `${baseSize} · Cancelado`;
  if (st.status === 'error') return `${baseSize} · ${st.error || 'Erro na transferência'}`;
  return baseSize;
}

function renderFileCardHtml(fileMeta) {
  if (!fileMeta || !fileMeta.id) return '';
  const safeFileId = escapeHtml(fileMeta.id);
  const st = fileTransfer.getTransferState(fileMeta.id);
  const isActive = st && (st.status === 'downloading' || st.status === 'uploading' || st.status === 'connecting');
  const subCls = st?.status === 'done' ? 'is-ok' : st?.status === 'error' ? 'is-err' : '';
  const pct = st ? Math.min(100, Math.max(0, st.progress || 0)) : 0;
  const subText = formatFileStatusLine(fileMeta, st);

  return `
    <div class="msg-file-card" data-file-card="${safeFileId}">
      <div class="msg-file-top">
        <span class="file-ext-badge">${escapeHtml(getFileExtBadge(fileMeta.name))}</span>
        <div class="msg-file-meta">
          <div class="msg-file-name" title="${escapeHtml(fileMeta.name)}">${escapeHtml(fileMeta.name)}</div>
          <div class="msg-file-sub ${subCls}" data-file-sub>${escapeHtml(subText)}</div>
        </div>
        <div class="msg-file-actions" data-file-actions>
          ${
            isActive
              ? `<button type="button" class="btn btn--ghost btn--sm" data-cancel-file="${safeFileId}">Cancelar</button>`
              : `<button type="button" class="btn btn--primary btn--sm" data-download-file="${safeFileId}">Baixar</button>`
          }
        </div>
      </div>
      <div class="msg-file-progress ${isActive || st?.status === 'done' ? '' : 'hidden'}" data-file-prog-wrap>
        <div class="msg-file-progress-fill" data-file-prog-fill style="width:${pct.toFixed(1)}%"></div>
      </div>
    </div>
  `;
}

function updateFileCardDOM(fileId, st) {
  const card = els.chatMessages?.querySelector(`[data-file-card="${CSS.escape(fileId)}"]`);
  if (!card) return;
  let fileMeta = null;
  for (const m of state.messages.values()) {
    if (m.file?.id === fileId) {
      fileMeta = m.file;
      break;
    }
  }
  if (!fileMeta) return;

  const isActive = st.status === 'downloading' || st.status === 'uploading' || st.status === 'connecting';
  const subEl = card.querySelector('[data-file-sub]');
  if (subEl) {
    subEl.textContent = formatFileStatusLine(fileMeta, st);
    subEl.classList.toggle('is-ok', st.status === 'done');
    subEl.classList.toggle('is-err', st.status === 'error');
  }
  const wrapEl = card.querySelector('[data-file-prog-wrap]');
  const fillEl = card.querySelector('[data-file-prog-fill]');
  if (wrapEl) wrapEl.classList.toggle('hidden', !(isActive || st.status === 'done'));
  if (fillEl) fillEl.style.width = `${Math.min(100, Math.max(0, st.progress || 0)).toFixed(1)}%`;

  const actionsEl = card.querySelector('[data-file-actions]');
  if (actionsEl) {
    const safeFileId = escapeHtml(fileId);
    const wanted = isActive ? 'cancel' : 'download';
    if (actionsEl.dataset.btnMode !== wanted) {
      actionsEl.dataset.btnMode = wanted;
      actionsEl.innerHTML = isActive
        ? `<button type="button" class="btn btn--ghost btn--sm" data-cancel-file="${safeFileId}">Cancelar</button>`
        : `<button type="button" class="btn btn--primary btn--sm" data-download-file="${safeFileId}">Baixar</button>`;
    }
  }
}

function renderChatMessages({ stickBottom = true, forceScroll = false } = {}) {
  renderChatHeader();
  const container = els.chatMessages;
  const nearBottom =
    container.scrollHeight - container.scrollTop - container.clientHeight < 90;

  const isDm = Boolean(state.activeDmPeerId);
  const channelId = isDm ? getDmChannelId(state.peerId, state.activeDmPeerId) : state.activeTextChannel;
  const list = getSortedMessages(channelId);

  let html = '';
  if (isDm) {
    const partner = getPeerProfileCached(state.activeDmPeerId);
    html = `
      <div class="channel-welcome">
        <div class="avatar avatar--md" style="background:${escapeHtml(partner.color || AVATAR_COLORS[0])};margin-bottom:8px">
          ${renderAvatarInner(partner.name, partner.avatar)}
        </div>
        <h2>${escapeHtml(partner.name)}</h2>
        <p>Chat Privado direto via WebRTC P2P. Apenas vocês dois podem ver estas mensagens, áudios e arquivos.</p>
      </div>
    `;
  } else {
    const ch = TEXT_CHANNELS.find((c) => c.id === channelId) || TEXT_CHANNELS[0];
    html = `
      <div class="channel-welcome">
        <div class="channel-welcome-badge">#</div>
        <h2>Bem-vindo a #${escapeHtml(ch.name)}!</h2>
        <p>${escapeHtml(ch.topic)}. As mensagens trafegam direto via WebRTC P2P entre os participantes conectados.</p>
      </div>
    `;
  }

  let prevMsg = null;
  for (const m of list) {
    const grouped =
      prevMsg &&
      prevMsg.peerId === m.peerId &&
      m.ts - prevMsg.ts < 5 * 60 * 1000 &&
      !m.replyTo;

    const safeMsgId = escapeHtml(m.id);
    const reactionsEntries = m.reactions ? Object.entries(m.reactions) : [];
    const reactionsHtml =
      reactionsEntries.length > 0
        ? `<div class="msg-reactions">
            ${reactionsEntries
              .map(([emoji, users]) => {
                const mine = users.includes(state.peerId);
                return `<button class="reaction-chip ${mine ? 'mine' : ''}" data-react-msg="${safeMsgId}" data-react-emoji="${escapeHtml(emoji)}">
                  <span>${escapeHtml(emoji)}</span><span>${users.length}</span>
                </button>`;
              })
              .join('')}
          </div>`
        : '';

    const replyHtml = m.replyTo
      ? `<div class="msg-reply-ref">
          <span>↩</span>
          <strong>${escapeHtml(m.replyTo.name)}</strong>
          <span>${escapeHtml(m.replyTo.text)}</span>
        </div>`
      : '';

    const safeImg =
      typeof m.image === 'string' &&
      /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(m.image) &&
      m.image.length <= 140_000
        ? m.image
        : null;
    const imgHtml = safeImg
      ? `<img class="msg-img" src="${escapeHtml(safeImg)}" alt="Imagem enviada por ${escapeHtml(m.name)}" data-lightbox="1" loading="lazy" />`
      : '';
    const audioHtml = m.audio ? renderAudioCardHtml(m.id, m.audio) : '';
    const fileHtml = m.file ? renderFileCardHtml(m.file) : '';
    const isOwnMsg = m.peerId === state.peerId;
    const deleteBtnHtml = isOwnMsg
      ? `<button class="msg-act-btn msg-act-btn--danger" data-delete-msg="${safeMsgId}" title="Apagar mensagem" aria-label="Apagar mensagem"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></button>`
      : '';

    const hoverActions = `
      <div class="msg-actions">
        ${HOVER_REACTIONS.map(
          (e) => `<button class="msg-act-btn" data-react-msg="${safeMsgId}" data-react-emoji="${e}" title="Reagir com ${e}">${e}</button>`
        ).join('')}
        <button class="msg-act-btn" data-reply-msg="${safeMsgId}" title="Responder">↩</button>
        ${deleteBtnHtml}
      </div>
    `;

    if (grouped) {
      html += `
        <div class="msg-row" data-msg-id="${safeMsgId}">
          <span class="msg-hover-time">${formatTime(m.ts)}</span>
          ${hoverActions}
          ${m.text ? `<div class="msg-body">${formatMessageText(m.text)}</div>` : ''}
          ${imgHtml}
          ${audioHtml}
          ${fileHtml}
          ${reactionsHtml}
        </div>
      `;
    } else {
      const liveProfile = m.peerId === state.peerId ? state.profile : state.peers.get(m.peerId);
      const avatarUrl = liveProfile ? liveProfile.avatar : m.avatar;
      const authorColor = liveProfile?.color || m.color || AVATAR_COLORS[0];
      html += `
        <div class="msg-row msg-group-start" data-msg-id="${safeMsgId}">
          <div class="avatar avatar--md msg-avatar" style="background:${escapeHtml(authorColor)}">
            ${renderAvatarInner(m.name, avatarUrl)}
          </div>
          ${hoverActions}
          ${replyHtml}
          <div class="msg-head">
            <span class="msg-author" style="color:${escapeHtml(authorColor)}">${escapeHtml(m.name)}</span>
            <span class="msg-time">${formatFullTimestamp(m.ts)}</span>
          </div>
          ${m.text ? `<div class="msg-body">${formatMessageText(m.text)}</div>` : ''}
          ${imgHtml}
          ${audioHtml}
          ${fileHtml}
          ${reactionsHtml}
        </div>
      `;
    }

    prevMsg = m;
  }

  container.innerHTML = html;

  if (forceScroll || (stickBottom && nearBottom)) {
    container.scrollTop = container.scrollHeight;
  }
}

function renderTypingBar() {
  const now = Date.now();
  const active = [];
  for (const [pid, info] of state.typingPeers) {
    if (info.expiresAt <= now) {
      state.typingPeers.delete(pid);
    } else if (info.channel === state.activeTextChannel) {
      active.push(info.name);
    }
  }
  if (active.length === 0) {
    els.typingBar.textContent = '';
  } else if (active.length === 1) {
    els.typingBar.textContent = `${active[0]} está digitando...`;
  } else {
    els.typingBar.textContent = `${active.slice(0, 2).join(' e ')} estão digitando...`;
  }
}

function renderMembers() {
  const all = getAllParticipants();
  const inVoice = all.filter((u) => u.voiceChannel);
  const onlineOnly = all.filter((u) => !u.voiceChannel);

  const renderRow = (u) => {
    const speaking = state.speakingPeers.has(u.peerId);
    const vch = u.voiceChannel
      ? VOICE_CHANNELS.find((c) => c.id === u.voiceChannel)?.name || 'Voz'
      : null;
    const isLive = u.isSelf ? Boolean(state.localScreenStream) : state.remoteScreenStreams.has(u.peerId);
    const ping = state.peerPings.get(u.peerId);
    const sub = vch
      ? `${vch}${isLive ? ' · AO VIVO' : ''}`
      : u.isSelf
        ? 'Você · Online'
        : ping?.rttMs
          ? `P2P direto · ${ping.rttMs}ms`
          : 'Online';

    const statusTags = [];
    if (u.voiceChannel && u.deafened) {
      statusTags.push('<span class="member-mute-tag">Surdo</span>');
    } else if (u.voiceChannel && u.muted) {
      statusTags.push('<span class="member-mute-tag">Mudo</span>');
    }
    if (isLive) {
      statusTags.push('<span class="live-pill">LIVE</span>');
    }

    const safePeerId = escapeHtml(u.peerId);
    const dmChId = !u.isSelf ? getDmChannelId(state.peerId, u.peerId) : null;
    const dmUnread = dmChId ? state.unreadCounts.get(dmChId) || 0 : 0;
    const isSelected = !u.isSelf && state.selectedMemberPeerId === u.peerId;

    return `
      <div class="member-item">
        <div class="member-row ${!u.isSelf ? 'member-row--clickable' : ''} ${isSelected ? 'member-row--selected' : ''}" ${!u.isSelf ? `data-select-member="${safePeerId}" role="button" tabindex="0"` : ''}>
          <div class="avatar avatar--sm ${speaking ? 'speaking' : ''}" data-speaking-id="${safePeerId}" style="background:${escapeHtml(u.color)}">
            ${renderAvatarInner(u.name, u.avatar)}
            <span class="status-dot status-dot--online"></span>
          </div>
          <div class="member-info">
            <div class="member-name">${escapeHtml(u.name)}${u.isSelf ? ' (você)' : ''}</div>
            <div class="member-sub ${vch ? 'is-voice' : ''}">${escapeHtml(sub)}</div>
          </div>
          ${dmUnread > 0 ? `<span class="member-dm-unread" title="${dmUnread} mensagem(ns) privada(s)">${dmUnread > 99 ? '99+' : dmUnread}</span>` : ''}
          ${statusTags.length > 0 ? `<div class="member-status-icons">${statusTags.join('')}</div>` : ''}
        </div>
        ${
          isSelected
            ? `<div class="member-action-drawer">
                <button type="button" class="btn-private-chat" data-open-dm="${safePeerId}">
                  <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z"/>
                  </svg>
                  <span>Chat Privado</span>
                </button>
              </div>`
            : ''
        }
      </div>
    `;
  };

  let html = '';
  if (inVoice.length > 0) {
    html += `<div class="member-section-title"><span>Na sala de voz</span><span>${inVoice.length}</span></div>`;
    html += inVoice.map(renderRow).join('');
  }
  html += `<div class="member-section-title"><span>Online</span><span>${onlineOnly.length}</span></div>`;
  html += onlineOnly.map(renderRow).join('');

  setHtmlIfChanged(els.membersList, 'membersList', html);
}

function renderNetworkStatus() {
  if (!els.settingsNetDot || !els.settingsNetText) return;

  const totalOnline = state.peers.size + 1;
  let p2pCount = 0;
  for (const p of state.peerPings.values()) {
    if (p.state === 'connected') p2pCount += 1;
  }

  const ok = state.serverMeta.status === 'online';
  const cls = ok ? 'ok' : state.serverMeta.status === 'reconnecting' ? 'err' : '';
  els.settingsNetDot.className = `settings-net-dot ${cls}`;

  if (!ok) {
    els.settingsNetText.textContent = 'Reconectando...';
  } else if (p2pCount > 0) {
    els.settingsNetText.textContent = `P2P Direto · ${totalOnline} online`;
  } else {
    els.settingsNetText.textContent = `Online · ${totalOnline} na sala`;
  }
}

// ---------------------------------------------------------------------------
// Modals: Profile Setup, Screen Presets, Settings, Diagnostics
// ---------------------------------------------------------------------------
function renderColorSwatches(container) {
  if (!container) return;
  container.innerHTML = AVATAR_COLORS.map(
    (c) =>
      `<button type="button" class="swatch ${c === state.profile.color ? 'selected' : ''}" data-color="${c}" style="background:${c}" aria-label="Cor ${c}"></button>`
  ).join('');
}

async function handleAvatarFileSelected(file, { liveSync = false } = {}) {
  if (!file) return;
  if (!file.type.startsWith('image/')) {
    toast('Selecione um arquivo de imagem válido (PNG, JPG ou WebP).', 'warn');
    return;
  }
  try {
    const dataUrl = await compressAvatarFile(file);
    if (!isValidAvatarUrl(dataUrl)) {
      throw new Error('Formato de imagem não suportado.');
    }
    state.profile.avatar = dataUrl;
    const saved = saveStorage('lc_avatar', dataUrl);
    if (!saved) {
      toast('Foto aplicada, mas o armazenamento local do navegador está cheio.', 'warn', 4200);
    }
    syncAvatarPickers();
    if (liveSync) {
      broadcastProfileUpdate();
      toast('Foto de perfil atualizada!', 'ok');
    }
  } catch (err) {
    toast(err?.message || 'Não foi possível processar a foto de perfil.', 'err');
  }
}

function removeProfileAvatar({ liveSync = false } = {}) {
  if (!state.profile.avatar) return;
  state.profile.avatar = null;
  removeStorage('lc_avatar');
  syncAvatarPickers();
  if (liveSync) {
    broadcastProfileUpdate();
    toast('Foto de perfil removida.', 'info');
  }
}

function renderScreenPresets() {
  if (!SCREEN_PRESETS[state.selectedScreenPreset]) {
    state.selectedScreenPreset = 'ultra';
  }
  els.screenPresetGrid.innerHTML = Object.entries(SCREEN_PRESETS)
    .map(([key, p]) => {
      const [rawTitle, rawSub] = p.label.split(' (');
      const resLabel = rawTitle.split('·')[0].trim();
      const fps = Number(p.frameRate) || 60;
      const isHighFps = fps >= 60;
      const fpsLabel = fps >= 120 ? `Max ${fps}fps` : `${fps}fps`;
      const mbps = p.maxBitrate
        ? `${(p.maxBitrate / 1_000_000).toFixed(p.maxBitrate % 1_000_000 === 0 ? 0 : 1)} Mbps`
        : '';
      return `
        <button type="button" class="preset-card ${state.selectedScreenPreset === key ? 'selected' : ''}" data-preset="${key}">
          <div class="preset-head">
            <div class="preset-title">${escapeHtml(resLabel)}</div>
            <span class="preset-fps ${isHighFps ? 'preset-fps--60' : ''}">${escapeHtml(fpsLabel)}</span>
          </div>
          <div class="preset-sub">${escapeHtml((rawSub || '').replace(')', ''))}</div>
          ${mbps ? `<div class="preset-meta"><span class="preset-rate">até ${escapeHtml(mbps)}</span></div>` : ''}
        </button>
      `;
    })
    .join('');
}

function flushSettingsName() {
  clearTimeout(settingsNameTimer);
  settingsNameTimer = null;
  const newName = els.settingsName.value.trim().slice(0, MAX_NAME_LEN);
  if (newName && newName !== state.profile.name) {
    state.profile.name = newName;
    saveStorage('lc_name', newName);
    syncAvatarPickers(newName);
    broadcastProfileUpdate();
  }
}

function handleNsStatusUpdate(info) {
  if (!info || typeof info !== 'object') return;
  state.nsStatus = { ...state.nsStatus, ...info };
  renderNsUi();
}

function pushNsConfigToProcessor() {
  state.voiceProcessor?.setNsConfig?.({
    enabled: state.audioSettings.nsEnabled,
    intensity: state.audioSettings.nsIntensity,
    mode: state.audioSettings.nsMode,
    voiceIsolation: state.audioSettings.voiceIsolation,
    abMode: state.abMode,
  });
}

function stopMicTestSafe() {
  const wasActive = state.micTestActive || state.abMode !== 'processed';
  state.micTestActive = false;
  state.abMode = 'processed';
  state.voiceProcessor?.setMicTest?.(false);
  if (wasActive) {
    pushNsConfigToProcessor();
  }
  renderNsUi();
}

function renderNsUi() {
  const s = state.audioSettings;
  const info = state.voiceProcessor?.getNsState?.() || state.nsStatus || { status: 'disabled' };
  const status = !s.nsEnabled ? 'disabled' : info.status || (state.voiceProcessor ? 'loading' : 'disabled');

  if (els.optNsEnabled) els.optNsEnabled.checked = s.nsEnabled;
  if (els.nsControlsBody) els.nsControlsBody.classList.toggle('is-disabled', !s.nsEnabled);

  const intensityPct = Math.round(s.nsIntensity * 100);
  if (els.settingsNsIntensity) {
    els.settingsNsIntensity.value = String(intensityPct);
    els.settingsNsIntensity.style.setProperty('--range-pct', `${intensityPct}%`);
  }
  if (els.settingsNsIntensityVal) {
    els.settingsNsIntensityVal.textContent = `${intensityPct}%`;
  }
  if (els.optVoiceIsolation) {
    els.optVoiceIsolation.checked = s.voiceIsolation;
  }

  if (els.nsModeGroup) {
    els.nsModeGroup.querySelectorAll('[data-ns-mode]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.nsMode === s.nsMode);
    });
  }

  if (els.abCompareGroup) {
    els.abCompareGroup.querySelectorAll('[data-ab-mode]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.abMode === state.abMode);
    });
  }

  if (els.btnMicTest) {
    els.btnMicTest.classList.toggle('is-testing', state.micTestActive);
    els.btnMicTest.textContent = state.micTestActive ? 'Parar Teste' : 'Testar Microfone';
  }

  if (els.nsStatusDot && els.nsStatusText) {
    els.nsStatusDot.className = 'ns-status-dot';
    if ((status === 'active' || status === 'ready') && s.nsEnabled) {
      els.nsStatusDot.classList.add('is-active');
      const engine = info.simd ? 'GTCRN WASM SIMD' : 'GTCRN WASM';
      const ms = typeof info.inferMs === 'number' ? ` · ${info.inferMs.toFixed(1)} ms` : '';
      els.nsStatusText.textContent = `${engine}${ms}`;
    } else if (status === 'loading') {
      els.nsStatusDot.classList.add('is-loading');
      els.nsStatusText.textContent = 'Carregando modelo...';
    } else if (status === 'fallback') {
      els.nsStatusDot.classList.add('is-fallback');
      els.nsStatusText.textContent = 'Fallback';
    } else if (status === 'error') {
      els.nsStatusDot.classList.add('is-error');
      els.nsStatusText.textContent = 'Erro';
    } else {
      els.nsStatusDot.classList.add('is-disabled');
      els.nsStatusText.textContent = s.nsEnabled ? 'Pronto' : 'Desativado';
    }
  }

  if (els.nsTelemetry) {
    if (!s.nsEnabled) {
      els.nsTelemetry.textContent = 'Supressão neural desativada';
    } else if (status === 'active' || status === 'ready') {
      const inferStr = typeof info.inferMs === 'number' ? `${info.inferMs.toFixed(1)} ms / 16 ms` : '—';
      const nrVal = typeof info.nrDb === 'number' ? `${info.nrDb <= 0 ? info.nrDb.toFixed(0) : `-${info.nrDb.toFixed(0)}`} dB` : '—';
      const abTag = state.abMode === 'original' ? ' · Ouvindo Original (Bypass)' : '';
      els.nsTelemetry.textContent = `Inferência: ${inferStr} · Redução: ${nrVal}${abTag}`;
    } else if (status === 'loading') {
      els.nsTelemetry.textContent = 'Inicializando motor neural GTCRN em WebAssembly...';
    } else if (status === 'fallback' || status === 'error') {
      els.nsTelemetry.textContent = info.message || 'Usando filtro de fallback do navegador';
    } else {
      els.nsTelemetry.textContent = 'Aguardando entrada na sala de voz para telemetria ao vivo';
    }
  }
}

async function openSettingsModal() {
  els.settingsName.value = state.profile.name;
  renderColorSwatches(els.settingsColors);
  syncAvatarPickers(state.profile.name);

  const micPct = Math.round(state.audioSettings.micGain * 100);
  const outPct = Math.round(state.audioSettings.outputVolume * 100);
  els.settingsMicGain.value = String(micPct);
  els.settingsMicGain.style.setProperty('--range-pct', `${Math.round((micPct / 400) * 100)}%`);
  els.settingsMicGainVal.textContent = `${micPct}%`;
  els.settingsOutVol.value = String(outPct);
  els.settingsOutVol.style.setProperty('--range-pct', `${Math.round((outPct / 250) * 100)}%`);
  els.settingsOutVolVal.textContent = `${outPct}%`;
  if (els.optVoiceBoost) els.optVoiceBoost.checked = state.audioSettings.voiceBoost;
  els.optStudio.checked = state.audioSettings.studioMode;
  els.optSfx.checked = state.audioSettings.soundsEnabled;
  renderNsUi();
  renderNetworkStatus();
  themeStudio?.syncUi();

  // Populate audio input devices
  els.settingsMicSelect.innerHTML = '<option value="">Padrão do sistema</option>';
  try {
    if (navigator.mediaDevices?.enumerateDevices) {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const mics = devices.filter((d) => d.kind === 'audioinput');
      for (const mic of mics) {
        const opt = document.createElement('option');
        opt.value = mic.deviceId;
        opt.textContent = mic.label || `Microfone (${mic.deviceId.slice(0, 6)})`;
        if (mic.deviceId === state.audioSettings.deviceId) opt.selected = true;
        els.settingsMicSelect.appendChild(opt);
      }
    }
  } catch {
    // ignore
  }

  els.modalSettings.classList.remove('hidden');
}

async function saveSettings() {
  clearTimeout(settingsNameTimer);
  settingsNameTimer = null;

  const newName = els.settingsName.value.trim().slice(0, MAX_NAME_LEN);
  if (newName) {
    state.profile.name = newName;
    saveStorage('lc_name', newName);
  }

  const prevDev = state.audioSettings.deviceId;
  const prevStudio = state.audioSettings.studioMode;

  state.audioSettings.deviceId = els.settingsMicSelect.value;
  state.audioSettings.voiceBoost = els.optVoiceBoost ? els.optVoiceBoost.checked : true;
  state.audioSettings.studioMode = els.optStudio.checked;
  state.audioSettings.micGain = Math.max(0, Math.min(4, Number(els.settingsMicGain.value) / 100));
  state.audioSettings.outputVolume = Math.max(0, Math.min(2.5, Number(els.settingsOutVol.value) / 100));
  state.audioSettings.soundsEnabled = els.optSfx.checked;
  state.audioSettings.nsEnabled = els.optNsEnabled ? els.optNsEnabled.checked : true;
  state.audioSettings.nsIntensity = els.settingsNsIntensity
    ? Math.max(0, Math.min(1, Number(els.settingsNsIntensity.value) / 100))
    : 0.85;
  state.audioSettings.voiceIsolation = els.optVoiceIsolation ? els.optVoiceIsolation.checked : true;

  audio.setSoundsEnabled(state.audioSettings.soundsEnabled);
  saveStorage('lc_device_id', state.audioSettings.deviceId);
  saveStorage('lc_sfx', state.audioSettings.soundsEnabled ? '1' : '0');
  saveStorage('lc_voice_boost', state.audioSettings.voiceBoost ? '1' : '0');
  saveStorage('lc_studio', state.audioSettings.studioMode ? '1' : '0');
  saveStorage('lc_mic_gain', String(state.audioSettings.micGain));
  saveStorage('lc_out_vol', String(state.audioSettings.outputVolume));
  saveStorage('lc_ns_enabled', state.audioSettings.nsEnabled ? '1' : '0');
  saveStorage('lc_ns_intensity', String(state.audioSettings.nsIntensity));
  saveStorage('lc_ns_mode', state.audioSettings.nsMode);
  saveStorage('lc_voice_isolation', state.audioSettings.voiceIsolation ? '1' : '0');
  saveStorage('lc_color', state.profile.color);
  if (state.profile.avatar) {
    saveStorage('lc_avatar', state.profile.avatar);
  } else {
    removeStorage('lc_avatar');
  }

  state.voiceProcessor?.setInputGain?.(state.audioSettings.micGain);
  state.voiceProcessor?.setVoiceBoost?.(state.audioSettings.voiceBoost);
  stopMicTestSafe();
  pushNsConfigToProcessor();
  applyDeafenToAudioElements();
  rtc?.setVoiceBitrate(state.audioSettings.studioMode ? 256_000 : 160_000);

  // Re-acquire mic seamlessly if audio constraints changed while in voice
  const audioChanged =
    prevDev !== state.audioSettings.deviceId ||
    prevStudio !== state.audioSettings.studioMode;

  if (audioChanged) {
    await reacquireLocalMicIfNeeded();
  }

  bumpStateSeq();
  rtc?.broadcastState();
  signaling?.syncNow('sync');
  els.modalSettings.classList.add('hidden');
  renderAll();
  toast('Configurações salvas!', 'ok');
}

async function openDiagModal() {
  els.modalDiag.classList.remove('hidden');
  let savedTurn = null;
  try {
    savedTurn = JSON.parse(loadStorage('lc_turn', 'null') || 'null');
  } catch {
    savedTurn = null;
  }
  if (savedTurn) {
    els.turnUrl.value = savedTurn.urls || '';
    els.turnUser.value = savedTurn.username || '';
    els.turnPass.value = savedTurn.credential || '';
  }
  await refreshDiagnostics();
  clearInterval(diagRefreshTimer);
  diagRefreshTimer = setInterval(refreshDiagnostics, 2000);
}

async function refreshDiagnostics() {
  if (els.modalDiag.classList.contains('hidden')) {
    clearInterval(diagRefreshTimer);
    return;
  }
  const modeLabel =
    state.serverMeta.mode === 'redis'
      ? 'Vercel + Redis'
      : 'Vercel Serverless (Memória)';
  const totalOnline = state.peers.size + 1;

  els.diagSummary.innerHTML = `
    <div class="diag-stat">
      <div class="diag-stat-label">Sinalização</div>
      <div class="diag-stat-val">${escapeHtml(modeLabel)}</div>
    </div>
    <div class="diag-stat">
      <div class="diag-stat-label">Região / Ping API</div>
      <div class="diag-stat-val">${escapeHtml(state.serverMeta.region)} · ${state.serverMeta.rttMs} ms</div>
    </div>
    <div class="diag-stat">
      <div class="diag-stat-label">Participantes</div>
      <div class="diag-stat-val">${totalOnline} online</div>
    </div>
    <div class="diag-stat">
      <div class="diag-stat-label">Mídia & Chat</div>
      <div class="diag-stat-val">100% WebRTC P2P</div>
    </div>
  `;

  const peers = rtc ? await rtc.getDiagnostics() : [];
  if (peers.length === 0) {
    els.diagPeers.innerHTML =
      '<div class="diag-peer-row"><span>Nenhum outro participante conectado no momento. Assim que alguém entrar na sala, a telemetria P2P aparecerá aqui.</span></div>';
  } else {
    els.diagPeers.innerHTML = peers
      .map((p) => {
        const metaParts = [
          p.connectionState,
          `DC:${p.dcState}`,
          p.rttMs ? `${p.rttMs}ms` : '—',
          typeof p.jitterMs === 'number' ? `jitter ${p.jitterMs}ms` : null,
          p.candidateType,
        ].filter(Boolean);

        const audioParts = [
          p.audioCodec ? formatCodecLabel(p.audioCodec) : null,
          p.audioKbps > 0 ? formatBitrate(p.audioKbps) : null,
        ].filter(Boolean);

        const videoParts = [
          p.videoCodec ? formatCodecLabel(p.videoCodec) : null,
          typeof p.videoFps === 'number' && p.videoFps > 0 ? `${p.videoFps}fps` : null,
          p.videoKbps > 0 ? formatBitrate(p.videoKbps) : null,
        ].filter(Boolean);

        const chips = [];
        if (audioParts.length > 0) {
          chips.push(`<span class="diag-chip diag-chip--audio">Áudio · ${escapeHtml(audioParts.join(' · '))}</span>`);
        }
        if (videoParts.length > 0) {
          chips.push(`<span class="diag-chip diag-chip--video">Vídeo · ${escapeHtml(videoParts.join(' · '))}</span>`);
        }

        return `
          <div class="diag-peer-row">
            <div class="diag-peer-top">
              <strong>${escapeHtml(p.name)}</strong>
              <span class="diag-peer-meta">${escapeHtml(metaParts.join(' · '))}</span>
            </div>
            ${chips.length > 0 ? `<div class="diag-peer-streams">${chips.join('')}</div>` : ''}
          </div>
        `;
      })
      .join('');
  }
}

function loadSavedTurnConfig() {
  try {
    const raw = JSON.parse(loadStorage('lc_turn', 'null') || 'null');
    if (raw && raw.urls) return [raw];
  } catch {
    // ignore
  }
  return [];
}

// ---------------------------------------------------------------------------
// Mobile Drawer Helpers
// ---------------------------------------------------------------------------
function closeMobileDrawers() {
  els.membersSidebar.classList.remove('mobile-open');
  els.mobileBackdrop.classList.add('hidden');
}

// ---------------------------------------------------------------------------
// Event Wiring
// ---------------------------------------------------------------------------
function initEvents() {
  // Emoji popover population
  els.emojiPopover.innerHTML = QUICK_EMOJIS.map(
    (e) => `<button type="button" class="emoji-item" data-insert-emoji="${e}">${e}</button>`
  ).join('');

  // Hydrate persisted screen share / theater controls
  const initStreamPct = Math.round(state.streamVolume * 100);
  els.streamVolume.value = String(initStreamPct);
  els.streamVolume.style.setProperty('--range-pct', `${initStreamPct}%`);
  els.btnStreamMute.classList.toggle('is-off', state.streamMuted);
  const initIsFill = state.streamFit === 'fill';
  els.screenVideo.classList.toggle('is-fill', initIsFill);
  els.btnStreamFit.classList.toggle('active', initIsFill);
  els.btnStreamFit.textContent = initIsFill ? 'Ajustar' : 'Preencher';
  els.screenAudioToggle.checked = state.screenIncludeAudio;

  // Direct-Entry RiDisc Room Hub (Create with Password / Join with Password)
  if (els.hubName) els.hubName.value = state.profile.name;
  syncAvatarPickers(state.profile.name);
  setHubMode('create');

  els.hubAvatarBtn?.addEventListener('click', () => els.hubAvatarInput?.click());
  els.hubAvatarInput?.addEventListener('change', async () => {
    const file = els.hubAvatarInput.files?.[0];
    els.hubAvatarInput.value = '';
    if (file) await handleAvatarFileSelected(file, { liveSync: false });
  });

  els.hubName?.addEventListener('input', () => {
    const draft = els.hubName.value.trim().slice(0, MAX_NAME_LEN);
    if (draft) {
      state.profile.name = draft;
      saveStorage('lc_name', draft);
    }
    syncAvatarPickers(draft || state.profile.name);
  });

  els.hubModeTabs?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-hub-mode]');
    if (!btn) return;
    setHubMode(btn.dataset.hubMode);
    els.hubRoomPassword?.focus();
  });

  els.btnToggleHubPass?.addEventListener('click', () => {
    if (!els.hubRoomPassword) return;
    const isPass = els.hubRoomPassword.type === 'password';
    els.hubRoomPassword.type = isPass ? 'text' : 'password';
    els.btnToggleHubPass.setAttribute('aria-label', isPass ? 'Ocultar senha' : 'Mostrar senha');
  });

  els.hubRoomPassword?.addEventListener('input', () => {
    els.hubError?.classList.add('hidden');
  });

  let hubSubmitting = false;
  els.hubRoomForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (hubSubmitting) return;
    audio.ensureContext();

    const name = els.hubName?.value?.trim().slice(0, MAX_NAME_LEN) || state.profile.name || generateDefaultName();
    state.profile.name = name;
    saveStorage('lc_name', name);

    const password = (els.hubRoomPassword?.value || '').trim();
    if (!password) {
      showHubError(
        state.hubMode === 'create'
          ? 'Crie uma senha para sua sala.'
          : 'Digite a senha da sala para entrar.'
      );
      return;
    }
    if (state.hubMode === 'create' && password.length < 2) {
      showHubError('A senha da sala precisa ter pelo menos 2 caracteres.');
      return;
    }

    hubSubmitting = true;
    if (els.btnHubSubmit) {
      els.btnHubSubmit.disabled = true;
      els.btnHubSubmit.textContent =
        state.hubMode === 'create' ? 'Criando sala...' : 'Conectando...';
    }
    els.hubError?.classList.add('hidden');

    try {
      const res =
        state.hubMode === 'create'
          ? await createRoomWithPassword(password, els.hubRoomName?.value?.trim() || '')
          : await joinRoomWithPassword(password);

      if (res && res.ok && res.roomId && res.roomToken) {
        if (els.hubRoomPassword) els.hubRoomPassword.value = '';
        connectToRoom({
          roomId: res.roomId,
          roomName: res.roomName,
          roomToken: res.roomToken,
          password,
        });
      } else {
        showHubError(res?.error || 'Não foi possível conectar à sala.');
      }
    } catch {
      showHubError('Não foi possível conectar ao servidor. Tente novamente.');
    } finally {
      hubSubmitting = false;
      if (els.btnHubSubmit) {
        els.btnHubSubmit.disabled = false;
        els.btnHubSubmit.textContent =
          state.hubMode === 'create' ? 'Criar e Entrar na Sala' : 'Entrar na Sala';
      }
    }
  });

  // Topbar Room actions (copy room password / switch room)
  els.btnRoomCopyPass?.addEventListener('click', async () => {
    if (!state.roomPassword) return;
    try {
      await navigator.clipboard.writeText(state.roomPassword);
      toast('Senha da sala copiada! Envie para quem vai entrar.', 'ok');
    } catch {
      toast(`Senha da sala: ${state.roomPassword}`, 'info', 5000);
    }
  });

  els.btnSwitchRoom?.addEventListener('click', () => {
    disconnectFromRoom();
    toast('Você saiu da sala. Crie uma nova ou entre com outra senha.', 'info');
  });

  // Settings modal profile controls (all auto-save & apply immediately!)
  const triggerSettingsAvatarPick = () => els.settingsAvatarInput.click();
  els.settingsAvatarBtn.addEventListener('click', triggerSettingsAvatarPick);
  els.btnSettingsAvatarPick.addEventListener('click', triggerSettingsAvatarPick);
  els.btnSettingsAvatarRemove.addEventListener('click', () => removeProfileAvatar({ liveSync: true }));
  els.settingsAvatarInput.addEventListener('change', async () => {
    const file = els.settingsAvatarInput.files?.[0];
    els.settingsAvatarInput.value = '';
    if (file) await handleAvatarFileSelected(file, { liveSync: true });
  });

  els.settingsColors.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-color]');
    if (!btn) return;
    state.profile.color = btn.dataset.color;
    saveStorage('lc_color', state.profile.color);
    els.settingsColors.querySelectorAll('.swatch').forEach((s) => s.classList.toggle('selected', s === btn));
    syncAvatarPickers(els.settingsName.value.trim() || state.profile.name);
    broadcastProfileUpdate();
  });

  els.settingsName.addEventListener('input', () => {
    const draft = els.settingsName.value.trim().slice(0, MAX_NAME_LEN);
    syncAvatarPickers(draft || state.profile.name);
    clearTimeout(settingsNameTimer);
    if (draft) {
      settingsNameTimer = setTimeout(flushSettingsName, 320);
    }
  });
  els.settingsName.addEventListener('change', flushSettingsName);
  els.settingsName.addEventListener('blur', flushSettingsName);

  // Settings modal audio controls (all auto-save & apply immediately!)
  els.settingsMicSelect.addEventListener('change', () => {
    state.audioSettings.deviceId = els.settingsMicSelect.value;
    saveStorage('lc_device_id', state.audioSettings.deviceId);
    reacquireLocalMicIfNeeded();
  });

  els.optStudio.addEventListener('change', () => {
    state.audioSettings.studioMode = Boolean(els.optStudio.checked);
    saveStorage('lc_studio', state.audioSettings.studioMode ? '1' : '0');
    rtc?.setVoiceBitrate(state.audioSettings.studioMode ? 256_000 : 160_000);
    reacquireLocalMicIfNeeded();
  });

  els.optSfx.addEventListener('change', () => {
    state.audioSettings.soundsEnabled = Boolean(els.optSfx.checked);
    saveStorage('lc_sfx', state.audioSettings.soundsEnabled ? '1' : '0');
    audio.setSoundsEnabled(state.audioSettings.soundsEnabled);
  });

  // Neural Noise Suppression (GTCRN) controls (auto-save + live apply)
  els.optNsEnabled?.addEventListener('change', () => {
    const enabled = Boolean(els.optNsEnabled.checked);
    state.audioSettings.nsEnabled = enabled;
    saveStorage('lc_ns_enabled', enabled ? '1' : '0');
    pushNsConfigToProcessor();
    const rawTrack = state.rawMicStream?.getAudioTracks?.()[0];
    if (rawTrack?.applyConstraints) {
      rawTrack
        .applyConstraints({
          echoCancellation: true,
          noiseSuppression: !enabled && !state.audioSettings.studioMode,
          autoGainControl: true,
        })
        .catch(() => {});
    }
    renderNsUi();
  });

  els.nsModeGroup?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-ns-mode]');
    if (!btn) return;
    const mode = btn.dataset.nsMode;
    if (!['adaptive', 'fidelity', 'balanced'].includes(mode)) return;
    state.audioSettings.nsMode = mode;
    saveStorage('lc_ns_mode', mode);
    pushNsConfigToProcessor();
    renderNsUi();
  });

  els.settingsNsIntensity?.addEventListener('input', () => {
    const pct = Number(els.settingsNsIntensity.value);
    const val = Math.max(0, Math.min(1, pct / 100));
    els.settingsNsIntensity.style.setProperty('--range-pct', `${pct}%`);
    if (els.settingsNsIntensityVal) els.settingsNsIntensityVal.textContent = `${pct}%`;
    state.audioSettings.nsIntensity = val;
    saveStorage('lc_ns_intensity', String(val));
    pushNsConfigToProcessor();
  });

  els.optVoiceIsolation?.addEventListener('change', () => {
    const enabled = Boolean(els.optVoiceIsolation.checked);
    state.audioSettings.voiceIsolation = enabled;
    saveStorage('lc_voice_isolation', enabled ? '1' : '0');
    pushNsConfigToProcessor();
  });

  els.btnMicTest?.addEventListener('click', () => {
    if (!state.voiceProcessor) {
      toast('Entre na Sala de Voz para testar o microfone em tempo real.', 'warn');
      return;
    }
    state.micTestActive = !state.micTestActive;
    state.voiceProcessor.setMicTest?.(state.micTestActive);
    if (!state.micTestActive && state.abMode !== 'processed') {
      state.abMode = 'processed';
      pushNsConfigToProcessor();
    }
    renderNsUi();
  });

  els.abCompareGroup?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-ab-mode]');
    if (!btn) return;
    const mode = btn.dataset.abMode === 'original' ? 'original' : 'processed';
    state.abMode = mode;
    pushNsConfigToProcessor();
    renderNsUi();
  });

  const toggleChatDrawer = () => {
    state.sideChatOpen = !state.sideChatOpen;
    saveStorage('lc_sidechat_open', state.sideChatOpen ? '1' : '0');
    if (state.sideChatOpen) {
      state.unreadCounts.set(state.activeTextChannel, 0);
      if (window.innerWidth < 1360) {
        state.membersOpen = false;
      }
    }
    renderHeaderAndLayout();
    renderChannels();
    renderControls();
    if (state.sideChatOpen) {
      renderChatMessages({ stickBottom: true, forceScroll: true });
      els.chatInput.focus();
    }
  };

  // Header buttons
  els.btnChatBackGeral?.addEventListener('click', openGeneralChat);
  els.btnCloseSidechat?.addEventListener('click', () => {
    if (state.sideChatOpen) toggleChatDrawer();
  });
  els.btnTopSettings.addEventListener('click', openSettingsModal);

  // Members sidebar: click participant -> reveal "Chat Privado" -> open private DM
  els.membersList?.addEventListener('click', (e) => {
    const dmBtn = e.target.closest('[data-open-dm]');
    if (dmBtn) {
      openPrivateChat(dmBtn.dataset.openDm);
      return;
    }
    const row = e.target.closest('[data-select-member]');
    if (!row) return;
    const pid = row.dataset.selectMember;
    state.selectedMemberPeerId = state.selectedMemberPeerId === pid ? null : pid;
    renderMembers();
  });

  els.membersList?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target.closest('[data-select-member]');
    if (!row) return;
    e.preventDefault();
    const pid = row.dataset.selectMember;
    state.selectedMemberPeerId = state.selectedMemberPeerId === pid ? null : pid;
    renderMembers();
  });

  // Settings footer network utility
  els.btnSettingsDiag?.addEventListener('click', () => {
    flushSettingsName();
    stopMicTestSafe();
    els.modalSettings.classList.add('hidden');
    openDiagModal();
  });

  // Global user-gesture audio unlock so remote voices never stay stuck on <audio volume=1.0> fallback
  const unlockAudioEngine = () => {
    const ctx = audio.ensureContext();
    if (!ctx) return;
    if (ctx.state === 'running') {
      let needsWebAudioUpgrade = false;
      for (const el of state.remoteAudioEls.values()) {
        if (!el.muted) {
          needsWebAudioUpgrade = true;
          break;
        }
      }
      if (needsWebAudioUpgrade) {
        applyDeafenToAudioElements();
      }
    } else if (typeof ctx.resume === 'function') {
      ctx
        .resume()
        .then(() => {
          if (ctx.state === 'running') {
            applyDeafenToAudioElements();
          }
        })
        .catch(() => {});
    }
  };
  window.addEventListener('pointerdown', unlockAudioEngine, { passive: true });
  window.addEventListener('keydown', unlockAudioEngine, { passive: true });

  els.mobileBackdrop.addEventListener('click', closeMobileDrawers);

  els.btnToggleMembers.addEventListener('click', () => {
    if (window.innerWidth <= 1024) {
      const opening = !els.membersSidebar.classList.contains('mobile-open');
      closeMobileDrawers();
      if (opening) {
        els.membersSidebar.classList.remove('hidden');
        els.membersSidebar.classList.add('mobile-open');
        els.mobileBackdrop.classList.remove('hidden');
      }
    } else {
      state.membersOpen = !state.membersOpen;
      saveStorage('lc_members_open', state.membersOpen ? '1' : '0');
      if (state.membersOpen && state.sideChatOpen && window.innerWidth < 1360) {
        state.sideChatOpen = false;
        saveStorage('lc_sidechat_open', '0');
      }
      renderHeaderAndLayout();
      renderControls();
    }
  });

  // Voice controls
  els.btnVcMute.addEventListener('click', toggleMute);
  els.btnVcDeafen.addEventListener('click', toggleDeafen);
  els.btnJoinVoiceCta.addEventListener('click', () => joinVoiceChannel(state.activeVoiceView));
  els.btnVcScreen.addEventListener('click', openScreenShareModal);
  els.btnVcLeave.addEventListener('click', () => leaveVoiceChannel());
  els.btnVcSidechat.addEventListener('click', toggleChatDrawer);

  // Screen Share modal
  els.screenAudioToggle.addEventListener('change', () => {
    state.screenIncludeAudio = Boolean(els.screenAudioToggle.checked);
    saveStorage('lc_screen_audio', state.screenIncludeAudio ? '1' : '0');
  });
  $('btn-confirm-screen').addEventListener('click', startScreenShare);

  // Screen Theater controls
  els.btnStopFromTheater.addEventListener('click', () => stopScreenShare());
  els.btnTheaterClose.addEventListener('click', () => {
    state.watchingStreamPeerId = null;
    state.theaterMinimized = false;
    renderVoiceStage();
  });

  els.theaterSwitcher.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-watch-stream]');
    if (!btn) return;
    state.watchingStreamPeerId = btn.dataset.watchStream;
    state.theaterMinimized = false;
    renderVoiceStage();
  });

  els.voiceGrid.addEventListener('click', (e) => {
    const liveBtn = e.target.closest('[data-watch-stream]');
    if (!liveBtn) return;
    state.watchingStreamPeerId = liveBtn.dataset.watchStream;
    state.theaterMinimized = false;
    renderVoiceStage();
  });

  els.voiceGrid.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const card = e.target.closest('[data-watch-stream]');
    if (!card) return;
    e.preventDefault();
    state.watchingStreamPeerId = card.dataset.watchStream;
    state.theaterMinimized = false;
    renderVoiceStage();
  });

  els.voiceGrid.addEventListener('input', (e) => {
    const slider = e.target.closest('[data-peer-vol]');
    if (!slider) return;
    const pid = slider.dataset.peerVol;
    const rawPct = Number(slider.value);
    const vol = rawPct / 100;
    slider.style.setProperty('--range-pct', `${Math.min(100, (rawPct / 250) * 100)}%`);
    setPeerVolume(pid, vol);
    updateRemotePeerOutputGain(pid);
    const pctLabel = slider.nextElementSibling;
    if (pctLabel) pctLabel.textContent = `${rawPct}%`;
  });

  els.settingsMicGain.addEventListener('input', () => {
    const pct = Number(els.settingsMicGain.value);
    const gain = Math.max(0, Math.min(4, pct / 100));
    els.settingsMicGain.style.setProperty('--range-pct', `${Math.round((pct / 400) * 100)}%`);
    els.settingsMicGainVal.textContent = `${pct}%`;
    state.audioSettings.micGain = gain;
    saveStorage('lc_mic_gain', String(gain));
    state.voiceProcessor?.setInputGain?.(gain);
    if (state.profile.micAvailable && !state.profile.muted && !state.profile.deafened) {
      const labelEl = els.voiceGrid.querySelector('[data-self-mic-label]');
      if (labelEl) {
        labelEl.textContent = pct > 100 ? `Microfone +${pct}%` : `Microfone ${pct}%`;
      }
    }
  });

  els.settingsOutVol.addEventListener('input', () => {
    const pct = Number(els.settingsOutVol.value);
    const outVol = Math.max(0, Math.min(2.5, pct / 100));
    els.settingsOutVol.style.setProperty('--range-pct', `${Math.round((pct / 250) * 100)}%`);
    els.settingsOutVolVal.textContent = `${pct}%`;
    state.audioSettings.outputVolume = outVol;
    saveStorage('lc_out_vol', String(outVol));
    applyDeafenToAudioElements();
  });

  els.optVoiceBoost?.addEventListener('change', () => {
    const enabled = Boolean(els.optVoiceBoost.checked);
    state.audioSettings.voiceBoost = enabled;
    saveStorage('lc_voice_boost', enabled ? '1' : '0');
    state.voiceProcessor?.setVoiceBoost?.(enabled);
  });

  els.btnStreamMute.addEventListener('click', () => {
    state.streamMuted = !state.streamMuted;
    saveStorage('lc_stream_muted', state.streamMuted ? '1' : '0');
    els.btnStreamMute.classList.toggle('is-off', state.streamMuted);
    if (state.watchingStreamPeerId !== 'local') {
      els.screenVideo.muted = state.profile.deafened || state.streamMuted;
    }
  });

  els.streamVolume.addEventListener('input', () => {
    els.streamVolume.style.setProperty('--range-pct', `${els.streamVolume.value}%`);
    state.streamVolume = Number(els.streamVolume.value) / 100;
    saveStorage('lc_stream_vol', String(state.streamVolume));
    els.screenVideo.volume = state.streamVolume;
    if (state.streamVolume > 0 && state.streamMuted) {
      state.streamMuted = false;
      saveStorage('lc_stream_muted', '0');
      els.btnStreamMute.classList.remove('is-off');
      if (state.watchingStreamPeerId !== 'local') {
        els.screenVideo.muted = state.profile.deafened;
      }
    }
  });

  els.btnStreamFit.addEventListener('click', () => {
    const isFill = els.screenVideo.classList.toggle('is-fill');
    state.streamFit = isFill ? 'fill' : 'contain';
    saveStorage('lc_stream_fit', state.streamFit);
    els.btnStreamFit.classList.toggle('active', isFill);
    els.btnStreamFit.textContent = isFill ? 'Ajustar' : 'Preencher';
  });

  els.screenVideo.addEventListener('click', () => {
    const visible = els.voiceStage.classList.toggle('controls-visible');
    els.screenTheater.classList.toggle('controls-visible', visible);
  });

  els.btnStreamPip.addEventListener('click', async () => {
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else if (els.screenVideo.requestPictureInPicture) {
        await els.screenVideo.requestPictureInPicture();
      }
    } catch {
      toast('Picture-in-Picture não disponível nesta transmissão.', 'warn');
    }
  });

  els.btnStreamFullscreen.addEventListener('click', async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await els.screenTheater.requestFullscreen();
      }
    } catch {
      // ignore
    }
  });

  // Chat composer & interactions
  els.chatInput.addEventListener('input', () => {
    if (!els.chatInput.value) {
      els.chatInput.style.height = '32px';
      els.chatInput.style.overflowY = 'hidden';
    } else {
      els.chatInput.style.height = '32px';
      const nextH = Math.max(32, Math.min(132, els.chatInput.scrollHeight));
      els.chatInput.style.height = `${nextH}px`;
      els.chatInput.style.overflowY = els.chatInput.scrollHeight > 132 ? 'auto' : 'hidden';
    }

    const now = Date.now();
    if (now - lastTypingBroadcast > 1600) {
      lastTypingBroadcast = now;
      const typingPayload = {
        type: 'typing',
        channel: state.activeTextChannel,
        name: state.profile.name,
      };
      if (state.activeDmPeerId) {
        rtc?.sendToPeerById(state.activeDmPeerId, typingPayload);
      } else {
        rtc?.broadcast(typingPayload);
      }
    }
  });

  els.chatInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendChatMessage();
    }
  });

  els.chatInput.addEventListener('paste', (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          handleFileSelected(file);
          break;
        }
      }
    }
  });

  // Drag & drop any file up to 4 GB directly onto chat panel
  let chatDragDepth = 0;
  els.chatStage.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    chatDragDepth += 1;
    els.chatDropOverlay?.classList.remove('hidden');
  });
  els.chatStage.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  els.chatStage.addEventListener('dragleave', () => {
    chatDragDepth = Math.max(0, chatDragDepth - 1);
    if (chatDragDepth === 0) els.chatDropOverlay?.classList.add('hidden');
  });
  els.chatStage.addEventListener('drop', (e) => {
    e.preventDefault();
    chatDragDepth = 0;
    els.chatDropOverlay?.classList.add('hidden');
    const file = e.dataTransfer?.files?.[0];
    if (file) handleFileSelected(file);
  });

  $('btn-send-msg').addEventListener('click', () => sendChatMessage());
  els.btnRecordAudio?.addEventListener('click', startAudioRecording);
  els.btnCancelRecord?.addEventListener('click', cancelAudioRecording);
  els.btnSendRecord?.addEventListener('click', finishAndSendAudioRecording);
  $('btn-attach-image').addEventListener('click', () => els.chatFileInput.click());
  els.chatFileInput.addEventListener('change', () => {
    const file = els.chatFileInput.files?.[0];
    if (file) handleFileSelected(file);
  });

  $('btn-cancel-reply').addEventListener('click', clearReply);
  $('btn-cancel-image').addEventListener('click', clearPendingImage);
  $('btn-cancel-file')?.addEventListener('click', clearPendingFile);

  $('btn-emoji-picker').addEventListener('click', (e) => {
    e.stopPropagation();
    els.emojiPopover.classList.toggle('hidden');
  });

  els.emojiPopover.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-insert-emoji]');
    if (!btn) return;
    els.chatInput.value += btn.dataset.insertEmoji;
    els.chatInput.focus();
    els.emojiPopover.classList.add('hidden');
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.emoji-anchor')) {
      els.emojiPopover.classList.add('hidden');
    }
  });

  els.chatMessages.addEventListener('click', (e) => {
    const delBtn = e.target.closest('[data-delete-msg]');
    if (delBtn) {
      deleteChatMessage(delBtn.dataset.deleteMsg);
      return;
    }
    const audioPlayBtn = e.target.closest('[data-audio-toggle]');
    if (audioPlayBtn) {
      toggleChatAudioPlay(audioPlayBtn.dataset.audioToggle);
      return;
    }
    const audioSpeedBtn = e.target.closest('[data-audio-speed]');
    if (audioSpeedBtn) {
      cycleChatAudioSpeed(audioSpeedBtn.dataset.audioSpeed);
      return;
    }
    const audioSeekEl = e.target.closest('[data-audio-seek]');
    if (audioSeekEl) {
      const rect = audioSeekEl.getBoundingClientRect();
      if (rect.width > 0) {
        const ratio = (e.clientX - rect.left) / rect.width;
        seekChatAudio(audioSeekEl.dataset.audioSeek, ratio);
      }
      return;
    }
    const dlBtn = e.target.closest('[data-download-file]');
    if (dlBtn) {
      const fid = dlBtn.dataset.downloadFile;
      for (const m of state.messages.values()) {
        if (m.file?.id === fid) {
          fileTransfer.startDownload(m.file);
          break;
        }
      }
      return;
    }
    const cancelBtn = e.target.closest('[data-cancel-file]');
    if (cancelBtn) {
      fileTransfer.cancelTransfer(cancelBtn.dataset.cancelFile);
      return;
    }
    const reactBtn = e.target.closest('[data-react-msg]');
    if (reactBtn) {
      toggleReaction(reactBtn.dataset.reactMsg, reactBtn.dataset.reactEmoji);
      return;
    }
    const replyBtn = e.target.closest('[data-reply-msg]');
    if (replyBtn) {
      const m = state.messages.get(replyBtn.dataset.replyMsg);
      if (m) setReplyTo(m);
      return;
    }
    const img = e.target.closest('[data-lightbox]');
    if (img) {
      els.lightboxImg.src = img.src;
      els.modalLightbox.classList.remove('hidden');
    }
  });

  els.modalLightbox.addEventListener('click', () => {
    els.modalLightbox.classList.add('hidden');
  });

  // Settings & Diagnostics modals
  $('btn-save-settings').addEventListener('click', saveSettings);
  els.turnForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const urls = els.turnUrl.value.trim();
    if (!urls) {
      removeStorage('lc_turn');
      rtc?.setCustomIceServers([]);
      toast('Servidor TURN removido.', 'info');
      return;
    }
    const cfg = {
      urls,
      username: els.turnUser.value.trim() || undefined,
      credential: els.turnPass.value.trim() || undefined,
    };
    saveStorage('lc_turn', JSON.stringify(cfg));
    rtc?.setCustomIceServers([cfg]);
    toast('Servidor TURN salvo para próximas conexões P2P!', 'ok');
  });

  // Generic modal close buttons & backdrop clicks (never closes #modal-auth or #modal-join)
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.closeModal === 'modal-settings') {
        flushSettingsName();
        stopMicTestSafe();
      }
      $(btn.dataset.closeModal)?.classList.add('hidden');
    });
  });

  [els.modalScreen, els.modalSettings, els.modalDiag].forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) {
        if (backdrop === els.modalSettings) {
          flushSettingsName();
          stopMicTestSafe();
        }
        backdrop.classList.add('hidden');
      }
    });
  });

  // Global keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (state.recording.active) {
        cancelAudioRecording();
        return;
      }
      if (!els.modalSettings.classList.contains('hidden')) {
        flushSettingsName();
        stopMicTestSafe();
      }
      els.emojiPopover.classList.add('hidden');
      els.modalScreen.classList.add('hidden');
      els.modalSettings.classList.add('hidden');
      els.modalDiag.classList.add('hidden');
      els.modalLightbox.classList.add('hidden');
      closeMobileDrawers();
    }
    if (state.joined && e.altKey && !e.ctrlKey && !e.metaKey) {
      if (e.key.toLowerCase() === 'm') {
        e.preventDefault();
        toggleMute();
      } else if (e.key.toLowerCase() === 'd') {
        e.preventDefault();
        toggleDeafen();
      }
    }
  });

  // Periodic maintenance: expire typing indicators (no live stats overlay polling)
  statsInterval = setInterval(() => {
    renderTypingBar();
  }, 1000);

  window.addEventListener('beforeunload', () => {
    flushSettingsName();
    cancelAudioRecording();
    clearInterval(statsInterval);
    rtc?.destroy();
  });
}

// ---------------------------------------------------------------------------
// Bootstrap (Direct entry into RiDisc — zero pre-site password gate)
// ---------------------------------------------------------------------------
function bootstrap() {
  cleanRoomFromUrl();
  themeStudio = initThemeStudio({
    onToast: (msg, variant, dur) => toast(msg, variant, dur),
  });
  initEvents();
  renderAll();

  // Reconnect automatically if the user refreshed F5 while inside an active room
  const savedRoom = loadSessionRoom();
  if (savedRoom) {
    connectToRoom(savedRoom);
  }
}

bootstrap();

if (new URLSearchParams(location.search).has('debug')) {
  window.__ridisc = { state, get rtc() { return rtc; }, audio };
  window.__lc = window.__ridisc;
}
