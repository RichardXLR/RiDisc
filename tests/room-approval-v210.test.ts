import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RTCMesh,
  RoomKnockClient,
  RoomLobbyHost,
  RoomRendezvousMesh,
  probeRendezvousRoom,
  type RoomKnockApprovedResult,
} from '../packages/core/src/index.js';
import {
  DOMAIN_ROOM_AUTH_V1,
  ROOM_ADMISSION_MAX_TTL_MS,
  buildRoomAdmissionGrantCanonical,
  derivePasswordRoom,
  generateEd25519KeyPair,
  generateEphemeralEcdhKeyPair,
  generateRoomSessionSecrets,
  sealRoomAdmissionSecret,
  signEd25519Bytes,
  unsealRoomAdmissionSecret,
  utf8Encode,
  verifyRoomAdmissionGrant,
  type PeerPresence,
  type RoomAdmissionGrant,
  type RoomKnockRequest,
  type RoomProbeMetadata,
  type RtcSignalPayload,
} from '../packages/protocol/src/index.js';
import {
  clearSessionRoom,
  loadSessionRoom,
  saveSessionRoom,
} from '../packages/ui/src/controllers/storage-device.js';
import { renderAppTemplate } from '../packages/ui/src/template.js';

// ---------------------------------------------------------------------------
// Minimal In-Memory Spec-Compliant MQTT v3.1.1 WebSocket Hub (Zero Network)
// ---------------------------------------------------------------------------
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
  readonly observedPublishes: Array<{ topic: string; payload: Uint8Array }> = [];

  subscribe(topic: string, ws: MockMqttWebSocket): void {
    let set = this.subs.get(topic);
    if (!set) {
      set = new Set();
      this.subs.set(topic, set);
    }
    set.add(ws);
  }

  unsubscribeAll(ws: MockMqttWebSocket): void {
    for (const [topic, set] of this.subs) {
      set.delete(ws);
      if (set.size === 0) this.subs.delete(topic);
    }
  }

  publish(topic: string, payload: Uint8Array, rawPacket: Uint8Array): void {
    this.observedPublishes.push({ topic, payload: new Uint8Array(payload) });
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
  private readonly broker: InMemoryMqttBroker;

  constructor(_url: string, _proto?: string) {
    this.broker = activeBroker;
    queueMicrotask(() => {
      if (this.readyState !== MockMqttWebSocket.CONNECTING) return;
      this.readyState = MockMqttWebSocket.OPEN;
      this.onopen?.();
    });
  }

  send(data: Uint8Array | ArrayBuffer): void {
    if (this.readyState !== MockMqttWebSocket.OPEN) return;
    const buf = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (buf.length < 2) return;
    const packetType = buf[0]! >> 4;

    // Decode variable remaining length
    let mult = 1;
    let remLen = 0;
    let lenBytes = 0;
    while (1 + lenBytes < buf.length && lenBytes < 4) {
      const b = buf[1 + lenBytes]!;
      remLen += (b & 0x7f) * mult;
      lenBytes += 1;
      if ((b & 0x80) === 0) break;
      mult *= 128;
    }
    const bodyStart = 1 + lenBytes;
    const bodyEnd = Math.min(buf.length, bodyStart + remLen);

    if (packetType === 1) {
      // CONNECT -> CONNACK (0x20 0x02 0x00 0x00)
      const connack = new Uint8Array([0x20, 0x02, 0x00, 0x00]);
      queueMicrotask(() => this.onmessage?.({ data: connack.buffer } as MessageEvent));
    } else if (packetType === 8) {
      // SUBSCRIBE -> register topic + SUBACK
      const pidHi = buf[bodyStart] ?? 0;
      const pidLo = buf[bodyStart + 1] ?? 1;
      const tLen = ((buf[bodyStart + 2] ?? 0) << 8) | (buf[bodyStart + 3] ?? 0);
      const topic = new TextDecoder().decode(buf.subarray(bodyStart + 4, bodyStart + 4 + tLen));
      this.broker.subscribe(topic, this);
      const suback = new Uint8Array([0x90, 0x03, pidHi, pidLo, 0x00]);
      queueMicrotask(() => this.onmessage?.({ data: suback.buffer } as MessageEvent));
    } else if (packetType === 3) {
      // PUBLISH -> fan out to all subscribers on topic
      const qos = (buf[0]! >> 1) & 0x03;
      const tLen = ((buf[bodyStart] ?? 0) << 8) | (buf[bodyStart + 1] ?? 0);
      const topic = new TextDecoder().decode(buf.subarray(bodyStart + 2, bodyStart + 2 + tLen));
      const pStart = bodyStart + 2 + tLen + (qos > 0 ? 2 : 0);
      const payload = buf.subarray(pStart, bodyEnd);
      const topicBytes = new TextEncoder().encode(topic);
      const outBodyLen = 2 + topicBytes.length + payload.length;
      const varLen = encodeVarInt(outBodyLen);
      const out = new Uint8Array(1 + varLen.length + outBodyLen);
      out[0] = 0x30;
      out.set(varLen, 1);
      let off = 1 + varLen.length;
      out[off++] = (topicBytes.length >> 8) & 0xff;
      out[off++] = topicBytes.length & 0xff;
      out.set(topicBytes, off);
      off += topicBytes.length;
      out.set(payload, off);
      this.broker.publish(topic, payload, out);
    } else if (packetType === 12) {
      // PINGREQ -> PINGRESP
      const pingresp = new Uint8Array([0xd0, 0x00]);
      queueMicrotask(() => this.onmessage?.({ data: pingresp.buffer } as MessageEvent));
    } else if (packetType === 14) {
      // DISCONNECT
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

async function createSignerIdentity() {
  const id = await generateEd25519KeyPair();
  const signRoomAuthPayload = async (canonicalPayload: string): Promise<string> => {
    return signEd25519Bytes(id.seedHex, utf8Encode(`${DOMAIN_ROOM_AUTH_V1}${canonicalPayload}`));
  };
  return { ...id, signRoomAuthPayload };
}

async function issueSignedGrant(
  owner: Awaited<ReturnType<typeof createSignerIdentity>>,
  roomId: string,
  roomSessionId: string,
  target: { peerId: string; publicKeyHex: string },
  opts: { issuedAt?: number; expiresAt?: number } = {}
): Promise<RoomAdmissionGrant> {
  const issuedAt = opts.issuedAt ?? Date.now();
  const expiresAt = opts.expiresAt ?? issuedAt + 60 * 60 * 1000;
  const unsigned = {
    version: 1 as const,
    roomId,
    roomSessionId,
    ownerPeerId: owner.peerId,
    ownerPublicKeyHex: owner.publicKeyHex,
    peerId: target.peerId,
    peerPublicKeyHex: target.publicKeyHex,
    issuedAt,
    expiresAt,
  };
  const signatureHex = await owner.signRoomAuthPayload(buildRoomAdmissionGrantCanonical(unsigned));
  return { ...unsigned, signatureHex };
}

async function waitForCondition(fn: () => boolean, timeoutMs = 2500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Condition timed out after ${timeoutMs}ms`);
}

describe('RiDisc v2.1.0 — Room Entry Approval & Zero-Bypass Cryptographic Admission Gate', () => {
  const originalWebSocket = globalThis.WebSocket;

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket;
    vi.restoreAllMocks();
  });

  it('routes each guest directly to the other admitted guest, including signals sent at startup', async () => {
    activeBroker = new InMemoryMqttBroker();
    globalThis.WebSocket = MockMqttWebSocket as unknown as typeof WebSocket;
    const password = 'multi-member-room';
    const { roomId } = await derivePasswordRoom(password);
    const { roomSessionId, roomSessionKeyHex } = generateRoomSessionSecrets();
    const owner = await createSignerIdentity();
    const identities = [owner, await createSignerIdentity(), await createSignerIdentity()];
    const grants = await Promise.all(identities.map(id => issueSignedGrant(owner, roomId, roomSessionId, id)));
    const signals = identities.map(() => [] as string[]);
    const presences = identities.map(() => new Set<string>());
    const rooms: RoomRendezvousMesh[] = [];
    try {
      for (const [i, id] of identities.entries()) {
        rooms.push(new RoomRendezvousMesh({
          password, localPeerId: id.peerId, communityId: roomId, roomSessionId,
          sessionKeyHex: roomSessionKeyHex, ownerPeerId: owner.peerId,
          ownerPublicKeyHex: owner.publicKeyHex, admissionGrant: grants[i],
          brokers: ['wss://mock.local/mqtt'],
          getLocalPresence: () => ({
            peerId: id.peerId, name: 'Member', color: '#5865f2', avatar: null,
            communityId: roomId, voiceChannel: 'voz-principal', micAvailable: true,
            muted: false, deafened: false, screenSharing: false, stateSeq: 1,
          }),
          onPeerPresence: peer => presences[i]!.add(peer.peerId),
          onPeerOffline: () => {},
          onRtcSignal: (from, _room, data) => signals[i]!.push(from + '/' + data.type),
        }));
        if (i < 2) expect(await rooms[i]!.waitUntilReady()).toBe(true);
      }
      const [host, first, second] = rooms as [RoomRendezvousMesh, RoomRendezvousMesh, RoomRendezvousMesh];
      const [a, b, c] = identities;
      expect(await second.sendRtcSignal(b!.peerId, { type: 'description' })).toBe(true);
      await waitForCondition(() => presences.every(set => set.size === 2) && signals[1]!.length === 1);
      await Promise.all([
        host.sendRtcSignal(b!.peerId, { type: 'candidate' }),
        first.sendRtcSignal(c!.peerId, { type: 'description' }),
        second.sendRtcSignal(a!.peerId, { type: 'candidate' }),
      ]);
      await waitForCondition(() => signals[0]!.length === 1 && signals[1]!.length === 2 && signals[2]!.length === 1);
      expect(signals[0]).toEqual([c!.peerId + '/candidate']);
      expect(signals[1]).toEqual([c!.peerId + '/description', a!.peerId + '/candidate']);
      expect(signals[2]).toEqual([b!.peerId + '/description']);
    } finally {
      await Promise.all(rooms.map(room => room.destroy()));
    }
  });

  it('enforces real-time Owner approval before granting access and isolates active room traffic onto an ECDH-sealed ephemeral session channel', async () => {
    activeBroker = new InMemoryMqttBroker();
    globalThis.WebSocket = MockMqttWebSocket as unknown as typeof WebSocket;

    const password = 'sala-ultra-secreta-2026';
    const derived = await derivePasswordRoom(password);
    const { roomSessionId, roomSessionKeyHex } = generateRoomSessionSecrets();
    const owner = await createSignerIdentity();
    const guest = await createSignerIdentity();
    const ownerGrant = await issueSignedGrant(owner, derived.roomId, roomSessionId, owner);

    const pendingSnapshots: RoomKnockRequest[][] = [];
    const ownerReceivedPresences: PeerPresence[] = [];
    const guestReceivedPresences: PeerPresence[] = [];

    const ownerSession = new RoomRendezvousMesh({
      localPeerId: owner.peerId,
      communityId: derived.roomId,
      roomName: 'Squad Alpha',
      password,
      sessionKeyHex: roomSessionKeyHex,
      roomSessionId,
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      admissionGrant: ownerGrant,
      brokers: ['wss://mock.local/mqtt'],
      getLocalPresence: () => ({
        peerId: owner.peerId,
        name: 'Criador',
        color: '#5865f2',
        avatar: null,
        communityId: derived.roomId,
        voiceChannel: 'voz-principal',
        muted: false,
        deafened: false,
        screenSharing: false,
        micAvailable: true,
        stateSeq: 1,
      }),
      onPeerPresence: (p) => ownerReceivedPresences.push(p),
      onPeerOffline: () => {},
      onRtcSignal: () => {},
    });

    const host = new RoomLobbyHost({
      roomId: derived.roomId,
      roomName: 'Squad Alpha',
      password,
      roomSessionId,
      roomSessionKeyHex,
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      ownerName: 'Criador',
      signRoomAuthPayload: owner.signRoomAuthPayload,
      brokers: ['wss://mock.local/mqtt'],
      onRequestsChanged: (reqs) => pendingSnapshots.push(reqs),
      onPeerApproved: (grant) => {
        void ownerSession.broadcastMemberAdmitted(grant);
      },
    });

    try {
      expect(await ownerSession.waitUntilReady(1500)).toBe(true);
      expect(await host.waitUntilReady(1500)).toBe(true);

      // 1. Guest probes password -> receives Ed25519-signed roomMeta (NO sessionKeyHex leaked!)
      const probe = await probeRendezvousRoom(password, guest.peerId, {
        timeoutMs: 1500,
        brokers: ['wss://mock.local/mqtt'],
      });
      expect(probe.found).toBe(true);
      expect(probe.requiresApproval).toBe(true);
      expect(probe.roomName).toBe('Squad Alpha');
      expect(probe.roomMeta?.ownerPeerId).toBe(owner.peerId);
      expect(probe.roomMeta?.roomSessionId).toBe(roomSessionId);
      expect(JSON.stringify(probe)).not.toContain(roomSessionKeyHex);

      // 2. Guest enters Waiting Room -> sends signed join-request with ephemeral ECDH P-256 pubkey
      let approvedRes: RoomKnockApprovedResult | null = null;
      let rejectedReason: string | null | undefined;
      const knock = new RoomKnockClient({
        password,
        roomMeta: probe.roomMeta!,
        localPeerId: guest.peerId,
        localPublicKeyHex: guest.publicKeyHex,
        localName: 'Visitante Bob',
        localColor: '#23a55a',
        localAvatar: null,
        signRoomAuthPayload: guest.signRoomAuthPayload,
        brokers: ['wss://mock.local/mqtt'],
        onApproved: (res) => {
          approvedRes = res;
        },
        onRejected: (r) => {
          rejectedReason = r;
        },
        onRoomClosed: () => {},
      });

      try {
        await waitForCondition(() => host.getPendingRequests().length === 1);
        expect(host.getPendingRequests()[0]?.peerId).toBe(guest.peerId);
        expect(host.getPendingRequests()[0]?.name).toBe('Visitante Bob');
        // While pending, guest is NOT approved and NOT admitted to roomSession!
        expect(approvedRes).toBeNull();
        expect(ownerSession.isPeerAdmitted(guest.peerId)).toBe(false);

        // 3. Owner explicitly approves Bob
        const issuedGrant = await host.approveRequest(guest.peerId);
        expect(issuedGrant).not.toBeNull();
        await waitForCondition(() => approvedRes !== null);

        expect(rejectedReason).toBeUndefined();
        expect(approvedRes!.roomSessionKeyHex).toBe(roomSessionKeyHex);
        expect(
          await verifyRoomAdmissionGrant(approvedRes!.grant, {
            roomId: derived.roomId,
            roomSessionId,
            ownerPeerId: owner.peerId,
            ownerPublicKeyHex: owner.publicKeyHex,
            peerId: guest.peerId,
          })
        ).toBe(true);
        expect(host.getPendingRequests().length).toBe(0);

        // 4. Guest joins the isolated session channel using decrypted sessionKeyHex + signed grant
        const guestSession = new RoomRendezvousMesh({
          localPeerId: guest.peerId,
          communityId: derived.roomId,
          roomName: 'Squad Alpha',
          password,
          sessionKeyHex: approvedRes!.roomSessionKeyHex,
          roomSessionId,
          ownerPeerId: owner.peerId,
          ownerPublicKeyHex: owner.publicKeyHex,
          admissionGrant: approvedRes!.grant,
          brokers: ['wss://mock.local/mqtt'],
          getLocalPresence: () => ({
            peerId: guest.peerId,
            name: 'Visitante Bob',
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
          onPeerPresence: (p) => guestReceivedPresences.push(p),
          onPeerOffline: () => {},
          onRtcSignal: () => {},
        });

        try {
          await waitForCondition(
            () =>
              ownerReceivedPresences.some((p) => p.peerId === guest.peerId) &&
              guestReceivedPresences.some((p) => p.peerId === owner.peerId)
          );
          expect(ownerSession.isPeerAdmitted(guest.peerId)).toBe(true);
          expect(guestSession.isPeerAdmitted(owner.peerId)).toBe(true);
        } finally {
          await guestSession.destroy();
        }
      } finally {
        await knock.destroy();
      }
    } finally {
      await host.destroy();
      await ownerSession.destroy();
    }
  });

  it('handles explicit rejection with anti-spam cooldown, guest cancellation, and owner room-closed', async () => {
    activeBroker = new InMemoryMqttBroker();
    globalThis.WebSocket = MockMqttWebSocket as unknown as typeof WebSocket;

    const password = 'sala-recusa-cancel';
    const derived = await derivePasswordRoom(password);
    const { roomSessionId, roomSessionKeyHex } = generateRoomSessionSecrets();
    const owner = await createSignerIdentity();
    const guest1 = await createSignerIdentity();
    const guest2 = await createSignerIdentity();
    const guest3 = await createSignerIdentity();

    const host = new RoomLobbyHost({
      roomId: derived.roomId,
      roomName: 'Sala Privada',
      password,
      roomSessionId,
      roomSessionKeyHex,
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      ownerName: 'Dono',
      signRoomAuthPayload: owner.signRoomAuthPayload,
      brokers: ['wss://mock.local/mqtt'],
      onRequestsChanged: () => {},
    });

    expect(await host.waitUntilReady(1500)).toBe(true);
    const probe = await probeRendezvousRoom(password, guest1.peerId, {
      timeoutMs: 1500,
      brokers: ['wss://mock.local/mqtt'],
    });
    expect(probe.found && probe.roomMeta).toBeTruthy();

    // Guest 1: Rejected -> then immediate re-knock hits cooldown
    let g1Rejected: string | null | undefined;
    let g1Approved = false;
    const k1 = new RoomKnockClient({
      password,
      roomMeta: probe.roomMeta!,
      localPeerId: guest1.peerId,
      localPublicKeyHex: guest1.publicKeyHex,
      localName: 'Recusado',
      localColor: '#ed4245',
      localAvatar: null,
      signRoomAuthPayload: guest1.signRoomAuthPayload,
      brokers: ['wss://mock.local/mqtt'],
      onApproved: () => {
        g1Approved = true;
      },
      onRejected: (r) => {
        g1Rejected = r;
      },
      onRoomClosed: () => {},
    });
    await waitForCondition(() => host.getPendingRequests().some((r) => r.peerId === guest1.peerId));
    await host.rejectRequest(guest1.peerId, 'Sala lotada');
    await waitForCondition(() => g1Rejected === 'Sala lotada');
    expect(g1Approved).toBe(false);
    await k1.destroy();

    // Immediate re-knock by Guest 1 triggers cooldown rejection without entering queue
    let g1CooldownReason: string | null | undefined;
    const k1Retry = new RoomKnockClient({
      password,
      roomMeta: probe.roomMeta!,
      localPeerId: guest1.peerId,
      localPublicKeyHex: guest1.publicKeyHex,
      localName: 'Recusado',
      localColor: '#ed4245',
      localAvatar: null,
      signRoomAuthPayload: guest1.signRoomAuthPayload,
      brokers: ['wss://mock.local/mqtt'],
      onApproved: () => {},
      onRejected: (r) => {
        g1CooldownReason = r;
      },
      onRoomClosed: () => {},
    });
    await waitForCondition(() => g1CooldownReason === 'cooldown');
    expect(host.getPendingRequests().some((r) => r.peerId === guest1.peerId)).toBe(false);
    await k1Retry.destroy();

    // Guest 2: Cancels while waiting -> removed from Owner queue
    const k2 = new RoomKnockClient({
      password,
      roomMeta: probe.roomMeta!,
      localPeerId: guest2.peerId,
      localPublicKeyHex: guest2.publicKeyHex,
      localName: 'Cancelador',
      localColor: '#f0b232',
      localAvatar: null,
      signRoomAuthPayload: guest2.signRoomAuthPayload,
      brokers: ['wss://mock.local/mqtt'],
      onApproved: () => {},
      onRejected: () => {},
      onRoomClosed: () => {},
    });
    await waitForCondition(() => host.getPendingRequests().some((r) => r.peerId === guest2.peerId));
    await k2.cancel();
    await waitForCondition(() => !host.getPendingRequests().some((r) => r.peerId === guest2.peerId));
    await k2.destroy();

    // Guest 3: Waiting when Owner destroys host -> receives onRoomClosed
    let g3Closed = false;
    const k3 = new RoomKnockClient({
      password,
      roomMeta: probe.roomMeta!,
      localPeerId: guest3.peerId,
      localPublicKeyHex: guest3.publicKeyHex,
      localName: 'Esperando',
      localColor: '#00a8fc',
      localAvatar: null,
      signRoomAuthPayload: guest3.signRoomAuthPayload,
      brokers: ['wss://mock.local/mqtt'],
      onApproved: () => {},
      onRejected: () => {},
      onRoomClosed: () => {
        g3Closed = true;
      },
    });
    await waitForCondition(() => host.getPendingRequests().some((r) => r.peerId === guest3.peerId));
    await host.destroy();
    await waitForCondition(() => g3Closed);
    await k3.destroy();
  });

  it('blocks cryptographic bypass attacks: ECDH lobby sniffing, forged/replayed/expired grants, unauthenticated session injection, RTCMesh bypass & sessionStorage reload bypass', async () => {
    activeBroker = new InMemoryMqttBroker();
    globalThis.WebSocket = MockMqttWebSocket as unknown as typeof WebSocket;

    const password = 'senha-alvo-ataque';
    const derived = await derivePasswordRoom(password);
    const { roomSessionId, roomSessionKeyHex } = generateRoomSessionSecrets();
    const owner = await createSignerIdentity();
    const bob = await createSignerIdentity();
    const eve = await createSignerIdentity();
    const ownerGrant = await issueSignedGrant(owner, derived.roomId, roomSessionId, owner);
    const bobGrant = await issueSignedGrant(owner, derived.roomId, roomSessionId, bob);

    // Attack 1: Forward-secrecy ECDH P-256 sealing cannot be decrypted by Eve even if she sniffs the Lobby ciphertext
    const bobEcdh = await generateEphemeralEcdhKeyPair();
    const eveEcdh = await generateEphemeralEcdhKeyPair();
    const sealed = await sealRoomAdmissionSecret(bobEcdh.publicKeyB64, 'req-123', roomSessionId, {
      roomSessionKeyHex,
      grant: bobGrant,
    });
    expect(await unsealRoomAdmissionSecret(eveEcdh.privateKey, sealed, 'req-123', roomSessionId)).toBeNull();
    expect(await unsealRoomAdmissionSecret(bobEcdh.privateKey, sealed, 'wrong-req', roomSessionId)).toBeNull();
    const unsealedBob = await unsealRoomAdmissionSecret(bobEcdh.privateKey, sealed, 'req-123', roomSessionId);
    expect(unsealedBob?.roomSessionKeyHex).toBe(roomSessionKeyHex);

    // Attack 2: Forged, self-signed, wrong-peer, wrong-session, expired, or excessive-TTL grants all fail verification
    const selfSignedEveGrant = await issueSignedGrant(eve, derived.roomId, roomSessionId, eve);
    expect(
      await verifyRoomAdmissionGrant(selfSignedEveGrant, {
        roomId: derived.roomId,
        roomSessionId,
        ownerPeerId: owner.peerId,
        ownerPublicKeyHex: owner.publicKeyHex,
        peerId: eve.peerId,
      })
    ).toBe(false);

    // Bob's legitimate grant replayed for Eve's peerId fails
    expect(
      await verifyRoomAdmissionGrant(bobGrant, {
        roomId: derived.roomId,
        roomSessionId,
        ownerPeerId: owner.peerId,
        ownerPublicKeyHex: owner.publicKeyHex,
        peerId: eve.peerId,
      })
    ).toBe(false);

    // Expired grant fails
    const expiredGrant = await issueSignedGrant(owner, derived.roomId, roomSessionId, bob, {
      issuedAt: Date.now() - 10_000,
      expiresAt: Date.now() - 1000,
    });
    expect(
      await verifyRoomAdmissionGrant(expiredGrant, {
        roomId: derived.roomId,
        roomSessionId,
        ownerPeerId: owner.peerId,
        ownerPublicKeyHex: owner.publicKeyHex,
        peerId: bob.peerId,
      })
    ).toBe(false);

    // Excessive TTL (> 24h) fails
    const overTtlGrant = await issueSignedGrant(owner, derived.roomId, roomSessionId, bob, {
      issuedAt: Date.now(),
      expiresAt: Date.now() + ROOM_ADMISSION_MAX_TTL_MS + 60_000,
    });
    expect(
      await verifyRoomAdmissionGrant(overTtlGrant, {
        roomId: derived.roomId,
        roomSessionId,
        ownerPeerId: owner.peerId,
        ownerPublicKeyHex: owner.publicKeyHex,
        peerId: bob.peerId,
      })
    ).toBe(false);

    // Attack 3: Even if Eve learns roomSessionKeyHex and injects packets onto the session channel WITHOUT an Owner grant,
    // RoomRendezvousMesh drops 100% of Eve's presence and rtc-signal packets!
    const ownerSeenPeers: string[] = [];
    const ownerSeenSignals: Array<{ from: string; data: RtcSignalPayload }> = [];

    const ownerSession = new RoomRendezvousMesh({
      localPeerId: owner.peerId,
      communityId: derived.roomId,
      roomName: 'Cofre',
      password,
      sessionKeyHex: roomSessionKeyHex,
      roomSessionId,
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      admissionGrant: ownerGrant,
      brokers: ['wss://mock.local/mqtt'],
      getLocalPresence: () => ({
        peerId: owner.peerId,
        name: 'Owner',
        color: '#5865f2',
        avatar: null,
        communityId: derived.roomId,
        voiceChannel: 'voz-principal',
        muted: false,
        deafened: false,
        screenSharing: false,
        micAvailable: true,
        stateSeq: 1,
      }),
      onPeerPresence: (p) => ownerSeenPeers.push(p.peerId),
      onPeerOffline: () => {},
      onRtcSignal: (from, _cid, data) => ownerSeenSignals.push({ from, data }),
    });

    const eveInjectedSession = new RoomRendezvousMesh({
      localPeerId: eve.peerId,
      communityId: derived.roomId,
      roomName: 'Cofre',
      password,
      sessionKeyHex: roomSessionKeyHex,
      // Eve has NO valid Owner-signed grant (uses forged self-signed grant)
      roomSessionId,
      ownerPeerId: eve.peerId,
      ownerPublicKeyHex: eve.publicKeyHex,
      admissionGrant: selfSignedEveGrant,
      brokers: ['wss://mock.local/mqtt'],
      getLocalPresence: () => ({
        peerId: eve.peerId,
        name: 'Invasora Eve',
        color: '#ed4245',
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

    try {
      await ownerSession.waitUntilReady(1500);
      await eveInjectedSession.waitUntilReady(1500);
      await eveInjectedSession.broadcastPresence();
      await eveInjectedSession.sendRtcSignal(owner.peerId, {
        type: 'offer',
        sdp: { type: 'offer', sdp: 'v=0\r\n' },
      });
      await new Promise((r) => setTimeout(r, 120));
      expect(ownerSeenPeers).not.toContain(eve.peerId);
      expect(ownerSeenSignals.some((s) => s.from === eve.peerId)).toBe(false);
      expect(ownerSession.isPeerAdmitted(eve.peerId)).toBe(false);
    } finally {
      await eveInjectedSession.destroy();
      await ownerSession.destroy();
    }

    // Attack 4: RTCMesh admission gate blocks WebRTC signaling from unapproved peers
    const outboundSignals: Array<{ to: string; data: RtcSignalPayload }> = [];
    const peerStates: Array<{ peerId: string; state: string }> = [];
    const mesh = new RTCMesh({
      localPeerId: owner.peerId,
      getLocalProfile: () => ({ name: 'Owner', color: '#5865f2', avatar: null }),
      sendSignal: (to, data) => outboundSignals.push({ to, data }),
      onRemoteVoiceStream: () => {},
      onRemoteScreenStream: () => {},
      onRemoteCameraStream: () => {},
      onPeerStateChange: (peerId, state) => peerStates.push({ peerId, state }),
      onDataMessage: () => {},
    });
    mesh.setPeerAdmissionGate((pid) => pid === bob.peerId);
    await mesh.handleSignal(eve.peerId, {
      type: 'native-stream-signal',
      action: 'offer',
      sessionId: 'evil-1',
      sdp: 'v=0\r\n',
    });
    expect(peerStates.length).toBe(0);
    expect(outboundSignals.length).toBe(0);
    expect((mesh as unknown as { peers: Map<string, unknown> }).peers.has(eve.peerId)).toBe(false);
    mesh.destroy();

    // Attack 5: sessionStorage reload bypass with bare password is rejected by loadSessionRoom()
    const memStore = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => memStore.get(k) ?? null,
      setItem: (k: string, v: string) => {
        memStore.set(k, v);
      },
      removeItem: (k: string) => {
        memStore.delete(k);
      },
    });
    sessionStorage.setItem(
      'ridisc_session_room',
      JSON.stringify({ password: 'senha-alvo-ataque', roomName: 'Cofre' })
    );
    expect(loadSessionRoom()).toBeNull();

    // Valid full cryptographic SavedSessionRoom roundtrips cleanly
    saveSessionRoom({
      password,
      roomName: 'Cofre',
      role: 'guest',
      roomSessionId,
      roomSessionKeyHex,
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      admissionGrant: bobGrant,
    });
    expect(loadSessionRoom()?.admissionGrant.peerId).toBe(bob.peerId);
    clearSessionRoom();
    expect(loadSessionRoom()).toBeNull();
  });

  it('handles 5 concurrent room join requests cleanly without race conditions and preserves legacy styles.css immutability', async () => {
    activeBroker = new InMemoryMqttBroker();
    globalThis.WebSocket = MockMqttWebSocket as unknown as typeof WebSocket;

    const password = 'sala-multi-5-peers';
    const derived = await derivePasswordRoom(password);
    const { roomSessionId, roomSessionKeyHex } = generateRoomSessionSecrets();
    const owner = await createSignerIdentity();
    const guests = await Promise.all(Array.from({ length: 5 }, () => createSignerIdentity()));

    const host = new RoomLobbyHost({
      roomId: derived.roomId,
      roomName: 'Lobby Lotado',
      password,
      roomSessionId,
      roomSessionKeyHex,
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      ownerName: 'Host',
      signRoomAuthPayload: owner.signRoomAuthPayload,
      brokers: ['wss://mock.local/mqtt'],
      onRequestsChanged: () => {},
    });
    expect(await host.waitUntilReady(1500)).toBe(true);

    const probe = await probeRendezvousRoom(password, guests[0]!.peerId, {
      timeoutMs: 1500,
      brokers: ['wss://mock.local/mqtt'],
    });
    const roomMeta: RoomProbeMetadata = probe.roomMeta!;

    const approvedPeers = new Set<string>();
    const rejectedPeers = new Set<string>();
    const clients = guests.map(
      (g, idx) =>
        new RoomKnockClient({
          password,
          roomMeta,
          localPeerId: g.peerId,
          localPublicKeyHex: g.publicKeyHex,
          localName: `Guest${idx + 1}`,
          localColor: '#5865f2',
          localAvatar: null,
          signRoomAuthPayload: g.signRoomAuthPayload,
          brokers: ['wss://mock.local/mqtt'],
          onApproved: () => approvedPeers.add(g.peerId),
          onRejected: () => rejectedPeers.add(g.peerId),
          onRoomClosed: () => {},
        })
    );

    try {
      await waitForCondition(() => host.getPendingRequests().length === 5);

      // Approve first 3, reject last 2 concurrently
      await Promise.all([
        host.approveRequest(guests[0]!.peerId),
        host.approveRequest(guests[1]!.peerId),
        host.approveRequest(guests[2]!.peerId),
        host.rejectRequest(guests[3]!.peerId, 'Negado'),
        host.rejectRequest(guests[4]!.peerId, 'Negado'),
      ]);

      await waitForCondition(() => approvedPeers.size === 3 && rejectedPeers.size === 2);
      expect(host.getPendingRequests().length).toBe(0);
    } finally {
      await Promise.all(clients.map((c) => c.destroy()));
      await host.destroy();
    }

    // Verify DOM template contracts, modular CSS wiring & immutable legacy styles.css SHA-256
    const html = renderAppTemplate();
    expect(html).toContain('id="room-waiting-room"');
    expect(html).toContain('id="btn-waiting-cancel"');
    expect(html).toContain('id="btn-room-approvals"');
    expect(html).toContain('id="room-approvals-badge"');
    expect(html).toContain('id="room-knock-banner"');
    expect(html).toContain('id="room-approvals-panel"');

    const root = resolve(process.cwd());
    const stylesHash = createHash('sha256')
      .update(readFileSync(resolve(root, 'packages/ui/src/styles.css')))
      .digest('hex')
      .toUpperCase();
    expect(stylesHash).toBe('9121B7CDA02C6D09C730C19F95718134B820D89C97BECA0FE0ABA76CFABDFBAB');
    const uiIndex = readFileSync(resolve(root, 'packages/ui/src/index.ts'), 'utf8');
    expect(uiIndex).toContain("import './styles/room-approval.css';");
  });
});
