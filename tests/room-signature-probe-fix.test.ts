import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RENDEZVOUS_BROKERS,
  RoomLobbyHost,
  RoomRendezvousMesh,
  probeRendezvousRoom,
} from '../packages/core/src/index.js';
import { readUiControllersSource } from './helpers.ts';
import {
  DOMAIN_ROOM_AUTH_V1,
  derivePasswordRoom,
  generateEd25519KeyPair,
  generateRoomSessionSecrets,
  signEd25519Bytes,
  utf8Encode,
} from '../packages/protocol/src/index.js';

const ROOT = resolve(__dirname, '..');

function encodeVarInt(v: number): number[] {
  const out: number[] = [];
  let x = v;
  do {
    let b = x & 0x7f;
    x >>= 7;
    if (x > 0) b |= 0x80;
    out.push(b);
  } while (x > 0);
  return out;
}

class InMemoryMqttBroker {
  private readonly subs = new Map<string, Set<MockMqttWebSocket>>();
  readonly openSockets = new Set<MockMqttWebSocket>();

  subscribe(topic: string, ws: MockMqttWebSocket): void {
    let set = this.subs.get(topic);
    if (!set) {
      set = new Set();
      this.subs.set(topic, set);
    }
    set.add(ws);
  }

  unsubscribeAll(ws: MockMqttWebSocket): void {
    this.openSockets.delete(ws);
    for (const [topic, set] of this.subs) {
      set.delete(ws);
      if (set.size === 0) this.subs.delete(topic);
    }
  }

  publish(topic: string, rawPacket: Uint8Array): void {
    const targets = this.subs.get(topic);
    if (!targets) return;
    for (const ws of Array.from(targets)) {
      if (ws.readyState === MockMqttWebSocket.OPEN) {
        const copy = new Uint8Array(rawPacket);
        queueMicrotask(() => {
          if (ws.readyState === MockMqttWebSocket.OPEN) {
            ws.onmessage?.({ data: copy.buffer } as MessageEvent);
          }
        });
      }
    }
  }
}

let activeBroker = new InMemoryMqttBroker();

class MockMqttWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = MockMqttWebSocket.CONNECTING;
  binaryType = 'arraybuffer';
  onopen: (() => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  private readonly broker = activeBroker;

  constructor(_url: string, _protocol?: string | string[]) {
    queueMicrotask(() => {
      if (this.readyState !== MockMqttWebSocket.CONNECTING) return;
      this.readyState = MockMqttWebSocket.OPEN;
      this.broker.openSockets.add(this);
      this.onopen?.();
    });
  }

  send(data: ArrayBuffer | Uint8Array): void {
    if (this.readyState !== MockMqttWebSocket.OPEN) return;
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (bytes.length < 2) return;
    const packetType = bytes[0]! >> 4;

    if (packetType === 1) {
      queueMicrotask(() => {
        if (this.readyState === MockMqttWebSocket.OPEN) {
          this.onmessage?.({ data: new Uint8Array([0x20, 0x02, 0x00, 0x00]).buffer } as MessageEvent);
        }
      });
    } else if (packetType === 8) {
      let idx = 1;
      while (idx < bytes.length && (bytes[idx]! & 0x80) !== 0) idx += 1;
      idx += 1;
      const pidHi = bytes[idx] ?? 0;
      const pidLo = bytes[idx + 1] ?? 1;
      const topicLen = ((bytes[idx + 2] ?? 0) << 8) | (bytes[idx + 3] ?? 0);
      const topic = new TextDecoder().decode(bytes.subarray(idx + 4, idx + 4 + topicLen));
      this.broker.subscribe(topic, this);
      queueMicrotask(() => {
        if (this.readyState === MockMqttWebSocket.OPEN) {
          this.onmessage?.({
            data: new Uint8Array([0x90, 0x03, pidHi, pidLo, 0x00]).buffer,
          } as MessageEvent);
        }
      });
    } else if (packetType === 3) {
      let idx = 1;
      let mult = 1;
      let remLen = 0;
      while (idx < bytes.length) {
        const b = bytes[idx++]!;
        remLen += (b & 0x7f) * mult;
        if ((b & 0x80) === 0) break;
        mult *= 128;
      }
      const body = bytes.subarray(idx, idx + remLen);
      const topicLen = ((body[0] ?? 0) << 8) | (body[1] ?? 0);
      const topic = new TextDecoder().decode(body.subarray(2, 2 + topicLen));
      const payload = body.subarray(2 + topicLen);
      const topicBytes = new TextEncoder().encode(topic);
      const outBodyLen = 2 + topicBytes.length + payload.length;
      const out = new Uint8Array([
        0x30,
        ...encodeVarInt(outBodyLen),
        (topicBytes.length >> 8) & 0xff,
        topicBytes.length & 0xff,
        ...topicBytes,
        ...payload,
      ]);
      this.broker.publish(topic, out);
    } else if (packetType === 14) {
      this.close();
    }
  }

  close(): void {
    if (this.readyState === MockMqttWebSocket.CLOSED) return;
    this.readyState = MockMqttWebSocket.CLOSED;
    this.broker.unsubscribeAll(this);
    this.onclose?.();
  }
}

