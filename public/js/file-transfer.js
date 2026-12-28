// Ultra-Fast P2P Binary File Transfer Engine (up to 4 GiB, zero dependencies)
// - Dedicated WebRTC binary DataChannel ('litecord-file') -> zero interference with voice/chat
// - 64 KB raw binary packets (12-byte header: Uint32 transferNumId + Float64 offset), 0% Base64 overhead
// - 4 MB sequential disk reads + 4 MB SCTP in-flight pipeline with bufferedAmountLowThreshold
// - Zero-OOM streaming receiver: File System Access API (direct to disk) -> OPFS -> Blob fallback

import { MAX_FILE_SIZE } from './utils.js';

const CHUNK_SIZE = 64 * 1024; // 64 KB binary SCTP chunk
const HEADER_SIZE = 12; // 4B Uint32 transferNumId + 8B Float64 byte offset
const READ_BLOCK_SIZE = 4 * 1024 * 1024; // 4 MB sequential File.slice read
const HIGH_WATER = 4 * 1024 * 1024; // 4 MB SCTP pipeline window
const LOW_WATER = 1 * 1024 * 1024; // 1 MB resume threshold
const WRITE_BATCH_SIZE = 2 * 1024 * 1024; // 2 MB batched disk write flush

export class FileTransferManager {
  constructor({ localPeerId, getRtc, onUpdate, onToast }) {
    this.localPeerId = localPeerId;
    this.getRtc = getRtc;
    this.onUpdate = onUpdate;
    this.onToast = onToast;

    this.localFiles = new Map(); // fileId -> { file, meta }
    this.outbound = new Map(); // `${peerId}:${transferNumId}` -> job
    this.inbound = new Map(); // `${peerId}:${transferNumId}` -> job
    this.activeByFileId = new Map(); // fileId -> latest UI transfer state
    this.nextTransferNumId = 1;
  }

  registerLocalFile(fileId, file, meta) {
    this.localFiles.set(fileId, { file, meta });
  }

  hasLocalFile(fileId) {
    return this.localFiles.has(fileId);
  }

  getTransferState(fileId) {
    return this.activeByFileId.get(fileId) || null;
  }

  emitState(fileId, patch) {
    const prev = this.activeByFileId.get(fileId) || { fileId };
    const next = { ...prev, ...patch };
    this.activeByFileId.set(fileId, next);
    this.onUpdate?.(fileId, next);
  }

