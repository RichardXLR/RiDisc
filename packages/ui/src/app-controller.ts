// RiDisc 2.0 Decentralized P2P UI Controller (TypeScript strict)
// Platform-agnostic — communicates exclusively through injected PlatformBridge.

import {
  AudioEngine,
  DESKTOP_SCREEN_PRESETS,
  FileTransferManager,
  MAX_NAME_LEN,
  RTCMesh,
  SCREEN_PRESETS,
  applyPerformanceMode,
  bindWindowVisibilityPause,
  generateDefaultName,
  getDmChannelId,
  initThemeStudio,
  isDmChannel,
  isValidAvatarUrl,
  probeRendezvousRoom,
  type ThemeStudioHandle,
} from '@ridisc/core';
import type { PlatformBridge, Unsubscribe } from '@ridisc/platform';
import {
  DEFAULT_APP_BEHAVIOR,
  DEFAULT_TEXT_CHANNEL_ID,
  DEFAULT_VOICE_CHANNEL_ID,
  MAX_MESSAGE_IMAGE_LENGTH,
  derivePasswordRoom,
  generateRoomSessionSecrets,
  isValidImageDataUrl,
  type ChannelRecord,
  type CommunitySummary,
  type PeerPresence,
} from '@ridisc/protocol';
import { renderAppTemplate } from './template.js';
import {
  clearSessionRoom,
  createModalFocusTrap,
  flushScheduledPeerVolumes,
  flushScheduledStorage,
  isCoarsePointer,
  normalizePeerKey,
  sanitizeSafeAvatar,
  sanitizeSafeColor,
  sanitizeSafeName,
  saveStorage,
  scheduleSavePeerVolumesToStorage,
  scheduleSaveStorage,
} from './controllers/storage-device.js';
import {
  MembersListPatcher,
  renderAvatarInner,
} from './controllers/chat-renderers.js';
import {
  VoiceStageGridPatcher,
  renderTheaterSwitcherHtml,
} from './controllers/voice-stage-renderers.js';
import {
  initCreditsShowcase,
  type CreditsShowcaseHandle,
} from './controllers/credits-motion.js';
import {
  initInteractiveMotion,
  type InteractiveMotionHandle,
} from './controllers/interactive-motion.js';
import {
  MAX_MESSAGES_IN_RAM,
  QUICK_EMOJIS,
  bindAppElements,
  createInitialAppState,
  createPwaInstallController,
  createSpeakingDomSync,
  createToast,
  getDomById,
  getOptionalDomById,
  runAudioDefaultsMigration,
  type ActiveRoomAuthSession,
  type MountedRiDiscApp,
  type ParticipantView,
  type RTCMeshExtendedHooks,
} from './controllers/app-dom-state.js';
import { createMediaLightboxController } from './controllers/media-lightbox-controller.js';
import { createChatAudioController } from './controllers/chat-audio-controller.js';
import { createScreenShareController } from './controllers/screen-share-controller.js';
import { createVoiceCameraController } from './controllers/voice-camera-controller.js';
import { createChatFilesController } from './controllers/chat-files-controller.js';
import { createChatSearchController } from './controllers/chat-search-controller.js';
import { createRoomSessionController } from './controllers/room-session-controller.js';
import { createSettingsProfileController } from './controllers/settings-profile-controller.js';
import {
  createLazyNotepadController as createNotepadController,
  createLazySoundboardController as createSoundboardController,
  createLazyWatchPartyController as createWatchPartyController,
  createLazyWhiteboardController as createWhiteboardController,
} from './controllers/collab-lazy-proxies.js';
import { createRoomModerationController } from './controllers/room-moderation-controller.js';

export type { MountedRiDiscApp };

