import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@ridisc/protocol';
import { getDmChannelId } from '@ridisc/core';
import { collectSearchResults, searchQuery, createChatSearchController } from '../packages/ui/src/controllers/chat-search-controller.js';
import { createChatFilesController, type ChatFilesControllerDeps } from '../packages/ui/src/controllers/chat-files-controller.js';
import { acceptChatChunk } from '../packages/ui/src/controllers/room-session-controller.js';
import { readHistoryPage } from '../packages/ui/src/controllers/history-page.js';
import type { AppState } from '../packages/ui/src/controllers/app-dom-state.js';

const channel = 'geral';
const room = 'room-1';
const local = 'alice';
const partner = 'bob';
const dm = getDmChannelId(local, partner);
function message(id: string, props: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id, ts: 300, name: 'João', peerId: partner, channelId: channel, communityId: room,
    toPeerId: null, text: 'Reunião de áudio', color: '#101010', avatar: null, audio: null,
    image: null, file: null, replyTo: null, reactions: {}, ...props,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { resolve, promise };
}

function chatState() {
  return {
    messages: new Map<string, ChatMessage>(), deletedMsgIds: new Set<string>(),
    activeTextChannel: channel, activeCommunityId: room, activeDmPeerId: null as string | null,
    peerId: local, joined: true, sideChatOpen: true, chatWindowSize: 80,
    activeAudioPlayer: { msgId: null }, peers: new Map(), unreadCounts: new Map(),
    dmPeerProfiles: new Map(), typingPeers: new Map(), exhaustedOlderChannels: new Set(),
    profile: { name: 'Alice', color: '#5865f2' }, replyTo: null,
  };
}

