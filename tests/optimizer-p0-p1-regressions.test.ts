import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { formatMessageText, MAX_FILE_SIZE } from '../packages/core/src/utils.ts';
import { FileTransferManager, type TransferFileMeta } from '../packages/core/src/file-transfer.ts';
import { AudioEngine } from '../packages/core/src/audio.ts';
import { THEME_PRESETS, createDefaultTheme } from '../packages/core/src/theme.ts';
import type { RTCMesh } from '../packages/core/src/rtc.ts';

const ROOT = path.resolve(__dirname, '..');

function makeBinaryChunk(transferNumId: number, offset: number, payload: Uint8Array): ArrayBuffer {
  const buf = new ArrayBuffer(12 + payload.byteLength);
  const dv = new DataView(buf);
  dv.setUint32(0, transferNumId, true);
  dv.setFloat64(4, offset, true);
  new Uint8Array(buf, 12).set(payload);
  return buf;
}

class FakeAudioNode {
  connections: FakeAudioNode[] = [];
  connect(target: FakeAudioNode): FakeAudioNode {
    this.connections.push(target);
    return target;
  }
  disconnect(target?: FakeAudioNode): void {
    if (!target) {
      this.connections = [];
      return;
    }
    this.connections = this.connections.filter((c) => c !== target);
  }
}

class FakeGainNode extends FakeAudioNode {
  gain = {
    value: 1,
    setTargetAtTime: (v: number) => {
      this.gain.value = v;
    },
    setValueAtTime: (v: number) => {
      this.gain.value = v;
    },
    linearRampToValueAtTime: (v: number) => {
      this.gain.value = v;
    },
    cancelScheduledValues: () => {},
  };
}

class FakeBiquadNode extends FakeAudioNode {
  type = 'lowpass';
  frequency = { value: 0 };
  Q = { value: 0 };
  gain = {
    value: 0,
    setTargetAtTime: (v: number) => {
      this.gain.value = v;
    },
  };
}

class FakeWaveShaperNode extends FakeAudioNode {
  curve: Float32Array | null = null;
  oversample: OverSampleType = 'none';
}

class FakeCompressorNode extends FakeAudioNode {
  threshold = { value: 0 };
  knee = { value: 0 };
  ratio = { value: 1 };
  attack = { value: 0 };
  release = { value: 0 };
}

class FakeMediaStream {
  readonly tracks: Array<{ id: string; kind: string; stop: () => void }>;
  constructor(trackIds: string[]) {
    this.tracks = trackIds.map((id) => ({ id, kind: 'audio', stop: vi.fn() }));
  }
  getAudioTracks() {
    return this.tracks;
  }
  getTracks() {
    return this.tracks;
  }
}

