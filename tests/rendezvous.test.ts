import { afterEach, describe, expect, it } from 'vitest';
import { RoomRendezvousMesh, probeRendezvousRoom } from '@ridisc/core';
import type { PeerPresence, RtcSignalPayload } from '@ridisc/protocol';

/**
 * In-memory spec-compliant MQTT-over-WebSocket broker simulator so unit tests
 * verify real AES-256-GCM E2E encryption, opaque topic derivation, multi-broker
 * deduplication, hello/presence handshake, rtc-signal routing, and wrong-password
 * rejection deterministically without flaky external network requirements.
 */
interface SubRecord {
  ws: MockBrokerWebSocket;
  topic: string;
}

const brokerSubs = new Map<string, Set<SubRecord>>();
const observedTopics = new Set<string>();
const observedPayloads: Uint8Array[] = [];

function decodeMqttVarInt(buf: Uint8Array, start: number): { value: number; lenBytes: number } {
  let multiplier = 1;
  let value = 0;
  let lenBytes = 0;
  while (start + lenBytes < buf.length && lenBytes < 4) {
    const b = buf[start + lenBytes] ?? 0;
    value += (b & 0x7f) * multiplier;
    lenBytes += 1;
    if ((b & 0x80) === 0) break;
    multiplier *= 128;
  }
  return { value, lenBytes };
}

function encodeVarInt(value: number): number[] {
  const bytes: number[] = [];
  let x = value;
  do {
    let encoded = x & 0x7f;
    x >>= 7;
    if (x > 0) encoded |= 0x80;
    bytes.push(encoded);
  } while (x > 0);
  return bytes;
}

class MockBrokerWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly url: string;
  readyState = MockBrokerWebSocket.CONNECTING;
  binaryType: BinaryType = 'arraybuffer';
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;

  private mySubs: SubRecord[] = [];

  constructor(url: string) {
    this.url = url;
    setTimeout(() => {
      if (this.readyState !== MockBrokerWebSocket.CONNECTING) return;
      this.readyState = MockBrokerWebSocket.OPEN;
      this.onopen?.(new Event('open'));
    }, 5);
  }

  private emitBytes(bytes: Uint8Array): void {
    if (this.readyState !== MockBrokerWebSocket.OPEN) return;
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    this.onmessage?.({ data: copy.buffer } as MessageEvent);
  }

  send(data: Uint8Array | ArrayBuffer): void {
    if (this.readyState !== MockBrokerWebSocket.OPEN) return;
    const raw = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (raw.length < 2) return;
    const packetType = (raw[0] ?? 0) >> 4;
    const { value: remLen, lenBytes } = decodeMqttVarInt(raw, 1);
    const bodyStart = 1 + lenBytes;
    const bodyEnd = bodyStart + remLen;

    if (packetType === 1) {
      // CONNECT -> CONNACK(0)
      queueMicrotask(() => this.emitBytes(new Uint8Array([0x20, 0x02, 0x00, 0x00])));
    } else if (packetType === 8) {
      // SUBSCRIBE -> register + SUBACK
      const pidHi = raw[bodyStart] ?? 0;
      const pidLo = raw[bodyStart + 1] ?? 0;
      const tLen = ((raw[bodyStart + 2] ?? 0) << 8) | (raw[bodyStart + 3] ?? 0);
      const topic = new TextDecoder().decode(raw.slice(bodyStart + 4, bodyStart + 4 + tLen));
      observedTopics.add(topic);

      let set = brokerSubs.get(this.url);
      if (!set) {
        set = new Set();
        brokerSubs.set(this.url, set);
      }
      const rec: SubRecord = { ws: this, topic };
      set.add(rec);
      this.mySubs.push(rec);

      queueMicrotask(() =>
        this.emitBytes(new Uint8Array([0x90, 0x03, pidHi, pidLo, 0x00]))
      );
    } else if (packetType === 3) {
      // PUBLISH -> fan out to all subscribers on same broker + same topic
      const tLen = ((raw[bodyStart] ?? 0) << 8) | (raw[bodyStart + 1] ?? 0);
      const topicBytes = raw.slice(bodyStart + 2, bodyStart + 2 + tLen);
      const topic = new TextDecoder().decode(topicBytes);
      const payload = raw.slice(bodyStart + 2 + tLen, bodyEnd);
      observedTopics.add(topic);
      observedPayloads.push(payload);

      const header = new Uint8Array([0x30, ...encodeVarInt(2 + topicBytes.length + payload.length)]);
      const frame = new Uint8Array(header.length + 2 + topicBytes.length + payload.length);
      frame.set(header, 0);
      frame[header.length] = (topicBytes.length >> 8) & 0xff;
      frame[header.length + 1] = topicBytes.length & 0xff;
      frame.set(topicBytes, header.length + 2);
      frame.set(payload, header.length + 2 + topicBytes.length);

      const subs = brokerSubs.get(this.url);
      if (subs) {
        for (const sub of subs) {
          if (sub.topic === topic) {
            queueMicrotask(() => sub.ws.emitBytes(frame));
          }
        }
      }
    } else if (packetType === 12) {
      // PINGREQ -> PINGRESP
      queueMicrotask(() => this.emitBytes(new Uint8Array([0xd0, 0x00])));
    }
  }

  close(): void {
    if (this.readyState === MockBrokerWebSocket.CLOSED) return;
    this.readyState = MockBrokerWebSocket.CLOSED;
    const set = brokerSubs.get(this.url);
    if (set) {
      for (const rec of this.mySubs) set.delete(rec);
    }
    this.mySubs = [];
    this.onclose?.({} as CloseEvent);
  }
}