function setup() {
  vi.stubGlobal('window', { innerWidth: 1440 });
  vi.stubGlobal('document', { createElement: () => ({ content: {} }) });
  const state = chatState();
  const element = () => Object.assign(new EventTarget(), {
    value: '', textContent: '', innerHTML: '', scrollHeight: 32, scrollTop: 0, clientHeight: 300,
    children: [], style: {}, classList: { add: vi.fn(), remove: vi.fn() },
    appendChild: vi.fn(), replaceChildren: vi.fn(), setAttribute: vi.fn(), focus: vi.fn(), select: vi.fn(),
  });
  const els = {
    chatInput: element(), chatMessages: element(), typingBar: element(),
    chatFileInput: element(), filePreviewBar: element(), imagePreviewBar: element(), imagePreviewThumb: element(),
    replyBanner: element(), replyAuthor: element(), replySnippet: element(), chatStage: element(),
    btnChatSearch: element(), btnChatSearchClose: element(), chatSearchInput: element(), chatSearch: element(),
    chatSearchResults: element(), chatSearchStatus: element(),
  };
  const bridge = {
    listMessages: vi.fn(async (): Promise<ChatMessage[]> => []),
    sendChatMessage: vi.fn(async (): Promise<ChatMessage> => message('mock')),
    sendTyping: vi.fn(async () => {}), searchMessages: vi.fn(async (): Promise<ChatMessage[]> => []),
  };
  const rtc = {
    peers: new Map([[partner, { dc: { readyState: 'open' } }]]),
    sendRealtimeToPeerById: vi.fn(), broadcastRealtime: vi.fn(),
    broadcastDataWithBackpressure: vi.fn(), getSafeDataChannelChunkSize: () => 12000,
  };
  const deps = {
    state, els, bridge, isDestroyed: () => false, getRtc: () => rtc,
    getActiveChatChannelId: () => state.activeTextChannel, getActiveCommunityTextChannels: () => [],
    getFileTransfer: () => ({}), renderHeaderAndLayout: vi.fn(), renderChatHeader: vi.fn(),
    renderChannels: vi.fn(), renderMembers: vi.fn(), renderControls: vi.fn(),
    isCachedValidMessageImage: () => false, getAudioCardPlaybackSnapshot: () => ({}),
    focusChatInputIfDesktop: vi.fn(), deleteCachedAudioBuffer: vi.fn(),
  } as unknown as ChatFilesControllerDeps;
  return { ctrl: createChatFilesController(deps), deps, bridge, rtc, state, els };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Conversation boundaries and search', () => {
  it('keeps a reaction added before the send confirmation', async () => {
    const { ctrl, bridge, els, state } = setup();
    const slow = deferred<ChatMessage>();
    bridge.sendChatMessage.mockReturnValueOnce(slow.promise);
    els.chatInput.value = 'mensagem';
    const pending = ctrl.sendChatMessage();
    const sent = [...state.messages.values()][0]!;
    const persisted = { ...sent, reactions: {}, verified: true };
    ctrl.applyReactionLocally(sent.id, '🔥', partner, true);
    slow.resolve(persisted);
    await pending;
    expect(state.messages.get(sent.id)).toMatchObject({ verified: true, reactions: { '🔥': [partner] } });
  });

  it('prevents a third participant reacting to a private message', () => {
    const { ctrl, state } = setup();
    const sent = message('private', { channelId: dm, communityId: null, toPeerId: local });
    state.messages.set(sent.id, sent);
    expect(ctrl.applyReactionLocally(sent.id, '🔥', 'carlos', true)).toBe(false);
    expect(sent.reactions).toEqual({});
  });

  it('uses the oldest id at the cursor even when live rows arrived out of order', () => {
    const { ctrl, state } = setup();
    for (const id of ['c', 'a', 'b']) state.messages.set(id, message(id));
    expect(ctrl.getSortedMessages(channel, room).map((m) => m.id)).toEqual(['a', 'b', 'c']);
  });

  it('passes over pages of deletions, using the same cursor for ties on each page', async () => {
    const listMessages = vi.fn()
      .mockResolvedValueOnce([message('c', { deleted: true }), message('d', { deleted: true })])
      .mockResolvedValueOnce([message('a'), message('b')]);
    const apply = vi.fn();
    const page = await readHistoryPage({ listMessages }, { channelId: channel, limit: 2 },
      new Set(), () => true, apply);
    expect(page.map((m) => m.id)).toEqual(['a', 'b']);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(listMessages).toHaveBeenLastCalledWith({ channelId: channel, limit: 2, beforeId: 'c', beforeTs: 300 });
  });

  it('ignores a stale page of deletions after switching rooms', async () => {
    let active = true;
    const listMessages = vi.fn(async () => {
      active = false;
      return [message('deleted', { deleted: true })];
    });
    const apply = vi.fn();
    expect(await readHistoryPage({ listMessages }, { channelId: channel, limit: 1 },
      new Set(), () => active, apply)).toEqual([]);
    expect(apply).not.toHaveBeenCalled();
    expect(listMessages).toHaveBeenCalledTimes(1);
  });

  it('applies the same prefix matching to live and stored rows and drops deleted or superseded hits', () => {
    const state = chatState();
    const query = searchQuery(state, 'joa reu-áud');
    state.deletedMsgIds.add('gone');
    state.messages.set('live', message('live', { ts: 500 }));
    state.messages.set('changed', message('changed', { text: 'novo' }));
    const rows = collectSearchResults(state, query, [
      message('older'), message('live'), message('gone'), message('changed'),
      message('wrong', { communityId: 'other' }), message('private', { toPeerId: local }),
      message('partial', { text: 'préReunião com áudio' }),
    ]);
    expect(rows.map((m) => m.id)).toEqual(['live', 'older']);
  });

  it('only searches messages between the two participants of a private chat', () => {
    const state = { ...chatState(), activeDmPeerId: partner, activeTextChannel: dm };
    const query = searchQuery(state, 'joão');
    expect(query).toMatchObject({ dmPeerId: partner, communityId: null, channelId: dm });
    const props = { channelId: dm, communityId: null, toPeerId: local };
    expect(collectSearchResults(state, query, [
      message('a', props), message('b', { ...props, toPeerId: partner, peerId: local }),
      message('c', { ...props, peerId: 'another' }), message('d'),
    ]).map((m) => m.id)).toEqual(['b', 'a']);
  });

  it('invalidates a pending search immediately when switching conversations', async () => {
    vi.useFakeTimers();
    const { deps, state, els, bridge } = setup();
    const pending = deferred<ChatMessage[]>();
    bridge.searchMessages.mockReturnValue(pending.promise);
    const search = createChatSearchController(deps.state, deps.els, deps.bridge, () => null);
    els.btnChatSearch.dispatchEvent(new Event('click'));
    for (const value of ['j', 'jo', 'joão']) {
      els.chatSearchInput.value = value;
      els.chatSearchInput.dispatchEvent(new Event('input'));
    }
    await vi.advanceTimersByTimeAsync(190);
    expect(bridge.searchMessages).toHaveBeenCalledTimes(1);
    expect(bridge.searchMessages).toHaveBeenCalledWith(searchQuery(state, 'joão'));
    state.activeDmPeerId = partner;
    search.sync();
    pending.resolve([message('late')]);
    await pending.promise;
    expect(els.chatSearchInput.value).toBe('');
    expect(els.chatSearchStatus.textContent).toBe('');
    expect(els.chatSearchResults.replaceChildren).toHaveBeenLastCalledWith();
  });

  it('separates drafts, clears attachments and ignores a late history read even after switching back', async () => {
    const { state, ctrl, els, bridge, deps, rtc } = setup();
    const slow = deferred<ChatMessage[]>();
    bridge.listMessages.mockReturnValueOnce(slow.promise);
    els.chatInput.value = 'sala';
    const first = ctrl.openPrivateChat(partner);
    expect(els.chatInput.value).toBe('');
    els.chatInput.value = 'privado';
    ctrl.onComposerInput();
    deps.state.pendingImage = 'data:image/png;base64,abc';
    deps.state.pendingFile = new File(['um'], 'nota.txt');
    await ctrl.openTextChannel(channel);
    expect(els.chatInput.value).toBe('sala');
    expect(deps.state.pendingImage).toBeNull();
    expect(deps.state.pendingFile).toBeNull();
    expect(rtc.sendRealtimeToPeerById).toHaveBeenLastCalledWith(partner, expect.objectContaining({ typing: false, channel: dm }));
    expect(rtc.broadcastRealtime).not.toHaveBeenCalled();
    await ctrl.openPrivateChat(partner);
    expect(els.chatInput.value).toBe('privado');
    slow.resolve([message('late', { channelId: dm, communityId: null, toPeerId: local })]);
    await first;
    expect(state.messages.has('late')).toBe(false);
    ctrl.resetChatListPatcher();
    await ctrl.openTextChannel(channel);
    expect(els.chatInput.value).toBe('');
  });

  it.each(['leave', 'delete'])('never broadcasts an in-flight message after %s', async (action) => {
    const { state, ctrl, els, bridge, rtc } = setup();
    const slow = deferred<ChatMessage>();
    bridge.sendChatMessage.mockReturnValueOnce(slow.promise);
    els.chatInput.value = 'rascunho';
    const sending = ctrl.sendChatMessage();
    const sent = [...state.messages.values()][0]!;
    if (action === 'leave') {
      ctrl.resetChatListPatcher();
      state.messages.clear();
    } else {
      ctrl.applyMessageDeleteLocally(sent.id, local);
    }
    slow.resolve(sent);
    await sending;
    expect(state.messages.size).toBe(0);
    expect(rtc.broadcastDataWithBackpressure).not.toHaveBeenCalled();
  });

  it('does not accept a private message as public or let an update change the destination', () => {
    const { state, ctrl } = setup();
    const original = message('id', { channelId: dm, communityId: null, toPeerId: local });
    state.messages.set('id', original);
    const incoming = [
      message('wrong', { toPeerId: local }), message('id', { updatedAt: 501 }),
      message('unrelated', { channelId: dm, toPeerId: 'third' }),
    ];
    expect(ctrl.handleIncomingMessages(incoming, { fromPeerId: partner, silent: true })).toEqual([]);
    expect([...state.messages.values()]).toEqual([original]);
  });
});

