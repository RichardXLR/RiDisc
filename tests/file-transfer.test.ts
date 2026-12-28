import { describe, expect, it } from 'vitest';
import { FileTransferManager, MAX_FILE_SIZE, type FileTransferState, type RTCMesh } from '@ridisc/core';

class MockDataChannel {
  readyState: RTCDataChannelState = 'open';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  readonly sentPackets: ArrayBuffer[] = [];
  private listeners = new Map<string, Set<() => void>>();

  constructor(private readonly onDeliver: (pkt: ArrayBuffer) => void) {}

  send(data: ArrayBuffer): void {
    this.sentPackets.push(data);
    this.onDeliver(data);
  }

  addEventListener(type: string, fn: () => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: () => void): void {
    this.listeners.get(type)?.delete(fn);
  }
}

describe('FileTransferManager 4 GiB P2P binary engine', () => {
  it('enforces 4 GiB limit, keeps packets <= 64 KiB SCTP-safe, and prevents cross-channel EOF truncation', async () => {
    expect(MAX_FILE_SIZE).toBe(4 * 1024 * 1024 * 1024);

    // Prepare 180 KiB deterministic binary payload (spans 3 chunks)
    const size = 180 * 1024 + 37;
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) bytes[i] = (i * 31 + 7) & 0xff;
    const mockFile = new File([bytes], 'backup-grande.bin', { type: 'application/octet-stream' });

    const senderStates: FileTransferState[] = [];
    const receiverStates: FileTransferState[] = [];
    const receiverToasts: string[] = [];

    let senderMgr!: FileTransferManager;
    let receiverMgr!: FileTransferManager;

    // Hold back the final binary packet so file-eof arrives FIRST (simulates cross-channel SCTP race!)
    const heldPackets: ArrayBuffer[] = [];
    let holdLastPacket = true;

    const binaryDc = new MockDataChannel((pkt) => {
      // Every single packet must fit within 64 KiB (65,536 bytes)
      expect(pkt.byteLength).toBeLessThanOrEqual(65_536);
      if (holdLastPacket && binaryDc.sentPackets.length === 3) {
        heldPackets.push(pkt);
      } else {
        receiverMgr.handleBinaryChunk('peer_sender', pkt);
      }
    });

    const senderRtc = {
      peers: new Map([['peer_receiver', {}]]),
      ensureFileChannel: async () => binaryDc as unknown as RTCDataChannel,
      sendToPeerById: (_to: string, msg: Record<string, unknown>) => {
        receiverMgr.handleControlMessage('peer_sender', msg);
        return true;
      },
    } as unknown as RTCMesh;

    const receiverRtc = {
      peers: new Map([['peer_sender', {}]]),
      sendToPeerById: (_to: string, msg: Record<string, unknown>) => {
        senderMgr.handleControlMessage('peer_receiver', msg);
        return true;
      },
    } as unknown as RTCMesh;

    // Stub window / document minimally for Blob download trigger in Node test env
    const origWindow = globalThis.window;
    const origDoc = globalThis.document;
    let downloadedBlob: Blob | null = null;
    (globalThis as unknown as { window: Record<string, unknown> }).window = {};
    (globalThis as unknown as { document: Record<string, unknown> }).document = {
      createElement: () => ({
        href: '',
        download: '',
        click: () => {},
        remove: () => {},
      }),
      body: { appendChild: () => {} },
    };
    const origCreateObjUrl = URL.createObjectURL;
    const origRevokeObjUrl = URL.revokeObjectURL;
    URL.createObjectURL = (b: Blob | MediaSource) => {
      downloadedBlob = b as Blob;
      return 'blob:mock';
    };
    URL.revokeObjectURL = () => {};

    try {
      senderMgr = new FileTransferManager({
        localPeerId: 'peer_sender',
        getRtc: () => senderRtc,
        onUpdate: (_fid, st) => senderStates.push({ ...st }),
      });

      receiverMgr = new FileTransferManager({
        localPeerId: 'peer_receiver',
        getRtc: () => receiverRtc,
        onUpdate: (_fid, st) => receiverStates.push({ ...st }),
        onToast: (msg) => receiverToasts.push(msg),
      });

      // 1. Reject file > 4 GiB cleanly
      await receiverMgr.startDownload({
        id: 'f_too_big',
        name: 'enorme.iso',
        size: MAX_FILE_SIZE + 1,
        mime: 'application/octet-stream',
        ownerPeerId: 'peer_sender',
      });
      expect(receiverToasts.some((t) => t.includes('4 GB'))).toBe(true);

      // 2. Transfer real multi-chunk file with simulated EOF arriving BEFORE last binary chunk
      const meta = {
        id: 'f_ok_01',
        name: 'backup-grande.bin',
        size: mockFile.size,
        mime: mockFile.type,
        ownerPeerId: 'peer_sender',
      };
      senderMgr.registerLocalFile(meta.id, mockFile, meta);

      await receiverMgr.startDownload(meta);
      await new Promise((r) => setTimeout(r, 80));

      // Sender sent file-eof, but last binary chunk was held -> receiver MUST NOT have finalized/truncated yet!
      expect(heldPackets).toHaveLength(1);
      expect(downloadedBlob).toBeNull();
      expect(receiverStates.some((s) => s.status === 'done')).toBe(false);

      // Now deliver the trailing binary chunk -> receiver MUST finalize with 100% exact bytes!
      holdLastPacket = false;
      receiverMgr.handleBinaryChunk('peer_sender', heldPackets[0]!);
      await new Promise((r) => setTimeout(r, 40));

      expect(receiverStates.some((s) => s.status === 'done' && s.transferred === size)).toBe(true);
      expect(downloadedBlob).not.toBeNull();
      const resultBytes = new Uint8Array(await downloadedBlob!.arrayBuffer());
      expect(resultBytes.byteLength).toBe(size);
      expect(resultBytes[0]).toBe(bytes[0]);
      expect(resultBytes[size - 1]).toBe(bytes[size - 1]);
      expect(Buffer.compare(Buffer.from(resultBytes), Buffer.from(bytes))).toBe(0);

      senderMgr.destroy();
      receiverMgr.destroy();
    } finally {
      URL.createObjectURL = origCreateObjUrl;
      URL.revokeObjectURL = origRevokeObjUrl;
      (globalThis as unknown as { window: typeof origWindow }).window = origWindow;
      (globalThis as unknown as { document: typeof origDoc }).document = origDoc;
    }
  });
});
