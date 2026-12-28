import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileTransferManager, type FileTransferManagerOptions, type FileTransferState, type RTCMesh } from '@ridisc/core';
import { createChatFilesController, type ChatFilesControllerDeps } from '../packages/ui/src/controllers/chat-files-controller.js';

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
    readyState: 'open' as RTCDataChannelState,
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    send,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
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

function stubDownloadDom() {
  const downloads: Blob[] = [];
  vi.stubGlobal('window', {});
  vi.stubGlobal('document', {
    createElement: () => ({ href: '', download: '', click: () => {}, remove: () => {} }),
    body: { appendChild: () => {} },
  });
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
    downloads.push(blob as Blob);
    return 'blob:grok-transfer';
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  return downloads;
}

afterEach(() => {
  for (const ft of managers.splice(0)) ft.destroy();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Grok P2P transfer: empty files, packets, progress', () => {
  it('completes an empty file using EOF only and reports 100% progress', async () => {
    const onPreviewReady = vi.fn();
    const states: FileTransferState[] = [];
    const ft = manager({
      peers: new Map([['sender', {}]]), sendToPeerById: () => true,
    }, { onPreviewReady, onUpdate: (_id, st) => states.push({ ...st }) });

    await ft.startDownload({ ...meta, size: 0, name: 'vazio.txt' }, { mode: 'preview' });
    ft.handleControlMessage('sender', { type: 'file-accept', fileId: meta.id, transferNumId: 1, size: 0 });
    ft.handleControlMessage('sender', { type: 'file-eof', fileId: meta.id, transferNumId: 1, totalBytes: 0 });
    await tick();

    expect(ft.getTransferState(meta.id)).toMatchObject({
      status: 'done', transferred: 0, total: 0, progress: 100,
    });
    expect(onPreviewReady).toHaveBeenCalledOnce();
    const blob = onPreviewReady.mock.calls[0]![1] as Blob;
    expect(blob.size).toBe(0);
    expect(states.some((st) => st.status === 'done' && st.progress === 100)).toBe(true);
  });

  it('uploads an empty local file without sending a binary chunk', async () => {
    const dc = channel();
    const sent: Record<string, unknown>[] = [];
    const ft = manager({
      ensureFileChannel: async () => dc,
      sendToPeerById: (_: string, msg: Record<string, unknown>) => {
        sent.push(msg);
        return true;
      },
    });
    ft.registerLocalFile(meta.id, new File([], meta.name), { ...meta, size: 0 });
    ft.handleControlMessage('receiver', request);
    await tick();
    expect(dc.send).not.toHaveBeenCalled();
    expect(sent.some((msg) => msg.type === 'file-eof' && msg.totalBytes === 0)).toBe(true);
    expect(ft.getTransferState(meta.id)).toMatchObject({ status: 'done', transferred: 0, progress: 100 });
  });

  it('ignores an exact duplicate packet instead of aborting the download', async () => {
    const onPreviewReady = vi.fn();
    const ft = manager({
      peers: new Map([['sender', {}]]), sendToPeerById: () => true,
    }, { onPreviewReady });
    await ft.startDownload(meta, { mode: 'preview' });
    ft.handleBinaryChunk('sender', packet());
    ft.handleBinaryChunk('sender', packet());
    ft.handleControlMessage('sender', eof);
    await tick();
    expect(ft.getTransferState(meta.id)?.status).toBe('done');
    expect(onPreviewReady).toHaveBeenCalledOnce();
    const blob = onPreviewReady.mock.calls[0]![1] as Blob;
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(Uint8Array.from([1, 2, 3]));
  });

  it('fails closed on a future out-of-order offset without applying the gap packet', async () => {
    const onPreviewReady = vi.fn();
    const ft = manager({
      peers: new Map([['sender', {}]]), sendToPeerById: () => true,
    }, { onPreviewReady });
    await ft.startDownload(meta, { mode: 'preview' });
    ft.handleBinaryChunk('sender', packet(1, [2, 3]));
    expect(ft.getTransferState(meta.id)?.status).toBe('error');
    expect(ft.getTransferState(meta.id)?.transferred ?? 0).toBe(0);
    ft.handleBinaryChunk('sender', packet());
    ft.handleControlMessage('sender', eof);
    await tick();
    expect(onPreviewReady).not.toHaveBeenCalled();
  });

  it('never reports download progress above the declared size', async () => {
    const states: FileTransferState[] = [];
    const ft = manager({
      peers: new Map([['sender', {}]]), sendToPeerById: () => true,
    }, { onUpdate: (_id, st) => states.push({ ...st }), onPreviewReady: vi.fn() });
    await ft.startDownload(meta, { mode: 'preview' });
    ft.handleBinaryChunk('sender', packet(0, [1]));
    ft.handleBinaryChunk('sender', packet(1, [2, 3]));
    ft.handleControlMessage('sender', eof);
    await tick();
    for (const st of states) {
      expect(st.progress).toBeGreaterThanOrEqual(0);
      expect(st.progress).toBeLessThanOrEqual(100);
      expect(st.transferred).toBeLessThanOrEqual(meta.size);
    }
    expect(ft.getTransferState(meta.id)).toMatchObject({ status: 'done', transferred: 3, progress: 100 });
  });
});