describe('Chunked chat', () => {
  const first = { msgId: 'm', index: 0, total: 2, chunk: '{"id":' };
  const last = { msgId: 'm', index: 1, total: 2, chunk: '"m"}' };

  it('reassembles out of order without counting duplicates, mixing peers or merging history into live data', () => {
    const pending: AppState['chatAudioChunks'] = new Map();
    expect(acceptChatChunk(pending, partner, last)).toBeNull();
    expect(acceptChatChunk(pending, partner, last)).toBeNull();
    expect(acceptChatChunk(pending, 'other', first)).toBeNull();
    expect(acceptChatChunk(pending, partner, { ...first, historySync: true })).toBeNull();
    expect(acceptChatChunk(pending, partner, first)).toEqual({ id: 'm' });
    expect(pending.size).toBe(1);
  });

  it('rejects invalid lengths, mismatched ids, oversized and expired partial messages', () => {
    const pending: AppState['chatAudioChunks'] = new Map();
    expect(acceptChatChunk(pending, partner, { ...first, total: 1.5 })).toBeNull();
    expect(pending.size).toBe(0);
    acceptChatChunk(pending, partner, first, 100);
    expect(acceptChatChunk(pending, partner, last, 30200)).toBeNull();
    expect(acceptChatChunk(pending, partner, { ...first, chunk: '{"wrong":' }, 30201)).toBeNull();
    const chunk = 'x'.repeat(64_000);
    for (let index = 0; index < 26; index++) {
      acceptChatChunk(pending, partner, { ...first, index, total: 80, chunk }, 30202);
    }
    expect(pending.size).toBe(0);
  });
});
