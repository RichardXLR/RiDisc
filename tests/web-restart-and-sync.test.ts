import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebPlatformBridge } from '../packages/platform/src/web.js';

const sessions: WebPlatformBridge[] = [];
async function open(signalEndpoint: string | null = null) {
  const bridge = new WebPlatformBridge({
    signalEndpoint, profileId: crypto.randomUUID(), broadcastChannelName: crypto.randomUUID(),
  });
  sessions.push(bridge);
  const { peerId } = await bridge.init();
  return { bridge, peerId };
}

afterEach(async () => {
  await Promise.all(sessions.splice(0).map(bridge => bridge.destroy()));
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('Browser bridge restart', () => {
  it('removes the earlier profile’s ephemeral room when restoring another identity', async () => {
    const { bridge } = await open();
    const { bridge: source, peerId } = await open();
    const { id } = await bridge.joinCommunityByPassword('privado');
    const target = { channelId: 'geral', communityId: id };
    await bridge.sendChatMessage({ ...target, text: 'Mensagem anterior' });
    const password = crypto.randomUUID();
    const backup = await source.exportIdentity(password);
    await expect(bridge.importIdentity(backup, 'incorrect-password')).rejects.toThrow();
    expect(await bridge.listMessages(target)).toHaveLength(1);
    expect((await bridge.importIdentity(backup, password)).peerId).toBe(peerId);
    expect(await bridge.listCommunities()).toEqual([]);
    expect(await bridge.listMessages(target)).toEqual([]);
  });

  it('does not carry camera, voice, screen or connected peers into a new session', async () => {
    const { bridge } = await open();
    const room = await bridge.joinCommunityByPassword('restart-test');
    await bridge.updateVoiceState({
      communityId: room.id, voiceChannel: 'voz', muted: false, deafened: false,
      cameraOn: true, micAvailable: true, screenSharing: true,
    });
    const internal = bridge as unknown as {
      handleBusMessage(env: object): Promise<void>; buildLocalPresence(): object;
    };
    await internal.handleBusMessage({
      kind: 'presence', fromPeerId: 'mar', payload: { peerId: 'mar', communityId: room.id },
    });
    expect(await bridge.getPeers()).toHaveLength(1);
    await bridge.destroy();
    await bridge.init();
    expect(await bridge.getPeers()).toEqual([]);
    expect(internal.buildLocalPresence()).toMatchObject({
      communityId: null, voiceChannel: null, cameraOn: false, screenSharing: false,
    });
  });

  it('an old teardown cannot close a new channel or remove its listeners', async () => {
    const { bridge, peerId } = await open();
    let resume!: () => void;
    const waiting = new Promise<void>(resolve => { resume = resolve; });
    const internal = bridge as unknown as {
      stopLibp2pNode(): Promise<void>; bc: BroadcastChannel | null;
    };
    vi.spyOn(internal, 'stopLibp2pNode').mockReturnValueOnce(waiting);
    const closing = bridge.destroy();
    const current = vi.fn();
    bridge.on('network-status', current);
    const starting = bridge.init();
    await new Promise(resolve => setTimeout(resolve, 15));
    resume();
    await closing;
    expect((await starting).peerId).toBe(peerId);
    expect(internal.bc).not.toBeNull();
    await bridge.triggerReconnect();
    expect(current).toHaveBeenCalledWith(expect.objectContaining({ status: 'reconnecting' }));
  });
});

// Invoke the real handler with its in-memory adapter. No network or external store.
async function localApi() {
  for (const name of ['KV_REST_API_URL', 'UPSTASH_REDIS_REST_URL', 'KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_TOKEN']) {
    vi.stubEnv(name, '');
  }
  const modulePath = '../api/signal.js';
  const { default: handle } = await import(modulePath);
  const actions: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    actions.push(body.action);
    let status = 0;
    let data: unknown;
    await handle({ method: 'POST', headers: {}, url, body }, {
      setHeader() {},
      status(code: number) { status = code; return this; },
      json(value: unknown) { data = value; },
    });
    return Response.json(data, { status });
  });
  return actions;
}

async function pair() {
  const actions = await localApi();
  const alice = await open('/api/signal');
  const bob = await open('/api/signal');
  const password = crypto.randomUUID();
  const { id } = await alice.bridge.joinCommunityByPassword(password, 'Viagem');
  await bob.bridge.joinCommunityByPassword(password, 'Viagem');
  return { alice, bob, actions, id };
}

