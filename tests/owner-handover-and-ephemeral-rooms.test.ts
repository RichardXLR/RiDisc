import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RoomKnockClient,
  RoomLobbyHost,
  RoomRendezvousMesh,
  probeRendezvousRoom,
  type RoomKnockApprovedResult,
  type RoomOwnerChangedEvent,
} from '../packages/core/src/index.js';
import { WebPlatformBridge } from '../packages/platform/src/web.js';
import { readUiControllersSource } from './helpers.ts';
import {
  DOMAIN_ROOM_AUTH_V1,
  buildRoomAdmissionGrantCanonical,
  buildRoomOwnerHandoffCanonical,
  derivePasswordRoom,
  generateEd25519KeyPair,
  generateRoomSessionSecrets,
  signEd25519Bytes,
  utf8Encode,
  type RoomAdmissionGrant,
  type RoomProbeMetadata,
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
    } else if (packetType === 12) {
      queueMicrotask(() => {
        if (this.readyState === MockMqttWebSocket.OPEN) {
          this.onmessage?.({ data: new Uint8Array([0xd0, 0x00]).buffer } as MessageEvent);
        }
      });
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

async function createSignerIdentity() {
  const id = await generateEd25519KeyPair();
  const signRoomAuthPayload = async (canonical: string): Promise<string> =>
    signEd25519Bytes(id.seedHex, utf8Encode(`${DOMAIN_ROOM_AUTH_V1}${canonical}`));
  return { ...id, signRoomAuthPayload };
}

async function issueGrant(
  owner: Awaited<ReturnType<typeof createSignerIdentity>>,
  roomId: string,
  roomSessionId: string,
  target: { peerId: string; publicKeyHex: string },
  issuedAt: number
): Promise<RoomAdmissionGrant> {
  const unsigned = {
    version: 1 as const,
    roomId,
    roomSessionId,
    ownerPeerId: owner.peerId,
    ownerPublicKeyHex: owner.publicKeyHex,
    peerId: target.peerId,
    peerPublicKeyHex: target.publicKeyHex,
    issuedAt,
    expiresAt: issuedAt + 60 * 60 * 1000,
  };
  const signatureHex = await owner.signRoomAuthPayload(buildRoomAdmissionGrantCanonical(unsigned));
  return { ...unsigned, signatureHex };
}

async function waitForCondition(fn: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Condition timed out after ${timeoutMs}ms`);
}

describe('Automatic Owner Succession & 100% Ephemeral Rooms', () => {
  const origWebSocket = globalThis.WebSocket;

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = origWebSocket;
    activeBroker = new InMemoryMqttBroker();
  });

  it('hands off ownership to the last joined user when Owner leaves gracefully and lets the former Owner rejoin cleanly', async () => {
    globalThis.WebSocket = MockMqttWebSocket as unknown as typeof WebSocket;
    activeBroker = new InMemoryMqttBroker();
    const brokers = ['wss://mock-handover.local/mqtt'];

    const password = 'sala-sucessao-automatica';
    const { roomId } = await derivePasswordRoom(password);
    const { roomSessionId, roomSessionKeyHex } = generateRoomSessionSecrets();

    const ownerA = await createSignerIdentity();
    const guestB = await createSignerIdentity();
    const guestC = await createSignerIdentity(); // joined LAST -> MUST become new owner!

    const baseTs = Date.now() - 5_000;
    const grantA = await issueGrant(ownerA, roomId, roomSessionId, ownerA, baseTs);
    const grantB = await issueGrant(ownerA, roomId, roomSessionId, guestB, baseTs + 1000);
    const grantC = await issueGrant(ownerA, roomId, roomSessionId, guestC, baseTs + 2000);

    const ownerChangesB: RoomOwnerChangedEvent[] = [];
    const ownerChangesC: RoomOwnerChangedEvent[] = [];
    const refreshedGrantB: RoomAdmissionGrant[] = [];
    const seenByB = new Set<string>();
    const seenByC = new Set<string>();
    const seenByRejoinedA = new Set<string>();

    const makePresence = (id: { peerId: string }, name: string) => () => ({
      peerId: id.peerId,
      name,
      color: '#5865f2',
      avatar: null,
      communityId: roomId,
      voiceChannel: 'voz-principal',
      muted: false,
      deafened: false,
      screenSharing: false,
      micAvailable: true,
      stateSeq: 1,
    });

    const meshA = new RoomRendezvousMesh({
      localPeerId: ownerA.peerId,
      localPublicKeyHex: ownerA.publicKeyHex,
      communityId: roomId,
      roomName: 'Squad Efêmera',
      password,
      sessionKeyHex: roomSessionKeyHex,
      roomSessionId,
      ownerPeerId: ownerA.peerId,
      ownerPublicKeyHex: ownerA.publicKeyHex,
      admissionGrant: grantA,
      signRoomAuthPayload: ownerA.signRoomAuthPayload,
      brokers,
      getLocalPresence: makePresence(ownerA, 'DonoA'),
      onPeerPresence: () => {},
      onPeerOffline: () => {},
      onRtcSignal: () => {},
    });
    const lobbyA = new RoomLobbyHost({
      roomId,
      roomName: 'Squad Efêmera',
      password,
      roomSessionId,
      roomSessionKeyHex,
      ownerPeerId: ownerA.peerId,
      ownerPublicKeyHex: ownerA.publicKeyHex,
      ownerName: 'DonoA',
      signRoomAuthPayload: ownerA.signRoomAuthPayload,
      brokers,
      onRequestsChanged: () => {},
    });

    const meshB = new RoomRendezvousMesh({
      localPeerId: guestB.peerId,
      localPublicKeyHex: guestB.publicKeyHex,
      communityId: roomId,
      roomName: 'Squad Efêmera',
      password,
      sessionKeyHex: roomSessionKeyHex,
      roomSessionId,
      ownerPeerId: ownerA.peerId,
      ownerPublicKeyHex: ownerA.publicKeyHex,
      admissionGrant: grantB,
      signRoomAuthPayload: guestB.signRoomAuthPayload,
      brokers,
      onOwnerChanged: (ev) => ownerChangesB.push(ev),
      onLocalGrantUpdated: (g) => refreshedGrantB.push(g),
      getLocalPresence: makePresence(guestB, 'GuestB'),
      onPeerPresence: (p) => seenByB.add(p.peerId),
      onPeerOffline: () => {},
      onRtcSignal: () => {},
    });

    let lobbyC: RoomLobbyHost | null = null;
    const meshC = new RoomRendezvousMesh({
      localPeerId: guestC.peerId,
      localPublicKeyHex: guestC.publicKeyHex,
      communityId: roomId,
      roomName: 'Squad Efêmera',
      password,
      sessionKeyHex: roomSessionKeyHex,
      roomSessionId,
      ownerPeerId: ownerA.peerId,
      ownerPublicKeyHex: ownerA.publicKeyHex,
      admissionGrant: grantC,
      signRoomAuthPayload: guestC.signRoomAuthPayload,
      brokers,
      onOwnerChanged: (ev) => {
        ownerChangesC.push(ev);
        if (ev.isLocalOwner) {
          void (async () => {
            const selfGrant = await issueGrant(guestC, roomId, roomSessionId, guestC, Date.now());
            meshC.updateLocalAdmissionGrant(selfGrant);
            lobbyC = new RoomLobbyHost({
              roomId,
              roomName: 'Squad Efêmera',
              password,
              roomSessionId,
              roomSessionKeyHex,
              ownerPeerId: guestC.peerId,
              ownerPublicKeyHex: guestC.publicKeyHex,
              ownerName: 'GuestC',
              signRoomAuthPayload: guestC.signRoomAuthPayload,
              brokers,
              onRequestsChanged: () => {},
              onPeerApproved: (grant) => {
                void meshC.broadcastMemberAdmitted(grant);
              },
            });
            for (const member of meshC.getActiveAdmittedPeers()) {
              if (member.peerId === guestC.peerId) continue;
              const fresh = await issueGrant(guestC, roomId, roomSessionId, member, Date.now());
              await meshC.broadcastMemberAdmitted(fresh);
            }
          })();
        }
      },
      getLocalPresence: makePresence(guestC, 'GuestC'),
      onPeerPresence: (p) => seenByC.add(p.peerId),
      onPeerOffline: () => {},
      onRtcSignal: () => {},
    });

    let meshARejoined: RoomRendezvousMesh | null = null;
    let knockA: RoomKnockClient | null = null;
    try {
      await Promise.all([
        meshA.waitUntilReady(1500),
        lobbyA.waitUntilReady(1500),
        meshB.waitUntilReady(1500),
        meshC.waitUntilReady(1500),
      ]);
      await waitForCondition(
        () =>
          meshA.getActiveAdmittedPeers().length === 2 &&
          seenByB.has(guestC.peerId) &&
          seenByC.has(guestB.peerId)
      );

      // 1. Original Owner A leaves gracefully -> MUST elect Guest C (last joined user!)
      const handoff = await meshA.handoffOwnershipBeforeLeaving();
      expect(handoff).not.toBeNull();
      expect(handoff!.newOwnerPeerId).toBe(guestC.peerId);
      await lobbyA.destroy({ sendRoomClosed: false, ownerHandoff: handoff!.handoffEnvelope });
      await meshA.destroy();

      // 2. Both Guest C (promoted) and Guest B (updated + fresh grant from C) converge!
      await waitForCondition(
        () =>
          ownerChangesC.some((e) => e.isLocalOwner && e.newOwnerPeerId === guestC.peerId) &&
          ownerChangesB.some((e) => !e.isLocalOwner && e.newOwnerPeerId === guestC.peerId) &&
          refreshedGrantB.some((g) => g.ownerPeerId === guestC.peerId) &&
          lobbyC !== null
      );
      await lobbyC!.waitUntilReady(1500);

      // 3. Former Owner A comes back and probes the same password -> gets NEW Owner C's signed roomMeta!
      const probe = await probeRendezvousRoom(password, ownerA.peerId, {
        timeoutMs: 1500,
        brokers,
      });
      expect(probe.found).toBe(true);
      expect(probe.roomMeta).not.toBeNull();
      expect(probe.roomMeta!.ownerPeerId).toBe(guestC.peerId);
      expect(probe.roomMeta!.roomSessionId).toBe(roomSessionId);

      // 4. Former Owner A knocks -> New Owner C approves -> A rejoins the EXACT SAME room and sees BOTH C and B!
      let approvedA: RoomKnockApprovedResult | null = null;
      knockA = new RoomKnockClient({
        password,
        roomMeta: probe.roomMeta!,
        localPeerId: ownerA.peerId,
        localPublicKeyHex: ownerA.publicKeyHex,
        localName: 'DonoA',
        localColor: '#5865f2',
        localAvatar: null,
        signRoomAuthPayload: ownerA.signRoomAuthPayload,
        brokers,
        onApproved: (res) => {
          approvedA = res;
        },
        onRejected: () => {},
        onRoomClosed: () => {},
      });
      await waitForCondition(() => lobbyC!.getPendingRequests().some((r) => r.peerId === ownerA.peerId));
      await lobbyC!.approveRequest(ownerA.peerId);
      await waitForCondition(() => approvedA !== null);

      meshARejoined = new RoomRendezvousMesh({
        localPeerId: ownerA.peerId,
        localPublicKeyHex: ownerA.publicKeyHex,
        communityId: roomId,
        roomName: 'Squad Efêmera',
        password,
        sessionKeyHex: approvedA!.roomSessionKeyHex,
        roomSessionId,
        ownerPeerId: guestC.peerId,
        ownerPublicKeyHex: guestC.publicKeyHex,
        admissionGrant: approvedA!.grant,
        signRoomAuthPayload: ownerA.signRoomAuthPayload,
        brokers,
        getLocalPresence: makePresence(ownerA, 'DonoA'),
        onPeerPresence: (p) => seenByRejoinedA.add(p.peerId),
        onPeerOffline: () => {},
        onRtcSignal: () => {},
      });
      await meshARejoined.waitUntilReady(1500);
      await waitForCondition(
        () => seenByRejoinedA.has(guestC.peerId) && seenByRejoinedA.has(guestB.peerId)
      );
      expect(meshARejoined.isPeerAdmitted(guestB.peerId)).toBe(true);
      expect(meshARejoined.isPeerAdmitted(guestC.peerId)).toBe(true);
    } finally {
      await knockA?.destroy();
      await meshARejoined?.destroy();
      await lobbyC?.destroy();
      await meshC.destroy();
      await meshB.destroy();
      await lobbyA.destroy();
      await meshA.destroy();
    }
  });

  it('automatically promotes sole remaining user on abrupt Owner crash and rejects forged non-member handoff', async () => {
    globalThis.WebSocket = MockMqttWebSocket as unknown as typeof WebSocket;
    activeBroker = new InMemoryMqttBroker();
    const brokers = ['wss://mock-crash-failover.local/mqtt'];

    const password = 'sala-crash-failover';
    const { roomId } = await derivePasswordRoom(password);
    const { roomSessionId, roomSessionKeyHex } = generateRoomSessionSecrets();

    const ownerA = await createSignerIdentity();
    const guestB = await createSignerIdentity();
    const eve = await createSignerIdentity(); // unapproved attacker!

    const baseTs = Date.now() - 2000;
    const grantA = await issueGrant(ownerA, roomId, roomSessionId, ownerA, baseTs);
    const grantB = await issueGrant(ownerA, roomId, roomSessionId, guestB, baseTs + 500);

    const ownerChangesB: RoomOwnerChangedEvent[] = [];

    const meshA = new RoomRendezvousMesh({
      localPeerId: ownerA.peerId,
      localPublicKeyHex: ownerA.publicKeyHex,
      communityId: roomId,
      password,
      sessionKeyHex: roomSessionKeyHex,
      roomSessionId,
      ownerPeerId: ownerA.peerId,
      ownerPublicKeyHex: ownerA.publicKeyHex,
      admissionGrant: grantA,
      signRoomAuthPayload: ownerA.signRoomAuthPayload,
      brokers,
      getLocalPresence: () => ({
        peerId: ownerA.peerId,
        name: 'OwnerA',
        color: '#5865f2',
        avatar: null,
        communityId: roomId,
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

    const meshB = new RoomRendezvousMesh({
      localPeerId: guestB.peerId,
      localPublicKeyHex: guestB.publicKeyHex,
      communityId: roomId,
      password,
      sessionKeyHex: roomSessionKeyHex,
      roomSessionId,
      ownerPeerId: ownerA.peerId,
      ownerPublicKeyHex: ownerA.publicKeyHex,
      admissionGrant: grantB,
      signRoomAuthPayload: guestB.signRoomAuthPayload,
      brokers,
      onOwnerChanged: (ev) => ownerChangesB.push(ev),
      getLocalPresence: () => ({
        peerId: guestB.peerId,
        name: 'GuestB',
        color: '#23a55a',
        avatar: null,
        communityId: roomId,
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
      await Promise.all([meshA.waitUntilReady(1500), meshB.waitUntilReady(1500)]);
      await waitForCondition(() => meshB.hasActiveRemotePeers());

      // Attacker Eve attempts forged self-signed owner-handoff on session channel -> MUST BE REJECTED!
      const forgedTs = Date.now();
      const forgedCanon = buildRoomOwnerHandoffCanonical({
        roomId,
        roomSessionId,
        previousOwnerPeerId: ownerA.peerId,
        newOwnerPeerId: eve.peerId,
        newOwnerPublicKeyHex: eve.publicKeyHex,
        newOwnerName: 'Eve',
        ownerEpoch: 1,
        ts: forgedTs,
      });
      const forgedSig = await eve.signRoomAuthPayload(forgedCanon);
      await (
        meshB as unknown as {
          handleEnvelope: (env: unknown, now: number) => Promise<void>;
        }
      ).handleEnvelope(
        {
          mid: 'forged_1',
          from: eve.peerId,
          kind: 'owner-handoff',
          ts: forgedTs,
          communityId: roomId,
          ownerHandoff: {
            roomId,
            roomSessionId,
            previousOwnerPeerId: ownerA.peerId,
            newOwnerPeerId: eve.peerId,
            newOwnerPublicKeyHex: eve.publicKeyHex,
            newOwnerName: 'Eve',
            ownerEpoch: 1,
            ts: forgedTs,
            signerPeerId: eve.peerId,
            signerPublicKeyHex: eve.publicKeyHex,
            signatureHex: forgedSig,
          },
        },
        forgedTs
      );
      expect(meshB.getCurrentOwner().peerId).toBe(ownerA.peerId);
      expect(ownerChangesB.length).toBe(0);

      // Owner A crashes / drops (no graceful handoff!) -> B detects disconnect & promotes itself!
      meshB.notifyPeerDisconnected(ownerA.peerId);
      await waitForCondition(() => meshB.getCurrentOwner().peerId === guestB.peerId);
      expect(ownerChangesB.length).toBe(1);
      expect(ownerChangesB[0]?.isLocalOwner).toBe(true);
      expect(ownerChangesB[0]?.reason).toBe('failover');
      expect(meshB.getCurrentOwner().ownerEpoch).toBe(1);
    } finally {
      await meshB.destroy();
      await meshA.destroy();
    }
  });

  it('promotes a newly joined member via ownerLastSeenAt timeout even if Owner crashed before sending a single presence packet', async () => {
    vi.useFakeTimers();
    globalThis.WebSocket = MockMqttWebSocket as unknown as typeof WebSocket;
    activeBroker = new InMemoryMqttBroker();
    const brokers = ['wss://mock-silent-owner-crash.local/mqtt'];

    const password = 'sala-dono-caiu-imediato';
    const { roomId } = await derivePasswordRoom(password);
    const { roomSessionId, roomSessionKeyHex } = generateRoomSessionSecrets();

    const ownerA = await createSignerIdentity();
    const guestB = await createSignerIdentity();
    const grantB = await issueGrant(ownerA, roomId, roomSessionId, guestB, Date.now());

    const ownerChangesB: RoomOwnerChangedEvent[] = [];
    // Notice: Owner A NEVER connects to the session channel (simulates instant crash right after approving B!)
    const meshB = new RoomRendezvousMesh({
      localPeerId: guestB.peerId,
      localPublicKeyHex: guestB.publicKeyHex,
      communityId: roomId,
      password,
      sessionKeyHex: roomSessionKeyHex,
      roomSessionId,
      ownerPeerId: ownerA.peerId,
      ownerPublicKeyHex: ownerA.publicKeyHex,
      admissionGrant: grantB,
      signRoomAuthPayload: guestB.signRoomAuthPayload,
      brokers,
      onOwnerChanged: (ev) => ownerChangesB.push(ev),
      getLocalPresence: () => ({
        peerId: guestB.peerId,
        name: 'GuestB',
        color: '#23a55a',
        avatar: null,
        communityId: roomId,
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
      await (meshB as unknown as { bus: { readyPromise: Promise<void> } }).bus.readyPromise;
      await vi.advanceTimersByTimeAsync(25_000);
      // Allow the in-flight async Ed25519 handoff signature (libuv threadpool) started at t=25s to resolve
      vi.useRealTimers();
      await waitForCondition(() => meshB.getCurrentOwner().peerId === guestB.peerId, 2_000);
      expect(meshB.getCurrentOwner().peerId).toBe(guestB.peerId);
      expect(ownerChangesB.some((e) => e.isLocalOwner && e.reason === 'failover')).toBe(true);
    } finally {
      await meshB.destroy();
    }
  });

  it('migrates a waiting guest in RoomKnockClient seamlessly when Owner hands off gracefully', async () => {
    globalThis.WebSocket = MockMqttWebSocket as unknown as typeof WebSocket;
    activeBroker = new InMemoryMqttBroker();
    const brokers = ['wss://mock-knock-handoff.local/mqtt'];

    const password = 'sala-knock-migracao';
    const { roomId } = await derivePasswordRoom(password);
    const { roomSessionId, roomSessionKeyHex } = generateRoomSessionSecrets();

    const ownerA = await createSignerIdentity();
    const ownerB = await createSignerIdentity();
    const guestX = await createSignerIdentity();

    const lobbyA = new RoomLobbyHost({
      roomId,
      roomName: 'Sala Migração',
      password,
      roomSessionId,
      roomSessionKeyHex,
      ownerPeerId: ownerA.peerId,
      ownerPublicKeyHex: ownerA.publicKeyHex,
      ownerName: 'DonoA',
      signRoomAuthPayload: ownerA.signRoomAuthPayload,
      brokers,
      onRequestsChanged: () => {},
    });
    await lobbyA.waitUntilReady(1500);

    const probe = await probeRendezvousRoom(password, guestX.peerId, {
      timeoutMs: 1500,
      brokers,
    });
    expect(probe.roomMeta?.ownerPeerId).toBe(ownerA.peerId);

    const ownerUpdates: RoomProbeMetadata[] = [];
    let approved: RoomKnockApprovedResult | null = null;
    let closedCalled = false;

    const knockX = new RoomKnockClient({
      password,
      roomMeta: probe.roomMeta!,
      localPeerId: guestX.peerId,
      localPublicKeyHex: guestX.publicKeyHex,
      localName: 'GuestX',
      localColor: '#f0b232',
      localAvatar: null,
      signRoomAuthPayload: guestX.signRoomAuthPayload,
      brokers,
      onApproved: (res) => {
        approved = res;
      },
      onRejected: () => {},
      onRoomClosed: () => {
        closedCalled = true;
      },
      onOwnerChanged: (m) => ownerUpdates.push(m),
    });

    const lobbyB = new RoomLobbyHost({
      roomId,
      roomName: 'Sala Migração',
      password,
      roomSessionId,
      roomSessionKeyHex,
      ownerPeerId: ownerB.peerId,
      ownerPublicKeyHex: ownerB.publicKeyHex,
      ownerName: 'DonoB',
      signRoomAuthPayload: ownerB.signRoomAuthPayload,
      brokers,
      onRequestsChanged: () => {},
    });

    try {
      await lobbyB.waitUntilReady(1500);
      await waitForCondition(() => lobbyA.getPendingRequests().some((r) => r.peerId === guestX.peerId));

      // Owner A hands off to Owner B while Guest X is still waiting!
      const ts = Date.now();
      const canonical = buildRoomOwnerHandoffCanonical({
        roomId,
        roomSessionId,
        previousOwnerPeerId: ownerA.peerId,
        newOwnerPeerId: ownerB.peerId,
        newOwnerPublicKeyHex: ownerB.publicKeyHex,
        newOwnerName: 'DonoB',
        ownerEpoch: 1,
        ts,
      });
      const sig = await ownerA.signRoomAuthPayload(canonical);
      await lobbyA.destroy({
        sendRoomClosed: false,
        ownerHandoff: {
          roomId,
          roomSessionId,
          previousOwnerPeerId: ownerA.peerId,
          newOwnerPeerId: ownerB.peerId,
          newOwnerPublicKeyHex: ownerB.publicKeyHex,
          newOwnerName: 'DonoB',
          ownerEpoch: 1,
          ts,
          signerPeerId: ownerA.peerId,
          signerPublicKeyHex: ownerA.publicKeyHex,
          signatureHex: sig,
        },
      });

      // Guest X automatically retargets Owner B without getting kicked out, and Owner B approves!
      await waitForCondition(
        () =>
          ownerUpdates.some((m) => m.ownerPeerId === ownerB.peerId) &&
          lobbyB.getPendingRequests().some((r) => r.peerId === guestX.peerId)
      );
      expect(closedCalled).toBe(false);
      await lobbyB.approveRequest(guestX.peerId);
      await waitForCondition(() => approved !== null);
      expect(approved!.roomMeta.ownerPeerId).toBe(ownerB.peerId);
      expect(approved!.roomSessionKeyHex).toBe(roomSessionKeyHex);
    } finally {
      await knockX.destroy();
      await lobbyB.destroy();
      await lobbyA.destroy();
    }
  });

  it('wipes 100% of room and message data on leaveAndPurgeRoom() while preserving local identity', async () => {
    const bridge = new WebPlatformBridge({ signalEndpoint: null, profileId: 'ephemeral_qa' });
    const id = await bridge.init();

    const comm = await bridge.joinCommunityByPassword('sala-zero-rastro', 'Sala Efêmera');
    await bridge.sendChatMessage({
      channelId: 'geral',
      communityId: comm.id,
      text: 'Esta mensagem deve sumir 100% ao sair',
    });

    expect((await bridge.listCommunities()).length).toBe(1);
    expect((await bridge.listMessages({ channelId: 'geral', communityId: comm.id })).length).toBe(1);

    await bridge.leaveAndPurgeRoom(comm.id);

    expect(await bridge.listCommunities()).toEqual([]);
    expect(await bridge.listMessages({ channelId: 'geral', communityId: comm.id })).toEqual([]);
    expect((await bridge.getIdentity()).peerId).toBe(id.peerId);

    await bridge.destroy();
  });

  it('enforces ephemeral room wipe & owner handover contracts across UI and Rust sources', () => {
    const ctrl = readUiControllersSource();
    const libRs = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/src/lib.rs'), 'utf8');
    const cmdRs = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/src/commands.rs'), 'utf8');
    const storageRs = readFileSync(resolve(ROOT, 'crates/core/src/storage.rs'), 'utf8');

    // UI never persists session rooms in sessionStorage and hands off ownership + purges on leave
    expect(ctrl).not.toContain('saveSessionRoom(');
    expect(ctrl).toContain('handoffOwnershipBeforeLeaving()');
    expect(ctrl).toContain('leaveAndPurgeRoom');
    expect(ctrl).toContain('notifyPeerDisconnected(peerId)');

    // Rust Desktop purges 100% of ephemeral rooms on startup, leave command, and window close
    expect(libRs).toContain('purge_all_ephemeral_rooms()');
    expect(libRs).toContain('commands::leave_and_purge_room');
    expect(cmdRs).toContain('pub async fn leave_and_purge_room');
    expect(cmdRs).toContain('clear_staged_media()');
    expect(storageRs).toContain('pub fn purge_all_ephemeral_rooms');
  });
});
