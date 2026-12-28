import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readUiControllersSource } from './helpers.ts';
import {
  RTCMesh,
  getRankedBrokers,
  recordBrokerFailure,
  recordBrokerSuccess,
  resetBrokerHealthForTests,
} from '../packages/core/src/index.js';

const ROOT = resolve(__dirname, '..');

function readText(...parts: string[]): string {
  return readFileSync(resolve(ROOT, ...parts), 'utf8');
}

describe('WAN Improvements #1-#4 (IPv6, Adaptive Bitrate/FEC, Fast Switch Recovery, Broker Ranking & DHT)', () => {
  afterEach(() => {
    resetBrokerHealthForTests();
    vi.restoreAllMocks();
  });

  it('#4: getRankedBrokers prioritizes fastest healthy regional broker and demotes failed brokers until cooldown expires', () => {
    const urls = [
      'wss://broker-a.test/mqtt',
      'wss://broker-b.test/mqtt',
      'wss://broker-c.test/mqtt',
      'wss://broker-d.test/mqtt',
    ];

    // No history yet -> deterministic original order
    expect(getRankedBrokers(urls, 1000)).toEqual(urls);

    // broker-c is fastest (60ms), broker-a is slow (480ms), broker-b failed recently
    recordBrokerSuccess('wss://broker-a.test/mqtt', 480);
    recordBrokerFailure('wss://broker-b.test/mqtt', 10_000);
    recordBrokerSuccess('wss://broker-c.test/mqtt', 60);

    // At t=20s (within 60s failure cooldown): c (60ms) -> d (unmeasured 350ms) -> a (480ms) -> b (failed)
    expect(getRankedBrokers(urls, 20_000)).toEqual([
      'wss://broker-c.test/mqtt',
      'wss://broker-d.test/mqtt',
      'wss://broker-a.test/mqtt',
      'wss://broker-b.test/mqtt',
    ]);

    // After 60s cooldown expires (t=80s), broker-b is eligible to be retried before slow broker-a
    const afterCooldown = getRankedBrokers(urls, 80_000);
    expect(afterCooldown[0]).toBe('wss://broker-c.test/mqtt');
    expect(afterCooldown.indexOf('wss://broker-b.test/mqtt')).toBeLessThan(
      afterCooldown.indexOf('wss://broker-a.test/mqtt')
    );

    // Once broker-b recovers with ultra-low RTT (30ms), it rises to #1 immediately
    recordBrokerSuccess('wss://broker-b.test/mqtt', 30);
    expect(getRankedBrokers(urls, 81_000)[0]).toBe('wss://broker-b.test/mqtt');
  });

  it('#3: RTCMesh.triggerOnlineRecovery({ forceIceRestartAll: true }) restarts ICE on connected peers after OS IP change', () => {
    const signals: Array<{ to: string; data: Record<string, unknown> }> = [];
    const mesh = new RTCMesh({
      signaling: {
        send: (to, data) => {
          signals.push({ to, data });
        },
        boost: vi.fn(),
      },
      localPeerId: 'peer_local_switch',
    });

    const restartIce = vi.fn();
    const fakePc = {
      signalingState: 'stable',
      iceConnectionState: 'connected',
      connectionState: 'connected',
      restartIce,
      close: vi.fn(),
      getSenders: () => [],
      getReceivers: () => [],
      getTransceivers: () => [],
    } as unknown as RTCPeerConnection;

    // Inject active connected peer entry
    const peersMap = (mesh as unknown as { peers: Map<string, Record<string, unknown>> }).peers;
    peersMap.set('peer_remote_wan', {
      peerId: 'peer_remote_wan',
      pc: fakePc,
      polite: false,
      makingOffer: false,
      iceRestartCount: 3,
      offerRetryCount: 2,
      lastIceRestartAt: Date.now(),
      relayUpgradeAttempts: 2,
      lastRelayUpgradeAt: Date.now(),
      disconnectTimer: null,
      nativePendingCandidates: [],
      pendingCandidates: [],
      diagStatsCache: new Map(),
      liveStatsCache: new Map(),
      adaptivePacketCache: new Map(),
      signalQueue: Promise.resolve(),
      senders: {},
      dataChannels: {},
    });

    const reqSpy = vi.spyOn(mesh, 'requestRenegotiate').mockImplementation(() => {});

    // Default call does NOT touch healthy 'connected' peer
    mesh.triggerOnlineRecovery();
    expect(restartIce).not.toHaveBeenCalled();
    expect(reqSpy).not.toHaveBeenCalled();

    // OS IP/interface switch (forceIceRestartAll: true) MUST immediately restart ICE & force renegotiation
    mesh.triggerOnlineRecovery({ forceIceRestartAll: true });
    expect(restartIce).toHaveBeenCalledTimes(1);
    expect(reqSpy).toHaveBeenCalledWith('peer_remote_wan', { forceIceRestart: true });

    mesh.destroy();
  });

  it('#2: RTCMesh pollAdaptiveCongestion falls back to outbound-rtp packetsSent when remote-inbound-rtp omits fractionLost', async () => {
    const mesh = new RTCMesh({
      signaling: { send: vi.fn() },
      localPeerId: 'peer_local_fec',
    });

    let callNum = 0;
    const fakeStats = () => {
      callNum += 1;
      // Tick 1: baseline 100 sent, 0 lost; Tick 2: 200 sent, 10 lost (~10% loss); Tick 3: 300 sent, 20 lost (~10% loss)
      const sent = callNum * 100;
      const lost = callNum === 1 ? 0 : (callNum - 1) * 10;
      const entries = new Map<string, Record<string, unknown>>([
        ['out_audio_1', { id: 'out_audio_1', type: 'outbound-rtp', kind: 'audio', packetsSent: sent }],
        [
          'rin_audio_1',
          {
            id: 'rin_audio_1',
            type: 'remote-inbound-rtp',
            kind: 'audio',
            localId: 'out_audio_1',
            packetsLost: lost,
            // fractionLost intentionally omitted to test Chromium/WebView2 fallback!
          },
        ],
      ]);
      return Promise.resolve(entries as unknown as RTCStatsReport);
    };

    const fakePc = {
      signalingState: 'stable',
      iceConnectionState: 'connected',
      connectionState: 'connected',
      getStats: fakeStats,
      close: vi.fn(),
      getSenders: () => [],
      getReceivers: () => [],
      getTransceivers: () => [],
    } as unknown as RTCPeerConnection;

    const peersMap = (mesh as unknown as { peers: Map<string, Record<string, unknown>> }).peers;
    peersMap.set('peer_remote_fec', {
      peerId: 'peer_remote_fec',
      pc: fakePc,
      polite: false,
      makingOffer: false,
      rttMs: 40,
      baselineRttMs: 40,
      lastIceRttAt: 0,
      connectedSince: Date.now(),
      relayUpgradeAttempts: 0,
      lastRelayUpgradeAt: 0,
      diagStatsCache: new Map(),
      liveStatsCache: new Map(),
      adaptivePacketCache: new Map(),
      nativePendingCandidates: [],
      pendingCandidates: [],
      signalQueue: Promise.resolve(),
      senders: { voiceAudio: {} },
      dataChannels: {},
    });

    expect(mesh.getVoiceInbandFec()).toBe(false);
    const poll = (mesh as unknown as { pollAdaptiveCongestion: () => Promise<void> }).pollAdaptiveCongestion.bind(mesh);
    await poll(); // baseline tick
    await poll(); // loss tick 1 (> 2%)
    await poll(); // loss tick 2 (> 2%) -> enables useinbandfec=1!
    expect(mesh.getVoiceInbandFec()).toBe(true);

    mesh.destroy();
  });

  it('#1-#4: Rust native_webrtc, libp2p node, lib.rs watchdog, and UI recovery hooks are all wired cleanly', () => {
    const nativeWebRtc = readText('apps', 'desktop', 'src-tauri', 'src', 'native_webrtc.rs');
    const nodeRs = readText('crates', 'network', 'src', 'node.rs');
    const libRs = readText('apps', 'desktop', 'src-tauri', 'src', 'lib.rs');
    const cargoToml = readText('apps', 'desktop', 'src-tauri', 'Cargo.toml');
    const controller = readUiControllersSource();

    // #1: Native IPv6 in native_webrtc.rs + dual-stack /dns/ & IPv6 LAN classification in node.rs
    expect(cargoToml).toContain('"Win32_NetworkManagement_Ndis"');
    expect(nativeWebRtc).toContain('pub fn discover_local_ipv6_addrs()');
    expect(nativeWebRtc).toContain('pub fn is_usable_global_ipv6(');
    expect(nativeWebRtc).toContain('socket_v6: Option<UdpSocket>');
    expect(nativeWebRtc).toContain('val[1] == 0x02');
    expect(nodeRs).toContain('/dns/chic-1.bootstrap.ipni.io/');
    expect(nodeRs).toContain('is_link_local || is_ula');

    // #2: Adaptive WAN Bitrate Controller wired to update_native_bitrate (resolution/FPS strictly locked)
    expect(nativeWebRtc).toContain('pub struct AdaptiveBitrateController');
    expect(nativeWebRtc).toContain('sc_for_br.update_native_bitrate(bps)');
    expect(nativeWebRtc).toContain('self.maybe_adapt_wan_bitrate()');

    // #3: Fast Windows network interface change watchdog + UI ICE/native broadcast recovery
    expect(libRs).toContain('current_network_interface_fingerprint');
    expect(libRs).toContain('"network-changed"');
    expect(controller).toContain("ev.status === 'network-changed'");
    expect(controller).toContain('forceIceRestartAll: true');

    // #4: DHT bootstrap & provider auto-recovery in libp2p node.rs
    expect(nodeRs).toContain('bootstrap_multiaddrs');
    expect(nodeRs).toContain('connected_peers.is_empty()');
  });
});
