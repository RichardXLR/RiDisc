import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RoomKnockClient,
  RoomLobbyHost,
  RoomRendezvousMesh,
  probeRendezvousRoom,
  type LocalRendezvousTransport,
  type RoomKnockApprovedResult,
  type RoomOwnerChangedEvent,
} from '../packages/core/src/index.js';
import {
  DOMAIN_ROOM_AUTH_V1,
  ROOM_ADMISSION_MAX_TTL_MS,
  TAURI_EVENTS,
  buildRoomAdmissionGrantCanonical,
  derivePasswordRoom,
  generateEd25519KeyPair,
  generateRoomSessionSecrets,
  signEd25519Bytes,
  utf8Encode,
  verifyRoomAdmissionGrant,
  type PeerPresence,
  type RoomAdmissionGrant,
  type RoomKnockRequest,
  type RtcSignalPayload,
} from '../packages/protocol/src/index.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { readUiControllersSource } from './helpers.ts';

const ROOT = resolve(__dirname, '..');

// ---------------------------------------------------------------------------
// In-Memory Offline LAN Bus (Simulates Native Rust libp2p mDNS Direct + Gossip)
// Zero Internet, Zero External Brokers!
// ---------------------------------------------------------------------------
class InMemoryOfflineLanHub {
  private readonly peers = new Map<
    string,
    {
      subs: Map<string, Set<(payload: Uint8Array) => void>>;
      peerConnListeners: Set<() => void>;
    }
  >();

  createTransport(peerId: string): LocalRendezvousTransport {
    const entry = {
      subs: new Map<string, Set<(payload: Uint8Array) => void>>(),
      peerConnListeners: new Set<() => void>(),
    };
    this.peers.set(peerId, entry);

    return {
      subscribe: (topic: string, onPacket: (payload: Uint8Array) => void): (() => void) => {
        let set = entry.subs.get(topic);
        if (!set) {
          set = new Set();
          entry.subs.set(topic, set);
        }
        set.add(onPacket);
        return () => {
          set?.delete(onPacket);
          if (set && set.size === 0) entry.subs.delete(topic);
        };
      },
      publish: (topic: string, payload: Uint8Array): number => {
        const copy = new Uint8Array(payload);
        let delivered = 0;
        for (const [remotePeerId, remote] of this.peers) {
          if (remotePeerId === peerId) continue;
          delivered += 1;
          const listeners = remote.subs.get(topic);
          if (!listeners || listeners.size === 0) continue;
          queueMicrotask(() => {
            for (const fn of Array.from(listeners)) {
              fn(new Uint8Array(copy));
            }
          });
        }
        return delivered;
      },
      onPeerConnected: (handler: () => void): (() => void) => {
        entry.peerConnListeners.add(handler);
        return () => {
          entry.peerConnListeners.delete(handler);
        };
      },
    };
  }

  notifyPeerConnected(targetPeerId: string): void {
    const entry = this.peers.get(targetPeerId);
    if (!entry) return;
    for (const fn of entry.peerConnListeners) fn();
  }
}

function makeSigner(kp: { seedHex: string }): (payload: string) => Promise<string> {
  return async (payload: string) =>
    signEd25519Bytes(kp.seedHex, utf8Encode(`${DOMAIN_ROOM_AUTH_V1}${payload}`));
}

async function signSelfGrant(
  kp: { peerId: string; publicKeyHex: string; seedHex: string },
  roomId: string,
  roomSessionId: string
): Promise<RoomAdmissionGrant> {
  const issuedAt = Date.now();
  const unsigned = {
    version: 1 as const,
    roomId,
    roomSessionId,
    ownerPeerId: kp.peerId,
    ownerPublicKeyHex: kp.publicKeyHex.toLowerCase(),
    peerId: kp.peerId,
    peerPublicKeyHex: kp.publicKeyHex.toLowerCase(),
    issuedAt,
    expiresAt: issuedAt + Math.min(60_000, ROOM_ADMISSION_MAX_TTL_MS),
  };
  const signatureHex = await makeSigner(kp)(buildRoomAdmissionGrantCanonical(unsigned));
  return { ...unsigned, signatureHex };
}

