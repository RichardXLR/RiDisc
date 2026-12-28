// Room Session, Rendezvous Discovery (LAN mDNS + WAN Brokers), Waiting Room Approval, Owner Handoff & RTCMesh Controller.
// Platform-agnostic — communicates exclusively through injected PlatformBridge.

import {
  AudioEngine,
  FileTransferManager,
  MAX_NAME_LEN,
  RTCMesh,
  RoomKnockClient,
  RoomLobbyHost,
  RoomRendezvousMesh,
  formatTime,
  isDmChannel,
  probeRendezvousRoom,
  shortenPeerId,
  type LocalRendezvousTransport,
  type NativeStreamSignalPayload,
  type RTCPeerProfile,
  type RendezvousEnvelope,
  type RoomKnockApprovedResult,
  type RoomOwnerChangedEvent,
  type WireOwnerHandoff,
} from '@ridisc/core';
import type { PlatformBridge } from '@ridisc/platform';
import {
  DEFAULT_TEXT_CHANNEL_ID,
  DEFAULT_VOICE_CHANNEL_ID,
  ROOM_ADMISSION_MAX_TTL_MS,
  buildRoomAdmissionGrantCanonical,
  isValidReactionEmoji,
  verifyRoomAdmissionGrant,
  type ChannelRecord,
  type ChatMessage,
  type CommunitySummary,
  type PeerPresence,
  type RoomAdmissionGrant,
  type RoomProbeMetadata,
  type RtcSignalPayload,
} from '@ridisc/protocol';
import { verifyChatMessageSignature } from './chat-files-controller.js';
import { readHistoryPage } from './history-page.js';
import { RoomPeerReachability, type DiscoverySource } from './room-peer-reachability.js';
import {
  createRoomApprovalUiController,
  type RoomApprovalUiController,
} from './room-approval-ui.js';
import {
  clearSessionRoom,
  isMobileDevice,
  loadSavedTurnConfig,
  sanitizeSafeAvatar,
  sanitizeSafeColor,
  sanitizeSafeName,
} from './storage-device.js';
import {
  INITIAL_CHAT_WINDOW,
  WEB_DIALABLE_MULTIADDR_RE,
  base64ToBytes,
  bytesToBase64,
  type ActiveRoomAuthSession,
  type AppElements,
  type AppState,
  type RTCMeshExtendedHooks,
  type ToastFn,
} from './app-dom-state.js';

const MAX_CHAT_LENGTH = 1_600_000;

// Bound retained data before allocating the joined string. A chunk can arrive
// out of order, more than once, or after the rest of a transfer has expired.
export function acceptChatChunk(
  pending: AppState['chatAudioChunks'],
  fromPeerId: string,
  msg: Record<string, unknown>,
  now = Date.now()
): ChatMessage | null {
  const { total, index, chunk } = msg;
  if (typeof msg.msgId !== 'string' || !msg.msgId || msg.msgId.length > 96 ||
      typeof total !== 'number' || !Number.isInteger(total) || total < 1 || total > 512 ||
      typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= total ||
      typeof chunk !== 'string' || !chunk || chunk.length > 64_000) return null;
  let retained = 0;
  for (const [key, staleAcc] of pending) {
    if (now - staleAcc.createdAt > 30_000) pending.delete(key);
    else retained += staleAcc.length;
  }
  const chunkKey = `${fromPeerId}:${msg.msgId}`;
  const historySync = msg.historySync === true;
  let acc = pending.get(chunkKey);
  if (!acc) {
    if (pending.size >= 32) return null;
    acc = { total, received: 0, parts: new Array(total), createdAt: now, length: 0, historySync };
    pending.set(chunkKey, acc);
  } else if (acc.total !== total) {
    return null;
  }
  if (acc.historySync !== historySync || acc.parts[index] !== undefined) return null;
  if (acc.length + chunk.length > MAX_CHAT_LENGTH || retained + chunk.length > 4 * MAX_CHAT_LENGTH) {
    pending.delete(chunkKey);
    return null;
  }
  acc.parts[index] = chunk;
  acc.length += chunk.length;
  if (++acc.received !== total) return null;
  pending.delete(chunkKey);
  try {
    const parsed = JSON.parse(acc.parts.join('')) as ChatMessage;
    return parsed?.id === msg.msgId ? parsed : null;
  } catch {
    return null;
  }
}

export interface RoomSessionControllerDeps {
  bridge: PlatformBridge;
  state: AppState;
  els: AppElements;
  audio: AudioEngine;
  toast: ToastFn;
  isDestroyed: () => boolean;
  getFileTransfer: () => FileTransferManager;
  getActiveCommunityTextChannels: () => ChannelRecord[];
  getActiveCommunityVoiceChannels: () => ChannelRecord[];
  syncAvatarPickers: (overrideName?: string | null) => void;
  showHubError: (message: string) => void;
  // Voice & Camera hooks
  syncRtcVoiceMode: () => void;
  joinVoiceChannel: (channelId: string) => Promise<void>;
  leaveVoiceChannel: (opts?: { silent?: boolean }) => void;
  stopLocalCamera: (opts?: { silent?: boolean }) => void;
  cancelPendingVoiceJoin: () => void;
  updateRemotePeerOutputGain: (pid: string) => void;
  handleRemoteVoiceStream: (peerId: string, stream: MediaStream | null) => void;
  handleRemoteScreenStream: (peerId: string, stream: MediaStream | null) => void;
  handleRemoteCameraStream: (peerId: string, stream: MediaStream | null) => void;
  cleanupRemotePeerMedia: (peerId: string) => void;
  // Screen Share hooks
  hasNativeScreenCapture: () => boolean;
  isNativeBroadcastActive: () => boolean;
  syncNativeBroadcastPeers: () => void;
  onPeerRtcConnected: (peerId: string) => void;
  removeNativeBroadcastPeer: (peerId: string) => void;
  refreshBroadcastPeersOnNetworkChange: () => void;
  handleOutgoingNativeStreamSignal: (fromPeerId: string, msg: NativeStreamSignalPayload) => void;
  isTheaterFullscreen: () => boolean;
  exitTheaterFullscreen: () => Promise<void>;
  clearTheaterControlsTimer: () => void;
  // Chat, Audio, Media & Settings hooks
  getRecentMessagesForPeer: (remotePeerId: string) => ChatMessage[];
  handleIncomingMessages: (
    msgList: readonly ChatMessage[],
    opts?: {
      silent?: boolean;
      skipRender?: boolean;
      fromPeerId?: string;
      verifiedThirdPartyIds?: ReadonlySet<string>;
    }
  ) => ChatMessage[];
  applyMessageDeleteLocally: (msgId: string, actorPeerId: string, opts?: { trustedAuthor?: boolean }) => void;
  applyReactionLocally: (msgId: string, emoji: string, actorPeerId: string, desiredActive?: boolean) => boolean;
  clearPendingDeleteTombstones: () => void;
  resetChatListPatcher: () => void;
  clearPendingImage: () => void;
  clearPendingFile: () => void;
  clearReply: () => void;
  flushPendingAutoMediaPreviews: (peerId: string) => void;
  clearAllMediaPreviewUrls: () => void;
  closeLightbox: () => void;
  clearDecodedAudioBufferCache: () => void;
  stopActiveAudioPlayback: () => void;
  cancelAudioRecording: () => void;
  stopMicTestSafe: () => void;
  // Soundboard P2P hooks
  handleSoundboardMessage?: (fromPeerId: string, msg: Record<string, unknown>) => boolean;
  onSoundboardPeerOffline?: (peerId: string) => void;
  onSoundboardPeerMuted?: (peerId: string) => void;
  onSoundboardRoomReset?: () => void;
  onCleanupRoomOverlays?: () => void;
  // Owner Room Permissions & Moderation hooks
  handleRoomModMessage?: (fromPeerId: string, msg: Record<string, unknown>) => boolean;
  onRoomModPeerConnected?: (peerId: string) => void;
  onRoomModPeerReapproved?: (peerId: string, issuedAt?: number) => void;
  onRoomModPeerOffline?: (peerId: string) => void;
  onRoomModOwnerChanged?: () => void;
  onRoomModReset?: () => void;
  onReleaseOwnerVoiceLocks?: () => void;
  onRemoteStreamStopped?: (peerId: string, kind: 'screen' | 'camera') => void;
  // Collaborative Workspace (Watch Party, Whiteboard, Shared Notepad) hooks
  handleCollabMessage?: (fromPeerId: string, msg: Record<string, unknown>) => boolean;
  handleRemoteWatchPartyStream?: (peerId: string, stream: MediaStream | null) => void;
  onWatchPartyStreamRequested?: (peerId: string) => void;
  onCollabRtcReady?: () => void;
  onCollabPeerConnected?: (peerId: string) => void;
  onCollabPeerOffline?: (peerId: string) => void;
  onCollabOwnerChanged?: () => void;
  onCollabReset?: () => void;
  // Render hooks
  renderAll: () => void;
  renderChannels: () => void;
  renderMembers: () => void;
  renderVoiceStage: () => void;
  renderNetworkStatus: () => void;
  renderChatMessages: (opts?: { stickBottom?: boolean; forceScroll?: boolean }) => void;
  renderTypingBar: () => void;
}

