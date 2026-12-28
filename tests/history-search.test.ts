import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@ridisc/protocol';
import { LocalIdbV2Store, WebPlatformBridge } from '../packages/platform/src/web.js';

function message(id: string, ts: number, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id, ts, channelId: 'geral', communityId: 'room', peerId: 'alice', toPeerId: null,
    text: 'Reunião de áudio', name: 'João', color: '#5865f2', avatar: null,
    image: null, audio: null, file: null, replyTo: null, reactions: {},
    ...overrides,
  };
}

const query = {
  channelId: 'geral', communityId: 'room', dmPeerId: null, localPeerId: 'local',
  beforeTs: null, limit: 2,
};

describe('Web history and search', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('does not purge a new active room on a late leave command for a different room', async () => {
    const bridge = new WebPlatformBridge({ broadcastChannelName: 'stale-room-leave' });
    await bridge.init();
    try {
      const room = await bridge.joinCommunityByPassword('nova-sala', 'Nova');
      await bridge.leaveAndPurgeRoom('sala-anterior');
      expect((await bridge.listCommunities()).map((item) => item.id)).toEqual([room.id]);
    } finally {
      await bridge.destroy();
    }
  });

  it('preserves an unreadable saved profile even after a name change', async () => {
    const onTemporaryIdentity = vi.fn();
    const bridge = new WebPlatformBridge({ broadcastChannelName: 'invalid-profile', onTemporaryIdentity });
    const store = (bridge as unknown as { store: LocalIdbV2Store }).store;
    await store.setRaw('identity', '{corrupt');
    try {
      const [a, b] = await Promise.all([bridge.init(), bridge.init()]);
      expect(a.peerId).toBe(b.peerId);
      await bridge.updateProfile({ name: 'Nome temporário' });
      expect(await store.getRaw('identity')).toBe('{corrupt');
      expect(onTemporaryIdentity).toHaveBeenCalledTimes(1);
    } finally {
      await bridge.destroy();
    }
  });

  it('aborts a partial profile transaction if the second write throws', async () => {
    const store = new LocalIdbV2Store('profile-write-abort');
    const put = vi.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error('disk'); });
    const abort = vi.fn();
    Object.assign(store, { db: { transaction: () => ({ objectStore: () => ({ put }), abort }) } });
    expect(await store.putProtectedIdentity('key', {} as CryptoKey, { version: 2 })).toBe(false);
    expect(abort).toHaveBeenCalledOnce();
  });

  it('cannot resurrect a room if the user leaves before password derivation finishes', async () => {
    const bridge = new WebPlatformBridge({ broadcastChannelName: 'cancelled-join' });
    await bridge.init();
    try {
      const updated = vi.fn();
      bridge.on('community-updated', updated);
      const joining = bridge.joinCommunityByPassword('sala-cancelada', 'Sala antiga');
      const cancelled = expect(joining).rejects.toMatchObject({ name: 'AbortError' });
      await bridge.leaveAndPurgeRoom();
      await cancelled;
      expect(updated).not.toHaveBeenCalled();
      expect(await bridge.listCommunities()).toEqual([]);
    } finally {
      await bridge.destroy();
    }
  });

  it('continues within a millisecond without losing messages or changing timestamp-only queries', async () => {
    const bridge = new WebPlatformBridge({ broadcastChannelName: 'history-tied-pages' });
    const { peerId } = await bridge.init();
    try {
      for (const [prefix, dmPeerId] of [['room', null], ['dm', 'bob']] as const) {
        const channelId = dmPeerId ? 'dm_alice__bob' : 'geral';
        const communityId = dmPeerId ? null : 'room';
        const scope = { channelId, communityId, dmPeerId, limit: 2 };
        for (const suffix of ['a', 'c', 'b', 'old']) {
          await bridge.persistIncomingMessage(message(prefix + suffix, suffix === 'old' ? 9 : 10, {
            channelId, communityId, peerId, toPeerId: dmPeerId,
          }));
        }
        const latest = await bridge.listMessages(scope);
        expect(latest.map((m) => m.id)).toEqual([prefix + 'b', prefix + 'c']);
        const beforeTs = latest[0]!.ts;
        const older = await bridge.listMessages({ ...scope, beforeTs, beforeId: latest[0]!.id });
        expect(older.map((m) => m.id)).toEqual([prefix + 'old', prefix + 'a']);
        expect((await bridge.listMessages({ ...scope, beforeTs })).map((m) => m.id)).toEqual([prefix + 'old']);
      }
    } finally {
      await bridge.destroy();
    }
  });

  it('finds old hits beyond 500 rows, scoped to the room and selected channel', async () => {
    const bridge = new WebPlatformBridge({ broadcastChannelName: 'history-search-room' });
    await bridge.init();
    try {
      for (const id of ['a', 'c', 'b', 'deleted']) {
        await bridge.persistIncomingMessage(message(id, 10));
      }
      await bridge.persistIncomingDelete({ id: 'deleted', deletedBy: 'alice', ts: 11 });
      await bridge.persistIncomingMessage(message('games', 20, { channelId: 'games' }));
      await bridge.persistIncomingMessage(message('other', 30, { communityId: 'other' }));
      for (let i = 0; i < 510; ++i) {
        await bridge.persistIncomingMessage(message(`recent_${i}`, i + 100, { text: 'atividade' }));
      }
      const search = async (channelId: string | null, limit: number) => {
        const rows = await bridge.searchMessages({
          query: 'JOA, reu-audi', channelId, communityId: 'room', limit,
        });
        return rows.map((msg) => msg.id);
      };
      expect(await search('geral', 2)).toEqual(['c', 'b']);
      expect(await search(null, 4)).toEqual(['games', 'c', 'b', 'a']);
      expect(await bridge.searchMessages({ query: '---', communityId: 'room' })).toEqual([]);
      await bridge.leaveAndPurgeRoom();
      expect(await search(null, 4)).toEqual([]);
    } finally {
      await bridge.destroy();
    }
  });

  it('searches both DM directions without allowing an update to change recipients', async () => {
    const bridge = new WebPlatformBridge({ broadcastChannelName: 'history-search-dm' });
    const { peerId } = await bridge.init();
    try {
      const dm = { channelId: 'dm_alice__bob', communityId: null };
      const outgoing = message('out', 3, { ...dm, peerId, toPeerId: 'bob' });
      await bridge.persistIncomingMessage(outgoing);
      await bridge.persistIncomingMessage(message('in', 4, { ...dm, peerId: 'bob', toPeerId: peerId }));
      await bridge.persistIncomingMessage(message('other', 5, { ...dm, peerId: 'alice', toPeerId: 'bob' }));
      await bridge.persistIncomingMessage({ ...outgoing, toPeerId: 'other', updatedAt: 9 });
      const rows = await bridge.searchMessages({ query: 'áud', dmPeerId: 'bob' });
      expect(rows.map((msg) => msg.id)).toEqual(['in', 'out']);
      expect(await bridge.searchMessages({ query: 'áud', communityId: 'room' })).toEqual([]);
    } finally {
      await bridge.destroy();
    }
  });

  it('does not reinsert pending messages after leaving the room', async () => {
    const bridge = new WebPlatformBridge({ broadcastChannelName: 'history-search-purge' });
    await bridge.init();
    try {
      const incoming = bridge.persistIncomingMessage(message('pending', 10));
      const outgoing = bridge.sendChatMessage({ channelId: 'geral', communityId: 'room', text: 'pending' });
      const cancelled = expect(outgoing).rejects.toMatchObject({ name: 'AbortError' });
      await bridge.leaveAndPurgeRoom();
      await Promise.all([incoming, cancelled]);
      expect(await bridge.listMessages(query)).toEqual([]);
    } finally {
      await bridge.destroy();
    }
  });

  it('isolates stale disk rows after a failed purge while keeping new messages available', async () => {
    const store = new LocalIdbV2Store('history-search-purge-failure');
    const transaction = vi.fn(() => { throw new DOMException('Aborted', 'AbortError'); });
    Object.assign(store, { db: { transaction } });
    await store.clearAllEphemeralRooms();
    expect(store.isPersistent()).toBe(true);
    await store.putMessage(message('fresh', 10));
    expect(await store.getMessage('old')).toBeNull();
    expect(await store.listCommunities()).toEqual([]);
    expect((await store.queryMessages(query)).map((msg) => msg.id)).toEqual(['fresh']);
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it('filters private history by the requested channel before applying the limit', async () => {
    const store = new LocalIdbV2Store('dm-scopes');
    const scope = { ...query, communityId: null, dmPeerId: 'alice', channelId: 'dm_alice__local', limit: 1 };
    const dm = { toPeerId: 'local', communityId: null };
    await store.putMessage(message('right', 1, { ...dm, channelId: scope.channelId }));
    await store.putMessage(message('other', 2, { ...dm, channelId: 'dm_legacy' }));
    expect((await store.queryMessages(scope)).map(m => m.id)).toEqual(['right']);
    expect((await store.queryMessages({ ...scope, channelId: null, limit: 2 })).map(m => m.id))
      .toEqual(['right', 'other']);
  });

  it('matches the filename, caption and author together in stored messages and removes deleted hits', async () => {
    const bridge = new WebPlatformBridge({ broadcastChannelName: crypto.randomUUID() });
    await bridge.init();
    try {
      const file = { id: 'attach', name: 'Relatório-final.pdf', mime: 'application/pdf', size: 0, ownerPeerId: 'alice' };
      const row = message('sent-file', 10, { file, text: 'Aprovação' });
      await bridge.persistIncomingMessage(row);
      const search = () => bridge.searchMessages({ communityId: 'room', query: 'joao apro relatorio pdf' });
      expect((await search()).map(m => m.id)).toEqual([row.id]);
      await bridge.persistIncomingDelete({ id: row.id, deletedBy: row.peerId, ts: 20 });
      expect(await search()).toEqual([]);
    } finally {
      await bridge.destroy();
    }
  });

  it('keeps recent messages in RAM when old history arrives last', async () => {
    const store = new LocalIdbV2Store('memory-order');
    await store.putMessage(message('latest', 9999));
    for (let n = 1; n <= 1500; n++) await store.putMessage(message(String(n), n));
    expect((await store.queryMessages(query)).map(m => m.id)).toEqual(['1500', 'latest']);
    expect(await store.getMessage('1')).toBeNull();
  });

  it.each([true, false])('reconciles a mid-cursor write exactly once (deleted=%s)', async (deleted) => {
    const store = new LocalIdbV2Store('history-mid-cursor');
    const disk = [message('c', 3), message('b', 2), message('a', 1)];
    let write: Promise<void> | undefined;
    const tx = { objectStore: () => ({ put: vi.fn() }), oncomplete: () => {} };
    const openCursor = () => {
      const req: { result?: unknown; onsuccess?: () => void } = {};
      const step = () => queueMicrotask(() => {
        const value = disk.shift();
        if (value?.id === 'b') write = store.putMessage(message('c', 3, { text: 'mudou', deleted }));
        req.result = value ? { value, continue: step } : null;
        req.onsuccess?.();
      });
      step();
      return req;
    };
    vi.stubGlobal('IDBKeyRange', { bound: () => 'range' });
    Object.assign(store, { db: {
      transaction: (_: string, mode: string) => mode === 'readwrite'
        ? tx : { objectStore: () => ({ index: () => ({ openCursor }) }) },
    } });
    const rows = await store.queryMessages(query, m => !m.deleted);
    tx.oncomplete();
    await write;
    expect(rows.map(m => m.id)).toEqual(deleted ? ['a', 'b'] : ['b', 'c']);
    if (!deleted) expect(rows[1]?.text).toBe('mudou');
  });

  it('does not share or purge another tab’s ephemeral data when Web Locks is unavailable', async () => {
    const store = new LocalIdbV2Store('no-locks');
    vi.stubGlobal('navigator', {});
    const transaction = vi.fn(() => { throw new Error('shared data accessed'); });
    Object.assign(store, { db: { transaction } });
    await store.claimRoomStorage();
    await store.clearAllEphemeralRooms();
    await store.putMessage(message('local', 1));
    expect((await store.queryMessages(query)).map(m => m.id)).toEqual(['local']);
    expect(transaction).not.toHaveBeenCalled();
    expect(store.isPersistent()).toBe(true);
  });

  it('prefers newer RAM deletions and stops the descending cursor at the requested hit count', async () => {
    const store = new LocalIdbV2Store('history-search-cursor');
    // A newer deletion only made it to RAM, while the database retains the old row.
    await store.putMessage(message('deleted', 5, { text: '', deleted: true }));
    const disk = [
      message('deleted', 5), message('irrelevant', 4, { text: 'other' }),
      message('b', 3), message('a', 2), message('unread', 1),
    ];
    let reads = 0;
    const openCursor = vi.fn(() => {
      const req: { result?: unknown; onsuccess?: () => void } = {};
      const step = () => queueMicrotask(() => {
        const value = disk[reads++];
        req.result = value ? { value, continue: step } : null;
        req.onsuccess?.();
      });
      step();
      return req;
    });
    const index = vi.fn(() => ({ openCursor }));
    vi.stubGlobal('IDBKeyRange', { bound: () => 'range' });
    const db = { transaction: () => ({ objectStore: () => ({ index }) }) };
    Object.assign(store, { db });

    const rows = await store.queryMessages(query, (m) => !m.deleted && m.text.startsWith('Reu'));
    expect(rows.map((msg) => msg.id)).toEqual(['a', 'b']);
    expect(index).toHaveBeenCalledWith('by_channel_ts');
    expect(openCursor).toHaveBeenCalledWith('range', 'prev');
    expect(reads).toBe(4);
    expect((await store.getMessage('deleted'))?.deleted).toBe(true);
  });
});
