import { afterEach, describe, expect, it, vi } from 'vitest';
import { RoomLobbyHost } from '../packages/core/src/index.js';
import {
  DOMAIN_ROOM_AUTH_V1,
  generateRoomSessionSecrets,
  generateEd25519KeyPair,
  generateEphemeralEcdhKeyPair,
  buildRoomJoinRequestCanonical,
  buildRoomJoinCancelCanonical,
  signEd25519Bytes,
  utf8Encode,
  type RoomKnockRequest,
} from '../packages/protocol/src/index.js';
import {
  createRoomModerationController,
  type RoomModerationControllerDeps,
} from '../packages/ui/src/controllers/room-moderation-controller.js';
import { createRoomApprovalUiController } from '../packages/ui/src/controllers/room-approval-ui.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup() {
  const sign = vi.fn(async (_canonical: string) => 'aa'.repeat(64));
  const rtc = {
    sendToPeerById: vi.fn(() => true), broadcast: vi.fn(() => 1),
    peers: new Map(['guest', 'other'].map((peer) => [peer, { dc: { readyState: 'open' } }])),
  };
  const auth = {
    communityId: 'test', isOwner: true, roomSessionId: 'session',
    ownerPeerId: 'owner', ownerPublicKeyHex: 'ff'.repeat(32),
  };
  const deps = {
    bridge: { signRoomAuthPayload: sign }, getActiveRoomAuth: () => auth,
    state: { joined: true, peerId: 'owner', peers: new Map(), profile: { name: 'Ana' } },
    getRtc: () => rtc, toast: vi.fn(), isDestroyed: () => false, revokePeerAdmission: vi.fn(),
    dropPeerLocally: vi.fn(), onApplyScreenSpotlight: vi.fn(), onApplyCameraSpotlight: vi.fn(),
    onPermissionsUiChanged: vi.fn(), onRoomSoundboardChanged: vi.fn(),
  };
  const ctrl = createRoomModerationController(deps as unknown as RoomModerationControllerDeps);
  return { ctrl, rtc, deps, sign, auth };
}