describe('Grok P2P transfer: cancel during read and send', () => {
  it('stops sending after cancel while a slow slice read is in flight', async () => {
    const read = deferred<ArrayBuffer>();
    const packets: ArrayBuffer[] = [];
    const dc = channel((buf) => packets.push(buf));
    const file = {
      name: meta.name,
      type: meta.mime,
      size: 8,
      slice: () => ({ arrayBuffer: () => read.promise }),
    } as unknown as File;
    const ft = manager({ ensureFileChannel: async () => dc, sendToPeerById: () => true });
    ft.registerLocalFile(meta.id, file, { ...meta, size: 8 });
    ft.handleControlMessage('receiver', request);
    await tick();
    ft.cancelTransfer(meta.id);
    read.resolve(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer);
    await tick();
    expect(packets).toHaveLength(0);
    expect(ft.getTransferState(meta.id)?.status).toBe('cancelled');
  });

  it('aborts a pending stream read on cancel and does not emit extra packets afterwards', async () => {
    const first = deferred<ReadableStreamReadResult<Uint8Array>>();
    const cancelled = vi.fn(async () => {
      first.resolve({ done: true, value: undefined });
    });
    const packets: ArrayBuffer[] = [];
    const dc = channel((buf) => packets.push(buf));
    const size = 4 * 1024 * 1024 + 16;
    const file = {
      name: meta.name,
      type: meta.mime,
      size,
      stream: () => ({
        getReader: () => ({
          read: () => first.promise,
          cancel: cancelled,
          releaseLock: vi.fn(),
        }),
      }),
      slice: () => ({ arrayBuffer: async () => new ArrayBuffer(size) }),
    } as unknown as File;
    const ft = manager({ ensureFileChannel: async () => dc, sendToPeerById: () => true });
    ft.registerLocalFile(meta.id, file, { ...meta, size });
    ft.handleControlMessage('receiver', request);
    await tick();
    ft.cancelTransfer(meta.id);
    await tick();
    expect(cancelled).toHaveBeenCalled();
    first.resolve({ done: false, value: new Uint8Array(64) });
    await tick();
    expect(packets).toHaveLength(0);
    expect(ft.getTransferState(meta.id)?.status).toBe('cancelled');
  });
});

