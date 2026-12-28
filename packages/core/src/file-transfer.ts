// Ultra-Fast P2P Binary File Transfer Engine (up to 4 GiB, zero dependencies, TypeScript strict)
// - Dedicated WebRTC binary DataChannel ('litecord-file') -> zero interference with voice/chat
// - 64 KB raw binary packets (12-byte header: Uint32 transferNumId + Float64 offset), 0% Base64 overhead
// - 4 MB sequential disk reads + 8 MB SCTP in-flight pipeline with bufferedAmountLowThreshold
// - Stream to File System Access or OPFS when available, otherwise batch into immutable Blobs.

import type { RTCMesh } from './rtc.js';
import { MAX_FILE_SIZE, inferMediaMimeFromFilename } from './utils.js';

const HEADER_SIZE = 12;
const CHUNK_SIZE = 64 * 1024 - HEADER_SIZE; // Exact 64 KiB SCTP-safe packet (dynamically clamped to <= 16 KiB when getMaxMessageSize reports lower)
const IDLE_READ_BLOCK_SIZE = 4 * 1024 * 1024;
const IDLE_HIGH_WATER = 8 * 1024 * 1024;
const IDLE_LOW_WATER = 2 * 1024 * 1024;
const MEDIA_READ_BLOCK_SIZE = 512 * 1024;
const MEDIA_HIGH_WATER = 256 * 1024;
const MEDIA_LOW_WATER = 64 * 1024;
const MEDIA_QUEUE_YIELD_THRESHOLD_MS = 14;
const MEDIA_QUEUE_YIELD_MS = 8;
const WRITE_BATCH_SIZE = 2 * 1024 * 1024;
// Optional, cumulative write acknowledgements keep fast connections from
// queuing the entire file in memory while the destination disk is busy.
const WRITE_WINDOW_BYTES = 8 * WRITE_BATCH_SIZE;
const MAX_QUEUED_WRITE_BYTES = 2 * WRITE_WINDOW_BYTES;
const PROGRESS_EMIT_INTERVAL_MS = 150;
const INBOUND_STALL_TIMEOUT_MS = 30_000;
const EOF_IDLE_TIMEOUT_MS = 10_000;
const STALL_SWEEP_INTERVAL_MS = 5_000;
const MAX_OUTBOUND_PER_PEER = 4;
const MAX_OUTBOUND_TOTAL = 16;
const MAX_AUTO_PREVIEWS = 6;
const MAX_PENDING_PREVIEWS = 32;
const MAX_STATE_HISTORY = 128;

const ACTIVE_DANGEROUS_MIMES = new Set([
  'text/html',
  'image/svg+xml',
  'application/xhtml+xml',
  'text/javascript',
  'application/javascript',
  'application/x-javascript',
  'text/xml',
  'application/xml',
  'text/xsl',
]);

function isValidTransferNumId(val: unknown): val is number {
  return typeof val === 'number' && Number.isInteger(val) && val > 0 && val <= 0xffffffff;
}

function sanitizeDownloadFilename(raw?: string | null): string {
  if (typeof raw !== 'string') return 'arquivo';
  const cleaned = raw
    // Strip path separators, ASCII controls, and Unicode BiDi override/isolate controls
    .replace(/[/\\]+/g, '_')
    .replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 200);
  return cleaned || 'arquivo';
}

function sanitizeDownloadMime(raw?: string | null): string {
  if (typeof raw !== 'string') return 'application/octet-stream';
  const base = raw.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!base || ACTIVE_DANGEROUS_MIMES.has(base)) {
    return 'application/octet-stream';
  }
  return base;
}

export interface TransferFileMeta {
  id: string;
  name: string;
  size: number;
  mime: string;
  ownerPeerId: string;
}

export type TransferStatus =
  | 'connecting'
  | 'downloading'
  | 'uploading'
  | 'done'
  | 'cancelled'
  | 'error';

export interface FileTransferState {
  fileId: string;
  direction?: 'download' | 'upload';
  status: TransferStatus;
  progress: number;
  transferred: number;
  total: number;
  speed: number;
  eta: number;
  transferKey?: string;
  error?: string;
}

export type FileTransferMode = 'save' | 'preview';

export interface StartDownloadOptions {
  mode?: FileTransferMode;
  silent?: boolean;
  /** Chat thumbnails may wait behind manual saves and watch-party playback. */
  backgroundPreview?: boolean;
}

export interface FileTransferManagerOptions {
  localPeerId: string;
  getRtc: () => RTCMesh | null;
  getMaxMessageSize?: (peerId: string) => number;
  onUpdate?: (fileId: string, state: FileTransferState) => void;
  onPreviewReady?: (fileId: string, blob: Blob, meta: TransferFileMeta) => void;
  onToast?: (message: string, variant?: 'info' | 'ok' | 'warn' | 'err', duration?: number) => void;
}

interface WritableStreamLike {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}

interface FileHandleLike {
  createWritable(): Promise<WritableStreamLike>;
  getFile(): Promise<File>;
}

interface WindowWithFilePicker extends Window {
  showSaveFilePicker?: (opts: { suggestedName: string }) => Promise<FileHandleLike>;
}

interface OutboundJob {
  key: string;
  fileId: string;
  peerId: string;
  transferNumId: number;
  file: File;
  sentBytes: number;
  accepted: boolean;
  writeWindow: boolean;
  writtenBytes: number;
  onWriteAck?: () => void;
  onWriteKeepalive?: () => void;
  onCancelWait?: () => void;
  reader: ReadableStreamDefaultReader<Uint8Array> | null;
  startedAt: number;
  lastEmitAt: number;
  lastEmittedTenths: number;
  lastSampleAt: number;
  lastSampleBytes: number;
  emaSpeed: number;
  cancelled: boolean;
}

interface InboundJob {
  key: string;
  fileId: string;
  peerId: string;
  transferNumId: number;
  name: string;
  size: number;
  declaredSize: number;
  mime: string;
  mode: FileTransferMode;
  silent: boolean;
  writerMode: 'fs' | 'opfs' | 'blob';
  fsWritable: WritableStreamLike | null;
  opfsFileHandle: FileHandleLike | null;
  opfsName: string | null;
  blobChunks: BlobPart[] | null;
  stagingBufs: [Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer> | null] | null;
  stagingBusy: [boolean, boolean];
  activeSlot: 0 | 1;
  stagingLen: number;
  writtenBytes: number;
  writeWindow: boolean;
  writeChain: Promise<void>;
  closingPromise: Promise<void> | null;
  cleanupPromise: Promise<void> | null;
  receivedBytes: number;
  expectedOffset: number;
  chunkCount: number;
  startedAt: number;
  lastActivityAt: number;
  lastEmitAt: number;
  lastEmittedTenths: number;
  lastSampleAt: number;
  lastSampleBytes: number;
  emaSpeed: number;
  eofReceived: boolean;
  eofTotalBytes: number;
  eofTimer: ReturnType<typeof setTimeout> | null;
  connectTimer: ReturnType<typeof setTimeout> | null;
  cancelled: boolean;
  completed: boolean;
}

export class FileTransferManager {
  localPeerId: string;
  private getRtc: () => RTCMesh | null;
  private getMaxMessageSize?: (peerId: string) => number;
  private onUpdate?: (fileId: string, state: FileTransferState) => void;
  private onPreviewReady?: (fileId: string, blob: Blob, meta: TransferFileMeta) => void;
  private onToast?: (
    message: string,
    variant?: 'info' | 'ok' | 'warn' | 'err',
    duration?: number
  ) => void;

  private localFiles = new Map<string, {
    file: File;
    meta: TransferFileMeta;
    recipientPeerId: string | null;
  }>();
  private outbound = new Map<string, OutboundJob>();
  private pendingInbound = new Map<string, { peerId: string; silent: boolean }>();
  private pendingPreviews = new Map<string, TransferFileMeta>();
  private previewDrainScheduled = false;
  private inbound = new Map<string, InboundJob>();
  private activeByFileId = new Map<string, FileTransferState>();
  private retainedOpfsNames = new Set<string>();
  private previewOpfsNames = new Map<string, string>();
  private pendingOpfsCleanupTimers = new Set<ReturnType<typeof setTimeout>>();
  private downloadObjectUrls = new Map<string, ReturnType<typeof setTimeout>>();
  private nextTransferNumId = 1;
  private stallSweepTimer: ReturnType<typeof setInterval> | null = null;
  private lastInboundJob: InboundJob | null = null;