function createFakeAudioContext(opts: { withWaveShaper?: boolean } = {}) {
  const counts = {
    mediaDest: 0,
    waveShaper: 0,
    compressor: 0,
    source: 0,
  };
  const createdShapers: FakeWaveShaperNode[] = [];
  const createdCompressors: FakeCompressorNode[] = [];
  const destStream = new FakeMediaStream(['processed-track-1']);

  const ctx: Record<string, unknown> = {
    state: 'running',
    currentTime: 0,
    destination: new FakeAudioNode(),
    resume: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    createMediaStreamSource: vi.fn(() => {
      counts.source += 1;
      return new FakeAudioNode();
    }),
    createBiquadFilter: vi.fn(() => new FakeBiquadNode()),
    createGain: vi.fn(() => new FakeGainNode()),
    createDynamicsCompressor: vi.fn(() => {
      counts.compressor += 1;
      const node = new FakeCompressorNode();
      createdCompressors.push(node);
      return node;
    }),
    createMediaStreamDestination: vi.fn(() => {
      counts.mediaDest += 1;
      const node = new FakeAudioNode() as FakeAudioNode & {
        stream: FakeMediaStream;
        channelCount: number;
      };
      node.stream = destStream;
      node.channelCount = 1;
      return node;
    }),
  };

  if (opts.withWaveShaper !== false) {
    ctx.createWaveShaper = vi.fn(() => {
      counts.waveShaper += 1;
      const node = new FakeWaveShaperNode();
      createdShapers.push(node);
      return node;
    });
  }

  return { ctx, counts, createdShapers, createdCompressors, destStream };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('P1 #3 Regression: formatMessageText NUL-placeholder breakout, XSS & ReDoS', () => {
  it('blocks NUL-byte placeholder collision inside autolinked URLs (fenced & inline code)', () => {
    const fencedAttack = '```a```\nhttps://example.com/\u0000CB0\u0000';
    const htmlFenced = formatMessageText(fencedAttack);
    // Must not inject <pre> inside the href="..." attribute or break out of <a>
    expect(htmlFenced).not.toMatch(/href="[^"]*<pre/);
    expect(htmlFenced).not.toContain('\u0000');
    expect(htmlFenced).toContain('<pre class="msg-codeblock"><code>a</code></pre>');
    expect(htmlFenced).toContain('href="https://example.com/CB0"');

    const inlineAttack = '`x` https://example.com/\u0000IC0\u0000';
    const htmlInline = formatMessageText(inlineAttack);
    expect(htmlInline).not.toMatch(/href="[^"]*<code/);
    expect(htmlInline).not.toContain('\u0000');
    expect(htmlInline).toContain('<code class="msg-code">x</code>');
    expect(htmlInline).toContain('href="https://example.com/IC0"');
  });

  it('escapes HTML tags, attribute quotes, and javascript: URIs safely', () => {
    const html = formatMessageText(
      '<img src=x onerror=alert(1)> javascript:alert(1) https://a.test/"onclick="alert(1)'
    );
    expect(html).not.toContain('<img');
    expect(html).not.toMatch(/href="javascript:/i);
    expect(html).not.toMatch(/\sonclick=/i);
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('stays linear-time (no ReDoS) on adversarial repeated backtick fences', () => {
    const hostile = '```'.repeat(4000) + ' tail';
    const t0 = performance.now();
    const out = formatMessageText(hostile);
    const elapsedMs = performance.now() - t0;
    expect(typeof out).toBe('string');
    expect(elapsedMs).toBeLessThan(100);
  });

  it('preserves standard markdown formatting and deterministic LRU cache hits', () => {
    const sample = '**bold** *italic* ~~strike~~ `code` https://ridisc.pages.dev';
    const first = formatMessageText(sample);
    const second = formatMessageText(sample);
    expect(first).toBe(second);
    expect(first).toContain('<strong>bold</strong>');
    expect(first).toContain('<em>italic</em>');
    expect(first).toContain('<del>strike</del>');
    expect(first).toContain('<code class="msg-code">code</code>');
    expect(first).toContain('href="https://ridisc.pages.dev"');
  });
});

describe('P1 #4 Regression: FileTransferManager DoS, bounds, concurrency & MIME/filename hardening', () => {
  function makeMockRtc() {
    const sent: Array<{ peerId: string; msg: Record<string, unknown> }> = [];
    const peers = new Map<string, unknown>([['peer-sender', {}]]);
    const openChannel = {
      readyState: 'open',
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      send: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const rtc = {
      peers,
      sendToPeerById: vi.fn((peerId: string, msg: Record<string, unknown>) => {
        sent.push({ peerId, msg });
        return true;
      }),
      ensureFileChannel: vi.fn(async () => openChannel),
    } as unknown as RTCMesh;
    return { rtc, sent, openChannel };
  }

  it('aborts inbound transfer immediately when received chunks exceed declared size (RAM DoS guard)', async () => {
    const { rtc, sent } = makeMockRtc();
    const updates: Array<{ fileId: string; status: string; error?: string }> = [];
    const mgr = new FileTransferManager({
      localPeerId: 'peer-local',
      getRtc: () => rtc,
      onUpdate: (fileId, st) => updates.push({ fileId, status: st.status, error: st.error }),
    });

    const meta: TransferFileMeta = {
      id: 'f-dos-1',
      name: 'small.bin',
      size: 64,
      mime: 'application/octet-stream',
      ownerPeerId: 'peer-sender',
    };
    await mgr.startDownload(meta);
    const reqMsg = sent.find((s) => s.msg.type === 'file-req');
    expect(reqMsg).toBeDefined();
    const numId = reqMsg!.msg.transferNumId as number;

    // Send 128 bytes when declared size is only 64 bytes
    mgr.handleBinaryChunk('peer-sender', makeBinaryChunk(numId, 0, new Uint8Array(128)));
    await new Promise((r) => setTimeout(r, 10));

    expect(mgr.getTransferState('f-dos-1')?.status).toBe('error');
    expect(updates.some((u) => u.status === 'error')).toBe(true);
    mgr.destroy();
  });

  it('rejects Infinity, negative, >MAX_FILE_SIZE, and inflated size in file-accept and file-eof', async () => {
    for (const badSize of [Infinity, -1, NaN, MAX_FILE_SIZE + 1, 9999]) {
      const { rtc, sent } = makeMockRtc();
      const mgr = new FileTransferManager({
        localPeerId: 'peer-local',
        getRtc: () => rtc,
      });

      await mgr.startDownload({
        id: `f-acc-${String(badSize)}`,
        name: 'doc.txt',
        size: 100,
        mime: 'text/plain',
        ownerPeerId: 'peer-sender',
      });
      const numId = sent[0]!.msg.transferNumId as number;

      mgr.handleControlMessage('peer-sender', {
        type: 'file-accept',
        transferNumId: numId,
        size: badSize,
      });
      await new Promise((r) => setTimeout(r, 5));
      expect(mgr.getTransferState(`f-acc-${String(badSize)}`)?.status).toBe('error');
      mgr.destroy();
    }

    // Also verify inflated file-eof totalBytes is rejected
    const { rtc, sent } = makeMockRtc();
    const mgr = new FileTransferManager({ localPeerId: 'peer-local', getRtc: () => rtc });
    await mgr.startDownload({
      id: 'f-eof-bad',
      name: 'doc.txt',
      size: 100,
      mime: 'text/plain',
      ownerPeerId: 'peer-sender',
    });
    const numId = sent[0]!.msg.transferNumId as number;
    mgr.handleControlMessage('peer-sender', {
      type: 'file-eof',
      transferNumId: numId,
      totalBytes: 500,
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(mgr.getTransferState('f-eof-bad')?.status).toBe('error');
    mgr.destroy();
  });

  it('ignores invalid transferNumId values in control messages', () => {
    const { rtc } = makeMockRtc();
    const mgr = new FileTransferManager({ localPeerId: 'peer-local', getRtc: () => rtc });
    for (const badId of [0, -1, NaN, Infinity, 1.5, 0x1_0000_0000, '1', null, undefined]) {
      expect(
        mgr.handleControlMessage('peer-sender', {
          type: 'file-req',
          fileId: 'f1',
          transferNumId: badId,
        })
      ).toBe(false);
      expect(
        mgr.handleControlMessage('peer-sender', {
          type: 'file-accept',
          transferNumId: badId,
          size: 10,
        })
      ).toBe(false);
    }
    mgr.destroy();
  });

  it('caps simultaneous outbound uploads per peer and responds with file-error on overflow', async () => {
    const { rtc, sent, openChannel } = makeMockRtc();
    // Hold uploads open in backpressure so outbound slots remain occupied
    openChannel.bufferedAmount = 16 * 1024 * 1024;
    const mgr = new FileTransferManager({ localPeerId: 'peer-local', getRtc: () => rtc });

    const bigBytes = new Uint8Array(256 * 1024);
    const file = new File([bigBytes], 'big.bin', { type: 'application/octet-stream' });
    mgr.registerLocalFile('f-cap', file, {
      id: 'f-cap',
      name: 'big.bin',
      size: file.size,
      mime: 'application/octet-stream',
      ownerPeerId: 'peer-local',
    });

    // MAX_OUTBOUND_PER_PEER is 4 -> request 5 transfers from the same peer
    for (let id = 1; id <= 5; id += 1) {
      mgr.handleControlMessage('peer-sender', {
        type: 'file-req',
        fileId: 'f-cap',
        transferNumId: id,
      });
      await new Promise((r) => setTimeout(r, 5));
    }

    const errors = sent.filter((s) => s.msg.type === 'file-error');
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors.some((e) => e.msg.transferNumId === 5)).toBe(true);
    mgr.destroy();
  });

  it('sanitizes BiDi RLO / path traversal filenames and neutralizes active MIMEs on download', async () => {
    const { rtc } = makeMockRtc();
    const createdBlobs: Blob[] = [];
    const anchorDownloads: string[] = [];

    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origDocument = globalThis.document;

    URL.createObjectURL = vi.fn((blob: Blob) => {
      createdBlobs.push(blob);
      return 'blob:test-safe';
    });
    URL.revokeObjectURL = vi.fn();

    const fakeAnchor = {
      href: '',
      download: '',
      click: vi.fn(() => {
        anchorDownloads.push(fakeAnchor.download);
      }),
      remove: vi.fn(),
    };
    (globalThis as unknown as { document: unknown }).document = {
      createElement: vi.fn(() => fakeAnchor),
      body: { appendChild: vi.fn() },
    };

    try {
      const mgr = new FileTransferManager({ localPeerId: 'peer-local', getRtc: () => rtc });
      const htmlFile = new File(['<script>alert(1)</script>'], 'evil.html', { type: 'text/html' });
      mgr.registerLocalFile('f-xss', htmlFile, {
        id: 'f-xss',
        name: '../../evil\u202egnp.exe\r\n',
        size: htmlFile.size,
        mime: 'text/html',
        ownerPeerId: 'peer-local',
      });

      await mgr.startDownload({
        id: 'f-xss',
        name: '../../evil\u202egnp.exe\r\n',
        size: htmlFile.size,
        mime: 'text/html',
        ownerPeerId: 'peer-local',
      });

      expect(anchorDownloads.length).toBe(1);
      expect(anchorDownloads[0]).not.toContain('/');
      expect(anchorDownloads[0]).not.toContain('\\');
      expect(anchorDownloads[0]).not.toContain('\u202e');
      expect(anchorDownloads[0]).not.toContain('\r');
      expect(anchorDownloads[0]).not.toMatch(/^\./);
      expect(createdBlobs.length).toBe(1);
      expect(createdBlobs[0]!.type).toBe('application/octet-stream');
      mgr.destroy();
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      (globalThis as unknown as { document: unknown }).document = origDocument;
    }
  });
});

describe('P0 Low-Latency Audio: Direct Hardware Mic Bypass & Zero-Lookahead WaveShaper', () => {
  it('activates Zero-Hop Direct Hardware Bypass with 0 MediaStreamDestination/compressor nodes and transitions cleanly', () => {
    const engine = new AudioEngine();
    const { ctx, counts, createdShapers, destStream } = createFakeAudioContext({
      withWaveShaper: true,
    });
    engine.ctx = ctx as unknown as AudioContext;

    const rawStream = new FakeMediaStream(['raw-mic-1']) as unknown as MediaStream;
    const transitions: Array<{ stream: MediaStream; directBypass: boolean }> = [];

    const proc = engine.createVoiceProcessor(rawStream, {
      nsEnabled: false,
      voiceBoost: false,
      inputGain: 1.0,
      onOutputStreamChange: (stream, directBypass) => {
        transitions.push({ stream, directBypass });
      },
    });
    expect(proc).not.toBeNull();
    expect(proc!.isDirectBypassActive()).toBe(true);
    expect(proc!.stream).toBe(rawStream);
    expect(proc!.getActiveStream()).toBe(rawStream);
    expect(counts.mediaDest).toBe(0);
    expect(counts.waveShaper).toBe(0);
    expect(counts.compressor).toBe(0);

    // Changing inputGain away from 1.0 switches cleanly out of bypass using zero-lookahead WaveShaper
    proc!.setInputGain(1.5);
    expect(proc!.isDirectBypassActive()).toBe(false);
    expect(proc!.stream).toBe(destStream as unknown as MediaStream);
    expect(counts.mediaDest).toBe(1);
    expect(counts.waveShaper).toBe(1);
    expect(counts.compressor).toBe(0);
    expect(createdShapers[0]!.oversample).toBe('none');
    expect(transitions).toHaveLength(1);
    expect(transitions[0]!.directBypass).toBe(false);

    // Returning inputGain to 1.0 restores Direct Hardware Bypass
    proc!.setInputGain(1.0);
    expect(proc!.isDirectBypassActive()).toBe(true);
    expect(proc!.stream).toBe(rawStream);
    expect(transitions).toHaveLength(2);
    expect(transitions[1]!.directBypass).toBe(true);
    expect(transitions[1]!.stream).toBe(rawStream);

    // Enabling Voice Boost exits bypass, disabling restores it
    proc!.setVoiceBoost(true);
    expect(proc!.isDirectBypassActive()).toBe(false);
    expect(counts.compressor).toBe(1); // Voice boost dynamics compressor allocated lazily
    proc!.setVoiceBoost(false);
    expect(proc!.isDirectBypassActive()).toBe(true);

    proc!.destroy();
    engine.destroy();
  });

  it('uses zero-lookahead WaveShaperNode for RX master limiter with safe fallback when createWaveShaper is absent', () => {
    const engine1 = new AudioEngine();
    const fake1 = createFakeAudioContext({ withWaveShaper: true });
    engine1.ctx = fake1.ctx as unknown as AudioContext;
    const bus1 = engine1.ensureRemoteBus();
    expect(bus1).not.toBeNull();
    expect(fake1.counts.waveShaper).toBe(1);
    expect(fake1.counts.compressor).toBe(0);
    const curve = fake1.createdShapers[0]!.curve!;
    expect(curve.length).toBe(2049);
    // Unity inside [-0.75, 0.75], softly bounded strictly <= 0.95
    const midIdx = Math.floor(curve.length / 2);
    expect(Math.abs(curve[midIdx]!)).toBeLessThan(1e-6);
    expect(curve[curve.length - 1]!).toBeLessThanOrEqual(0.95);
    expect(curve[0]!).toBeGreaterThanOrEqual(-0.95);
    engine1.destroy();

    const engine2 = new AudioEngine();
    const fake2 = createFakeAudioContext({ withWaveShaper: false });
    engine2.ctx = fake2.ctx as unknown as AudioContext;
    const bus2 = engine2.ensureRemoteBus();
    expect(bus2).not.toBeNull();
    expect(fake2.counts.compressor).toBe(1);
    engine2.destroy();
  });
});

describe('Theme, Bundle, WASM, PWA & Architecture Guardrails', () => {
  it('preserves OLED #000000 default preset and adds graphite preset #8', () => {
    expect(THEME_PRESETS.length).toBe(8);
    expect(THEME_PRESETS[0]!.id).toBe('oled');
    expect(THEME_PRESETS[0]!.bg).toBe('#000000');
    expect(THEME_PRESETS.some((p) => p.id === 'graphite')).toBe(true);
    expect(createDefaultTheme().bg).toBe('#000000');
  });

  it('ships valid ridisc_dsp.wasm in both Web and Desktop dist and keeps lazy chunks out of index.html', () => {
    for (const app of ['web', 'desktop']) {
      const wasmPath = path.join(ROOT, 'apps', app, 'dist', 'wasm', 'ridisc_dsp.wasm');
      expect(fs.existsSync(wasmPath), `${wasmPath} missing`).toBe(true);
      const bytes = fs.readFileSync(wasmPath);
      expect(bytes.byteLength).toBeGreaterThan(256);
      expect(bytes[0]).toBe(0x00);
      expect(bytes[1]).toBe(0x61); // 'a'
      expect(bytes[2]).toBe(0x73); // 's'
      expect(bytes[3]).toBe(0x6d); // 'm'

      const htmlPath = path.join(ROOT, 'apps', app, 'dist', 'index.html');
      const html = fs.readFileSync(htmlPath, 'utf8');
      expect(html).not.toMatch(/modulepreload[^>]+(libp2p|web-fallback|native-screen|diag-modal)/i);
    }
  });

  it('uses SWR (never immutable) for /js/* and /wasm/* in _headers & sw.js and keeps COOP/COEP intact', () => {
    const headers = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'public', '_headers'), 'utf8');
    expect(headers).toContain('Cross-Origin-Opener-Policy: same-origin');
    expect(headers).toContain('Cross-Origin-Embedder-Policy: credentialless');
    expect(headers).toMatch(/\/js\/\*[\s\S]*?stale-while-revalidate/);
    expect(headers).toMatch(/\/wasm\/\*[\s\S]*?stale-while-revalidate/);
    expect(headers).not.toMatch(/\/js\/\*[\r\n]+\s+Cache-Control:[^\r\n]*immutable/);
    expect(headers).not.toMatch(/\/wasm\/\*[\r\n]+\s+Cache-Control:[^\r\n]*immutable/);

    const sw = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'public', 'sw.js'), 'utf8');
    expect(sw).toContain("const CACHE_NAME = 'ridisc-web-v2.1.0'");
    expect(sw).toContain("'/js/'");
    expect(sw).toContain("'/wasm/'");
  });

  it('keeps GTCRN SharedArrayBuffer ring byte layout synchronized across audio.ts, worklet, and worker', () => {
    const audioSrc = fs.readFileSync(path.join(ROOT, 'packages', 'core', 'src', 'audio.ts'), 'utf8');
    const workletSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'gtcrn-worklet.js'), 'utf8');
    const workerSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'gtcrn-worker.js'), 'utf8');

    expect(audioSrc).toContain('const GTCRN_SAB_BYTES = 8272;');
    expect(workletSrc).toContain('const SAB_SLOTS = 4;');
    expect(workerSrc).toContain('const SAB_SLOTS = 4;');
    expect(workletSrc).toContain('const SAB_IN_F32_OFFSET = 64;');
    expect(workerSrc).toContain('const SAB_IN_F32_OFFSET = 64;');
    expect(workletSrc).toContain('SAB_MIN_BYTES');
    expect(workerSrc).toContain('SAB_MIN_BYTES');
  });

  it('enforces zero @tauri-apps/* imports outside packages/platform/src/desktop.ts and apps/desktop/', () => {
    const forbiddenDirs = [
      path.join(ROOT, 'packages', 'protocol', 'src'),
      path.join(ROOT, 'packages', 'core', 'src'),
      path.join(ROOT, 'packages', 'ui', 'src'),
      path.join(ROOT, 'apps', 'web', 'src'),
    ];
    const walk = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) files.push(...walk(full));
        else if (/\.(ts|tsx|js|mjs)$/.test(entry.name)) files.push(full);
      }
      return files;
    };
    for (const dir of forbiddenDirs) {
      for (const file of walk(dir)) {
        const src = fs.readFileSync(file, 'utf8');
        expect(src, `Forbidden @tauri-apps import in ${file}`).not.toContain('@tauri-apps/');
      }
    }
  });
});