async function waitFor<T>(fn: () => T | undefined | null | false, timeoutMs = 2500): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = fn();
    if (res) return res;
    await new Promise<void>((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for offline LAN condition');
}

describe('100% Offline LAN Mode via Native Rust libp2p mDNS Rendezvous Transport', () => {
  const originalWebSocket = globalThis.WebSocket;

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalWebSocket) {
      globalThis.WebSocket = originalWebSocket;
    } else {
      delete (globalThis as unknown as { WebSocket?: unknown }).WebSocket;
    }
  });

  it('aborts non-existent room probe fast (< 1s) when all external WAN brokers fail DNS offline', async () => {
    const lan = new InMemoryOfflineLanHub();
    const transportA = lan.createTransport('peer_offline_a');

    // Simulate a Wi-Fi LAN router with NO internet: every external WSS dial errors & closes in ~25ms
    class FailingOfflineWebSocket {
      static readonly OPEN = 1;
      readyState = 0;
      binaryType = 'arraybuffer';
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor() {
        setTimeout(() => {
          this.readyState = 3;
          this.onerror?.();
          this.onclose?.();
        }, 25);
      }
      send(): void {}
      close(): void {
        this.readyState = 3;
      }
    }
    globalThis.WebSocket = FailingOfflineWebSocket as unknown as typeof WebSocket;

    const t0 = Date.now();
    const res = await probeRendezvousRoom('sala-inexistente-lan', 'peer_offline_a', {
      timeoutMs: 4500,
      offlineLanTimeoutMs: 400,
      brokers: ['wss://broker-1.invalid/mqtt', 'wss://broker-2.invalid/mqtt'],
      localTransport: transportA,
    });
    const elapsed = Date.now() - t0;

    expect(res.found).toBe(false);
    expect(res.roomMeta).toBeNull();
    // Must complete right after offlineLanTimeoutMs (~400ms), NEVER waiting the 4500ms WAN timeout!
    expect(elapsed).toBeLessThan(1200);
  });

  it('runs complete offline LAN lifecycle: create -> instant LAN probe -> knock -> approve -> reject -> RTC -> owner handoff -> re-entry (zero WebSockets)', async () => {
    const lan = new InMemoryOfflineLanHub();
    const kpOwner = await generateEd25519KeyPair();
    const kpGuestB = await generateEd25519KeyPair();
    const kpGuestC = await generateEd25519KeyPair();

    const transportOwner = lan.createTransport(kpOwner.peerId);
    const transportGuestB = lan.createTransport(kpGuestB.peerId);
    const transportGuestC = lan.createTransport(kpGuestC.peerId);

    // Simulate external WAN brokers hanging indefinitely (e.g. blackholed firewall / no WAN route)
    class HangingWanWebSocket {
      static readonly OPEN = 1;
      readyState = 0;
      binaryType = 'arraybuffer';
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      send(): void {}
      close(): void {
        this.readyState = 3;
      }
    }
    globalThis.WebSocket = HangingWanWebSocket as unknown as typeof WebSocket;

    const password = 'lan-offline-secret-2026';
    const derived = await derivePasswordRoom(password);
    const { roomSessionId, roomSessionKeyHex } = generateRoomSessionSecrets();
    const ownerGrant = await signSelfGrant(kpOwner, derived.roomId, roomSessionId);

    let ownerPending: RoomKnockRequest[] = [];
    const ownerLobby = new RoomLobbyHost({
      roomId: derived.roomId,
      roomName: 'Sala LAN Sem Internet',
      password,
      roomSessionId,
      roomSessionKeyHex,
      ownerPeerId: kpOwner.peerId,
      ownerPublicKeyHex: kpOwner.publicKeyHex,
      ownerName: 'DonoLAN',
      signRoomAuthPayload: makeSigner(kpOwner),
      brokers: ['wss://blackholed-broker.invalid/mqtt'],
      localTransport: transportOwner,
      onRequestsChanged: (reqs) => {
        ownerPending = reqs;
      },
    });

    const ownerRtcReceived: Array<{ from: string; data: RtcSignalPayload }> = [];
    const ownerSeenPeers = new Map<string, PeerPresence>();
    const ownerMesh = new RoomRendezvousMesh({
      localPeerId: kpOwner.peerId,
      localPublicKeyHex: kpOwner.publicKeyHex,
      communityId: derived.roomId,
      roomName: 'Sala LAN Sem Internet',
      password,
      sessionKeyHex: roomSessionKeyHex,
      roomSessionId,
      ownerPeerId: kpOwner.peerId,
      ownerPublicKeyHex: kpOwner.publicKeyHex,
      admissionGrant: ownerGrant,
      signRoomAuthPayload: makeSigner(kpOwner),
      brokers: ['wss://blackholed-broker.invalid/mqtt'],
      localTransport: transportOwner,
      getLocalPresence: () => ({
        peerId: kpOwner.peerId,
        name: 'DonoLAN',
        color: '#5865f2',
        avatar: null,
        communityId: derived.roomId,
        voiceChannel: 'voice-main',
        muted: false,
        deafened: false,
        screenSharing: false,
        micAvailable: true,
        stateSeq: 1,
      }),
      onPeerPresence: (p) => {
        ownerSeenPeers.set(p.peerId, p);
      },
      onPeerOffline: (pid) => {
        ownerSeenPeers.delete(pid);
      },
      onRtcSignal: (from, _cid, data) => {
        ownerRtcReceived.push({ from, data });
      },
    });

    // 1. Both LobbyHost & Mesh are ready IMMEDIATELY via LAN without waiting for blackholed WAN brokers!
    expect(await ownerLobby.waitUntilReady(300)).toBe(true);
    expect(await ownerMesh.waitUntilReady(300)).toBe(true);

    // 2. Guest B probes room offline -> MUST resolve in milliseconds with verified Ed25519 roomMeta!
    const probeT0 = Date.now();
    const probeRes = await probeRendezvousRoom(password, kpGuestB.peerId, {
      timeoutMs: 4500,
      brokers: ['wss://blackholed-broker.invalid/mqtt'],
      localTransport: transportGuestB,
    });
    const probeElapsed = Date.now() - probeT0;
    expect(probeRes.found).toBe(true);
    expect(probeRes.roomName).toBe('Sala LAN Sem Internet');
    expect(probeRes.roomMeta?.ownerPeerId).toBe(kpOwner.peerId);
    expect(probeRes.roomMeta?.requiresApproval).toBe(true);
    expect(probeElapsed).toBeLessThan(800);

    // 3. Guest B knocks -> Owner sees request -> Owner approves -> Guest B receives verified grant & key!
    let approvedB: RoomKnockApprovedResult | null = null;
    const knockB = new RoomKnockClient({
      password,
      roomMeta: probeRes.roomMeta!,
      localPeerId: kpGuestB.peerId,
      localPublicKeyHex: kpGuestB.publicKeyHex,
      localName: 'AmigoLAN',
      localColor: '#23a55a',
      localAvatar: null,
      signRoomAuthPayload: makeSigner(kpGuestB),
      brokers: ['wss://blackholed-broker.invalid/mqtt'],
      localTransport: transportGuestB,
      onApproved: (res) => {
        approvedB = res;
      },
      onRejected: () => {},
      onRoomClosed: () => {},
    });

    await waitFor(() => ownerPending.find((r) => r.peerId === kpGuestB.peerId));
    const grantB = await ownerLobby.approveRequest(kpGuestB.peerId);
    expect(grantB).not.toBeNull();
    await ownerMesh.broadcastMemberAdmitted(grantB!);

    const finalApprovedB = await waitFor(() => approvedB);
    expect(finalApprovedB.roomSessionKeyHex).toBe(roomSessionKeyHex);
    const validGrantB = await verifyRoomAdmissionGrant(finalApprovedB.grant, {
      roomId: derived.roomId,
      roomSessionId,
      ownerPeerId: kpOwner.peerId,
      ownerPublicKeyHex: kpOwner.publicKeyHex,
      peerId: kpGuestB.peerId,
    });
    expect(validGrantB).toBe(true);
    await knockB.destroy();

    // 4. Guest C knocks -> Owner rejects -> Guest C receives signed rejection offline!
    let rejectedC: string | null | undefined;
    const knockC = new RoomKnockClient({
      password,
      roomMeta: probeRes.roomMeta!,
      localPeerId: kpGuestC.peerId,
      localPublicKeyHex: kpGuestC.publicKeyHex,
      localName: 'IntrusoLAN',
      localColor: '#f23f43',
      localAvatar: null,
      signRoomAuthPayload: makeSigner(kpGuestC),
      brokers: [],
      localTransport: transportGuestC,
      onApproved: () => {},
      onRejected: (reason) => {
        rejectedC = reason ?? 'rejected';
      },
      onRoomClosed: () => {},
    });

    await waitFor(() => ownerPending.find((r) => r.peerId === kpGuestC.peerId));
    await ownerLobby.rejectRequest(kpGuestC.peerId, 'Não autorizado na LAN');
    expect(await waitFor(() => rejectedC)).toBe('Não autorizado na LAN');
    await knockC.destroy();

    // 5. Guest B joins RoomRendezvousMesh offline -> mutual admission + WebRTC SDP signaling over LAN!
    let guestBOwnerChange: RoomOwnerChangedEvent | null = null;
    const guestBMesh = new RoomRendezvousMesh({
      localPeerId: kpGuestB.peerId,
      localPublicKeyHex: kpGuestB.publicKeyHex,
      communityId: derived.roomId,
      roomName: 'Sala LAN Sem Internet',
      password,
      sessionKeyHex: finalApprovedB.roomSessionKeyHex,
      roomSessionId,
      ownerPeerId: kpOwner.peerId,
      ownerPublicKeyHex: kpOwner.publicKeyHex,
      admissionGrant: finalApprovedB.grant,
      signRoomAuthPayload: makeSigner(kpGuestB),
      brokers: [],
      localTransport: transportGuestB,
      onOwnerChanged: (ev) => {
        guestBOwnerChange = ev;
      },
      getLocalPresence: () => ({
        peerId: kpGuestB.peerId,
        name: 'AmigoLAN',
        color: '#23a55a',
        avatar: null,
        communityId: derived.roomId,
        voiceChannel: 'voice-main',
        muted: false,
        deafened: false,
        screenSharing: false,
        micAvailable: true,
        stateSeq: 1,
      }),
      onPeerPresence: () => {},
      onPeerOffline: () => {},
      onRtcSignal: () => {},
    });

    await waitFor(() => ownerMesh.isPeerAdmitted(kpGuestB.peerId) && guestBMesh.isPeerAdmitted(kpOwner.peerId));
    await guestBMesh.sendRtcSignal(kpOwner.peerId, {
      type: 'offer',
      description: { type: 'offer', sdp: 'v=0\r\nlan-offline-sdp' },
    });
    await waitFor(() => ownerRtcReceived.find((s) => s.from === kpGuestB.peerId));
    expect(ownerRtcReceived[0]?.data.description?.sdp).toBe('v=0\r\nlan-offline-sdp');

    // 6. Owner A leaves offline -> automatic Owner Handoff promotes Guest B -> Owner A re-probes Guest B offline!
    const handoffEv = await ownerMesh.handoffOwnershipBeforeLeaving();
    expect(handoffEv?.newOwnerPeerId).toBe(kpGuestB.peerId);
    await ownerLobby.destroy({
      sendRoomClosed: false,
      ownerHandoff: handoffEv?.handoffEnvelope ?? null,
    });
    await ownerMesh.destroy();

    const promotedB = await waitFor(() => guestBOwnerChange);
    expect(promotedB.isLocalOwner).toBe(true);
    expect(promotedB.newOwnerPeerId).toBe(kpGuestB.peerId);

    const newOwnerLobbyB = new RoomLobbyHost({
      roomId: derived.roomId,
      roomName: 'Sala LAN Sem Internet',
      password,
      roomSessionId,
      roomSessionKeyHex,
      ownerPeerId: kpGuestB.peerId,
      ownerPublicKeyHex: kpGuestB.publicKeyHex,
      ownerName: 'AmigoLAN',
      signRoomAuthPayload: makeSigner(kpGuestB),
      brokers: [],
      localTransport: transportGuestB,
      onRequestsChanged: () => {},
    });
    expect(await newOwnerLobbyB.waitUntilReady(300)).toBe(true);

    // Original Owner A returns offline and immediately discovers Guest B as the verified Owner!
    const reProbe = await probeRendezvousRoom(password, kpOwner.peerId, {
      timeoutMs: 3000,
      brokers: [],
      localTransport: transportOwner,
    });
    expect(reProbe.found).toBe(true);
    expect(reProbe.roomMeta?.ownerPeerId).toBe(kpGuestB.peerId);
    expect(reProbe.roomMeta?.ownerName).toBe('AmigoLAN');

    await newOwnerLobbyB.destroy({ sendRoomClosed: true });
    await guestBMesh.destroy();
  });

  it('wires native Rust libp2p rendezvous commands and events cleanly across protocol, platform, UI, and src-tauri', () => {
    const desktopBridge = readFileSync(resolve(ROOT, 'packages/platform/src/desktop.ts'), 'utf8');
    const controller = readUiControllersSource();
    const libRs = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/src/lib.rs'), 'utf8');
    const commandsRs = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/src/commands.rs'), 'utf8');
    const nodeRs = readFileSync(resolve(ROOT, 'crates/network/src/node.rs'), 'utf8');

    expect(TAURI_EVENTS.RENDEZVOUS_PACKET).toBe('ridisc://rendezvous-packet');
    expect(desktopBridge).toContain('subscribe_rendezvous_topic');
    expect(desktopBridge).toContain('unsubscribe_rendezvous_topic');
    expect(desktopBridge).toContain('publish_rendezvous_packet');
    expect(desktopBridge).toContain('TAURI_EVENTS.RENDEZVOUS_PACKET');

    expect(controller).toContain('localRendezvousTransport');
    expect(controller).toContain("bridge.on('rendezvous-packet'");
    expect(controller).toContain('localTransport: localRendezvousTransport');

    expect(libRs).toContain('NetworkEvent::RendezvousPacketReceived');
    expect(libRs).toContain('ridisc://rendezvous-packet');
    expect(libRs).toContain('commands::subscribe_rendezvous_topic');
    expect(libRs).toContain('commands::unsubscribe_rendezvous_topic');
    expect(libRs).toContain('commands::publish_rendezvous_packet');

    expect(commandsRs).toContain('pub async fn subscribe_rendezvous_topic');
    expect(commandsRs).toContain('pub async fn unsubscribe_rendezvous_topic');
    expect(commandsRs).toContain('pub async fn publish_rendezvous_packet');

    expect(nodeRs).toContain('DialOpts::peer_id(pid).addresses(addrs).build()');
    expect(nodeRs).toContain('DirectRequest::RendezvousPacket');
    expect(nodeRs).toContain('GossipPayload::RendezvousPacket');
  });
});
