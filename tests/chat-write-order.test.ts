import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebPlatformBridge } from '../packages/platform/src/web.js';
import { verifyChatMessageSignature } from '../packages/ui/src/controllers/chat-files-controller.js';

const instances: WebPlatformBridge[] = [];
async function setup() {
  const bridge = new WebPlatformBridge({ broadcastChannelName: 'chat-write-' + crypto.randomUUID() });
  instances.push(bridge);
  const identity = await bridge.init();
  const { id: communityId } = await bridge.joinCommunityByPassword('teste-123', 'Sala');
  const target = { communityId, channelId: 'geral', id: 'msg_one' };
  const send = () => bridge.sendChatMessage({ ...target, text: 'Teste' });
  const read = async () => (await bridge.listMessages(target))[0]!;
  const packet = (kind: string, fromPeerId: string, payload: object) =>
    (bridge as unknown as { handleBusMessage(p: object): Promise<void> })
      .handleBusMessage({ kind, fromPeerId, ts: Date.now(), payload });
  return { bridge, target, identity, read, send, packet };
}

afterEach(async () => {
  await Promise.all(instances.splice(0).map((bridge) => bridge.destroy()));
});

describe('Chat persistence under concurrent input', () => {
  it('retains both reactions from two near-simultaneous clicks', async () => {
    const { bridge, target, identity, send, read } = await setup();
    await send();
    await Promise.all(['🔥', '🎉'].map((emoji) => bridge.toggleReaction({ ...target, emoji })));
    expect((await read()).reactions).toEqual({ '🔥': [identity.peerId], '🎉': [identity.peerId] });
  });
  it('does not restore a message when delete is clicked while signing', async () => {
    const { bridge, target, send, read } = await setup();
    await Promise.all([send(), bridge.deleteChatMessage(target)]);
    expect(await read()).toMatchObject({ deleted: true, text: '' });
  });
  it('refuses an old reaction snapshot after deletion', async () => {
    const { bridge, target, send, read } = await setup();
    await send();
    await Promise.all([
      bridge.deleteChatMessage(target),
      bridge.persistIncomingReaction({ id: target.id, reactions: { '🔥': ['bob'] }, ts: Date.now() }),
    ]);
    expect(await read()).toMatchObject({ deleted: true, text: '' });
  });
  it('returns the profile actually used for signing when the nickname changes', async () => {
    const { bridge, send, identity } = await setup();
    const [sent] = await Promise.all([send(), bridge.updateProfile({ name: 'Nome atualizado' })]);
    expect(sent.name).toBe(identity.profile.name);
    expect(await verifyChatMessageSignature(sent)).toBe(true);
  });
  it('keeps other participants when a reaction packet has a partial snapshot', async () => {
    const { target, packet, send, read } = await setup();
    await send();
    for (const actor of ['ana', 'bia']) {
      await packet('message-reaction', actor, {
        ...target, peerId: actor, emoji: '🔥', reactions: { '🔥': [actor] }, ts: Date.now(),
      });
    }
    expect((await read()).reactions).toEqual({ '🔥': ['ana', 'bia'] });
    await packet('message-reaction', 'bia', {
      ...target, peerId: 'bia', emoji: '🔥', reactions: {}, ts: Date.now(),
    });
    expect((await read()).reactions).toEqual({ '🔥': ['ana'] });
  });
  it('ignores chat from another room and late packets after leaving', async () => {
    const { bridge, send, packet } = await setup();
    const sent = await send();
    const onMessage = vi.fn();
    bridge.on('message', onMessage);
    await packet('message', 'ana', { ...sent, id: 'another-room', peerId: 'ana', communityId: 'different' });
    await bridge.leaveAndPurgeRoom();
    await packet('message', 'ana', { ...sent, id: 'late', peerId: 'ana' });
    expect(onMessage).not.toHaveBeenCalled();
    expect(await bridge.listMessages(sent)).toEqual([]);
  });

  it('discards delayed writes and private packets after an explicit leave', async () => {
    const { bridge, target, send, identity, packet } = await setup();
    const original = await send();
    const dm = { channelId: 'dm_ana__local', communityId: null, toPeerId: identity.peerId, peerId: 'ana' };
    const onMessage = vi.fn();
    bridge.on('message', onMessage);
    await bridge.leaveAndPurgeRoom(target.communityId);
    await bridge.persistIncomingMessage(original);
    await packet('message', 'ana', { ...original, ...dm, id: 'late-dm' });
    expect(onMessage).not.toHaveBeenCalled();
    expect(await bridge.listMessages(target)).toEqual([]);
    expect(await bridge.listMessages({ channelId: dm.channelId, dmPeerId: 'ana' })).toEqual([]);
    await expect(send()).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('never reopens a previous room because a voice update arrived after joining another', async () => {
    const { bridge, target, send, packet } = await setup();
    const original = await send();
    const voice = {
      communityId: target.communityId, voiceChannel: 'voz', cameraOn: true,
      muted: false, deafened: false, screenSharing: true, micAvailable: true,
    };
    await bridge.updateVoiceState(voice);
    await bridge.leaveAndPurgeRoom(target.communityId);
    const current = await bridge.joinCommunityByPassword('outra-sala');
    await bridge.updateVoiceState({ ...voice, communityId: current.id, cameraOn: false });
    const onMessage = vi.fn();
    bridge.on('message', onMessage);
    await bridge.updateVoiceState(voice).catch(() => {});
    await packet('message', 'ana', { ...original, id: 'old', peerId: 'ana' });
    await packet('message', 'ana', { ...original, id: 'new', peerId: 'ana', communityId: current.id });
    expect(onMessage.mock.calls.map(([m]) => m.id)).toEqual(['new']);
    await expect(send()).rejects.toMatchObject({ name: 'AbortError' });
    await bridge.leaveAndPurgeRoom(current.id);
    expect(await bridge.listCommunities()).toEqual([]);
  });

  it('clears old DMs, messages and cached IDs when switching rooms without a separate leave', async () => {
    const { bridge, target, send } = await setup();
    const original = await send();
    const dm = { channelId: 'dm_ana__local', toPeerId: 'ana' };
    await bridge.sendChatMessage({ ...dm, text: 'Privada' });
    const current = await bridge.joinCommunityByPassword('outra-sala');
    expect((await bridge.listCommunities()).map(c => c.id)).toEqual([current.id]);
    expect(await bridge.listMessages(target)).toEqual([]);
    expect(await bridge.searchMessages({ dmPeerId: 'ana', query: 'Privada' })).toEqual([]);
    const fresh = { ...original, communityId: current.id, peerId: 'ana', text: 'Outra' };
    await bridge.persistIncomingMessage(fresh);
    expect(await bridge.listMessages(fresh)).toMatchObject([{ text: 'Outra' }]);
  });

  it('keeps the original attachment and recipient even if callers mutate their objects', async () => {
    const { bridge, target, read } = await setup();
    const input = {
      ...target, text: 'Mensagem', replyTo: { id: 'previous', text: 'Oi', name: 'Ana' },
      file: { id: 'doc', name: 'notas.txt', mime: 'text/plain', ownerPeerId: 'ana', size: 10 },
    };
    const sending = bridge.sendChatMessage(input);
    input.channelId = 'outro';
    input.replyTo.text = 'editado';
    const sent = await sending;
    expect(sent).toMatchObject({ channelId: 'geral', replyTo: { text: 'Oi' } });
    expect(await verifyChatMessageSignature(sent)).toBe(true);
    sent.file!.name = 'troca.txt';
    (await read()).replyTo!.text = 'alterada';
    const stored = await read();
    expect(stored).toMatchObject({ file: { name: 'notas.txt' }, replyTo: { text: 'Oi' } });
    expect(await verifyChatMessageSignature(stored)).toBe(true);
  });
});
