// Tauri 2 Desktop Adapter — ONLY file in packages/* allowed to import @tauri-apps/*

import { invoke } from '@tauri-apps/api/core';
import { MessageWrites } from './message-writes.js';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import {
  MAX_ROOM_AUTH_PAYLOAD_LENGTH,
  TAURI_EVENTS,
  utf8Encode,
  type AppBehaviorConfig,
  type ChatMessage,
  type CommunitySummary,
  type DiagnosticsSnapshot,
  type LocalIdentityInfo,
  type LocalProfile,
  type PeerPresence,
  type RelayConfig,
} from '@ridisc/protocol';
import type {
  DeleteChatMessageInput,
  HardwareEncoderProbe,
  JoinPasswordRoomOptions,
  ListMessagesQuery,
  NativeBroadcastSession,
  NativeBroadcastStartInput,
  NativeBroadcastStats,
  NativeMediaServerInfo,
  NativeNotificationInput,
  NativeRtcOfferResult,
  NativeScreenSession,
  NativeScreenSource,
  NativeVideoMeta,
  NativeWindowSource,
  PlatformBridge,
  PlatformEventMap,
  PlatformEventName,
  SearchMessagesQuery,
  SendChatMessageInput,
  SendRtcSignalInput,
  SendTypingInput,
  StageNativeMediaChunkInput,
  StartNativeScreenInput,
  StartNativeVideoPlaybackInput,
  ToggleReactionInput,
  Unsubscribe,
  UpdateProfileInput,
  UpdateVoiceStateInput,
} from './interfaces.js';

const EVENT_TO_TAURI_NAME: Record<PlatformEventName, string> = {
  'peer-updated': TAURI_EVENTS.PEER_UPDATED,
  'peer-offline': TAURI_EVENTS.PEER_OFFLINE,
  'message': TAURI_EVENTS.MESSAGE,
  'message-deleted': TAURI_EVENTS.MESSAGE_DELETED,
  'message-reaction': TAURI_EVENTS.MESSAGE_REACTION,
  'typing': TAURI_EVENTS.TYPING,
  'rtc-signal': TAURI_EVENTS.RTC_SIGNAL,
  'rendezvous-packet': TAURI_EVENTS.RENDEZVOUS_PACKET,
  'community-updated': TAURI_EVENTS.COMMUNITY_UPDATED,
  'network-status': TAURI_EVENTS.NETWORK_STATUS,
  'tray-action': TAURI_EVENTS.TRAY_ACTION,
  'native-broadcast-ended': 'ridisc:native-broadcast-ended',
  'global-hotkey': TAURI_EVENTS.GLOBAL_HOTKEY,
  'game-mode': TAURI_EVENTS.GAME_MODE,
  'system-resumed': TAURI_EVENTS.SYSTEM_RESUMED,
};

export function isTauriEnvironment(): boolean {
  return (
    typeof window !== 'undefined' &&
    ('__TAURI_INTERNALS__' in window || '__TAURI__' in window)
  );
}

type ListenerSet = Set<(payload: unknown) => void>;

async function removeListeners(unlisteners: UnlistenFn[]): Promise<void> {
  await Promise.allSettled(unlisteners.map(async (unlisten) => unlisten()));
}

export class TauriPlatformBridge implements PlatformBridge {
  readonly platform = 'desktop' as const;

  private readonly listeners = new Map<PlatformEventName, ListenerSet>();
  private registration: Promise<UnlistenFn[]> | null = null;
  private generation = 0;
  private roomRevision = 0;
  private activeRoomId: string | null = null;
  private readonly messageWrites = new MessageWrites();

  private resetRoom(): number {
    this.activeRoomId = null;
    this.messageWrites.reset();
    return ++this.roomRevision;
  }

  private async registerEvents(generation: number): Promise<UnlistenFn[]> {
    const entries = Object.entries(EVENT_TO_TAURI_NAME) as [PlatformEventName, string][];
    const results = await Promise.allSettled(
      entries.map(([eventName, tauriEvent]) =>
        listen<unknown>(tauriEvent, (ev) => {
          if (this.generation === generation) this.dispatch(eventName, ev.payload);
        })
      )
    );
    const unlisteners = results.flatMap((r) => r.status === 'fulfilled' ? [r.value] : []);
    const failure = results.find((r) => r.status === 'rejected');
    if (failure?.status === 'rejected') {
      if (this.generation === generation) this.generation++;
      await removeListeners(unlisteners);
      throw failure.reason;
    }
    return unlisteners;
  }