describe('Grok P2P transfer: disconnect, reconnect and room teardown', () => {
  it('fails an in-flight download on disconnect and allows a retry after the peer returns', async () => {
    const peers = new Map<string, object>([['sender', {}]]);
    const sendToPeerById = vi.fn(() => true);
    const onPreviewReady = vi.fn();
    const ft = manager({ peers, sendToPeerById }, { onPreviewReady });
    await ft.startDownload(meta, { mode: 'preview' });
    ft.handleBinaryChunk('sender', packet(0, [1]));
    ft.handlePeerDisconnected('sender');
    peers.delete('sender');
    expect(ft.getTransferState(meta.id)?.status).toBe('error');

    peers.set('sender', {});
    await ft.startDownload(meta, { mode: 'preview' });
    expect(ft.getTransferState(meta.id)?.status).toBe('connecting');
    const retryId = (sendToPeerById.mock.calls.at(-1)?.[1] as { transferNumId: number }).transferNumId;
    ft.handleBinaryChunk('sender', packet(0, [1, 2, 3], retryId));
    ft.handleControlMessage('sender', { type: 'file-eof', fileId: meta.id, transferNumId: retryId, totalBytes: 3 });
    await tick();
    expect(ft.getTransferState(meta.id)?.status).toBe('done');
    expect(onPreviewReady).toHaveBeenCalledOnce();
  });

  it('clears connect, eof and stall timers when leaving the room', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const ft = manager({ peers: new Map([['sender', {}]]), sendToPeerById: () => true });
    await ft.startDownload(meta, { mode: 'preview' });
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    ft.handleControlMessage('sender', { type: 'file-eof', fileId: meta.id, transferNumId: 1, totalBytes: 3 });
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    ft.destroy();
    expect(vi.getTimerCount()).toBe(0);
    expect(ft.getTransferState(meta.id)).toBeNull();
  });

  it('revokes completed download object URLs when the room is destroyed', async () => {
    stubDownloadDom();
    const ft = manager({ peers: new Map([['sender', {}]]), sendToPeerById: () => true });
    await ft.startDownload(meta);
    ft.handleBinaryChunk('sender', packet());
    ft.handleControlMessage('sender', eof);
    await tick();
    expect(URL.createObjectURL).toHaveBeenCalled();
    ft.destroy();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:grok-transfer');
  });

  it('does not keep inbound staging buffers after cancel', async () => {
    const ft = manager({ peers: new Map([['sender', {}]]), sendToPeerById: () => true });
    await ft.startDownload(meta, { mode: 'preview' });
    ft.handleBinaryChunk('sender', packet(0, [1]));
    ft.cancelTransfer(meta.id);
    const inbound = (ft as unknown as { inbound: Map<string, { blobChunks: unknown; stagingBufs: unknown }> }).inbound;
    expect(inbound.size).toBe(0);
    expect(ft.getTransferState(meta.id)?.status).toBe('cancelled');
  });
});