describe('Room creator signature verification & probe reliability fixes', () => {
  const origWebSocket = globalThis.WebSocket;

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = origWebSocket;
    activeBroker = new InMemoryMqttBroker();
  });

  it('prefers Owner Ed25519-signed roomMeta even when an unsigned/legacy peer answers first', async () => {
    globalThis.WebSocket = MockMqttWebSocket as unknown as typeof WebSocket;
    activeBroker = new InMemoryMqttBroker();
    const brokers = ['wss://mock-sig-priority.local/mqtt'];

    const owner = await generateEd25519KeyPair();
    const legacy = await generateEd25519KeyPair();
    const guest = await generateEd25519KeyPair();
    const password = 'senha-prioridade-assinatura';
    const derived = await derivePasswordRoom(password);
    const { roomSessionId, roomSessionKeyHex } = generateRoomSessionSecrets();

    // Legacy peer answers `probe` IMMEDIATELY with an unsigned `probe-ack` (roomMeta = null)
    const legacyMesh = new RoomRendezvousMesh({
      localPeerId: legacy.peerId,
      communityId: derived.roomId,
      roomName: 'Legacy Peer',
      password,
      brokers,
      getLocalPresence: () => ({
        peerId: legacy.peerId,
        name: 'Legacy',
        color: '#23a55a',
        avatar: null,
        communityId: derived.roomId,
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
    await legacyMesh.waitUntilReady(1000);

    // Real Owner signs with a slight delay (simulating Tauri IPC signing slower than legacy echo)
    const host = new RoomLobbyHost({
      roomId: derived.roomId,
      roomName: 'Sala Oficial',
      password,
      roomSessionId,
      roomSessionKeyHex,
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      ownerName: 'Criador',
      brokers,
      signRoomAuthPayload: async (canonical) => {
        await new Promise((r) => setTimeout(r, 80));
        return signEd25519Bytes(owner.seedHex, utf8Encode(`${DOMAIN_ROOM_AUTH_V1}${canonical}`));
      },
      onRequestsChanged: () => {},
    });
    await host.waitUntilReady(1000);

    const probe = await probeRendezvousRoom(password, guest.peerId, {
      timeoutMs: 2500,
      brokers,
    });

    expect(probe.found).toBe(true);
    expect(probe.roomMeta).not.toBeNull();
    expect(probe.roomMeta?.ownerPeerId).toBe(owner.peerId);
    expect(probe.roomMeta?.roomSessionId).toBe(roomSessionId);
    expect(probe.roomName).toBe('Sala Oficial');

    await host.destroy();
    await legacyMesh.destroy();
  });

  it('retries probe automatically when Owner RoomLobbyHost finishes subscribing slightly after Guest probes', async () => {
    globalThis.WebSocket = MockMqttWebSocket as unknown as typeof WebSocket;
    activeBroker = new InMemoryMqttBroker();
    const brokers = ['wss://mock-probe-retry.local/mqtt'];

    const owner = await generateEd25519KeyPair();
    const guest = await generateEd25519KeyPair();
    const password = 'senha-retry-owner-atrasado';
    const derived = await derivePasswordRoom(password);
    const { roomSessionId, roomSessionKeyHex } = generateRoomSessionSecrets();

    // Guest starts probing FIRST (initial probe goes out while Owner is still connecting!)
    const probePromise = probeRendezvousRoom(password, guest.peerId, {
      timeoutMs: 1500,
      brokers,
    });

    await new Promise((r) => setTimeout(r, 150));

    // Owner's RoomLobbyHost connects 150ms later -> catches Guest's automatic retry probe!
    const host = new RoomLobbyHost({
      roomId: derived.roomId,
      roomName: 'Sala Recém-Criada',
      password,
      roomSessionId,
      roomSessionKeyHex,
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      ownerName: 'Criador',
      brokers,
      signRoomAuthPayload: (canonical) =>
        signEd25519Bytes(owner.seedHex, utf8Encode(`${DOMAIN_ROOM_AUTH_V1}${canonical}`)),
      onRequestsChanged: () => {},
    });

    const probe = await probePromise;
    expect(probe.found).toBe(true);
    expect(probe.roomMeta?.ownerPeerId).toBe(owner.peerId);
    expect(probe.roomMeta?.roomSessionId).toBe(roomSessionId);

    await host.destroy();
  });

  it('RoomLobbyHost.reconnectNow() immediately restores signed probe-ack after socket drop', async () => {
    globalThis.WebSocket = MockMqttWebSocket as unknown as typeof WebSocket;
    activeBroker = new InMemoryMqttBroker();
    const brokers = ['wss://mock-lobby-reconnect.local/mqtt'];

    const owner = await generateEd25519KeyPair();
    const guest = await generateEd25519KeyPair();
    const password = 'senha-lobby-reconnect';
    const derived = await derivePasswordRoom(password);
    const { roomSessionId, roomSessionKeyHex } = generateRoomSessionSecrets();

    const host = new RoomLobbyHost({
      roomId: derived.roomId,
      roomName: 'Sala Reconectada',
      password,
      roomSessionId,
      roomSessionKeyHex,
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      ownerName: 'Criador',
      brokers,
      signRoomAuthPayload: (canonical) =>
        signEd25519Bytes(owner.seedHex, utf8Encode(`${DOMAIN_ROOM_AUTH_V1}${canonical}`)),
      onRequestsChanged: () => {},
    });
    await host.waitUntilReady(1000);

    // Simulate OS sleep / network blip closing all Owner broker sockets
    for (const ws of Array.from(activeBroker.openSockets)) {
      ws.close();
    }

    // Immediate recovery via reconnectNow() (no waiting for exponential backoff!)
    host.reconnectNow();
    expect(await host.waitUntilReady(1000)).toBe(true);

    const probe = await probeRendezvousRoom(password, guest.peerId, {
      timeoutMs: 1200,
      brokers,
    });
    expect(probe.found).toBe(true);
    expect(probe.roomMeta?.ownerPeerId).toBe(owner.peerId);

    await host.destroy();
  });

  it('removes the premature 1400ms lanGraceTimer abort and wires roomLobbyHost.reconnectNow() in app-controller.ts', () => {
    const ctrl = readUiControllersSource();

    // Premature 1400ms LAN grace timer that killed WAN Ed25519 probe before MQTT RTT must be gone
    expect(ctrl).not.toContain('lanGraceTimer');
    // LAN-confirmed room retries WAN probe up to 2 times instead of failing immediately without roomMeta
    expect(ctrl).toMatch(/if\s*\(lanFound\s*\|\|\s*wanRes\.found\)\s*\{[\s\S]{0,600}probeRendezvousRoom\(password,\s*state\.peerId/);
    // Owner's RoomLobbyHost starts IMMEDIATELY in selectCommunity before joinVoiceChannel()
    expect(ctrl).toMatch(
      /resolvedAuth\.isOwner[\s\S]{0,200}startOwnerLobbyHost\(resolvedAuth\)[\s\S]{0,3000}await joinVoiceChannel\(firstVoice\)/
    );
    // RoomLobbyHost & RoomKnockClient are reconnected alongside RoomRendezvousMesh on wake/online/reconnect
    expect(ctrl).toContain('roomLobbyHost?.reconnectNow();');
    expect(ctrl).toContain('roomKnockClient?.reconnectNow();');
  });

  it('includes 4 independent public WSS MQTT brokers including fast broker-cn.emqx.io fallback', () => {
    expect(DEFAULT_RENDEZVOUS_BROKERS.length).toBeGreaterThanOrEqual(4);
    expect(DEFAULT_RENDEZVOUS_BROKERS).toContain('wss://broker-cn.emqx.io:8084/mqtt');
  });

  it('retries transient RoomLobbyHost signing failure once and still returns verified roomMeta', async () => {
    globalThis.WebSocket = MockMqttWebSocket as unknown as typeof WebSocket;
    activeBroker = new InMemoryMqttBroker();
    const brokers = ['wss://mock-sign-retry.local/mqtt'];

    const owner = await generateEd25519KeyPair();
    const guest = await generateEd25519KeyPair();
    const password = 'senha-sign-retry-transiente';
    const derived = await derivePasswordRoom(password);
    const { roomSessionId, roomSessionKeyHex } = generateRoomSessionSecrets();

    let signCalls = 0;
    const host = new RoomLobbyHost({
      roomId: derived.roomId,
      roomName: 'Sala Resiliente',
      password,
      roomSessionId,
      roomSessionKeyHex,
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      ownerName: 'Criador',
      brokers,
      signRoomAuthPayload: async (canonical) => {
        signCalls += 1;
        if (signCalls === 1) {
          throw new Error('Transient IPC busy');
        }
        return signEd25519Bytes(owner.seedHex, utf8Encode(`${DOMAIN_ROOM_AUTH_V1}${canonical}`));
      },
      onRequestsChanged: () => {},
    });
    await host.waitUntilReady(1000);

    const probe = await probeRendezvousRoom(password, guest.peerId, {
      timeoutMs: 1500,
      brokers,
    });
    expect(signCalls).toBeGreaterThanOrEqual(2);
    expect(probe.found).toBe(true);
    expect(probe.roomMeta?.ownerPeerId).toBe(owner.peerId);
    expect(host.getRoomSessionId()).toBe(roomSessionId);

    await host.destroy();
  });

  it('detects zombie MQTT sockets missing PINGRESP and reconnects automatically', async () => {
    vi.useFakeTimers();
    let openedCount = 0;
    let closedCount = 0;
    let firstSocketZombie = true;

    class ZombieCapableMqttSocket {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;

      readyState = ZombieCapableMqttSocket.CONNECTING;
      binaryType = 'arraybuffer';
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      private readonly ignorePings: boolean;

      constructor(_url: string, _protocol?: string | string[]) {
        openedCount += 1;
        this.ignorePings = firstSocketZombie;
        firstSocketZombie = false;
        queueMicrotask(() => {
          if (this.readyState !== ZombieCapableMqttSocket.CONNECTING) return;
          this.readyState = ZombieCapableMqttSocket.OPEN;
          this.onopen?.();
        });
      }

      send(data: ArrayBuffer | Uint8Array): void {
        if (this.readyState !== ZombieCapableMqttSocket.OPEN) return;
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        const packetType = bytes[0]! >> 4;
        if (packetType === 1) {
          queueMicrotask(() => {
            this.onmessage?.({ data: new Uint8Array([0x20, 0x02, 0x00, 0x00]).buffer } as MessageEvent);
          });
        } else if (packetType === 8) {
          let idx = 1;
          while (idx < bytes.length && (bytes[idx]! & 0x80) !== 0) idx += 1;
          idx += 1;
          const pidHi = bytes[idx] ?? 0;
          const pidLo = bytes[idx + 1] ?? 1;
          queueMicrotask(() => {
            this.onmessage?.({
              data: new Uint8Array([0x90, 0x03, pidHi, pidLo, 0x00]).buffer,
            } as MessageEvent);
          });
        } else if (packetType === 12) {
          // PINGREQ: first socket acts as a silent NAT-blackholed zombie; second responds with PINGRESP
          if (!this.ignorePings) {
            queueMicrotask(() => {
              this.onmessage?.({ data: new Uint8Array([0xd0, 0x00]).buffer } as MessageEvent);
            });
          }
        } else if (packetType === 14) {
          this.close();
        }
      }

      close(): void {
        if (this.readyState === ZombieCapableMqttSocket.CLOSED) return;
        this.readyState = ZombieCapableMqttSocket.CLOSED;
        closedCount += 1;
        this.onclose?.();
      }
    }

    globalThis.WebSocket = ZombieCapableMqttSocket as unknown as typeof WebSocket;

    const owner = await generateEd25519KeyPair();
    const password = 'senha-zombie-watchdog';
    const derived = await derivePasswordRoom(password);
    const { roomSessionId, roomSessionKeyHex } = generateRoomSessionSecrets();

    const host = new RoomLobbyHost({
      roomId: derived.roomId,
      roomName: 'Sala Watchdog',
      password,
      roomSessionId,
      roomSessionKeyHex,
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      ownerName: 'Criador',
      brokers: ['wss://mock-zombie.local/mqtt'],
      signRoomAuthPayload: (canonical) =>
        signEd25519Bytes(owner.seedHex, utf8Encode(`${DOMAIN_ROOM_AUTH_V1}${canonical}`)),
      onRequestsChanged: () => {},
    });

    await (host as unknown as { bus: { readyPromise: Promise<void> } }).bus.readyPromise;
    await vi.advanceTimersByTimeAsync(50);
    expect(openedCount).toBe(1);

    // Tick 1 (15s): sends PINGREQ on zombie socket (no PINGRESP arrives)
    await vi.advanceTimersByTimeAsync(15_000);
    expect(openedCount).toBe(1);

    // Tick 2 (30s): pendingPingAt >= 12s -> tears down zombie socket and immediately reconnects!
    await vi.advanceTimersByTimeAsync(15_000);
    expect(closedCount).toBe(1);
    expect(openedCount).toBe(2);

    // Next two ticks (45s, 60s): healthy 2nd socket answers PINGRESP -> stays stably connected!
    await vi.advanceTimersByTimeAsync(30_000);
    expect(openedCount).toBe(2);

    await host.destroy();
  });

  it('aborts stalled broker handshakes that never send SUBACK and schedules automatic reconnect', async () => {
    vi.useFakeTimers();
    let openedCount = 0;
    let closedCount = 0;

    class StalledHandshakeSocket {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;

      readyState = StalledHandshakeSocket.CONNECTING;
      binaryType = 'arraybuffer';
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;

      constructor(_url: string, _protocol?: string | string[]) {
        openedCount += 1;
        // Intentionally never fires onopen/SUBACK to simulate a blackholed broker
      }

      send(): void {}

      close(): void {
        if (this.readyState === StalledHandshakeSocket.CLOSED) return;
        this.readyState = StalledHandshakeSocket.CLOSED;
        closedCount += 1;
        this.onclose?.();
      }
    }

    globalThis.WebSocket = StalledHandshakeSocket as unknown as typeof WebSocket;

    const owner = await generateEd25519KeyPair();
    const password = 'senha-stalled-handshake';
    const derived = await derivePasswordRoom(password);
    const { roomSessionId, roomSessionKeyHex } = generateRoomSessionSecrets();

    const host = new RoomLobbyHost({
      roomId: derived.roomId,
      roomName: 'Sala Handshake',
      password,
      roomSessionId,
      roomSessionKeyHex,
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      ownerName: 'Criador',
      brokers: ['wss://mock-stalled.local/mqtt'],
      signRoomAuthPayload: (canonical) =>
        signEd25519Bytes(owner.seedHex, utf8Encode(`${DOMAIN_ROOM_AUTH_V1}${canonical}`)),
      onRequestsChanged: () => {},
    });

    await (host as unknown as { bus: { readyPromise: Promise<void> } }).bus.readyPromise;
    await vi.advanceTimersByTimeAsync(50);
    expect(openedCount).toBe(1);
    expect(closedCount).toBe(0);

    // After 6s handshake timeout + 1st backoff (<= 1.2s), stalled socket is closed & retried
    await vi.advanceTimersByTimeAsync(7_500);
    expect(closedCount).toBeGreaterThanOrEqual(1);
    expect(openedCount).toBeGreaterThanOrEqual(2);

    await host.destroy();
  });

  it('hardens Rust WASAPI anti-echo watchdog, libp2p ACK rate-limiter and paced SyncRequested replay', () => {
    const screenRs = readFileSync(
      resolve(ROOT, 'apps/desktop/src-tauri/src/screen_capture.rs'),
      'utf8'
    );
    const nodeRs = readFileSync(resolve(ROOT, 'crates/network/src/node.rs'), 'utf8');
    const libRs = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/src/lib.rs'), 'utf8');
    const cmdRs = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/src/commands.rs'), 'utf8');

    // Desktop WASAPI anti-echo: never falls back to Depth-0 self_pid on real RiDisc host + mid-stream hot-recovery
    expect(screenRs).toContain('is_ridisc_desktop_host_exe');
    expect(screenRs).toContain('hot-recovered');
    // Direct rate-limiter only counts incoming Request messages, never Response ACKs
    expect(nodeRs).toContain('matches!(&message, request_response::Message::Request { .. })');
    // PeerConnected syncs active room only & SyncRequested replays in a paced background task
    expect(libRs).toContain('let active_comm_id = state.voice_state.read().await.community_id.clone();');
    expect(libRs).toContain('Duration::from_millis(65)');
    // probe_room_by_password always cleans up temporary gossipsub topic subscription when not in room
    expect(cmdRs).toMatch(/if !already_in_room \{\s*node\.unsubscribe_topic\(derived\.gossip_topic\)\.await;/);
  });
});
