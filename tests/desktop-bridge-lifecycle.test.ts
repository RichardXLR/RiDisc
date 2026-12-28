import { beforeEach, expect, it, vi } from 'vitest';
import { TAURI_EVENTS } from '@ridisc/protocol';
import { TauriPlatformBridge } from '@ridisc/platform/desktop';

const { listen, invoke } = vi.hoisted(() => ({ listen: vi.fn(), invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen }));

beforeEach(() => {
  listen.mockReset();
  invoke.mockReset().mockResolvedValue({ peerId: 'local' });
});

it('routes viewer commands to the selected broadcast session', async () => {
  const bridge = new TauriPlatformBridge();
  const target = { peerId: 'viewer', sessionId: 'stream-02' };
  await bridge.nativeRtcAddPeer(target);
  await bridge.nativeRtcAcceptAnswer({ ...target, sdp: 'answer' });
  await bridge.nativeRtcAddIceCandidate({ ...target, candidate: 'candidate' });
  await bridge.nativeRtcRemovePeer(target);
  expect(invoke.mock.calls).toEqual([
    ['native_rtc_add_peer', { input: target }],
    ['native_rtc_accept_answer', { input: { ...target, sdp: 'answer' } }],
    ['native_rtc_add_ice_candidate', { input: { ...target, candidate: 'candidate' } }],
    ['native_rtc_remove_peer', { input: target }],
  ]);
});

it('orders send, react and delete per message while other conversations continue', async () => {
  const bridge = new TauriPlatformBridge();
  let unlock!: () => void;
  invoke.mockReturnValueOnce(new Promise<void>((resolve) => { unlock = resolve; }));
  const input = { id: 'msg_one', channelId: 'geral' };
  const send = bridge.sendChatMessage({ ...input, text: 'texto' });
  const react = bridge.toggleReaction({ ...input, emoji: '🔥' });
  const remove = bridge.deleteChatMessage(input);
  await bridge.sendChatMessage({ ...input, id: 'msg_two', text: 'outro' });
  expect(invoke.mock.calls.map(([op]) => op)).toEqual(['send_chat_message', 'send_chat_message']);
  unlock();
  await Promise.all([send, react, remove]);
  expect(invoke.mock.calls.map(([op]) => op)).toEqual([
    'send_chat_message', 'send_chat_message', 'toggle_reaction', 'delete_chat_message',
  ]);
});

it('cancels buffered writes on leave even when a new session reuses the message id', async () => {
  const bridge = new TauriPlatformBridge();
  let unlock!: () => void;
  invoke.mockReturnValueOnce(new Promise<void>((resolve) => { unlock = resolve; }));
  const input = { id: 'msg_one', channelId: 'geral' };
  const send = bridge.sendChatMessage({ ...input, text: 'texto' });
  const pending = bridge.deleteChatMessage(input);
  await bridge.leaveAndPurgeRoom();
  await bridge.sendChatMessage({ ...input, text: 'novo' });
  unlock();
  await Promise.all([send, pending]);
  expect(invoke.mock.calls.map(([op]) => op)).toEqual([
    'send_chat_message', 'leave_and_purge_room', 'send_chat_message',
  ]);
});

it.each(['leave', 'join', 'destroy'])('drops pending desktop history and search results on %s', async (action) => {
  const bridge = new TauriPlatformBridge();
  let finish!: (value: unknown) => void;
  const pending = new Promise(resolve => { finish = resolve; });
  invoke.mockReturnValueOnce(pending).mockReturnValueOnce(pending);
  const list = bridge.listMessages({ channelId: 'geral' });
  const search = bridge.searchMessages({ query: 'antiga' });
  if (action === 'leave') await bridge.leaveAndPurgeRoom();
  if (action === 'join') await bridge.joinCommunityByPassword('nova-sala');
  if (action === 'destroy') await bridge.destroy();
  finish([{ id: 'antiga' }]);
  expect(await list).toEqual([]);
  expect(await search).toEqual([]);
});

it('keeps buffered updates in the current desktop room when a previous room closes late', async () => {
  const bridge = new TauriPlatformBridge();
  invoke.mockResolvedValueOnce({ id: 'atual' });
  await bridge.joinCommunityByPassword('nova-sala');
  let unlock!: () => void;
  invoke.mockReturnValueOnce(new Promise<void>(resolve => { unlock = resolve; }));
  const target = { id: 'm', communityId: 'atual', channelId: 'geral' };
  const send = bridge.sendChatMessage({ ...target, text: 'oi' });
  const reaction = bridge.toggleReaction({ ...target, emoji: '🔥' });
  await bridge.leaveAndPurgeRoom('anterior');
  unlock();
  await Promise.all([send, reaction]);
  expect(invoke).toHaveBeenCalledWith('toggle_reaction', { input: { ...target, emoji: '🔥' } });
});

it('cleans up partial Tauri registrations before retrying initialization', async () => {
  const bridge = new TauriPlatformBridge();
  const remove = vi.fn();
  listen.mockResolvedValue(remove).mockRejectedValueOnce(new Error('listener failed'));

  await expect(bridge.init()).rejects.toThrow('listener failed');
  const eventsPerInit = listen.mock.calls.length;
  expect(eventsPerInit).toBeGreaterThan(1);
  expect(remove).toHaveBeenCalledTimes(eventsPerInit - 1);

  await Promise.all([bridge.init(), bridge.init()]);
  expect(listen).toHaveBeenCalledTimes(eventsPerInit * 2);
  await bridge.destroy();
  expect(remove).toHaveBeenCalledTimes(eventsPerInit * 2 - 1);
});

it('ignores stale native events during overlapping teardown and initialization', async () => {
  const bridge = new TauriPlatformBridge();
  let completeFirst!: (remove: () => void) => void;
  const delayed = new Promise<() => void>((resolve) => { completeFirst = resolve; });
  const removeOld = vi.fn();
  listen.mockResolvedValue(removeOld).mockReturnValueOnce(delayed);
  const oldInit = expect(bridge.init()).rejects.toThrow('encerrada');
  const oldCalls = listen.mock.calls.slice();
  const teardown = bridge.destroy();

  const onMessage = vi.fn();
  bridge.on('message', onMessage);
  const removeNew = vi.fn();
  listen.mockResolvedValue(removeNew);
  await bridge.init();

  const emitMessage = (calls: typeof oldCalls) => {
    const message = calls.find(([name]) => name === TAURI_EVENTS.MESSAGE);
    expect(message).toBeDefined();
    message![1]({ payload: 'hello' });
  };
  emitMessage(oldCalls);
  emitMessage(listen.mock.calls.slice(oldCalls.length));
  expect(onMessage).toHaveBeenCalledTimes(1);
  expect(onMessage).toHaveBeenCalledWith('hello');

  completeFirst(removeOld);
  await Promise.all([oldInit, teardown]);
  expect(removeOld).toHaveBeenCalledTimes(oldCalls.length);
  expect(removeNew).not.toHaveBeenCalled();
  await bridge.destroy();
  expect(removeNew).toHaveBeenCalledTimes(oldCalls.length);
});