describe('Owner action and snapshot lifecycle', () => {
  it('keeps the previous soundboard and spotlight settings when signing fails', async () => {
    const { ctrl, sign, deps } = setup();
    sign.mockRejectedValue(new Error('unavailable'));
    expect(await ctrl.setAllowMemberSoundboard(true)).toBe(false);
    expect(ctrl.isAllowMemberSoundboard()).toBe(false);
    expect(await ctrl.setSpotlight({ peerId: 'guest', kind: 'screen' })).toBe(false);
    expect(ctrl.getSpotlight()).toBeNull();
    expect(deps.onApplyScreenSpotlight).not.toHaveBeenCalled();
    expect(await ctrl.addRoomSound({
      hash: 'a'.repeat(64), name: 'Nota', emoji: '🔔', mime: 'audio/wav', sizeBytes: 4096,
      durationMs: 1500, trimStartSec: 0, trimEndSec: 1.5, volume: 1, peaks: [20, 40],
    })).toBeNull();
    expect(ctrl.getRoomSounds()).toEqual([]);
  });

  it('never applies a delayed kick or schedules a disconnect in a subsequent session', async () => {
    vi.useFakeTimers();
    const { ctrl, deps, sign, rtc } = setup();
    const slow = deferred<string>();
    sign.mockReturnValueOnce(slow.promise);
    const kicking = ctrl.kickPeer('guest');
    ctrl.resetRoom();
    slow.resolve('aa'.repeat(64));
    expect(await kicking).toBe(false);
    await vi.advanceTimersByTimeAsync(300);
    expect(deps.revokePeerAdmission).not.toHaveBeenCalled();
    expect(deps.dropPeerLocally).not.toHaveBeenCalled();
    expect(rtc.broadcast).not.toHaveBeenCalled();
    expect(deps.toast).not.toHaveBeenCalled();
  });

  it('cancels outstanding disconnect timers after a change of ownership', async () => {
    vi.useFakeTimers();
    const { ctrl, deps, auth } = setup();
    expect(await ctrl.kickPeer('guest')).toBe(true);
    auth.isOwner = false;
    auth.ownerPeerId = 'other';
    ctrl.handleOwnerChanged();
    await vi.advanceTimersByTimeAsync(300);
    expect(deps.dropPeerLocally).not.toHaveBeenCalled();
  });

  it('does not sign the second half of a voice command with the next session', async () => {
    const { ctrl, sign, auth, rtc } = setup();
    const slow = deferred<string>();
    sign.mockReturnValueOnce(slow.promise);
    const mute = ctrl.setPeerForceMute('guest', true);
    ctrl.resetRoom();
    auth.roomSessionId = 'new-session';
    slow.resolve('aa'.repeat(64));
    expect(await mute).toBe(false);
    expect(sign).toHaveBeenCalledOnce();
    expect(rtc.broadcast).not.toHaveBeenCalled();
  });

  it('keeps only the latest spotlight after out-of-order signing', async () => {
    const { ctrl, deps, sign } = setup();
    const slow = deferred<string>();
    sign.mockReturnValueOnce(slow.promise);
    const first = ctrl.setSpotlight({ peerId: 'guest', kind: 'screen' });
    expect(await ctrl.setSpotlight({ peerId: 'other', kind: 'camera' })).toBe(true);
    slow.resolve('aa'.repeat(64));
    expect(await first).toBe(false);
    expect(deps.onApplyScreenSpotlight).not.toHaveBeenCalled();
    expect(deps.onApplyCameraSpotlight).toHaveBeenCalledWith('other');
  });

  it('delivers the first permissions snapshot to concurrent joins using one signature', async () => {
    vi.useFakeTimers();
    const { ctrl, rtc, sign } = setup();
    ctrl.handlePeerConnected('guest');
    ctrl.handlePeerConnected('other');
    await vi.advanceTimersByTimeAsync(0);
    expect(sign).toHaveBeenCalledOnce();
    expect(rtc.sendToPeerById).toHaveBeenCalledWith('guest', expect.objectContaining({ type: 'room-permissions-sync' }));
    expect(rtc.sendToPeerById).toHaveBeenCalledWith('other', expect.objectContaining({ type: 'room-permissions-sync' }));
  });

  it('retries a failed snapshot instead of leaving a new peer out of sync', async () => {
    vi.useFakeTimers();
    const { ctrl, rtc, sign } = setup();
    sign.mockRejectedValueOnce(new Error('IPC interrupted'));
    rtc.sendToPeerById.mockReturnValueOnce(false);
    ctrl.handlePeerConnected('guest');
    await vi.advanceTimersByTimeAsync(1800);
    expect(sign).toHaveBeenCalledTimes(2);
    expect(rtc.sendToPeerById).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});

async function createLobby() {
  const owner = await generateEd25519KeyPair();
  const guest = await generateEd25519KeyPair();
  const keys = await generateEphemeralEcdhKeyPair();
  const session = generateRoomSessionSecrets();
  const signGuest = (body: string) => signEd25519Bytes(guest.seedHex, utf8Encode(DOMAIN_ROOM_AUTH_V1 + body));
  const signOwner = vi.fn((body: string) => signEd25519Bytes(owner.seedHex, utf8Encode(DOMAIN_ROOM_AUTH_V1 + body)));
  const changed = vi.fn();
  const approved = vi.fn();
  const publish = vi.fn(() => 1);
  const host = new RoomLobbyHost({
    roomId: 'room-test', roomName: 'Teste', password: 'test123', ...session,
    ownerPeerId: owner.peerId, ownerPublicKeyHex: owner.publicKeyHex, ownerName: 'Ana',
    signRoomAuthPayload: signOwner, onRequestsChanged: changed, onPeerApproved: approved,
    brokers: [], localTransport: { subscribe: () => () => {}, publish },
  });
  const receiver = host as unknown as { handleEnvelope: (env: object, now: number) => Promise<void> };
  await host.waitUntilReady(1500);
  const common = {
    roomId: 'room-test', roomSessionId: session.roomSessionId, peerId: guest.peerId,
    publicKeyHex: guest.publicKeyHex,
  };
  const knock = async (requestId: string, ts = Date.now()) => {
    const body = { ...common, requestId, ts, name: 'Bob', color: '#5865f2', avatar: null, guestEcdhPubB64: keys.publicKeyB64 };
    const signatureHex = await signGuest(buildRoomJoinRequestCanonical(body));
    await receiver.handleEnvelope({ from: guest.peerId, kind: 'join-request', knock: { ...body, signatureHex } }, Date.now());
  };
  const cancel = async (requestId: string) => {
    const body = { ...common, requestId, ts: Date.now() };
    const signatureHex = await signGuest(buildRoomJoinCancelCanonical(body));
    await receiver.handleEnvelope({ from: guest.peerId, kind: 'join-cancel', cancel: { ...body, signatureHex } }, Date.now());
  };
  return { host, knock, cancel, signOwner, changed, approved, publish, peer: guest.peerId };
}

describe('Lobby cancellation and approval ordering', () => {
  it('leaves the request pending when no transport accepted the approval', async () => {
    const { host, knock, peer, approved, publish } = await createLobby();
    try {
      await knock('current');
      publish.mockReturnValueOnce(0);
      await expect(host.approveRequest(peer)).rejects.toThrow('enviar a aprovação');
      expect(host.getAdmittedGrant(peer)).toBeUndefined();
      expect(host.getPendingRequests()).toHaveLength(1);
      expect(approved).not.toHaveBeenCalled();
      expect(await host.approveRequest(peer)).toBeTruthy();
    } finally { await host.destroy({ sendRoomClosed: false }); }
  });

  it('refreshes an existing request only once, and ignores cancellation of the previous request', async () => {
    const { host, knock, cancel, changed } = await createLobby();
    try {
      await knock('previous');
      await knock('previous');
      expect(changed).toHaveBeenCalledOnce();
      await knock('current');
      expect(changed).toHaveBeenCalledTimes(2);
      await cancel('previous');
      expect(host.getPendingRequests().map((r) => r.requestId)).toEqual(['current']);
      await cancel('current');
      await knock('current');
      expect(host.getPendingRequests()).toEqual([]);
    } finally { await host.destroy({ sendRoomClosed: false }); }
  });

  it('leaves an approval retryable after the decision signature fails', async () => {
    const { host, knock, signOwner, peer, approved } = await createLobby();
    try {
      await knock('current');
      signOwner.mockResolvedValueOnce('aa'.repeat(64)).mockRejectedValueOnce(new Error('signing failed'));
      await expect(host.approveRequest(peer)).rejects.toThrow('signing failed');
      expect(host.getAdmittedGrant(peer)).toBeUndefined();
      expect(host.getPendingRequests()).toHaveLength(1);
      expect(approved).not.toHaveBeenCalled();
      expect(await host.approveRequest(peer)).toBeTruthy();
      expect(approved).toHaveBeenCalledOnce();
    } finally { await host.destroy({ sendRoomClosed: false }); }
  });

  it('cancels an approval waiting for a signature without removing a fresh knock', async () => {
    const { host, knock, cancel, signOwner, peer, approved, publish } = await createLobby();
    try {
      await knock('previous');
      const slow = deferred<string>();
      signOwner.mockReturnValueOnce(slow.promise);
      const approval = host.approveRequest(peer);
      await Promise.resolve();
      expect(signOwner).toHaveBeenCalledOnce();
      await cancel('previous');
      await knock('current');
      slow.resolve('aa'.repeat(64));
      expect(await approval).toBeNull();
      expect(host.getAdmittedGrant(peer)).toBeUndefined();
      expect(approved).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      expect(host.getPendingRequests().map((r) => r.requestId)).toEqual(['current']);
    } finally { await host.destroy({ sendRoomClosed: false }); }
  });
});

describe('Approval panel', () => {
  it('allows a retry on errors and isolates busy buttons across consecutive requests from the same guest', async () => {
    const button = Object.assign(new EventTarget(), { disabled: false });
    const banner = { classList: { add: vi.fn(), remove: vi.fn() } };
    const subtitle = { textContent: '' };
    const elements = new Map<string, unknown>([
      ['btn-knock-banner-accept', button], ['room-knock-banner', banner], ['room-knock-banner-sub', subtitle],
    ]);
    vi.stubGlobal('document', Object.assign(new EventTarget(), { getElementById: (id: string) => elements.get(id) }));
    const slow = deferred<void>();
    const approve = vi.fn().mockReturnValueOnce(slow.promise).mockRejectedValueOnce(new Error('failed'));
    const alert = vi.fn();
    const ui = createRoomApprovalUiController({
      onApprovePeer: approve, onRejectPeer: vi.fn(), onCancelWaiting: vi.fn(), onBackFromWaiting: vi.fn(),
      onNewRequestAlert: alert,
    });
    const request = (requestId: string) => ({ requestId, peerId: 'guest', name: 'Bob', receivedAt: Date.now() } as RoomKnockRequest);
    ui.setOwnerVisibility(true);
    ui.updatePendingRequests([request('previous')]);
    button.dispatchEvent(new Event('click'));
    expect(button.disabled).toBe(true);
    ui.updatePendingRequests([request('current')]);
    expect(button.disabled).toBe(false);
    button.dispatchEvent(new Event('click'));
    await Promise.resolve();
    expect(button.disabled).toBe(false);
    expect(subtitle.textContent).toContain('Tente novamente');
    slow.resolve();
    await Promise.resolve();
    expect(approve).toHaveBeenCalledTimes(2);
    expect(alert).toHaveBeenCalledTimes(2);
    ui.destroy();
    ui.updatePendingRequests([request('late')]);
    expect(alert).toHaveBeenCalledTimes(2);
  });
});