  async init(): Promise<LocalIdentityInfo> {
    const registration = this.registration ??= this.registerEvents(++this.generation);
    try {
      await registration;
    } catch (err) {
      if (this.registration === registration) this.registration = null;
      throw err;
    }
    if (this.registration !== registration) throw new Error('Inicialização do desktop encerrada.');
    return this.getIdentity();
  }

  async destroy(): Promise<void> {
    this.resetRoom();
    const registration = this.registration;
    this.registration = null;
    this.generation++;
    this.listeners.clear();
    if (registration) await registration.then(removeListeners, () => {});
  }

  on<K extends PlatformEventName>(
    event: K,
    handler: (payload: PlatformEventMap[K]) => void
  ): Unsubscribe {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const wrapped = handler as (payload: unknown) => void;
    set.add(wrapped);
    return () => {
      set?.delete(wrapped);
    };
  }

  private dispatch<K extends PlatformEventName>(event: K, payload: unknown): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(payload);
      } catch (err) {
        console.error(`[RiDisc desktop bridge] listener error on ${event}:`, err);
      }
    }
  }

  // Identity & Profile
  getIdentity(): Promise<LocalIdentityInfo> {
    return invoke<LocalIdentityInfo>('get_identity');
  }

  updateProfile(input: UpdateProfileInput): Promise<LocalProfile> {
    return invoke<LocalProfile>('update_profile', { input });
  }

  exportIdentity(password: string): Promise<string> {
    return invoke<string>('export_identity', { password });
  }

  importIdentity(backupJson: string, password: string): Promise<LocalIdentityInfo> {
    return invoke<LocalIdentityInfo>('import_identity', { backupJson, password });
  }

  signRoomAuthPayload(payload: string): Promise<string> {
    if (
      typeof payload !== 'string' ||
      payload.length === 0 ||
      payload.length > MAX_ROOM_AUTH_PAYLOAD_LENGTH ||
      utf8Encode(payload).byteLength > MAX_ROOM_AUTH_PAYLOAD_LENGTH
    ) {
      return Promise.reject(
        new Error('Payload inválido para assinatura de autenticação da sala.')
      );
    }
    return invoke<string>('sign_room_auth_payload', { payload });
  }

  // Password Rooms
  listCommunities(): Promise<CommunitySummary[]> {
    return invoke<CommunitySummary[]>('list_communities');
  }

  probeRoomByPassword(password: string, timeoutMs = 2000): Promise<boolean> {
    return invoke<boolean>('probe_room_by_password', { password, timeoutMs });
  }

  async joinCommunityByPassword(
    password: string,
    roomName?: string,
    options?: JoinPasswordRoomOptions
  ): Promise<CommunitySummary> {
    const revision = this.resetRoom();
    const room = await invoke<CommunitySummary>('join_community_by_password', {
      password,
      roomName: roomName ?? null,
      ownerPeerId: options?.ownerPeerId ?? null,
      ownerPublicKeyHex: options?.ownerPublicKeyHex ?? null,
      isOwner: options?.isOwner ?? null,
    });
    if (revision !== this.roomRevision) {
      throw new DOMException('A entrada na sala foi cancelada.', 'AbortError');
    }
    this.activeRoomId = room.id;
    return room;
  }

  leaveAndPurgeRoom(communityId?: string | null): Promise<void> {
    if (communityId && this.activeRoomId && communityId !== this.activeRoomId) return Promise.resolve();
    this.resetRoom();
    return invoke<void>('leave_and_purge_room', {
      communityId: communityId ?? null,
    });
  }

  // Messaging & Typing
  async listMessages(query: ListMessagesQuery): Promise<ChatMessage[]> {
    const revision = this.roomRevision;
    const rows = await invoke<ChatMessage[]>('list_messages', { query });
    return revision === this.roomRevision ? rows : [];
  }

  async searchMessages(input: SearchMessagesQuery): Promise<ChatMessage[]> {
    const revision = this.roomRevision;
    const rows = await invoke<ChatMessage[]>('search_messages', { input });
    return revision === this.roomRevision ? rows : [];
  }

  sendChatMessage(input: SendChatMessageInput): Promise<ChatMessage> {
    const send = () => invoke<ChatMessage>('send_chat_message', { input });
    if (!input.id) return send();
    return this.messageWrites.run(input.id, send, () => {
      throw new DOMException('A sala foi encerrada durante o envio.', 'AbortError');
    });
  }

  deleteChatMessage(input: DeleteChatMessageInput): Promise<void> {
    return this.messageWrites.run(input.id, () => invoke<void>('delete_chat_message', { input }), () => undefined);
  }

  toggleReaction(input: ToggleReactionInput): Promise<ChatMessage | null> {
    return this.messageWrites.run(input.id, () => invoke<ChatMessage | null>('toggle_reaction', { input }), () => null);
  }

  sendTyping(input: SendTypingInput): Promise<void> {
    return invoke<void>('send_typing', { input });
  }

  persistIncomingMessage(msg: ChatMessage): Promise<void> {
    return this.messageWrites.run(msg.id, () => invoke<void>('persist_incoming_message', { msg }), () => undefined);
  }

  persistIncomingDelete(input: {
    id: string;
    deletedBy: string;
    ts: number;
  }): Promise<void> {
    return this.messageWrites.run(input.id, () => invoke<void>('persist_incoming_delete', {
      id: input.id,
      deletedBy: input.deletedBy,
      ts: input.ts,
    }), () => undefined);
  }

  persistIncomingReaction(input: {
    id: string;
    reactions: Record<string, string[]>;
    ts: number;
  }): Promise<void> {
    return this.messageWrites.run(input.id, () => invoke<void>('persist_incoming_reaction', {
      id: input.id,
      reactions: input.reactions,
      ts: input.ts,
    }), () => undefined);
  }

  // Real-time WebRTC Signaling, Presence & Peer Networking
  sendRtcSignal(input: SendRtcSignalInput): Promise<void> {
    return invoke<void>('send_rtc_signal', { input });
  }

  subscribeRendezvousTopic(topic: string): Promise<void> {
    return invoke<void>('subscribe_rendezvous_topic', { topic });
  }

  unsubscribeRendezvousTopic(topic: string): Promise<void> {
    return invoke<void>('unsubscribe_rendezvous_topic', { topic });
  }

  publishRendezvousPacket(topic: string, payloadB64: string): Promise<number> {
    return invoke<number>('publish_rendezvous_packet', { topic, payloadB64 });
  }

  updateVoiceState(input: UpdateVoiceStateInput): Promise<PeerPresence> {
    return invoke<PeerPresence>('update_voice_state', { input });
  }

  getPeers(communityId?: string | null): Promise<PeerPresence[]> {
    return invoke<PeerPresence[]>('get_peers', { communityId: communityId ?? null });
  }

  dialPeer(multiaddr: string): Promise<void> {
    return invoke<void>('dial_peer', { multiaddr });
  }

  // Desktop Behavior, Voluntary Relay & Diagnostics
  setRelayOptIn(config: RelayConfig): Promise<RelayConfig> {
    return invoke<RelayConfig>('set_relay_opt_in', { config });
  }

  getAppBehavior(): Promise<AppBehaviorConfig> {
    return invoke<AppBehaviorConfig>('get_app_behavior');
  }

  setAppBehavior(config: AppBehaviorConfig): Promise<AppBehaviorConfig> {
    return invoke<AppBehaviorConfig>('set_app_behavior', { config });
  }

  getDiagnostics(): Promise<DiagnosticsSnapshot> {
    return invoke<DiagnosticsSnapshot>('get_diagnostics');
  }

  sendNativeNotification(input: NativeNotificationInput): Promise<void> {
    return invoke<void>('send_native_notification', { input });
  }

  triggerReconnect(): Promise<void> {
    return invoke<void>('trigger_reconnect');
  }

  syncGlobalHotkeys(hotkeys: string[]): Promise<number> {
    return invoke<number>('sync_global_hotkeys', { hotkeys });
  }

  // Native Desktop Screen & Window Capture (DXGI / GDI / PrintWindow + WASAPI)
  listNativeScreens(): Promise<NativeScreenSource[]> {
    return invoke<NativeScreenSource[]>('list_native_screens');
  }

  listNativeWindows(): Promise<NativeWindowSource[]> {
    return invoke<NativeWindowSource[]>('list_native_windows');
  }

  startNativeScreenCapture(input: StartNativeScreenInput): Promise<NativeScreenSession> {
    return invoke<NativeScreenSession>('start_native_screen_capture', { input });
  }

  readNativeScreenFrame(lastSeq: number): Promise<ArrayBuffer> {
    return invoke<ArrayBuffer>('read_native_screen_frame', { lastSeq });
  }

  readNativeScreenAudio(): Promise<ArrayBuffer> {
    return invoke<ArrayBuffer>('read_native_screen_audio');
  }

  stopNativeScreenCapture(): Promise<void> {
    return invoke<void>('stop_native_screen_capture');
  }

  // Native Desktop Media Bridge (Pure Tauri IPC + HTTP 206 Range + MF + WIC)
  getNativeMediaServerInfo(): Promise<NativeMediaServerInfo> {
    return invoke<NativeMediaServerInfo>('get_native_media_server_info');
  }

  stageNativeMediaChunk(input: StageNativeMediaChunkInput): Promise<number> {
    return invoke<number>('stage_native_media_chunk', { input });
  }

  getNativeVideoThumb(mediaId: string): Promise<ArrayBuffer> {
    return invoke<ArrayBuffer>('get_native_video_thumb', { mediaId });
  }

  decodeNativeImagePng(mediaId: string): Promise<ArrayBuffer> {
    return invoke<ArrayBuffer>('decode_native_image_png', { mediaId });
  }

  getNativeVideoMeta(mediaId: string): Promise<NativeVideoMeta> {
    return invoke<NativeVideoMeta>('get_native_video_meta', { mediaId });
  }

  getNativeVideoAudioWav(mediaId: string): Promise<ArrayBuffer> {
    return invoke<ArrayBuffer>('get_native_video_audio_wav', { mediaId });
  }

  startNativeVideoPlayback(input: StartNativeVideoPlaybackInput): Promise<number> {
    return invoke<number>('start_native_video_playback', { input });
  }

  readNativeVideoFrames(sessionId: number): Promise<ArrayBuffer> {
    return invoke<ArrayBuffer>('read_native_video_frames', { sessionId });
  }

  stopNativeVideoPlayback(sessionId: number): Promise<void> {
    return invoke<void>('stop_native_video_playback', { sessionId });
  }

  openNativeMediaExternal(mediaId: string): Promise<void> {
    return invoke<void>('open_native_media_external', { mediaId });
  }

  setWindowFullscreen(fullscreen: boolean): Promise<boolean> {
    return invoke<boolean>('set_window_fullscreen', { fullscreen });
  }

  // Native GPU Zero-Copy Streaming Engine (AMD AMF / MF HW MFT + Rust str0m WebRTC)
  probeNativeHwEncoders(): Promise<HardwareEncoderProbe> {
    return invoke<HardwareEncoderProbe>('probe_native_hw_encoders');
  }

  nativeRtcStartBroadcast(input: NativeBroadcastStartInput): Promise<NativeBroadcastSession> {
    return invoke<NativeBroadcastSession>('native_rtc_start_broadcast', { input });
  }

  nativeRtcAddPeer(input: {
    peerId: string;
    sessionId?: string;
    iceServers?: RTCIceServer[];
  }): Promise<NativeRtcOfferResult> {
    return invoke<NativeRtcOfferResult>('native_rtc_add_peer', { input });
  }

  nativeRtcAcceptAnswer(input: { peerId: string; sessionId?: string; sdp: string }): Promise<void> {
    return invoke<void>('native_rtc_accept_answer', { input });
  }

  nativeRtcAddIceCandidate(input: { peerId: string; sessionId?: string; candidate: string }): Promise<void> {
    return invoke<void>('native_rtc_add_ice_candidate', { input });
  }

  nativeRtcRemovePeer(input: { peerId: string; sessionId?: string }): Promise<void> {
    return invoke<void>('native_rtc_remove_peer', { input });
  }

  nativeRtcRequestKeyframe(input?: { peerId?: string }): Promise<void> {
    return invoke<void>('native_rtc_request_keyframe', { input: input ?? {} });
  }

  nativeRtcGetStats(): Promise<NativeBroadcastStats> {
    return invoke<NativeBroadcastStats>('native_rtc_get_stats');
  }

  nativeRtcStopBroadcast(): Promise<void> {
    return invoke<void>('native_rtc_stop_broadcast');
  }
}

export function createDesktopBridge(): PlatformBridge {
  return new TauriPlatformBridge();
}
