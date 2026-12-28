import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RoomKnockApprovedResult, RoomKnockClientOptions } from '../packages/core/src/rendezvous.js';
import type { RoomProbeMetadata } from '@ridisc/protocol';
import type { RoomApprovalUiCallbacks } from '../packages/ui/src/controllers/room-approval-ui.js';
import {
  createRoomSessionController, type RoomSessionControllerDeps,
} from '../packages/ui/src/controllers/room-session-controller.js';

const mocks = vi.hoisted(() => ({
  knocks: [] as RoomKnockClientOptions[],
  probe: vi.fn(), verify: vi.fn(), setWaitingState: vi.fn(), callbacks: vi.fn(),
}));

vi.mock('@ridisc/core', async (original) => ({
  ...await original<typeof import('@ridisc/core')>(),
  probeRendezvousRoom: mocks.probe,
  RoomKnockClient: class {
    constructor(options: RoomKnockClientOptions) { mocks.knocks.push(options); }
    async cancel() {}
    async destroy() {}
  },
}));

vi.mock('@ridisc/protocol', async (original) => ({
  ...await original<typeof import('@ridisc/protocol')>(),
  verifyRoomAdmissionGrant: mocks.verify,
}));

vi.mock('../packages/ui/src/controllers/room-approval-ui.js', () => ({
  createRoomApprovalUiController: (callbacks: RoomApprovalUiCallbacks) => {
    mocks.callbacks(callbacks);
    return { setWaitingState: mocks.setWaitingState, destroy: vi.fn() };
  },
}));

const meta = { roomId: 'sala', roomSessionId: 's', ownerPeerId: 'a', roomName: 'Sala A' } as RoomProbeMetadata;
const next = { ...meta, ownerPeerId: 'b', roomName: 'Sala B' };
const approval = { grant: {}, roomMeta: meta } as RoomKnockApprovedResult;

function setup() {
  const bridge = {
    joinCommunityByPassword: vi.fn(), leaveAndPurgeRoom: vi.fn(async () => {}),
  };
  const state = {
    peerId: 'local', identity: { publicKeyHex: 'local-key' }, profile: { name: 'Local' },
    joined: false, messages: new Map(), communities: [], activeCommunityId: 'sala',
  };
  const deps = {
    bridge, state, isDestroyed: () => false, renderVoiceStage: vi.fn(),
    renderAll: vi.fn(), toast: vi.fn(), showHubError: vi.fn(),
    els: { hubRoomPassword: { value: 'senha', focus: vi.fn() } },
  };
  const ctrl = createRoomSessionController(deps as unknown as RoomSessionControllerDeps);
  ctrl.initRoomApprovalUi();
  const ui = mocks.callbacks.mock.calls[0]![0] as RoomApprovalUiCallbacks;
  ctrl.enterWaitingRoom('senha', meta);
  return { ctrl, bridge, ui, state, first: mocks.knocks[0]!, deps };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  mocks.knocks.length = 0;
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('Waiting room and exit races', () => {
  it('ignores an old approval while a new request is active', async () => {
    const { first, ctrl, bridge } = setup();
    mocks.verify.mockResolvedValueOnce(true);
    first.onApproved(approval);
    ctrl.enterWaitingRoom('outra', next);
    await vi.advanceTimersByTimeAsync(0);
    expect(bridge.joinCommunityByPassword).not.toHaveBeenCalled();
    expect(mocks.setWaitingState).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'pending', roomName: 'Sala B' }));
    mocks.knocks[1]!.onRejected('cooldown');
    expect(mocks.setWaitingState).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'rejected', roomName: 'Sala B' }));
  });

  it('does not reopen the waiting room after cancellation during a failover probe', async () => {
    const { first, ui } = setup();
    let resolve!: (value: unknown) => void;
    mocks.probe.mockReturnValue(new Promise((done) => { resolve = done; }));
    first.onRoomClosed();
    await vi.advanceTimersByTimeAsync(501);
    expect(mocks.probe).toHaveBeenCalledTimes(1);
    await ui.onCancelWaiting();
    resolve({ found: true, roomMeta: next });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.knocks).toHaveLength(1);
    expect(mocks.setWaitingState).toHaveBeenLastCalledWith({ status: 'hidden' });
  });

  it('keeps a legitimate owner handoff active when the guest is still waiting', async () => {
    const { first } = setup();
    mocks.probe.mockResolvedValue({ found: true, roomMeta: next });
    first.onRoomClosed();
    await vi.advanceTimersByTimeAsync(501);
    expect(mocks.knocks[1]?.roomMeta).toEqual(next);
  });

  it('handles grant verification failures without an unhandled rejection', async () => {
    const { first, bridge } = setup();
    mocks.verify.mockRejectedValueOnce(new Error('verification failed'));
    first.onApproved(approval);
    await vi.advanceTimersByTimeAsync(0);
    expect(bridge.joinCommunityByPassword).not.toHaveBeenCalled();
    expect(mocks.setWaitingState).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'rejected' }));
  });

  it('ignores a stale join result after a new knock', async () => {
    const { first, ctrl, bridge, state, deps } = setup();
    let resolve!: (value: unknown) => void;
    mocks.verify.mockResolvedValueOnce(true);
    bridge.joinCommunityByPassword.mockReturnValue(new Promise((done) => { resolve = done; }));
    first.onApproved(approval);
    await vi.advanceTimersByTimeAsync(0);
    expect(bridge.joinCommunityByPassword).toHaveBeenCalledTimes(1);
    ctrl.enterWaitingRoom('nova', next);
    resolve({ id: 'sala', name: 'Sala A', isPasswordRoom: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(state.communities).toEqual([]);
    expect(deps.els.hubRoomPassword.value).toBe('senha');
    expect(deps.showHubError).not.toHaveBeenCalled();
    expect(bridge.leaveAndPurgeRoom).toHaveBeenCalledWith('sala');
  });

  it('ends the pending bridge session if a guest cancels while approval is connecting', async () => {
    const { first, bridge, state, ui } = setup();
    mocks.verify.mockResolvedValueOnce(true);
    let finish!: (value: unknown) => void;
    bridge.joinCommunityByPassword.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    first.onApproved(approval);
    await vi.advanceTimersByTimeAsync(0);
    await ui.onCancelWaiting();
    finish({ id: 'sala', isPasswordRoom: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(state.joined).toBe(false);
    expect(bridge.leaveAndPurgeRoom).toHaveBeenCalledTimes(1);
    expect(bridge.leaveAndPurgeRoom).toHaveBeenCalledWith('sala');
  });

  it('executes one cleanup when pagehide and destroy both run', async () => {
    const { state, ctrl, bridge } = setup();
    state.joined = true;
    ctrl.handlePageHideOwnerHandoff();
    await ctrl.destroy();
    expect(bridge.leaveAndPurgeRoom).toHaveBeenCalledTimes(1);
    expect(bridge.leaveAndPurgeRoom).toHaveBeenCalledWith('sala');
  });
});
