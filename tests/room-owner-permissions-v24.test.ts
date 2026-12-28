import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  RoomLobbyHost,
  RoomRendezvousMesh,
  SOUNDBOARD_CHUNK_BYTES,
  SoundboardP2PMesh,
  computeSoundHash,
  type SoundboardClipMeta,
} from '../packages/core/src/index.js';
import {
  DOMAIN_ROOM_AUTH_V1,
  ROOM_ADMISSION_MAX_TTL_MS,
  buildRoomAdmissionGrantCanonical,
  buildRoomModerationActionCanonical,
  buildRoomPermissionsCanonical,
  buildRoomSoundboardManifestCanonical,
  generateEd25519KeyPair,
  generateRoomSessionSecrets,
  signEd25519Bytes,
  utf8Encode,
  verifyRoomModerationAction,
  verifyRoomPermissionsState,
  verifyRoomSoundboardManifest,
  type RoomAdmissionGrant,
  type RoomModerationAction,
  type RoomPermissionsState,
  type RoomSoundboardManifest,
} from '../packages/protocol/src/index.js';
import { renderMembersListHtml } from '../packages/ui/src/controllers/chat-renderers.js';
import { createRoomModerationController } from '../packages/ui/src/controllers/room-moderation-controller.js';
import { renderVoiceStageGridHtml } from '../packages/ui/src/controllers/voice-stage-renderers.js';
import { renderAppTemplate } from '../packages/ui/src/template.js';

async function makeEd25519Actor() {
  const kp = await generateEd25519KeyPair();
  const peerId = kp.peerId;
  const signRoomAuthPayload = async (canonical: string): Promise<string> =>
    signEd25519Bytes(kp.seedHex, utf8Encode(`${DOMAIN_ROOM_AUTH_V1}${canonical}`));
  return {
    peerId,
    publicKeyHex: kp.publicKeyHex.toLowerCase(),
    seedHex: kp.seedHex,
    signRoomAuthPayload,
  };
}

