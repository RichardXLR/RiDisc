import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readUiControllersSource } from './helpers.ts';
import {
  FileTransferManager,
  RTCMesh,
  RoomRendezvousMesh,
  getBrokerHealthSnapshot,
  probeRendezvousRoom,
  resetBrokerHealthForTests,
} from '../packages/core/src/index.js';

const ROOT = path.resolve(__dirname, '..');

class FakeBrokerWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: FakeBrokerWebSocket[] = [];

  readonly url: string;
  readonly protocol: string;
  binaryType = 'arraybuffer';
  readyState = 0; // CONNECTING
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  sent: Uint8Array[] = [];

  constructor(url: string, protocol = 'mqtt') {
    this.url = url;
    this.protocol = protocol;
    FakeBrokerWebSocket.instances.push(this);
  }

  send(data: Uint8Array): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = FakeBrokerWebSocket.CLOSED;
    // Simulate real browser WebSocket firing onclose when close() is invoked
    this.onclose?.({} as CloseEvent);
  }

  triggerErrorAndClose(): void {
    this.readyState = FakeBrokerWebSocket.CLOSED;
    this.onerror?.({} as Event);
    this.onclose?.({} as CloseEvent);
  }
}

describe('Bug Hunt Round 2 — Deep Regressions (BUG-H1..BUG-H13)', () => {
  const origWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    FakeBrokerWebSocket.instances = [];
    resetBrokerHealthForTests();
  });

  afterEach(() => {
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = origWebSocket;
    vi.restoreAllMocks();
  });

  it('BUG-H5b: probeRendezvousRoom counts a failed broker ONCE even when onerror + onclose both fire', async () => {
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
      FakeBrokerWebSocket as unknown as typeof WebSocket;

    const brokerUrl = 'wss://failing-broker-single-count.example/mqtt';
    const probePromise = probeRendezvousRoom(
      'bughunt-password-123',
      '12D3KooWProbeSingleFail',
      {
        brokers: [brokerUrl],
        timeoutMs: 800,
        offlineLanTimeoutMs: 180,
      }
    );

    // Allow deriveRoomCrypto() PBKDF2 to complete and open the socket
    await vi.waitFor(() => {
      expect(FakeBrokerWebSocket.instances.length).toBe(1);
    });

    FakeBrokerWebSocket.instances[0]!.triggerErrorAndClose();
    const res = await probePromise;
    expect(res.found).toBe(false);

    const snap = getBrokerHealthSnapshot().find((b) => b.url === brokerUrl);
    expect(snap).toBeDefined();
    expect(snap!.failures).toBe(1);
  });

  it('BUG-H5c: EncryptedBrokerBus.destroy() detaches handlers and does NOT penalize healthy connecting brokers', async () => {
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
      FakeBrokerWebSocket as unknown as typeof WebSocket;

    const brokerUrl = 'wss://healthy-connecting-broker.example/mqtt';
    const mesh = new RoomRendezvousMesh({
      password: 'bughunt-destroy-password',
      communityId: 'pw_test_destroy',
      localPeerId: '12D3KooWDestroyClean',
      brokers: [brokerUrl],
      getLocalPresence: () => ({
        peerId: '12D3KooWDestroyClean',
        name: 'Tester',
        color: '#5865f2',
        avatar: null,
        communityId: 'pw_test_destroy',
        voiceChannel: null,
        muted: false,
        deafened: false,
        screenSharing: false,
        micAvailable: true,
        online: true,
        stateSeq: 1,
        ts: Date.now(),
      }),
      onPeerPresence: () => {},
      onPeerOffline: () => {},
      onSignal: () => {},
    });

    await vi.waitFor(() => {
      expect(FakeBrokerWebSocket.instances.length).toBe(1);
    });

    const sock = FakeBrokerWebSocket.instances[0]!;
    await mesh.destroy();

    expect(sock.onopen).toBeNull();
    expect(sock.onmessage).toBeNull();
    expect(sock.onerror).toBeNull();
    expect(sock.onclose).toBeNull();
    expect(getBrokerHealthSnapshot().find((b) => b.url === brokerUrl)).toBeUndefined();
  });

  it('BUG-H9 + BUG-H10: triggerOnlineRecovery(forceIceRestartAll) avoids polite restartIce glare and refreshes viewer nativeStreamPc', () => {
    const signals: Array<{ to: string; data: Record<string, unknown> }> = [];
    const mesh = new RTCMesh({
      signaling: {
        sendSignal: (to, data) => {
          signals.push({ to, data });
        },
        boost: vi.fn(),
      },
      getLocalProfile: () => ({
        peerId: 'peer_local_polite',
        name: 'Local',
        color: '#5865f2',
        avatar: null,
        voiceChannel: 'voice-1',
        muted: false,
        deafened: false,
        screenSharing: false,
        micAvailable: true,
        stateSeq: 1,
      }),
      localPeerId: 'peer_local_polite',
    });

    const mainRestartIce = vi.fn();
    const nativeClose = vi.fn();
    const fakePc = {
      signalingState: 'stable',
      iceConnectionState: 'connected',
      connectionState: 'connected',
      restartIce: mainRestartIce,
      close: vi.fn(),
      getSenders: () => [],
      getReceivers: () => [],
      getTransceivers: () => [],
    } as unknown as RTCPeerConnection;

    const fakeNativePc = {
      signalingState: 'stable',
      iceConnectionState: 'connected',
      connectionState: 'connected',
      close: nativeClose,
      getReceivers: () => [],
      ontrack: null,
      onicecandidate: null,
      oniceconnectionstatechange: null,
      onconnectionstatechange: null,
    } as unknown as RTCPeerConnection;

    const peersMap = (mesh as unknown as { peers: Map<string, Record<string, unknown>> }).peers;
    peersMap.set('peer_remote_host', {
      peerId: 'peer_remote_host',
      pc: fakePc,
      polite: true, // Polite peer MUST NOT invoke pc.restartIce() directly (causes offer glare!)
      makingOffer: false,
      iceRestartCount: 0,
      offerRetryCount: 0,
      lastIceRestartAt: 0,
      relayUpgradeAttempts: 0,
      lastRelayUpgradeAt: 0,
      disconnectTimer: null,
      nativeStreamPc: fakeNativePc,
      nativeStreamSessionId: 'nrtc_old_session',
      nativeStreamMeta: null,
      nativeRemoteVideoTrack: null,
      nativeConnectTimer: null,
      nativePendingCandidates: [],
      pendingCandidates: [],
      diagStatsCache: new Map(),
      liveStatsCache: new Map(),
      adaptivePacketCache: new Map(),
      signalQueue: Promise.resolve(),
      senders: {},
      boundStreamIds: {},
      remoteTracks: new Map(),
      remoteMeta: { seq: 0 },
      profile: {
        peerId: 'peer_remote_host',
        name: 'Host',
        color: '#5865f2',
        avatar: null,
        voiceChannel: 'voice-1',
        muted: false,
        deafened: false,
        screenSharing: true,
        micAvailable: true,
        stateSeq: 2,
      },
      dataChannels: {},
    });

    const reqRenegSpy = vi.spyOn(mesh, 'requestRenegotiate').mockImplementation(() => {});
    const reqScreenSpy = vi.spyOn(mesh, 'requestRemoteScreenStream').mockImplementation(() => {});

    mesh.triggerOnlineRecovery({ forceIceRestartAll: true });

    // BUG-H10: polite peer does NOT call pc.restartIce() (prevents simultaneous offer glare)
    expect(mainRestartIce).not.toHaveBeenCalled();
    expect(reqRenegSpy).toHaveBeenCalledWith('peer_remote_host', { forceIceRestart: true });

    // BUG-H9: stale nativeStreamPc bound to old OS interface is torn down and fresh offer requested
    expect(nativeClose).toHaveBeenCalledTimes(1);
    expect(reqScreenSpy).toHaveBeenCalledWith('peer_remote_host');

    mesh.destroy();
  });

  it('BUG-H11: pollAdaptiveCongestion does NOT compute 100% false loss when packetsSent delta is 0 (DTX/silence)', async () => {
    const mesh = new RTCMesh({
      signaling: { sendSignal: vi.fn() },
      getLocalProfile: () => ({
        peerId: 'peer_local_dtx',
        name: 'Local',
        color: '#5865f2',
        avatar: null,
        voiceChannel: 'voice-1',
        muted: true,
        deafened: false,
        screenSharing: false,
        micAvailable: true,
        stateSeq: 1,
      }),
      localPeerId: 'peer_local_dtx',
    });

    let tick = 0;
    const fakePc = {
      signalingState: 'stable',
      iceConnectionState: 'connected',
      connectionState: 'connected',
      close: vi.fn(),
      getSenders: () => [],
      getReceivers: () => [],
      getTransceivers: () => [],
      getStats: async () => {
        tick += 1;
        // Tick 1: baseline 100 sent, 0 lost.
        // Ticks 2..4: 0 new packets sent (muted/DTX), but late RTCP RR reports 1 lost packet.
        const map = new Map<string, Record<string, unknown>>();
        map.set('out_audio', {
          id: 'out_audio',
          type: 'outbound-rtp',
          kind: 'audio',
          packetsSent: 100,
        });
        map.set('rem_in_audio', {
          id: 'rem_in_audio',
          type: 'remote-inbound-rtp',
          kind: 'audio',
          localId: 'out_audio',
          packetsLost: tick === 1 ? 0 : tick - 1,
        });
        return map as unknown as RTCStatsReport;
      },
    } as unknown as RTCPeerConnection;

    const peersMap = (mesh as unknown as { peers: Map<string, Record<string, unknown>> }).peers;
    peersMap.set('peer_remote_dtx', {
      peerId: 'peer_remote_dtx',
      pc: fakePc,
      polite: false,
      makingOffer: false,
      connectedSince: Date.now() - 5000,
      relayUpgradeAttempts: 0,
      lastRelayUpgradeAt: 0,
      nativePendingCandidates: [],
      pendingCandidates: [],
      diagStatsCache: new Map(),
      liveStatsCache: new Map(),
      adaptivePacketCache: new Map(),
      senders: { voiceAudio: {} },
      remoteVoiceStream: null,
      remoteScreenStream: null,
      remoteCameraStream: null,
    });

    const poll = (mesh as unknown as { pollAdaptiveCongestion(): Promise<void> }).pollAdaptiveCongestion.bind(mesh);
    await poll();
    await poll();
    await poll();
    await poll();

    expect(mesh.getVoiceInbandFec()).toBe(false);
    mesh.destroy();
  });

  it('BUG-H12: FileTransferManager.failInbound is idempotent and never emits duplicate error states/toasts', async () => {
    const updates: Array<{ fileId: string; status: string }> = [];
    const toasts: string[] = [];

    const ft = new FileTransferManager({
      localPeerId: 'peer_local_ft',
      getRtc: () => null,
      onUpdate: (fileId, st) => {
        updates.push({ fileId, status: st.status });
      },
      onToast: (msg) => {
        toasts.push(msg);
      },
    });

    const fakeJob = {
      key: 'peer_sender:1',
      fileId: 'file_dup_err',
      peerId: 'peer_sender',
      transferNumId: 1,
      name: 'demo.bin',
      size: 1024,
      declaredSize: 1024,
      mime: 'application/octet-stream',
      mode: 'save' as const,
      silent: false,
      writerMode: 'blob' as const,
      fsWritable: null,
      opfsFileHandle: null,
      opfsName: null,
      pendingWriteChunks: [],
      pendingWriteBytes: 0,
      writeChain: Promise.resolve(),
      blobChunks: [],
      receivedBytes: 0,
      expectedOffset: 0,
      chunkCount: 0,
      startedAt: 0,
      lastActivityAt: 0,
      lastEmitAt: 0,
      lastEmittedTenths: -1,
      lastSampleAt: 0,
      lastSampleBytes: 0,
      emaSpeed: 0,
      eofReceived: false,
      eofTotalBytes: 1024,
      eofTimer: null,
      connectTimer: null,
      cancelled: false,
      completed: false,
    };

    const failInbound = (
      ft as unknown as { failInbound(job: typeof fakeJob, msg: string): Promise<void> }
    ).failInbound.bind(ft);

    await Promise.all([
      failInbound(fakeJob, 'Erro de disco #1'),
      failInbound(fakeJob, 'Remetente desconectou'),
    ]);

    expect(updates.filter((u) => u.fileId === 'file_dup_err' && u.status === 'error')).toHaveLength(1);
    expect(toasts).toHaveLength(1);
    ft.destroy();
  });

  it('Structural guards: BUG-H2, BUG-H4, BUG-H6, BUG-H7, BUG-H8, BUG-H13 fixes remain intact', () => {
    const appCtrl = readUiControllersSource();
    // BUG-H7: awaits nativeRtcRemovePeer before calling syncNativeBroadcastPeers on network-changed
    expect(appCtrl).toContain('Promise.allSettled(');
    expect(appCtrl).toMatch(/nativeRtcRemovePeer[\s\S]{0,250}syncNativeBroadcastPeers\(\)/);
    // BUG-H8: awaits stopNativeZeroCopyBroadcast on destroy
    expect(appCtrl).toContain('await stopNativeZeroCopyBroadcast({ notifyPeers: true, stopBackend: true })');

    const nativeWebRtc = readFileSync(
      path.join(ROOT, 'apps/desktop/src-tauri/src/native_webrtc.rs'),
      'utf8'
    );
    // BUG-H1: bounded STUN DNS resolver exists
    expect(nativeWebRtc).toContain('resolve_stun_targets_bounded');
    // BUG-H2: labeled outer loop guarantees cleanup block executes
    expect(nativeWebRtc).toContain("'peer_loop: while !ctx.stop.load(Ordering::Relaxed) && rtc.is_alive()");
    expect(nativeWebRtc).toContain("break 'peer_loop;");

    const nodeRs = readFileSync(path.join(ROOT, 'crates/network/src/node.rs'), 'utf8');
    // BUG-H4: handles SwarmEvent::ExpiredListenAddr
    expect(nodeRs).toContain('SwarmEvent::ExpiredListenAddr');

    const libRs = readFileSync(path.join(ROOT, 'apps/desktop/src-tauri/src/lib.rs'), 'utf8');
    // BUG-H6: reverts WEBVIEW_LOW_MEMORY on with_webview failure
    expect(libRs).toContain('WEBVIEW_LOW_MEMORY.store(prev, std::sync::atomic::Ordering::Release)');

    const mediaBridgeRs = readFileSync(
      path.join(ROOT, 'apps/desktop/src-tauri/src/media_bridge.rs'),
      'utf8'
    );
    // BUG-H13: removes orphaned session_id when playback thread spawn fails
    expect(mediaBridgeRs).toContain('sessions.remove(&session_id)');
  });
});
