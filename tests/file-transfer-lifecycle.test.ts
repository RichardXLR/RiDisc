import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileTransferManager, type FileTransferManagerOptions, type RTCMesh } from '@ridisc/core';

const MiB = 1024 * 1024;
const meta = {
  id: 'attachment',
  name: 'data.bin',
  ownerPeerId: 'sender',
  size: 3,
  mime: 'application/octet-stream',
};
const request = { type: 'file-req', fileId: meta.id, transferNumId: 1 };
const eof = { ...request, type: 'file-eof', totalBytes: meta.size };
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function packet(offset = 0, data = [1, 2, 3], id = 1): ArrayBuffer {
  const buf = new ArrayBuffer(12 + data.length);
  const header = new DataView(buf);
  header.setUint32(0, id, true);
  header.setFloat64(4, offset, true);
  new Uint8Array(buf, 12).set(data);
  return buf;
}

function channel(send: (data: ArrayBuffer) => void = vi.fn()) {
  return {
    readyState: 'open', bufferedAmount: 0, bufferedAmountLowThreshold: 0, send,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  };
}

const managers: FileTransferManager[] = [];
function manager(rtc: object, opts: Partial<FileTransferManagerOptions> = {}) {
  const ft = new FileTransferManager({
    localPeerId: 'local', getRtc: () => rtc as RTCMesh, ...opts,
  });
  managers.push(ft);
  return ft;
}

function receiver(write: (batch: Uint8Array) => Promise<void>, abort = vi.fn(async () => {})) {
  const writer = { write, close: vi.fn(async () => {}), abort };
  vi.stubGlobal('window', {
    showSaveFilePicker: async () => ({ createWritable: async () => writer }),
  });
  const sendToPeerById = vi.fn(() => true);
  const ft = manager({ peers: new Map([['sender', {}]]), sendToPeerById });
  return { ft, writer, sendToPeerById };
}