  constructor(opts: FileTransferManagerOptions) {
    this.localPeerId = opts.localPeerId;
    this.getRtc = opts.getRtc;
    this.getMaxMessageSize = opts.getMaxMessageSize;
    this.onUpdate = opts.onUpdate;
    this.onPreviewReady = opts.onPreviewReady;
    this.onToast = opts.onToast;
  }

  setLocalPeerId(peerId: string): void {
    this.localPeerId = peerId;
  }

  registerLocalFile(
    fileId: string,
    file: File,
    meta: TransferFileMeta,
    recipientPeerId: string | null = null
  ): void {
    this.localFiles.set(fileId, { file, meta, recipientPeerId });
  }

  unregisterLocalFile(fileId: string): void {
    if (!this.localFiles.delete(fileId)) return;
    this.cancelTransfer(fileId);
    this.activeByFileId.delete(fileId);
  }

  getLocalFile(fileId: string): File | null {
    return this.localFiles.get(fileId)?.file ?? null;
  }

  hasLocalFile(fileId: string): boolean {
    return this.localFiles.has(fileId);
  }

  getTransferState(fileId: string): FileTransferState | null {
    return this.activeByFileId.get(fileId) ?? null;
  }

  // OPFS-backed previews keep their source alive while a blob URL is in use.
  // An evicted preview must not occupy disk until the user leaves the room.
  releasePreview(fileId: string): void {
    const name = this.previewOpfsNames.get(fileId);
    if (!name) return;
    this.previewOpfsNames.delete(fileId);
    void this.cleanupOpfsFile(name);
  }

  private pruneStateHistory(): void {
    if (this.activeByFileId.size <= MAX_STATE_HISTORY) return;
    for (const [fid, st] of this.activeByFileId) {
      if (this.activeByFileId.size <= MAX_STATE_HISTORY) break;
      if (st.status === 'done' || st.status === 'cancelled' || st.status === 'error') {
        this.activeByFileId.delete(fid);
      }
    }
  }

  private ensureStallSweeper(): void {
    if (this.stallSweepTimer || this.inbound.size === 0) return;
    this.stallSweepTimer = setInterval(() => {
      if (this.inbound.size === 0) {
        this.stopStallSweeperIfIdle();
        return;
      }
      const now = performance.now();
      for (const job of this.inbound.values()) {
        if (
          !job.cancelled &&
          !job.completed &&
          !job.eofReceived &&
          !job.connectTimer &&
          now - job.lastActivityAt > INBOUND_STALL_TIMEOUT_MS
        ) {
          void this.failInbound(
            job,
            'Transferência interrompida por inatividade na conexão P2P.'
          );
        }
      }
    }, STALL_SWEEP_INTERVAL_MS);
  }

  private stopStallSweeperIfIdle(): void {
    if (this.inbound.size === 0 && this.stallSweepTimer) {
      clearInterval(this.stallSweepTimer);
      this.stallSweepTimer = null;
    }
  }

  private emitState(fileId: string, patch: Partial<FileTransferState>): void {
    const prev: FileTransferState = this.activeByFileId.get(fileId) ?? {
      fileId,
      status: 'connecting',
      progress: 0,
      transferred: 0,
      total: 0,
      speed: 0,
      eta: 0,
    };
    const next: FileTransferState = { ...prev, ...patch };
    if (next.status !== 'error') delete next.error;
    this.activeByFileId.set(fileId, next);
    if (next.status === 'done' || next.status === 'cancelled' || next.status === 'error') {
      this.pruneStateHistory();
    }
    this.onUpdate?.(fileId, next);
  }

  private canStartPreview(peerId: string): boolean {
    if (this.inbound.size + this.pendingInbound.size >= MAX_AUTO_PREVIEWS) return false;
    let active = 0;
    for (const job of this.inbound.values()) if (job.peerId === peerId) active++;
    for (const job of this.pendingInbound.values()) if (job.peerId === peerId) active++;
    // Preserve one slot on the remote endpoint for explicit user actions.
    return active < MAX_OUTBOUND_PER_PEER - 1;
  }

  private schedulePreviewDrain(): void {
    if (!this.pendingPreviews.size || this.previewDrainScheduled) return;
    this.previewDrainScheduled = true;
    queueMicrotask(() => {
      this.previewDrainScheduled = false;
      for (const [id, meta] of this.pendingPreviews) {
        if (!this.canStartPreview(meta.ownerPeerId)) continue;
        this.pendingPreviews.delete(id);
        void this.startDownload(meta, { mode: 'preview', silent: true, backgroundPreview: true });
      }
    });
  }

