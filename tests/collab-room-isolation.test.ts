import { describe, expect, it, vi } from 'vitest';
import {
  CollaborativeNotepadEngine,
  CollaborativeWhiteboardEngine,
  type WhiteboardStrokeElement,
} from '../packages/core/src/collab-workspace.js';
import { computeSoundHash, SoundboardP2PMesh } from '../packages/core/src/soundboard.js';

describe('notepad synchronization', () => {
  it('ignores a late operation already covered by a snapshot, including after a clear', () => {
    const source = new CollaborativeNotepadEngine();
    const receiver = new CollaborativeNotepadEngine();
    const first = source.applyLocalContent('first', 'a', 'A')!;
    const last = source.applyLocalContent('', 'a', 'A')!;
    receiver.mergeSnapshot(source.exportSnapshot());
    expect(receiver.applyRemoteDelta(first).applied).toBe(false);
    expect(receiver.applyRemoteDelta(last).applied).toBe(false);
    expect(receiver.getContent()).toBe('');
    expect(receiver.getRev()).toBe(2);
  });

  it('preserves the base until a valid operation or the winning concurrent snapshot arrives', () => {
    const a = new CollaborativeNotepadEngine();
    const b = new CollaborativeNotepadEngine();
    const first = a.applyLocalContent('aaa', 'a', 'A')!;
    expect(b.applyRemoteDelta({ ...first, afterHash: 'wrong' })).toEqual({ applied: false, needsResync: true });
    expect(b.getContent()).toBe('');
    expect(b.applyRemoteDelta(first).applied).toBe(true);
    const editA = a.applyLocalContent('aaa-long', 'a', 'A')!;
    const editB = b.applyLocalContent('b', 'b', 'B')!;
    expect(a.applyRemoteDelta(editB)).toEqual({ applied: false, needsResync: true });
    expect(a.getContent()).toBe('aaa-long');
    expect(b.applyRemoteDelta(editA).applied).toBe(false);
    a.mergeSnapshot(b.exportSnapshot());
    expect(a.getContent()).toBe('b');
    expect(b.applyRemoteDelta(a.applyLocalContent('bc', 'a', 'A')!).applied).toBe(true);
    expect(b.getContent()).toBe('bc');
  });

  it('does not allow an invalid snapshot to advance the local revision', () => {
    const a = new CollaborativeNotepadEngine();
    const snap = a.exportSnapshot();
    a.mergeSnapshot({ ...snap, rev: 200, content: 'damaged' });
    a.mergeSnapshot({ ...snap, rev: 1e25, titleRev: 1e25, title: 'bad' });
    expect(a.exportSnapshot()).toEqual(snap);
  });
});

describe('whiteboard reconciliation', () => {
  const stroke: WhiteboardStrokeElement = {
    id: 'line', kind: 'pen', authorPeerId: 'a', authorName: 'A', color: '#123456',
    width: 3, createdAt: 30, clearEpoch: 0, points: [1, 1, 2, 2],
  };
  const bg = { id: 'map', dataUrl: 'data:image/png;base64,AAAA', width: 90, height: 80, addedBy: 'a', ts: 100 };
  it('synchronizes erasures even when the board is empty and rejects delayed background data', () => {
    const a = new CollaborativeWhiteboardEngine();
    const b = new CollaborativeWhiteboardEngine();
    b.upsertElement(stroke);
    b.setBackground(bg);
    a.mergeSnapshot(b.exportSnapshot());
    a.deleteElement(stroke.id);
    for (let i = 0; i < 530; i++) a.deleteElement('deleted-' + i);
    a.setBackground(null, 200);
    expect(a.hasSyncState()).toBe(true);
    expect(a.setBackground(bg)).toBe(false);
    b.mergeSnapshot(a.exportSnapshot());
    expect(b.getElementCount()).toBe(0);
    expect(b.getBackground()).toBeNull();
    b.reset();
    expect(b.hasSyncState()).toBe(false);
  });
  it('does not shorten strokes or resurrect a background at the deletion timestamp', () => {
    const a = new CollaborativeWhiteboardEngine();
    a.upsertElement(stroke);
    a.upsertElement({ ...stroke, points: [1, 1] });
    expect(a.getElement(stroke.id)).toEqual(stroke);
    a.setBackground(null, bg.ts);
    expect(a.setBackground(bg)).toBe(false);
    expect(a.setBackground({ ...bg, ts: a.nextBackgroundTimestamp() })).toBe(true);
  });
});

async function soundFixture() {
  const mesh = new SoundboardP2PMesh();
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const hash = await computeSoundHash(bytes);
  const audio = { hash, bytes, sizeBytes: bytes.length, mime: 'audio/wav' };
  const play = { type: 'soundboard-play', hash, sizeBytes: bytes.length, mime: audio.mime, playId: 'sound1', voiceChannel: 'main' };
  const chunk = { ...mesh.buildAudioChunks(hash, audio.mime, bytes)[0]! };
  const options = { localVoiceChannel: 'main', onAudioCached: vi.fn() };
  return { mesh, hash, audio, play, chunk, options };
}

describe('soundboard session lifecycle', () => {
  it('drops audio and prevents an in-flight verification from restoring the previous session', async () => {
    const { mesh, chunk, options, hash } = await soundFixture();
    const verifying = mesh.handleIncomingMessage('a', chunk, options);
    mesh.resetSession();
    const next = mesh.handleIncomingMessage('a', chunk, options);
    expect((await verifying).kind).toBe('ignored');
    await next;
    expect(options.onAudioCached).toHaveBeenCalledTimes(1);
    expect(mesh.getCachedAudio(hash)).toBeTruthy();
    mesh.resetSession();
    expect(mesh.getCachedAudio(hash)).toBeNull();
  });

  it('honors a stop while a clip is downloading', async () => {
    const { mesh, play, chunk, options } = await soundFixture();
    expect((await mesh.handleIncomingMessage('a', play, options)).kind).toBe('request-audio');
    await mesh.handleIncomingMessage('a', { ...play, type: 'soundboard-stop' }, options);
    expect((await mesh.handleIncomingMessage('a', chunk, options)).kind).toBe('ignored');
  });

  it.each(['reset', 'disconnect', 'stop'])('cancels pending local lookups on %s', async (action) => {
    const { mesh, play, hash, audio, options } = await soundFixture();
    const pending = mesh.handleIncomingMessage('a', play, { ...options, resolveLocalAudio: async () => audio });
    if (action === 'reset') mesh.resetSession();
    else if (action === 'disconnect') mesh.markPeerDisconnected('a');
    else await mesh.handleIncomingMessage('a', { type: 'soundboard-stop', voiceChannel: 'main' }, options);
    expect((await pending).kind).toBe('ignored');
    expect(mesh.getCachedAudio(hash)).toBeNull();
  });
});