  // Triggered when user clicks "Baixar" on a file card (must keep user gesture for showSaveFilePicker!)
  async startDownload(fileMeta) {
    if (!fileMeta || !fileMeta.id) return;
    const { id: fileId, name, size, mime, ownerPeerId } = fileMeta;

    if (size > MAX_FILE_SIZE) {
      this.onToast?.('Arquivo excede o limite de 4 GB.', 'err');
      return;
    }

    // If this tab owns the file, trigger instant local save
    const localEntry = this.localFiles.get(fileId);
    if (localEntry) {
      this.triggerBlobDownload(localEntry.file, name);
      return;
    }

    const existing = this.activeByFileId.get(fileId);
    if (existing && (existing.status === 'downloading' || existing.status === 'connecting')) {
      return;
    }

    const rtc = this.getRtc?.();
    if (!rtc || !ownerPeerId || !rtc.peers.has(ownerPeerId)) {
      this.onToast?.('O remetente deste arquivo não está conectado na sala no momento.', 'warn', 4000);
      return;
    }

    // Tier 1: File System Access API (streams straight to disk -> < 20 MB RAM even for 4 GB!)
    let writerMode = 'blob';
    let fsWritable = null;
    let opfsFileHandle = null;
    let opfsName = null;

    if (typeof window.showSaveFilePicker === 'function') {
      try {
        const handle = await window.showSaveFilePicker({ suggestedName: name || 'arquivo' });
        fsWritable = await handle.createWritable();
        writerMode = 'fs';
      } catch (err) {
        if (err?.name === 'AbortError') {
          return; // User cancelled save dialog
        }
        fsWritable = null;
      }
    }

    // Tier 2: OPFS streaming for browsers without showSaveFilePicker (supports large files without RAM crash)
    if (!fsWritable && size > 128 * 1024 * 1024 && navigator.storage?.getDirectory) {
      try {
        const root = await navigator.storage.getDirectory();
        opfsName = `lc_dl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        opfsFileHandle = await root.getFileHandle(opfsName, { create: true });
        fsWritable = await opfsFileHandle.createWritable();
        writerMode = 'opfs';
      } catch {
        fsWritable = null;
        opfsFileHandle = null;
      }
    }

    const transferNumId = this.nextTransferNumId++;
    const key = `${ownerPeerId}:${transferNumId}`;

    const job = {
      key,
      fileId,
      peerId: ownerPeerId,
      transferNumId,
      name,
      size: Number(size) || 0,
      mime: mime || 'application/octet-stream',
      writerMode,
      fsWritable,
      opfsFileHandle,
      opfsName,
      blobChunks: writerMode === 'blob' ? [] : null,
      pendingWriteChunks: [],
      pendingWriteBytes: 0,
      writeChain: Promise.resolve(),
      receivedBytes: 0,
      startedAt: performance.now(),
      lastEmitAt: 0,
      lastSampleAt: performance.now(),
      lastSampleBytes: 0,
      emaSpeed: 0,
      cancelled: false,
      completed: false,
    };

    this.inbound.set(key, job);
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

    const sent = rtc.sendToPeerById(ownerPeerId, {
      type: 'file-req',
      fileId,
      transferNumId,
    });

    if (!sent) {
      await this.failInbound(job, 'Conexão P2P com o remetente não está pronta.');
    }
  }

  cancelTransfer(fileId) {
    const st = this.activeByFileId.get(fileId);
    if (!st) return;

    const rtc = this.getRtc?.();

    // Cancel matching inbound download
    for (const job of Array.from(this.inbound.values())) {
      if (job.fileId === fileId) {
        job.cancelled = true;
        this.inbound.delete(job.key);
        rtc?.sendToPeerById(job.peerId, {
          type: 'file-cancel',
          fileId,
          transferNumId: job.transferNumId,
        });
        this.cleanupInboundWriter(job, true);
      }
    }

    // Cancel matching outbound upload
    for (const job of Array.from(this.outbound.values())) {
      if (job.fileId === fileId) {
        job.cancelled = true;
        this.outbound.delete(job.key);
        rtc?.sendToPeerById(job.peerId, {
          type: 'file-cancel',
          fileId,
          transferNumId: job.transferNumId,
        });
      }
    }

    this.emitState(fileId, {
      status: 'cancelled',
      speed: 0,
      eta: 0,
    });
  }

  handleControlMessage(fromPeerId, msg) {
    if (!msg || !msg.type) return false;

    if (msg.type === 'file-req') {
      this.handleFileRequest(fromPeerId, msg);
      return true;
    }
    if (msg.type === 'file-accept') {
      const job = this.inbound.get(`${fromPeerId}:${msg.transferNumId}`);
      if (job && !job.cancelled) {
        if (typeof msg.size === 'number' && msg.size > 0) job.size = msg.size;
        job.startedAt = performance.now();
        job.lastSampleAt = job.startedAt;
        this.emitState(job.fileId, {
          status: 'downloading',
          total: job.size,
        });
      }
      return true;
    }
    if (msg.type === 'file-error') {
      const job = this.inbound.get(`${fromPeerId}:${msg.transferNumId}`);
      if (job) {
        this.failInbound(job, msg.error || 'Arquivo indisponível no remetente.');
      }
      return true;
    }
    if (msg.type === 'file-eof') {
      const job = this.inbound.get(`${fromPeerId}:${msg.transferNumId}`);
      if (job && !job.cancelled) {
        this.finishInbound(job);
      }
      return true;
    }
    if (msg.type === 'file-cancel') {
      const outKey = `${fromPeerId}:${msg.transferNumId}`;
      const outJob = this.outbound.get(outKey);
      if (outJob) {
        outJob.cancelled = true;
        this.outbound.delete(outKey);
        this.emitState(outJob.fileId, { status: 'cancelled', speed: 0, eta: 0 });
      }
      const inJob = this.inbound.get(outKey);
      if (inJob) {
        inJob.cancelled = true;
        this.inbound.delete(outKey);
        this.cleanupInboundWriter(inJob, true);
        this.emitState(inJob.fileId, { status: 'cancelled', speed: 0, eta: 0 });
      }
      return true;
    }
    return false;
  }

  async handleFileRequest(toPeerId, { fileId, transferNumId }) {
    const rtc = this.getRtc?.();
    const entry = this.localFiles.get(fileId);
    if (!entry || !entry.file) {
      rtc?.sendToPeerById(toPeerId, {
        type: 'file-error',
        fileId,
        transferNumId,
        error: 'O arquivo não está mais disponível (o remetente recarregou a página).',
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

    const fileDc = await rtc?.ensureFileChannel(toPeerId);
    if (!fileDc || fileDc.readyState !== 'open') {
      rtc?.sendToPeerById(toPeerId, {
        type: 'file-error',
        fileId,
        transferNumId,
        error: 'Canal binário P2P indisponível. Tente novamente.',
      });
      return;
    }

    const key = `${toPeerId}:${transferNumId}`;
    const job = {
      key,
      fileId,
      peerId: toPeerId,
      transferNumId,
      file,
      sentBytes: 0,
      startedAt: performance.now(),
      lastEmitAt: 0,
      lastSampleAt: performance.now(),
      lastSampleBytes: 0,
      emaSpeed: 0,
      cancelled: false,
    };
    this.outbound.set(key, job);

    rtc.sendToPeerById(toPeerId, {
      type: 'file-accept',
      fileId,
      transferNumId,
      size: file.size,
      name: file.name,
      mime: file.type || 'application/octet-stream',
    });

    this.emitState(fileId, {
      direction: 'upload',
      status: 'uploading',
      progress: 0,
      transferred: 0,
      total: file.size,
      speed: 0,
      eta: 0,
    });

    this.pumpOutbound(job, fileDc);
  }

  async pumpOutbound(job, fileDc) {
    const { file, transferNumId, fileId, peerId } = job;
    const total = file.size;
    const rtc = this.getRtc?.();

    try {
      fileDc.bufferedAmountLowThreshold = LOW_WATER;
    } catch {
      // ignore if unsupported
    }

    const waitBufferDrain = () =>
      new Promise((resolve) => {
        if (job.cancelled || fileDc.readyState !== 'open' || fileDc.bufferedAmount <= LOW_WATER) {
          resolve();
          return;
        }
        const onLow = () => {
          fileDc.removeEventListener('bufferedamountlow', onLow);
          fileDc.removeEventListener('close', onClose);
          resolve();
        };
        const onClose = () => {
          fileDc.removeEventListener('bufferedamountlow', onLow);
          fileDc.removeEventListener('close', onClose);
          resolve();
        };
        fileDc.addEventListener('bufferedamountlow', onLow);
        fileDc.addEventListener('close', onClose);
      });

    try {
      let offset = 0;
      while (offset < total && !job.cancelled) {
        if (fileDc.readyState !== 'open') {
          throw new Error('Canal P2P fechado durante o envio.');
        }

        // Read 4 MB sequentially from disk (zero thousands of small syscalls!)
        const blockEnd = Math.min(total, offset + READ_BLOCK_SIZE);
        const blockBuf = await file.slice(offset, blockEnd).arrayBuffer();
        if (job.cancelled) break;

        const blockView = new Uint8Array(blockBuf);
        let pos = 0;

        while (pos < blockView.byteLength && !job.cancelled) {
          if (fileDc.readyState !== 'open') {
            throw new Error('Canal P2P fechado durante o envio.');
          }
          if (fileDc.bufferedAmount >= HIGH_WATER) {
            await waitBufferDrain();
            if (job.cancelled || fileDc.readyState !== 'open') break;
          }

          const len = Math.min(CHUNK_SIZE, blockView.byteLength - pos);
          const packet = new ArrayBuffer(HEADER_SIZE + len);
          const dv = new DataView(packet);
          dv.setUint32(0, transferNumId, true);
          dv.setFloat64(4, offset + pos, true);
          new Uint8Array(packet, HEADER_SIZE, len).set(blockView.subarray(pos, pos + len));

          fileDc.send(packet);
          pos += len;
          job.sentBytes = offset + pos;

          this.maybeEmitProgress(job, job.sentBytes, total, 'uploading');
        }

        offset = blockEnd;
      }

      if (job.cancelled) return;

      // Wait until last SCTP frames flush cleanly before sending EOF
      while (fileDc.readyState === 'open' && fileDc.bufferedAmount > 0 && !job.cancelled) {
        await new Promise((r) => setTimeout(r, 15));
      }

      if (!job.cancelled) {
        rtc?.sendToPeerById(peerId, {
          type: 'file-eof',
          fileId,
          transferNumId,
          totalBytes: total,
        });
        const elapsedSec = Math.max(0.05, (performance.now() - job.startedAt) / 1000);
        this.emitState(fileId, {
          direction: 'upload',
          status: 'done',
          progress: 100,
          transferred: total,
          total,
          speed: total / elapsedSec,
          eta: 0,
        });
      }
    } catch (err) {
      if (!job.cancelled) {
        rtc?.sendToPeerById(peerId, {
          type: 'file-error',
          fileId,
          transferNumId,
          error: err?.message || 'Erro no envio P2P.',
        });
        this.emitState(fileId, {
          direction: 'upload',
          status: 'error',
          error: err?.message || 'Falha no envio.',
          speed: 0,
          eta: 0,
        });
      }
    } finally {
      this.outbound.delete(job.key);
    }
  }

  handleBinaryChunk(fromPeerId, arrayBuffer) {
    if (!(arrayBuffer instanceof ArrayBuffer) || arrayBuffer.byteLength < HEADER_SIZE) return;
    const dv = new DataView(arrayBuffer);
    const transferNumId = dv.getUint32(0, true);
    const key = `${fromPeerId}:${transferNumId}`;
    const job = this.inbound.get(key);
    if (!job || job.cancelled || job.completed) return;

    const payload = new Uint8Array(arrayBuffer, HEADER_SIZE);
    const chunkLen = payload.byteLength;
    job.receivedBytes += chunkLen;

    if (job.writerMode === 'fs' || job.writerMode === 'opfs') {
      job.pendingWriteChunks.push(payload);
      job.pendingWriteBytes += chunkLen;
      if (job.pendingWriteBytes >= WRITE_BATCH_SIZE) {
        this.flushInboundBatch(job);
      }
    } else if (job.blobChunks) {
      job.blobChunks.push(payload);
    }

    this.maybeEmitProgress(job, job.receivedBytes, job.size, 'downloading');
  }

  flushInboundBatch(job) {
    if (!job.fsWritable || job.pendingWriteChunks.length === 0) return;
    const chunks = job.pendingWriteChunks;
    const totalLen = job.pendingWriteBytes;
    job.pendingWriteChunks = [];
    job.pendingWriteBytes = 0;

    // Combine into one contiguous 2 MB buffer for fast sequential disk write
    const merged = new Uint8Array(totalLen);
    let pos = 0;
    for (const c of chunks) {
      merged.set(c, pos);
      pos += c.byteLength;
    }

    job.writeChain = job.writeChain
      .then(() => {
        if (job.cancelled || !job.fsWritable) return;
        return job.fsWritable.write(merged);
      })
      .catch((err) => {
        if (!job.cancelled) {
          this.failInbound(job, err?.message || 'Erro ao gravar arquivo no disco.');
        }
      });
  }

  async finishInbound(job) {
    if (job.completed || job.cancelled) return;
    job.completed = true;
    this.inbound.delete(job.key);

    try {
      if (job.writerMode === 'fs' || job.writerMode === 'opfs') {
        this.flushInboundBatch(job);
        await job.writeChain;
        if (job.cancelled) return;
        await job.fsWritable.close();
        job.fsWritable = null;

        if (job.writerMode === 'opfs' && job.opfsFileHandle) {
          const savedFile = await job.opfsFileHandle.getFile();
          this.triggerBlobDownload(savedFile, job.name);
          setTimeout(() => this.cleanupOpfsFile(job.opfsName), 60_000);
        }
      } else {
        const blob = new Blob(job.blobChunks || [], { type: job.mime });
        job.blobChunks = null;
        this.triggerBlobDownload(blob, job.name);
      }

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
      this.onToast?.(`Download concluído: ${job.name}`, 'ok', 3500);
    } catch (err) {
      await this.failInbound(job, err?.message || 'Erro ao finalizar download.');
    }
  }

  async failInbound(job, errorMsg) {
    job.cancelled = true;
    this.inbound.delete(job.key);
    await this.cleanupInboundWriter(job, true);
    this.emitState(job.fileId, {
      direction: 'download',
      status: 'error',
      error: errorMsg,
      speed: 0,
      eta: 0,
    });
    this.onToast?.(errorMsg, 'err', 4200);
  }

  async cleanupInboundWriter(job, abort = false) {
    job.pendingWriteChunks = [];
    job.pendingWriteBytes = 0;
    job.blobChunks = null;
    if (job.fsWritable) {
      const w = job.fsWritable;
      job.fsWritable = null;
      try {
        if (abort && typeof w.abort === 'function') await w.abort();
        else await w.close();
      } catch {
        // ignore
      }
    }
    if (abort && job.opfsName) {
      this.cleanupOpfsFile(job.opfsName);
    }
  }

  async cleanupOpfsFile(opfsName) {
    if (!opfsName || !navigator.storage?.getDirectory) return;
    try {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(opfsName);
    } catch {
      // ignore
    }
  }

  handlePeerDisconnected(peerId) {
    for (const job of Array.from(this.outbound.values())) {
      if (job.peerId === peerId) {
        job.cancelled = true;
        this.outbound.delete(job.key);
        this.emitState(job.fileId, {
          status: 'error',
          error: 'Peer desconectado durante o envio.',
          speed: 0,
          eta: 0,
        });
      }
    }
    for (const job of Array.from(this.inbound.values())) {
      if (job.peerId === peerId) {
        this.failInbound(job, 'Remetente desconectou durante o download.');
      }
    }
  }

  maybeEmitProgress(job, transferred, total, status) {
    const now = performance.now();
    if (now - job.lastEmitAt < 120 && transferred < total) return;
    job.lastEmitAt = now;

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
    const progress = total > 0 ? Math.min(100, (transferred / total) * 100) : 0;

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

  triggerBlobDownload(blobOrFile, filename) {
    const url = URL.createObjectURL(blobOrFile);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename || 'arquivo';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  destroy() {
    for (const job of this.outbound.values()) job.cancelled = true;
    for (const job of this.inbound.values()) {
      job.cancelled = true;
      this.cleanupInboundWriter(job, true);
    }
    this.outbound.clear();
    this.inbound.clear();
  }
}