export function mountRiDiscApp(rootEl: HTMLElement, bridge: PlatformBridge): MountedRiDiscApp {
  runAudioDefaultsMigration();
  rootEl.innerHTML = renderAppTemplate();

  const stopVisibilityPause = bindWindowVisibilityPause();
  const unsubscribers: Unsubscribe[] = [];
  let destroyed = false;
  let sessionReady = false;

  const state = createInitialAppState(bridge);

  const audio = new AudioEngine();
  audio.setSoundsEnabled(state.audioSettings.soundsEnabled);

  let statsInterval: ReturnType<typeof setInterval> | null = null;
  let hubNameTimer: ReturnType<typeof setTimeout> | null = null;
  let themeStudio: ThemeStudioHandle | null = null;
  let creditsShowcase: CreditsShowcaseHandle | null = null;
  let interactiveMotion: InteractiveMotionHandle | null = null;
  let hiddenSinceAt = 0;
  const lastHtmlCache = new Map<string, string>();
  const voiceStagePatcher = new VoiceStageGridPatcher();
  const membersListPatcher = new MembersListPatcher();
  const avatarPreviewKeyCache = new WeakMap<HTMLElement, string>();
  let lastChatHeaderKey = '';
  const modalFocusTrap = createModalFocusTrap();

  const $ = getDomById;
  const $opt = getOptionalDomById;
  const els = bindAppElements();

  let chatOlderScrollTimer: ReturnType<typeof setTimeout> | null = null;
  const toast = createToast(els.toastContainer);
  const pwaInstallCtrl = createPwaInstallController({ platform: bridge.platform, els, toast });
  const syncPwaInstallUi = (): void => pwaInstallCtrl.syncUi();
  const speakingDomSync = createSpeakingDomSync({ els, state, isDestroyed: () => destroyed });

  const fileTransfer = new FileTransferManager({
    localPeerId: state.peerId,
    getRtc: () => roomSessionCtrl.getRtc(),
    getMaxMessageSize: (pid) => roomSessionCtrl.getRtc()?.getPeerMaxMessageSize(pid) ?? 65536,
    onUpdate: (fileId, st) => {
      if (watchPartyCtrl.handleFileTransferUpdate(fileId, st)) return;
      updateFileCardDOM(fileId, st);
    },
    onPreviewReady: (fileId, blob, meta) => {
      if (watchPartyCtrl.handleFilePreviewReady(fileId, blob, meta)) return;
      mediaLightboxCtrl.handleFileTransferPreviewReady(fileId, blob, meta);
    },
    onToast: (msg, variant, dur) => toast(msg, variant, dur),
  });

  const mediaLightboxCtrl = createMediaLightboxController({
    bridge,
    state,
    els,
    modalFocusTrap,
    toast,
    isDestroyed: () => destroyed,
    getRtc: () => roomSessionCtrl.getRtc(),
    getFileTransfer: () => fileTransfer,
    renderChatMessages: (opts) => renderChatMessages(opts),
    applySinkIdToElement: (el, devId) => applySinkIdToElement(el, devId),
  });
  const {
    treatVideosAsDownloadFiles,
    mediaPreviewCache,
    openLightboxOnPreviewReady,
    classifyPlatformChatMediaKind,
    hasNativeDesktopMediaIpc,
    toSafeNativeMediaId,
    stageBlobViaNativeIpc,
    getNativeMediaServerInfoOnce,
    buildNativeMediaUploadUrl,
    ensureNativeMediaUploaded,
    registerMediaPreviewBlob,
    trimIdleMediaPreviews,
    clearAllMediaPreviewUrls,
    findChatFileMetaById,
    saveMediaOrFileById,
    requestMediaPreview,
    flushPendingAutoMediaPreviews,
    closeLightbox,
    openImageLightbox,
    openVideoLightbox,
    triggerSaveActiveLightbox,
    openActiveLightboxExternal,
  } = mediaLightboxCtrl;

  const chatAudioCtrl = createChatAudioController({
    state,
    els,
    audio,
    toast,
    isDestroyed: () => destroyed,
    syncVoiceSidetone: () => syncVoiceSidetone(),
    stopMicTestSafe: () => stopMicTestSafe(),
    applySinkIdToElement: (el, devId) => applySinkIdToElement(el, devId),
    sendChatMessage: (opts) => sendChatMessage(opts),
  });
  const {
    deleteCachedAudioBuffer,
    clearDecodedAudioBufferCache,
    startAudioRecording,
    cancelAudioRecording,
    finishAndSendAudioRecording,
    syncActiveAudioPlayerGain,
    stopActiveAudioPlayback,
    toggleChatAudioPlay,
    seekChatAudio,
    cycleChatAudioSpeed,
    getAudioCardPlaybackSnapshot,
  } = chatAudioCtrl;

  const screenShareCtrl = createScreenShareController({
    bridge,
    state,
    els,
    audio,
    modalFocusTrap,
    toast,
    isDestroyed: () => destroyed,
    getRtc: () => roomSessionCtrl.getRtc(),
    getStandaloneMicTestStream: () => settingsProfileCtrl.getStandaloneMicTestStream(),
    bumpStateSeq: () => bumpStateSeq(),
    refreshRtcLatencyHints: () => refreshRtcLatencyHints(),
    syncStreamActiveBodyClass: () => syncStreamActiveBodyClass(),
    syncVoiceStateToBridge: () => syncVoiceStateToBridge(),
    joinVoiceChannel: (chId) => joinVoiceChannel(chId),
    onLocalScreenStopped: () => roomModCtrl.handleStreamEnded(state.peerId, 'screen'),
    renderAll: () => renderAll(),
  });
  const {
    isTheaterFullscreen,
    clearTheaterControlsTimer,
    setTheaterControlsVisible,
    wakeTheaterControlsOnPointerMove,
    handleDocFullscreenChange: onDocFullscreenChange,
    exitTheaterFullscreen,
    enterTheaterFullscreen,
    resyncLiveVideoElement,
    pauseVoiceGridVideos,
    clearTheaterStreamStats,
    stopScreenVideoRvfcMonitor,
    startScreenVideoRvfcMonitor,
    refreshTheaterStreamStats,
    resumeActiveVideosOnVisible,
    showScreenModalError,
    hasNativeScreenCapture,
    syncDesktopScreenTuningUI,
    renderScreenPresets,
    setScreenCaptureMode,
    refreshNativeWindowsList,
    refreshNativeSourcesList,
    openScreenShareModal,
    isNativeBroadcastActive,
    getNativeBroadcastStats,
    getLiveVideoRenderDelayMs,
    onPeerRtcConnected,
    removeNativeBroadcastPeer,
    refreshBroadcastPeersOnNetworkChange,
    handleNativeBroadcastSourceClosed,
    syncNativeLocalPreviewDemand,
    syncNativeBroadcastPeers,
    handleOutgoingNativeStreamSignal,
    startScreenShare,
    stopScreenShare,
  } = screenShareCtrl;

  const voiceCameraCtrl = createVoiceCameraController({
    state,
    els,
    audio,
    toast,
    isDestroyed: () => destroyed,
    getRtc: () => roomSessionCtrl.getRtc(),
    getPeerVolume: (pid) => getPeerVolume(pid),
    bumpStateSeq: () => bumpStateSeq(),
    refreshRtcLatencyHints: () => refreshRtcLatencyHints(),
    syncVoiceStateToBridge: () => syncVoiceStateToBridge(),
    stopMicTestSafe: () => stopMicTestSafe(),
    handleNsStatusUpdate: (info) => handleNsStatusUpdate(info),
    renderNsUi: () => renderNsUi(),
    syncActiveAudioPlayerGain: () => {
      syncActiveAudioPlayerGain();
      soundboardCtrl.syncActivePlaybackGains();
      watchPartyCtrl.syncLocalAudioSettings();
    },
    applySinkIdToElement: (el, devId) => applySinkIdToElement(el, devId),
    isNativeBroadcastActive: () => isNativeBroadcastActive(),
    syncNativeBroadcastPeers: () => syncNativeBroadcastPeers(),
    stopScreenShare: (opts) => {
      stopScreenShare(opts);
      roomModCtrl.handleStreamEnded(state.peerId, 'screen');
    },
    isLocalForcedMuted: () => roomModCtrl.isLocalForcedMuted(),
    isLocalForcedDeafened: () => roomModCtrl.isLocalForcedDeafened(),
    onLocalCameraStopped: () => roomModCtrl.handleStreamEnded(state.peerId, 'camera'),
    onVoiceChannelLeft: () => {
      soundboardCtrl.setPanelOpen(false);
      whiteboardCtrl.setPanelOpen(false);
      watchPartyCtrl.setPanelOpen(false);
    },
    onLocalVoiceMuted: (deafened) => {
      if (deafened) {
        soundboardCtrl.stopAllPlaybacks({ broadcastLocalStop: true });
      } else {
        soundboardCtrl.stopLocalBroadcastOnMute();
      }
    },
    updateSpeakingDOM: (pid, speaking) => updateSpeakingDOM(pid, speaking),
    updateSpeakingLevelDOM: (pid, level) => updateSpeakingLevelDOM(pid, level),
    renderAll: () => renderAll(),
    renderControls: () => renderControls(),
    renderChannels: () => renderChannels(),
    renderVoiceStage: () => renderVoiceStage(),
    renderMembers: () => renderMembers(),
  });
  const {
    syncRtcVoiceMode,
    syncVoiceSidetone,
    acquireRawMicStream,
    reacquireLocalMicIfNeeded,
    joinVoiceChannel,
    leaveVoiceChannel,
    toggleMute,
    toggleDeafen,
    applyOwnerForcedVoiceState,
    releaseOwnerForcedVoiceLocks,
    stopLocalCamera,
    toggleCamera,
    computeRemoteVoiceGain,
    resumeAllRemoteAudio,
    scheduleRemoteAudioUnlockRetry,
    updateRemotePeerOutputGain,
    applyDeafenToAudioElements,
    handleRemoteVoiceStream,
    handleRemoteScreenStream,
    handleRemoteCameraStream,
    cleanupRemotePeerMedia,
    cancelPendingVoiceJoin,
    isLocalMicOsMuted,
    setLocalMicOsMuted,
  } = voiceCameraCtrl;

  // COMM-07: Immediately re-route remote voice whenever OS/browser suspends or resumes AudioContext
  audio.contextStateCallback = (ctxState) => {
    if (destroyed) return;
    applyDeafenToAudioElements();
    if (ctxState === 'running' && state.profile.voiceChannel && !state.profile.deafened) {
      resumeAllRemoteAudio();
    }
  };
  // UPGRADE-04: Clear stale persisted output device ID when AudioEngine falls back to OS default sink
  audio.sinkFallbackCallback = (failedDeviceId) => {
    if (destroyed || !failedDeviceId) return;
    if (state.audioSettings.outputDeviceId === failedDeviceId) {
      state.audioSettings.outputDeviceId = '';
      saveStorage('lc_output_device_id', '');
    }
  };

  const chatFilesCtrl = createChatFilesController({
    bridge,
    state,
    els,
    audio,
    toast,
    isDestroyed: () => destroyed,
    getRtc: () => roomSessionCtrl.getRtc(),
    getFileTransfer: () => fileTransfer,
    getActiveChatChannelId: () => getActiveChatChannelId(),
    getActiveCommunityTextChannels: () => getActiveCommunityTextChannels(),
    isCachedValidMessageImage: (img): img is string => isCachedValidMessageImage(img),
    focusChatInputIfDesktop: () => focusChatInputIfDesktop(),
    closeMobileDrawers: () => closeMobileDrawers(),
    treatVideosAsDownloadFiles,
    mediaPreviewCache,
    classifyPlatformChatMediaKind,
    hasNativeDesktopMediaIpc,
    toSafeNativeMediaId,
    stageBlobViaNativeIpc,
    getNativeMediaServerInfoOnce,
    buildNativeMediaUploadUrl,
    registerMediaPreviewBlob,
    findChatFileMetaById,
    requestMediaPreview,
    deleteCachedAudioBuffer,
    stopActiveAudioPlayback,
    getAudioCardPlaybackSnapshot,
    renderHeaderAndLayout: () => renderHeaderAndLayout(),
    renderChatHeader: () => renderChatHeader(),
    renderChannels: () => renderChannels(),
    renderControls: () => renderControls(),
    renderMembers: () => renderMembers(),
  });
  const {
    clearPendingDeleteTombstones,
    resetChatListPatcher,
    getPeerProfileCached,
    getSortedMessages,
    getRecentMessagesForPeer,
    loadOlderMessages,
    openPrivateChat,
    openTextChannel,
    handleIncomingMessages,
    applyMessageDeleteLocally,
    deleteChatMessage,
    sendChatMessage,
    applyReactionLocally,
    toggleReaction,
    setReplyTo,
    clearReply,
    clearPendingImage,
    clearPendingFile,
    handleFileSelected,
    updateFileCardDOM,
    renderChatMessages,
    renderTypingBar,
  } = chatFilesCtrl;

  const chatSearch = createChatSearchController(state, els, bridge, (id) => {
    const list = getSortedMessages(getActiveChatChannelId(), state.activeDmPeerId ? null : state.activeCommunityId);
    const index = list.findIndex((msg) => msg.id === id);
    if (index < 0) return null;
    state.chatWindowSize = Math.max(state.chatWindowSize, list.length - index);
    renderChatMessages({ stickBottom: false });
    return els.chatMessages.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(id)}"]`);
  });

  const BASE_GLOBAL_HOTKEYS = ['Alt+M', 'Alt+D', 'Alt+V', 'Alt+B'] as const;
  function syncOsGlobalHotkeys(extraHotkeys: string[] = []): void {
    if (destroyed || typeof bridge.syncGlobalHotkeys !== 'function') return;
    const merged = Array.from(new Set<string>([...BASE_GLOBAL_HOTKEYS, ...extraHotkeys]));
    void bridge.syncGlobalHotkeys(merged).catch(() => {});
  }

  const roomSessionCtrl = createRoomSessionController({
    bridge,
    state,
    els,
    audio,
    toast,
    isDestroyed: () => destroyed,
    getFileTransfer: () => fileTransfer,
    getActiveCommunityTextChannels: () => getActiveCommunityTextChannels(),
    getActiveCommunityVoiceChannels: () => getActiveCommunityVoiceChannels(),
    syncAvatarPickers: (overrideName) => syncAvatarPickers(overrideName),
    showHubError: (msg) => showHubError(msg),
    syncRtcVoiceMode: () => syncRtcVoiceMode(),
    joinVoiceChannel: (chId) => joinVoiceChannel(chId),
    leaveVoiceChannel: (opts) => leaveVoiceChannel(opts),
    stopLocalCamera: (opts) => stopLocalCamera(opts),
    cancelPendingVoiceJoin: () => cancelPendingVoiceJoin(),
    updateRemotePeerOutputGain: (pid) => updateRemotePeerOutputGain(pid),
    handleRemoteVoiceStream: (pid, stream) => handleRemoteVoiceStream(pid, stream),
    handleRemoteScreenStream: (pid, stream) => {
      handleRemoteScreenStream(pid, stream);
      if (!stream) {
        roomModCtrl.handleStreamEnded(pid, 'screen');
      } else {
        const spot = roomModCtrl.getSpotlight();
        if (spot && spot.kind === 'screen' && spot.peerId === pid && !state.theaterMinimized) {
          watchPartyCtrl.setPanelOpen(false);
          whiteboardCtrl.setPanelOpen(false);
          state.pendingWatchPeerId = null;
          state.watchingStreamPeerId = pid;
          refreshRtcLatencyHints();
          renderVoiceStage();
        }
      }
    },
    handleRemoteCameraStream: (pid, stream) => {
      handleRemoteCameraStream(pid, stream);
      if (!stream) {
        roomModCtrl.handleStreamEnded(pid, 'camera');
      }
    },
    cleanupRemotePeerMedia: (pid) => cleanupRemotePeerMedia(pid),
    hasNativeScreenCapture: () => hasNativeScreenCapture(),
    isNativeBroadcastActive: () => isNativeBroadcastActive(),
    syncNativeBroadcastPeers: () => syncNativeBroadcastPeers(),
    onPeerRtcConnected: (pid) => onPeerRtcConnected(pid),
    removeNativeBroadcastPeer: (pid) => removeNativeBroadcastPeer(pid),
    refreshBroadcastPeersOnNetworkChange: () => refreshBroadcastPeersOnNetworkChange(),
    handleOutgoingNativeStreamSignal: (fromPid, msg) => handleOutgoingNativeStreamSignal(fromPid, msg),
    isTheaterFullscreen: () => isTheaterFullscreen(),
    exitTheaterFullscreen: () => exitTheaterFullscreen(),
    clearTheaterControlsTimer: () => clearTheaterControlsTimer(),
    getRecentMessagesForPeer: (pid) => getRecentMessagesForPeer(pid),
    handleIncomingMessages: (list, opts) => handleIncomingMessages(list, opts),
    applyMessageDeleteLocally: (msgId, actor, opts) => applyMessageDeleteLocally(msgId, actor, opts),
    applyReactionLocally: (msgId, emoji, actor, active) => applyReactionLocally(msgId, emoji, actor, active),
    clearPendingDeleteTombstones: () => clearPendingDeleteTombstones(),
    resetChatListPatcher: () => {
      resetChatListPatcher();
      chatSearch.reset();
      if (chatOlderScrollTimer) clearTimeout(chatOlderScrollTimer);
      chatOlderScrollTimer = null;
    },
    clearPendingImage: () => clearPendingImage(),
    clearPendingFile: () => clearPendingFile(),
    clearReply: () => clearReply(),
    flushPendingAutoMediaPreviews: (pid) => flushPendingAutoMediaPreviews(pid),
    clearAllMediaPreviewUrls: () => clearAllMediaPreviewUrls(),
    closeLightbox: () => closeLightbox(),
    clearDecodedAudioBufferCache: () => clearDecodedAudioBufferCache(),
    stopActiveAudioPlayback: () => stopActiveAudioPlayback(),
    cancelAudioRecording: () => cancelAudioRecording(),
    stopMicTestSafe: () => stopMicTestSafe(),
    handleSoundboardMessage: (fromPid, msg) => soundboardCtrl.handleP2PMessage(fromPid, msg),
    onSoundboardPeerOffline: (pid) => soundboardCtrl.handlePeerDisconnected(pid),
    onSoundboardPeerMuted: (pid) => soundboardCtrl.stopPeerPlaybacks(pid),
    onSoundboardRoomReset: () => soundboardCtrl.handleRoomReset(),
    onCleanupRoomOverlays: () => {
      closeMobileDrawers();
      if (!els.modalScreen.classList.contains('hidden')) {
        modalFocusTrap.close(els.modalScreen);
      }
      els.emojiPopover.classList.add('hidden');
      els.voiceGrid.replaceChildren();
      els.membersList.replaceChildren();
      els.theaterSwitcher.replaceChildren();
      voiceStagePatcher.reset();
      membersListPatcher.reset();
      speakingDomSync.reset();
      lastHtmlCache.clear();
      validatedImageCache.clear();
      lastChatHeaderKey = '';
    },
    handleRoomModMessage: (fromPid, msg) => roomModCtrl.handleP2PMessage(fromPid, msg),
    onRoomModPeerConnected: (pid) => roomModCtrl.handlePeerConnected(pid),
    onRoomModPeerReapproved: (pid) => roomModCtrl.clearKickRevocation(pid),
    onRoomModPeerOffline: (pid) => roomModCtrl.handlePeerDisconnected(pid),
    onRoomModOwnerChanged: () => roomModCtrl.handleOwnerChanged(),
    onRoomModReset: () => roomModCtrl.resetRoom(),
    onReleaseOwnerVoiceLocks: () => releaseOwnerForcedVoiceLocks(),
    onRemoteStreamStopped: (pid, kind) => roomModCtrl.handleStreamEnded(pid, kind),
    handleCollabMessage: (fromPid, msg) =>
      watchPartyCtrl.handleP2PMessage(fromPid, msg) ||
      whiteboardCtrl.handleP2PMessage(fromPid, msg) ||
      notepadCtrl.handleP2PMessage(fromPid, msg),
    handleRemoteWatchPartyStream: (pid, stream) => {
      watchPartyCtrl.handleRemoteLiveStream(pid, stream);
    },
    onWatchPartyStreamRequested: (pid) => {
      watchPartyCtrl.handleStreamRequestedByPeer(pid);
    },
    onCollabRtcReady: () => {
      watchPartyCtrl.syncLiveStreamToRtc();
    },
    onCollabPeerConnected: (pid) => {
      watchPartyCtrl.handlePeerConnected(pid);
      whiteboardCtrl.handlePeerConnected(pid);
      notepadCtrl.handlePeerConnected(pid);
    },
    onCollabPeerOffline: (pid) => {
      watchPartyCtrl.handlePeerDisconnected(pid);
      whiteboardCtrl.handlePeerDisconnected(pid);
      notepadCtrl.handlePeerDisconnected(pid);
    },
    onCollabOwnerChanged: () => {
      watchPartyCtrl.handleOwnerChanged();
    },
    onCollabReset: () => {
      watchPartyCtrl.resetRoom();
      whiteboardCtrl.resetRoom();
      notepadCtrl.resetRoom();
    },
    renderAll: () => renderAll(),
    renderChannels: () => renderChannels(),
    renderMembers: () => renderMembers(),
    renderVoiceStage: () => renderVoiceStage(),
    renderNetworkStatus: () => renderNetworkStatus(),
    renderChatMessages: (opts) => renderChatMessages(opts),
    renderTypingBar: () => renderTypingBar(),
  });
  const {
    setLastSyncedBridgeName,
    bumpStateSeq,
    syncVoiceStateToBridge,
    broadcastProfileUpdate,
    reconcileActiveRoomPeers,
    handleIncomingRtcSignal,
    signOwnerSelfGrant,
    refreshRtcLatencyHints,
    initRtcMesh,
    onlyRooms,
    upsertCommunity,
    selectCommunity,
    disconnectFromActiveRoom,
    handlePeerPresenceUpdated,
    handlePeerOffline,
    initRoomApprovalUi,
    locateActiveRoomByPassword,
    enterWaitingRoom,
    handleRendezvousPacketEvent,
    handleNetworkStatusEvent,
    reconnectAllRoomTransports,
    broadcastPresenceNow,
    handlePageHideOwnerHandoff,
    handleWindowOnlineRecovery,
    triggerNetworkReconnectForDiag,
  } = roomSessionCtrl;

  function closeActiveScreenTheater(): void {
    if (isTheaterFullscreen()) {
      void exitTheaterFullscreen();
    }
    if (state.watchingStreamPeerId || state.pendingWatchPeerId || state.theaterMinimized) {
      state.watchingStreamPeerId = null;
      state.pendingWatchPeerId = null;
      state.theaterMinimized = false;
      renderVoiceStage();
    }
  }

  const roomModCtrl = createRoomModerationController({
    bridge,
    state,
    toast,
    isDestroyed: () => destroyed,
    getRtc: () => roomSessionCtrl.getRtc(),
    getActiveRoomAuth: () => roomSessionCtrl.getActiveRoomAuth(),
    revokePeerAdmission: (pid, revokedAt) => roomSessionCtrl.revokePeerAdmission(pid, revokedAt),
    isPeerAdmittedAfter: (pid, ts) => roomSessionCtrl.isPeerAdmittedAfter(pid, ts),
    dropPeerLocally: (pid) => roomSessionCtrl.removeOfflinePeer(pid),
    onLocalKicked: () => {
      disconnectFromActiveRoom();
      toast('Você foi removido da sala pelo dono.', 'warn', 5500);
    },
    onLocalStopScreen: () => stopScreenShare({ silent: true }),
    onLocalStopCamera: () => stopLocalCamera({ silent: true }),
    onApplyLocalOwnerVoiceLocks: (locks) => applyOwnerForcedVoiceState(locks),
    onApplyScreenSpotlight: (peerId) => {
      watchPartyCtrl.setPanelOpen(false);
      whiteboardCtrl.setPanelOpen(false);
      const watchId = peerId === state.peerId ? 'local' : peerId;
      if (watchId === 'local') {
        if (state.localScreenStream) {
          state.pendingWatchPeerId = null;
          state.watchingStreamPeerId = 'local';
          state.theaterMinimized = false;
          refreshRtcLatencyHints();
          renderVoiceStage();
        }
        return;
      }
      if (state.remoteScreenStreams.has(peerId)) {
        state.pendingWatchPeerId = null;
        state.watchingStreamPeerId = peerId;
        state.theaterMinimized = false;
        refreshRtcLatencyHints();
        renderVoiceStage();
      } else {
        state.pendingWatchPeerId = peerId;
        state.theaterMinimized = false;
        const rtcExt = roomSessionCtrl.getRtc() as (RTCMesh & RTCMeshExtendedHooks) | null;
        if (rtcExt?.requestRemoteScreenStream) {
          rtcExt.requestRemoteScreenStream(peerId);
        } else {
          rtcExt?.requestRenegotiate?.(peerId);
        }
        renderVoiceStage();
      }
    },
    onApplyCameraSpotlight: () => {
      watchPartyCtrl.setPanelOpen(false);
      whiteboardCtrl.setPanelOpen(false);
      closeActiveScreenTheater();
      renderVoiceStage();
    },
    onClearSpotlight: () => { state.pendingWatchPeerId = null; },
    onRoomSoundboardChanged: (sounds) => soundboardCtrl.handleRoomSoundboardChanged(sounds),
    isBuiltinSoundHash: (hash) => soundboardCtrl.isBuiltinSoundHash(hash),
    onPermissionsUiChanged: () => {
      soundboardCtrl.refreshPermissionsUi();
      watchPartyCtrl.refreshPermissionsUi();
      renderHeaderAndLayout();
      renderControls();
      renderMembers();
      renderVoiceStage();
    },
  });

  const watchPartyCtrl = createWatchPartyController({
    bridge,
    state,
    els,
    toast,
    isDestroyed: () => destroyed,
    getRtc: () => roomSessionCtrl.getRtc(),
    getFileTransfer: () => fileTransfer,
    getActiveRoomAuth: () => roomSessionCtrl.getActiveRoomAuth(),
    applySinkIdToElement: (el, devId) => applySinkIdToElement(el, devId),
    onStageVisibilityChanged: () => {
      if (watchPartyCtrl.isOpen()) {
        if (soundboardCtrl.isPanelOpen()) soundboardCtrl.setPanelOpen(false);
        if (whiteboardCtrl.isOpen()) whiteboardCtrl.setPanelOpen(false);
        closeActiveScreenTheater();
      }
    },
  });

  const whiteboardCtrl = createWhiteboardController({
    state,
    els,
    toast,
    isDestroyed: () => destroyed,
    getRtc: () => roomSessionCtrl.getRtc(),
    onStageVisibilityChanged: () => {
      if (whiteboardCtrl.isOpen()) {
        if (soundboardCtrl.isPanelOpen()) soundboardCtrl.setPanelOpen(false);
        if (watchPartyCtrl.isOpen()) watchPartyCtrl.setPanelOpen(false);
        closeActiveScreenTheater();
      }
    },
  });

  const notepadCtrl = createNotepadController({
    state,
    els,
    toast,
    isDestroyed: () => destroyed,
    getRtc: () => roomSessionCtrl.getRtc(),
    onVisibilityChanged: (open) => {
      if (!open) return;
      if (window.innerWidth <= 1024) {
        els.membersSidebar.classList.remove('mobile-open');
        els.mobileBackdrop.classList.add('hidden');
      }
      if (window.innerWidth < 1360) {
        let layoutChanged = false;
        if (state.sideChatOpen) {
          state.sideChatOpen = false;
          saveStorage('lc_sidechat_open', '0');
          layoutChanged = true;
        }
        if (state.membersOpen) {
          state.membersOpen = false;
          saveStorage('lc_members_open', '0');
          layoutChanged = true;
        }
        if (layoutChanged) {
          renderHeaderAndLayout();
          renderChannels();
          renderControls();
        }
      }
    },
  });

  const soundboardCtrl = createSoundboardController({
    state,
    els,
    audio,
    toast,
    isDestroyed: () => destroyed,
    getRtc: () => roomSessionCtrl.getRtc(),
    onHotkeysChanged: (hotkeys) => syncOsGlobalHotkeys(hotkeys),
    isRoomOwner: () => roomModCtrl.isLocalOwner(),
    getOwnerPeerId: () => roomModCtrl.getOwnerPeerId(),
    isAllowMemberSoundboard: () => roomModCtrl.isAllowMemberSoundboard(),
    setAllowMemberSoundboard: (allowed) => roomModCtrl.setAllowMemberSoundboard(allowed),
    getRoomSounds: () => roomModCtrl.getRoomSounds(),
    addRoomSound: (clip) => roomModCtrl.addRoomSound(clip),
    removeRoomSound: (soundId) => roomModCtrl.removeRoomSound(soundId),
    canPeerPlaySoundboard: (fromPid, pkt) => roomModCtrl.canPeerPlaySoundboard(fromPid, pkt),
    canLocalBroadcastSound: (scope, hash) => roomModCtrl.canLocalBroadcastSound(scope, hash),
  });

  const settingsProfileCtrl = createSettingsProfileController({
    bridge,
    state,
    els,
    audio,
    modalFocusTrap,
    toast,
    isDestroyed: () => destroyed,
    getRtc: () => roomSessionCtrl.getRtc(),
    getFileTransfer: () => fileTransfer,
    getThemeStudio: () => themeStudio,
    getRoomApprovalUi: () => roomSessionCtrl.getRoomApprovalUi(),
    getLastSyncedBridgeName: () => roomSessionCtrl.getLastSyncedBridgeName(),
    syncAvatarPickers: (overrideName) => syncAvatarPickers(overrideName),
    syncPwaInstallUi: () => syncPwaInstallUi(),
    broadcastProfileUpdate: () => broadcastProfileUpdate(),
    syncVoiceSidetone: () => syncVoiceSidetone(),
    syncRtcVoiceMode: () => syncRtcVoiceMode(),
    acquireRawMicStream,
    reacquireLocalMicIfNeeded: () => reacquireLocalMicIfNeeded(),
    applyDeafenToAudioElements: () => {
      applyDeafenToAudioElements();
      soundboardCtrl.syncActivePlaybackGains();
      watchPartyCtrl.syncLocalAudioSettings();
    },
    isNativeBroadcastActive: () => isNativeBroadcastActive(),
    getNativeBroadcastStats: () => getNativeBroadcastStats(),
    getLiveVideoRenderDelayMs: () => getLiveVideoRenderDelayMs(),
    triggerNetworkReconnectForDiag: () => triggerNetworkReconnectForDiag(),
    disconnectFromActiveRoom: () => disconnectFromActiveRoom(),
    initRtcMesh: () => initRtcMesh(),
    reconcileActiveRoomPeers: () => reconcileActiveRoomPeers(),
    renderAll: () => renderAll(),
    renderNetworkStatus: () => renderNetworkStatus(),
    onCloseExtraMobileDrawers: () => {
      if (notepadCtrl.isOpen()) notepadCtrl.setPanelOpen(false);
    },
  });
  const {
    scheduleSettingsNameFlush,
    closeDiagModalIfOpen,
    setHubMode,
    showHubError,
    handleAvatarFileSelected,
    removeProfileAvatar,
    flushSettingsName,
    handleNsStatusUpdate,
    pushNsConfigToProcessor,
    renderMicTestUi,
    stopMicTestSafe,
    toggleSettingsMicTest,
    renderNsUi,
    openSettingsModal,
    applySinkIdToElement,
    applyOutputDeviceToAllSinks,
    refreshMicSelectList,
    saveSettings,
    openDiagModal,
    closeMobileDrawers,
    copyText,
  } = settingsProfileCtrl;

  function focusChatInputIfDesktop(): void {
    if (!isCoarsePointer()) {
      els.chatInput.focus();
    }
  }

  function isLocalCameraMirrored(): boolean {
    const vTrack = state.localCameraStream?.getVideoTracks()[0];
    const facing = vTrack?.getSettings?.()?.facingMode;
    return facing !== 'environment';
  }

  function getActiveCommunity(): CommunitySummary | null {
    if (!state.activeCommunityId) return null;
    return state.communities.find((c) => c.id === state.activeCommunityId) ?? null;
  }

  function getActiveCommunityTextChannels(): ChannelRecord[] {
    const comm = getActiveCommunity();
    if (!comm) {
      return [
        {
          id: DEFAULT_TEXT_CHANNEL_ID,
          communityId: '',
          name: 'geral',
          kind: 'text',
          createdAt: 0,
        },
      ];
    }
    const text = comm.channels.filter((c) => c.kind === 'text');
    return text.length > 0
      ? text
      : [
          {
            id: DEFAULT_TEXT_CHANNEL_ID,
            communityId: comm.id,
            name: 'geral',
            kind: 'text',
            createdAt: comm.createdAt,
          },
        ];
  }

  function getActiveCommunityVoiceChannels(): ChannelRecord[] {
    const comm = getActiveCommunity();
    if (!comm) {
      return [
        {
          id: DEFAULT_VOICE_CHANNEL_ID,
          communityId: '',
          name: 'Chamada de Voz',
          kind: 'voice',
          createdAt: 0,
        },
      ];
    }
    const voice = comm.channels.filter((c) => c.kind === 'voice');
    return voice.length > 0
      ? voice
      : [
          {
            id: DEFAULT_VOICE_CHANNEL_ID,
            communityId: comm.id,
            name: 'Chamada de Voz',
            kind: 'voice',
            createdAt: comm.createdAt,
          },
        ];
  }

  const validatedImageCache = new Map<string, boolean>();

  function getActiveChatChannelId(): string {
    return state.activeDmPeerId
      ? getDmChannelId(state.peerId, state.activeDmPeerId)
      : state.activeTextChannel;
  }

  function isCachedValidMessageImage(img: string | null | undefined): img is string {
    if (!img || typeof img !== 'string') return false;
    const key = `${img.length}:${img.slice(0, 48)}:${img.slice(-16)}`;
    const hit = validatedImageCache.get(key);
    if (hit !== undefined) return hit;
    const ok = isValidImageDataUrl(img, MAX_MESSAGE_IMAGE_LENGTH);
    if (validatedImageCache.size >= 512) {
      validatedImageCache.clear();
    }
    validatedImageCache.set(key, ok);
    return ok;
  }

  function setHtmlIfChanged(el: HTMLElement, key: string, html: string): boolean {
    if (lastHtmlCache.get(key) === html) return false;
    lastHtmlCache.set(key, html);
    el.innerHTML = html;
    return true;
  }

  function renderAvatarPickerPreview(
    previewEl: HTMLElement | null,
    pickBtn: HTMLElement | null,
    removeBtn: HTMLElement | null,
    profileView: { name: string; color: string; avatar: string | null }
  ): void {
    if (!previewEl) return;
    const hasAvatar = isValidAvatarUrl(profileView.avatar);
    const safeColor = sanitizeSafeColor(profileView.color);
    const innerHtml = renderAvatarInner(profileView.name || '?', hasAvatar ? profileView.avatar : null);
    const cacheKey = `${safeColor}|${hasAvatar ? 1 : 0}|${innerHtml}`;
    if (avatarPreviewKeyCache.get(previewEl) !== cacheKey) {
      avatarPreviewKeyCache.set(previewEl, cacheKey);
      previewEl.style.background = safeColor;
      previewEl.innerHTML = innerHtml;
    }
    if (pickBtn) {
      const nextLabel = hasAvatar ? 'Alterar foto' : 'Escolher imagem';
      if (pickBtn.textContent !== nextLabel) pickBtn.textContent = nextLabel;
    }
    if (removeBtn) removeBtn.classList.toggle('hidden', !hasAvatar);
  }

  function syncAvatarPickers(overrideName: string | null = null): void {
    const hubVisible = !els.roomHub.classList.contains('hidden');
    if (hubVisible || overrideName === null) {
      renderAvatarPickerPreview(els.hubAvatarPreview, null, null, {
        name: overrideName !== null ? overrideName : els.hubName.value.trim() || state.profile.name,
        color: state.profile.color,
        avatar: state.profile.avatar,
      });
    }
    const settingsVisible = !els.modalSettings.classList.contains('hidden');
    if (settingsVisible || overrideName === null) {
      renderAvatarPickerPreview(
        els.settingsAvatarPreview,
        els.btnSettingsAvatarPick,
        els.btnSettingsAvatarRemove,
        {
          name:
            overrideName !== null
              ? overrideName
              : settingsVisible && els.settingsName.value.trim()
                ? els.settingsName.value.trim()
                : state.profile.name,
          color: state.profile.color,
          avatar: state.profile.avatar,
        }
      );
    }
  }

  function setPeerVolume(peerId: string, vol: number): void {
    const clamped = Math.max(0, Math.min(2.5, Number(vol)));
    if (!Number.isFinite(clamped)) return;
    state.peerVolumes.set(peerId, clamped);
    const peer = state.peers.get(peerId);
    const key = normalizePeerKey(peer?.name);
    if (key) {
      state.savedPeerVolumes[key] = clamped;
      state.savedPeerVolumes = scheduleSavePeerVolumesToStorage(state.savedPeerVolumes);
    }
  }

  // Room Session, Rendezvous, Approval, Chat & File Transfers moved to:
  //   ./controllers/room-session-controller.ts
  //   ./controllers/chat-files-controller.ts

  function getPeerVolume(peerId: string): number {
    const direct = state.peerVolumes.get(peerId);
    if (direct !== undefined) return direct;
    const peer = state.peers.get(peerId);
    const key = normalizePeerKey(peer?.name);
    if (key && Object.prototype.hasOwnProperty.call(state.savedPeerVolumes, key)) {
      const saved = state.savedPeerVolumes[key] ?? 1;
      state.peerVolumes.set(peerId, saved);
      return saved;
    }
    return 1;
  }

  const updateSpeakingDOM = (peerId: string, isSpeaking: boolean): void =>
    speakingDomSync.updateSpeaking(peerId, isSpeaking);
  const updateSpeakingLevelDOM = (peerId: string, level: number): void =>
    speakingDomSync.updateLevel(peerId, level);

  audio.speakingCallback = (id, isSpeaking) => {
    const effective = id === state.peerId && (state.profile.muted || state.profile.deafened) ? false : isSpeaking;
    if (effective) state.speakingPeers.add(id);
    else state.speakingPeers.delete(id);
    updateSpeakingDOM(id, effective);
  };

  audio.meterCallback = (level) => {
    if (!els.modalSettings.classList.contains('hidden')) {
      const mutedForMeter = !settingsProfileCtrl.getStandaloneMicTestStream() && Boolean(state.profile.muted);
      speakingDomSync.updateMicMeter(mutedForMeter ? 0 : Math.min(100, Math.round(level * 100)));
    }
  };

  audio.levelCallback = (id, level) => {
    const effective =
      id === state.peerId && (state.profile.muted || state.profile.deafened)
        ? 0
        : Math.max(0, Math.min(1, Number(level) || 0));
    updateSpeakingLevelDOM(id, effective);
  };

  // ---------------------------------------------------------------------------
  // Rendering: Header, Voice Stage, Chat, Members, Network Status
  // ---------------------------------------------------------------------------
  function renderAll(): void {
    renderHeaderAndLayout();
    renderChannels();
    renderControls();
    if (state.joined || state.activeDmPeerId) {
      renderChatMessages({ stickBottom: true });
    } else if (els.chatMessages.childElementCount > 0) {
      resetChatListPatcher();
    }
    renderVoiceStage();
    renderMembers();
    renderNetworkStatus();
  }

  function renderHeaderAndLayout(): void {
    chatSearch.sync();
    els.voiceStage.classList.remove('hidden');

    const activeComm = getActiveCommunity();
    if (activeComm && state.joined) {
      els.topbarContext.classList.remove('hidden');
      els.topbarRoomTitle.textContent = activeComm.name;
    } else {
      els.topbarContext.classList.add('hidden');
    }

    if (!state.joined && !state.activeDmPeerId) {
      els.roomToolsBar.classList.add('hidden');
      els.topbarActionsDivider.classList.add('hidden');
      els.chatStage.classList.add('hidden');
      els.chatStage.classList.remove('is-sidechat');
      els.membersSidebar.classList.add('hidden');
      els.btnToggleMembers.classList.add('hidden');
      els.btnSwitchRoom.classList.add('hidden');
      els.btnRoomCopyPass.classList.add('hidden');
      return;
    }

    els.roomToolsBar.classList.toggle('hidden', !state.joined);
    els.topbarActionsDivider.classList.toggle('hidden', !state.joined);
    els.btnToggleMembers.classList.toggle('hidden', !state.joined);
    els.btnSwitchRoom.classList.toggle('hidden', !state.joined);
    els.btnRoomCopyPass.classList.toggle('hidden', !state.joined || !state.roomPassword);
    watchPartyCtrl.refreshPermissionsUi();

    if (state.sideChatOpen) {
      els.chatStage.classList.remove('hidden');
      els.chatStage.classList.add('is-sidechat');
    } else {
      els.chatStage.classList.add('hidden');
      els.chatStage.classList.remove('is-sidechat');
    }

    const mobileMembersOpen =
      window.innerWidth <= 1024 && els.membersSidebar.classList.contains('mobile-open');
    els.membersSidebar.classList.toggle('hidden', !state.joined || (!state.membersOpen && !mobileMembersOpen));
    els.btnToggleMembers.classList.toggle('active', state.membersOpen || mobileMembersOpen);
    els.btnToggleMembers.setAttribute('aria-expanded', String(state.joined && (state.membersOpen || mobileMembersOpen)));
  }

  function getAllParticipants(): ParticipantView[] {
    const activeComm = getActiveCommunity();
    const list: ParticipantView[] = [
      {
        ...state.profile,
        peerId: state.peerId,
        isSelf: true,
      },
    ];

    for (const p of state.peers.values()) {
      if (state.activeCommunityId && p.communityId !== state.activeCommunityId) {
        continue;
      }
      if (!p.online && !roomSessionCtrl.getRtc()?.peers.has(p.peerId)) continue;
      list.push({
        peerId: p.peerId,
        name: p.name,
        color: p.color,
        avatar: p.avatar,
        voiceChannel: p.voiceChannel,
        muted: p.muted,
        deafened: p.deafened,
        screenSharing: p.screenSharing,
        cameraOn: Boolean(p.cameraOn) || state.remoteCameraStreams.has(p.peerId),
        micAvailable: p.micAvailable,
        stateSeq: p.stateSeq,
        isSelf: false,
        connectionType: p.connectionType,
      });
    }
    return list;
  }

  function getActiveScreenStreamers(): { peerId: string; name: string; stream: MediaStream }[] {
    const list: { peerId: string; name: string; stream: MediaStream }[] = [];
    if (state.localScreenStream) {
      list.push({
        peerId: 'local',
        name: `${state.profile.name} (você)`,
        stream: state.localScreenStream,
      });
    }
    for (const [pid, stream] of state.remoteScreenStreams) {
      const peer = state.peers.get(pid);
      list.push({ peerId: pid, name: peer?.name || 'Participante', stream });
    }
    return list;
  }

  function renderChatHeader(): void {
    chatSearch.sync();
    if (state.activeDmPeerId) {
      const partner = getPeerProfileCached(state.activeDmPeerId);
      const safeColor = sanitizeSafeColor(partner.color);
      const key = `dm|${state.joined ? 1 : 0}|${state.activeDmPeerId}|${partner.name}|${safeColor}|${partner.avatar ?? ''}`;
      if (key === lastChatHeaderKey) return;
      lastChatHeaderKey = key;
      els.btnChatBackGeral.classList.toggle('hidden', !state.joined);
      els.sidechatHash.classList.add('hidden');
      els.sidechatDmAvatar.classList.remove('hidden');
      els.sidechatDmAvatar.style.background = safeColor;
      els.sidechatDmAvatar.innerHTML = renderAvatarInner(partner.name, partner.avatar);
      els.sidechatTitleText.textContent = partner.name;
      els.sidechatDmBadge.classList.remove('hidden');
      els.chatInput.placeholder = `Mensagem para ${partner.name}`;
      els.chatDropTitle.textContent = `Solte para enviar para ${partner.name}`;
    } else {
      const textChs = getActiveCommunityTextChannels();
      const ch = textChs.find((c) => c.id === state.activeTextChannel) ?? textChs[0];
      const chName = ch?.name ?? 'geral';
      const key = `ch|${chName}`;
      if (key === lastChatHeaderKey) return;
      lastChatHeaderKey = key;
      els.btnChatBackGeral.classList.add('hidden');
      els.sidechatHash.classList.remove('hidden');
      els.sidechatDmAvatar.classList.add('hidden');
      els.sidechatTitleText.textContent = chName;
      els.sidechatDmBadge.classList.add('hidden');
      els.chatInput.placeholder = `Conversar em #${chName}`;
      els.chatDropTitle.textContent = `Solte para enviar no #${chName}`;
    }
  }

  function renderChannels(): void {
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
        ? totalUnread - (state.unreadCounts.get(state.activeTextChannel) ?? 0)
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

    if (dmUnreadTotal > 0 && state.joined) {
      els.membersDmBadge.textContent = dmUnreadTotal > 99 ? '99+' : String(dmUnreadTotal);
      els.membersDmBadge.classList.remove('hidden');
    } else {
      els.membersDmBadge.classList.add('hidden');
    }
  }

  function renderControls(): void {
    const { muted, deafened, screenSharing, cameraOn } = state.profile;
    const isCameraLive = Boolean(cameraOn || state.localCameraStream);

    const setToggleIcons = (btn: HTMLElement, isOff: boolean, onSel: string, offSel: string): void => {
      btn.classList.toggle('is-off', isOff);
      btn.setAttribute('aria-pressed', String(isOff));
      btn.querySelector(onSel)?.classList.toggle('hidden', isOff);
      btn.querySelector(offSel)?.classList.toggle('hidden', !isOff);
    };

    setToggleIcons(els.btnVcMute, muted, '.ico-mic', '.ico-mic-off');
    setToggleIcons(els.btnVcDeafen, deafened, '.ico-headset', '.ico-headset-off');
    const ownerMicLocked = roomModCtrl.isLocalForcedMuted() || roomModCtrl.isLocalForcedDeafened();
    const ownerDeafenLocked = roomModCtrl.isLocalForcedDeafened();
    els.btnVcMute.classList.toggle('is-owner-locked', ownerMicLocked);
    els.btnVcMute.title = ownerMicLocked ? 'Microfone bloqueado pelo dono da sala' : 'Microfone (Alt+M)';
    els.btnVcDeafen.classList.toggle('is-owner-locked', ownerDeafenLocked);
    els.btnVcDeafen.title = ownerDeafenLocked ? 'Áudio bloqueado pelo dono da sala' : 'Ensurdecer (Alt+D)';

    els.btnVcCamera.classList.toggle('is-live', isCameraLive);
    els.btnVcCamera.setAttribute('aria-pressed', String(isCameraLive));
    els.btnVcCamera.querySelector('.ico-cam')?.classList.toggle('hidden', !isCameraLive);
    els.btnVcCamera.querySelector('.ico-cam-off')?.classList.toggle('hidden', isCameraLive);

    els.btnVcScreen.classList.toggle('is-live', screenSharing);
    els.btnVcScreen.setAttribute('aria-pressed', String(screenSharing));
    els.vcScreenLabel.textContent = screenSharing ? 'Parar Tela' : 'Transmitir Tela';
    els.vcScreenLabelShort.textContent = screenSharing ? 'Parar' : 'Tela';
    els.btnVcSidechat.classList.toggle('active', state.sideChatOpen);
    els.btnVcSidechat.setAttribute('aria-expanded', String(state.sideChatOpen));
  }

  function syncStreamActiveBodyClass(): void {
    document.body.classList.toggle(
      'stream-active',
      Boolean(state.localScreenStream) || !els.screenTheater.classList.contains('hidden')
    );
  }

  function renderVoiceStage(): void {
    if (!state.joined) {
      if (isTheaterFullscreen()) {
        void exitTheaterFullscreen();
      }
      const waitingActive = Boolean(roomSessionCtrl.getRoomApprovalUi()?.isWaitingActive());
      els.roomHub.classList.toggle('hidden', waitingActive);
      els.screenTheater.classList.add('hidden');
      clearTheaterControlsTimer();
      els.voiceStage.classList.remove('has-theater', 'controls-visible');
      els.screenTheater.classList.remove('controls-visible', 'cursor-idle');
      document.body.classList.remove('theater-active');
      syncStreamActiveBodyClass();
      if (els.screenVideo.srcObject) els.screenVideo.srcObject = null;
      clearTheaterStreamStats();
      els.voiceEmptyPrompt.classList.add('hidden');
      els.voiceGrid.classList.add('hidden');
      if (els.voiceGrid.childElementCount > 0) {
        els.voiceGrid.replaceChildren();
        voiceStagePatcher.reset();
        speakingDomSync.reset();
      }
      if (els.theaterSwitcher.childElementCount > 0) {
        els.theaterSwitcher.replaceChildren();
        lastHtmlCache.delete('theaterSwitcher');
      }
      els.voiceControlsBar.classList.add('hidden');
      syncNativeLocalPreviewDemand();
      return;
    }

    roomSessionCtrl.getRoomApprovalUi()?.setWaitingState({ status: 'hidden' });
    els.roomHub.classList.add('hidden');
    els.voiceGrid.classList.remove('hidden');

    const voiceChs = getActiveCommunityVoiceChannels();
    const ch = voiceChs.find((c) => c.id === state.activeVoiceView) ?? voiceChs[0]!;
    const isConnectedHere = state.profile.voiceChannel === ch.id;
    const participants = getAllParticipants().filter((u) => u.voiceChannel === ch.id);

    const streamers = isConnectedHere ? getActiveScreenStreamers() : [];
    let activeStreamObj: { peerId: string; name: string; stream: MediaStream } | null = null;
    if (!state.theaterMinimized && state.watchingStreamPeerId) {
      activeStreamObj = streamers.find((s) => s.peerId === state.watchingStreamPeerId) ?? null;
      if (!activeStreamObj) state.watchingStreamPeerId = null;
    }

    if (activeStreamObj) {
      const enteringTheater = !els.voiceStage.classList.contains('has-theater');
      els.screenTheater.classList.remove('hidden');
      els.voiceStage.classList.add('has-theater');
      document.body.classList.add('theater-active');
      if (enteringTheater && isCoarsePointer()) {
        setTheaterControlsVisible(true, true);
      }
      if (enteringTheater && state.membersOpen) {
        state.membersOpen = false;
        els.membersSidebar.classList.add('hidden');
        els.btnToggleMembers.classList.remove('active');
      }
      els.theaterStreamerName.textContent = activeStreamObj.name;
      els.selfPreviewBanner.classList.toggle('hidden', activeStreamObj.peerId !== 'local');

      const activeStreamPeerId =
        activeStreamObj.peerId === 'local' ? state.peerId : activeStreamObj.peerId;
      const curSpotlight = roomModCtrl.getSpotlight();
      const isStreamSpot = Boolean(
        curSpotlight && curSpotlight.kind === 'screen' && curSpotlight.peerId === activeStreamPeerId
      );
      const localIsOwner = roomModCtrl.isLocalOwner();
      els.theaterSpotlightBadge.classList.toggle('hidden', !isStreamSpot);
      els.btnTheaterSpotlight.classList.toggle('hidden', !localIsOwner);
      els.btnTheaterSpotlight.classList.toggle('active', isStreamSpot);
      els.btnTheaterSpotlight.textContent = isStreamSpot ? '★ Tirar destaque' : '★ Destacar';
      els.btnTheaterStopPeer.classList.toggle(
        'hidden',
        !localIsOwner || activeStreamObj.peerId === 'local'
      );

      if (activeStreamObj.peerId === 'local') {
        els.screenVideo.muted = true;
        els.screenVideo.volume = 0;
      } else {
        els.screenVideo.muted = state.profile.deafened || state.streamMuted;
        els.screenVideo.volume = state.streamVolume;
      }

      // For local self-preview, strip audio tracks so local WASAPI loopback can NEVER play locally!
      const isLocalPreview = activeStreamObj.peerId === 'local';
      const currentSrc = els.screenVideo.srcObject as MediaStream | null;
      const expectedVideoTrack = activeStreamObj.stream.getVideoTracks()[0] ?? null;
      const streamTrackSignature = (s: MediaStream | null): string =>
        s
          ? s
              .getTracks()
              .map((t) => `${t.kind}:${t.id}`)
              .sort()
              .join('|')
          : '';
      const needsNewSrc = isLocalPreview
        ? !currentSrc ||
          currentSrc.getAudioTracks().length > 0 ||
          currentSrc.getVideoTracks()[0] !== expectedVideoTrack
        : currentSrc !== activeStreamObj.stream ||
          streamTrackSignature(currentSrc) !== streamTrackSignature(activeStreamObj.stream);

      els.screenVideo.preload = 'none';
      els.screenVideo.playsInline = true;
      els.screenVideo.disableRemotePlayback = true;
      if (enteringTheater || needsNewSrc) {
        refreshRtcLatencyHints();
        // VID-UPG-01: Request an immediate IDR keyframe when opening/switching Theater on a native stream
        if (!isLocalPreview && activeStreamObj.peerId) {
          roomSessionCtrl.getRtc()?.requestNativeStreamKeyframe?.(activeStreamObj.peerId);
        }
      }

      if (needsNewSrc) {
        els.screenVideo.playbackRate = 1.0;
        const boundStream = isLocalPreview
          ? new MediaStream(expectedVideoTrack ? [expectedVideoTrack] : [])
          : activeStreamObj.stream;
        els.screenVideo.srcObject = boundStream;
        if (!isLocalPreview && state.audioSettings.outputDeviceId) {
          void applySinkIdToElement(els.screenVideo, state.audioSettings.outputDeviceId);
        }
        els.screenVideo.play().catch((err: unknown) => {
          // Never auto-mute on superseded srcObject or AbortError (e.g. screenAudio arriving right after screenVideo!)
          if (els.screenVideo.srcObject !== boundStream) return;
          const errName = (err as { name?: string } | null)?.name;
          if (errName === 'AbortError') return;
          if (!els.screenVideo.muted) {
            els.screenVideo.muted = true;
            state.streamMuted = true;
            els.btnStreamMute.classList.add('is-off');
            els.screenVideo.play().catch(() => {});
            toast(
              'Vídeo iniciado sem som pelo navegador — clique no alto-falante da transmissão para ativar.',
              'info',
              4000
            );
          }
        });
      } else if (els.screenVideo.paused) {
        els.screenVideo.play().catch(() => {});
      }

      if (isLocalPreview) {
        stopScreenVideoRvfcMonitor();
      } else {
        startScreenVideoRvfcMonitor();
      }

      if (enteringTheater || needsNewSrc) {
        void refreshTheaterStreamStats();
      }

      const switcherHtml = renderTheaterSwitcherHtml(streamers, activeStreamObj.peerId);
      setHtmlIfChanged(els.theaterSwitcher, 'theaterSwitcher', switcherHtml);
    } else {
      stopScreenVideoRvfcMonitor();
      if (isTheaterFullscreen()) {
        void exitTheaterFullscreen();
      }
      els.screenTheater.classList.add('hidden');
      clearTheaterControlsTimer();
      els.voiceStage.classList.remove('has-theater', 'controls-visible');
      els.screenTheater.classList.remove('controls-visible', 'cursor-idle');
      document.body.classList.remove('theater-active');
      if (els.screenVideo.srcObject) els.screenVideo.srcObject = null;
      clearTheaterStreamStats();
    }
    syncStreamActiveBodyClass();

    if (!isConnectedHere) {
      els.voiceEmptyPrompt.classList.remove('hidden');
      els.voiceEmptyTitle.textContent = `${state.roomName} · ${ch.name}`;
      els.voiceControlsBar.classList.add('hidden');
    } else {
      els.voiceEmptyPrompt.classList.add('hidden');
      els.voiceControlsBar.classList.remove('hidden');
    }

    const voicePatch = voiceStagePatcher.patch(els.voiceGrid, {
      participants,
      isConnectedHere,
      micGain: state.audioSettings.micGain,
      localScreenActive: Boolean(state.localScreenStream),
      localCameraActive: Boolean(state.localCameraStream),
      localCameraMirrored: isLocalCameraMirrored(),
      remoteScreenPeerIds: new Set(state.remoteScreenStreams.keys()),
      remoteCameraPeerIds: new Set(state.remoteCameraStreams.keys()),
      getPeerVolume,
      isLocalOwner: roomModCtrl.isLocalOwner(),
      ownerPeerId: roomModCtrl.getOwnerPeerId(),
      forcedMutedPeers: roomModCtrl.getForcedMutedPeers(),
      forcedDeafenedPeers: roomModCtrl.getForcedDeafenedPeers(),
      spotlight: roomModCtrl.getSpotlight(),
    });
    if (voicePatch.structuralChanged) {
      speakingDomSync.markDirtyAndSync();
    }

    syncPreviewVideos(streamers, Boolean(activeStreamObj));
    syncCameraVideos(Boolean(activeStreamObj));
    syncNativeLocalPreviewDemand();
    renderControls();
  }

  function bindVideoOnlyStream(vid: HTMLVideoElement, sourceStream: MediaStream | null): void {
    vid.muted = true;
    vid.volume = 0;
    vid.playsInline = true;
    vid.disableRemotePlayback = true;
    const videoTrack = sourceStream?.getVideoTracks()[0] ?? null;
    if (!videoTrack) {
      if (vid.srcObject) vid.srcObject = null;
      return;
    }
    const currentSrc = vid.srcObject as MediaStream | null;
    const alreadyVideoOnly =
      Boolean(currentSrc) &&
      currentSrc!.getAudioTracks().length === 0 &&
      currentSrc!.getVideoTracks().length === 1 &&
      currentSrc!.getVideoTracks()[0] === videoTrack;
    if (!alreadyVideoOnly) {
      vid.srcObject = new MediaStream([videoTrack]);
    }
    if (document.hidden) {
      if (!vid.paused) {
        try {
          vid.pause();
        } catch {
          // ignore
        }
      }
    } else if (vid.paused) {
      vid.play().catch(() => {});
    }
  }

  function syncCameraVideos(theaterActive: boolean): void {
    const vids = els.voiceGrid.querySelectorAll<HTMLVideoElement>('video[data-camera-stream]');
    if (vids.length === 0) return;

    for (const vid of vids) {
      const targetId = vid.dataset.cameraStream ?? '';
      const stream = theaterActive
        ? null
        : targetId === 'local'
          ? state.localCameraStream
          : state.remoteCameraStreams.get(targetId) ?? null;
      if (targetId === 'local') {
        vid.classList.toggle('is-local-cam', isLocalCameraMirrored());
      }
      bindVideoOnlyStream(vid, stream);
    }
  }

  function syncPreviewVideos(
    streamers: readonly { peerId: string; stream: MediaStream }[],
    theaterActive: boolean
  ): void {
    const vids = els.voiceGrid.querySelectorAll<HTMLVideoElement>('video[data-preview-stream]');
    if (vids.length === 0) return;

    const streamMap = new Map(streamers.map((s) => [s.peerId, s.stream]));
    for (const vid of vids) {
      const targetId = vid.dataset.previewStream ?? '';
      const stream = !theaterActive ? streamMap.get(targetId) ?? null : null;
      bindVideoOnlyStream(vid, stream);
    }
  }

  // Media Preview, Lightbox & Native MF Player moved to ./controllers/media-lightbox-controller.ts

  // File card updates, chat list rendering & typing bar moved to ./controllers/chat-files-controller.ts

  function renderMembers(): void {
    if (!state.joined) {
      if (els.membersList.childElementCount > 0) {
        els.membersList.replaceChildren();
        membersListPatcher.reset();
        speakingDomSync.markDirty();
      }
      return;
    }
    const { rebuilt } = membersListPatcher.patch(els.membersList, {
      participants: getAllParticipants(),
      voiceChannels: getActiveCommunityVoiceChannels(),
      localPeerId: state.peerId,
      localScreenActive: Boolean(state.localScreenStream),
      localCameraActive: Boolean(state.localCameraStream),
      remoteScreenPeerIds: new Set(state.remoteScreenStreams.keys()),
      remoteCameraPeerIds: new Set(state.remoteCameraStreams.keys()),
      peerPings: state.peerPings,
      unreadCounts: state.unreadCounts,
      selectedMemberPeerId: state.selectedMemberPeerId,
      privateChatLabel: 'Chat Privado',
      isLocalOwner: roomModCtrl.isLocalOwner(),
      ownerPeerId: roomModCtrl.getOwnerPeerId(),
      forcedMutedPeers: roomModCtrl.getForcedMutedPeers(),
      forcedDeafenedPeers: roomModCtrl.getForcedDeafenedPeers(),
      spotlight: roomModCtrl.getSpotlight(),
    });
    if (rebuilt) {
      speakingDomSync.markDirtyAndSync();
    }
  }

  function renderNetworkStatus(): void {
    const totalOnline = state.peers.size + 1;
    let p2pCount = 0;
    for (const p of state.peerPings.values()) {
      if (p.state === 'connected') p2pCount += 1;
    }
    const ok = state.netStatus.status === 'online';
    const cls = ok ? 'ok' : state.netStatus.status === 'offline' ? 'err' : '';

    els.settingsNetDot.className = `settings-net-dot ${cls}`;

    if (!ok) {
      els.settingsNetText.textContent =
        state.netStatus.status === 'reconnecting' ? 'Reconectando P2P...' : 'Offline';
    } else if (p2pCount > 0) {
      els.settingsNetText.textContent = `P2P Direto · ${totalOnline} online`;
    } else {
      els.settingsNetText.textContent = `Nó P2P ativo · ${totalOnline} online`;
    }
  }

  // Hub Mode, Profile, NS UI, Mic Test, Audio Sinks & Diagnostics Modal moved to:
  //   ./controllers/settings-profile-controller.ts

  // ---------------------------------------------------------------------------
  // Event Wiring
  // ---------------------------------------------------------------------------
  function initEvents(): void {
    els.emojiPopover.innerHTML = QUICK_EMOJIS.map(
      (e) => `<button type="button" class="emoji-item" data-insert-emoji="${e}">${e}</button>`
    ).join('');

    const initStreamPct = Math.round(state.streamVolume * 100);
    els.streamVolume.value = String(initStreamPct);
    els.streamVolume.style.setProperty('--range-pct', `${initStreamPct}%`);
    els.btnStreamMute.classList.toggle('is-off', state.streamMuted);
    const initIsFill = state.streamFit === 'fill';
    els.screenVideo.classList.toggle('is-fill', initIsFill);
    els.btnStreamFit.classList.toggle('active', initIsFill);
    els.btnStreamFit.textContent = initIsFill ? 'Ajustar' : 'Preencher';
    els.screenAudioToggle.checked = state.screenIncludeAudio;

    els.hubName.value = state.profile.name;
    syncAvatarPickers(state.profile.name);
    setHubMode('join');

    // Direct-Entry RiDisc Room Hub (Join with Password / Create with Password)
    els.hubAvatarBtn.addEventListener('click', () => els.hubAvatarInput.click());
    els.hubAvatarInput.addEventListener('change', async () => {
      const file = els.hubAvatarInput.files?.[0];
      els.hubAvatarInput.value = '';
      if (file) await handleAvatarFileSelected(file, { liveSync: true });
    });

    const flushHubName = (): void => {
      if (hubNameTimer) {
        clearTimeout(hubNameTimer);
        hubNameTimer = null;
      }
      const next = els.hubName.value.trim().slice(0, MAX_NAME_LEN);
      if (!next) return;
      if (next !== state.profile.name) {
        state.profile.name = next;
        saveStorage('lc_name', next);
      }
      if (state.peerId && next !== roomSessionCtrl.getLastSyncedBridgeName()) {
        void broadcastProfileUpdate();
      }
    };

    els.hubName.addEventListener('input', () => {
      const draft = els.hubName.value.trim().slice(0, MAX_NAME_LEN);
      if (draft) {
        state.profile.name = draft;
        scheduleSaveStorage('lc_name', draft);
      }
      syncAvatarPickers(draft || state.profile.name);
      if (hubNameTimer) clearTimeout(hubNameTimer);
      if (draft) hubNameTimer = setTimeout(flushHubName, 450);
    });
    els.hubName.addEventListener('change', flushHubName);
    els.hubName.addEventListener('blur', flushHubName);

    let hubSubmitting = false;
    els.hubModeTabs.addEventListener('click', (e) => {
      if (hubSubmitting) return;
      const btn = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-hub-mode]');
      if (!btn) return;
      const m = btn.dataset.hubMode;
      if (m === 'create' || m === 'join') {
        setHubMode(m);
        els.hubRoomPassword.focus();
      }
    });

    els.btnToggleHubPass.addEventListener('click', () => {
      const isPass = els.hubRoomPassword.type === 'password';
      els.hubRoomPassword.type = isPass ? 'text' : 'password';
      els.btnToggleHubPass.setAttribute('aria-label', isPass ? 'Ocultar senha' : 'Mostrar senha');
    });

    els.hubRoomPassword.addEventListener('input', () => els.hubError.classList.add('hidden'));

    initRoomApprovalUi();

    els.hubRoomForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (hubSubmitting) return;
      audio.ensureContext();

      if (hubNameTimer) {
        clearTimeout(hubNameTimer);
        hubNameTimer = null;
      }
      const name = els.hubName.value.trim().slice(0, MAX_NAME_LEN) || state.profile.name || generateDefaultName();
      const password = els.hubRoomPassword.value.trim();
      if (!password) {
        showHubError(
          state.hubMode === 'create'
            ? 'Crie uma senha para sua sala.'
            : 'Digite a senha da sala para entrar.'
        );
        els.hubRoomPassword.focus();
        return;
      }
      if (password.length < 3) {
        showHubError('A senha da sala precisa ter pelo menos 3 caracteres.');
        els.hubRoomPassword.focus();
        return;
      }

      if (!sessionReady || !state.peerId || !state.identity?.publicKeyHex) {
        showHubError('Aguarde a inicialização da sua sessão...');
        return;
      }

      hubSubmitting = true;
      const customName = els.hubRoomName.value.trim() || undefined;
      els.hubRoomPassword.readOnly = els.hubRoomName.readOnly = true;
      els.hubModeTabs.querySelectorAll('button').forEach((button) => { button.disabled = true; });
      els.btnHubSubmit.disabled = true;
      els.btnHubSubmit.textContent =
        state.hubMode === 'create' ? 'Verificando e criando sala...' : 'Procurando sala...';
      els.hubError.classList.add('hidden');

      try {
        if (name !== state.profile.name || name !== roomSessionCtrl.getLastSyncedBridgeName()) {
          state.profile.name = name;
          saveStorage('lc_name', name);
          await broadcastProfileUpdate();
          if (destroyed) return;
        }
        if (state.hubMode === 'create') {
          // Anti-bypass / anti-hijack guard: refuse creating a shadow room on a password already held by an active Owner
          const existing = await probeRendezvousRoom(password, state.peerId, {
            timeoutMs: 3000,
            localTransport: roomSessionCtrl.getLocalRendezvousTransport(),
          });
          if (destroyed) return;
          if (
            existing.found &&
            existing.roomMeta &&
            existing.roomMeta.ownerPeerId !== state.peerId
          ) {
            const currentOwnerLabel = sanitizeSafeName(existing.roomMeta.ownerName, 'Proprietário');
            showHubError(
              `Já existe uma sala ativa com esta senha (dono atual: ${currentOwnerLabel}). Use "Entrar na Sala" para solicitar acesso.`
            );
            els.hubRoomPassword.focus();
            return;
          }

          const derived = await derivePasswordRoom(password);
          const { roomSessionId, roomSessionKeyHex } = generateRoomSessionSecrets();
          const ownerGrant = await signOwnerSelfGrant(derived.roomId, roomSessionId);
          if (destroyed) return;

          const comm = await bridge.joinCommunityByPassword(password, customName, {
            isOwner: true,
            ownerPeerId: state.peerId,
            ownerPublicKeyHex: state.identity.publicKeyHex,
          });
          if (destroyed) return;
          upsertCommunity(comm);
          els.hubRoomPassword.value = '';
          const authSession: ActiveRoomAuthSession = {
            communityId: comm.id,
            password,
            roomName: comm.name,
            isOwner: true,
            roomSessionId,
            roomSessionKeyHex,
            ownerPeerId: state.peerId,
            ownerPublicKeyHex: state.identity.publicKeyHex.toLowerCase(),
            admissionGrant: ownerGrant,
          };
          await selectCommunity(comm.id, { autoJoinVoice: true, password, authSession });
          if (destroyed || !state.joined || state.activeCommunityId !== comm.id) return;
          toast(
            `Sala "${comm.name}" criada! Novas entradas exigirão sua aprovação em tempo real.`,
            'ok'
          );
          return;
        }

        // JOIN mode: password verification ALWAYS enters the Waiting Room until Owner explicitly approves
        const located = await locateActiveRoomByPassword(password);
        if (destroyed) return;
        if (!located.found) {
          showHubError(
            'Nenhuma sala ativa encontrada com essa senha. Confira a senha ou clique em "Criar Sala".'
          );
          els.hubRoomPassword.focus();
          return;
        }
        if (!located.roomMeta) {
          showHubError(
            'Não foi possível verificar a assinatura do criador da sala. Tente novamente em instantes.'
          );
          els.hubRoomPassword.focus();
          return;
        }

        enterWaitingRoom(password, located.roomMeta);
      } catch (err) {
        showHubError(err instanceof Error ? err.message : 'Não foi possível conectar.');
      } finally {
        hubSubmitting = false;
        els.hubRoomPassword.readOnly = els.hubRoomName.readOnly = false;
        els.hubModeTabs.querySelectorAll('button').forEach((button) => { button.disabled = false; });
        els.btnHubSubmit.disabled = false;
        els.btnHubSubmit.textContent =
          state.hubMode === 'create' ? 'Criar e Entrar na Sala' : 'Entrar na Sala';
      }
    });

    // Topbar actions
    els.btnRoomCopyPass.addEventListener('click', () =>
      void copyText(state.roomPassword, 'Senha da sala copiada! Envie para quem vai entrar.')
    );
    els.btnSwitchRoom.addEventListener('click', () => {
      disconnectFromActiveRoom();
      toast('Você saiu da sala. Digite uma senha para entrar em outra.', 'info');
    });
    els.btnTopSettings.addEventListener('click', () => void openSettingsModal());

    // Settings quick section navigation pills + scroll spy
    const settingsNavEl = $opt('settings-nav');
    const settingsBodyEl = $opt('settings-modal-body');
    if (settingsNavEl) {
      const setActiveSettingsNav = (secId: string): void => {
        settingsNavEl.querySelectorAll<HTMLElement>('[data-settings-section]').forEach((btn) => {
          const active = btn.dataset.settingsSection === secId;
          btn.classList.toggle('active', active);
          btn.setAttribute('aria-current', active ? 'true' : 'false');
        });
      };
      settingsNavEl.addEventListener('click', (e) => {
        const pill = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-settings-section]');
        if (!pill?.dataset.settingsSection) return;
        const secId = pill.dataset.settingsSection;
        const target = $opt(secId);
        if (target) {
          target.scrollIntoView({ behavior: 'smooth', block: 'start' });
          setActiveSettingsNav(secId);
        }
      });
      if (settingsBodyEl) {
        const sectionIds = [
          'settings-sec-profile',
          'settings-sec-appearance',
          'settings-sec-audio',
        ];
        let scrollRaf = 0;
        const onSettingsScroll = (): void => {
          if (scrollRaf) return;
          scrollRaf = requestAnimationFrame(() => {
            scrollRaf = 0;
            const bodyTop = settingsBodyEl.getBoundingClientRect().top + 36;
            let activeId = sectionIds[0]!;
            for (const id of sectionIds) {
              const sec = $opt(id);
              if (sec && sec.getBoundingClientRect().top <= bodyTop) {
                activeId = id;
              }
            }
            setActiveSettingsNav(activeId);
          });
        };
        settingsBodyEl.addEventListener('scroll', onSettingsScroll, { passive: true });
        unsubscribers.push(() => {
          if (scrollRaf) cancelAnimationFrame(scrollRaf);
          settingsBodyEl.removeEventListener('scroll', onSettingsScroll);
        });
      }
    }

    // Performance Mode live control
    els.optPerfMode.addEventListener('change', () => {
      state.appBehavior.performanceMode = els.optPerfMode.checked;
      applyPerformanceMode(state.appBehavior.performanceMode);
      void bridge.setAppBehavior(state.appBehavior).catch(() => {});
    });

    // Settings profile & audio controls (auto-save & instant apply)
    const triggerSettingsAvatarPick = (): void => els.settingsAvatarInput.click();
    els.settingsAvatarBtn.addEventListener('click', triggerSettingsAvatarPick);
    els.btnSettingsAvatarPick.addEventListener('click', triggerSettingsAvatarPick);
    els.btnSettingsAvatarRemove.addEventListener('click', () => removeProfileAvatar({ liveSync: true }));
    els.settingsAvatarInput.addEventListener('change', async () => {
      const file = els.settingsAvatarInput.files?.[0];
      els.settingsAvatarInput.value = '';
      if (file) await handleAvatarFileSelected(file, { liveSync: true });
    });

    els.settingsColors.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-color]');
      if (!btn?.dataset.color) return;
      state.profile.color = btn.dataset.color;
      saveStorage('lc_color', state.profile.color);
      els.settingsColors.querySelectorAll('.swatch').forEach((s) => s.classList.toggle('selected', s === btn));
      syncAvatarPickers(els.settingsName.value.trim() || state.profile.name);
      void broadcastProfileUpdate();
    });

    els.settingsName.addEventListener('input', () => {
      const draft = els.settingsName.value.trim().slice(0, MAX_NAME_LEN);
      syncAvatarPickers(draft || state.profile.name);
      scheduleSettingsNameFlush(draft);
    });
    els.settingsName.addEventListener('change', flushSettingsName);
    els.settingsName.addEventListener('blur', flushSettingsName);

    els.settingsMicSelect.addEventListener('change', () => {
      state.audioSettings.deviceId = els.settingsMicSelect.value;
      saveStorage('lc_device_id', state.audioSettings.deviceId);
      void reacquireLocalMicIfNeeded();
      if (!state.voiceProcessor && (settingsProfileCtrl.isMicTestPending() ||
          (settingsProfileCtrl.getStandaloneMicTestStream() && state.micTestActive))) {
        stopMicTestSafe();
        void toggleSettingsMicTest();
      }
    });

    els.optVoiceSidetone.addEventListener('change', () => {
      audio.ensureContext();
      state.audioSettings.voiceSidetone = els.optVoiceSidetone.checked;
      saveStorage('lc_voice_sidetone', state.audioSettings.voiceSidetone ? '1' : '0');
      syncVoiceSidetone();
      renderMicTestUi();
    });

    els.btnSettingsMicTest.addEventListener('click', () => {
      void toggleSettingsMicTest();
    });

    els.settingsSpeakerSelect.addEventListener('change', () => {
      state.audioSettings.outputDeviceId = els.settingsSpeakerSelect.value;
      saveStorage('lc_output_device_id', state.audioSettings.outputDeviceId);
      void applyOutputDeviceToAllSinks(state.audioSettings.outputDeviceId);
    });

    els.optStudio.addEventListener('change', () => {
      state.audioSettings.studioMode = els.optStudio.checked;
      saveStorage('lc_studio', state.audioSettings.studioMode ? '1' : '0');
      syncRtcVoiceMode();
      void reacquireLocalMicIfNeeded();
    });

    els.optSfx.addEventListener('change', () => {
      state.audioSettings.soundsEnabled = els.optSfx.checked;
      saveStorage('lc_sfx', state.audioSettings.soundsEnabled ? '1' : '0');
      audio.setSoundsEnabled(state.audioSettings.soundsEnabled);
    });

    els.optNsEnabled.addEventListener('change', () => {
      const enabled = els.optNsEnabled.checked;
      state.audioSettings.nsEnabled = enabled;
      saveStorage('lc_ns_enabled', enabled ? '1' : '0');
      pushNsConfigToProcessor();
      const rawTrack = state.rawMicStream?.getAudioTracks()[0];
      if (rawTrack?.applyConstraints) {
        rawTrack
          .applyConstraints({
            echoCancellation: true,
            noiseSuppression: !enabled,
            autoGainControl: true,
          })
          .catch(() => {});
      }
      renderNsUi();
    });

    els.nsModeGroup.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-ns-mode]');
      if (!btn) return;
      const mode = btn.dataset.nsMode;
      if (mode !== 'adaptive' && mode !== 'fidelity' && mode !== 'balanced') return;
      state.audioSettings.nsMode = mode;
      saveStorage('lc_ns_mode', mode);
      pushNsConfigToProcessor();
      renderNsUi();
    });

    els.settingsNsIntensity.addEventListener('input', () => {
      const pct = Number(els.settingsNsIntensity.value);
      const val = Math.max(0, Math.min(1, pct / 100));
      els.settingsNsIntensity.style.setProperty('--range-pct', `${pct}%`);
      els.settingsNsIntensityVal.textContent = `${pct}%`;
      state.audioSettings.nsIntensity = val;
      scheduleSaveStorage('lc_ns_intensity', String(val));
      pushNsConfigToProcessor();
    });
    els.settingsNsIntensity.addEventListener('change', () => flushScheduledStorage('lc_ns_intensity'));

    els.optVoiceIsolation.addEventListener('change', () => {
      state.audioSettings.voiceIsolation = els.optVoiceIsolation.checked;
      saveStorage('lc_voice_isolation', state.audioSettings.voiceIsolation ? '1' : '0');
      pushNsConfigToProcessor();
    });

    els.btnMicTest.addEventListener('click', () => {
      void toggleSettingsMicTest();
    });

    els.abCompareGroup.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-ab-mode]');
      if (!btn) return;
      state.abMode = btn.dataset.abMode === 'original' ? 'original' : 'processed';
      pushNsConfigToProcessor();
      renderNsUi();
    });

    // Chat drawer & Members sidebar + Moderation
    const toggleChatDrawer = (): void => {
      state.sideChatOpen = !state.sideChatOpen;
      saveStorage('lc_sidechat_open', state.sideChatOpen ? '1' : '0');
      if (state.sideChatOpen) {
        state.unreadCounts.set(state.activeTextChannel, 0);
        if (window.innerWidth < 1360) {
          state.membersOpen = false;
          if (notepadCtrl.isOpen()) notepadCtrl.setPanelOpen(false);
        }
      }
      renderHeaderAndLayout();
      renderChannels();
      renderControls();
      if (state.sideChatOpen) {
        renderChatMessages({ stickBottom: true, forceScroll: true });
        focusChatInputIfDesktop();
      } else {
        trimIdleMediaPreviews();
      }
    };

    els.btnChatBackGeral.addEventListener('click', () => {
      const firstText = getActiveCommunityTextChannels()[0]?.id ?? DEFAULT_TEXT_CHANNEL_ID;
      void openTextChannel(firstText);
    });
    els.btnCloseSidechat.addEventListener('click', () => {
      if (state.sideChatOpen) toggleChatDrawer();
    });

    els.membersList.addEventListener('click', (e) => {
      const target = e.target as HTMLElement | null;
      const ownerActBtn = target?.closest<HTMLElement>('[data-owner-act]');
      if (ownerActBtn?.dataset.ownerAct) {
        const act = ownerActBtn.dataset.ownerAct;
        if (act === 'mute-all') {
          void roomModCtrl.muteAllParticipants();
        } else if (act === 'unmute-all') {
          void roomModCtrl.unmuteAllParticipants();
        } else if (act === 'clear-spotlight') {
          void roomModCtrl.setSpotlight(null);
        }
        return;
      }
      const modBtn = target?.closest<HTMLElement>('[data-mod-act]');
      if (modBtn?.dataset.modAct && modBtn.dataset.modPeer) {
        e.stopPropagation();
        const act = modBtn.dataset.modAct;
        const pid = modBtn.dataset.modPeer;
        const curSpot = roomModCtrl.getSpotlight();
        if (act === 'force-mute') {
          void roomModCtrl.setPeerForceMute(pid, !roomModCtrl.isPeerForcedMuted(pid));
        } else if (act === 'force-deafen') {
          void roomModCtrl.setPeerForceDeafen(pid, !roomModCtrl.isPeerForcedDeafened(pid));
        } else if (act === 'spotlight-screen') {
          const isSame = curSpot?.peerId === pid && curSpot.kind === 'screen';
          void roomModCtrl.setSpotlight(isSame ? null : { peerId: pid, kind: 'screen' });
        } else if (act === 'spotlight-camera') {
          const isSame = curSpot?.peerId === pid && curSpot.kind === 'camera';
          void roomModCtrl.setSpotlight(isSame ? null : { peerId: pid, kind: 'camera' });
        } else if (act === 'stop-screen') {
          void roomModCtrl.stopPeerStream(pid, 'screen');
        } else if (act === 'stop-camera') {
          void roomModCtrl.stopPeerStream(pid, 'camera');
        } else if (act === 'kick') {
          void roomModCtrl.kickPeer(pid);
        }
        return;
      }
      const dmBtn = target?.closest<HTMLElement>('[data-open-dm]');
      if (dmBtn?.dataset.openDm) {
        void openPrivateChat(dmBtn.dataset.openDm);
        return;
      }
      const row = target?.closest<HTMLElement>('[data-select-member]');
      if (!row?.dataset.selectMember) return;
      const pid = row.dataset.selectMember;
      state.selectedMemberPeerId = state.selectedMemberPeerId === pid ? null : pid;
      renderMembers();
    });

    els.btnSettingsDiag.addEventListener('click', () => {
      flushSettingsName();
      stopMicTestSafe();
      modalFocusTrap.close(els.modalSettings);
      void openDiagModal();
    });

    const unlockAudioEngine = (): void => {
      // Avoid eagerly allocating a Chromium/WebView2 AudioContext (~15-30 MiB) while idle on Hub!
      if (
        !audio.ctx &&
        !state.joined &&
        !state.profile.voiceChannel &&
        !state.micTestActive &&
        !state.activeAudioPlayer.msgId &&
        !state.recording.active
      ) {
        return;
      }
      const ctx = audio.ensureContext();
      if (!ctx) return;
      let needsUnlock = ctx.state !== 'running';
      if (!needsUnlock) {
        for (const [pid, el] of state.remoteAudioEls) {
          const wantsBoost = !state.profile.deafened && computeRemoteVoiceGain(pid) > 1.001;
          if (el.paused || (wantsBoost && !el.muted)) {
            needsUnlock = true;
            break;
          }
        }
      }
      if (needsUnlock) {
        resumeAllRemoteAudio();
      }
    };
    window.addEventListener('pointerdown', unlockAudioEngine, { passive: true });
    window.addEventListener('touchend', unlockAudioEngine, { passive: true });
    window.addEventListener('click', unlockAudioEngine, { passive: true });
    window.addEventListener('keydown', unlockAudioEngine, { passive: true });
    const syncTabHiddenClass = (): void => {
      document.documentElement.classList.toggle('is-tab-hidden', document.hidden);
    };
    syncTabHiddenClass();
    const onVisibilityOrHide = (): void => {
      syncTabHiddenClass();
      if (document.hidden) {
        hiddenSinceAt = performance.now();
        stopMicTestSafe();
        pauseVoiceGridVideos();
        if (
          els.screenVideo.srcObject &&
          (els.screenVideo.muted || state.watchingStreamPeerId === 'local') &&
          !els.screenVideo.paused
        ) {
          try {
            els.screenVideo.pause();
          } catch {
            // ignore
          }
        }
        syncNativeLocalPreviewDemand();
      } else {
        const wasHiddenMs = hiddenSinceAt > 0 ? performance.now() - hiddenSinceAt : 0;
        hiddenSinceAt = 0;
        void audio.resumeIfNeeded().then((running) => {
          if (!destroyed && !running) {
            scheduleRemoteAudioUnlockRetry();
          }
        });
        resumeAllRemoteAudio();
        if (audio.ctx && audio.ctx.state !== 'running') {
          scheduleRemoteAudioUnlockRetry();
        }
        if (
          state.profile.voiceChannel &&
          !state.profile.muted &&
          (isLocalMicOsMuted() ||
            state.rawMicStream
              ?.getAudioTracks()
              .some((t) => t.readyState === 'live' && t.muted))
        ) {
          setLocalMicOsMuted(false);
          void reacquireLocalMicIfNeeded();
        }
        if (wasHiddenMs >= 4000) {
          reconnectAllRoomTransports();
        } else {
          broadcastPresenceNow();
        }
        if (state.profile.voiceChannel && !state.profile.deafened) {
          resumeAllRemoteAudio();
        }
        resumeActiveVideosOnVisible();
        syncNativeLocalPreviewDemand();
      }
    };
    const onPageHide = (event: PageTransitionEvent): void => {
      stopMicTestSafe();
      pauseVoiceGridVideos();
      // A page in the back/forward cache resumes with this same session.
      if (event.persisted) return;
      clearSessionRoom();
      handlePageHideOwnerHandoff();
    };
    const onWindowBlur = (): void => {
      stopMicTestSafe();
    };
    const onNetworkOnline = (): void => {
      handleWindowOnlineRecovery();
    };
    document.addEventListener('visibilitychange', onVisibilityOrHide);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('online', onNetworkOnline);

    // Sync real visible viewport height (--app-height) on mobile virtual keyboard open/close
    const syncVisualViewportHeight = (): void => {
      const vv = window.visualViewport;
      const h = vv && vv.height > 0 ? Math.round(vv.height) : window.innerHeight;
      if (h > 0) {
        document.documentElement.style.setProperty('--app-height', `${h}px`);
      }
    };
    const hasVisualViewport = typeof window !== 'undefined' && Boolean(window.visualViewport);
    if (hasVisualViewport && window.visualViewport) {
      syncVisualViewportHeight();
      window.visualViewport.addEventListener('resize', syncVisualViewportHeight);
      window.visualViewport.addEventListener('scroll', syncVisualViewportHeight);
    }

    unsubscribers.push(() => {
      window.removeEventListener('pointerdown', unlockAudioEngine);
      window.removeEventListener('touchend', unlockAudioEngine);
      window.removeEventListener('click', unlockAudioEngine);
      window.removeEventListener('keydown', unlockAudioEngine);
      document.removeEventListener('visibilitychange', onVisibilityOrHide);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('online', onNetworkOnline);
      if (hasVisualViewport && window.visualViewport) {
        window.visualViewport.removeEventListener('resize', syncVisualViewportHeight);
        window.visualViewport.removeEventListener('scroll', syncVisualViewportHeight);
        document.documentElement.style.removeProperty('--app-height');
      }
    });

    // Clean PWA Install & Update lifecycle hooks (Web only)
    unsubscribers.push(pwaInstallCtrl.bind());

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
        if (state.membersOpen && window.innerWidth < 1360) {
          if (state.sideChatOpen) {
            state.sideChatOpen = false;
            saveStorage('lc_sidechat_open', '0');
          }
          if (notepadCtrl.isOpen()) {
            notepadCtrl.setPanelOpen(false);
          }
        }
        renderHeaderAndLayout();
        renderControls();
      }
    });

    // Voice controls
    els.btnVcMute.addEventListener('click', toggleMute);
    els.btnVcDeafen.addEventListener('click', toggleDeafen);
    els.btnVcCamera.addEventListener('click', () => void toggleCamera());
    els.btnJoinVoiceCta.addEventListener('click', () => void joinVoiceChannel(state.activeVoiceView));
    els.btnVcScreen.addEventListener('click', openScreenShareModal);
    els.btnVcLeave.addEventListener('click', () => {
      soundboardCtrl.stopAllPlaybacks({ broadcastLocalStop: true });
      leaveVoiceChannel();
    });
    els.btnVcSidechat.addEventListener('click', toggleChatDrawer);

    // Screen Share modal & Theater controls
    els.screenModeTabs.addEventListener('click', (e) => {
      if (!hasNativeScreenCapture()) return;
      const btn = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-screen-mode]');
      if (!btn?.dataset.screenMode) return;
      setScreenCaptureMode(btn.dataset.screenMode === 'window' ? 'window' : 'native');
    });
    els.screenMonitorSelect.addEventListener('change', () => {
      state.selectedNativeScreenIndex = Number(els.screenMonitorSelect.value) || 0;
    });
    els.screenWindowSelect.addEventListener('change', () => {
      const val = Number(els.screenWindowSelect.value);
      state.selectedNativeWindowHwnd = Number.isFinite(val) && val !== 0 ? val : null;
    });
    els.btnRefreshWindows.addEventListener('click', () => {
      void refreshNativeSourcesList();
    });
    els.screenPresetGrid.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-preset]');
      const presetKey = btn?.dataset.preset;
      const allowDesktop = hasNativeScreenCapture();
      const presets = allowDesktop ? DESKTOP_SCREEN_PRESETS : SCREEN_PRESETS;
      if (!presetKey || !Object.prototype.hasOwnProperty.call(presets, presetKey)) return;
      state.selectedScreenPreset = presetKey;
      saveStorage(allowDesktop ? 'lc_desktop_screen_preset' : 'lc_screen_preset', presetKey);
      renderScreenPresets();
    });
    const screenDesktopTuningEl = $opt('screen-desktop-tuning');
    screenDesktopTuningEl?.addEventListener('click', (e) => {
      if (!hasNativeScreenCapture()) return;
      const target = e.target as HTMLElement | null;
      const fpsBtn = target?.closest<HTMLElement>('[data-screen-fps]');
      if (fpsBtn?.dataset.screenFps) {
        const rawFps = Number(fpsBtn.dataset.screenFps);
        const nextFps: 30 | 60 | 90 | 120 =
          rawFps === 30 || rawFps === 90 || rawFps === 120 ? rawFps : 60;
        if (state.desktopScreenFps !== nextFps) {
          state.desktopScreenFps = nextFps;
          saveStorage('lc_desktop_screen_fps', String(nextFps));
          renderScreenPresets();
          syncDesktopScreenTuningUI();
        }
        return;
      }
      const contentBtn = target?.closest<HTMLElement>('[data-screen-content]');
      if (contentBtn?.dataset.screenContent) {
        const nextHint = contentBtn.dataset.screenContent === 'detail' ? 'detail' : 'motion';
        if (state.desktopScreenContentHint !== nextHint) {
          state.desktopScreenContentHint = nextHint;
          saveStorage('lc_desktop_screen_content', nextHint);
          syncDesktopScreenTuningUI();
        }
        return;
      }
      const codecBtn = target?.closest<HTMLElement>('[data-screen-codec]');
      if (codecBtn?.dataset.screenCodec) {
        const rawCodec = codecBtn.dataset.screenCodec;
        const nextCodec =
          rawCodec === 'h264' || rawCodec === 'vp9' || rawCodec === 'av1' ? rawCodec : 'auto';
        if (state.desktopScreenCodec !== nextCodec) {
          state.desktopScreenCodec = nextCodec;
          saveStorage('lc_desktop_screen_codec', nextCodec);
          syncDesktopScreenTuningUI();
        }
        return;
      }
      const backendBtn = target?.closest<HTMLElement>('[data-screen-backend]');
      if (backendBtn?.dataset.screenBackend) {
        const rawBackend = backendBtn.dataset.screenBackend;
        const nextBackend =
          rawBackend === 'dxgi' || rawBackend === 'wgc' || rawBackend === 'gdi'
            ? rawBackend
            : 'auto';
        if (state.desktopScreenCaptureBackend !== nextBackend) {
          state.desktopScreenCaptureBackend = nextBackend;
          saveStorage('lc_desktop_screen_backend', nextBackend);
          syncDesktopScreenTuningUI();
        }
      }
    });
    els.optScreenHdr.addEventListener('change', () => {
      if (!hasNativeScreenCapture()) return;
      state.desktopScreenHdr = els.optScreenHdr.checked;
      saveStorage('lc_desktop_screen_hdr', state.desktopScreenHdr ? '1' : '0');
      syncDesktopScreenTuningUI();
    });
    els.optScreenDynamicRes.addEventListener('change', () => {
      if (!hasNativeScreenCapture()) return;
      state.desktopScreenDynamicRes = els.optScreenDynamicRes.checked;
      saveStorage('lc_desktop_screen_dynres', state.desktopScreenDynamicRes ? '1' : '0');
      syncDesktopScreenTuningUI();
    });
    els.optScreenAdaptivePlayout.addEventListener('change', () => {
      if (!hasNativeScreenCapture()) return;
      state.desktopScreenAdaptivePlayout = els.optScreenAdaptivePlayout.checked;
      saveStorage('lc_desktop_screen_playout', state.desktopScreenAdaptivePlayout ? '1' : '0');
      syncDesktopScreenTuningUI();
    });
    els.screenAudioToggle.addEventListener('change', () => {
      if (els.screenAudioToggle.disabled) return;
      state.screenIncludeAudio = els.screenAudioToggle.checked;
      saveStorage('lc_screen_audio', state.screenIncludeAudio ? '1' : '0');
    });
    $('btn-confirm-screen').addEventListener('click', () => void startScreenShare());
    els.btnStopFromTheater.addEventListener('click', () => {
      stopScreenShare();
      roomModCtrl.handleStreamEnded(state.peerId, 'screen');
    });
    els.btnTheaterSpotlight.addEventListener('click', () => {
      if (!state.watchingStreamPeerId) return;
      const targetPeerId =
        state.watchingStreamPeerId === 'local' ? state.peerId : state.watchingStreamPeerId;
      const cur = roomModCtrl.getSpotlight();
      const isSame = cur?.kind === 'screen' && cur.peerId === targetPeerId;
      void roomModCtrl.setSpotlight(isSame ? null : { peerId: targetPeerId, kind: 'screen' });
    });
    els.btnTheaterStopPeer.addEventListener('click', () => {
      if (!state.watchingStreamPeerId || state.watchingStreamPeerId === 'local') return;
      void roomModCtrl.stopPeerStream(state.watchingStreamPeerId, 'screen');
    });
    els.btnTheaterClose.addEventListener('click', () => {
      if (isTheaterFullscreen()) {
        void exitTheaterFullscreen();
      }
      state.watchingStreamPeerId = null;
      state.pendingWatchPeerId = null;
      state.theaterMinimized = true;
      renderVoiceStage();
    });

    els.theaterSwitcher.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-watch-stream]');
      if (!btn?.dataset.watchStream) return;
      if (soundboardCtrl.isPanelOpen()) soundboardCtrl.setPanelOpen(false);
      watchPartyCtrl.setPanelOpen(false);
      whiteboardCtrl.setPanelOpen(false);
      state.pendingWatchPeerId = null;
      state.watchingStreamPeerId = btn.dataset.watchStream;
      state.theaterMinimized = false;
      refreshRtcLatencyHints();
      renderVoiceStage();
    });

    const handleWatchStreamClick = (targetId: string): void => {
      if (!targetId) return;
      if (soundboardCtrl.isPanelOpen()) soundboardCtrl.setPanelOpen(false);
      watchPartyCtrl.setPanelOpen(false);
      whiteboardCtrl.setPanelOpen(false);
      if (targetId === 'local') {
        if (!state.localScreenStream) return;
        state.pendingWatchPeerId = null;
        state.watchingStreamPeerId = 'local';
        state.theaterMinimized = false;
        refreshRtcLatencyHints();
        renderVoiceStage();
        return;
      }
      if (!state.remoteScreenStreams.has(targetId)) {
        state.pendingWatchPeerId = targetId;
        const rtcExt = roomSessionCtrl.getRtc() as (RTCMesh & RTCMeshExtendedHooks) | null;
        if (rtcExt?.requestRemoteScreenStream) {
          rtcExt.requestRemoteScreenStream(targetId);
        } else {
          rtcExt?.requestRenegotiate?.(targetId);
        }
        toast('Conectando ao vídeo ao vivo...', 'info', 3000);
        return;
      }
      state.pendingWatchPeerId = null;
      state.watchingStreamPeerId = targetId;
      state.theaterMinimized = false;
      refreshRtcLatencyHints();
      renderVoiceStage();
    };

    els.voiceGrid.addEventListener('click', (e) => {
      const target = e.target as HTMLElement | null;
      const stageModBtn = target?.closest<HTMLElement>('[data-stage-mod]');
      if (stageModBtn?.dataset.stageMod && stageModBtn.dataset.stagePeer) {
        e.stopPropagation();
        const act = stageModBtn.dataset.stageMod;
        const pid = stageModBtn.dataset.stagePeer;
        const curSpot = roomModCtrl.getSpotlight();
        if (act === 'spotlight-screen') {
          const isSame = curSpot?.peerId === pid && curSpot.kind === 'screen';
          void roomModCtrl.setSpotlight(isSame ? null : { peerId: pid, kind: 'screen' });
        } else if (act === 'spotlight-camera') {
          const isSame = curSpot?.peerId === pid && curSpot.kind === 'camera';
          void roomModCtrl.setSpotlight(isSame ? null : { peerId: pid, kind: 'camera' });
        } else if (act === 'stop-screen') {
          void roomModCtrl.stopPeerStream(pid, 'screen');
        } else if (act === 'stop-camera') {
          void roomModCtrl.stopPeerStream(pid, 'camera');
        }
        return;
      }
      const liveBtn = target?.closest<HTMLElement>('[data-watch-stream]');
      if (!liveBtn?.dataset.watchStream) return;
      handleWatchStreamClick(liveBtn.dataset.watchStream);
    });

    els.voiceGrid.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const card = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-watch-stream]');
      if (!card?.dataset.watchStream) return;
      e.preventDefault();
      handleWatchStreamClick(card.dataset.watchStream);
    });

    els.voiceGrid.addEventListener('input', (e) => {
      const slider = (e.target as HTMLElement | null)?.closest<HTMLInputElement>('[data-peer-vol]');
      if (!slider?.dataset.peerVol) return;
      const pid = slider.dataset.peerVol;
      const rawPct = Number(slider.value);
      slider.style.setProperty('--range-pct', `${Math.min(100, (rawPct / 250) * 100)}%`);
      setPeerVolume(pid, rawPct / 100);
      updateRemotePeerOutputGain(pid);
      const pctLabel = slider.nextElementSibling;
      if (pctLabel) pctLabel.textContent = `${rawPct}%`;
    });

    els.voiceGrid.addEventListener('change', (e) => {
      const slider = (e.target as HTMLElement | null)?.closest<HTMLInputElement>('[data-peer-vol]');
      if (slider?.dataset.peerVol) flushScheduledPeerVolumes();
    });

    els.settingsMicGain.addEventListener('input', () => {
      const pct = Number(els.settingsMicGain.value);
      const gain = Math.max(0, Math.min(4, pct / 100));
      els.settingsMicGain.style.setProperty('--range-pct', `${Math.round((pct / 400) * 100)}%`);
      els.settingsMicGainVal.textContent = `${pct}%`;
      state.audioSettings.micGain = gain;
      scheduleSaveStorage('lc_mic_gain', String(gain));
      state.voiceProcessor?.setInputGain(gain);
      settingsProfileCtrl.setStandaloneMicTestInputGain(gain);
      if (state.profile.micAvailable && !state.profile.muted && !state.profile.deafened) {
        const labelEl = els.voiceGrid.querySelector('[data-self-mic-label]');
        if (labelEl) labelEl.textContent = pct > 100 ? `Microfone +${pct}%` : `Microfone ${pct}%`;
      }
    });
    els.settingsMicGain.addEventListener('change', () => flushScheduledStorage('lc_mic_gain'));

    els.settingsOutVol.addEventListener('input', () => {
      const pct = Number(els.settingsOutVol.value);
      const outVol = Math.max(0, Math.min(2.5, pct / 100));
      els.settingsOutVol.style.setProperty('--range-pct', `${Math.round((pct / 250) * 100)}%`);
      els.settingsOutVolVal.textContent = `${pct}%`;
      state.audioSettings.outputVolume = outVol;
      scheduleSaveStorage('lc_out_vol', String(outVol));
      applyDeafenToAudioElements();
    });
    els.settingsOutVol.addEventListener('change', () => flushScheduledStorage('lc_out_vol'));

    els.optVoiceBoost.addEventListener('change', () => {
      state.audioSettings.voiceBoost = els.optVoiceBoost.checked;
      saveStorage('lc_voice_boost', state.audioSettings.voiceBoost ? '1' : '0');
      state.voiceProcessor?.setVoiceBoost(state.audioSettings.voiceBoost);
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
      scheduleSaveStorage('lc_stream_vol', String(state.streamVolume));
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
    els.streamVolume.addEventListener('change', () => flushScheduledStorage('lc_stream_vol'));

    els.btnStreamFit.addEventListener('click', () => {
      const isFill = els.screenVideo.classList.toggle('is-fill');
      state.streamFit = isFill ? 'fill' : 'contain';
      saveStorage('lc_stream_fit', state.streamFit);
      els.btnStreamFit.classList.toggle('active', isFill);
      els.btnStreamFit.textContent = isFill ? 'Ajustar' : 'Preencher';
    });

    els.screenVideo.addEventListener('click', () => {
      const nextVisible = !els.screenTheater.classList.contains('controls-visible');
      setTheaterControlsVisible(nextVisible, true);
    });
    const onScreenVideoMediaReadyOrResize = (): void => {
      if (destroyed || !els.screenVideo.srcObject) return;
      refreshRtcLatencyHints();
      if (state.watchingStreamPeerId && state.watchingStreamPeerId !== 'local') {
        resyncLiveVideoElement(els.screenVideo, { preservePlaybackRate: true });
      }
    };
    els.screenVideo.addEventListener('loadeddata', onScreenVideoMediaReadyOrResize);
    els.screenVideo.addEventListener('resize', onScreenVideoMediaReadyOrResize);

    els.screenTheater.addEventListener('pointermove', wakeTheaterControlsOnPointerMove, {
      passive: true,
    });
    els.voiceStage.addEventListener(
      'pointermove',
      () => {
        if (els.voiceStage.classList.contains('has-theater')) {
          wakeTheaterControlsOnPointerMove();
        }
      },
      { passive: true }
    );

    const resetTheaterControlsTimerOnTap = (e: Event): void => {
      if (els.screenTheater.classList.contains('hidden')) return;
      if (e.target === els.screenVideo) return;
      if (els.screenTheater.classList.contains('controls-visible')) {
        setTheaterControlsVisible(true, true);
      }
    };
    els.screenTheater.addEventListener('pointerdown', resetTheaterControlsTimerOnTap, { passive: true });
    els.voiceControlsBar.addEventListener('pointerdown', resetTheaterControlsTimerOnTap, { passive: true });

    els.btnStreamPip.addEventListener('click', async () => {
      if (
        !document.pictureInPictureEnabled ||
        typeof els.screenVideo.requestPictureInPicture !== 'function'
      ) {
        toast('Picture-in-Picture não suportado neste navegador.', 'warn');
        return;
      }
      try {
        if (document.pictureInPictureElement) {
          await document.exitPictureInPicture();
        } else {
          await els.screenVideo.requestPictureInPicture();
        }
      } catch {
        toast('Picture-in-Picture não disponível nesta transmissão.', 'warn');
      }
    });

    els.btnStreamFullscreen.addEventListener('click', async () => {
      if (isTheaterFullscreen()) {
        await exitTheaterFullscreen();
      } else {
        await enterTheaterFullscreen();
      }
    });

    document.addEventListener('fullscreenchange', onDocFullscreenChange);
    document.addEventListener('webkitfullscreenchange', onDocFullscreenChange);
    unsubscribers.push(() => {
      document.removeEventListener('fullscreenchange', onDocFullscreenChange);
      document.removeEventListener('webkitfullscreenchange', onDocFullscreenChange);
    });

    els.chatInput.addEventListener('input', chatFilesCtrl.onComposerInput);

    els.chatInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        if (!e.repeat) void sendChatMessage();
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
            void handleFileSelected(file);
            break;
          }
        }
      }
    });

    let chatDragDepth = 0;
    els.chatStage.addEventListener('dragenter', (e) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      chatDragDepth += 1;
      els.chatDropOverlay.classList.remove('hidden');
    });
    els.chatStage.addEventListener('dragover', (e) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });
    els.chatStage.addEventListener('dragleave', () => {
      chatDragDepth = Math.max(0, chatDragDepth - 1);
      if (chatDragDepth === 0) els.chatDropOverlay.classList.add('hidden');
    });
    els.chatStage.addEventListener('drop', (e) => {
      e.preventDefault();
      chatDragDepth = 0;
      els.chatDropOverlay.classList.add('hidden');
      const file = e.dataTransfer?.files?.[0];
      if (file) void handleFileSelected(file);
    });

    $('btn-send-msg').addEventListener('click', () => void sendChatMessage());
    els.btnRecordAudio.addEventListener('click', () => void startAudioRecording());
    els.btnCancelRecord.addEventListener('click', cancelAudioRecording);
    els.btnSendRecord.addEventListener('click', finishAndSendAudioRecording);
    $('btn-attach-image').addEventListener('click', () => els.chatFileInput.click());
    els.chatFileInput.addEventListener('change', () => {
      const file = els.chatFileInput.files?.[0];
      if (file) void handleFileSelected(file);
    });

    $('btn-cancel-reply').addEventListener('click', clearReply);
    $('btn-cancel-image').addEventListener('click', clearPendingImage);
    $('btn-cancel-file').addEventListener('click', clearPendingFile);

    const btnEmojiPicker = $('btn-emoji-picker');
    const setEmojiPopoverOpen = (open: boolean): void => {
      els.emojiPopover.classList.toggle('hidden', !open);
      btnEmojiPicker.setAttribute('aria-expanded', String(open));
    };

    btnEmojiPicker.addEventListener('click', (e) => {
      e.stopPropagation();
      setEmojiPopoverOpen(els.emojiPopover.classList.contains('hidden'));
    });

    els.emojiPopover.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-insert-emoji]');
      if (!btn?.dataset.insertEmoji) return;
      const { selectionStart, selectionEnd, maxLength, value } = els.chatInput;
      if (value.length - (selectionEnd - selectionStart) + btn.dataset.insertEmoji.length <= maxLength) {
        els.chatInput.setRangeText(btn.dataset.insertEmoji, selectionStart, selectionEnd, 'end');
        els.chatInput.dispatchEvent(new Event('input', { bubbles: true }));
      }
      focusChatInputIfDesktop();
      setEmojiPopoverOpen(false);
    });

    const onDocClickEmoji = (e: MouseEvent): void => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest('.emoji-anchor')) {
        setEmojiPopoverOpen(false);
      }
      if (isCoarsePointer() && !target?.closest('.msg-row')) {
        els.chatMessages
          .querySelectorAll<HTMLElement>('.msg-row.is-actions-open')
          .forEach((el) => el.classList.remove('is-actions-open'));
      }
    };
    document.addEventListener('click', onDocClickEmoji);
    unsubscribers.push(() => document.removeEventListener('click', onDocClickEmoji));

    els.chatMessages.addEventListener('scroll', () => {
      if (els.chatMessages.scrollTop > 36 || state.loadingOlderMessages) return;
      if (chatOlderScrollTimer) return;
      chatOlderScrollTimer = setTimeout(() => {
        chatOlderScrollTimer = null;
        if (destroyed || state.loadingOlderMessages || els.chatMessages.scrollTop > 48) return;
        const isDm = Boolean(state.activeDmPeerId);
        const channelId = getActiveChatChannelId();
        const fullList = getSortedMessages(channelId, isDm ? null : state.activeCommunityId);
        const hasMoreInRam = fullList.length > state.chatWindowSize;
        const canFetchMore =
          fullList.length > 0 &&
          fullList.length < MAX_MESSAGES_IN_RAM &&
          !state.exhaustedOlderChannels.has(channelId);
        if (hasMoreInRam || canFetchMore) {
          void loadOlderMessages();
        }
      }, 160);
    }, { passive: true });

    els.chatMessages.addEventListener('click', (e) => {
      const target = e.target as HTMLElement | null;
      const loadOlderBtn = target?.closest<HTMLElement>('[data-load-older]');
      if (loadOlderBtn) {
        void loadOlderMessages();
        return;
      }
      const delBtn = target?.closest<HTMLElement>('[data-delete-msg]');
      if (delBtn?.dataset.deleteMsg) {
        deleteChatMessage(delBtn.dataset.deleteMsg);
        return;
      }
      const audioPlayBtn = target?.closest<HTMLElement>('[data-audio-toggle]');
      if (audioPlayBtn?.dataset.audioToggle) {
        toggleChatAudioPlay(audioPlayBtn.dataset.audioToggle);
        return;
      }
      const audioSpeedBtn = target?.closest<HTMLElement>('[data-audio-speed]');
      if (audioSpeedBtn?.dataset.audioSpeed) {
        cycleChatAudioSpeed(audioSpeedBtn.dataset.audioSpeed);
        return;
      }
      const audioSeekEl = target?.closest<HTMLElement>('[data-audio-seek]');
      if (audioSeekEl?.dataset.audioSeek) {
        const rect = audioSeekEl.getBoundingClientRect();
        if (rect.width > 0) {
          seekChatAudio(audioSeekEl.dataset.audioSeek, (e.clientX - rect.left) / rect.width);
        }
        return;
      }
      const dlBtn = target?.closest<HTMLElement>('[data-download-file]');
      if (dlBtn?.dataset.downloadFile) {
        saveMediaOrFileById(dlBtn.dataset.downloadFile);
        return;
      }
      const previewBtn = target?.closest<HTMLElement>('[data-preview-file]');
      if (previewBtn?.dataset.previewFile) {
        const meta = findChatFileMetaById(previewBtn.dataset.previewFile);
        if (meta) {
          requestMediaPreview(meta, { openOnReady: true, silent: false });
        }
        return;
      }
      const videoTrigger = target?.closest<HTMLElement>('[data-lightbox-video]');
      if (videoTrigger?.dataset.lightboxVideo) {
        const fid = videoTrigger.dataset.lightboxVideo;
        const cached = mediaPreviewCache.get(fid);
        if (cached) {
          openVideoLightbox(cached.url, cached.name, cached.fileId);
        } else {
          const meta = findChatFileMetaById(fid);
          if (meta) requestMediaPreview(meta, { openOnReady: true, silent: false });
        }
        return;
      }
      const cancelBtn = target?.closest<HTMLElement>('[data-cancel-file]');
      if (cancelBtn?.dataset.cancelFile) {
        openLightboxOnPreviewReady.delete(cancelBtn.dataset.cancelFile);
        fileTransfer.cancelTransfer(cancelBtn.dataset.cancelFile);
        return;
      }
      const reactBtn = target?.closest<HTMLElement>('[data-react-msg]');
      if (reactBtn?.dataset.reactMsg && reactBtn.dataset.reactEmoji) {
        toggleReaction(reactBtn.dataset.reactMsg, reactBtn.dataset.reactEmoji);
        return;
      }
      const replyBtn = target?.closest<HTMLElement>('[data-reply-msg]');
      if (replyBtn?.dataset.replyMsg) {
        replyBtn.closest('.msg-row')?.classList.remove('is-actions-open');
        const m = state.messages.get(replyBtn.dataset.replyMsg);
        if (m) setReplyTo(m);
        return;
      }
      const img = target?.closest<HTMLImageElement>('[data-lightbox]');
      if (img) {
        openImageLightbox(
          img.src,
          img.dataset.lightboxName || img.alt || 'Imagem',
          img.dataset.lightboxFileId || null
        );
        return;
      }
      if (isCoarsePointer() && target) {
        if (
          target.closest(
            'button, a, input, textarea, [data-audio-seek], [data-lightbox], [data-lightbox-video], [data-preview-file], .msg-actions'
          )
        ) {
          return;
        }
        const msgRow = target.closest<HTMLElement>('.msg-row');
        if (msgRow) {
          const wasOpen = msgRow.classList.contains('is-actions-open');
          els.chatMessages
            .querySelectorAll<HTMLElement>('.msg-row.is-actions-open')
            .forEach((el) => el.classList.remove('is-actions-open'));
          if (!wasOpen) {
            msgRow.classList.add('is-actions-open');
          }
        }
      }
    });

    // Capturing error/metadata listeners on inline chat image/video previews so unsupported formats
    // degrade gracefully (WIC PNG auto-upgrade on Desktop .exe; crisp cinema poster on non-native video thumbnails).
    els.chatMessages.addEventListener(
      'error',
      (ev) => {
        const target = ev.target as HTMLElement | null;
        if (!target) return;
        if (target.tagName === 'VIDEO' && target.classList.contains('msg-video-preview')) {
          target.closest('.msg-video-card')?.classList.add('is-poster-fallback');
          return;
        }
        if (target.tagName === 'IMG' && target.classList.contains('msg-img')) {
          const imgEl = target as HTMLImageElement;
          const fid = imgEl.dataset.lightboxFileId;
          if (
            fid &&
            imgEl.dataset.wicTried !== '1' &&
            (hasNativeDesktopMediaIpc() || typeof bridge.getNativeMediaServerInfo === 'function')
          ) {
            imgEl.dataset.wicTried = '1';
            const cached = mediaPreviewCache.get(fid);
            if (cached) {
              void ensureNativeMediaUploaded(cached).then(async (ok) => {
                if (!ok || destroyed) return;
                if (!cached.nativeImageUrl && cached.nativeMediaId && typeof bridge.decodeNativeImagePng === 'function') {
                  try {
                    const pngAb = await bridge.decodeNativeImagePng(cached.nativeMediaId);
                    if (
                      !destroyed &&
                      mediaPreviewCache.get(cached.fileId) === cached &&
                      pngAb &&
                      pngAb.byteLength > 0
                    ) {
                      const pngUrl = URL.createObjectURL(new Blob([pngAb], { type: 'image/png' }));
                      if (!cached.ownedObjectUrls) cached.ownedObjectUrls = [];
                      cached.ownedObjectUrls.push(pngUrl);
                      cached.nativeImageUrl = pngUrl;
                    }
                  } catch {
                    // ignore
                  }
                }
                if (cached.nativeImageUrl && !destroyed) {
                  cached.url = cached.nativeImageUrl;
                  imgEl.src = cached.nativeImageUrl;
                }
              });
            }
          }
        }
      },
      true
    );

    els.chatMessages.addEventListener(
      'loadedmetadata',
      (ev) => {
        const target = ev.target as HTMLElement | null;
        if (target?.tagName === 'VIDEO' && target.classList.contains('msg-video-preview')) {
          const vidEl = target as HTMLVideoElement;
          if (vidEl.videoWidth === 0 || vidEl.videoHeight === 0) {
            vidEl.closest('.msg-video-card')?.classList.add('is-poster-fallback');
          } else {
            vidEl.closest('.msg-video-card')?.classList.remove('is-poster-fallback');
          }
        }
      },
      true
    );

    els.modalLightbox.addEventListener('click', (e) => {
      if (e.target === els.modalLightbox || e.target === els.lightboxStage) {
        closeLightbox();
      }
    });
    els.lightboxClose.addEventListener('click', () => closeLightbox());
    els.lightboxDownload.addEventListener('click', () => triggerSaveActiveLightbox());
    els.lightboxFallbackDl.addEventListener('click', () => triggerSaveActiveLightbox());
    els.lightboxFallbackOpen.addEventListener('click', () => openActiveLightboxExternal());

    $('btn-save-settings').addEventListener('click', () => void saveSettings());

    // Modal closing with focus restoration
    const allModals = [
      els.modalScreen,
      els.modalSettings,
      els.modalDiag,
    ];

    rootEl.querySelectorAll<HTMLElement>('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.closeModal;
        if (id === 'modal-settings') {
          flushSettingsName();
          stopMicTestSafe();
        } else if (id === 'modal-diag') {
          closeDiagModalIfOpen();
        }
        const targetModal = id ? $opt(id) : null;
        if (targetModal) modalFocusTrap.close(targetModal);
      });
    });

    for (const backdrop of allModals) {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) {
          if (backdrop === els.modalSettings) {
            flushSettingsName();
            stopMicTestSafe();
          } else if (backdrop === els.modalDiag) {
            closeDiagModalIfOpen();
          }
          modalFocusTrap.close(backdrop);
        }
      });
    }

    const onGlobalKeydown = (e: KeyboardEvent): void => {
      if (soundboardCtrl.handleKeydown(e)) {
        return;
      }
      if (e.key === 'Escape') {
        if (isTheaterFullscreen()) {
          e.preventDefault();
          void exitTheaterFullscreen();
          return;
        }
        if (typeof document !== 'undefined' && document.fullscreenElement) {
          e.preventDefault();
          void document.exitFullscreen?.().catch(() => {});
          return;
        }
        if (state.recording.active) {
          e.preventDefault();
          cancelAudioRecording();
          return;
        }
        const hadTopOverlay =
          !els.modalLightbox.classList.contains('hidden') ||
          !els.modalSettings.classList.contains('hidden') ||
          !els.modalDiag.classList.contains('hidden') ||
          !els.modalScreen.classList.contains('hidden') ||
          !els.emojiPopover.classList.contains('hidden');
        if (hadTopOverlay) {
          e.preventDefault();
          if (!els.modalSettings.classList.contains('hidden')) {
            flushSettingsName();
            stopMicTestSafe();
          }
          if (!els.modalDiag.classList.contains('hidden')) {
            closeDiagModalIfOpen();
          }
          setEmojiPopoverOpen(false);
          modalFocusTrap.closeAll(allModals);
          if (!els.modalLightbox.classList.contains('hidden')) {
            closeLightbox();
          }
          return;
        }
        if (soundboardCtrl.isPanelOpen()) {
          e.preventDefault();
          if (soundboardCtrl.isEditorOpen()) {
            soundboardCtrl.closeEditor();
          } else {
            soundboardCtrl.setPanelOpen(false);
          }
          return;
        }
        if (els.membersSidebar.classList.contains('mobile-open')) {
          e.preventDefault();
          closeMobileDrawers();
          return;
        }
        if (notepadCtrl.isOpen()) {
          e.preventDefault();
          notepadCtrl.setPanelOpen(false);
          return;
        }
        if (whiteboardCtrl.isOpen()) {
          e.preventDefault();
          whiteboardCtrl.setPanelOpen(false);
          return;
        }
        if (watchPartyCtrl.isOpen()) {
          e.preventDefault();
          watchPartyCtrl.setPanelOpen(false);
          return;
        }
        closeMobileDrawers();
      }
      if (state.joined && e.altKey && !e.ctrlKey && !e.metaKey) {
        const key = e.key.toLowerCase();
        if (key === 'm') {
          e.preventDefault();
          toggleMute();
        } else if (key === 'd') {
          e.preventDefault();
          toggleDeafen();
        } else if (key === 'v') {
          e.preventDefault();
          void toggleCamera();
        }
      }
    };
    window.addEventListener('keydown', onGlobalKeydown);
    unsubscribers.push(() => window.removeEventListener('keydown', onGlobalKeydown));

    const onPageHideStopMicTest = (): void => {
      stopMicTestSafe();
    };
    window.addEventListener('pagehide', onPageHideStopMicTest);
    unsubscribers.push(() => window.removeEventListener('pagehide', onPageHideStopMicTest));

    if (typeof navigator !== 'undefined' && navigator.mediaDevices?.addEventListener) {
      let devChangeTimer: ReturnType<typeof setTimeout> | null = null;
      let deviceRevision = 0;
      const onDeviceChange = (): void => {
        const revision = ++deviceRevision;
        if (devChangeTimer) clearTimeout(devChangeTimer);
        devChangeTimer = setTimeout(() => {
          devChangeTimer = null;
          if (destroyed) return;
          if (!els.modalSettings.classList.contains('hidden')) {
            void refreshMicSelectList();
          }
          // If an explicit saved input/output deviceId was unplugged, fall back gracefully to system default
          if (
            (state.profile.voiceChannel && state.audioSettings.deviceId) ||
            state.audioSettings.outputDeviceId
          ) {
            const { deviceId, outputDeviceId } = state.audioSettings;
            void navigator.mediaDevices
              .enumerateDevices()
              .then((devs) => {
                if (destroyed || revision !== deviceRevision) return;
                // Hidden devices (permission prompt, background tab) are not evidence of removal.
                const visible = (kind: MediaDeviceKind) => devs.some((d) => d.kind === kind && d.deviceId && d.label);
                if (state.profile.voiceChannel && deviceId && deviceId === state.audioSettings.deviceId && visible('audioinput')) {
                  const micStillPresent = devs.some(
                    (d) => d.kind === 'audioinput' && d.deviceId === state.audioSettings.deviceId
                  );
                  if (!micStillPresent) {
                    state.audioSettings.deviceId = '';
                    saveStorage('lc_device_id', '');
                    void reacquireLocalMicIfNeeded();
                  }
                }
                if (outputDeviceId && outputDeviceId === state.audioSettings.outputDeviceId && visible('audiooutput')) {
                  const spkStillPresent = devs.some(
                    (d) => d.kind === 'audiooutput' && d.deviceId === state.audioSettings.outputDeviceId
                  );
                  if (!spkStillPresent) {
                    state.audioSettings.outputDeviceId = '';
                    saveStorage('lc_output_device_id', '');
                    void applyOutputDeviceToAllSinks('');
                  }
                }
              })
              .catch(() => {});
          }
        }, 350);
      };
      navigator.mediaDevices.addEventListener('devicechange', onDeviceChange);
      unsubscribers.push(() => {
        if (devChangeTimer) clearTimeout(devChangeTimer);
        navigator.mediaDevices.removeEventListener('devicechange', onDeviceChange);
      });
    }

    let statsTickCount = 0;
    statsInterval = setInterval(() => {
      statsTickCount += 1;
      if (state.typingPeers.size > 0) {
        renderTypingBar();
      }
      if (
        !document.hidden &&
        state.watchingStreamPeerId &&
        !els.screenTheater.classList.contains('hidden')
      ) {
        void refreshTheaterStreamStats();
      }
      if (
        statsTickCount % 3 === 0 &&
        state.profile.voiceChannel &&
        !state.profile.deafened &&
        state.remoteAudioEls.size > 0
      ) {
        let needsAudioRecovery = audio.remoteNodes.size > 0 && audio.ctx?.state !== 'running';
        if (!needsAudioRecovery) {
          for (const el of state.remoteAudioEls.values()) {
            if (el.srcObject && el.paused) {
              needsAudioRecovery = true;
              break;
            }
          }
        }
        if (needsAudioRecovery) {
          resumeAllRemoteAudio();
        }
      }
    }, 1000);
  }

  // ---------------------------------------------------------------------------
  // Bootstrap PlatformBridge + Push Event Subscriptions
  // ---------------------------------------------------------------------------
  async function bootstrap(): Promise<void> {
    themeStudio = initThemeStudio({
      onToast: (msg, variant, dur) => toast(msg, variant, dur),
    });
    initEvents();
    // UI-08 + UI-U4: Keep --topbar-h dynamically synced when mobile/tablet topbar wraps to 2 rows
    const topbarEl = rootEl.querySelector<HTMLElement>('.topbar');
    if (topbarEl && typeof ResizeObserver === 'function') {
      const syncTopbarHeight = (): void => {
        const h = Math.round(topbarEl.getBoundingClientRect().height);
        if (h >= 36 && h <= 160) {
          document.documentElement.style.setProperty('--topbar-h', `${h}px`);
        }
        if (window.innerWidth > 1024 && !els.mobileBackdrop.classList.contains('hidden')) {
          closeMobileDrawers();
        }
      };
      syncTopbarHeight();
      const topbarRo = new ResizeObserver(syncTopbarHeight);
      topbarRo.observe(topbarEl);
      unsubscribers.push(() => {
        topbarRo.disconnect();
        document.documentElement.style.removeProperty('--topbar-h');
      });
    }
    renderAll();
    creditsShowcase = initCreditsShowcase(rootEl);
    interactiveMotion = initInteractiveMotion(rootEl);

    // Subscribe to all PlatformBridge push events
    unsubscribers.push(
      bridge.on('peer-updated', (peer) => handlePeerPresenceUpdated(peer)),
      bridge.on('peer-offline', (ev) => handlePeerOffline(ev.peerId)),
      bridge.on('message', (msg) => {
        if (state.joined && !destroyed) handleIncomingMessages([msg]);
      }),
      bridge.on('message-deleted', (ev) => {
        if (!state.joined || destroyed || (ev.communityId && ev.communityId !== state.activeCommunityId)) return;
        applyMessageDeleteLocally(ev.id, ev.deletedBy, {
          trustedAuthor: bridge.platform === 'desktop',
        });
      }),
      bridge.on('message-reaction', (ev) => {
        const msg = state.messages.get(ev.id);
        if (!state.joined || destroyed || !msg || msg.deleted || msg.channelId !== ev.channelId ||
            msg.communityId !== ev.communityId || typeof ev.emoji !== 'string') return;
        const actors = ev.reactions?.[ev.emoji];
        const active = Array.isArray(actors) && actors.includes(ev.peerId);
        applyReactionLocally(ev.id, ev.emoji, ev.peerId, active);
      }),
      bridge.on('typing', (ev) => {
        if (!state.joined || destroyed || ev.peerId === state.peerId ||
            (ev.communityId && ev.communityId !== state.activeCommunityId) ||
            (isDmChannel(ev.channelId) && ev.channelId !== getDmChannelId(state.peerId, ev.peerId))) return;
        if (ev.typing) {
          state.typingPeers.set(ev.peerId, {
            name: ev.name || 'Alguém',
            channel: ev.channelId,
            expiresAt: Date.now() + 3000,
          });
        } else if (state.typingPeers.get(ev.peerId)?.channel === ev.channelId) {
          state.typingPeers.delete(ev.peerId);
        }
        renderTypingBar();
      }),
      bridge.on('rtc-signal', (ev) => {
        handleIncomingRtcSignal(ev.fromPeerId, ev.communityId ?? null, ev.data);
      }),
      bridge.on('rendezvous-packet', (ev) => {
        handleRendezvousPacketEvent(ev);
      }),
      bridge.on('community-updated', (comm) => {
        // A join inserts its own summary after approval. Delayed events must
        // not restore a cancelled request or a room we have already left.
        if (destroyed || !state.joined || comm.id !== state.activeCommunityId) return;
        upsertCommunity(comm);
        renderHeaderAndLayout();
        renderMembers();
      }),
      bridge.on('network-status', (ev) => {
        handleNetworkStatusEvent(ev);
      }),
      bridge.on('tray-action', (ev) => {
        if (ev.action === 'toggle_mute') toggleMute();
        else if (ev.action === 'toggle_deafen') toggleDeafen();
        else if (ev.action === 'reconnect') void bridge.triggerReconnect();
        else if (ev.action === 'hide_window') stopMicTestSafe();
      }),
      bridge.on('native-broadcast-ended', (ev) => {
        handleNativeBroadcastSourceClosed(ev.sessionId);
      }),
      bridge.on('global-hotkey', (ev) => {
        if (destroyed || !state.joined) return;
        const hk = (ev?.hotkey ?? '').trim();
        if (!hk) return;
        const lower = hk.toLowerCase();
        if (lower === 'alt+m') {
          toggleMute();
        } else if (lower === 'alt+d') {
          toggleDeafen();
        } else if (lower === 'alt+v') {
          void toggleCamera();
        } else if (lower === 'alt+b') {
          soundboardCtrl.togglePanel();
        } else {
          soundboardCtrl.triggerHotkey(hk);
        }
      }),
      bridge.on('game-mode', (ev) => {
        if (destroyed) return;
        document.body.classList.toggle('auto-game-mode', Boolean(ev?.active));
      }),
      bridge.on('system-resumed', () => {
        if (destroyed) return;
        handleWindowOnlineRecovery();
      })
    );

    try {
      const identity = await bridge.init();
      if (destroyed) return;
      state.identity = identity;
      state.peerId = identity.peerId;
      state.profile.peerId = identity.peerId;
      setLastSyncedBridgeName((identity.profile.name || '').trim().slice(0, MAX_NAME_LEN));
      state.profile.name = identity.profile.name.slice(0, MAX_NAME_LEN) || state.profile.name;
      state.profile.color = identity.profile.color || state.profile.color;
      state.profile.avatar = identity.profile.avatar ?? state.profile.avatar;

      fileTransfer.setLocalPeerId(state.peerId);
      initRtcMesh();
      if (state.audioSettings.outputDeviceId) {
        void applyOutputDeviceToAllSinks(state.audioSettings.outputDeviceId);
      }

      els.hubName.value = state.profile.name;
      syncAvatarPickers(state.profile.name);

      const [communities, behavior, diag, peers] = await Promise.all([
        bridge.listCommunities().catch(() => [] as CommunitySummary[]),
        bridge.getAppBehavior().catch(() => ({ ...DEFAULT_APP_BEHAVIOR })),
        bridge.getDiagnostics().catch(() => null),
        bridge.getPeers().catch(() => [] as PeerPresence[]),
      ]);

      if (destroyed) return;
      state.communities = onlyRooms(communities);
      state.appBehavior = behavior;
      applyPerformanceMode(behavior.performanceMode);

      if (diag) {
        state.relayConfig = diag.relayOptIn;
      }
      for (const p of peers) {
        if (p.peerId !== state.peerId) {
          state.peers.set(p.peerId, {
            ...p,
            name: sanitizeSafeName(p.name, 'Participante'),
            color: sanitizeSafeColor(p.color),
            avatar: sanitizeSafeAvatar(p.avatar),
          });
        }
      }

      // Ephemeral rooms guarantee: NEVER restore saved rooms or old chat history across
      // restarts/reloads — always start cleanly on the Hub with 0 saved room data!
      clearSessionRoom();
      await bridge.leaveAndPurgeRoom?.(null).catch(() => {});
      if (destroyed) return;
      state.communities = [];
      state.messages.clear();
      sessionReady = true;

      renderAll();
      interactiveMotion?.syncSegmentedIndicators();
      syncOsGlobalHotkeys(soundboardCtrl.getRegisteredHotkeys());
    } catch (err) {
      toast(
        err instanceof Error ? `Erro ao inicializar nó P2P: ${err.message}` : 'Erro ao inicializar nó P2P.',
        'err',
        5000
      );
    }

    if (new URLSearchParams(window.location.search).has('debug')) {
      (window as unknown as Record<string, unknown>).__ridisc = {
        state,
        get rtc() {
          return roomSessionCtrl.getRtc();
        },
        audio,
        bridge,
      };
    }
  }

  void bootstrap();

  return {
    async destroy(): Promise<void> {
      if (destroyed) return;
      destroyed = true;
      interactiveMotion?.destroy();
      interactiveMotion = null;
      creditsShowcase?.destroy();
      creditsShowcase = null;
      themeStudio?.destroy();
      themeStudio = null;
      stopVisibilityPause();
      document.documentElement.classList.remove('is-tab-hidden');
      document.body.classList.remove('stream-active', 'theater-active');
      cancelAudioRecording();
      stopActiveAudioPlayback();
      watchPartyCtrl.destroy();
      whiteboardCtrl.destroy();
      notepadCtrl.destroy();
      roomModCtrl.destroy();
      soundboardCtrl.destroy();
      document.body.classList.remove('auto-game-mode');
      settingsProfileCtrl.destroy();
      closeLightbox();
      clearAllMediaPreviewUrls();
      clearDecodedAudioBufferCache();
      clearPendingDeleteTombstones();
      state.chatAudioChunks.clear();
      if (statsInterval) clearInterval(statsInterval);
      flushScheduledStorage();
      flushScheduledPeerVolumes();
      voiceStagePatcher.reset();
      membersListPatcher.reset();
      speakingDomSync.reset();
      lastHtmlCache.clear();
      validatedImageCache.clear();
      modalFocusTrap.destroy();
      chatSearch.reset();
      resetChatListPatcher();
      if (hubNameTimer) clearTimeout(hubNameTimer);
      if (chatOlderScrollTimer) clearTimeout(chatOlderScrollTimer);
      for (const unsub of unsubscribers) {
        try {
          unsub();
        } catch {
          // ignore
        }
      }
      unsubscribers.length = 0;
      await screenShareCtrl.destroy();
      voiceCameraCtrl.destroy();
      fileTransfer.destroy();
      await roomSessionCtrl.destroy();
      roomSessionCtrl.destroyRtc();
      audio.destroy();
      await bridge.destroy().catch(() => {});
    },
  };
}