const origWebSocket = globalThis.WebSocket;

afterEach(() => {
  globalThis.WebSocket = origWebSocket;
  brokerSubs.clear();
  observedTopics.clear();
  observedPayloads.length = 0;
});

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

describe('RoomRendezvousMesh E2E-encrypted decentralized discovery & signaling', () => {
  it('discovers 2 peers with same password, deduplicates 3 brokers, routes WebRTC SDP, and isolates wrong password', async () => {
    globalThis.WebSocket = MockBrokerWebSocket as unknown as typeof WebSocket;

    const brokers = [
      'wss://mock-broker-1.local/mqtt',
      'wss://mock-broker-2.local/mqtt',
      'wss://mock-broker-3.local/mqtt',
    ];
    const secretPassword = 'minha-senha-ultra-secreta-2026';

    const aliceSeenPeers: { presence: PeerPresence; addrs: string[] }[] = [];
    const bobSeenPeers: { presence: PeerPresence; addrs: string[] }[] = [];
    const eveSeenPeers: PeerPresence[] = [];
    const bobSignals: { from: string; data: RtcSignalPayload }[] = [];
    const eveSignals: RtcSignalPayload[] = [];
    const aliceOffline: { peer: string; reason?: string }[] = [];

    const alice = new RoomRendezvousMesh({
      localPeerId: 'peer_alice_001',
      communityId: 'room_xyz',
      password: secretPassword,
      brokers,
      getLocalPresence: () => ({
        peerId: 'peer_alice_001',
        name: 'Alice',
        color: '#5865f2',
        avatar: null,
        communityId: 'room_xyz',
        voiceChannel: 'voz-principal',
        muted: false,
        deafened: false,
        screenSharing: false,
        micAvailable: true,
        stateSeq: 2,
        listenAddrs: ['/ip4/203.0.113.10/udp/4001/quic-v1/p2p/peer_alice_001'],
      }),
      onPeerPresence: (presence, addrs) => aliceSeenPeers.push({ presence, addrs }),
      onPeerOffline: (peer, reason) => aliceOffline.push({ peer, reason }),
      onRtcSignal: () => {},
    });

    await waitFor(() => alice.getConnectedBrokerCount() === brokers.length);
    const aliceSockets = Array.from(brokerSubs.values()).flatMap(subs => Array.from(subs, sub => sub.ws));

    // Eve uses a WRONG password on the exact same brokers
    const eve = new RoomRendezvousMesh({
      localPeerId: 'peer_eve_999',
      communityId: 'room_other',
      password: 'senha-errada-qualquer',
      brokers,
      getLocalPresence: () => ({
        peerId: 'peer_eve_999',
        name: 'Eve',
        color: '#ff0000',
        avatar: null,
        communityId: 'room_other',
        voiceChannel: 'voz-principal',
        muted: false,
        deafened: false,
        screenSharing: false,
        micAvailable: true,
        stateSeq: 1,
      }),
      onPeerPresence: (presence) => eveSeenPeers.push(presence),
      onPeerOffline: () => {},
      onRtcSignal: (_from, _cid, data) => eveSignals.push(data),
    });

    await alice.waitUntilReady(1000);
    await eve.waitUntilReady(1000);
    expect(alice.getConnectedBrokerCount()).toBe(3);

    // Bob joins AFTER Alice is already in the room
    const bob = new RoomRendezvousMesh({
      localPeerId: 'peer_bob_002',
      communityId: 'room_xyz',
      password: secretPassword,
      brokers,
      getLocalPresence: () => ({
        peerId: 'peer_bob_002',
        name: 'Bob',
        color: '#23a55a',
        avatar: null,
        communityId: 'room_xyz',
        voiceChannel: 'voz-principal',
        muted: false,
        deafened: false,
        screenSharing: false,
        micAvailable: true,
        stateSeq: 1,
        listenAddrs: ['/ip6/2001:db8::2/udp/4002/quic-v1/p2p/peer_bob_002'],
      }),
      onPeerPresence: (presence, addrs) => bobSeenPeers.push({ presence, addrs }),
      onPeerOffline: () => {},
      onRtcSignal: (from, _cid, data) => bobSignals.push({ from, data }),
    });

    await waitFor(() => aliceSeenPeers.length >= 1 && bobSeenPeers.length >= 1);

    expect(aliceSeenPeers[0]?.presence.peerId).toBe('peer_bob_002');
    expect(aliceSeenPeers[0]?.presence.voiceChannel).toBe('voz-principal');
    expect(aliceSeenPeers[0]?.addrs).toEqual([
      '/ip6/2001:db8::2/udp/4002/quic-v1/p2p/peer_bob_002',
    ]);

    expect(bobSeenPeers[0]?.presence.peerId).toBe('peer_alice_001');
    expect(bobSeenPeers[0]?.presence.name).toBe('Alice');
    expect(bobSeenPeers[0]?.addrs).toEqual([
      '/ip4/203.0.113.10/udp/4001/quic-v1/p2p/peer_alice_001',
    ]);

    // Alice sends a WebRTC SDP offer across all 3 brokers -> Bob MUST receive it ONCE (deduped!)
    const sent = await alice.sendRtcSignal('peer_bob_002', {
      type: 'description',
      description: { type: 'offer', sdp: 'v=0\r\ns=RiDiscE2E\r\n' },
      _sid: 'sig_001',
    });
    expect(sent).toBe(true);

    await waitFor(() => bobSignals.length >= 1);
    // Give all 3 brokers time to deliver duplicates and confirm dedup kept count at 1
    await new Promise((r) => setTimeout(r, 60));
    expect(bobSignals).toHaveLength(1);
    expect(bobSignals[0]?.from).toBe('peer_alice_001');
    expect(bobSignals[0]?.data._sid).toBe('sig_001');

    // Privacy check: brokers NEVER saw plaintext password or SDP text
    for (const t of observedTopics) {
      expect(t).not.toContain(secretPassword);
      expect(t).toMatch(/^ridisc\/r2\/[0-9a-f]{32}$/);
    }
    for (const p of observedPayloads) {
      const asAscii = new TextDecoder().decode(p);
      expect(asAscii).not.toContain('RiDiscE2E');
      expect(asAscii).not.toContain('Alice');
      expect(asAscii).not.toContain(secretPassword);
    }

    // Wrong-password peer (Eve) saw ZERO presences and ZERO signals
    expect(eveSeenPeers).toHaveLength(0);
    expect(eveSignals).toHaveLength(0);

    // Alice's MQTT sockets disconnect together. Queue a new signal before reconnecting.
    for (const socket of aliceSockets) socket.close();
    expect(alice.getConnectedBrokerCount()).toBe(0);
    const afterDisconnect = alice.sendRtcSignal('peer_bob_002', { type: 'candidate', _sid: 'reconnect-ice' });
    alice.reconnectNow();
    expect(await afterDisconnect).toBe(true);
    await waitFor(() => bobSignals.some(signal => signal.data._sid === 'reconnect-ice'));
    expect(bobSignals.filter(signal => signal.data._sid === 'reconnect-ice')).toHaveLength(1);

    // Bob leaves gracefully -> Alice receives offline event
    await bob.destroy();
    await waitFor(() => aliceOffline.some(record => record.peer === 'peer_bob_002'));
    expect(aliceOffline).toContainEqual({ peer: 'peer_bob_002', reason: 'bye' });

    await alice.destroy();
    await eve.destroy();
  });

  it('probeRendezvousRoom rejects non-existent passwords and finds created rooms with their roomName', async () => {
    globalThis.WebSocket = MockBrokerWebSocket as unknown as typeof WebSocket;

    const brokers = [
      'wss://mock-probe-1.local/mqtt',
      'wss://mock-probe-2.local/mqtt',
    ];

    // 1. Before any room is created, probing MUST return found: false
    const notFound = await probeRendezvousRoom('senha-que-ninguem-criou', 'peer_bob_probe', {
      timeoutMs: 850,
      brokers,
    });
    expect(notFound.found).toBe(false);
    expect(notFound.roomName).toBeNull();

    // 2. Alice creates the room "Call do Richard" with password "sala-criada-2026"
    const host = new RoomRendezvousMesh({
      localPeerId: 'peer_alice_host',
      communityId: 'pw_created_01',
      roomName: 'Call do Richard',
      password: 'sala-criada-2026',
      brokers,
      getLocalPresence: () => ({
        peerId: 'peer_alice_host',
        name: 'Alice',
        color: '#5865f2',
        avatar: null,
        communityId: 'pw_created_01',
        voiceChannel: 'voz-principal',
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
    await host.waitUntilReady(1000);

    // 3. Bob probes with the CORRECT password -> finds the created room & its real roomName!
    const found = await probeRendezvousRoom('sala-criada-2026', 'peer_bob_probe', {
      timeoutMs: 1500,
      brokers,
    });
    expect(found.found).toBe(true);
    expect(found.roomName).toBe('Call do Richard');
    expect(found.hostPeerId).toBe('peer_alice_host');

    // 4. Bob probes with a WRONG password -> still returns found: false!
    const wrong = await probeRendezvousRoom('outra-senha-errada', 'peer_bob_probe', {
      timeoutMs: 850,
      brokers,
    });
    expect(wrong.found).toBe(false);

    await host.destroy();
  });
});