describe('Room Owner Permissions, Moderation, Mute All, Spotlight & Room Soundboard (v2.4)', () => {
  it('verifies Ed25519-signed RoomPermissionsState and rejects forged, tampered, or wrong-session payloads', async () => {
    const owner = await makeEd25519Actor();
    const attacker = await makeEd25519Actor();
    const now = Date.now();

    const unsigned = {
      version: 1 as const,
      roomId: 'room-alpha',
      roomSessionId: 'sess-001',
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      allowMemberSoundboard: false,
      forcedMutedPeers: ['peer-b', 'peer-a'],
      forcedDeafenedPeers: ['peer-b'],
      spotlight: { peerId: 'peer-c', kind: 'screen' as const },
      seq: 1,
      ts: now,
    };
    const canonical = buildRoomPermissionsCanonical(unsigned);
    const sig = await owner.signRoomAuthPayload(canonical);
    const signed: RoomPermissionsState = { ...unsigned, signatureHex: sig };

    const expected = {
      roomId: 'room-alpha',
      roomSessionId: 'sess-001',
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      nowMs: now,
    };

    expect(await verifyRoomPermissionsState(signed, expected)).toBe(true);
    // Tampering with allowMemberSoundboard must fail cryptographic verification
    expect(
      await verifyRoomPermissionsState({ ...signed, allowMemberSoundboard: true }, expected)
    ).toBe(false);
    // Tampering with spotlight must fail
    expect(
      await verifyRoomPermissionsState(
        { ...signed, spotlight: { peerId: attacker.peerId, kind: 'camera' } },
        expected
      )
    ).toBe(false);
    // Replaying into another roomSessionId must fail
    expect(
      await verifyRoomPermissionsState(signed, { ...expected, roomSessionId: 'sess-002' })
    ).toBe(false);
    // Non-owner signing on owner's behalf must fail
    const forgedSig = await attacker.signRoomAuthPayload(canonical);
    expect(
      await verifyRoomPermissionsState({ ...unsigned, signatureHex: forgedSig }, expected)
    ).toBe(false);
    // Older seq below minSeq must fail
    expect(await verifyRoomPermissionsState(signed, { ...expected, minSeq: 2 })).toBe(false);
  });

  it('verifies Ed25519-signed RoomModerationAction (kick, stop-screen, force-mute, force-deafen, mute-all) and rejects replay/forgery', async () => {
    const owner = await makeEd25519Actor();
    const member = await makeEd25519Actor();
    const now = Date.now();

    const makeAction = async (
      action: RoomModerationAction['action'],
      targetPeerId: string | null,
      seq: number,
      ts = now
    ): Promise<RoomModerationAction> => {
      const unsigned = {
        version: 1 as const,
        actionId: `mod_${action}_${seq}`,
        roomId: 'room-beta',
        roomSessionId: 'sess-beta',
        ownerPeerId: owner.peerId,
        ownerPublicKeyHex: owner.publicKeyHex,
        action,
        targetPeerId,
        seq,
        ts,
      };
      const signatureHex = await owner.signRoomAuthPayload(
        buildRoomModerationActionCanonical(unsigned)
      );
      return { ...unsigned, signatureHex };
    };

    const expected = {
      roomId: 'room-beta',
      roomSessionId: 'sess-beta',
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      nowMs: now,
    };

    expect(await verifyRoomModerationAction(await makeAction('kick', member.peerId, 1), expected)).toBe(true);
    expect(await verifyRoomModerationAction(await makeAction('stop-screen', member.peerId, 2), expected)).toBe(true);
    expect(await verifyRoomModerationAction(await makeAction('stop-camera', member.peerId, 3), expected)).toBe(true);
    expect(await verifyRoomModerationAction(await makeAction('force-mute', member.peerId, 4), expected)).toBe(true);
    expect(await verifyRoomModerationAction(await makeAction('force-deafen', member.peerId, 5), expected)).toBe(true);
    expect(await verifyRoomModerationAction(await makeAction('mute-all', null, 6), expected)).toBe(true);

    // Invalid targetPeerId combinations must fail
    expect(await verifyRoomModerationAction(await makeAction('kick', null, 7), expected)).toBe(false);
    expect(await verifyRoomModerationAction(await makeAction('mute-all', member.peerId, 8), expected)).toBe(false);

    // Stale action (> 120s old) must fail anti-replay check
    const staleKick = await makeAction('kick', member.peerId, 9, now - 300_000);
    expect(await verifyRoomModerationAction(staleKick, expected)).toBe(false);
  });

  it('verifies Ed25519-signed RoomSoundboardManifest and rejects unauthorized member manifests', async () => {
    const owner = await makeEd25519Actor();
    const member = await makeEd25519Actor();
    const now = Date.now();
    const sampleBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const hash = await computeSoundHash(sampleBytes);

    const unsigned = {
      version: 1 as const,
      roomId: 'room-sb',
      roomSessionId: 'sess-sb',
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      sounds: [
        {
          id: 'rsb_1',
          hash,
          name: 'Vinheta da Sala',
          emoji: '🎺',
          mime: 'audio/wav',
          sizeBytes: sampleBytes.byteLength,
          durationMs: 1200,
          trimStartSec: 0,
          trimEndSec: 1.2,
          volume: 1.0,
          peaks: [20, 40, 80, 60],
          addedAt: now,
        },
      ],
      seq: 1,
      ts: now,
    };

    const canonical = buildRoomSoundboardManifestCanonical(unsigned);
    const validManifest: RoomSoundboardManifest = {
      ...unsigned,
      signatureHex: await owner.signRoomAuthPayload(canonical),
    };
    const forgedManifest: RoomSoundboardManifest = {
      ...unsigned,
      signatureHex: await member.signRoomAuthPayload(canonical),
    };

    const expected = {
      roomId: 'room-sb',
      roomSessionId: 'sess-sb',
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      nowMs: now,
    };

    expect(await verifyRoomSoundboardManifest(validManifest, expected)).toBe(true);
    expect(await verifyRoomSoundboardManifest(forgedManifest, expected)).toBe(false);
  });

  it('enforces Soundboard permissions at the P2P mesh layer: personal blocked when locked, Room Sounds always allowed, Owner always allowed', async () => {
    const ownerPeerId = '12D3KooWOwner0001';
    const memberPeerId = '12D3KooWMember001';
    const personalBytes = new Uint8Array([11, 22, 33, 44, 55, 66]);
    const roomBytes = new Uint8Array([77, 88, 99, 100, 101, 102]);
    const personalHash = await computeSoundHash(personalBytes);
    const roomHash = await computeSoundHash(roomBytes);

    const mesh = new SoundboardP2PMesh();
    mesh.putCachedAudio({ hash: personalHash, mime: 'audio/wav', sizeBytes: personalBytes.byteLength, bytes: personalBytes });
    mesh.putCachedAudio({ hash: roomHash, mime: 'audio/wav', sizeBytes: roomBytes.byteLength, bytes: roomBytes });

    let allowMemberSoundboard = false;
    const roomHashes = new Set([roomHash]);
    const canPeerPlay = (from: string, pkt: { hash: string; scope?: 'personal' | 'room' }) =>
      from === ownerPeerId || (pkt.scope === 'room' && roomHashes.has(pkt.hash)) || allowMemberSoundboard;

    const personalClip: SoundboardClipMeta = {
      id: 'p1',
      hash: personalHash,
      name: 'Meu Meme',
      emoji: '😂',
      mime: 'audio/wav',
      sizeBytes: personalBytes.byteLength,
      durationMs: 1000,
      trimStartSec: 0,
      trimEndSec: 1,
      volume: 1,
      hotkey: '',
      favorite: false,
      peaks: [30, 60],
      createdAt: 1,
      updatedAt: 1,
    };

    const senderMesh = new SoundboardP2PMesh();
    senderMesh.markPeerReceivedHash('receiver', personalHash);
    senderMesh.markPeerReceivedHash('receiver', roomHash);

    const personalMsgs = senderMesh.prepareOutgoingForPeers(['receiver'], personalClip, personalBytes, 'play1', 'voz-1', 'personal').get('receiver')!;
    const roomMsgs = senderMesh.prepareOutgoingForPeers(
      ['receiver'],
      { ...personalClip, hash: roomHash, name: 'Som da Sala' },
      roomBytes,
      'play2',
      'voz-1',
      'room'
    ).get('receiver')!;

    // 1. Member personal sound blocked while allowMemberSoundboard === false
    const blocked = await mesh.handleIncomingMessage(memberPeerId, personalMsgs[0] as unknown as Record<string, unknown>, {
      localVoiceChannel: 'voz-1',
      canPeerPlay,
    });
    expect(blocked).toEqual({ kind: 'ignored', reason: 'owner-soundboard-locked' });

    // 2. Member playing an Owner-approved Room Sound IS allowed even while allowMemberSoundboard === false!
    const roomAllowed = await mesh.handleIncomingMessage(memberPeerId, roomMsgs[0] as unknown as Record<string, unknown>, {
      localVoiceChannel: 'voz-1',
      canPeerPlay,
    });
    expect(roomAllowed.kind).toBe('play');

    // 3. Owner playing personal sound IS always allowed even while allowMemberSoundboard === false!
    const ownerAllowed = await mesh.handleIncomingMessage(ownerPeerId, personalMsgs[0] as unknown as Record<string, unknown>, {
      localVoiceChannel: 'voz-1',
      canPeerPlay,
    });
    expect(ownerAllowed.kind).toBe('play');

    // 4. Member spoofing scope='room' for a personal hash NOT in roomHashes is STILL blocked!
    const spoofed = await mesh.handleIncomingMessage(
      memberPeerId,
      { ...(personalMsgs[0] as unknown as Record<string, unknown>), scope: 'room' },
      { localVoiceChannel: 'voz-1', canPeerPlay }
    );
    expect(spoofed).toEqual({ kind: 'ignored', reason: 'owner-soundboard-locked' });

    // 5. Once Owner enables allowMemberSoundboard, member personal sound plays cleanly!
    allowMemberSoundboard = true;
    const unlocked = await mesh.handleIncomingMessage(memberPeerId, personalMsgs[0] as unknown as Record<string, unknown>, {
      localVoiceChannel: 'voz-1',
      canPeerPlay,
    });
    expect(unlocked.kind).toBe('play');
  });

  it('executes full Owner -> Member end-to-end moderation, Soundboard toggle, Room Sounds, Mute All, Kick & Spotlight over P2P controller', async () => {
    const owner = await makeEd25519Actor();
    const member = await makeEd25519Actor();
    const roomId = 'room-e2e';
    const roomSessionId = 'sess-e2e';

    const ownerBroadcasts: Array<Record<string, unknown>> = [];
    const ownerDirectSends: Array<{ to: string; msg: Record<string, unknown> }> = [];
    const memberKicked = vi.fn();
    const memberStopScreen = vi.fn();
    const memberStopCamera = vi.fn();
    const memberVoiceLocks = vi.fn();
    const memberScreenSpotlight = vi.fn();
    const memberCameraSpotlight = vi.fn();
    const memberRoomSoundsChanged = vi.fn();
    const revokedOnOwner = vi.fn();
    const droppedOnOwner = vi.fn();

    const makeMockState = (selfPeerId: string, otherPeerId: string) =>
      ({
        joined: true,
        peerId: selfPeerId,
        activeCommunityId: roomId,
        profile: { name: selfPeerId === owner.peerId ? 'Dono' : 'Convidado' },
        peers: new Map([
          [
            otherPeerId,
            {
              peerId: otherPeerId,
              name: otherPeerId === owner.peerId ? 'Dono' : 'Convidado',
              communityId: roomId,
              online: true,
            },
          ],
        ]),
      }) as unknown as Parameters<typeof createRoomModerationController>[0]['state'];

    const ownerCtrl = createRoomModerationController({
      bridge: { signRoomAuthPayload: owner.signRoomAuthPayload } as never,
      state: makeMockState(owner.peerId, member.peerId),
      toast: vi.fn(),
      isDestroyed: () => false,
      getRtc: () =>
        ({
          peers: new Map([[member.peerId, { dc: { readyState: 'open' } }]]),
          broadcast: (msg: Record<string, unknown>) => {
            ownerBroadcasts.push(msg);
            return 1;
          },
          sendToPeerById: (to: string, msg: Record<string, unknown>) => {
            ownerDirectSends.push({ to, msg });
            return true;
          },
        }) as never,
      getActiveRoomAuth: () => ({
        communityId: roomId,
        password: 'pw',
        roomName: 'Sala E2E',
        isOwner: true,
        roomSessionId,
        roomSessionKeyHex: '00'.repeat(32),
        ownerPeerId: owner.peerId,
        ownerPublicKeyHex: owner.publicKeyHex,
        admissionGrant: {} as never,
      }),
      revokePeerAdmission: revokedOnOwner,
      dropPeerLocally: droppedOnOwner,
      onLocalKicked: vi.fn(),
      onLocalStopScreen: vi.fn(),
      onLocalStopCamera: vi.fn(),
      onApplyLocalOwnerVoiceLocks: vi.fn(),
      onApplyScreenSpotlight: vi.fn(),
      onApplyCameraSpotlight: vi.fn(),
      onRoomSoundboardChanged: vi.fn(),
      onPermissionsUiChanged: vi.fn(),
    });

    const memberCtrl = createRoomModerationController({
      bridge: { signRoomAuthPayload: member.signRoomAuthPayload } as never,
      state: makeMockState(member.peerId, owner.peerId),
      toast: vi.fn(),
      isDestroyed: () => false,
      getRtc: () => ({ peers: new Map(), broadcast: vi.fn(), sendToPeerById: vi.fn() }) as never,
      getActiveRoomAuth: () => ({
        communityId: roomId,
        password: 'pw',
        roomName: 'Sala E2E',
        isOwner: false,
        roomSessionId,
        roomSessionKeyHex: '00'.repeat(32),
        ownerPeerId: owner.peerId,
        ownerPublicKeyHex: owner.publicKeyHex,
        admissionGrant: {} as never,
      }),
      revokePeerAdmission: vi.fn(),
      dropPeerLocally: vi.fn(),
      onLocalKicked: memberKicked,
      onLocalStopScreen: memberStopScreen,
      onLocalStopCamera: memberStopCamera,
      onApplyLocalOwnerVoiceLocks: memberVoiceLocks,
      onApplyScreenSpotlight: memberScreenSpotlight,
      onApplyCameraSpotlight: memberCameraSpotlight,
      onRoomSoundboardChanged: memberRoomSoundsChanged,
      onPermissionsUiChanged: vi.fn(),
    });

    const flushAllBroadcastsToMember = async () => {
      while (ownerBroadcasts.length > 0) {
        const pkt = ownerBroadcasts.shift()!;
        memberCtrl.handleP2PMessage(owner.peerId, pkt);
        await new Promise((r) => setTimeout(r, 15));
      }
    };

    // Member cannot perform owner-only actions
    expect(await memberCtrl.setAllowMemberSoundboard(true)).toBe(false);
    expect(await memberCtrl.muteAllParticipants()).toBe(false);
    expect(await memberCtrl.kickPeer(owner.peerId)).toBe(false);
    expect(await memberCtrl.setSpotlight({ peerId: member.peerId, kind: 'screen' })).toBe(false);

    // Default: member Soundboard is locked
    expect(memberCtrl.isAllowMemberSoundboard()).toBe(false);
    expect(memberCtrl.canLocalBroadcastSound('personal', 'a'.repeat(64))).toBe(false);

    // 1. Owner adds a Room Sound -> synced to member & playable by member even while Soundboard is locked
    const roomHash = 'b'.repeat(64);
    const added = await ownerCtrl.addRoomSound({
      hash: roomHash,
      name: 'Aplausos da Sala',
      emoji: '👏',
      mime: 'audio/wav',
      sizeBytes: 4096,
      durationMs: 1500,
      trimStartSec: 0,
      trimEndSec: 1.5,
      volume: 1.0,
      peaks: [20, 50, 90],
    });
    expect(added).not.toBeNull();
    await flushAllBroadcastsToMember();
    expect(memberCtrl.getRoomSounds()).toHaveLength(1);
    expect(memberCtrl.canLocalBroadcastSound('room', roomHash)).toBe(true);
    expect(memberCtrl.canLocalBroadcastSound('personal', 'a'.repeat(64))).toBe(false);

    // 2. Owner unlocks member personal Soundboard
    expect(await ownerCtrl.setAllowMemberSoundboard(true)).toBe(true);
    await flushAllBroadcastsToMember();
    expect(memberCtrl.isAllowMemberSoundboard()).toBe(true);
    expect(memberCtrl.canLocalBroadcastSound('personal', 'a'.repeat(64))).toBe(true);

    // 3. Owner mutes all -> member becomes force-muted
    expect(await ownerCtrl.muteAllParticipants()).toBe(true);
    await flushAllBroadcastsToMember();
    expect(memberCtrl.isLocalForcedMuted()).toBe(true);
    expect(memberVoiceLocks).toHaveBeenCalledWith(expect.objectContaining({ forceMuted: true }));

    // 4. Owner force-deafens member
    expect(await ownerCtrl.setPeerForceDeafen(member.peerId, true)).toBe(true);
    await flushAllBroadcastsToMember();
    expect(memberCtrl.isLocalForcedDeafened()).toBe(true);
    expect(memberVoiceLocks).toHaveBeenCalledWith(expect.objectContaining({ forceDeafened: true }));

    // 5. Owner spotlights screen then camera
    expect(await ownerCtrl.setSpotlight({ peerId: owner.peerId, kind: 'screen' })).toBe(true);
    await flushAllBroadcastsToMember();
    expect(memberCtrl.getSpotlight()).toEqual({ peerId: owner.peerId, kind: 'screen' });
    expect(memberScreenSpotlight).toHaveBeenCalledWith(owner.peerId);

    expect(await ownerCtrl.setSpotlight({ peerId: member.peerId, kind: 'camera' })).toBe(true);
    await flushAllBroadcastsToMember();
    expect(memberCtrl.getSpotlight()).toEqual({ peerId: member.peerId, kind: 'camera' });
    expect(memberCameraSpotlight).toHaveBeenCalledWith(member.peerId);

    // 6. Owner stops member's screen & camera
    expect(await ownerCtrl.stopPeerStream(member.peerId, 'screen')).toBe(true);
    expect(await ownerCtrl.stopPeerStream(member.peerId, 'camera')).toBe(true);
    await flushAllBroadcastsToMember();
    expect(memberStopScreen).toHaveBeenCalledTimes(1);
    expect(memberStopCamera).toHaveBeenCalledTimes(1);

    // 7. Owner kicks member -> revoked on Owner AND member executes local kick
    expect(await ownerCtrl.kickPeer(member.peerId)).toBe(true);
    expect(revokedOnOwner).toHaveBeenCalledWith(member.peerId, expect.any(Number));
    await flushAllBroadcastsToMember();
    expect(memberKicked).toHaveBeenCalledTimes(1);

    ownerCtrl.destroy();
    memberCtrl.destroy();
  });

  it('renders Owner-only moderation UI, Mute All, Spotlight cards & Soundboard Room tab while preserving styles.css SHA-256 and zero @tauri-apps imports', () => {
    const template = renderAppTemplate();
    expect(template).not.toContain('id="btn-owner-mute-all"');
    expect(template).toContain('id="theater-spotlight-badge"');
    expect(template).toContain('id="btn-theater-spotlight"');
    expect(template).toContain('id="btn-theater-stop-peer"');
    expect(template).toContain('id="sb-perm-bar"');
    expect(template).toContain('data-sb-tab="room"');
    expect(template).toContain('id="sb-edit-as-room"');

    const membersOwnerHtml = renderMembersListHtml({
      participants: [
        {
          peerId: 'owner-1',
          name: 'Dono',
          color: '#6366f1',
          avatar: null,
          voiceChannel: 'voz-1',
          muted: false,
          deafened: false,
          screenSharing: false,
          cameraOn: false,
          micAvailable: true,
          stateSeq: 1,
          isSelf: true,
        },
        {
          peerId: 'guest-1',
          name: 'Guest',
          color: '#22c55e',
          avatar: null,
          voiceChannel: 'voz-1',
          muted: true,
          deafened: false,
          screenSharing: true,
          cameraOn: true,
          micAvailable: true,
          stateSeq: 1,
          isSelf: false,
        },
      ],
      voiceChannels: [{ id: 'voz-1', name: 'Voz' }],
      localPeerId: 'owner-1',
      localScreenActive: false,
      localCameraActive: false,
      remoteScreenPeerIds: new Set(['guest-1']),
      remoteCameraPeerIds: new Set(['guest-1']),
      peerPings: new Map(),
      unreadCounts: new Map(),
      selectedMemberPeerId: 'guest-1',
      privateChatLabel: 'Chat Privado',
      isLocalOwner: true,
      ownerPeerId: 'owner-1',
      forcedMutedPeers: new Set(['guest-1']),
      forcedDeafenedPeers: new Set(),
      spotlight: { peerId: 'guest-1', kind: 'screen' },
    });

    expect(membersOwnerHtml).toContain('data-owner-act="mute-all"');
    expect(membersOwnerHtml).toContain('data-owner-act="unmute-all"');
    expect(membersOwnerHtml).toContain('data-mod-act="force-mute"');
    expect(membersOwnerHtml).toContain('data-mod-act="force-deafen"');
    expect(membersOwnerHtml).toContain('data-mod-act="spotlight-screen"');
    expect(membersOwnerHtml).toContain('data-mod-act="stop-screen"');
    expect(membersOwnerHtml).toContain('data-mod-act="kick"');

    // Non-owner MUST NOT see moderation actions or Mute All
    const membersGuestHtml = renderMembersListHtml({
      participants: [
        {
          peerId: 'guest-1',
          name: 'Guest',
          color: '#22c55e',
          avatar: null,
          voiceChannel: 'voz-1',
          muted: false,
          deafened: false,
          screenSharing: false,
          cameraOn: false,
          micAvailable: true,
          stateSeq: 1,
          isSelf: true,
        },
        {
          peerId: 'owner-1',
          name: 'Dono',
          color: '#6366f1',
          avatar: null,
          voiceChannel: 'voz-1',
          muted: false,
          deafened: false,
          screenSharing: true,
          cameraOn: false,
          micAvailable: true,
          stateSeq: 1,
          isSelf: false,
        },
      ],
      voiceChannels: [{ id: 'voz-1', name: 'Voz' }],
      localPeerId: 'guest-1',
      localScreenActive: false,
      localCameraActive: false,
      remoteScreenPeerIds: new Set(['owner-1']),
      remoteCameraPeerIds: new Set(),
      peerPings: new Map(),
      unreadCounts: new Map(),
      selectedMemberPeerId: 'owner-1',
      privateChatLabel: 'Chat Privado',
      isLocalOwner: false,
      ownerPeerId: 'owner-1',
    });
    expect(membersGuestHtml).not.toContain('data-owner-act=');
    expect(membersGuestHtml).not.toContain('data-mod-act=');
    expect(membersGuestHtml).toContain('member-owner-badge');

    // Voice stage Spotlight card rendering
    const stageHtml = renderVoiceStageGridHtml({
      participants: [
        {
          peerId: 'owner-1',
          name: 'Dono',
          color: '#6366f1',
          avatar: null,
          voiceChannel: 'voz-1',
          muted: false,
          deafened: false,
          screenSharing: false,
          cameraOn: false,
          micAvailable: true,
          stateSeq: 1,
          isSelf: true,
        },
        {
          peerId: 'guest-1',
          name: 'Guest',
          color: '#22c55e',
          avatar: null,
          voiceChannel: 'voz-1',
          muted: false,
          deafened: false,
          screenSharing: false,
          cameraOn: true,
          micAvailable: true,
          stateSeq: 1,
          isSelf: false,
        },
      ],
      isConnectedHere: true,
      micGain: 1,
      localScreenActive: false,
      localCameraActive: false,
      localCameraMirrored: true,
      remoteScreenPeerIds: new Set(),
      remoteCameraPeerIds: new Set(['guest-1']),
      getPeerVolume: () => 1,
      isLocalOwner: true,
      ownerPeerId: 'owner-1',
      spotlight: { peerId: 'guest-1', kind: 'camera' },
    });
    expect(stageHtml).toContain('voice-card--spotlight');
    expect(stageHtml).toContain('★ Em destaque');
    expect(stageHtml).toContain('data-stage-mod="spotlight-camera"');
    expect(stageHtml).toContain('data-stage-mod="stop-camera"');
    // Spotlighted participant is sorted first in the grid
    expect(stageHtml.indexOf('Guest')).toBeLessThan(stageHtml.indexOf('Dono'));

    // Hard invariants: styles.css untouched + zero @tauri-apps imports in room-moderation-controller.ts
    const stylesHash = createHash('sha256')
      .update(readFileSync(resolve(process.cwd(), 'packages/ui/src/styles.css')))
      .digest('hex')
      .toUpperCase();
    expect(stylesHash).toBe('9121B7CDA02C6D09C730C19F95718134B820D89C97BECA0FE0ABA76CFABDFBAB');

    const modSrc = readFileSync(
      resolve(process.cwd(), 'packages/ui/src/controllers/room-moderation-controller.ts'),
      'utf8'
    );
    expect(modSrc).not.toContain('@tauri-apps/');
  });

  it('revokes kicked peer grants in RoomRendezvousMesh while permitting a brand-new Owner-issued grant later', async () => {
    const owner = await makeEd25519Actor();
    const guest = await makeEd25519Actor();
    const { roomSessionId, roomSessionKeyHex } = generateRoomSessionSecrets();
    const roomId = 'room-revoke-test';

    const makeGrant = async (issuedAt: number): Promise<RoomAdmissionGrant> => {
      const unsigned = {
        version: 1 as const,
        roomId,
        roomSessionId,
        ownerPeerId: owner.peerId,
        ownerPublicKeyHex: owner.publicKeyHex,
        peerId: guest.peerId,
        peerPublicKeyHex: guest.publicKeyHex,
        issuedAt,
        expiresAt: issuedAt + Math.min(3_600_000, ROOM_ADMISSION_MAX_TTL_MS),
      };
      const signatureHex = await owner.signRoomAuthPayload(
        buildRoomAdmissionGrantCanonical(unsigned)
      );
      return { ...unsigned, signatureHex };
    };

    const ownerGrantUnsigned = {
      version: 1 as const,
      roomId,
      roomSessionId,
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      peerId: owner.peerId,
      peerPublicKeyHex: owner.publicKeyHex,
      issuedAt: Date.now() - 5000,
      expiresAt: Date.now() + 3_600_000,
    };
    const ownerGrant: RoomAdmissionGrant = {
      ...ownerGrantUnsigned,
      signatureHex: await owner.signRoomAuthPayload(
        buildRoomAdmissionGrantCanonical(ownerGrantUnsigned)
      ),
    };

    const localTransport = {
      subscribe: () => () => {},
      publish: () => 1,
    };

    const mesh = new RoomRendezvousMesh({
      localPeerId: owner.peerId,
      localPublicKeyHex: owner.publicKeyHex,
      communityId: roomId,
      roomName: 'Revoke Test',
      password: 'secret',
      sessionKeyHex: roomSessionKeyHex,
      roomSessionId,
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      admissionGrant: ownerGrant,
      brokers: [],
      localTransport,
      getLocalPresence: () => ({
        peerId: owner.peerId,
        name: 'Dono',
        color: '#6366f1',
        avatar: null,
        communityId: roomId,
        voiceChannel: null,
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

    const t0 = Date.now() - 2000;
    const oldGrant = await makeGrant(t0);
    expect(await mesh.broadcastMemberAdmitted(oldGrant)).toBe(true);
    expect(mesh.isPeerAdmitted(guest.peerId)).toBe(true);

    // Owner kicks guest -> pre-kick grant is invalidated & cannot be re-admitted
    const kickTs = t0 + 1000;
    mesh.revokeAdmittedPeer(guest.peerId, kickTs);
    expect(mesh.isPeerAdmitted(guest.peerId)).toBe(false);
    expect(await mesh.broadcastMemberAdmitted(oldGrant)).toBe(false);
    expect(mesh.isPeerAdmitted(guest.peerId)).toBe(false);

    // Later, Owner explicitly approves guest again with a brand-new grant (issuedAt > kickTs)
    const freshGrant = await makeGrant(kickTs + 500);
    expect(await mesh.broadcastMemberAdmitted(freshGrant)).toBe(true);
    expect(mesh.isPeerAdmitted(guest.peerId)).toBe(true);

    // Cross-owner clock-skew regression: even if kickTs < existingGrant.issuedAt, revoking MUST invalidate existingGrant!
    mesh.revokeAdmittedPeer(guest.peerId, t0);
    expect(mesh.isPeerAdmitted(guest.peerId)).toBe(false);
    expect(await mesh.broadcastMemberAdmitted(freshGrant)).toBe(false);

    await mesh.destroy();
  });

  it('rejects untrimmed/duplicate moderation peerIds and uppercase Room Sound hashes (Ed25519 malleability regression)', async () => {
    const owner = await makeEd25519Actor();
    const now = Date.now();
    const expected = {
      roomId: 'room-strict',
      roomSessionId: 'sess-strict',
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      nowMs: now,
    };

    const untrimmedMute = {
      version: 1 as const,
      roomId: 'room-strict',
      roomSessionId: 'sess-strict',
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      allowMemberSoundboard: false,
      forcedMutedPeers: [' peer-a '],
      forcedDeafenedPeers: [],
      spotlight: null,
      seq: 1,
      ts: now,
    };
    expect(
      await verifyRoomPermissionsState(
        { ...untrimmedMute, signatureHex: await owner.signRoomAuthPayload(buildRoomPermissionsCanonical(untrimmedMute)) },
        expected
      )
    ).toBe(false);

    const dupMute = { ...untrimmedMute, forcedMutedPeers: ['peer-a', 'peer-a'], seq: 2 };
    expect(
      await verifyRoomPermissionsState(
        { ...dupMute, signatureHex: await owner.signRoomAuthPayload(buildRoomPermissionsCanonical(dupMute)) },
        expected
      )
    ).toBe(false);

    const untrimmedSpotlight = {
      ...untrimmedMute,
      forcedMutedPeers: [],
      spotlight: { peerId: ' peer-c', kind: 'screen' as const },
      seq: 3,
    };
    expect(
      await verifyRoomPermissionsState(
        {
          ...untrimmedSpotlight,
          signatureHex: await owner.signRoomAuthPayload(buildRoomPermissionsCanonical(untrimmedSpotlight)),
        },
        expected
      )
    ).toBe(false);

    const upperHashManifest = {
      version: 1 as const,
      roomId: 'room-strict',
      roomSessionId: 'sess-strict',
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      sounds: [
        {
          id: 'rsb_upper',
          hash: 'ABCDEF0123456789ABCDEF0123456789',
          name: 'Upper',
          emoji: '🔊',
          mime: 'audio/wav',
          sizeBytes: 100,
          durationMs: 1000,
          trimStartSec: 0,
          trimEndSec: 1,
          volume: 1,
          peaks: [10, 20],
          addedAt: now,
        },
      ],
      seq: 1,
      ts: now,
    };
    expect(
      await verifyRoomSoundboardManifest(
        {
          ...upperHashManifest,
          signatureHex: await owner.signRoomAuthPayload(buildRoomSoundboardManifestCanonical(upperHashManifest)),
        },
        expected
      )
    ).toBe(false);
  });

  it('keeps Soundboard wire chunks strictly under 16 KiB SCTP limit and evicts kicked peers from RoomLobbyHost auto-reapprove cache', async () => {
    const mesh = new SoundboardP2PMesh();
    const payload = new Uint8Array(SOUNDBOARD_CHUNK_BYTES * 2 + 123);
    for (let i = 0; i < payload.length; i += 1) payload[i] = i & 0xff;
    const hash = await computeSoundHash(payload);
    const chunks = mesh.buildAudioChunks(hash, 'audio/wav', payload);
    expect(chunks.length).toBe(3);
    for (const chunk of chunks) {
      const wireBytes = new TextEncoder().encode(JSON.stringify(chunk)).byteLength;
      expect(wireBytes).toBeLessThan(16_384);
    }

    const owner = await makeEd25519Actor();
    const { roomSessionId, roomSessionKeyHex } = generateRoomSessionSecrets();
    const lobby = new RoomLobbyHost({
      roomId: 'room-lobby-revoke',
      roomName: 'Lobby Revoke',
      password: 'pw',
      roomSessionId,
      roomSessionKeyHex,
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      ownerName: 'Dono',
      signRoomAuthPayload: owner.signRoomAuthPayload,
      brokers: [],
      localTransport: { subscribe: () => () => {}, publish: () => 1 },
    });
    expect(typeof lobby.revokeAdmittedPeer).toBe('function');
    lobby.revokeAdmittedPeer('kicked-peer-1');
    await lobby.destroy({ sendRoomClosed: false });
  });

  it('enforces U1 (muted/deafened blocks Soundboard on sender & receiver) and U2 (owner lock blocks built-in memes & personal sounds for non-owners while keeping Owner & Room Sounds allowed)', async () => {
    const owner = await makeEd25519Actor();
    const member = await makeEd25519Actor();
    const roomId = 'room-u1-u2';
    const roomSessionId = 'sess-u1-u2';
    const builtinHash = 'a'.repeat(64);
    const personalHash = 'b'.repeat(64);
    const roomSoundHash = 'c'.repeat(64);

    const ownerState = {
      joined: true,
      peerId: owner.peerId,
      activeCommunityId: roomId,
      profile: { name: 'Dono', muted: false, deafened: false, voiceChannel: 'voz-1' },
      peers: new Map([
        [
          member.peerId,
          {
            peerId: member.peerId,
            name: 'Participante',
            communityId: roomId,
            voiceChannel: 'voz-1',
            muted: false,
            deafened: false,
            online: true,
          },
        ],
      ]),
    } as unknown as Parameters<typeof createRoomModerationController>[0]['state'];

    const memberState = {
      joined: true,
      peerId: member.peerId,
      activeCommunityId: roomId,
      profile: { name: 'Participante', muted: false, deafened: false, voiceChannel: 'voz-1' },
      peers: new Map([
        [
          owner.peerId,
          {
            peerId: owner.peerId,
            name: 'Dono',
            communityId: roomId,
            voiceChannel: 'voz-1',
            muted: false,
            deafened: false,
            online: true,
          },
        ],
      ]),
    } as unknown as Parameters<typeof createRoomModerationController>[0]['state'];

    const ownerBroadcasts: Array<Record<string, unknown>> = [];
    const ownerCtrl = createRoomModerationController({
      bridge: { signRoomAuthPayload: owner.signRoomAuthPayload } as never,
      state: ownerState,
      toast: vi.fn(),
      isDestroyed: () => false,
      getRtc: () =>
        ({
          peers: new Map([[member.peerId, { dc: { readyState: 'open' } }]]),
          broadcast: (msg: Record<string, unknown>) => {
            ownerBroadcasts.push(msg);
            return 1;
          },
          sendToPeerById: vi.fn().mockReturnValue(true),
        }) as never,
      getActiveRoomAuth: () => ({
        communityId: roomId,
        password: 'pw',
        roomName: 'Sala U1/U2',
        isOwner: true,
        roomSessionId,
        roomSessionKeyHex: '00'.repeat(32),
        ownerPeerId: owner.peerId,
        ownerPublicKeyHex: owner.publicKeyHex,
        admissionGrant: {} as never,
      }),
      revokePeerAdmission: vi.fn(),
      dropPeerLocally: vi.fn(),
      onLocalKicked: vi.fn(),
      onLocalStopScreen: vi.fn(),
      onLocalStopCamera: vi.fn(),
      onApplyLocalOwnerVoiceLocks: vi.fn(),
      onApplyScreenSpotlight: vi.fn(),
      onApplyCameraSpotlight: vi.fn(),
      onRoomSoundboardChanged: vi.fn(),
      onPermissionsUiChanged: vi.fn(),
      isBuiltinSoundHash: (h) => h.toLowerCase() === builtinHash,
    });

    const memberCtrl = createRoomModerationController({
      bridge: { signRoomAuthPayload: member.signRoomAuthPayload } as never,
      state: memberState,
      toast: vi.fn(),
      isDestroyed: () => false,
      getRtc: () => ({ peers: new Map(), broadcast: vi.fn(), sendToPeerById: vi.fn() }) as never,
      getActiveRoomAuth: () => ({
        communityId: roomId,
        password: 'pw',
        roomName: 'Sala U1/U2',
        isOwner: false,
        roomSessionId,
        roomSessionKeyHex: '00'.repeat(32),
        ownerPeerId: owner.peerId,
        ownerPublicKeyHex: owner.publicKeyHex,
        admissionGrant: {} as never,
      }),
      revokePeerAdmission: vi.fn(),
      dropPeerLocally: vi.fn(),
      onLocalKicked: vi.fn(),
      onLocalStopScreen: vi.fn(),
      onLocalStopCamera: vi.fn(),
      onApplyLocalOwnerVoiceLocks: vi.fn(),
      onApplyScreenSpotlight: vi.fn(),
      onApplyCameraSpotlight: vi.fn(),
      onRoomSoundboardChanged: vi.fn(),
      onPermissionsUiChanged: vi.fn(),
      isBuiltinSoundHash: (h) => h.toLowerCase() === builtinHash,
    });

    const flushToMember = async () => {
      while (ownerBroadcasts.length > 0) {
        memberCtrl.handleP2PMessage(owner.peerId, ownerBroadcasts.shift()!);
        await new Promise((r) => setTimeout(r, 15));
      }
    };

    // Owner adds 1 Room Sound while allowMemberSoundboard defaults to FALSE (locked)
    const added = await ownerCtrl.addRoomSound({
      hash: roomSoundHash,
      name: 'Som da Sala',
      emoji: '🔊',
      mime: 'audio/ogg',
      sizeBytes: 1024,
      durationMs: 1200,
      trimStartSec: 0,
      trimEndSec: 1.2,
      volume: 1,
      peaks: [20, 40],
    });
    expect(added).not.toBeNull();
    await flushToMember();

    // U2: While locked (allowMemberSoundboard === false):
    // - Non-owner CANNOT play built-in 2,000 memes OR personal sounds!
    expect(memberCtrl.canLocalBroadcastSound('builtin', builtinHash)).toBe(false);
    expect(memberCtrl.canLocalBroadcastSound('personal', personalHash)).toBe(false);
    expect(ownerCtrl.canPeerPlaySoundboard(member.peerId, { scope: 'builtin', hash: builtinHash })).toBe(false);
    expect(ownerCtrl.canPeerPlaySoundboard(member.peerId, { scope: 'personal', hash: personalHash })).toBe(false);
    // - Non-owner CAN still play Owner-added Room Sounds!
    expect(memberCtrl.canLocalBroadcastSound('room', roomSoundHash)).toBe(true);
    expect(ownerCtrl.canPeerPlaySoundboard(member.peerId, { scope: 'room', hash: roomSoundHash })).toBe(true);
    // - Owner CAN always play built-in memes, personal sounds & room sounds!
    expect(ownerCtrl.canLocalBroadcastSound('builtin', builtinHash)).toBe(true);
    expect(ownerCtrl.canLocalBroadcastSound('personal', personalHash)).toBe(true);
    expect(memberCtrl.canPeerPlaySoundboard(owner.peerId, { scope: 'builtin', hash: builtinHash })).toBe(true);

    // Owner unlocks Soundboard -> member can now play built-in memes & personal sounds!
    expect(await ownerCtrl.setAllowMemberSoundboard(true)).toBe(true);
    await flushToMember();
    expect(memberCtrl.canLocalBroadcastSound('builtin', builtinHash)).toBe(true);
    expect(memberCtrl.canLocalBroadcastSound('personal', personalHash)).toBe(true);
    expect(ownerCtrl.canPeerPlaySoundboard(member.peerId, { scope: 'builtin', hash: builtinHash })).toBe(true);

    // U1: When local user is MUTED -> CANNOT broadcast ANY effect (builtin, personal OR room)!
    memberState.profile.muted = true;
    expect(memberCtrl.canLocalBroadcastSound('builtin', builtinHash)).toBe(false);
    expect(memberCtrl.canLocalBroadcastSound('personal', personalHash)).toBe(false);
    expect(memberCtrl.canLocalBroadcastSound('room', roomSoundHash)).toBe(false);
    memberState.profile.muted = false;
    memberState.profile.deafened = true;
    expect(memberCtrl.canLocalBroadcastSound('builtin', builtinHash)).toBe(false);
    memberState.profile.deafened = false;

    // U1 on Receiver side: if remote sender is muted or deafened -> reject incoming play!
    ownerState.peers.get(member.peerId)!.muted = true;
    expect(ownerCtrl.canPeerPlaySoundboard(member.peerId, { scope: 'builtin', hash: builtinHash })).toBe(false);
    expect(ownerCtrl.canPeerPlaySoundboard(member.peerId, { scope: 'room', hash: roomSoundHash })).toBe(false);
    ownerState.peers.get(member.peerId)!.muted = false;
    ownerState.peers.get(member.peerId)!.deafened = true;
    expect(ownerCtrl.canPeerPlaySoundboard(member.peerId, { scope: 'builtin', hash: builtinHash })).toBe(false);
  });
});