export function createRoomSessionController(deps: RoomSessionControllerDeps) {
  const {
    bridge,
    state,
    els,
    audio,
    toast,
    isDestroyed,
    getFileTransfer,
    getActiveCommunityTextChannels,
    getActiveCommunityVoiceChannels,
    syncAvatarPickers,
    showHubError,
    syncRtcVoiceMode,
    joinVoiceChannel,
    leaveVoiceChannel,
    stopLocalCamera,
    cancelPendingVoiceJoin,
    updateRemotePeerOutputGain,
    handleRemoteVoiceStream,
    handleRemoteScreenStream,
    handleRemoteCameraStream,
    cleanupRemotePeerMedia,
    hasNativeScreenCapture,
    isNativeBroadcastActive,
    syncNativeBroadcastPeers,
    onPeerRtcConnected,
    removeNativeBroadcastPeer,
    refreshBroadcastPeersOnNetworkChange,
    handleOutgoingNativeStreamSignal,
    isTheaterFullscreen,
    exitTheaterFullscreen,
    clearTheaterControlsTimer,
    getRecentMessagesForPeer,
    handleIncomingMessages,
    applyMessageDeleteLocally,
    applyReactionLocally,
    clearPendingDeleteTombstones,
    resetChatListPatcher,
    clearPendingImage,
    clearPendingFile,
    clearReply,
    flushPendingAutoMediaPreviews,
    clearAllMediaPreviewUrls,
    closeLightbox,
    clearDecodedAudioBufferCache,
    stopActiveAudioPlayback,
    cancelAudioRecording,
    stopMicTestSafe,
    handleSoundboardMessage,
    onSoundboardPeerOffline,
    onSoundboardRoomReset,
    handleRoomModMessage,
    onRoomModPeerConnected,
    onRoomModPeerOffline,
    onRoomModOwnerChanged,
    onRoomModReset,
    onReleaseOwnerVoiceLocks,
    onRemoteStreamStopped,
    handleCollabMessage,
    handleRemoteWatchPartyStream,
    onWatchPartyStreamRequested,
    onCollabRtcReady,
    onCollabPeerConnected,
    onCollabPeerOffline,
    onCollabOwnerChanged,
    onCollabReset,
    renderAll,
    renderChannels,
    renderMembers,
    renderVoiceStage,
    renderNetworkStatus,
    renderChatMessages,
    renderTypingBar,
  } = deps;

  let rtc: RTCMesh | null = null;
  let roomRevision = 0;
  let roomRendezvous: RoomRendezvousMesh | null = null;
  let activeRoomAuth: ActiveRoomAuthSession | null = null;
  let roomLobbyHost: RoomLobbyHost | null = null;
  let roomKnockClient: RoomKnockClient | null = null;
  let connectingGuestRoom: string | null = null;
  // Also invalidates delayed callbacks after the client itself has been stopped.
  let knockRevision = 0;

  // Native Rust libp2p mDNS LAN-primary encrypted rendezvous transport (Desktop .exe)
  // Allows room creation, probe, waiting-room knock, owner approval, grants & failover 100% offline on LAN.
  const localRendezvousTopicListeners = new Map<string, Set<(payload: Uint8Array) => void>>();
  const localRendezvousPeerConnListeners = new Set<() => void>();
  let lastNetworkConnectedPeers = 0;
  let lastOnlineRecoveryAt = 0;

  const localRendezvousTransport: LocalRendezvousTransport | undefined =
    typeof bridge.subscribeRendezvousTopic === 'function' &&
    typeof bridge.unsubscribeRendezvousTopic === 'function' &&
    typeof bridge.publishRendezvousPacket === 'function'
      ? {
          subscribe(topic: string, onPacket: (payload: Uint8Array) => void): () => void {
            let set = localRendezvousTopicListeners.get(topic);
            const isFirst = !set || set.size === 0;
            if (!set) {
              set = new Set();
              localRendezvousTopicListeners.set(topic, set);
            }
            set.add(onPacket);
            if (isFirst) {
              void bridge.subscribeRendezvousTopic!(topic).catch(() => {});
            }
            let unsubscribed = false;
            return () => {
              if (unsubscribed) return;
              unsubscribed = true;
              const cur = localRendezvousTopicListeners.get(topic);
              if (!cur) return;
              cur.delete(onPacket);
              if (cur.size === 0) {
                localRendezvousTopicListeners.delete(topic);
                void bridge.unsubscribeRendezvousTopic!(topic).catch(() => {});
              }
            };
          },
          async publish(topic: string, payload: Uint8Array): Promise<number> {
            try {
              return await bridge.publishRendezvousPacket!(topic, bytesToBase64(payload));
            } catch {
              return 0;
            }
          },
          onPeerConnected(handler: () => void): () => void {
            localRendezvousPeerConnListeners.add(handler);
            return () => {
              localRendezvousPeerConnListeners.delete(handler);
            };
          },
        }
      : undefined;

  let waitingOwnerWatchTimer: ReturnType<typeof setInterval> | null = null;
  let roomApprovalUi: RoomApprovalUiController | null = null;
  let pendingKnockContext: { password: string; roomMeta: RoomProbeMetadata } | null = null;
  let rtcSignalOutSeq = 0;
  const seenRtcSignalIds = new Set<string>();
  const roomPeerReachability = new RoomPeerReachability();
  const dialedMultiaddrs = new Set<string>();
  let deferRtcReconcile = false;
  let lastSyncedBridgeName = '';
  let profileRevision = 0;

  function bumpStateSeq(): void {
    state.profile.stateSeq = (state.profile.stateSeq || 0) + 1;
  }

  function recordSignalingError(msg: string): void {
    const clean = msg.trim();
    if (!clean) return;
    state.signalingErrors.push(`${formatTime(Date.now())} · ${clean}`);
    if (state.signalingErrors.length > 8) {
      state.signalingErrors.splice(0, state.signalingErrors.length - 8);
    }
  }

  async function syncVoiceStateToBridge(): Promise<void> {
    const revision = roomRevision;
    // Push P2P state immediately so peers receive `screenSharing: true` / `cameraOn: true`
    // in ~1 ms alongside WebRTC negotiation instead of waiting on bridge persistence.
    const seqBeforeBridge = Number(state.profile.stateSeq) || 0;
    rtc?.broadcastState();
    try {
      const voicePayload = {
        communityId: state.activeCommunityId,
        voiceChannel: state.profile.voiceChannel,
        muted: state.profile.muted,
        deafened: state.profile.deafened,
        screenSharing: state.profile.screenSharing,
        cameraOn: Boolean(state.profile.cameraOn),
        micAvailable: state.profile.micAvailable,
      };
      const updated = await bridge.updateVoiceState(voicePayload);
      if (revision !== roomRevision || isDestroyed()) return;
      const returnedSeq = Number(updated?.stateSeq) || 0;
      if (Number.isFinite(returnedSeq)) state.profile.stateSeq = Math.max(state.profile.stateSeq || 0, returnedSeq);
    } catch {
      // non-fatal
    }
    if (revision !== roomRevision || isDestroyed()) return;
    if ((Number(state.profile.stateSeq) || 0) > seqBeforeBridge) {
      rtc?.broadcastState();
    }
    void roomRendezvous?.broadcastPresence();
  }

  async function broadcastProfileUpdate(): Promise<void> {
    const request = ++profileRevision;
    const peerId = state.peerId;
    const isCurrent = () => !isDestroyed() && request === profileRevision && peerId === state.peerId;
    bumpStateSeq();
    const targetName = state.profile.name;
    try {
      const updated = await bridge.updateProfile({
        name: targetName,
        color: state.profile.color,
        avatar: state.profile.avatar,
      });
      if (!isCurrent()) return;
      const persistedName =
        typeof updated?.name === 'string' && updated.name.trim()
          ? updated.name.trim().slice(0, MAX_NAME_LEN)
          : targetName;
      lastSyncedBridgeName = persistedName;
    } catch {
      // ignore — keep lastSyncedBridgeName unchanged so next submit retries sync
    }
    if (!isCurrent()) return;
    void roomRendezvous?.broadcastPresence();
    rtc?.broadcastState();
    syncAvatarPickers();
    renderVoiceStage();
    renderMembers();
    if (state.messages.size > 0) {
      renderChatMessages({ stickBottom: false });
    }
  }

  function getActiveRoomPeers(): PeerPresence[] {
    if (!state.activeCommunityId) return [];
    const list: PeerPresence[] = [];
    for (const p of state.peers.values()) {
      if (p.online && p.communityId === state.activeCommunityId) {
        list.push(p);
      }
    }
    return list;
  }

  function reconcileActiveRoomPeers(): void {
    if (deferRtcReconcile) return;
    if (!state.activeCommunityId) {
      if (rtc && rtc.peers.size > 0) rtc.reconcilePeers([]);
      return;
    }
    rtc?.reconcilePeers(getActiveRoomPeers());
  }

  function teardownAllRtcPeers(): void {
    roomPeerReachability.clear();
    if (!rtc) return;
    for (const pid of Array.from(rtc.peers.keys())) {
      rtc.sendToPeerById(pid, { type: 'bye' });
      rtc.removePeer(pid);
      cleanupRemotePeerMedia(pid);
    }
    state.peerPings.clear();
    state.speakingPeers.clear();
  }

  function handleIncomingRtcSignal(
    fromPeerId: string,
    communityId: string | null,
    data: Record<string, unknown>
  ): void {
    if (!state.activeCommunityId || !rtc) return;
    if (communityId && communityId !== state.activeCommunityId) return;
    if (activeRoomAuth && !(roomRendezvous?.isPeerAdmitted(fromPeerId) ?? false)) {
      // Never poison seenRtcSignalIds with an early unverified bridge packet before
      // roomRendezvous verifies the peer's RoomAdmissionGrant!
      return;
    }
    const sigId = typeof data._sid === 'string' ? `${fromPeerId}:${data._sid}` : null;
    if (sigId) {
      if (seenRtcSignalIds.has(sigId)) return;
      seenRtcSignalIds.add(sigId);
      if (seenRtcSignalIds.size > 2400) {
        const oldest = seenRtcSignalIds.values().next().value;
        if (oldest) seenRtcSignalIds.delete(oldest);
      }
    }
    void rtc.handleSignal(fromPeerId, data, state.peers.get(fromPeerId));
  }

  function syncRtcAdmissionGate(): void {
    if (!rtc) return;
    if (activeRoomAuth) {
      rtc.setPeerAdmissionGate((pid) => roomRendezvous?.isPeerAdmitted(pid) ?? false);
    } else {
      rtc.setPeerAdmissionGate(null);
    }
  }

  function stopRoomLobbyHost(
    options?: { sendRoomClosed?: boolean; ownerHandoff?: WireOwnerHandoff | null }
  ): void {
    if (roomLobbyHost) {
      const oldHost = roomLobbyHost;
      roomLobbyHost = null;
      void oldHost.destroy(options);
    }
    roomApprovalUi?.setOwnerVisibility(false);
  }

  function stopRoomKnockClient(sendCancel = false): void {
    knockRevision++;
    pendingKnockContext = null;
    // Approval can have started a bridge join before the UI enters the room.
    // Cancel it now, before another request for the same room can start.
    if (connectingGuestRoom) {
      const cancelled = connectingGuestRoom;
      connectingGuestRoom = null;
      void bridge.leaveAndPurgeRoom?.(cancelled).catch(() => {});
    }
    if (waitingOwnerWatchTimer) {
      clearInterval(waitingOwnerWatchTimer);
      waitingOwnerWatchTimer = null;
    }
    if (roomKnockClient) {
      const oldClient = roomKnockClient;
      roomKnockClient = null;
      if (sendCancel) {
        void oldClient.cancel().finally(() => {
          void oldClient.destroy();
        });
      } else {
        void oldClient.destroy();
      }
    }
  }

  const peerGrantReissueCooldown = new Map<string, number>();

  function mirrorSignedAuthEnvelopeToPeers(
    envelope: RendezvousEnvelope,
    targetPeerId?: string
  ): void {
    if (!rtc || isDestroyed()) return;
    const payload = { type: 'room-auth-sync', envelope };
    if (targetPeerId) {
      rtc.sendToPeerById(targetPeerId, payload);
    } else {
      rtc.broadcast(payload);
    }
  }

  function buildMemberAdmittedEnvelope(grant: RoomAdmissionGrant): RendezvousEnvelope {
    return {
      mid: `dc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      from: state.peerId,
      kind: 'member-admitted',
      ts: Date.now(),
      communityId: state.activeCommunityId,
      ...(activeRoomAuth?.admissionGrant ? { admissionGrant: activeRoomAuth.admissionGrant } : {}),
      memberGrant: grant,
    };
  }

  function buildOwnerHandoffEnvelope(handoff: WireOwnerHandoff): RendezvousEnvelope {
    return {
      mid: `dc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      // Preserve the original cryptographic signerPeerId so receivers verify `handoff.signerPeerId === env.from`
      from: handoff.signerPeerId || state.peerId,
      kind: 'owner-handoff',
      ts: handoff.ts || Date.now(),
      communityId: state.activeCommunityId,
      ...(activeRoomAuth?.admissionGrant ? { admissionGrant: activeRoomAuth.admissionGrant } : {}),
      ownerHandoff: handoff,
    };
  }

  function startOwnerLobbyHost(session: ActiveRoomAuthSession): void {
    stopRoomLobbyHost({ sendRoomClosed: false });
    if (!session.isOwner || !state.peerId || !state.identity?.publicKeyHex) return;
    const host = new RoomLobbyHost({
      roomId: session.communityId,
      roomName: session.roomName,
      password: session.password,
      roomSessionId: session.roomSessionId,
      roomSessionKeyHex: session.roomSessionKeyHex,
      ownerPeerId: session.ownerPeerId,
      ownerPublicKeyHex: session.ownerPublicKeyHex,
      ownerName: state.profile.name || 'Proprietário',
      signRoomAuthPayload: (payload) => bridge.signRoomAuthPayload(payload),
      localTransport: localRendezvousTransport,
      onRequestsChanged: (requests) => {
        if (isDestroyed() || roomLobbyHost !== host) return;
        roomApprovalUi?.updatePendingRequests(requests);
      },
      onPeerApproved: (grant) => {
        if (isDestroyed() || roomLobbyHost !== host) return;
        // Clear any stale native broadcast state & remembered kick revocations for a re-approved peer
        deps.onRoomModPeerReapproved?.(grant.peerId, grant.issuedAt);
        removeNativeBroadcastPeer(grant.peerId);
        void roomRendezvous?.broadcastMemberAdmitted(grant);
        mirrorSignedAuthEnvelopeToPeers(buildMemberAdmittedEnvelope(grant));
        reconcileActiveRoomPeers();
      },
    });
    roomLobbyHost = host;
    roomApprovalUi?.setOwnerVisibility(true);
  }

  async function signMemberGrantAsOwner(
    roomId: string,
    roomSessionId: string,
    targetPeerId: string,
    targetPublicKeyHex: string
  ): Promise<RoomAdmissionGrant> {
    if (!state.peerId || !state.identity?.publicKeyHex) {
      throw new Error('Sua sessão ainda está inicializando. Tente novamente em instantes.');
    }
    const issuedAt = Date.now();
    const expiresAt = issuedAt + Math.min(12 * 60 * 60 * 1000, ROOM_ADMISSION_MAX_TTL_MS);
    const ownerPublicKeyHex = state.identity.publicKeyHex.toLowerCase();
    const unsigned = {
      version: 1 as const,
      roomId,
      roomSessionId,
      ownerPeerId: state.peerId,
      ownerPublicKeyHex,
      peerId: targetPeerId,
      peerPublicKeyHex: targetPublicKeyHex.toLowerCase(),
      issuedAt,
      expiresAt,
    };
    const canonical = buildRoomAdmissionGrantCanonical(unsigned);
    const signatureHex = await bridge.signRoomAuthPayload(canonical);
    return { ...unsigned, signatureHex };
  }

  async function signOwnerSelfGrant(
    roomId: string,
    roomSessionId: string
  ): Promise<RoomAdmissionGrant> {
    if (!state.peerId || !state.identity?.publicKeyHex) {
      throw new Error('Sua sessão ainda está inicializando. Tente novamente em instantes.');
    }
    return signMemberGrantAsOwner(roomId, roomSessionId, state.peerId, state.identity.publicKeyHex);
  }

  async function handleRoomOwnerChanged(
    rendezvous: RoomRendezvousMesh,
    ev: RoomOwnerChangedEvent
  ): Promise<void> {
    if (isDestroyed() || roomRendezvous !== rendezvous || !activeRoomAuth) return;

    const updatedAuth: ActiveRoomAuthSession = {
      ...activeRoomAuth,
      isOwner: ev.isLocalOwner,
      ownerPeerId: ev.newOwnerPeerId,
      ownerPublicKeyHex: ev.newOwnerPublicKeyHex.toLowerCase(),
    };
    activeRoomAuth = updatedAuth;

    const commIdx = state.communities.findIndex((c) => c.id === updatedAuth.communityId);
    if (commIdx >= 0) {
      const prevComm = state.communities[commIdx]!;
      state.communities[commIdx] = {
        ...prevComm,
        ownerPeerId: ev.newOwnerPeerId,
        ownerPublicKeyHex: ev.newOwnerPublicKeyHex.toLowerCase(),
        myRole: ev.isLocalOwner ? 'owner' : prevComm.myRole === 'owner' ? 'member' : prevComm.myRole,
      };
    }

    if (ev.isLocalOwner) {
      try {
        const selfGrant = await signOwnerSelfGrant(
          updatedAuth.communityId,
          updatedAuth.roomSessionId
        );
        if (isDestroyed() || roomRendezvous !== rendezvous || !activeRoomAuth) return;
        activeRoomAuth = { ...activeRoomAuth, admissionGrant: selfGrant };
        rendezvous.updateLocalAdmissionGrant(selfGrant);

        // Immediately host the password lobby on the SAME roomSessionId & roomSessionKeyHex
        // so returning or new guests verify our Ed25519 signature seamlessly!
        startOwnerLobbyHost(activeRoomAuth);

        // UPGRADE-01: Mirror signed owner-handoff over reliable P2P DataChannel so peers
        // whose MQTT QoS-0 packet dropped converge to the new Owner in <5ms.
        if (ev.handoffEnvelope) {
          mirrorSignedAuthEnvelopeToPeers(buildOwnerHandoffEnvelope(ev.handoffEnvelope));
        }

        // Re-issue fresh RoomAdmissionGrants signed by us (the new Owner) to every active
        // peer in the room so future joiners trust all existing peers cleanly.
        const activePeers = rendezvous.getActiveAdmittedPeers();
        const reissuedGrants: RoomAdmissionGrant[] = [];
        for (const member of activePeers) {
          if (member.peerId === state.peerId || !member.publicKeyHex) continue;
          try {
            const freshGrant = await signMemberGrantAsOwner(
              updatedAuth.communityId,
              updatedAuth.roomSessionId,
              member.peerId,
              member.publicKeyHex
            );
            if (isDestroyed() || roomRendezvous !== rendezvous) return;
            reissuedGrants.push(freshGrant);
            void rendezvous.broadcastMemberAdmitted(freshGrant);
            mirrorSignedAuthEnvelopeToPeers(buildMemberAdmittedEnvelope(freshGrant));
          } catch {
            // ignore individual signing error
          }
        }
        if (reissuedGrants.length > 0) {
          setTimeout(() => {
            if (isDestroyed() || roomRendezvous !== rendezvous) return;
            for (const g of reissuedGrants) {
              void rendezvous.broadcastMemberAdmitted(g);
              mirrorSignedAuthEnvelopeToPeers(buildMemberAdmittedEnvelope(g));
            }
          }, 1200);
        }
      } catch {
        // Fallback: still expose lobby host so room remains reachable
        if (!isDestroyed() && roomRendezvous === rendezvous && activeRoomAuth) {
          startOwnerLobbyHost(activeRoomAuth);
        }
      }
      toast('Você agora é o dono da sala (o proprietário anterior saiu).', 'ok', 4200);
      onRoomModOwnerChanged?.();
      onCollabOwnerChanged?.();
      renderAll();
    } else {
      stopRoomLobbyHost({ sendRoomClosed: false });
      toast(
        `${sanitizeSafeName(ev.newOwnerName, 'Um participante')} agora é o dono da sala.`,
        'info',
        3600
      );
      onRoomModOwnerChanged?.();
      onCollabOwnerChanged?.();
      renderAll();
    }
  }

  function stopRoomRendezvous(keepLobbyHost = false): void {
    if (!keepLobbyHost) {
      stopRoomLobbyHost();
    }
    if (roomRendezvous) {
      const old = roomRendezvous;
      roomRendezvous = null;
      void old.destroy();
    }
    rtc?.setPeerAdmissionGate(null);
    dialedMultiaddrs.clear();
  }

  function startRoomRendezvous(communityId: string, password: string, roomName?: string): void {
    const auth = activeRoomAuth && activeRoomAuth.communityId === communityId ? activeRoomAuth : null;
    const preserveExistingLobby = Boolean(
      auth?.isOwner && roomLobbyHost && roomLobbyHost.getRoomSessionId() === auth.roomSessionId
    );
    stopRoomRendezvous(preserveExistingLobby);
    if (!state.peerId || !password.trim()) return;
    if (!auth) {
      // Defense-in-depth: never open an unauthenticated password-room session without a verified grant
      stopRoomLobbyHost();
      return;
    }
    const rendezvous: RoomRendezvousMesh = new RoomRendezvousMesh({
      localPeerId: state.peerId,
      localPublicKeyHex: state.identity?.publicKeyHex,
      communityId,
      roomName: roomName || state.roomName || 'Sala por Senha',
      password,
      sessionKeyHex: auth.roomSessionKeyHex,
      roomSessionId: auth.roomSessionId,
      ownerPeerId: auth.ownerPeerId,
      ownerPublicKeyHex: auth.ownerPublicKeyHex,
      admissionGrant: auth.admissionGrant,
      localTransport: localRendezvousTransport,
      signRoomAuthPayload: (payload) => bridge.signRoomAuthPayload(payload),
      onPeerAdmitted: () => {
        if (!isDestroyed() && roomRendezvous === rendezvous) reconcileActiveRoomPeers();
      },
      onOwnerChanged: (ev) => {
        void handleRoomOwnerChanged(rendezvous, ev);
      },
      onLocalGrantUpdated: (grant) => {
        if (
          !isDestroyed() &&
          roomRendezvous === rendezvous &&
          activeRoomAuth &&
          activeRoomAuth.communityId === communityId &&
          activeRoomAuth.roomSessionId === grant.roomSessionId
        ) {
          activeRoomAuth = { ...activeRoomAuth, admissionGrant: grant };
        }
      },
      onPeerNeedsGrantReissue: (pid, peerPubHex) => {
        if (
          isDestroyed() ||
          roomRendezvous !== rendezvous ||
          !activeRoomAuth?.isOwner ||
          activeRoomAuth.communityId !== communityId
        ) {
          return;
        }
        const now = Date.now();
        if (now - (peerGrantReissueCooldown.get(pid) ?? 0) < 10_000) return;
        peerGrantReissueCooldown.set(pid, now);
        const sessionId = activeRoomAuth.roomSessionId;
        void signMemberGrantAsOwner(communityId, sessionId, pid, peerPubHex)
          .then((freshGrant) => {
            if (isDestroyed() || roomRendezvous !== rendezvous || !activeRoomAuth?.isOwner) return;
            void rendezvous.broadcastMemberAdmitted(freshGrant);
            mirrorSignedAuthEnvelopeToPeers(buildMemberAdmittedEnvelope(freshGrant));
          })
          .catch(() => {});
      },
      getLocalPresence: () => ({
        peerId: state.peerId,
        name: state.profile.name,
        color: state.profile.color,
        avatar: state.profile.avatar,
        communityId: state.activeCommunityId,
        voiceChannel: state.profile.voiceChannel,
        muted: state.profile.muted,
        deafened: state.profile.deafened,
        screenSharing: state.profile.screenSharing,
        cameraOn: Boolean(state.profile.cameraOn),
        micAvailable: state.profile.micAvailable,
        stateSeq: state.profile.stateSeq,
        listenAddrs: state.identity?.listenAddrs ?? [],
      }),
      onPeerPresence: (peer, addrs) => {
        if (roomRendezvous !== rendezvous) return;
        const existingPeer = state.peers.get(peer.peerId);
        const alreadyDirect = Boolean(
          existingPeer?.online && existingPeer.connectionType === 'direct'
        );
        handlePeerPresenceUpdated(peer, 'rendezvous');
        if (!alreadyDirect && addrs.length > 0) {
          const candidateAddrs =
            bridge.platform === 'desktop'
              ? addrs
              : bridge.platform === 'web'
                ? addrs
                    .filter((addr) => WEB_DIALABLE_MULTIADDR_RE.test(addr))
                    .sort((a, b) => {
                      const rank = (m: string): number =>
                        /\/webrtc(?:-direct)?(?:\/|$)/i.test(m)
                          ? 0
                          : /\/webtransport(?:\/|$)/i.test(m)
                            ? 1
                            : /\/wss(?:\/|$)/i.test(m)
                              ? 2
                              : /\/p2p-circuit(?:\/|$)/i.test(m)
                                ? 3
                                : 4;
                      return rank(a) - rank(b);
                    })
                : [];
          let dialedForPeer = 0;
          for (const addr of candidateAddrs) {
            if (dialedForPeer >= 2) break;
            if (!dialedMultiaddrs.has(addr)) {
              dialedMultiaddrs.add(addr);
              dialedForPeer += 1;
              void bridge.dialPeer(addr).catch(() => {});
            }
          }
        }
      },
      onPeerOffline: (pid, reason) => {
        if (roomRendezvous !== rendezvous) return;
        if (reason === 'bye') removeOfflinePeer(pid);
        else handlePeerOffline(pid, 'rendezvous');
      },
      onRtcSignal: (fromPeerId, cid, data) => {
        if (roomRendezvous === rendezvous) handleIncomingRtcSignal(fromPeerId, cid, data);
      },
    });
    roomRendezvous = rendezvous;
    syncRtcAdmissionGate();
    if (auth.isOwner && (!roomLobbyHost || roomLobbyHost.getRoomSessionId() !== auth.roomSessionId)) {
      startOwnerLobbyHost(auth);
    }
  }

  function refreshRtcLatencyHints(): void {
    (rtc as (RTCMesh & RTCMeshExtendedHooks) | null)?.refreshReceiverLatencyHints?.();
  }

  function initRtcMesh(): void {
    if (rtc) {
      rtc.destroy();
      rtc = null;
    }
    if (!state.peerId) return;

    rtc = new RTCMesh({
      localPeerId: state.peerId,
      signaling: {
        sendSignal: (toPeerId, data) => {
          const tagged: RtcSignalPayload = {
            ...(data as RtcSignalPayload),
            _sid: `${state.peerId.slice(-6)}_${++rtcSignalOutSeq}_${Date.now().toString(36)}`,
          };
          void bridge
            .sendRtcSignal({
              toPeerId,
              communityId: state.activeCommunityId,
              data: tagged,
            })
            .catch((err: unknown) => {
              const reason = err instanceof Error ? err.message : 'falha ao enviar sinal WebRTC';
              recordSignalingError(`Sinal para ${shortenPeerId(toPeerId)}: ${reason}`);
            });
          void roomRendezvous?.sendRtcSignal(toPeerId, tagged);
        },
        setP2PCount: () => renderNetworkStatus(),
      },
      getLocalProfile: () => ({ ...state.profile, peerId: state.peerId }),
      getRecentMessages: (remotePeerId) => getRecentMessagesForPeer(remotePeerId).slice(-30),
      onDataMessage: handleP2PDataMessage,
      onNativeStreamSignal: handleOutgoingNativeStreamSignal,
      onPeerStateChange: handlePeerStateChange,
      onRemoteVoiceStream: handleRemoteVoiceStream,
      onRemoteScreenStream: handleRemoteScreenStream,
      onRemoteCameraStream: handleRemoteCameraStream,
      onRemoteWatchPartyStream: (pid, stream) => handleRemoteWatchPartyStream?.(pid, stream),
      onWatchPartyStreamRequested: (pid) => onWatchPartyStreamRequested?.(pid),
      onPeerDataChannelOpen: (pid) => {
        if (isDestroyed() || !state.joined) return;
        flushPendingAutoMediaPreviews(pid);
        onRoomModPeerConnected?.(pid);
        onCollabPeerConnected?.(pid);
      },
      onPeerConnectionChange: handlePeerConnectionChange,
      onIceCandidateError: (pid, errorCode, url, errorText) => {
        const suffix = url ? ` (${url})` : '';
        recordSignalingError(
          `ICE ${errorCode} com ${shortenPeerId(pid)}${suffix}: ${errorText || 'falha no servidor STUN/TURN'}`
        );
      },
      onFileData: (pid, buf) => getFileTransfer().handleBinaryChunk(pid, buf),
      onFileChannelClose: (pid, reason) => {
        if (reason === 'peer-removed') getFileTransfer().handlePeerDisconnected(pid);
        else getFileTransfer().handleFileChannelClosed(pid);
      },
      customIceServers: loadSavedTurnConfig(),
      // Windows WebView2 reliably decodes VP8/VP9 in WebRTC whereas H.264 hardware/software
      // decode can silently stall at 0 frames on some Windows GPUs/drivers (Web → Desktop share).
      preferRoyaltyFreeVideo: bridge.platform === 'desktop',
    });
    syncRtcVoiceMode();
    rtc.setExternalRealtimeMediaActive(isNativeBroadcastActive());
    syncRtcAdmissionGate();
    if (state.localVoiceStream) rtc.setLocalVoiceStream(state.localVoiceStream);
    if (state.localScreenStream) {
      const streamForRtc = isNativeBroadcastActive()
        ? (() => {
            const audioTracks = state.localScreenStream.getAudioTracks();
            return audioTracks.length > 0 ? new MediaStream(audioTracks) : null;
          })()
        : state.localScreenStream;
      rtc.setLocalScreenStream(streamForRtc, state.selectedScreenPreset, {
        mobileSafe: isMobileDevice(),
        ...(hasNativeScreenCapture()
          ? { targetFps: state.desktopScreenFps, contentHint: state.desktopScreenContentHint }
          : {}),
      });
    }
    if (state.localCameraStream) rtc.setLocalCameraStream(state.localCameraStream);
    onCollabRtcReady?.();
  }

  // Only password rooms are user-visible; legacy community records stay in local storage but are hidden.
  function onlyRooms(list: readonly CommunitySummary[]): CommunitySummary[] {
    return list.filter((c) => c.isPasswordRoom === true);
  }

  function upsertCommunity(comm: CommunitySummary): void {
    if (!comm.isPasswordRoom) return;
    const idx = state.communities.findIndex((c) => c.id === comm.id);
    if (idx >= 0) {
      state.communities[idx] = comm;
    } else {
      state.communities.unshift(comm);
    }
  }

  async function selectCommunity(
    communityId: string,
    {
      autoJoinVoice = false,
      password = '',
      authSession = null,
    }: {
      autoJoinVoice?: boolean;
      password?: string;
      authSession?: ActiveRoomAuthSession | null;
    } = {}
  ): Promise<void> {
    const comm = state.communities.find((c) => c.id === communityId);
    if (!comm) return;

    const resolvedAuth =
      authSession && authSession.communityId === comm.id
        ? authSession
        : activeRoomAuth && activeRoomAuth.communityId === comm.id
          ? activeRoomAuth
          : null;

    if (password && !resolvedAuth) {
      // Zero-bypass guard: never enter a password room without a verified Owner or Guest RoomAdmissionGrant
      clearSessionRoom();
      return;
    }

    const changingCommunity = state.activeCommunityId !== comm.id ||
      resolvedAuth?.roomSessionId !== activeRoomAuth?.roomSessionId;
    const revision = ++roomRevision;
    deferRtcReconcile = false;
    if (changingCommunity && state.profile.voiceChannel) {
      leaveVoiceChannel({ silent: true });
    }
    if (changingCommunity) {
      if (state.joined) getFileTransfer().destroy();
      cancelPendingVoiceJoin();
      cancelAudioRecording();
      stopRoomRendezvous();
      stopRoomKnockClient(false);
      teardownAllRtcPeers();
      stopActiveAudioPlayback();
      onSoundboardRoomReset?.();
      onReleaseOwnerVoiceLocks?.();
      onRoomModReset?.();
      onCollabReset?.();
      state.messages.clear();
      state.deletedMsgIds.clear();
      state.unreadCounts.clear();
      clearPendingDeleteTombstones();
      state.chatAudioChunks.clear();
      state.dmPeerProfiles.clear();
      resetChatListPatcher();
      clearAllMediaPreviewUrls();
      clearDecodedAudioBufferCache();
      clearPendingImage();
      clearPendingFile();
      clearReply();
      state.typingPeers.clear();
      seenRtcSignalIds.clear();
    }

    activeRoomAuth = resolvedAuth;
    syncRtcAdmissionGate();
    state.activeCommunityId = comm.id;
    state.joined = true;
    state.roomName = comm.name;
    roomApprovalUi?.setWaitingState({ status: 'hidden' });
    clearSessionRoom();
    if (password && resolvedAuth) {
      state.roomPassword = password;
      // Start Owner's RoomLobbyHost IMMEDIATELY (before awaiting mic/getUserMedia in joinVoiceChannel)
      // so guests on LAN or WAN can verify the owner's Ed25519 signature right away without racing
      // against audio device initialization. Does NOT create any RTCPeerConnection.
      if (
        resolvedAuth.isOwner &&
        (!roomLobbyHost || roomLobbyHost.getRoomSessionId() !== resolvedAuth.roomSessionId)
      ) {
        startOwnerLobbyHost(resolvedAuth);
      }
    } else if (changingCommunity) {
      state.roomPassword = '';
      activeRoomAuth = null;
      stopRoomRendezvous();
    }

    const textChannels = getActiveCommunityTextChannels();
    const voiceChannels = getActiveCommunityVoiceChannels();
    const firstText = textChannels[0]?.id ?? DEFAULT_TEXT_CHANNEL_ID;
    const firstVoice = voiceChannels[0]?.id ?? DEFAULT_VOICE_CHANNEL_ID;

    if (changingCommunity || !textChannels.some((c) => c.id === state.activeTextChannel)) {
      state.activeTextChannel = firstText;
    }
    if (changingCommunity || !voiceChannels.some((c) => c.id === state.activeVoiceView)) {
      state.activeVoiceView = firstVoice;
    }
    state.activeDmPeerId = null;
    state.selectedMemberPeerId = null;
    state.watchingStreamPeerId = null;
    state.pendingWatchPeerId = null;
    state.theaterMinimized = false;
    state.chatWindowSize = INITIAL_CHAT_WINDOW;
    if (changingCommunity) {
      state.exhaustedOlderChannels.clear();
    }

    // When autoJoinVoice is enabled, acquire microphone & join voice BEFORE creating any
    // RTCPeerConnection or starting RoomRendezvous so WebView2 runs getUserMedia() first
    // (avoiding Chromium 0.0.0.0/:: ICE restriction) and the local voice track enters the
    // initial Offer without extra renegotiation.
    let voiceSyncedInJoin = false;
    if (autoJoinVoice) {
      const wasAlreadyInFirstVoice = state.profile.voiceChannel === firstVoice;
      deferRtcReconcile = true;
      try {
        await joinVoiceChannel(firstVoice);
      } finally {
        if (revision === roomRevision) deferRtcReconcile = false;
      }
      if (revision !== roomRevision || !state.joined || state.activeCommunityId !== comm.id || isDestroyed()) return;
      voiceSyncedInJoin = !wasAlreadyInFirstVoice;
    }

    // Start discovery as soon as the microphone is ready, even if storage is busy loading chat.
    if (password) {
      startRoomRendezvous(comm.id, password, comm.name);
    }

    // These reads are independent. A discovery failure must not hide local
    // messages, and a failed history read is not the end of the conversation.
    try {
      const historyChannel = state.activeTextChannel;
      const [peers, history] = await Promise.all([
        bridge.getPeers(comm.id).catch(() => []),
        readHistoryPage(
          bridge, { channelId: historyChannel, communityId: comm.id, limit: INITIAL_CHAT_WINDOW },
          state.deletedMsgIds, () => revision === roomRevision && !isDestroyed(),
          (page) => handleIncomingMessages(page, { silent: true }),
        ).catch(() => null),
      ]);
      if (revision !== roomRevision || !state.joined || state.activeCommunityId !== comm.id || isDestroyed()) return;
      for (const p of peers) {
        if (p.peerId === state.peerId) continue;
        const current = state.peers.get(p.peerId);
        if (p.online && p.communityId === comm.id) {
          roomPeerReachability.seen(p.peerId, 'bridge');
        }
        if (current?.communityId === comm.id && current.stateSeq >= p.stateSeq) continue;
        state.peers.set(p.peerId, p);
      }
      if (history) {
        if (history.length < INITIAL_CHAT_WINDOW) {
          state.exhaustedOlderChannels.add(historyChannel);
        } else {
          state.exhaustedOlderChannels.delete(historyChannel);
        }
        handleIncomingMessages(history, { silent: true });
      }
    } catch {
      // ignore offline/initial fetch error
    }

    if (revision !== roomRevision || isDestroyed()) return;
    reconcileActiveRoomPeers();

    if (!voiceSyncedInJoin) {
      void syncVoiceStateToBridge();
    }
    renderAll();
  }

  function disconnectFromActiveRoom(): void {
    roomRevision++;
    deferRtcReconcile = false;
    const leavingCommunityId = state.activeCommunityId ?? connectingGuestRoom;
    connectingGuestRoom = null;
    const oldRendezvous = roomRendezvous;
    const oldLobby = roomLobbyHost;
    const wasOwner = Boolean(activeRoomAuth?.isOwner);

    stopRoomKnockClient(true);
    roomRendezvous = null;
    roomLobbyHost = null;
    activeRoomAuth = null;
    rtc?.setPeerAdmissionGate(null);
    dialedMultiaddrs.clear();
    roomApprovalUi?.resetAll();

    // If the leaving user is the Owner and other peers remain in the room, gracefully hand off
    // ownership to the last joined active peer BEFORE tearing down the lobby & session so the
    // room stays 100% functional (and anyone — including the former owner — can rejoin!).
    // If nobody else remains, close the lobby cleanly (room ceases to exist).
    void closeRoomTransports(oldRendezvous, oldLobby, wasOwner);

    stopActiveAudioPlayback();
    onSoundboardRoomReset?.();
    onRoomModReset?.();
    onCollabReset?.();
    closeLightbox();
    deps.onCleanupRoomOverlays?.();
    if (isTheaterFullscreen()) {
      void exitTheaterFullscreen();
    }
    clearAllMediaPreviewUrls();
    clearDecodedAudioBufferCache();
    clearPendingDeleteTombstones();
    getFileTransfer().destroy();
    cancelPendingVoiceJoin();
    clearTheaterControlsTimer();
    cancelAudioRecording();
    stopMicTestSafe();
    clearPendingImage();
    clearPendingFile();
    clearReply();
    state.typingPeers.clear();
    state.chatAudioChunks.clear();
    state.unreadCounts.clear();
    state.deletedMsgIds.clear();
    state.messages.clear();
    state.communities = [];
    state.dmPeerProfiles.clear();
    state.peers.clear();
    state.peerPings.clear();
    state.speakingPeers.clear();
    peerGrantReissueCooldown.clear();
    roomPeerReachability.clear();
    resetChatListPatcher();
    seenRtcSignalIds.clear();
    clearSessionRoom();
    // Tear down RTCPeerConnections BEFORE releasing local mic/camera tracks so we never
    // trigger 3x redundant removeTrack/media-meta renegotiation bursts per peer (UI-10c),
    // and leave voice BEFORE releasing owner voice locks so a forced-muted mic never flashes
    // unmuted for even 1 frame (COMM-12b).
    teardownAllRtcPeers();
    if (state.profile.voiceChannel) {
      leaveVoiceChannel({ silent: true });
    }
    if (state.localCameraStream) {
      stopLocalCamera({ silent: true });
    }
    onReleaseOwnerVoiceLocks?.();
    state.remoteCameraStreams.clear();
    state.joined = false;
    state.activeCommunityId = null;
    state.roomName = 'RiDisc';
    state.roomPassword = '';
    state.activeDmPeerId = null;
    state.selectedMemberPeerId = null;
    state.watchingStreamPeerId = null;
    state.pendingWatchPeerId = null;
    state.theaterMinimized = false;
    state.chatWindowSize = INITIAL_CHAT_WINDOW;
    state.exhaustedOlderChannels.clear();
    // Ephemeral room guarantee: wipe 100% of local room/message/media storage on exit
    void bridge.leaveAndPurgeRoom?.(leavingCommunityId).catch(() => {});
    void syncVoiceStateToBridge();
    renderAll();
  }

  function handlePeerPresenceUpdated(peer: PeerPresence, source: DiscoverySource = 'bridge'): void {
    if (!peer || !peer.peerId || peer.peerId === state.peerId) return;
    if (peer.online && peer.communityId && peer.communityId === state.activeCommunityId) {
      roomPeerReachability.seen(peer.peerId, source);
    }
    const prev = state.peers.get(peer.peerId);
    const incomingSeq = Number(peer.stateSeq) || 0;
    const prevSeq = Number(prev?.stateSeq) || 0;

    let visualProfileChanged = false;
    // Never let a redacted global presence (`communityId: null`) overwrite
    // an active room-scoped presence, regardless of sequence number.
    const isRedactedGlobalOverwrite = Boolean(prev?.communityId) && !peer.communityId;
    // Always accept upgrading a peer from redacted global discovery to active
    // room membership, or recovering a peer that restarted after going offline.
    const isRoomUpgrade = !prev?.communityId && Boolean(peer.communityId);
    const isRestartRecovery = Boolean(prev && !prev.online && peer.online);
    if ((!prev || incomingSeq >= prevSeq || isRoomUpgrade || isRestartRecovery) && !isRedactedGlobalOverwrite) {
      if (isRestartRecovery) {
        // The peer previously went offline (e.g. abrupt crash/restart) and just came
        // back online. Tear down any zombie RTCPeerConnection + stale remote tracks +
        // stale native broadcast slot BEFORE reconcileActiveRoomPeers() so a fresh handshake starts cleanly.
        removeNativeBroadcastPeer(peer.peerId);
        rtc?.removePeer(peer.peerId);
        cleanupRemotePeerMedia(peer.peerId);
      }
      const isDuplicateSameSeq = Boolean(prev && incomingSeq === prevSeq && !isRoomUpgrade && !isRestartRecovery);
      const hasLiveRemoteScreen = state.remoteScreenStreams.has(peer.peerId);
      const hasLiveRemoteCamera = state.remoteCameraStreams.has(peer.peerId);
      const next: PeerPresence = {
        ...prev,
        ...peer,
        // Never allow a delayed duplicate same-stateSeq MQTT heartbeat from broker #2/#3
        // to downgrade an active live P2P screen/camera stream back to false.
        screenSharing:
          isDuplicateSameSeq && hasLiveRemoteScreen && !peer.screenSharing
            ? true
            : Boolean(peer.screenSharing),
        cameraOn:
          isDuplicateSameSeq && hasLiveRemoteCamera && peer.cameraOn === false
            ? true
            : peer.cameraOn,
        name: sanitizeSafeName(peer.name, prev?.name || 'Participante'),
        color: sanitizeSafeColor(peer.color, prev?.color),
        avatar: sanitizeSafeAvatar(peer.avatar),
        stateSeq: incomingSeq,
      };
      if (prev && (prev.avatar !== next.avatar || prev.color !== next.color || prev.name !== next.name)) {
        visualProfileChanged = true;
      }
      state.peers.set(peer.peerId, next);
      state.dmPeerProfiles.set(peer.peerId, {
        name: next.name,
        color: next.color,
        avatar: next.avatar,
      });
      if (!next.screenSharing && (!isDuplicateSameSeq || incomingSeq > prevSeq || isRestartRecovery)) {
        if (hasLiveRemoteScreen) {
          handleRemoteScreenStream(peer.peerId, null);
        } else if (prev?.screenSharing) {
          onRemoteStreamStopped?.(peer.peerId, 'screen');
        }
      }
      if (next.cameraOn === false && (!isDuplicateSameSeq || incomingSeq > prevSeq || isRestartRecovery)) {
        if (hasLiveRemoteCamera) {
          handleRemoteCameraStream(peer.peerId, null);
        } else if (prev?.cameraOn) {
          onRemoteStreamStopped?.(peer.peerId, 'camera');
        }
      }
      if (next.muted || next.deafened) {
        deps.onSoundboardPeerMuted?.(peer.peerId);
      }
      if (state.remoteAudioEls.has(peer.peerId)) {
        updateRemotePeerOutputGain(peer.peerId);
      }
      if (
        prev?.voiceChannel !== next.voiceChannel &&
        next.voiceChannel &&
        next.voiceChannel === state.profile.voiceChannel &&
        next.communityId === state.activeCommunityId
      ) {
        audio.play('join');
      }
    }

    reconcileActiveRoomPeers();
    if (isNativeBroadcastActive()) {
      syncNativeBroadcastPeers();
    }
    renderMembers();
    renderVoiceStage();
    renderNetworkStatus();
    if (visualProfileChanged && state.messages.size > 0) {
      renderChatMessages({ stickBottom: false });
    }
  }

  function handlePeerOffline(peerId: string, source: DiscoverySource = 'bridge'): void {
    const entry = rtc?.peers.get(peerId);
    const pcState = entry?.pc.connectionState;
    const rtcConnected =
      pcState !== 'failed' &&
      pcState !== 'closed' &&
      (pcState === 'connected' ||
        entry?.pc.iceConnectionState === 'connected' ||
        entry?.pc.iceConnectionState === 'completed' ||
        entry?.dc?.readyState === 'open');
    if (roomPeerReachability.lostSource(peerId, source, rtcConnected)) {
      removeOfflinePeer(peerId);
    }
  }

  function removeOfflinePeer(peerId: string): void {
    roomPeerReachability.forget(peerId);
    roomRendezvous?.notifyPeerDisconnected(peerId);
    if (state.pendingWatchPeerId === peerId) {
      state.pendingWatchPeerId = null;
    }
    removeNativeBroadcastPeer(peerId);
    onSoundboardPeerOffline?.(peerId);
    onRoomModPeerOffline?.(peerId);
    onCollabPeerOffline?.(peerId);
    state.peers.delete(peerId);
    state.peerPings.delete(peerId);
    state.speakingPeers.delete(peerId);
    rtc?.removePeer(peerId);
    cleanupRemotePeerMedia(peerId);
    renderMembers();
    renderVoiceStage();
    renderNetworkStatus();
  }

  function handlePeerStateChange(peerId: string, profile: RTCPeerProfile | null): void {
    let visualProfileChanged = false;
    if (!profile) {
      removeOfflinePeer(peerId);
    } else {
      const prev = state.peers.get(peerId);
      const next: PeerPresence = {
        peerId,
        name: sanitizeSafeName(profile.name, prev?.name || 'Participante'),
        color: sanitizeSafeColor(profile.color, prev?.color),
        avatar: sanitizeSafeAvatar(profile.avatar),
        communityId: prev?.communityId ?? state.activeCommunityId,
        voiceChannel: profile.voiceChannel,
        muted: profile.muted,
        deafened: profile.deafened,
        screenSharing: profile.screenSharing,
        cameraOn: profile.cameraOn !== undefined ? Boolean(profile.cameraOn) : prev?.cameraOn,
        micAvailable: profile.micAvailable,
        online: true,
        connectionType: prev?.connectionType ?? 'direct',
        rttMs: prev?.rttMs ?? null,
        stateSeq: profile.stateSeq,
        lastSeen: Date.now(),
      };
      if (prev && (prev.avatar !== next.avatar || prev.color !== next.color || prev.name !== next.name)) {
        visualProfileChanged = true;
      }
      state.peers.set(peerId, next);
      if (!profile.screenSharing) {
        if (state.remoteScreenStreams.has(peerId)) {
          handleRemoteScreenStream(peerId, null);
        } else if (prev?.screenSharing) {
          onRemoteStreamStopped?.(peerId, 'screen');
        }
      } else if (
        profile.screenSharing &&
        !state.remoteScreenStreams.has(peerId) &&
        !prev?.screenSharing
      ) {
        setTimeout(() => {
          if (
            isDestroyed() ||
            !state.joined ||
            state.remoteScreenStreams.has(peerId) ||
            !state.peers.get(peerId)?.screenSharing
          ) {
            return;
          }
          (rtc as (RTCMesh & RTCMeshExtendedHooks) | null)?.requestRemoteScreenStream?.(peerId);
        }, 400);
      }
      if (profile.cameraOn === false) {
        if (state.remoteCameraStreams.has(peerId)) {
          handleRemoteCameraStream(peerId, null);
        } else if (prev?.cameraOn) {
          onRemoteStreamStopped?.(peerId, 'camera');
        }
      }
      if (state.remoteAudioEls.has(peerId)) {
        updateRemotePeerOutputGain(peerId);
      }
      flushPendingAutoMediaPreviews(peerId);
      if (
        prev?.voiceChannel !== profile.voiceChannel &&
        profile.voiceChannel &&
        profile.voiceChannel === state.profile.voiceChannel
      ) {
        audio.play('join');
      }
    }
    if (isNativeBroadcastActive()) {
      syncNativeBroadcastPeers();
    }
    renderChannels();
    renderMembers();
    renderVoiceStage();
    if (visualProfileChanged && state.messages.size > 0) {
      renderChatMessages({ stickBottom: false });
    }
  }

  function handlePeerConnectionChange(peerId: string, connState: string, rttMs: number | null): void {
    if ((connState === 'closed' || connState === 'failed') && roomPeerReachability.reliesOnRtc(peerId)) {
      removeOfflinePeer(peerId);
      return;
    }
    const prev = state.peerPings.get(peerId);
    state.peerPings.set(peerId, { state: connState, rttMs });
    if (connState === 'connected') {
      flushPendingAutoMediaPreviews(peerId);
      onPeerRtcConnected(peerId);
      onRoomModPeerConnected?.(peerId);
      // Viewer-side instant recovery on join/rejoin: if this newly connected peer is already
      // streaming their screen and no remote screen video arrived within 350ms, request it actively.
      const connectedPeer = state.peers.get(peerId);
      if (connectedPeer?.screenSharing && !state.remoteScreenStreams.has(peerId)) {
        setTimeout(() => {
          if (
            isDestroyed() ||
            !state.joined ||
            state.remoteScreenStreams.has(peerId) ||
            !state.peers.get(peerId)?.screenSharing
          ) {
            return;
          }
          (rtc as (RTCMesh & RTCMeshExtendedHooks) | null)?.requestRemoteScreenStream?.(peerId);
        }, 350);
      }
    }
    renderNetworkStatus();
    // Only re-render members list when RTT/state affects a non-voice peer subtitle
    const peer = state.peers.get(peerId);
    if (peer && !peer.voiceChannel && (prev?.rttMs !== rttMs || prev?.state !== connState)) {
      renderMembers();
    }
  }

  function handleP2PDataMessage(fromPeerId: string, msg: Record<string, unknown>): void {
    if (!state.joined || isDestroyed() || !msg || typeof msg.type !== 'string') return;
    if (msg.type === 'room-auth-sync' && msg.envelope && typeof msg.envelope === 'object') {
      roomRendezvous?.ingestSignedAuthEnvelope(msg.envelope as RendezvousEnvelope);
      return;
    }
    const revision = roomRevision;
    if (getFileTransfer().handleControlMessage(fromPeerId, msg)) return;
    if (handleRoomModMessage?.(fromPeerId, msg)) return;
    if (handleCollabMessage?.(fromPeerId, msg)) return;
    if (handleSoundboardMessage?.(fromPeerId, msg)) return;

    if (msg.type === 'chat' && msg.message && typeof msg.message === 'object') {
      const chatMsg = msg.message as ChatMessage;
      // Prevent live author spoofing over WebRTC DataChannel
      if (chatMsg.peerId === fromPeerId) {
        if (state.typingPeers.delete(fromPeerId)) {
          renderTypingBar();
        }
        const accepted = handleIncomingMessages([chatMsg], { fromPeerId });
        for (const okMsg of accepted) {
          void bridge.persistIncomingMessage?.(okMsg).catch(() => {});
        }
      }
    } else if (
      msg.type === 'chat-chunk' &&
      typeof msg.msgId === 'string' &&
      typeof msg.chunk === 'string'
    ) {
      const parsed = acceptChatChunk(state.chatAudioChunks, fromPeerId, msg);
      const isHistoryChunk = msg.historySync === true;
      if (!parsed || (!isHistoryChunk && parsed.peerId !== fromPeerId)) return;
      const applyParsedChunk = (verifiedThirdPartyIds?: ReadonlySet<string>): void => {
        if (isDestroyed() || !state.joined || revision !== roomRevision) return;
        const accepted = handleIncomingMessages([parsed], {
          silent: isHistoryChunk, fromPeerId, verifiedThirdPartyIds,
        });
        for (const okMsg of accepted) {
          void bridge.persistIncomingMessage?.(okMsg).catch(() => {});
        }
      };
      if (isHistoryChunk && parsed.peerId !== fromPeerId && !parsed.deleted && !state.messages.has(parsed.id)) {
        const legacyCh = (parsed as unknown as { channel?: string }).channel;
        const chId = parsed.channelId || legacyCh || DEFAULT_TEXT_CHANNEL_ID;
        const isPrivate = Boolean(parsed.toPeerId) || isDmChannel(chId);
        if (isPrivate && parsed.toPeerId !== fromPeerId) return;
        void verifyChatMessageSignature(parsed)
          .then((valid) => {
            if (valid) applyParsedChunk(new Set([parsed.id]));
          })
          .catch(() => {});
      } else {
        applyParsedChunk();
      }
    } else if (msg.type === 'chat-delete' && typeof msg.msgId === 'string') {
      const targetMsg = state.messages.get(msg.msgId);
      applyMessageDeleteLocally(msg.msgId, fromPeerId);
      // An evicted message may still be on disk. The storage layer also checks authorship.
      if (!targetMsg || targetMsg.peerId === fromPeerId) {
        void bridge
          .persistIncomingDelete?.({ id: msg.msgId, deletedBy: fromPeerId, ts: Date.now() })
          .catch(() => {});
      }
    } else if (msg.type === 'history-sync' && Array.isArray(msg.messages)) {
      // Verification below is keyed by id. Only one payload may claim a given id.
      const ids = new Set<string>();
      const incomingList = (msg.messages as ChatMessage[]).slice(0, 200).filter((item) => {
        if (!item || typeof item.id !== 'string' || ids.has(item.id)) return false;
        ids.add(item.id);
        return true;
      });
      const applyHistorySync = (verifiedThirdPartyIds?: ReadonlySet<string>): void => {
        if (isDestroyed() || !state.joined || revision !== roomRevision) return;
        const accepted = handleIncomingMessages(incomingList, {
          silent: true,
          fromPeerId,
          verifiedThirdPartyIds,
        });
        if (bridge.persistIncomingMessage) {
          for (const histMsg of accepted) {
            if (!histMsg.deleted) {
              void bridge.persistIncomingMessage(histMsg).catch(() => {});
            }
          }
        }
      };

      const thirdPartyCandidates = incomingList.filter((item) => {
        if (!item || typeof item.id !== 'string' || !item.id || item.deleted) return false;
        if (typeof item.peerId !== 'string' || !item.peerId || item.peerId === fromPeerId) return false;
        if (state.messages.has(item.id)) return false;
        const legacyCh = (item as unknown as { channel?: string }).channel;
        const chId = item.channelId || legacyCh || DEFAULT_TEXT_CHANNEL_ID;
        const isPrivate = Boolean(item.toPeerId) || isDmChannel(chId);
        if (isPrivate && item.toPeerId !== fromPeerId) return false;
        return true;
      });

      if (thirdPartyCandidates.length > 0) {
        void (async () => {
          const verifiedIds = new Set<string>();
          for (const candidate of thirdPartyCandidates) {
            if (revision !== roomRevision || isDestroyed()) return;
            if (await verifyChatMessageSignature(candidate)) {
              verifiedIds.add(candidate.id);
            }
          }
          applyHistorySync(verifiedIds);
        })().catch(() => {});
      } else {
        applyHistorySync();
      }
    } else if (
      msg.type === 'react' &&
      typeof msg.msgId === 'string' &&
      typeof msg.emoji === 'string' &&
      isValidReactionEmoji(msg.emoji)
    ) {
      const activeOverride = typeof msg.active === 'boolean' ? msg.active : undefined;
      const target = state.messages.get(msg.msgId);
      if (!target || (target.toPeerId && target.peerId !== fromPeerId && target.toPeerId !== fromPeerId)) return;
      applyReactionLocally(msg.msgId, msg.emoji.trim(), fromPeerId, activeOverride);
      const updated = state.messages.get(msg.msgId);
      if (updated) {
        void bridge
          .persistIncomingReaction?.({
            id: updated.id,
            reactions: { ...updated.reactions },
            ts: updated.updatedAt ?? Date.now(),
          })
          .catch(() => {});
      }
    } else if (msg.type === 'typing' && typeof msg.channel === 'string') {
      if (msg.typing === false) {
        if (state.typingPeers.get(fromPeerId)?.channel === msg.channel) state.typingPeers.delete(fromPeerId);
      } else {
        const peer = state.peers.get(fromPeerId);
        state.typingPeers.set(fromPeerId, {
          name: typeof msg.name === 'string' ? msg.name : peer?.name || 'Alguém',
          channel: msg.channel,
          expiresAt: Date.now() + 2200,
        });
      }
      renderTypingBar();
    }
  }

  function initRoomApprovalUi(): void {
    roomApprovalUi = createRoomApprovalUiController({
      onApprovePeer: async (peerId) => {
        const lobby = roomLobbyHost;
        if (!lobby) return;
        const pending = lobby.getPendingRequests().find((r) => r.peerId === peerId);
        const grant = await lobby.approveRequest(peerId);
        if (isDestroyed() || lobby !== roomLobbyHost) return;
        if (grant) {
          toast(
            `${sanitizeSafeName(pending?.name, 'Visitante')} foi aprovado e entrou na sala.`,
            'ok'
          );
        }
      },
      onRejectPeer: async (peerId) => {
        const lobby = roomLobbyHost;
        if (!lobby) return;
        const pending = lobby.getPendingRequests().find((r) => r.peerId === peerId);
        await lobby.rejectRequest(
          peerId,
          'O proprietário recusou sua solicitação de entrada.'
        );
        if (isDestroyed() || lobby !== roomLobbyHost) return;
        toast(`Solicitação de ${sanitizeSafeName(pending?.name, 'Visitante')} recusada.`, 'info');
      },
      onCancelWaiting: async () => {
        stopRoomKnockClient(true);
        roomApprovalUi?.setWaitingState({ status: 'hidden' });
        renderAll();
        toast('Solicitação de entrada cancelada.', 'info');
      },
      onBackFromWaiting: () => {
        stopRoomKnockClient(false);
        roomApprovalUi?.setWaitingState({ status: 'hidden' });
        renderAll();
        els.hubRoomPassword.focus();
      },
      onNewRequestAlert: (req) => {
        audio.playNotify();
        toast(
          `${sanitizeSafeName(req.name, 'Visitante')} pediu para entrar na sala.`,
          'info',
          4500
        );
      },
    });
  }

  async function locateActiveRoomByPassword(
    password: string,
    timeoutMs = 4500
  ): Promise<{
    found: boolean;
    roomName: string | null;
    roomMeta: RoomProbeMetadata | null;
    requiresApproval: boolean;
  }> {
    // LAN-first + WAN-parallel probe:
    // 1. On Desktop, `localRendezvousTransport` probes connected mDNS/libp2p LAN peers at t=0ms
    //    and resolves in ~5-20ms as soon as the Owner's Ed25519-signed `roomMeta` arrives,
    //    never waiting on external WAN broker timeouts (works 100% offline on LAN!).
    // 2. When no `localRendezvousTransport` exists (Web), also run legacy bridge probe in parallel.
    const lanFallbackPromise = localRendezvousTransport
      ? null
      : bridge.probeRoomByPassword(password, Math.min(2200, timeoutMs)).catch(() => false);
    const wanRes = await probeRendezvousRoom(password, state.peerId, {
      timeoutMs,
      localTransport: localRendezvousTransport,
    }).catch(() => ({
      found: false,
      roomName: null,
      hostPeerId: null,
      requiresApproval: true,
      roomMeta: null,
    }));

    if (wanRes.found && wanRes.roomMeta) {
      return {
        found: true,
        roomName: wanRes.roomName,
        roomMeta: wanRes.roomMeta,
        requiresApproval: wanRes.requiresApproval ?? true,
      };
    }

    const lanFound = lanFallbackPromise
      ? await lanFallbackPromise
      : await bridge.probeRoomByPassword(password, 350).catch(() => false);
    if (lanFound || wanRes.found) {
      // Active room confirmed on LAN or unsigned fallback: give the Owner's RoomLobbyHost
      // up to 2 dedicated follow-up probes to return its Ed25519-signed `roomMeta`,
      // returning immediately as soon as verified metadata arrives.
      let latestRoomName = wanRes.roomName;
      for (let retryAttempt = 0; retryAttempt < 2; retryAttempt += 1) {
        const retryRes = await probeRendezvousRoom(password, state.peerId, {
          timeoutMs: 2500,
          localTransport: localRendezvousTransport,
        }).catch(() => ({
          found: false,
          roomName: null,
          hostPeerId: null,
          requiresApproval: true,
          roomMeta: null,
        }));
        if (retryRes.roomName) latestRoomName = retryRes.roomName;
        if (retryRes.found && retryRes.roomMeta) {
          return {
            found: true,
            roomName: retryRes.roomName,
            roomMeta: retryRes.roomMeta,
            requiresApproval: retryRes.requiresApproval ?? true,
          };
        }
      }
      return {
        found: true,
        roomName: latestRoomName,
        roomMeta: null,
        requiresApproval: true,
      };
    }

    return { found: false, roomName: null, roomMeta: null, requiresApproval: true };
  }

  function enterWaitingRoom(password: string, roomMeta: RoomProbeMetadata): void {
    if (!state.peerId || !state.identity?.publicKeyHex) {
      showHubError('Sua sessão ainda está inicializando. Tente novamente em instantes.');
      return;
    }
    stopRoomKnockClient(false);
    pendingKnockContext = { password, roomMeta };
    roomApprovalUi?.setWaitingState({
      status: 'pending',
      roomName: roomMeta.roomName || 'Sala Privada',
      ownerName: roomMeta.ownerName || 'Proprietário',
      selfName: state.profile.name,
      selfColor: state.profile.color,
      selfAvatar: state.profile.avatar,
    });
    renderVoiceStage();

    const client = new RoomKnockClient({
      password,
      roomMeta,
      localPeerId: state.peerId,
      localPublicKeyHex: state.identity.publicKeyHex,
      localName: state.profile.name,
      localColor: state.profile.color,
      localAvatar: state.profile.avatar,
      signRoomAuthPayload: (payload) => bridge.signRoomAuthPayload(payload),
      localTransport: localRendezvousTransport,
      onApproved: (approvedRes: RoomKnockApprovedResult) => {
        void (async () => {
          if (isDestroyed() || roomKnockClient !== client || !pendingKnockContext) return;
          const context = pendingKnockContext;
          const validGrant = await verifyRoomAdmissionGrant(approvedRes.grant, {
            roomId: approvedRes.roomMeta.roomId,
            roomSessionId: approvedRes.roomMeta.roomSessionId,
            ownerPeerId: approvedRes.roomMeta.ownerPeerId,
            ownerPublicKeyHex: approvedRes.roomMeta.ownerPublicKeyHex,
            peerId: state.peerId,
          }).catch(() => false);
          if (isDestroyed() || roomKnockClient !== client || context !== pendingKnockContext) return;
          if (!validGrant) {
            stopRoomKnockClient(false);
            roomApprovalUi?.setWaitingState({
              status: 'rejected',
              roomName: roomMeta.roomName,
              ownerName: roomMeta.ownerName,
              statusText: 'Credencial de aprovação inválida.',
              statusSub: 'A verificação criptográfica da aprovação falhou. Solicite entrada novamente.',
            });
            renderVoiceStage();
            return;
          }

          roomApprovalUi?.setWaitingState({
            status: 'approved',
            roomName: approvedRes.roomMeta.roomName,
            ownerName: approvedRes.roomMeta.ownerName,
            statusText: 'Acesso aprovado pelo criador!',
            statusSub: 'Conectando à sala com segurança...',
          });
          stopRoomKnockClient(false);
          const joining = knockRevision;
          connectingGuestRoom = approvedRes.roomMeta.roomId;

          try {
            const comm = await bridge.joinCommunityByPassword(
              password,
              approvedRes.roomMeta.roomName,
              {
                isOwner: false,
                ownerPeerId: approvedRes.roomMeta.ownerPeerId,
                ownerPublicKeyHex: approvedRes.roomMeta.ownerPublicKeyHex,
              }
            );
            if (isDestroyed() || joining !== knockRevision || state.joined) return;
            connectingGuestRoom = null;
            upsertCommunity(comm);
            els.hubRoomPassword.value = '';
            const authSession: ActiveRoomAuthSession = {
              communityId: comm.id,
              password,
              roomName: comm.name,
              isOwner: false,
              roomSessionId: approvedRes.roomMeta.roomSessionId,
              roomSessionKeyHex: approvedRes.roomSessionKeyHex,
              ownerPeerId: approvedRes.roomMeta.ownerPeerId,
              ownerPublicKeyHex: approvedRes.roomMeta.ownerPublicKeyHex,
              admissionGrant: approvedRes.grant,
            };
            await selectCommunity(comm.id, { autoJoinVoice: true, password, authSession });
            if (isDestroyed() || !state.joined || state.activeCommunityId !== comm.id ||
              activeRoomAuth?.roomSessionId !== authSession.roomSessionId) return;
            toast(`Acesso aprovado! Conectado à "${comm.name}".`, 'ok');
          } catch (err) {
            if (isDestroyed() || joining !== knockRevision || state.joined) return;
            connectingGuestRoom = null;
            roomApprovalUi?.setWaitingState({ status: 'hidden' });
            renderAll();
            showHubError(err instanceof Error ? err.message : 'Não foi possível entrar na sala.');
          }
        })();
      },
      onRejected: (reason) => {
        if (isDestroyed() || roomKnockClient !== client) return;
        stopRoomKnockClient(false);
        const isCooldown = reason === 'cooldown';
        roomApprovalUi?.setWaitingState({
          status: 'rejected',
          roomName: roomMeta.roomName,
          ownerName: roomMeta.ownerName,
          statusText: isCooldown
            ? 'Aguarde antes de tentar novamente.'
            : 'Acesso recusado pelo criador da sala.',
          statusSub: isCooldown
            ? 'Sua solicitação anterior foi recusada recentemente. Aguarde alguns segundos antes de solicitar acesso novamente.'
            : reason || 'O acesso à sala somente é concedido após aprovação explícita do proprietário.',
        });
        renderVoiceStage();
      },
      onOwnerChanged: (nextMeta) => {
        if (isDestroyed() || roomKnockClient !== client) return;
        pendingKnockContext = { password, roomMeta: nextMeta };
        roomApprovalUi?.setWaitingState({
          status: 'pending',
          roomName: nextMeta.roomName || 'Sala Privada',
          ownerName: nextMeta.ownerName || 'Proprietário',
          selfName: state.profile.name,
          selfColor: state.profile.color,
          selfAvatar: state.profile.avatar,
        });
        renderVoiceStage();
      },
      onRoomClosed: () => {
        if (isDestroyed() || roomKnockClient !== client) return;
        const prevOwnerId = pendingKnockContext?.roomMeta.ownerPeerId ?? roomMeta.ownerPeerId;
        stopRoomKnockClient(false);
        const closed = knockRevision;
        // Before declaring the room closed, check whether another member just took over as Owner
        void (async () => {
          await new Promise<void>((r) => setTimeout(r, 500));
          if (isDestroyed() || state.joined || closed !== knockRevision) return;
          const reprobe = await probeRendezvousRoom(password, state.peerId, {
            timeoutMs: 2400,
            localTransport: localRendezvousTransport,
          }).catch(() => ({
            found: false,
            roomName: null,
            hostPeerId: null,
            requiresApproval: true,
            roomMeta: null,
          }));
          if (isDestroyed() || state.joined || closed !== knockRevision) return;
          if (
            reprobe.found &&
            reprobe.roomMeta &&
            reprobe.roomMeta.ownerPeerId !== prevOwnerId
          ) {
            enterWaitingRoom(password, reprobe.roomMeta);
            return;
          }
          roomApprovalUi?.setWaitingState({
            status: 'closed',
            roomName: roomMeta.roomName,
            ownerName: roomMeta.ownerName,
            statusText: 'A sala foi encerrada pelo criador.',
            statusSub: 'Todos saíram da sala ou o criador encerrou antes de aprovar sua entrada.',
          });
          renderVoiceStage();
        })();
      },
    });
    roomKnockClient = client;

    // Crash-failover watcher for waiting guests: if the original owner crashed silently
    // and the last active member took over, detect the new signed owner and re-knock automatically!
    waitingOwnerWatchTimer = setInterval(() => {
      if (isDestroyed() || roomKnockClient !== client || !pendingKnockContext) {
        if (waitingOwnerWatchTimer) {
          clearInterval(waitingOwnerWatchTimer);
          waitingOwnerWatchTimer = null;
        }
        return;
      }
      const context = pendingKnockContext;
      const currentOwner = context.roomMeta.ownerPeerId;
      void probeRendezvousRoom(password, state.peerId, {
        timeoutMs: 2000,
        localTransport: localRendezvousTransport,
      })
        .then((res) => {
          if (
            !isDestroyed() &&
            roomKnockClient === client &&
            context === pendingKnockContext &&
            res.found &&
            res.roomMeta &&
            res.roomMeta.ownerPeerId !== currentOwner
          ) {
            enterWaitingRoom(password, res.roomMeta);
          }
        })
        .catch(() => {});
    }, 10_000);
  }

  function handleRendezvousPacketEvent(ev: { fromPeerId: string; topic: string; payloadB64: string }): void {
    if (ev.fromPeerId === state.peerId) return;
    const listeners = localRendezvousTopicListeners.get(ev.topic);
    if (!listeners || listeners.size === 0) return;
    const raw = base64ToBytes(ev.payloadB64);
    if (!raw || raw.byteLength === 0) return;
    for (const fn of listeners) {
      try {
        fn(raw);
      } catch {
        // isolate individual listener errors
      }
    }
  }

  function handleNetworkStatusEvent(ev: {
    status: 'online' | 'reconnecting' | 'offline' | 'network-changed';
    connectedPeers: number;
    natStatus: 'public' | 'private' | 'unknown';
  }): void {
    const prevConnected = lastNetworkConnectedPeers;
    lastNetworkConnectedPeers = ev.connectedPeers;
    state.netStatus = {
      status: ev.status === 'network-changed' ? 'online' : ev.status,
      connectedPeers: ev.connectedPeers,
      natStatus: ev.natStatus,
    };
    renderNetworkStatus();
    if (ev.status === 'network-changed') {
      const now = Date.now();
      if (now - lastOnlineRecoveryAt >= 1000) {
        lastOnlineRecoveryAt = now;
        dialedMultiaddrs.clear();
        // COMM-02: Force-reset stale TCP/WS broker sockets BEFORE triggering WebRTC ICE
        // restarts so the new ICE-restart Offers actually travel over fresh live sockets!
        roomRendezvous?.reconnectNow({ forceReset: true });
        roomLobbyHost?.reconnectNow({ forceReset: true });
        roomKnockClient?.reconnectNow({ forceReset: true });
        (rtc as (RTCMesh & RTCMeshExtendedHooks) | null)?.triggerOnlineRecovery?.({
          forceIceRestartAll: true,
        });
        void roomRendezvous?.broadcastPresence();
        refreshBroadcastPeersOnNetworkChange();
        if (state.joined) {
          toast('Rede alterada — reconectando P2P automaticamente...', 'info', 2800);
        }
      }
      return;
    }
    if (ev.connectedPeers > prevConnected && localRendezvousPeerConnListeners.size > 0) {
      for (const fn of localRendezvousPeerConnListeners) {
        try {
          fn();
        } catch {
          // ignore listener errors
        }
      }
    }
  }

  function reconnectAllRoomTransports(): void {
    roomRendezvous?.reconnectNow();
    roomLobbyHost?.reconnectNow();
    roomKnockClient?.reconnectNow();
  }

  function broadcastPresenceNow(): void {
    void roomRendezvous?.broadcastPresence();
  }

  async function closeRoomTransports(
    mesh: RoomRendezvousMesh | null, lobby: RoomLobbyHost | null, owner: boolean,
  ): Promise<void> {
    if (owner && mesh) {
      const handoff = await mesh.handoffOwnershipBeforeLeaving().catch(() => null);
      await lobby?.destroy(handoff?.handoffEnvelope
        ? { sendRoomClosed: false, ownerHandoff: handoff.handoffEnvelope }
        : { sendRoomClosed: true }).catch(() => {});
    } else {
      await lobby?.destroy().catch(() => {});
    }
    await mesh?.destroy().catch(() => {});
  }

  // Both pagehide and app.destroy() can initiate shutdown in the same event loop turn.
  let shutdown: Promise<void> | null = null;
  function shutdownRoom(): Promise<void> {
    if (shutdown) return shutdown;
    roomRevision++;
    const leavingId = state.activeCommunityId ?? connectingGuestRoom;
    connectingGuestRoom = null;
    stopRoomKnockClient(true);
    const closing = closeRoomTransports(roomRendezvous, roomLobbyHost, Boolean(activeRoomAuth?.isOwner));
    roomRendezvous = null;
    roomLobbyHost = null;
    activeRoomAuth = null;
    const purge = bridge.leaveAndPurgeRoom?.(leavingId).catch(() => {});
    shutdown = Promise.all([closing, purge]).then(() => {});
    return shutdown;
  }

  function handlePageHideOwnerHandoff(): void {
    if (state.joined) void shutdownRoom();
  }

  function handleWindowOnlineRecovery(): void {
    if (isDestroyed()) return;
    const now = Date.now();
    if (now - lastOnlineRecoveryAt < 1000) return;
    lastOnlineRecoveryAt = now;
    dialedMultiaddrs.clear();
    (rtc as (RTCMesh & RTCMeshExtendedHooks) | null)?.triggerOnlineRecovery?.();
    reconnectAllRoomTransports();
    void bridge.triggerReconnect().catch(() => {});
    broadcastPresenceNow();
    if (state.joined) {
      toast('Conexão de rede restaurada — reconectando P2P...', 'info', 2800);
    }
  }

  async function triggerNetworkReconnectForDiag(): Promise<void> {
    dialedMultiaddrs.clear();
    (rtc as (RTCMesh & RTCMeshExtendedHooks) | null)?.triggerOnlineRecovery?.();
    reconnectAllRoomTransports();
    await bridge.triggerReconnect();
    broadcastPresenceNow();
  }

  async function destroy(): Promise<void> {
    await shutdownRoom();
    localRendezvousTopicListeners.clear();
    localRendezvousPeerConnListeners.clear();
    clearSessionRoom();
    state.messages.clear();
    state.communities = [];
    roomApprovalUi?.destroy();
    roomApprovalUi = null;
  }

  function destroyRtc(): void {
    rtc?.destroy();
    rtc = null;
  }

  return {
    getRtc: () => rtc,
    getActiveRoomAuth: () => activeRoomAuth,
    revokePeerAdmission: (peerId: string, revokedAt?: number) => {
      roomLobbyHost?.revokeAdmittedPeer(peerId);
      roomRendezvous?.revokeAdmittedPeer(peerId, revokedAt);
    },
    isPeerAdmittedAfter: (peerId: string, ts: number) =>
      Boolean(roomRendezvous?.isPeerAdmittedAfter(peerId, ts)),
    getRoomApprovalUi: () => roomApprovalUi,
    getLocalRendezvousTransport: () => localRendezvousTransport,
    getLastSyncedBridgeName: () => lastSyncedBridgeName,
    setLastSyncedBridgeName: (name: string) => {
      profileRevision++;
      lastSyncedBridgeName = name;
    },
    bumpStateSeq,
    recordSignalingError,
    syncVoiceStateToBridge,
    broadcastProfileUpdate,
    getActiveRoomPeers,
    reconcileActiveRoomPeers,
    teardownAllRtcPeers,
    handleIncomingRtcSignal,
    syncRtcAdmissionGate,
    stopRoomLobbyHost,
    stopRoomKnockClient,
    startOwnerLobbyHost,
    signMemberGrantAsOwner,
    signOwnerSelfGrant,
    handleRoomOwnerChanged,
    stopRoomRendezvous,
    startRoomRendezvous,
    refreshRtcLatencyHints,
    initRtcMesh,
    onlyRooms,
    upsertCommunity,
    selectCommunity,
    disconnectFromActiveRoom,
    handlePeerPresenceUpdated,
    handlePeerOffline,
    removeOfflinePeer,
    handlePeerStateChange,
    handlePeerConnectionChange,
    handleP2PDataMessage,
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
    destroy,
    destroyRtc,
  };
}

export type RoomSessionController = ReturnType<typeof createRoomSessionController>;
