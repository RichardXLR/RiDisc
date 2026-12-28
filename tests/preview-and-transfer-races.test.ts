import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileTransferManager, type RTCMesh } from '@ridisc/core';
import {
  createMediaLightboxController, type MediaLightboxControllerDeps,
} from '../packages/ui/src/controllers/media-lightbox-controller.js';

const file = { id: 'first', ownerPeerId: 'sender', size: 2, name: 'image.png', mime: 'image/png' };
const eof = { type: 'file-eof', fileId: file.id, transferNumId: 1, totalBytes: file.size };
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function packet(offset: number) {
  const buf = new ArrayBuffer(13);
  const view = new DataView(buf);
  view.setUint32(0, 1, true);
  view.setFloat64(4, offset, true);
  view.setUint8(12, offset + 1);
  return buf;
}

const transfers: FileTransferManager[] = [];
function transfer(extra: object = {}) {
  const rtc = {
    peers: new Map([['sender', {}]]), sendToPeerById: vi.fn(() => true), ...extra,
  } as unknown as RTCMesh;
  const onPreviewReady = vi.fn();
  const manager = new FileTransferManager({ localPeerId: 'local', getRtc: () => rtc, onPreviewReady });
  transfers.push(manager);
  return { manager, onPreviewReady };
}

afterEach(() => {
  for (const manager of transfers.splice(0)) manager.destroy();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Late packets, shared senders and disk cancellation', () => {
  it('queues background previews per sender and lets an explicit action use the fourth slot', async () => {
    const send = vi.fn(() => true);
    const { manager } = transfer({ sendToPeerById: send });
    for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) {
      await manager.startDownload({ ...file, id }, { mode: 'preview', silent: true, backgroundPreview: true });
    }
    expect(send).toHaveBeenCalledTimes(3);
    await manager.startDownload({ ...file, id: 'e' }, { mode: 'preview' });
    expect(send).toHaveBeenCalledTimes(4);
    expect(send).toHaveBeenLastCalledWith('sender', expect.objectContaining({ fileId: 'e' }));
    manager.cancelTransfer('d');
    manager.handleControlMessage('sender', { type: 'file-error', fileId: 'a', transferNumId: 1 });
    manager.handleControlMessage('sender', { type: 'file-error', fileId: 'c', transferNumId: 3 });
    await tick();
    expect(send).toHaveBeenCalledTimes(5);
    expect(send).toHaveBeenLastCalledWith('sender', expect.objectContaining({ fileId: 'f' }));
  });

  it('drops queued previews on room reset, even when a retry microtask is pending', async () => {
    const send = vi.fn(() => true);
    const { manager } = transfer({ sendToPeerById: send });
    for (const id of ['a', 'b', 'c', 'd']) {
      await manager.startDownload({ ...file, id }, { mode: 'preview', silent: true, backgroundPreview: true });
    }
    manager.handleControlMessage('sender', { type: 'file-error', fileId: 'a', transferNumId: 1 });
    manager.destroy();
    await tick();
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('removes a disk-backed preview exactly once on eviction', async () => {
    const removeEntry = vi.fn(async () => {});
    vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({ removeEntry }) } });
    const { manager } = transfer();
    const retained = manager as unknown as { previewOpfsNames: Map<string, string> };
    retained.previewOpfsNames.set('first', 'temporary-test-file');
    manager.releasePreview('first');
    manager.releasePreview('first');
    manager.destroy();
    await tick();
    expect(removeEntry).toHaveBeenCalledOnce();
    expect(removeEntry).toHaveBeenCalledWith('temporary-test-file');
  });

  it('allows trailing packets after an early EOF while the binary channel is progressing', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const { manager, onPreviewReady } = transfer();
    await manager.startDownload(file, { mode: 'preview' });
    manager.handleControlMessage('sender', eof);
    await vi.advanceTimersByTimeAsync(8_000);
    manager.handleBinaryChunk('sender', packet(0));
    await vi.advanceTimersByTimeAsync(8_000);
    manager.handleBinaryChunk('sender', packet(1));
    expect(manager.getTransferState(file.id)?.status).toBe('done');
    expect(onPreviewReady).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still fails after ten seconds without trailing data even with duplicate EOF messages', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const { manager } = transfer();
    await manager.startDownload(file, { mode: 'preview' });
    manager.handleControlMessage('sender', eof);
    await vi.advanceTimersByTimeAsync(8_000);
    manager.handleControlMessage('sender', eof);
    await vi.advanceTimersByTimeAsync(2_001);
    expect(manager.getTransferState(file.id)?.status).toBe('error');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('respects a matching remote cancellation while the last batch is still writing', async () => {
    const pending = deferred<void>();
    const writer = { write: vi.fn(() => pending.promise), close: vi.fn(), abort: vi.fn() };
    vi.stubGlobal('window', { showSaveFilePicker: async () => ({ createWritable: async () => writer }) });
    const { manager } = transfer();
    await manager.startDownload(file);
    manager.handleBinaryChunk('sender', packet(0));
    manager.handleBinaryChunk('sender', packet(1));
    manager.handleControlMessage('sender', eof);
    await tick();
    expect(writer.write).toHaveBeenCalledOnce();
    manager.handleControlMessage('sender', { ...eof, type: 'file-cancel', fileId: 'other' });
    expect(writer.abort).not.toHaveBeenCalled();
    manager.handleControlMessage('sender', { ...eof, type: 'file-cancel' });
    pending.resolve();
    await tick();
    expect(writer.abort).toHaveBeenCalledOnce();
    expect(writer.close).not.toHaveBeenCalled();
    expect(manager.getTransferState(file.id)?.status).toBe('cancelled');
  });

  it.each(['cancel', 'finish', 'disconnect'])('keeps the other upload cancellable on %s', async (action) => {
    const blocked = () => ({
      readyState: 'open', bufferedAmount: 10 * 1024 * 1024, send: vi.fn(),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    });
    const first = blocked();
    const second = blocked();
    if (action === 'finish') first.bufferedAmount = 0;
    const { manager } = transfer({ ensureFileChannel: async (peer: string) => peer === 'a' ? first : second });
    manager.registerLocalFile(file.id, new File(['xx'], file.name), file);
    const req = { type: 'file-req', fileId: file.id, transferNumId: 1 };
    manager.handleControlMessage('a', req);
    manager.handleControlMessage('b', req);
    await tick();
    expect(second.addEventListener).toHaveBeenCalled();
    if (action === 'cancel') manager.handleControlMessage('a', { ...req, type: 'file-cancel' });
    if (action === 'disconnect') manager.handlePeerDisconnected('a');
    if (action === 'finish') expect(first.send).toHaveBeenCalledOnce();
    expect(manager.getTransferState(file.id)).toMatchObject({ status: 'uploading', transferred: 0 });
    manager.cancelTransfer(file.id);
    expect(second.removeEventListener).toHaveBeenCalled();
    expect(manager.getTransferState(file.id)?.status).toBe('cancelled');
  });
});

