import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  DOMAIN_ROOM_AUTH_V1,
  generateEd25519KeyPair,
  signEd25519Bytes,
  utf8Encode,
  buildRoomAdmissionGrantCanonical,
  buildRoomOwnerHandoffCanonical,
  isValidReactionEmoji,
  type RoomAdmissionGrant,
} from '../packages/protocol/src/index.js';
import {
  FileTransferManager,
  RoomRendezvousMesh,
  RTCMesh,
  type WireOwnerHandoff,
} from '../packages/core/src/index.js';
import { WebPlatformBridge } from '../packages/platform/src/web.js';
import { readUiControllersSource } from './helpers.ts';

function signAuth(seedHex: string, canonical: string): Promise<string> {
  return signEd25519Bytes(seedHex, utf8Encode(`${DOMAIN_ROOM_AUTH_V1}${canonical}`));
}

function makeGrant(
  owner: Awaited<ReturnType<typeof generateEd25519KeyPair>>,
  member: Awaited<ReturnType<typeof generateEd25519KeyPair>>,
  roomId: string,
  roomSessionId: string,
  issuedAt: number
): Promise<RoomAdmissionGrant> {
  const body = {
    version: 1 as const,
    roomId,
    roomSessionId,
    ownerPeerId: owner.peerId,
    ownerPublicKeyHex: owner.publicKeyHex,
    peerId: member.peerId,
    peerPublicKeyHex: member.publicKeyHex,
    issuedAt,
    expiresAt: issuedAt + 60 * 60 * 1000,
  };
  return signAuth(owner.seedHex, buildRoomAdmissionGrantCanonical(body)).then(
    (signatureHex) => ({ ...body, signatureHex })
  );
}