describe('Opt-in HTTP fallback', () => {
  it('creates a missing room and keeps full, case-sensitive peer IDs in both directions', async () => {
    const { alice, bob, actions, id } = await pair();
    expect(actions).toContain('create-room');
    await vi.waitFor(async () => {
      expect(await bob.bridge.getPeers(id)).toEqual([expect.objectContaining({ peerId: alice.peerId })]);
    });
    const signalA = vi.fn();
    const signalB = vi.fn();
    alice.bridge.on('rtc-signal', signalA);
    bob.bridge.on('rtc-signal', signalB);
    await alice.bridge.sendRtcSignal({ toPeerId: bob.peerId, communityId: id, data: { type: 'offer' } });
    await bob.bridge.sendRtcSignal({ toPeerId: alice.peerId, communityId: id, data: { type: 'answer' } });
    await alice.bridge.triggerReconnect();
    await bob.bridge.triggerReconnect();
    await vi.waitFor(() => {
      expect(signalA).toHaveBeenCalledWith(expect.objectContaining({ fromPeerId: bob.peerId, communityId: id }));
      expect(signalB).toHaveBeenCalledWith(expect.objectContaining({ fromPeerId: alice.peerId, communityId: id }));
    });
    expect(signalA).toHaveBeenCalledTimes(1);
    expect(signalB).toHaveBeenCalledTimes(1);
    await alice.bridge.leaveAndPurgeRoom(id);
    expect(actions).toContain('leave');
    await bob.bridge.triggerReconnect();
    await vi.waitFor(async () => expect(await bob.bridge.getPeers(id)).toEqual([]));
  });

  it('keeps public messages on the right channel and syncs reactions and deletions', async () => {
    const { alice, bob, id, actions } = await pair();
    const target = { channelId: 'viagens', communityId: id, id: 'm_CasoMisto' };
    const readBob = async () => (await bob.bridge.listMessages(target))[0];
    await alice.bridge.sendChatMessage({ ...target, text: 'Cheguei!' });
    await bob.bridge.triggerReconnect();
    await vi.waitFor(async () => expect(await readBob()).toMatchObject({ ...target, peerId: alice.peerId, text: 'Cheguei!' }));
    await bob.bridge.toggleReaction({ ...target, emoji: '👍' });
    await alice.bridge.triggerReconnect();
    await vi.waitFor(async () => expect((await alice.bridge.listMessages(target))[0]?.reactions)
      .toEqual({ '👍': [bob.peerId] }));
    await bob.bridge.toggleReaction({ ...target, emoji: '👍', active: false });
    await alice.bridge.triggerReconnect();
    await vi.waitFor(async () => expect((await alice.bridge.listMessages(target))[0]?.reactions).toEqual({}));
    await alice.bridge.deleteChatMessage(target);
    await bob.bridge.triggerReconnect();
    await vi.waitFor(async () => expect(await readBob()).toMatchObject({ text: '', deleted: true, reactions: {} }));
    await alice.bridge.sendChatMessage({ communityId: null, channelId: 'dm_test', toPeerId: bob.peerId, text: 'Privado' });
    expect(actions.filter(action => action === 'chat')).toHaveLength(1);
  });

  it('keeps same-millisecond messages when the sender clock runs ahead', async () => {
    const { alice, bob, id } = await pair();
    const target = { communityId: id, channelId: 'visitas' };
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    clock.mockReturnValueOnce(now + 90_000);
    await alice.bridge.sendChatMessage({ ...target, text: 'A' });
    await bob.bridge.triggerReconnect();
    await alice.bridge.sendChatMessage({ ...target, text: 'B' });
    await bob.bridge.triggerReconnect();
    await alice.bridge.sendChatMessage({ ...target, text: 'C' });
    await bob.bridge.triggerReconnect();
    clock.mockRestore();
    await vi.waitFor(async () => expect((await bob.bridge.listMessages(target)).map(row => row.text).sort())
      .toEqual(['A', 'B', 'C']));
  });

  it('a delayed sync cannot repopulate a room after leaving it', async () => {
    let respond!: (response: Response) => void;
    const delayed = new Promise<Response>(resolve => { respond = resolve; });
    const request = vi.fn(async (_: string, init: RequestInit) => {
      const { action } = JSON.parse(String(init.body));
      if (action === 'sync') return delayed;
      return Response.json({ ok: true, roomId: 'server', roomToken: 'token' });
    });
    vi.stubGlobal('fetch', request);
    const { bridge } = await open('/api/signal');
    const onSignal = vi.fn();
    bridge.on('rtc-signal', onSignal);
    const { id } = await bridge.joinCommunityByPassword('saida');
    await bridge.leaveAndPurgeRoom(id);
    respond(Response.json({
      peers: [{ peerId: 'b' }], signals: [{ from: 'b', data: { type: 'offer' } }],
      messages: [{ id: 'late', peerId: 'b', channel: 'geral', text: 'atrasada', ts: Date.now() }],
    }));
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(onSignal).not.toHaveBeenCalled();
    expect(await bridge.getPeers()).toEqual([]);
    expect(await bridge.listMessages({ channelId: 'geral', communityId: id })).toEqual([]);
  });

  it('does not try to create a room when the route itself is missing', async () => {
    const request = vi.fn().mockResolvedValue(new Response('page not found', { status: 404 }));
    vi.stubGlobal('fetch', request);
    const { bridge } = await open('/missing');
    await bridge.joinCommunityByPassword('offline-test');
    expect(request).toHaveBeenCalledTimes(1);
    await bridge.triggerReconnect();
    expect(request).toHaveBeenCalledTimes(1);
  });
});