describe('Grok chat files controller', () => {
  function setup(fileTransfer: Partial<FileTransferManager> = {}) {
    vi.stubGlobal('window', { innerWidth: 1440 });
    vi.stubGlobal('document', { createElement: () => ({ content: {} }) });
    const toast = vi.fn();
    const registerLocalFile = vi.fn();
    const unregisterLocalFile = vi.fn();
    const hasLocalFile = vi.fn(() => false);
    const state = {
      messages: new Map(), deletedMsgIds: new Set<string>(),
      activeTextChannel: 'geral', activeCommunityId: 'room-1', activeDmPeerId: null as string | null,
      peerId: 'alice', joined: true, sideChatOpen: true, chatWindowSize: 80,
      activeAudioPlayer: { msgId: null }, peers: new Map(), unreadCounts: new Map(),
      dmPeerProfiles: new Map(), typingPeers: new Map(), exhaustedOlderChannels: new Set(),
      profile: { name: 'Alice', color: '#5865f2', avatar: null }, replyTo: null,
      pendingFile: null as File | null, pendingImage: null as string | null,
    };
    const element = () => Object.assign(new EventTarget(), {
      value: '', textContent: '', innerHTML: '', scrollHeight: 32, scrollTop: 0, clientHeight: 300,
      children: [], style: {}, classList: { add: vi.fn(), remove: vi.fn(), contains: vi.fn(() => true) },
      appendChild: vi.fn(), replaceChildren: vi.fn(), setAttribute: vi.fn(), removeAttribute: vi.fn(),
      focus: vi.fn(), select: vi.fn(),
    });
    const els = {
      chatInput: element(), chatMessages: Object.assign(element(), { querySelector: () => null, childElementCount: 0 }),
      typingBar: element(), chatFileInput: element(),
      filePreviewBar: element(), filePreviewExt: element(), filePreviewName: element(), filePreviewSize: element(),
      imagePreviewBar: element(), imagePreviewThumb: element(),
      replyBanner: element(), replyAuthor: element(), replySnippet: element(), chatStage: element(),
    };
    const deps = {
      state, els, toast,
      bridge: {
        sendChatMessage: vi.fn(async (msg: { id: string }) => ({ ...msg, signatureHex: 'ab'.repeat(64) })),
        sendTyping: vi.fn(async () => {}),
        sendNativeNotification: vi.fn(async () => {}),
      },
      audio: { play: vi.fn() },
      isDestroyed: () => false,
      getRtc: () => ({
        peers: new Map([['bob', { dc: { readyState: 'open' } }]]),
        getSafeDataChannelChunkSize: () => 12000,
        broadcastDataWithBackpressure: vi.fn(async () => {}),
      }),
      getFileTransfer: () => ({
        registerLocalFile, unregisterLocalFile, hasLocalFile, getTransferState: () => null, ...fileTransfer,
      }),
      getActiveChatChannelId: () => state.activeTextChannel,
      getActiveCommunityTextChannels: () => [],
      isCachedValidMessageImage: () => false,
      focusChatInputIfDesktop: vi.fn(),
      closeMobileDrawers: vi.fn(),
      treatVideosAsDownloadFiles: false,
      mediaPreviewCache: new Map(),
      classifyPlatformChatMediaKind: () => 'file',
      hasNativeDesktopMediaIpc: () => false,
      toSafeNativeMediaId: (id: string) => id,
      stageBlobViaNativeIpc: vi.fn(async () => false),
      getNativeMediaServerInfoOnce: vi.fn(async () => null),
      buildNativeMediaUploadUrl: () => '',
      registerMediaPreviewBlob: vi.fn(() => null),
      findChatFileMetaById: () => null,
      requestMediaPreview: vi.fn(),
      deleteCachedAudioBuffer: vi.fn(),
      stopActiveAudioPlayback: vi.fn(),
      getAudioCardPlaybackSnapshot: () => ({}),
      renderHeaderAndLayout: vi.fn(), renderChatHeader: vi.fn(), renderChannels: vi.fn(),
      renderControls: vi.fn(), renderMembers: vi.fn(),
    } as unknown as ChatFilesControllerDeps;
    return { ctrl: createChatFilesController(deps), deps, toast, registerLocalFile, unregisterLocalFile, state };
  }

  it('accepts a zero-byte file so empty attachments can still be sent over P2P', async () => {
    const { ctrl, toast, state } = setup();
    await ctrl.handleFileSelected(new File([], 'vazio.txt'));
    expect(toast).not.toHaveBeenCalledWith('O arquivo selecionado está vazio.', 'warn');
    expect(state.pendingFile).toBeInstanceOf(File);
    expect(state.pendingFile?.size).toBe(0);
  });

  it('unregisters local attachments when the chat session is reset', async () => {
    const { ctrl, registerLocalFile, unregisterLocalFile, state } = setup();
    state.pendingFile = new File(['abc'], 'nota.txt');
    await ctrl.sendChatMessage();
    expect(registerLocalFile).toHaveBeenCalledOnce();
    const fileId = registerLocalFile.mock.calls[0]![0] as string;
    ctrl.resetChatListPatcher();
    expect(unregisterLocalFile).toHaveBeenCalledWith(fileId);
  });
});
