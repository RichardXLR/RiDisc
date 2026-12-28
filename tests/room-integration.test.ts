import { describe, expect, it, vi } from 'vitest';
import { createRoomSessionController, type RoomSessionControllerDeps } from '../packages/ui/src/controllers/room-session-controller.js';

function setup() {
  const state = {
    peerId: 'me', activeCommunityId: 'room', activeTextChannel: 'geral',
    joined: true, profile: { stateSeq: 15, voiceChannel: null },
    communities: [{ id: 'room' }, { id: 'other' }],
    messages: new Map(), deletedMsgIds: new Set(), exhaustedOlderChannels: new Set(),
    peers: new Map(), chatAudioChunks: new Map(), dmPeerProfiles: new Map(),
    unreadCounts: new Map(), typingPeers: new Map(),
  };
  const history = [{ id: 'one', channelId: 'geral', communityId: 'room' }];
  const peer = { peerId: 'guest', communityId: 'room', online: true, stateSeq: 1 };
  const bridge = {
    getPeers: vi.fn().mockResolvedValue([peer]),
    listMessages: vi.fn().mockResolvedValue(history),
    updateVoiceState: vi.fn().mockResolvedValue({ stateSeq: 16 }),
    leaveAndPurgeRoom: vi.fn(async () => {}),
  };
  const transfer = { destroy: vi.fn() };
  const receive = vi.fn();
  const deps = {
    state, bridge, isDestroyed: () => false, getFileTransfer: () => transfer,
    getActiveCommunityTextChannels: () => [{ id: 'geral' }], getActiveCommunityVoiceChannels: () => [],
    handleIncomingMessages: receive, renderAll: vi.fn(), cancelPendingVoiceJoin: vi.fn(),
    cancelAudioRecording: vi.fn(), stopActiveAudioPlayback: vi.fn(), clearPendingDeleteTombstones: vi.fn(),
    resetChatListPatcher: vi.fn(), clearAllMediaPreviewUrls: vi.fn(), clearDecodedAudioBufferCache: vi.fn(),
    clearPendingImage: vi.fn(), clearPendingFile: vi.fn(), clearReply: vi.fn(),
  };
  const ctrl = createRoomSessionController(deps as unknown as RoomSessionControllerDeps);
  return { state, bridge, history, peer, ctrl, receive, transfer };
}

describe('Room controller integration', () => {
  it('still displays local history after a peer discovery failure', async () => {
    const { ctrl, bridge, history, receive } = setup();
    bridge.getPeers.mockRejectedValueOnce(new Error('offline'));
    await ctrl.selectCommunity('room');
    expect(receive).toHaveBeenCalledWith(history, { silent: true });
  });

  it('still connects known peers if history fails and allows a retry', async () => {
    const { state, ctrl, bridge, peer } = setup();
    bridge.listMessages.mockRejectedValueOnce(new Error('busy'));
    await ctrl.selectCommunity('room');
    expect(state.peers.get('guest')).toEqual(peer);
    expect(state.exhaustedOlderChannels.has('geral')).toBe(false);
  });

  it('drops old voice acknowledgements and releases transfer resources on a direct switch', async () => {
    const { ctrl, state, bridge, transfer } = setup();
    let finish!: (v: object) => void;
    bridge.updateVoiceState.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const earlier = ctrl.syncVoiceStateToBridge();
    await ctrl.selectCommunity('other');
    finish({ stateSeq: 100 });
    await earlier;
    expect(state.profile.stateSeq).toBe(16);
    expect(transfer.destroy).toHaveBeenCalledTimes(1);
  });
});