afterEach(() => {
  for (const ft of managers.splice(0)) ft.destroy();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('File transfer lifetimes and attachment scope', () => {
  it('keeps a complete payload while waiting for EOF on a still-open control channel', async () => {
    const onPreviewReady = vi.fn();
    const sendToPeerById = vi.fn(() => true);
    const ft = manager({ peers: new Map([['sender', {}]]), sendToPeerById }, { onPreviewReady });
    await ft.startDownload(meta, { mode: 'preview' });
    ft.handleBinaryChunk('sender', packet());
    ft.handleFileChannelClosed('sender');
    ft.handleControlMessage('sender', eof);
    expect(ft.getTransferState(meta.id)?.status).toBe('done');
    expect(onPreviewReady).toHaveBeenCalledOnce();
    expect(sendToPeerById).not.toHaveBeenCalledWith('sender', expect.objectContaining({ type: 'file-cancel' }));
  });

  it('cancels an incomplete binary stream immediately and allows a retry with the same peer', async () => {
    const sendToPeerById = vi.fn(() => true);
    const ft = manager({ peers: new Map([['sender', {}]]), sendToPeerById });
    await ft.startDownload(meta, { mode: 'preview' });
    ft.handleBinaryChunk('sender', packet(0, [1]));
    ft.handleFileChannelClosed('sender');
    expect(ft.getTransferState(meta.id)?.status).toBe('error');
    expect(sendToPeerById).toHaveBeenLastCalledWith('sender',
      expect.objectContaining({ type: 'file-cancel', transferNumId: 1 }));
    await ft.startDownload(meta, { mode: 'preview' });
    ft.handleBinaryChunk('sender', packet(0, [1, 2, 3], 2));
    ft.handleControlMessage('sender', { ...eof, transferNumId: 2 });
    expect(ft.getTransferState(meta.id)?.status).toBe('done');
  });

  it('does not cancel a save dialog or files waiting to be accepted on a replacement channel', async () => {
    const choice = deferred<unknown>();
    vi.stubGlobal('window', { showSaveFilePicker: () => choice.promise });
    const sendToPeerById = vi.fn(() => true);
    const ft = manager({ peers: new Map([['sender', {}]]), sendToPeerById });
    const save = ft.startDownload(meta);
    ft.handleFileChannelClosed('sender');
    choice.resolve({ createWritable: async () => ({ abort: vi.fn() }) });
    await save;
    expect(sendToPeerById).toHaveBeenCalledWith('sender', expect.objectContaining({ type: 'file-req' }));
  });

  it('scopes private attachments to their recipient and revokes pending uploads on deletion', async () => {
    const dc = channel();
    const ready = deferred<typeof dc>();
    const ensureFileChannel = vi.fn(() => ready.promise);
    const sendToPeerById = vi.fn(() => true);
    const ft = manager({ ensureFileChannel, sendToPeerById });
    ft.registerLocalFile(meta.id, new File(['abc'], meta.name), meta, 'recipient');
    ft.handleControlMessage('other', request);
    expect(ensureFileChannel).not.toHaveBeenCalled();
    expect(sendToPeerById).toHaveBeenCalledWith('other', expect.objectContaining({ type: 'file-error' }));

    ft.handleControlMessage('recipient', request);
    expect(ensureFileChannel).toHaveBeenCalledTimes(1);
    ft.unregisterLocalFile(meta.id);
    ready.resolve(dc);
    await tick();
    expect(dc.send).not.toHaveBeenCalled();
    expect(ft.hasLocalFile(meta.id)).toBe(false);
    ft.handleControlMessage('recipient', request);
    expect(sendToPeerById).toHaveBeenLastCalledWith('recipient', expect.objectContaining({ type: 'file-error' }));
  });

  it('cancels only the requested direction when both peers use transfer number one', async () => {
    const ready = deferred<ReturnType<typeof channel>>();
    const dc = channel();
    const onPreviewReady = vi.fn();
    const ft = manager({
      peers: new Map([['sender', {}]]),
      ensureFileChannel: () => ready.promise,
      sendToPeerById: () => true,
    }, { onPreviewReady });
    ft.registerLocalFile('mine', new File(['abc'], meta.name), { ...meta, id: 'mine' });
    await ft.startDownload(meta, { mode: 'preview' });
    ft.handleControlMessage('sender', { ...request, fileId: 'mine' });
    ft.handleControlMessage('sender', { type: 'file-cancel', fileId: 'mine', transferNumId: 1 });
    ft.handleControlMessage('sender', { type: 'file-error', fileId: 'mine', transferNumId: 1 });
    ready.resolve(dc);
    await tick();
    expect(dc.send).not.toHaveBeenCalled();
    expect(ft.getTransferState('mine')?.status).toBe('cancelled');
    ft.handleBinaryChunk('sender', packet());
    ft.handleControlMessage('sender', eof);
    expect(ft.getTransferState(meta.id)?.status).toBe('done');
    expect(onPreviewReady).toHaveBeenCalledOnce();
  });

  it('does not resume a cancelled save picker or unlock a retry prematurely', async () => {
    const first = deferred<unknown>();
    const next = deferred<unknown>();
    const picker = vi.fn().mockReturnValueOnce(first.promise).mockReturnValue(next.promise);
    vi.stubGlobal('window', { showSaveFilePicker: picker });
    const sendToPeerById = vi.fn(() => true);
    const ft = manager({ peers: new Map([['sender', {}]]), sendToPeerById });
    const old = ft.startDownload(meta);
    ft.cancelTransfer(meta.id);
    const retry = ft.startDownload(meta);
    const createWritable = vi.fn(async () => ({ abort: vi.fn() }));
    first.resolve({ createWritable });
    await old;
    expect(createWritable).not.toHaveBeenCalled();
    await ft.startDownload(meta);
    expect(picker).toHaveBeenCalledTimes(2);
    next.resolve({ createWritable });
    await retry;
    expect(sendToPeerById).toHaveBeenCalledTimes(1);
  });

  it('aborts a write still pending after EOF and never publishes done after room reset', async () => {
    const pending = deferred<void>();
    const { ft, writer } = receiver(vi.fn(() => pending.promise));
    await ft.startDownload(meta);
    ft.handleBinaryChunk('sender', packet());
    ft.handleControlMessage('sender', eof);
    await tick();
    expect(writer.write).toHaveBeenCalledOnce();
    ft.destroy();
    pending.resolve();
    await tick();
    expect(writer.abort).toHaveBeenCalledOnce();
    expect(writer.close).not.toHaveBeenCalled();
    expect(ft.getTransferState(meta.id)).toBeNull();
  });

  it('stops a sender on local failure and preserves a retry across slow disk cleanup', async () => {
    const pending = deferred<void>();
    const { ft, sendToPeerById } = receiver(async () => {}, vi.fn(() => pending.promise));
    await ft.startDownload(meta);
    ft.handleBinaryChunk('sender', packet(1));
    expect(ft.getTransferState(meta.id)?.status).toBe('error');
    expect(sendToPeerById).toHaveBeenCalledWith('sender', { ...request, type: 'file-cancel' });
    await ft.startDownload(meta);
    pending.resolve();
    await tick();
    expect(ft.getTransferState(meta.id)?.status).toBe('connecting');
    expect(ft.getTransferState(meta.id)?.error).toBeUndefined();
  });

  it('clears the SCTP drain timeout and both channel listeners on cancellation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const dc = channel();
    dc.bufferedAmount = 10 * MiB;
    const ft = manager({ ensureFileChannel: async () => dc, sendToPeerById: () => true });
    ft.registerLocalFile(meta.id, new File(['abc'], meta.name), meta);
    ft.handleControlMessage('receiver', request);
    await vi.advanceTimersByTimeAsync(0);
    expect(dc.addEventListener).toHaveBeenCalledTimes(2);
    ft.cancelTransfer(meta.id);
    expect(dc.removeEventListener).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(dc.send).not.toHaveBeenCalled();
  });

  it('respects very small negotiated packets and never reports success when EOF fails', async () => {
    const payload = new Uint8Array(2000);
    const sizes: number[] = [];
    const dc = channel((p) => sizes.push(p.byteLength));
    const ft = manager({
      ensureFileChannel: async () => dc,
      sendToPeerById: (_: string, msg: { type: string }) => msg.type !== 'file-eof',
    }, { getMaxMessageSize: () => 512 });
    ft.registerLocalFile(meta.id, new File([payload], meta.name), { ...meta, size: payload.length });
    ft.handleControlMessage('receiver', request);
    await tick();
    expect(Math.max(...sizes)).toBeLessThanOrEqual(512);
    expect(sizes.reduce((n, size) => n + size - 12, 0)).toBe(payload.length);
    expect(ft.getTransferState(meta.id)?.status).toBe('error');
  });
});

describe('Disk backpressure and browser fallback', () => {
  it.each([true, false])('delivers a 20 MiB file with write acks negotiated = %s', async (modern) => {
    const size = 20 * MiB + 17;
    let sent = 0;
    let written = 0;
    let maxInFlight = 0;
    let acks = 0;
    const disk = deferred<void>();
    const commit = deferred<void>();
    const writer = {
      async write(batch: Uint8Array) {
        await disk.promise;
        written += batch.byteLength;
      },
      close: vi.fn(() => commit.promise),
      abort: vi.fn(async () => {}),
    };
    vi.stubGlobal('window', { showSaveFilePicker: async () => ({ createWritable: async () => writer }) });

    const rx = manager({
      peers: new Map([['sender', {}]]),
      sendToPeerById: (_: string, msg: Record<string, unknown>) => {
        if (!modern) delete msg.writeWindow; // A legacy peer ignores this optional field.
        if (msg.type === 'file-written') acks++;
        return tx.handleControlMessage('receiver', msg);
      },
    });
    const dc = channel((buf) => {
      sent += buf.byteLength - 12;
      maxInFlight = Math.max(maxInFlight, sent - written);
      rx.handleBinaryChunk('sender', buf);
    });
    const tx = manager({
      ensureFileChannel: async () => dc,
      sendToPeerById: (_: string, msg: Record<string, unknown>) => rx.handleControlMessage('sender', msg),
    });
    const file = {
      name: meta.name, type: meta.mime, size,
      slice: (start: number, end: number) => ({ arrayBuffer: async () => new ArrayBuffer(end - start) }),
    } as unknown as File;
    tx.registerLocalFile(meta.id, file, { ...meta, size });

    await rx.startDownload({ ...meta, size });
    await tick();
    expect(sent).toBe(modern ? 16 * MiB : size);
    expect(written).toBe(0);
    if (modern) {
      // Neither another file's acknowledgement nor an impossible offset can grant credit.
      const ack = { ...request, type: 'file-written', writtenBytes: size };
      tx.handleControlMessage('receiver', ack);
      tx.handleControlMessage('receiver', { ...ack, fileId: 'other', writtenBytes: sent });
      await tick();
      expect(sent).toBe(16 * MiB);
    }

    disk.resolve();
    await tick();
    expect(maxInFlight).toBe(modern ? 16 * MiB : size);
    expect(acks > 0).toBe(modern);
    expect(written).toBe(size);
    expect(writer.close).toHaveBeenCalledOnce();
    expect(tx.getTransferState(meta.id)?.status).toBe(modern ? 'uploading' : 'done');
    commit.resolve();
    await tick();
    expect(rx.getTransferState(meta.id)?.status).toBe('done');
    expect(tx.getTransferState(meta.id)?.status).toBe('done');
  });

  it('keeps exact bytes across many tiny packets in Blob mode', async () => {
    const onPreviewReady = vi.fn();
    const ft = manager({
      peers: new Map([['sender', {}]]), sendToPeerById: () => true,
    }, { onPreviewReady });
    const data = Uint8Array.from({ length: 1077 }, (_, i) => i % 251);
    await ft.startDownload({ ...meta, size: data.length }, { mode: 'preview' });
    for (const [offset, byte] of data.entries()) ft.handleBinaryChunk('sender', packet(offset, [byte]));
    ft.handleControlMessage('sender', { ...eof, totalBytes: data.length });
    const blob = onPreviewReady.mock.calls[0]![1] as Blob;
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(data);
  });
});
