import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeSoundHash, SoundboardP2PMesh, SoundboardStore, SOUNDBOARD_PLAY_WAIT_TTL_MS,
  type SoundboardClipRecord,
} from '../packages/core/src/soundboard.js';

async function sample() {
  const mesh = new SoundboardP2PMesh();
  const bytes = new Uint8Array([1, 2, 3]);
  const audio = { bytes, sizeBytes: bytes.length, hash: await computeSoundHash(bytes), mime: 'audio/wav' };
  const { bytes: _, ...info } = audio;
  const play = { ...info, type: 'soundboard-play', playId: 'play1', voiceChannel: 'main' };
  const chunk = { ...mesh.buildAudioChunks(audio.hash, audio.mime, bytes)[0]! };
  const opts = { localVoiceChannel: 'main' };
  return { mesh, audio, play, chunk, opts };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('soundboard delivery races', () => {
  it('finishes both queued plays when two peers send the same clip', async () => {
    const { mesh, play, chunk, opts } = await sample();
    for (const id of ['a', 'b']) {
      expect((await mesh.handleIncomingMessage(id, play, opts)).kind).toBe('request-audio');
    }
    for (const id of ['a', 'b']) {
      expect(await mesh.handleIncomingMessage(id, chunk, opts)).toMatchObject({ kind: 'play', fromPeerId: id });
      expect((await mesh.handleIncomingMessage(id, chunk, opts)).kind).toBe('ignored');
    }
  });

  it('deduplicates a play ID per sender until disconnect without rejecting a new trigger', async () => {
    const { mesh, play, audio, opts } = await sample();
    mesh.putCachedAudio(audio);
    expect((await mesh.handleIncomingMessage('a', play, opts)).kind).toBe('play');
    expect((await mesh.handleIncomingMessage('a', play, opts)).kind).toBe('ignored');
    expect((await mesh.handleIncomingMessage('a', { ...play, playId: 'play2' }, opts)).kind).toBe('play');
    mesh.markPeerDisconnected('a');
    expect((await mesh.handleIncomingMessage('a', play, opts)).kind).toBe('play');
  });

  it('requests missing audio after a local read failure and accepts the reply', async () => {
    const { mesh, play, chunk, opts } = await sample();
    const result = await mesh.handleIncomingMessage('a', play, {
      ...opts, resolveLocalAudio: async () => { throw new Error('read error'); },
    });
    expect(result.kind).toBe('request-audio');
    expect((await mesh.handleIncomingMessage('a', chunk, opts)).kind).toBe('play');
  });

  it('requests a replacement for truncated local audio instead of caching it', async () => {
    const { mesh, audio, play, opts } = await sample();
    const result = await mesh.handleIncomingMessage('a', play, {
      ...opts, resolveLocalAudio: async () => ({ ...audio, bytes: audio.bytes.slice(1) }),
    });
    expect(result.kind).toBe('request-audio');
    expect(mesh.getCachedAudio(audio.hash)).toBeNull();
  });

  it('checks owner permissions again if they changed mid-load', async () => {
    const { mesh, play, audio, opts } = await sample();
    let allowed = true;
    const pending = mesh.handleIncomingMessage('a', play, {
      ...opts, canPeerPlay: () => allowed, resolveLocalAudio: async () => audio,
    });
    allowed = false;
    expect((await pending).kind).toBe('ignored');
  });

  it('drops delayed local audio after the playback window', async () => {
    const { mesh, play, audio, opts } = await sample();
    vi.useFakeTimers();
    const pending = mesh.handleIncomingMessage('a', play, { ...opts, resolveLocalAudio: async () => audio });
    vi.advanceTimersByTime(SOUNDBOARD_PLAY_WAIT_TTL_MS + 1);
    expect((await pending).kind).toBe('ignored');
  });
});

function clip(): SoundboardClipRecord {
  return {
    id: 'local1', hash: 'a'.repeat(64), name: 'new', emoji: '🎵', mime: 'audio/wav',
    sizeBytes: 2, durationMs: 1000, trimStartSec: 0, trimEndSec: 1, volume: 1, hotkey: '',
    favorite: false, peaks: [12], createdAt: 1, updatedAt: 2, bytes: new Uint8Array([4, 5]),
  };
}

describe('soundboard library persistence', () => {
  it('aborts a partial write if IndexedDB cannot enqueue the audio bytes', async () => {
    const record = clip();
    const abort = vi.fn();
    const saveMeta = vi.fn();
    const db = {
      transaction: () => ({
        objectStore: (name: string) => ({
          put: name === 'clips' ? saveMeta : () => { throw new Error('cannot clone'); },
        }),
        abort,
      }),
      close: vi.fn(),
    };
    vi.stubGlobal('indexedDB', { open: () => {
      const req = { result: db, onsuccess: () => {} };
      queueMicrotask(() => req.onsuccess());
      return req;
    } });
    const store = new SoundboardStore();
    await store.putClip(record);
    expect(saveMeta).toHaveBeenCalledOnce();
    expect(abort).toHaveBeenCalledOnce();
    expect(await store.getBlob(record.id)).toEqual(record.bytes);
    await store.close();
  });

  it('waits for the final write before closing IndexedDB', async () => {
    let finish!: () => void;
    const db = {
      transaction: () => {
        const tx = { objectStore: () => ({ put: vi.fn() }), oncomplete: () => {} };
        finish = () => tx.oncomplete();
        return tx;
      },
      close: vi.fn(),
    };
    vi.stubGlobal('indexedDB', { open: () => {
      const req = { result: db, onsuccess: () => {} };
      queueMicrotask(() => req.onsuccess());
      return req;
    } });
    const store = new SoundboardStore();
    const pending = store.putClip(clip());
    const closing = store.close();
    await Promise.resolve();
    await Promise.resolve();
    expect(db.close).not.toHaveBeenCalled();
    finish();
    await Promise.all([pending, closing]);
    expect(db.close).toHaveBeenCalledTimes(1);
  });

  it('does not resurrect a clip deleted while its memory write is pending', async () => {
    const store = new SoundboardStore();
    const record = clip();
    await Promise.all([store.putClip(record), store.deleteClip(record.id)]);
    expect(await store.listMeta()).toEqual([]);
    expect(await store.getBlob(record.id)).toBeNull();
  });

  it('keeps fallback bytes and metadata together after a quota failure, even after editing a favorite', async () => {
    const record = clip();
    const { bytes, ...meta } = record;
    const stale = { ...meta, name: 'old', hash: 'b'.repeat(64) };
    const store = new SoundboardStore();
    const put = vi.fn();
    const db = {
      transaction: (stores: string | string[], mode: string) => {
        const tx = {
          oncomplete: () => {},
          objectStore: () => ({
            put,
            getAll: () => {
              const req = { result: [stale], onsuccess: () => {} };
              queueMicrotask(() => req.onsuccess());
              return req;
            },
          }),
        };
        if (mode === 'readwrite' && stores.includes('blobs')) throw new Error('quota');
        if (mode === 'readwrite') queueMicrotask(() => tx.oncomplete());
        return tx;
      },
      close: vi.fn(),
    };
    vi.stubGlobal('indexedDB', { open: () => {
      const req = { result: db, onsuccess: () => {} };
      queueMicrotask(() => req.onsuccess());
      return req;
    } });
    await store.putClip(record);
    expect(await store.listMeta()).toEqual([meta]);
    const edit = { ...meta, favorite: true };
    await store.putMeta(edit);
    expect(put).not.toHaveBeenCalled();
    expect(await store.listMeta()).toEqual([edit]);
    expect(await store.getBlob(meta.id)).toEqual(bytes);
    await store.close();
  });

  it('closes a late IndexedDB connection after a blocked open chose memory storage', async () => {
    const req = { result: { close: vi.fn() }, onblocked: () => {}, onsuccess: () => {} };
    vi.stubGlobal('indexedDB', { open: () => req });
    const store = new SoundboardStore();
    const pending = store.listMeta();
    req.onblocked();
    expect(await pending).toEqual([]);
    await store.close();
    req.onsuccess();
    expect(req.result.close).toHaveBeenCalledTimes(1);
  });
});