function lightbox(native = false) {
  const state = { activeCommunityId: 'room', activeTextChannel: 'chat', activeDmPeerId: null, messages: new Map() };
  const stage = vi.fn(async () => {});
  const decode = vi.fn(async () => new ArrayBuffer(5));
  const bridge = native ? { platform: 'desktop', stageNativeMediaChunk: stage, decodeNativeImagePng: decode }
    : { platform: 'web' };
  const ft = { getLocalFile: () => null, startDownload: vi.fn(async () => {}), releasePreview: vi.fn() };
  const rtc = { peers: new Map([['sender', { dc: { readyState: 'open' } }]]) };
  const open = vi.fn();
  const elements: Record<string, unknown> = {};
  const els = new Proxy(elements, {
    get(target, key: string) {
      return target[key] ??= {
        classList: { add: vi.fn(), remove: vi.fn() }, paused: true, load: vi.fn(), pause: vi.fn(),
        removeAttribute: vi.fn(),
      };
    },
  });
  const deps = {
    bridge, state, els, modalFocusTrap: { open, close: vi.fn() }, isDestroyed: () => false,
    getFileTransfer: () => ft, getRtc: () => rtc, renderChatMessages: vi.fn(),
  };
  const ctrl = createMediaLightboxController(deps as unknown as MediaLightboxControllerDeps);
  return { ctrl, open, state, stage, decode, ft, els, rtc };
}