  async startDownload(
    fileMeta: TransferFileMeta,
    opts: StartDownloadOptions = {}
  ): Promise<void> {
    if (!fileMeta || !fileMeta.id) return;
    const mode: FileTransferMode = opts.mode === 'preview' ? 'preview' : 'save';
    const silent = Boolean(opts.silent);
    const { id: fileId, ownerPeerId } = fileMeta;
    this.pendingPreviews.delete(fileId);
    const name = sanitizeDownloadFilename(fileMeta.name);
    const size = Number(fileMeta.size);
    const mime = sanitizeDownloadMime(inferMediaMimeFromFilename(name, fileMeta.mime));

    if (!Number.isInteger(size) || size < 0 || size > MAX_FILE_SIZE) {
      if (!silent) this.onToast?.('Arquivo excede o limite de 4 GB.', 'err');
      return;
    }

    const localEntry = this.localFiles.get(fileId);
    if (localEntry) {
      if (mode === 'preview') {
        this.onPreviewReady?.(fileId, localEntry.file, { ...localEntry.meta, name, mime });
      } else {
        this.triggerBlobDownload(localEntry.file, name);
      }
      return;
    }

    const existing = this.activeByFileId.get(fileId);
    if (
      this.pendingInbound.has(fileId) ||
      (existing && (existing.status === 'downloading' || existing.status === 'connecting'))
    ) {
      return;
    }

    const rtc = this.getRtc();
    if (!rtc || !ownerPeerId || !rtc.peers.has(ownerPeerId)) {
      if (!silent) {
        this.onToast?.('O remetente deste arquivo não está conectado no momento.', 'warn', 4000);
      }
      return;
    }

    if (mode === 'preview' && opts.backgroundPreview && !this.canStartPreview(ownerPeerId)) {
      if (this.pendingPreviews.size >= MAX_PENDING_PREVIEWS) {
        const oldest = this.pendingPreviews.keys().next().value;
        if (oldest !== undefined) this.pendingPreviews.delete(oldest);
      }
      this.pendingPreviews.set(fileId, fileMeta);
      return;
    }
    const reservation = { peerId: ownerPeerId, silent };
    this.pendingInbound.set(fileId, reservation);
    let cancelled = false;
    let writerMode: 'fs' | 'opfs' | 'blob' = 'blob';
    let fsWritable: WritableStreamLike | null = null;
    let opfsFileHandle: FileHandleLike | null = null;
    let opfsName: string | null = null;
    try {
      const pickerWin = typeof window !== 'undefined' ? (window as WindowWithFilePicker) : null;
      if (mode === 'save' && pickerWin && typeof pickerWin.showSaveFilePicker === 'function') {
        try {
          const handle = await pickerWin.showSaveFilePicker({ suggestedName: name || 'arquivo' });
          if (this.pendingInbound.get(fileId) !== reservation) return;
          fsWritable = await handle.createWritable();
          writerMode = 'fs';
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') {
            return;
          }
          fsWritable = null;
        }
      }

      if (!fsWritable && size > 32 * 1024 * 1024 &&
        typeof globalThis.navigator?.storage?.getDirectory === 'function') {
        try {
          const root = await navigator.storage.getDirectory();
          opfsName = `lc_dl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
          const fh = (await root.getFileHandle(opfsName, { create: true })) as unknown as FileHandleLike;
          opfsFileHandle = fh;
          fsWritable = await fh.createWritable();
          writerMode = 'opfs';
        } catch {
          fsWritable = null;
          opfsFileHandle = null;
          void this.cleanupOpfsFile(opfsName);
          opfsName = null;
        }
      }
    } finally {
      // A cancelled picker may resolve after a retry has acquired the same id.
      cancelled = this.pendingInbound.get(fileId) !== reservation;
      if (!cancelled) this.pendingInbound.delete(fileId);
      this.schedulePreviewDrain();
    }

    const transferNumId = this.nextTransferNumId++;
    const key = `${ownerPeerId}:${transferNumId}`;
    const nowPerf = performance.now();

    const job: InboundJob = {
      key,
      fileId,
      peerId: ownerPeerId,
      transferNumId,
      name,
      size,
      declaredSize: size,
      mime,
      mode,
      silent,
      writerMode,
      fsWritable,
      opfsFileHandle,
      opfsName,
      blobChunks: writerMode === 'blob' ? [] : null,
      stagingBufs: null,
      stagingBusy: [false, false],
      activeSlot: 0,
      stagingLen: 0,
      writtenBytes: 0,
      writeWindow: false,
      writeChain: Promise.resolve(),
      closingPromise: null,
      cleanupPromise: null,
      receivedBytes: 0,
      expectedOffset: 0,
      chunkCount: 0,
      startedAt: nowPerf,
      lastActivityAt: nowPerf,
      lastEmitAt: 0,
      lastEmittedTenths: -1,
      lastSampleAt: nowPerf,
      lastSampleBytes: 0,
      emaSpeed: 0,
      eofReceived: false,
      eofTotalBytes: size,
      eofTimer: null,
      connectTimer: null,
      cancelled: false,
      completed: false,
    };

    const currentRtc = this.getRtc();
    if (cancelled || !currentRtc || !currentRtc.peers.has(ownerPeerId)) {
      if (!cancelled && !silent) {
        this.onToast?.('O remetente desconectou antes de iniciar o download.', 'warn', 4000);
      }
      await this.cleanupInboundWriter(job, true);
      return;
    }

    this.inbound.set(key, job);
    this.ensureStallSweeper();
    this.emitState(fileId, {
      direction: 'download',
      status: 'connecting',
      progress: 0,
      transferred: 0,
      total: job.size,
      speed: 0,
      eta: 0,
      transferKey: key,
    });

    if (job.cancelled) return;
    job.connectTimer = setTimeout(() => {
      job.connectTimer = null;
      if (!job.cancelled && !job.completed && job.receivedBytes === 0) {
        void this.failInbound(job, 'Tempo limite esgotado aguardando o remetente.');
      }
    }, 15_000);

    const sent = currentRtc.sendToPeerById(ownerPeerId, {
      type: 'file-req',
      fileId,
      transferNumId,
      ...(fsWritable && size > WRITE_WINDOW_BYTES ? { writeWindow: WRITE_WINDOW_BYTES } : {}),
    });
    if (!sent) {
      await this.failInbound(job, 'Conexão P2P com o remetente não está pronta.', false);
    }
  }

  private stopOutbound(job: OutboundJob): void {
    job.cancelled = true;
    this.outbound.delete(job.key);
    job.onCancelWait?.();
    const reader = job.reader;
    job.reader = null;
    if (reader) void reader.cancel().catch(() => {});
  }

  private emitUploadResult(job: OutboundJob, result: Partial<FileTransferState>): void {
    // A single card can have several recipients. Keep showing the slowest
    // remaining transfer so its cancel button stays available.
    let remaining: OutboundJob | undefined;
    for (const other of this.outbound.values()) {
      if (other !== job && other.accepted && !other.cancelled && other.fileId === job.fileId &&
        (!remaining || other.sentBytes < remaining.sentBytes)) remaining = other;
    }
    if (remaining) {
      const total = remaining.file.size;
      const speed = remaining.emaSpeed;
      this.emitState(job.fileId, {
        direction: 'upload', status: 'uploading', total, transferred: remaining.sentBytes,
        progress: total ? remaining.sentBytes * 100 / total : 0,
        speed, eta: speed > 0 ? (total - remaining.sentBytes) / speed : 0,
      });
    } else {
      this.emitState(job.fileId, { direction: 'upload', ...result });
    }
  }

  private removeInbound(job: InboundJob): void {
    this.inbound.delete(job.key);
    if (this.lastInboundJob === job) this.lastInboundJob = null;
    this.stopStallSweeperIfIdle();
    this.schedulePreviewDrain();
  }

  private sendCancel(job: InboundJob | OutboundJob): void {
    this.getRtc()?.sendToPeerById(job.peerId, {
      type: 'file-cancel',
      fileId: job.fileId,
      transferNumId: job.transferNumId,
    });
  }

  cancelTransfer(fileId: string): void {
    let cancelled = this.pendingInbound.delete(fileId);
    if (this.pendingPreviews.delete(fileId)) cancelled = true;
    if (cancelled) this.schedulePreviewDrain();

    for (const job of this.inbound.values()) {
      if (job.fileId === fileId) {
        job.cancelled = true;
        cancelled = true;
        this.removeInbound(job);
        this.sendCancel(job);
        void this.cleanupInboundWriter(job, true);
      }
    }
    for (const job of this.outbound.values()) {
      if (job.fileId === fileId) {
        cancelled = true;
        this.stopOutbound(job);
        this.sendCancel(job);
      }
    }

    if (cancelled) {
      this.emitState(fileId, { status: 'cancelled', speed: 0, eta: 0 });
    }
  }

  handleControlMessage(fromPeerId: string, msg: Record<string, unknown>): boolean {
    if (!msg || typeof msg.type !== 'string' || !isValidTransferNumId(msg.transferNumId)) return false;

    if (msg.type === 'file-req' && typeof msg.fileId === 'string') {
      void this.handleFileRequest(fromPeerId, {
        fileId: msg.fileId,
        transferNumId: msg.transferNumId,
        writeWindow: msg.writeWindow === WRITE_WINDOW_BYTES,
      });
      return true;
    }
    const key = `${fromPeerId}:${msg.transferNumId}`;
    if (msg.type === 'file-written') {
      const upload = this.outbound.get(key);
      if (upload?.writeWindow && upload.fileId === msg.fileId) {
        if (msg.keepalive === true) {
          upload.onWriteKeepalive?.();
        } else {
          const bytes = msg.writtenBytes;
          if (
            typeof bytes === 'number' && Number.isInteger(bytes) &&
            bytes > upload.writtenBytes && bytes <= upload.sentBytes
          ) {
            upload.writtenBytes = bytes;
            upload.onWriteAck?.();
          }
        }
      }
      return true;
    }
    const inbound = this.inbound.get(key);
    // Each endpoint allocates its own numbers, so upload #1 and download #1
    // may coexist. Older peers sometimes omit fileId on control frames.
    const job = inbound && !inbound.completed &&
      (msg.fileId === undefined || msg.fileId === inbound.fileId) ? inbound : undefined;
    if (msg.type === 'file-accept') {
      if (job && !job.eofReceived) {
        if (job.connectTimer) {
          clearTimeout(job.connectTimer);
          job.connectTimer = null;
        }
        if (
          typeof msg.size !== 'number' ||
          !Number.isInteger(msg.size) ||
          msg.size < 0 ||
          msg.size > MAX_FILE_SIZE ||
          msg.size !== job.declaredSize
        ) {
          void this.failInbound(job, 'Tamanho de arquivo inválido ou divergente informado pelo remetente.');
          return true;
        }
        job.size = msg.size;
        job.writeWindow = Boolean(job.fsWritable && job.size > WRITE_WINDOW_BYTES &&
          msg.writeWindow === WRITE_WINDOW_BYTES);
        // A binary batch can arrive on the file channel before file-accept.
        if (job.writeWindow && job.writtenBytes > 0 && job.writtenBytes < job.size) this.sendWriteAck(job);
        const now = performance.now();
        job.startedAt = now;
        job.lastActivityAt = now;
        job.lastSampleAt = now;
        this.emitState(job.fileId, {
          status: 'downloading',
          total: job.size,
        });
      }
      return true;
    }
    if (msg.type === 'file-error') {
      if (job) {
        void this.failInbound(
          job,
          typeof msg.error === 'string' ? msg.error : 'Arquivo indisponível no remetente.',
          false
        );
      }
      return true;
    }
    if (msg.type === 'file-eof') {
      if (job) {
        if (job.connectTimer) {
          clearTimeout(job.connectTimer);
          job.connectTimer = null;
        }
        const rawExpected = msg.totalBytes;
        if (
          typeof rawExpected !== 'number' ||
          !Number.isInteger(rawExpected) ||
          rawExpected < 0 ||
          rawExpected > MAX_FILE_SIZE ||
          rawExpected !== job.size
        ) {
          void this.failInbound(job, 'Tamanho final do arquivo inválido ou divergente.');
          return true;
        }
        const expected = rawExpected;
        job.eofReceived = true;
        job.eofTotalBytes = expected;
        if (job.receivedBytes === expected) {
          void this.finishInbound(job);
        } else if (job.receivedBytes > expected) {
          void this.failInbound(job, 'Dados recebidos excedem o tamanho final declarado do arquivo.');
        } else if (!job.eofTimer) {
          // Control and binary traffic use different channels. A slow but
          // progressing receiver should only time out after an idle interval.
          job.lastActivityAt = performance.now();
          const checkTrailingData = (): void => {
            job.eofTimer = null;
            if (!job.cancelled && !job.completed) {
              const idleMs = performance.now() - job.lastActivityAt;
              if (idleMs < EOF_IDLE_TIMEOUT_MS) {
                job.eofTimer = setTimeout(checkTrailingData, EOF_IDLE_TIMEOUT_MS - idleMs);
              } else if (job.receivedBytes === job.eofTotalBytes && job.receivedBytes === job.size) {
                void this.finishInbound(job);
              } else {
                void this.failInbound(
                  job,
                  'Transferência incompleta — alguns dados foram perdidos na conexão P2P.'
                );
              }
            }
          };
          job.eofTimer = setTimeout(checkTrailingData, EOF_IDLE_TIMEOUT_MS);
        }
      }
      return true;
    }
    if (msg.type === 'file-cancel') {
      const outJob = this.outbound.get(key);
      // A job remains in the map while its final write is awaiting the disk.
      const receiving = inbound && (msg.fileId === undefined || inbound.fileId === msg.fileId) ? inbound : undefined;
      if (outJob && receiving && msg.fileId === undefined) return true;
      if (outJob && (msg.fileId === undefined || msg.fileId === outJob.fileId)) {
        this.stopOutbound(outJob);
        this.emitUploadResult(outJob, { status: 'cancelled', speed: 0, eta: 0 });
      }
      if (receiving) {
        receiving.cancelled = true;
        this.removeInbound(receiving);
        void this.cleanupInboundWriter(receiving, true);
        this.emitState(receiving.fileId, { status: 'cancelled', speed: 0, eta: 0 });
      }
      return true;
    }
    return false;
  }

  private async handleFileRequest(
    toPeerId: string,
    { fileId, transferNumId, writeWindow = false }: {
      fileId: string;
      transferNumId: number;
      writeWindow?: boolean;
    }
  ): Promise<void> {
    const rtc = this.getRtc();
    const key = `${toPeerId}:${transferNumId}`;
    if (!rtc || this.outbound.has(key)) return;

    let peerUploads = 0;
    for (const active of this.outbound.values()) {
      if (active.peerId === toPeerId) peerUploads += 1;
    }
    if (peerUploads >= MAX_OUTBOUND_PER_PEER || this.outbound.size >= MAX_OUTBOUND_TOTAL) {
      rtc?.sendToPeerById(toPeerId, {
        type: 'file-error',
        fileId,
        transferNumId,
        error: 'Muitos uploads simultâneos em andamento. Tente novamente em instantes.',
      });
      return;
    }

    const entry = this.localFiles.get(fileId);
    // A private attachment must remain scoped to the original recipient even
    // after the user switches chats. Do not disclose its existence to others.
    if (!entry || (entry.recipientPeerId !== null && entry.recipientPeerId !== toPeerId)) {
      rtc?.sendToPeerById(toPeerId, {
        type: 'file-error',
        fileId,
        transferNumId,
        error: 'O arquivo não está mais disponível (o remetente fechou a sessão).',
      });
      return;
    }

    const { file } = entry;
    if (file.size > MAX_FILE_SIZE) {
      rtc?.sendToPeerById(toPeerId, {
        type: 'file-error',
        fileId,
        transferNumId,
        error: 'Arquivo excede o limite de 4 GB.',
      });
      return;
    }

    // Reserve the actual job before awaiting the channel so pending uploads
    // obey the same concurrency limits and cancellation rules as active ones.
    const job: OutboundJob = {
      key,
      fileId,
      peerId: toPeerId,
      transferNumId,
      file,
      sentBytes: 0,
      accepted: false,
      writeWindow: writeWindow && file.size > WRITE_WINDOW_BYTES,
      writtenBytes: 0,
      reader: null,
      startedAt: 0,
      lastEmitAt: 0,
      lastEmittedTenths: -1,
      lastSampleAt: 0,
      lastSampleBytes: 0,
      emaSpeed: 0,
      cancelled: false,
    };
    this.outbound.set(key, job);

    let fileDc: RTCDataChannel | null = null;
    try {
      fileDc = await rtc.ensureFileChannel(toPeerId);
    } catch {
      // Treat channel setup rejection and timeout identically.
    }
    if (job.cancelled) return;
    if (!fileDc || fileDc.readyState !== 'open') {
      this.stopOutbound(job);
      rtc.sendToPeerById(toPeerId, {
        type: 'file-error',
        fileId,
        transferNumId,
        error: 'Canal binário P2P indisponível. Tente novamente.',
      });
      return;
    }

    const accepted = rtc.sendToPeerById(toPeerId, {
      type: 'file-accept',
      fileId,
      transferNumId,
      size: file.size,
      name: file.name,
      mime: file.type || 'application/octet-stream',
      ...(job.writeWindow ? { writeWindow: WRITE_WINDOW_BYTES } : {}),
    });
    if (job.cancelled) return;
    if (!accepted) {
      this.stopOutbound(job);
      this.emitUploadResult(job, {
        direction: 'upload', status: 'error', speed: 0, eta: 0,
        error: 'Canal de controle P2P indisponível.',
      });
      return;
    }

    job.accepted = true;
    job.startedAt = job.lastSampleAt = performance.now();
    this.emitState(fileId, {
      direction: 'upload',
      status: 'uploading',
      progress: 0,
      transferred: 0,
      total: file.size,
      speed: 0,
      eta: 0,
    });

    void this.pumpOutbound(job, fileDc);
  }

  private waitForWriteAck(job: OutboundJob, timeoutMs = INBOUND_STALL_TIMEOUT_MS): Promise<void> {
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = (): void => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        job.onWriteAck = undefined;
        job.onWriteKeepalive = undefined;
        job.onCancelWait = undefined;
      };
      const armTimer = (): void => {
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(() => {
          cleanup();
          reject(new Error('Tempo limite aguardando a gravação no dispositivo de destino.'));
        }, timeoutMs);
      };
      const resume = (): void => {
        cleanup();
        resolve();
      };
      armTimer();
      job.onWriteAck = resume;
      job.onWriteKeepalive = armTimer;
      job.onCancelWait = resume;
    });
  }

  private async pumpOutbound(job: OutboundJob, fileDc: RTCDataChannel): Promise<void> {
    const { file, transferNumId, fileId, peerId } = job;
    const total = file.size;
    const rtc = this.getRtc();
    const rawMaxMsg = this.getMaxMessageSize?.(peerId);
    const maxMsg =
      typeof rawMaxMsg === 'number' && Number.isFinite(rawMaxMsg) && rawMaxMsg > 0
        ? Math.floor(rawMaxMsg)
        : 65536;
    const effectiveChunkSize = Math.min(CHUNK_SIZE, maxMsg - HEADER_SIZE);

    let appliedLowWater = -1;
    const getFlowLimits = (): {
      realtimeActive: boolean;
      highWater: number;
      lowWater: number;
      readBlockSize: number;
    } => {
      const currentRtc = this.getRtc();
      const realtimeActive = Boolean(currentRtc?.hasActiveRealtimeMedia?.());
      const highWater = realtimeActive ? MEDIA_HIGH_WATER : IDLE_HIGH_WATER;
      const lowWater = realtimeActive ? MEDIA_LOW_WATER : IDLE_LOW_WATER;
      const readBlockSize = realtimeActive ? MEDIA_READ_BLOCK_SIZE : IDLE_READ_BLOCK_SIZE;
      if (appliedLowWater !== lowWater) {
        appliedLowWater = lowWater;
        try {
          fileDc.bufferedAmountLowThreshold = lowWater;
        } catch {
          // ignore if unsupported
        }
      }
      return { realtimeActive, highWater, lowWater, readBlockSize };
    };

    getFlowLimits();

    const BUFFER_DRAIN_TIMEOUT_MS = 15_000;
    const waitBufferDrain = (): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        const { lowWater } = getFlowLimits();
        if (job.cancelled || fileDc.readyState !== 'open' || fileDc.bufferedAmount <= lowWater) {
          resolve();
          return;
        }
        let settled = false;
        const cleanup = (): void => {
          clearTimeout(timeoutTimer);
          clearInterval(pollTimer);
          job.onCancelWait = undefined;
          fileDc.removeEventListener('bufferedamountlow', onLow);
          fileDc.removeEventListener('close', onClose);
        };
        const onLow = (): void => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        };
        const onClose = onLow;
        // VID-12: Poll bufferedAmount every 250ms & dynamically refresh bufferedAmountLowThreshold
        // so starting voice/screen mid-transfer never misses a Chromium bufferedamountlow edge!
        const pollTimer = setInterval(() => {
          if (settled) return;
          const currentLow = getFlowLimits().lowWater;
          if (job.cancelled || fileDc.readyState !== 'open' || fileDc.bufferedAmount <= currentLow) {
            onLow();
          }
        }, 250);
        const timeoutTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          const currentLow = getFlowLimits().lowWater;
          if (job.cancelled || fileDc.readyState !== 'open' || fileDc.bufferedAmount <= currentLow) {
            resolve();
            return;
          }
          reject(new Error('Tempo limite esgotado aguardando esvaziamento do canal P2P.'));
        }, BUFFER_DRAIN_TIMEOUT_MS);
        job.onCancelWait = onLow;
        fileDc.addEventListener('bufferedamountlow', onLow);
        fileDc.addEventListener('close', onClose);
      });

    try {
      if (effectiveChunkSize <= 0) {
        throw new Error('Canal P2P incompatível com o tamanho mínimo de pacote.');
      }

      // Single reusable full-packet buffer eliminates ~16,384 × 64 KiB ArrayBuffer allocs per GiB!
      const fullPacketBuf = new ArrayBuffer(HEADER_SIZE + effectiveChunkSize);
      const fullPacketDv = new DataView(fullPacketBuf);
      const fullPacketPayload = new Uint8Array(fullPacketBuf, HEADER_SIZE, effectiveChunkSize);
      let chunkTick = 0;

      const waitBeforeSend = async (len: number, packetBytes: number): Promise<void> => {
        while (job.writeWindow && !job.cancelled &&
          job.sentBytes + len > job.writtenBytes + WRITE_WINDOW_BYTES) {
          await this.waitForWriteAck(job);
        }
        if (job.cancelled) return;
        if (getFlowLimits().realtimeActive) {
          const queueDelayMs = this.getRtc()?.getMaxPeerQueueingDelayMs?.(peerId) ?? 0;
          if (queueDelayMs > MEDIA_QUEUE_YIELD_THRESHOLD_MS) {
            await new Promise<void>((r) => setTimeout(r, MEDIA_QUEUE_YIELD_MS));
            if (job.cancelled) return;
            if (fileDc.readyState !== 'open') {
              throw new Error('Canal P2P fechado durante o envio.');
            }
          }
        }
        // Other uploads on this channel can refill it while we are suspended.
        while (!job.cancelled && fileDc.readyState === 'open' &&
          fileDc.bufferedAmount + packetBytes > getFlowLimits().highWater) {
          await waitBufferDrain();
        }
        if (job.cancelled) return;
        if (fileDc.readyState !== 'open') throw new Error('Canal P2P fechado durante o envio.');
      };

      if (typeof file.stream === 'function' && total > IDLE_READ_BLOCK_SIZE) {
        // Sequential stream read for large files avoids double-allocation of file.slice().arrayBuffer() (~50% lower peak ArrayBuffer RAM)
        const reader = file.stream().getReader();
        job.reader = reader;
        let txFilled = 0;
        let txPacketOffset = 0;
        try {
          while (!job.cancelled) {
            if (fileDc.readyState !== 'open') {
              throw new Error('Canal P2P fechado durante o envio.');
            }
            const { done, value } = await reader.read();
            if (job.cancelled) break;
            if (done) break;
            if (!value || value.byteLength === 0) continue;

            let vPos = 0;
            while (vPos < value.byteLength && !job.cancelled) {
              const take = Math.min(effectiveChunkSize - txFilled, value.byteLength - vPos);
              fullPacketPayload.set(value.subarray(vPos, vPos + take), txFilled);
              txFilled += take;
              vPos += take;

              if (txFilled === effectiveChunkSize) {
                const packetBytes = HEADER_SIZE + txFilled;
                await waitBeforeSend(txFilled, packetBytes);
                if (job.cancelled) break;
                fullPacketDv.setUint32(0, transferNumId, true);
                fullPacketDv.setFloat64(4, txPacketOffset, true);
                fileDc.send(fullPacketBuf);
                if (job.cancelled) break;
                txPacketOffset += txFilled;
                txFilled = 0;
                job.sentBytes = txPacketOffset;
                chunkTick += 1;
                if ((chunkTick & 7) === 0 || txPacketOffset >= total) {
                  this.maybeEmitProgress(job, job.sentBytes, total, 'uploading');
                }
              }
            }
          }

          if (!job.cancelled && txFilled > 0) {
            const packetBytes = HEADER_SIZE + txFilled;
            await waitBeforeSend(txFilled, packetBytes);
            if (!job.cancelled) {
              const tailPacket = new ArrayBuffer(packetBytes);
              const tailDv = new DataView(tailPacket);
              tailDv.setUint32(0, transferNumId, true);
              tailDv.setFloat64(4, txPacketOffset, true);
              new Uint8Array(tailPacket, HEADER_SIZE, txFilled).set(
                fullPacketPayload.subarray(0, txFilled)
              );
              fileDc.send(tailPacket);
              if (!job.cancelled) {
                txPacketOffset += txFilled;
                txFilled = 0;
                job.sentBytes = txPacketOffset;
                this.maybeEmitProgress(job, job.sentBytes, total, 'uploading');
              }
            }
          }
        } finally {
          if (job.reader === reader) job.reader = null;
          if (job.cancelled) {
            void reader.cancel().catch(() => {});
          } else {
            try {
              reader.releaseLock();
            } catch {
              // ignore
            }
          }
        }

        if (!job.cancelled && txPacketOffset !== total) {
          throw new Error('A leitura do arquivo local retornou um bloco incompleto.');
        }
      } else {
        let offset = 0;
        while (offset < total && !job.cancelled) {
          if (fileDc.readyState !== 'open') {
            throw new Error('Canal P2P fechado durante o envio.');
          }

          const { readBlockSize } = getFlowLimits();
          const blockEnd = Math.min(total, offset + readBlockSize);
          const blockBuf = await file.slice(offset, blockEnd).arrayBuffer();
          if (job.cancelled) break;
          if (blockBuf.byteLength !== blockEnd - offset) {
            throw new Error('A leitura do arquivo local retornou um bloco incompleto.');
          }

          const blockView = new Uint8Array(blockBuf);
          let pos = 0;

          while (pos < blockView.byteLength && !job.cancelled) {
            if (fileDc.readyState !== 'open') {
              throw new Error('Canal P2P fechado durante o envio.');
            }
            const len = Math.min(effectiveChunkSize, blockView.byteLength - pos);
            const packetBytes = HEADER_SIZE + len;
            await waitBeforeSend(len, packetBytes);
            if (job.cancelled) break;

            if (len === effectiveChunkSize) {
              fullPacketDv.setUint32(0, transferNumId, true);
              fullPacketDv.setFloat64(4, offset + pos, true);
              fullPacketPayload.set(blockView.subarray(pos, pos + len));
              fileDc.send(fullPacketBuf);
            } else {
              const packet = new ArrayBuffer(packetBytes);
              const dv = new DataView(packet);
              dv.setUint32(0, transferNumId, true);
              dv.setFloat64(4, offset + pos, true);
              new Uint8Array(packet, HEADER_SIZE, len).set(blockView.subarray(pos, pos + len));
              fileDc.send(packet);
            }
            if (job.cancelled) break;
            pos += len;
            job.sentBytes = offset + pos;
            chunkTick += 1;

            if ((chunkTick & 7) === 0 || offset + pos >= total) {
              this.maybeEmitProgress(job, job.sentBytes, total, 'uploading');
            }
          }

          offset = blockEnd;
        }
      }

      if (job.cancelled) return;

      const finalDrainDeadline = performance.now() + BUFFER_DRAIN_TIMEOUT_MS;
      while (fileDc.readyState === 'open' && fileDc.bufferedAmount > 0 && !job.cancelled) {
        if (performance.now() >= finalDrainDeadline) {
          throw new Error('Tempo limite esgotado aguardando esvaziamento do canal P2P.');
        }
        const { lowWater } = getFlowLimits();
        if (fileDc.bufferedAmount > lowWater) {
          await waitBufferDrain();
        } else {
          await new Promise<void>((r) => setTimeout(r, 15));
        }
      }

      if (job.cancelled) return;
      if (fileDc.readyState !== 'open') {
        throw new Error('Canal P2P fechado antes de concluir o envio.');
      }

      const sentEof = rtc?.sendToPeerById(peerId, {
        type: 'file-eof',
        fileId,
        transferNumId,
        totalBytes: total,
      });
      if (job.cancelled) return;
      if (!sentEof) throw new Error('Não foi possível confirmar o fim da transferência P2P.');
      // Only a negotiated receiver confirms that its writable stream closed.
      // Legacy peers keep their original EOF-only completion semantics.
      // VID-12: Allow up to 120s for slow disk / antivirus flush on multi-GB files.
      while (job.writeWindow && !job.cancelled && job.writtenBytes < total) {
        await this.waitForWriteAck(job, 120_000);
      }
      if (job.cancelled) return;
      const elapsedSec = Math.max(0.05, (performance.now() - job.startedAt) / 1000);
      this.emitUploadResult(job, {
        direction: 'upload',
        status: 'done',
        progress: 100,
        transferred: total,
        total,
        speed: total / elapsedSec,
        eta: 0,
      });
    } catch (err) {
      if (!job.cancelled) {
        const message = err instanceof Error ? err.message : 'Erro no envio P2P.';
        rtc?.sendToPeerById(peerId, {
          type: 'file-error',
          fileId,
          transferNumId,
          error: message,
        });
        this.emitUploadResult(job, {
          direction: 'upload',
          status: 'error',
          error: message,
          speed: 0,
          eta: 0,
        });
      }
    } finally {
      if (this.outbound.get(job.key) === job) this.outbound.delete(job.key);
    }
  }

  handleBinaryChunk(fromPeerId: string, arrayBuffer: ArrayBuffer): void {
    if (!(arrayBuffer instanceof ArrayBuffer) || arrayBuffer.byteLength < HEADER_SIZE) return;
    const dv = new DataView(arrayBuffer);
    const transferNumId = dv.getUint32(0, true);
    let job = this.lastInboundJob;
    if (!job || job.transferNumId !== transferNumId || job.peerId !== fromPeerId) {
      job = this.inbound.get(`${fromPeerId}:${transferNumId}`) ?? null;
      this.lastInboundJob = job;
    }
    if (!job || job.cancelled || job.completed) return;
    if (job.connectTimer) {
      clearTimeout(job.connectTimer);
      job.connectTimer = null;
    }

    if (arrayBuffer.byteLength <= HEADER_SIZE) {
      void this.failInbound(job, 'Chunk vazio inválido recebido na transferência P2P.');
      return;
    }

    const offset = dv.getFloat64(4, true);
    const payload = new Uint8Array(arrayBuffer, HEADER_SIZE);
    const chunkLen = payload.byteLength;
    const maxAllowed = Math.min(MAX_FILE_SIZE, job.size);
    if (!Number.isInteger(offset) || offset < 0) {
      void this.failInbound(job, 'Chunk fora de ordem ou offset inválido na transferência P2P.');
      return;
    }
    // Dual file channels and late retransmissions can replay a packet that was
    // already accepted. Ignore a fully covered range; keep failing on gaps.
    if (offset + chunkLen <= job.expectedOffset) {
      job.lastActivityAt = performance.now();
      return;
    }
    if (
      offset !== job.expectedOffset ||
      offset + chunkLen > maxAllowed ||
      job.receivedBytes + chunkLen > maxAllowed
    ) {
      void this.failInbound(
        job,
        offset !== job.expectedOffset
          ? 'Chunk fora de ordem ou offset inválido na transferência P2P.'
          : 'Dados recebidos excedem o tamanho máximo declarado do arquivo.'
      );
      return;
    }
    job.expectedOffset += chunkLen;
    job.receivedBytes += chunkLen;
    job.chunkCount += 1;
    // Even a single chunk should reset the inactivity timeout on slow links.
    const isFinalChunk = job.eofReceived && job.receivedBytes === job.eofTotalBytes;
    const sampleTime = isFinalChunk || job.chunkCount === 1 || (job.chunkCount & 3) === 0;
    const now = performance.now();
    job.lastActivityAt = now;
    if (job.fsWritable && job.receivedBytes - job.writtenBytes > MAX_QUEUED_WRITE_BYTES) {
      void this.failInbound(job, 'O disco não acompanhou a transferência. Verifique o espaço disponível e tente novamente.');
      return;
    }

    if (!job.stagingBufs) {
      const cap = Math.min(WRITE_BATCH_SIZE, Math.max(chunkLen, job.size));
      job.stagingBufs = [new Uint8Array(cap), null];
      job.activeSlot = 0;
      job.stagingLen = 0;
    }
    let activeBuf = job.stagingBufs[job.activeSlot];
    if (!activeBuf) {
      const cap = Math.min(WRITE_BATCH_SIZE, Math.max(chunkLen, job.size));
      activeBuf = new Uint8Array(cap);
      job.stagingBufs[job.activeSlot] = activeBuf;
    }
    if (job.stagingLen > 0 && job.stagingLen + chunkLen > activeBuf.byteLength) {
      this.flushInboundBatch(job, chunkLen);
      activeBuf = job.stagingBufs[job.activeSlot]!;
    }
    if (job.stagingBusy[job.activeSlot]) {
      // Defensive invariant: never write into a staging slot whose view is still in flight on writeChain
      const cap = Math.min(WRITE_BATCH_SIZE, Math.max(chunkLen, job.size - job.receivedBytes + chunkLen));
      activeBuf = new Uint8Array(cap);
      job.stagingBufs[job.activeSlot] = activeBuf;
    }
    if (chunkLen > activeBuf.byteLength) {
      // Defensive resize if an unexpected jumbo chunk exceeds initial small-file cap
      activeBuf = new Uint8Array(Math.min(WRITE_BATCH_SIZE, Math.max(chunkLen, activeBuf.byteLength * 2)));
      job.stagingBufs[job.activeSlot] = activeBuf;
    }
    // Copy immediately into reusable staging slot so incoming packet ArrayBuffer is never retained
    activeBuf.set(payload, job.stagingLen);
    job.stagingLen += chunkLen;
    if (job.stagingLen >= activeBuf.byteLength) {
      this.flushInboundBatch(job, 0);
    }

    if (sampleTime) {
      this.maybeEmitProgress(job, job.receivedBytes, job.size, 'downloading', now);
    }

    if (isFinalChunk) {
      void this.finishInbound(job);
    }
  }

  private sendWriteAck(job: InboundJob, keepalive = false): void {
    this.getRtc()?.sendToPeerById(job.peerId, {
      type: 'file-written',
      fileId: job.fileId,
      transferNumId: job.transferNumId,
      writtenBytes: keepalive
        ? Math.min(job.writtenBytes, Math.max(0, job.size - 1))
        : job.writtenBytes,
      ...(keepalive ? { keepalive: true } : {}),
    });
  }

  private flushInboundBatch(job: InboundJob, pendingIncomingBytes = 0): void {
    if (job.stagingLen === 0 || !job.stagingBufs) return;
    const slot = job.activeSlot;
    const buf = job.stagingBufs[slot];
    if (!buf) {
      job.stagingLen = 0;
      return;
    }
    const totalLen = job.stagingLen;
    job.stagingLen = 0;

    if (job.blobChunks) {
      // Blob constructor synchronously copies the slice, freeing the staging slot immediately for reuse
      job.blobChunks.push(new Blob([buf.subarray(0, totalLen)]));
      return;
    }

    const other: 0 | 1 = slot === 0 ? 1 : 0;
    // Include bytes of the incoming chunk that triggered this flush (already added to job.receivedBytes)
    const remainingAfterFlush = Math.max(0, job.size - job.receivedBytes) + pendingIncomingBytes;
    let batchToWrite: Uint8Array<ArrayBuffer>;
    let lockedSlot: 0 | 1 | -1 = -1;

    if (!job.stagingBusy[slot] && !job.stagingBusy[other]) {
      // Zero-copy ping-pong: hand this slot to writeChain and switch activeSlot whenever any bytes remain
      job.stagingBusy[slot] = true;
      lockedSlot = slot;
      batchToWrite = buf.subarray(0, totalLen);
      if (remainingAfterFlush > 0) {
        const neededCap = Math.min(WRITE_BATCH_SIZE, Math.max(pendingIncomingBytes, remainingAfterFlush));
        if (!job.stagingBufs[other] || job.stagingBufs[other]!.byteLength < pendingIncomingBytes) {
          job.stagingBufs[other] = new Uint8Array(neededCap);
        }
        job.activeSlot = other;
      }
    } else {
      // Both slots busy (slow disk backlog > 4 MiB): copy this batch so activeSlot stays writable
      batchToWrite = buf.slice(0, totalLen);
    }

    job.writeChain = job.writeChain
      .then(async () => {
        try {
          if (job.cancelled || !job.fsWritable) return;
          await job.fsWritable.write(batchToWrite);
          if (job.cancelled) return;
          job.writtenBytes += totalLen;
          if (job.writeWindow && job.writtenBytes < job.size) this.sendWriteAck(job);
        } finally {
          if (lockedSlot !== -1) {
            job.stagingBusy[lockedSlot] = false;
          }
        }
      })
      .catch((err) => {
        if (lockedSlot !== -1) {
          job.stagingBusy[lockedSlot] = false;
        }
        if (!job.cancelled) {
          const message = err instanceof Error ? err.message : 'Erro ao gravar arquivo no disco.';
          void this.failInbound(job, message);
        }
      });
  }

  private async finishInbound(job: InboundJob): Promise<void> {
    if (job.completed || job.cancelled) return;
    if (job.receivedBytes !== job.eofTotalBytes || job.receivedBytes !== job.size) {
      await this.failInbound(
        job,
        'Transferência incompleta — contagem final de bytes diverge do esperado.'
      );
      return;
    }
    job.completed = true;
    if (job.eofTimer) {
      clearTimeout(job.eofTimer);
      job.eofTimer = null;
    }
    // Keep the job cancellable until disk writes and OPFS lookups complete.
    try {
      this.flushInboundBatch(job);
      if (job.writerMode === 'fs' || job.writerMode === 'opfs') {
        await job.writeChain;
        job.stagingBufs = null;
        job.stagingLen = 0;
        if (job.cancelled) {
          await this.cleanupCancelledInboundOpfs(job);
          return;
        }
        if (job.fsWritable) {
          // VID-12: Send periodic write-ack keepalives during slow OS/antivirus fsWritable.close()
          // so the sender never times out waiting for final commit on multi-GB files.
          const commitKeepalive = job.writeWindow
            ? setInterval(() => {
                if (!job.cancelled) this.sendWriteAck(job, true);
              }, 10_000)
            : null;
          const w = job.fsWritable;
          job.fsWritable = null;
          const closeP = w.close();
          job.closingPromise = closeP.catch(() => {});
          try {
            await closeP;
          } finally {
            if (commitKeepalive) clearInterval(commitKeepalive);
            job.closingPromise = null;
          }
          if (job.cancelled) {
            await this.cleanupCancelledInboundOpfs(job);
            return;
          }
        }

        if (job.writerMode === 'opfs' && job.opfsFileHandle) {
          const savedFile = await job.opfsFileHandle.getFile();
          if (job.cancelled) {
            await this.cleanupCancelledInboundOpfs(job);
            return;
          }
          const nameToClean = job.opfsName;
          if (job.mode === 'preview') {
            this.releasePreview(job.fileId);
            if (nameToClean) this.previewOpfsNames.set(job.fileId, nameToClean);
            const typedPreview =
              savedFile.type && savedFile.type !== 'application/octet-stream'
                ? savedFile
                : new Blob([savedFile], { type: job.mime });
            this.onPreviewReady?.(job.fileId, typedPreview, {
              id: job.fileId,
              name: job.name,
              size: job.receivedBytes,
              mime: job.mime,
              ownerPeerId: job.peerId,
            });
            if (!this.onPreviewReady) this.releasePreview(job.fileId);
          } else {
            this.triggerBlobDownload(savedFile, job.name);
            if (nameToClean) {
              this.retainedOpfsNames.add(nameToClean);
              const timer = setTimeout(() => {
                this.pendingOpfsCleanupTimers.delete(timer);
                this.retainedOpfsNames.delete(nameToClean);
                void this.cleanupOpfsFile(nameToClean);
              }, 60_000);
              this.pendingOpfsCleanupTimers.add(timer);
            }
          }
        }
      } else {
        job.stagingBufs = null;
        job.stagingLen = 0;
        const blob = new Blob(job.blobChunks ?? [], { type: job.mime });
        job.blobChunks = null;
        if (job.mode === 'preview') {
          this.onPreviewReady?.(job.fileId, blob, {
            id: job.fileId,
            name: job.name,
            size: job.receivedBytes,
            mime: job.mime,
            ownerPeerId: job.peerId,
          });
        } else {
          this.triggerBlobDownload(blob, job.name);
        }
      }

      if (job.cancelled) return;
      if (job.writeWindow) this.sendWriteAck(job);
      this.removeInbound(job);
      const elapsedSec = Math.max(0.05, (performance.now() - job.startedAt) / 1000);
      this.emitState(job.fileId, {
        direction: 'download',
        status: 'done',
        progress: 100,
        transferred: job.receivedBytes,
        total: job.size || job.receivedBytes,
        speed: job.receivedBytes / elapsedSec,
        eta: 0,
      });
      if (job.mode === 'save' && !job.silent) {
        this.onToast?.(`Download concluído: ${job.name}`, 'ok', 3500);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro ao finalizar download.';
      await this.failInbound(job, message);
    }
  }

  private async failInbound(job: InboundJob, errorMsg: string, notifyPeer = true): Promise<void> {
    if (job.cancelled) return;
    job.cancelled = true;
    this.removeInbound(job);
    if (notifyPeer && (!job.eofReceived || job.writeWindow)) this.sendCancel(job);
    // Publish the failure before waiting for a slow abort. A retry or room
    // reset must never be overwritten by an obsolete asynchronous failure.
    const cleanup = this.cleanupInboundWriter(job, true);
    this.emitState(job.fileId, {
      direction: 'download',
      status: 'error',
      error: errorMsg,
      speed: 0,
      eta: 0,
    });
    if (!job.silent) {
      this.onToast?.(errorMsg, 'err', 4200);
    }
    await cleanup;
  }

  private async cleanupCancelledInboundOpfs(job: InboundJob): Promise<void> {
    if (
      job.opfsName &&
      !this.retainedOpfsNames.has(job.opfsName) &&
      this.previewOpfsNames.get(job.fileId) !== job.opfsName
    ) {
      await this.cleanupInboundWriter(job, true);
    }
  }

  private cleanupInboundWriter(job: InboundJob, abort = false): Promise<void> {
    if (job.eofTimer) {
      clearTimeout(job.eofTimer);
      job.eofTimer = null;
    }
    if (job.connectTimer) {
      clearTimeout(job.connectTimer);
      job.connectTimer = null;
    }
    job.stagingBufs = null;
    job.stagingLen = 0;
    if (job.stagingBusy) {
      job.stagingBusy[0] = false;
      job.stagingBusy[1] = false;
    }
    job.blobChunks = null;

    if (abort && job.cleanupPromise) {
      return job.cleanupPromise;
    }

    const run = (async (): Promise<void> => {
      // Wait for any in-flight write() or close() to release the OPFS/FS file lock before
      // calling abort()/close()/removeEntry(), preventing TypeError and NoModificationAllowedError leaks.
      try {
        await job.writeChain;
      } catch {
        // ignore
      }
      if (job.closingPromise) {
        try {
          await job.closingPromise;
        } catch {
          // ignore
        }
      }
      if (job.fsWritable) {
        const w = job.fsWritable;
        job.fsWritable = null;
        let released = false;
        if (abort && typeof w.abort === 'function') {
          try {
            await w.abort();
            released = true;
          } catch {
            // Fall back to close() if abort() rejects so the OPFS lock is released
          }
        }
        if (!released) {
          try {
            await w.close();
          } catch {
            // ignore
          }
        }
      }
      if (abort && job.opfsName) {
        const nameToClean = job.opfsName;
        job.opfsName = null;
        if (this.previewOpfsNames.get(job.fileId) === nameToClean) {
          this.previewOpfsNames.delete(job.fileId);
        }
        await this.cleanupOpfsFile(nameToClean);
      }
    })();

    if (abort) {
      job.cleanupPromise = run;
    }
    return run;
  }

  private async cleanupOpfsFile(opfsName: string | null): Promise<void> {
    if (!opfsName || !globalThis.navigator?.storage?.getDirectory) return;
    try {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(opfsName);
    } catch {
      // ignore
    }
  }

  handleFileChannelClosed(peerId: string): void {
    // EOF and write acknowledgements travel on the separate control channel.
    // A file picker or a fully received download can still finish successfully.
    const error = 'O canal de arquivos foi fechado. Tente novamente.';
    for (const job of this.inbound.values()) {
      if (job.peerId === peerId && !job.completed && job.receivedBytes < job.size) {
        void this.failInbound(job, error);
      }
    }
    for (const job of this.outbound.values()) {
      // Pending offers report their own channel setup error to the requester.
      if (job.peerId !== peerId || !job.accepted || job.sentBytes >= job.file.size) continue;
      this.stopOutbound(job);
      this.sendCancel(job);
      this.emitUploadResult(job, { status: 'error', error, speed: 0, eta: 0 });
    }
  }

  handlePeerDisconnected(peerId: string): void {
    for (const [fileId, meta] of this.pendingPreviews) {
      if (meta.ownerPeerId === peerId) this.pendingPreviews.delete(fileId);
    }
    this.schedulePreviewDrain();
    for (const [fileId, reservation] of this.pendingInbound) {
      if (reservation.peerId !== peerId) continue;
      this.pendingInbound.delete(fileId);
      const error = 'O remetente desconectou antes de iniciar o download.';
      this.emitState(fileId, { direction: 'download', status: 'error', error, speed: 0, eta: 0 });
      if (!reservation.silent) this.onToast?.(error, 'warn', 4000);
    }
    for (const job of this.outbound.values()) {
      if (job.peerId === peerId) {
        this.stopOutbound(job);
        this.emitUploadResult(job, {
          status: 'error',
          error: 'Peer desconectado durante o envio.',
          speed: 0,
          eta: 0,
        });
      }
    }
    for (const job of this.inbound.values()) {
      if (job.peerId === peerId && !job.completed) {
        void this.failInbound(job, 'Remetente desconectou durante o download.', false);
      }
    }
  }

  private maybeEmitProgress(
    job: OutboundJob | InboundJob,
    transferred: number,
    total: number,
    status: 'uploading' | 'downloading',
    nowOverride?: number
  ): void {
    const now = nowOverride ?? performance.now();
    const isFinal = transferred >= total;
    if (!isFinal && now - job.lastEmitAt < PROGRESS_EMIT_INTERVAL_MS) return;

    const progress = total > 0 ? Math.min(100, (transferred / total) * 100) : 0;
    const progressTenths = Math.round(progress * 10);
    if (
      !isFinal &&
      progressTenths === job.lastEmittedTenths &&
      now - job.lastEmitAt < PROGRESS_EMIT_INTERVAL_MS * 3
    ) {
      return;
    }

    job.lastEmitAt = now;
    job.lastEmittedTenths = progressTenths;

    const dtSec = (now - job.lastSampleAt) / 1000;
    if (dtSec >= 0.15) {
      const instantSpeed = (transferred - job.lastSampleBytes) / dtSec;
      job.emaSpeed = job.emaSpeed === 0 ? instantSpeed : job.emaSpeed * 0.65 + instantSpeed * 0.35;
      job.lastSampleAt = now;
      job.lastSampleBytes = transferred;
    }

    const speed = job.emaSpeed || transferred / Math.max(0.05, (now - job.startedAt) / 1000);
    const remaining = Math.max(0, total - transferred);
    const eta = speed > 0 ? remaining / speed : 0;

    this.emitState(job.fileId, {
      direction: status === 'uploading' ? 'upload' : 'download',
      status,
      progress,
      transferred,
      total,
      speed,
      eta,
    });
  }

  private triggerBlobDownload(blobOrFile: Blob, filename: string): void {
    const safeName = sanitizeDownloadFilename(filename);
    const rawType = typeof blobOrFile.type === 'string' ? blobOrFile.type : '';
    const safeMime = sanitizeDownloadMime(rawType);
    const safeBlob =
      rawType && safeMime !== rawType.split(';')[0]?.trim().toLowerCase()
        ? new Blob([blobOrFile], { type: safeMime })
        : blobOrFile;
    const url = URL.createObjectURL(safeBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = safeName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    const timer = setTimeout(() => {
      this.downloadObjectUrls.delete(url);
      URL.revokeObjectURL(url);
    }, 60_000);
    this.downloadObjectUrls.set(url, timer);
  }

  private revokeDownloadObjectUrls(): void {
    for (const [url, timer] of this.downloadObjectUrls) {
      clearTimeout(timer);
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }
    this.downloadObjectUrls.clear();
  }

  destroy(): void {
    if (this.stallSweepTimer) {
      clearInterval(this.stallSweepTimer);
      this.stallSweepTimer = null;
    }
    this.pendingInbound.clear();
    this.pendingPreviews.clear();
    for (const job of this.outbound.values()) this.stopOutbound(job);
    for (const job of this.inbound.values()) {
      job.cancelled = true;
      void this.cleanupInboundWriter(job, true);
    }
    for (const timer of this.pendingOpfsCleanupTimers) {
      clearTimeout(timer);
    }
    this.pendingOpfsCleanupTimers.clear();
    this.revokeDownloadObjectUrls();
    for (const fileId of this.previewOpfsNames.keys()) this.releasePreview(fileId);
    for (const opfsName of this.retainedOpfsNames) {
      void this.cleanupOpfsFile(opfsName);
    }
    this.retainedOpfsNames.clear();
    this.outbound.clear();
    this.inbound.clear();
    this.lastInboundJob = null;
    this.localFiles.clear();
    this.activeByFileId.clear();
  }
}