describe('Bug Hunt & QA Audit Regressions (12 fixes across Protocol, Core, Platform, UI)', () => {
  it('SEC-1: isValidReactionEmoji rejects prototype-polluting / Object.prototype keys and WebPlatformBridge.toggleReaction handles safely', async () => {
    for (const bad of [
      '__proto__',
      'constructor',
      'prototype',
      'toString',
      'valueOf',
      'hasOwnProperty',
      'isPrototypeOf',
      'propertyIsEnumerable',
      'toLocaleString',
    ]) {
      expect(isValidReactionEmoji(bad)).toBe(false);
    }
    expect(isValidReactionEmoji('👍')).toBe(true);
    expect(isValidReactionEmoji('🔥')).toBe(true);
    expect(isValidReactionEmoji('❤️')).toBe(true);

    const bridge = new WebPlatformBridge({
      profileId: `sec1_${Date.now()}_${Math.random().toString(36).slice(2)}`,
      signalEndpoint: null,
    });
    await bridge.init();
    const sent = await bridge.sendChatMessage({
      channelId: 'geral',
      communityId: 'room_sec1',
      text: 'hello',
    });
    await expect(
      bridge.toggleReaction({
        id: sent.id,
        channelId: 'geral',
        communityId: 'room_sec1',
        emoji: 'toString',
      })
    ).resolves.toBeNull();
    await expect(
      bridge.toggleReaction({
        id: sent.id,
        channelId: 'geral',
        communityId: 'room_sec1',
        emoji: 'constructor',
      })
    ).resolves.toBeNull();
    const ok = await bridge.toggleReaction({
      id: sent.id,
      channelId: 'geral',
      communityId: 'room_sec1',
      emoji: '👍',
      active: true,
    });
    expect(ok?.reactions['👍']).toContain(sent.peerId);
    await bridge.destroy();
  });

  it('CORE-1: simultaneous equal-epoch crash-failover claims converge deterministically to the same owner (zero split-brain)', async () => {
    const ownerA = await generateEd25519KeyPair();
    const guestB = await generateEd25519KeyPair();
    const guestC = await generateEd25519KeyPair();

    const roomId = 'pw_splitbrain_test';
    const roomSessionId = 'aabbccddeeff00112233445566778899';
    const sessionKeyHex = '11'.repeat(32);
    const now = Date.now();

    const grantB = await makeGrant(ownerA, guestB, roomId, roomSessionId, now - 20_000);
    const grantC = await makeGrant(ownerA, guestC, roomId, roomSessionId, now - 5_000); // C joined AFTER B -> C wins!

    const ownerChangesOnB: string[] = [];
    const ownerChangesOnC: string[] = [];

    const meshB = new RoomRendezvousMesh({
      localPeerId: guestB.peerId,
      localPublicKeyHex: guestB.publicKeyHex,
      communityId: roomId,
      roomName: 'Split Test',
      password: 'secret',
      sessionKeyHex,
      roomSessionId,
      ownerPeerId: ownerA.peerId,
      ownerPublicKeyHex: ownerA.publicKeyHex,
      admissionGrant: grantB,
      signRoomAuthPayload: (p) => signAuth(guestB.seedHex, p),
      onOwnerChanged: (ev) => ownerChangesOnB.push(ev.newOwnerPeerId),
      getLocalPresence: () => ({
        peerId: guestB.peerId,
        name: 'GuestB',
        color: '#5865f2',
        avatar: null,
        communityId: roomId,
        voiceChannel: 'voz',
        muted: false,
        deafened: false,
        screenSharing: false,
        micAvailable: true,
        stateSeq: 1,
      }),
      onPeerPresence: () => {},
      onPeerOffline: () => {},
      onRtcSignal: () => {},
      brokers: [],
    });

    const meshC = new RoomRendezvousMesh({
      localPeerId: guestC.peerId,
      localPublicKeyHex: guestC.publicKeyHex,
      communityId: roomId,
      roomName: 'Split Test',
      password: 'secret',
      sessionKeyHex,
      roomSessionId,
      ownerPeerId: ownerA.peerId,
      ownerPublicKeyHex: ownerA.publicKeyHex,
      admissionGrant: grantC,
      signRoomAuthPayload: (p) => signAuth(guestC.seedHex, p),
      onOwnerChanged: (ev) => ownerChangesOnC.push(ev.newOwnerPeerId),
      getLocalPresence: () => ({
        peerId: guestC.peerId,
        name: 'GuestC',
        color: '#23a55a',
        avatar: null,
        communityId: roomId,
        voiceChannel: 'voz',
        muted: false,
        deafened: false,
        screenSharing: false,
        micAvailable: true,
        stateSeq: 1,
      }),
      onPeerPresence: () => {},
      onPeerOffline: () => {},
      onRtcSignal: () => {},
      brokers: [],
    });

    await (meshB as unknown as { readyPromise: Promise<void> }).readyPromise;
    await (meshC as unknown as { readyPromise: Promise<void> }).readyPromise;

    // Both B and C independently failover to epoch 1 (simulating partial visibility when A crashes)
    meshB.notifyPeerDisconnected(ownerA.peerId);
    meshC.notifyPeerDisconnected(ownerA.peerId);
    await new Promise((r) => setTimeout(r, 40));

    expect(meshB.getCurrentOwner().peerId).toBe(guestB.peerId);
    expect(meshB.getCurrentOwner().ownerEpoch).toBe(1);
    expect(meshC.getCurrentOwner().peerId).toBe(guestC.peerId);
    expect(meshC.getCurrentOwner().ownerEpoch).toBe(1);

    // Now exchange their epoch-1 failover handoff envelopes across the mesh!
    const ts = Date.now();
    const handoffC: WireOwnerHandoff = {
      roomId,
      roomSessionId,
      previousOwnerPeerId: ownerA.peerId,
      newOwnerPeerId: guestC.peerId,
      newOwnerPublicKeyHex: guestC.publicKeyHex,
      newOwnerName: 'GuestC',
      ownerEpoch: 1,
      ts,
      signerPeerId: guestC.peerId,
      signerPublicKeyHex: guestC.publicKeyHex,
      signatureHex: await signAuth(
        guestC.seedHex,
        buildRoomOwnerHandoffCanonical({
          roomId,
          roomSessionId,
          previousOwnerPeerId: ownerA.peerId,
          newOwnerPeerId: guestC.peerId,
          newOwnerPublicKeyHex: guestC.publicKeyHex,
          newOwnerName: 'GuestC',
          ownerEpoch: 1,
          ts,
        })
      ),
    };
    const handoffB: WireOwnerHandoff = {
      roomId,
      roomSessionId,
      previousOwnerPeerId: ownerA.peerId,
      newOwnerPeerId: guestB.peerId,
      newOwnerPublicKeyHex: guestB.publicKeyHex,
      newOwnerName: 'GuestB',
      ownerEpoch: 1,
      ts,
      signerPeerId: guestB.peerId,
      signerPublicKeyHex: guestB.publicKeyHex,
      signatureHex: await signAuth(
        guestB.seedHex,
        buildRoomOwnerHandoffCanonical({
          roomId,
          roomSessionId,
          previousOwnerPeerId: ownerA.peerId,
          newOwnerPeerId: guestB.peerId,
          newOwnerPublicKeyHex: guestB.publicKeyHex,
          newOwnerName: 'GuestB',
          ownerEpoch: 1,
          ts,
        })
      ),
    };

    // Deliver C's epoch-1 claim to B and B's epoch-1 claim to C
    await (meshB as unknown as { handleEnvelope: (e: unknown, n: number) => Promise<void> }).handleEnvelope(
      {
        mid: 'm_c1',
        from: guestC.peerId,
        kind: 'owner-handoff',
        ts,
        admissionGrant: grantC,
        ownerHandoff: handoffC,
      },
      ts
    );
    await (meshC as unknown as { handleEnvelope: (e: unknown, n: number) => Promise<void> }).handleEnvelope(
      {
        mid: 'm_b1',
        from: guestB.peerId,
        kind: 'owner-handoff',
        ts,
        admissionGrant: grantB,
        ownerHandoff: handoffB,
      },
      ts
    );

    // BOTH B and C MUST converge to GuestC (higher grant issuedAt)!
    expect(meshB.getCurrentOwner().peerId).toBe(guestC.peerId);
    expect(meshC.getCurrentOwner().peerId).toBe(guestC.peerId);
    expect(ownerChangesOnB.at(-1)).toBe(guestC.peerId);
    expect(ownerChangesOnC.at(-1)).toBe(guestC.peerId);

    await meshB.destroy();
    await meshC.destroy();
  });

  it('CORE-2: FileTransferManager reserves outbound slots synchronously before ensureFileChannel resolves and refreshes slow-link activity', async () => {
    let resolveChannel!: (dc: RTCDataChannel | null) => void;
    const channelPromise = new Promise<RTCDataChannel | null>((r) => {
      resolveChannel = r;
    });
    const sentControl: Array<{ peerId: string; msg: Record<string, unknown> }> = [];
    const sentBinary: ArrayBuffer[] = [];

    const fakeDc = {
      readyState: 'open',
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      send: (buf: ArrayBuffer) => sentBinary.push(buf),
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as RTCDataChannel;

    const fakeRtc = {
      peers: new Map([['peerB', {}]]),
      ensureFileChannel: vi.fn(() => channelPromise),
      sendToPeerById: (peerId: string, msg: Record<string, unknown>) => {
        sentControl.push({ peerId, msg });
        return true;
      },
      hasActiveRealtimeMedia: () => false,
    } as unknown as RTCMesh;

    const mgr = new FileTransferManager({
      localPeerId: 'peerA',
      getRtc: () => fakeRtc,
    });
    const file = new File([new Uint8Array(2048)], 'sample.bin', { type: 'application/octet-stream' });
    mgr.registerLocalFile('f1', file, {
      id: 'f1',
      name: 'sample.bin',
      size: 2048,
      mime: 'application/octet-stream',
      ownerPeerId: 'peerA',
    });

    // Fire 6 concurrent file-reqs BEFORE ensureFileChannel resolves (MAX_OUTBOUND_PER_PEER = 4)
    // Plus a duplicate transferNumId = 1
    mgr.handleControlMessage('peerB', { type: 'file-req', fileId: 'f1', transferNumId: 1 });
    mgr.handleControlMessage('peerB', { type: 'file-req', fileId: 'f1', transferNumId: 1 }); // dup!
    mgr.handleControlMessage('peerB', { type: 'file-req', fileId: 'f1', transferNumId: 2 });
    mgr.handleControlMessage('peerB', { type: 'file-req', fileId: 'f1', transferNumId: 3 });
    mgr.handleControlMessage('peerB', { type: 'file-req', fileId: 'f1', transferNumId: 4 });
    mgr.handleControlMessage('peerB', { type: 'file-req', fileId: 'f1', transferNumId: 5 }); // exceeds 4!

    // Request #5 must already be rejected synchronously with file-error BEFORE channel opens
    expect(sentControl.some((c) => c.msg.type === 'file-error' && c.msg.transferNumId === 5)).toBe(
      true
    );

    resolveChannel(fakeDc);
    await new Promise((r) => setTimeout(r, 30));

    // Only transferNumIds 1, 2, 3, 4 should have sent file-accept (never duplicate #1 or rejected #5!)
    const accepts = sentControl.filter((c) => c.msg.type === 'file-accept').map((c) => c.msg.transferNumId);
    expect(accepts.sort()).toEqual([1, 2, 3, 4]);
    mgr.destroy();
  });

  it('CORE-3: RTCMesh ignores NaN / out-of-range pong timestamps so entry.rttMs is never poisoned', () => {
    const rtc = new RTCMesh({
      localPeerId: 'peerLocal',
      signaling: { sendSignal: () => {} },
      getLocalProfile: () => ({
        peerId: 'peerLocal',
        name: 'Local',
        color: '#5865f2',
        avatar: null,
        voiceChannel: 'voz',
        muted: false,
        deafened: false,
        screenSharing: false,
        micAvailable: true,
        stateSeq: 1,
      }),
    });

    const entry = {
      peerId: 'peerRemote',
      rttMs: 25 as number | null,
      baselineRttMs: 25 as number | null,
      lastIceRttAt: 0,
      connectionState: 'connected',
      pingDc: null as RTCDataChannel | null,
      dc: null as RTCDataChannel | null,
    };
    const fakePingDc = {
      readyState: 'open',
      onmessage: null as ((ev: MessageEvent) => void) | null,
      onclose: null as (() => void) | null,
      send: () => {},
    } as unknown as RTCDataChannel;

    (rtc as unknown as { attachPingChannel: (e: unknown, dc: RTCDataChannel) => void }).attachPingChannel(
      entry,
      fakePingDc
    );

    // Send malformed / adversarial pong timestamps
    fakePingDc.onmessage?.({ data: JSON.stringify({ type: 'pong', ts: null }) } as MessageEvent);
    fakePingDc.onmessage?.({ data: JSON.stringify({ type: 'pong', ts: -9999999 }) } as MessageEvent);
    fakePingDc.onmessage?.({ data: JSON.stringify({ type: 'pong', ts: 1e15 }) } as MessageEvent);

    expect(entry.rttMs).toBe(25);
    expect(Number.isFinite(entry.rttMs)).toBe(true);
    rtc.destroy();
  });

  it('PLAT-1: WebPlatformBridge fast leave-then-rejoin does NOT wipe newly joined room after leaveAndPurgeRoom awaits', async () => {
    const bridge = new WebPlatformBridge({
      profileId: `plat1_${Date.now()}_${Math.random().toString(36).slice(2)}`,
      signalEndpoint: null,
    });
    await bridge.init();

    const roomA = await bridge.joinCommunityByPassword('roomA_pass', 'Sala A', { isOwner: true });
    expect(roomA.id).toBeTruthy();

    // Trigger leaveAndPurgeRoom fire-and-forget AND immediately join Room B on the next tick!
    const leaveP = bridge.leaveAndPurgeRoom(roomA.id);
    const roomB = await bridge.joinCommunityByPassword('roomB_pass', 'Sala B', { isOwner: true });
    await leaveP;

    const listed = await bridge.listCommunities();
    expect(listed.some((c) => c.id === roomB.id)).toBe(true);
    expect(listed.some((c) => c.id === roomA.id)).toBe(false);
    await bridge.destroy();
  });

  it('UI-1, UI-2, UI-3, UI-4: app-controller source preserves Lightbox attempt cleanup, chunk isolation, leak guards, and full exit teardown', () => {
    const src = readUiControllersSource();
    // UI-1: tryNext calls cleanupLightboxAttemptResources (NOT cleanupLightboxPlaybackResources which revokes temp URLs)
    expect(src).toContain('function cleanupLightboxAttemptResources(): void');
    expect(src).toMatch(/const tryNext = \(\): void => \{\s*if \(seq !== lightboxSessionSeq\) return;\s*cleanupLightboxAttemptResources\(\);/);
    // UI-2: chat-chunk keyed by `${fromPeerId}:${msg.msgId}`, checks acc.total !== total, supports historySync, and persists accepted messages only
    expect(src).toContain('const chunkKey = `${fromPeerId}:${msg.msgId}`;');
    expect(src).toContain('else if (acc.total !== total)');
    expect(src).toContain('const isHistoryChunk = msg.historySync === true;');
    expect(src).toContain('const isThirdPartySync = Boolean(fromPeerId && fromPeerId !== existing.peerId);');
    // UI-3: post-await createObjectURL guarded by mediaPreviewCache identity
    expect(src).toContain('mediaPreviewCache.get(entry.fileId) === entry');
    expect(src).toContain('mediaPreviewCache.get(cached.fileId) === cached');
    // UI-4: disconnectFromActiveRoom closes Lightbox, exits fullscreen, clears unreadCounts & deletedMsgIds
    expect(src).toMatch(/function disconnectFromActiveRoom[\s\S]*closeLightbox\(\);[\s\S]*state\.unreadCounts\.clear\(\);[\s\S]*state\.deletedMsgIds\.clear\(\);/);
  });
});