describe('Media preview intent and lifetime', () => {
  it('waits for an actual data channel even when ICE is already connected', () => {
    const { ctrl, rtc, ft } = lightbox();
    const peer = rtc.peers.get('sender')!;
    Object.assign(peer, { pc: { connectionState: 'connected' } });
    peer.dc.readyState = 'connecting';
    ctrl.requestMediaPreview(file, { silent: true });
    ctrl.flushPendingAutoMediaPreviews('sender');
    expect(ft.startDownload).not.toHaveBeenCalled();
    peer.dc.readyState = 'open';
    ctrl.flushPendingAutoMediaPreviews('sender');
    ctrl.flushPendingAutoMediaPreviews('sender');
    expect(ft.startDownload).toHaveBeenCalledOnce();
    expect(ft.startDownload).toHaveBeenCalledWith(file, expect.objectContaining({ backgroundPreview: true }));
  });
  it('keeps the newest selection when an earlier preview arrives last', () => {
    const { ctrl, open } = lightbox();
    ctrl.requestMediaPreview(file, { openOnReady: true });
    ctrl.requestMediaPreview({ ...file, id: 'second' }, { openOnReady: true });
    ctrl.handleFileTransferPreviewReady('second', new Blob(['xx']), file);
    ctrl.handleFileTransferPreviewReady('first', new Blob(['yy']), file);
    expect(open).toHaveBeenCalledOnce();
    expect(ctrl.mediaPreviewCache.size).toBe(2);
    ctrl.clearAllMediaPreviewUrls();
  });

  it.each(['close', 'switch', 'inline'])('does not reopen a stale preview after %s', (action) => {
    const { ctrl, open, state } = lightbox();
    ctrl.requestMediaPreview(file, { openOnReady: true });
    if (action === 'close') ctrl.closeLightbox();
    if (action === 'switch') state.activeTextChannel = 'games';
    if (action === 'inline') ctrl.openImageLightbox('blob:current');
    open.mockClear();
    ctrl.handleFileTransferPreviewReady(file.id, new Blob(['xx']), file);
    expect(open).not.toHaveBeenCalled();
    ctrl.clearAllMediaPreviewUrls();
  });

  it('does not revoke a visible item on eviction and releases backing files once removed', () => {
    const { ctrl, ft } = lightbox();
    const blob = new Blob(['xx']);
    const current = ctrl.registerMediaPreviewBlob(file.id, blob, file)!;
    ctrl.openImageLightbox(current.url, current.name, current.fileId);
    for (let i = 0; i < 16; ++i) ctrl.registerMediaPreviewBlob(String(i), blob, file);
    expect(ctrl.mediaPreviewCache.size).toBe(16);
    expect(ctrl.mediaPreviewCache.get(file.id)).toBe(current);
    expect(ft.releasePreview).toHaveBeenCalledWith('0');
    expect(ft.releasePreview).not.toHaveBeenCalledWith(file.id);
    ctrl.closeLightbox();
    ctrl.registerMediaPreviewBlob('next', blob, file);
    expect(ft.releasePreview).toHaveBeenCalledWith(file.id);
    ctrl.clearAllMediaPreviewUrls();
  });

  it('does not send a chunk to native storage after the room was cleared', async () => {
    const { ctrl, stage } = lightbox(true);
    const upload = ctrl.stageBlobViaNativeIpc('img', 'a.heic', 'image/heic', new Blob(['xx']));
    ctrl.clearAllMediaPreviewUrls();
    expect(await upload).toBe(false);
    expect(stage).not.toHaveBeenCalled();
  });

  it('shares the in-flight native conversion even after staging is complete', async () => {
    const { ctrl, decode, els } = lightbox(true);
    const pending = deferred<ArrayBuffer>();
    decode.mockReturnValueOnce(pending.promise);
    const entry = ctrl.registerMediaPreviewBlob(file.id, new Blob(['xx']), { name: 'a.heic', mime: 'image/heic' })!;
    await tick();
    expect(decode).toHaveBeenCalledOnce();
    ctrl.openImageLightbox(entry.url, entry.name, entry.fileId);
    await tick();
    expect(els.lightboxImg).not.toHaveProperty('src', entry.blobUrl);
    pending.resolve(new ArrayBuffer(5));
    await tick();
    expect(entry.nativeImageUrl).toBeTruthy();
    expect(els.lightboxImg).toHaveProperty('src', entry.nativeImageUrl);
    ctrl.clearAllMediaPreviewUrls();
  });
});
