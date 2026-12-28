import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AudioEngine,
  FileTransferManager,
  classifyChatMediaKind,
  inferMediaMimeFromFilename,
  type RTCMesh,
  type TransferFileMeta,
} from '@ridisc/core';
import { renderAppTemplate } from '../packages/ui/src/template.js';
import { readUiControllersSource } from './helpers.ts';
import {
  renderChatMessageRowHtml,
  renderFileCardHtml,
} from '../packages/ui/src/controllers/chat-renderers.js';

const ROOT = resolve(process.cwd());

class MockTrack {
  readonly kind: 'audio' | 'video';
  readonly id: string;
  enabled = true;
  readyState: MediaStreamTrackState = 'live';
  constructor(kind: 'audio' | 'video', id: string) {
    this.kind = kind;
    this.id = id;
  }
  stop(): void {
    this.readyState = 'ended';
  }
}

class MockStream {
  readonly id: string;
  private tracks: MockTrack[];
  constructor(tracks: MockTrack[], id = 'mock-stream') {
    this.tracks = tracks;
    this.id = id;
  }
  getTracks(): MockTrack[] {
    return this.tracks;
  }
  getAudioTracks(): MockTrack[] {
    return this.tracks.filter((t) => t.kind === 'audio');
  }
  getVideoTracks(): MockTrack[] {
    return this.tracks.filter((t) => t.kind === 'video');
  }
}

class MockParam {
  value: number;
  constructor(v = 1) {
    this.value = v;
  }
  setValueAtTime(v: number): void {
    this.value = v;
  }
  setTargetAtTime(v: number): void {
    this.value = v;
  }
  linearRampToValueAtTime(v: number): void {
    this.value = v;
  }
  cancelScheduledValues(): void {}
}

class MockNode {
  readonly name: string;
  readonly outputs = new Set<MockNode>();
  gain = new MockParam(1);
  frequency = new MockParam(100);
  Q = new MockParam(0.7);
  threshold = new MockParam(-20);
  knee = new MockParam(14);
  ratio = new MockParam(3);
  attack = new MockParam(0.005);
  release = new MockParam(0.16);
  type = 'highpass';
  curve: Float32Array | null = null;
  oversample = 'none';
  channelCount = 1;
  stream?: MockStream;
  constructor(name: string) {
    this.name = name;
  }
  connect(dest: MockNode): MockNode {
    this.outputs.add(dest);
    return dest;
  }
  disconnect(dest?: MockNode): void {
    if (dest) this.outputs.delete(dest);
    else this.outputs.clear();
  }
}

class MockAudioContext {
  state: AudioContextState = 'running';
  currentTime = 0;
  readonly destination = new MockNode('destination');
  readonly allNodes: MockNode[] = [];
  counts = {
    source: 0,
    gain: 0,
    biquad: 0,
    compressor: 0,
    waveShaper: 0,
    mediaDest: 0,
  };
  resume = vi.fn(async () => {
    this.state = 'running';
  });
  close = vi.fn(async () => {
    this.state = 'closed';
  });
  private track(n: MockNode): MockNode {
    this.allNodes.push(n);
    return n;
  }
  createMediaStreamSource(): MockNode {
    this.counts.source += 1;
    return this.track(new MockNode('source'));
  }
  createGain(): MockNode {
    this.counts.gain += 1;
    return this.track(new MockNode(`gain-${this.counts.gain}`));
  }
  createBiquadFilter(): MockNode {
    this.counts.biquad += 1;
    return this.track(new MockNode('biquad'));
  }
  createDynamicsCompressor(): MockNode {
    this.counts.compressor += 1;
    return this.track(new MockNode('compressor'));
  }
  createWaveShaper(): MockNode {
    this.counts.waveShaper += 1;
    return this.track(new MockNode('waveshaper'));
  }
  createMediaStreamDestination(): MockNode {
    this.counts.mediaDest += 1;
    const node = this.track(new MockNode('mediaDest'));
    node.stream = new MockStream([new MockTrack('audio', `dest-${this.counts.mediaDest}`)], 'dest');
    return node;
  }
  countDirectInputsToDestination(): number {
    return this.allNodes.filter((n) => n.outputs.has(this.destination)).length;
  }
  hasAnyPathToDestination(): boolean {
    return this.countDirectInputsToDestination() > 0;
  }
}

describe('v2.0.14 Feature A — 0 ms Call Voice Sidetone & Visible Mic Test (Web + .exe)', () => {
  const origWindow = globalThis.window;
  const origMediaStream = globalThis.MediaStream;
  let mockCtx: MockAudioContext;

  beforeEach(() => {
    mockCtx = new MockAudioContext();
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = MockStream;
    (globalThis as unknown as { window: unknown }).window = {
      AudioContext: function () {
        return mockCtx;
      },
    };
  });

  afterEach(() => {
    (globalThis as unknown as { window: unknown }).window = origWindow;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = origMediaStream;
  });

  it('defaults callSidetone to OFF, keeps Zero-Hop Direct Bypass active during 0ms sidetone, and disconnects synchronously in 0ms', () => {
    const engine = new AudioEngine();
    const rawStream = new MockStream([new MockTrack('audio', 'mic-st-1')], 'raw-st-1') as unknown as MediaStream;
    const proc = engine.createVoiceProcessor(rawStream, { nsEnabled: false, inputGain: 1.0 });
    expect(proc).not.toBeNull();

    // Default OFF: zero echo, zero destination connection, zero processed graph allocation
    expect(proc!.isCallSidetoneEnabled()).toBe(false);
    expect(proc!.isMicTestEnabled()).toBe(false);
    expect(proc!.isDirectBypassActive()).toBe(true);
    expect(mockCtx.hasAnyPathToDestination()).toBe(false);
    expect(mockCtx.counts.mediaDest).toBe(0);

    // Enable 0 ms Call Sidetone: single direct source -> sidetoneGain -> destination tap,
    // WITHOUT disabling WebRTC Zero-Hop Direct Hardware Bypass!
    proc!.setCallSidetone(true);
    expect(proc!.isCallSidetoneEnabled()).toBe(true);
    expect(proc!.isDirectBypassActive()).toBe(true);
    expect(proc!.stream).toBe(rawStream);
    expect(mockCtx.hasAnyPathToDestination()).toBe(true);
    expect(mockCtx.countDirectInputsToDestination()).toBe(1);
    expect(mockCtx.counts.mediaDest).toBe(0);
    expect(mockCtx.counts.compressor).toBe(0);
    expect(mockCtx.counts.waveShaper).toBe(0);

    // Mutual exclusion: enabling setMicTest(true) while sidetone is ON MUST keep strictly 1 path to destination (never double voice!)
    proc!.setMicTest(true);
    expect(mockCtx.countDirectInputsToDestination()).toBe(1);

    // Switching to processed graph (boost ON) during Mic Test still maintains strictly 1 path to destination
    proc!.setVoiceBoost(true);
    expect(proc!.isDirectBypassActive()).toBe(false);
    expect(mockCtx.countDirectInputsToDestination()).toBe(1);

    // Disabling Mic Test + Call Sidetone synchronously disconnects in 0 ms
    proc!.setMicTest(false);
    expect(mockCtx.countDirectInputsToDestination()).toBe(1); // callSidetone still active
    proc!.setCallSidetone(false);
    expect(proc!.isCallSidetoneEnabled()).toBe(false);
    expect(mockCtx.hasAnyPathToDestination()).toBe(false);
    expect(mockCtx.countDirectInputsToDestination()).toBe(0);

    // Re-enable sidetone then destroy -> immediate 0 ms disconnect
    proc!.setCallSidetone(true);
    expect(mockCtx.hasAnyPathToDestination()).toBe(true);
    proc!.destroy();
    expect(proc!.isCallSidetoneEnabled()).toBe(false);
    expect(mockCtx.hasAnyPathToDestination()).toBe(false);
    engine.destroy();
  });

  it('places 0 ms call sidetone toggle and visible Testar Microfone button directly below Nível de entrada in #settings-sec-audio', () => {
    const html = renderAppTemplate();
    const meterIdx = html.indexOf('id="settings-mic-meter"');
    const sidetoneIdx = html.indexOf('id="opt-voice-sidetone"');
    const micTestIdx = html.indexOf('id="btn-settings-mic-test"');
    const hiddenGroupIdx = html.indexOf('<div class="toggle-group hidden"');

    expect(meterIdx).toBeGreaterThan(-1);
    expect(sidetoneIdx).toBeGreaterThan(meterIdx);
    expect(micTestIdx).toBeGreaterThan(sidetoneIdx);
    expect(hiddenGroupIdx).toBeGreaterThan(micTestIdx);

    expect(html).toContain('Ouvir a própria voz nas chamadas');
    expect(html).toContain('0 ms');
    expect(html).toContain('id="btn-settings-mic-test"');
    expect(html).toContain('id="settings-mic-test-status"');
    expect(html).toContain('id="lightbox-video"');
    expect(html).toContain('id="lightbox-download"');
    expect(html).toContain('id="lightbox-close"');
  });
});

describe('v2.0.14 Feature B — Chat Inline Images, Videos + Lightbox & Download-Icon-Only Files', () => {
  it('classifies all common photo and video formats accurately and neutralizes active SVG/HTML/JS as regular files', () => {
    for (const img of [
      ['foto.png', 'image/png'],
      ['selfie.JPG', 'image/jpeg'],
      ['anim.gif', 'image/gif'],
      ['banner.webp', ''],
      ['hd.avif', 'application/octet-stream'],
      ['scan.bmp', ''],
      ['iphone.heic', ''],
      ['raw.tiff', ''],
      ['sem-ext', 'image/jpeg'],
    ]) {
      expect(classifyChatMediaKind(img[0]!, img[1]!)).toBe('image');
    }

    for (const vid of [
      ['clip.mp4', 'video/mp4'],
      ['gravacao.WEBM', 'video/webm'],
      ['iphone.mov', ''],
      ['filme.mkv', 'application/octet-stream'],
      ['antigo.avi', ''],
      ['video.ogv', ''],
      ['mobile.3gp', ''],
      ['stream.m4v', ''],
      ['sem-ext', 'video/mp4'],
    ]) {
      expect(classifyChatMediaKind(vid[0]!, vid[1]!)).toBe('video');
    }

    // Security: active documents MUST NEVER render as inline images/videos
    for (const dangerous of [
      ['payload.svg', 'image/svg+xml'],
      ['vector.svgz', 'image/svg+xml'],
      ['evil.html', 'text/html'],
      ['page.xhtml', 'application/xhtml+xml'],
      ['script.js', 'application/javascript'],
      ['doc.xml', 'application/xml'],
    ]) {
      expect(classifyChatMediaKind(dangerous[0]!, dangerous[1]!)).toBe('file');
    }

    // Regular non-media files
    for (const file of [
      ['relatorio.pdf', 'application/pdf'],
      ['pacote.zip', 'application/zip'],
      ['backup.bin', 'application/octet-stream'],
      ['installer.exe', 'application/x-msdownload'],
      ['notas.txt', 'text/plain'],
      ['musica.mp3', 'audio/mpeg'],
    ]) {
      expect(classifyChatMediaKind(file[0]!, file[1]!)).toBe('file');
    }

    expect(inferMediaMimeFromFilename('clip.mkv', 'application/octet-stream')).toBe('video/x-matroska');
    expect(inferMediaMimeFromFilename('clip.mp4', '')).toBe('video/mp4');
    expect(inferMediaMimeFromFilename('photo.webp', '')).toBe('image/webp');
  });

  it('renders inline clickable images, inline clickable video cards, and download-icon-only buttons for non-media files', () => {
    const imgMeta: TransferFileMeta = {
      id: 'f-img-1',
      name: 'paisagem.webp',
      size: 6_200_000,
      mime: 'image/webp',
      ownerPeerId: 'peer-a',
    };
    const imgHtml = renderFileCardHtml(imgMeta, null, true, 'blob:https://ridisc.pages.dev/img-1');
    expect(imgHtml).toContain('<img class="msg-img"');
    expect(imgHtml).toContain('data-lightbox="1"');
    expect(imgHtml).toContain('data-lightbox-file-id="f-img-1"');
    expect(imgHtml).not.toContain('data-download-file');

    const vidMeta: TransferFileMeta = {
      id: 'f-vid-1',
      name: 'gameplay.mp4',
      size: 12_500_000,
      mime: 'video/mp4',
      ownerPeerId: 'peer-a',
    };
    const vidHtml = renderFileCardHtml(vidMeta, null, true, 'blob:https://ridisc.pages.dev/vid-1');
    expect(vidHtml).toContain('class="msg-video-card"');
    expect(vidHtml).toContain('data-lightbox-video="f-vid-1"');
    expect(vidHtml).toContain('<video class="msg-video-preview"');
    expect(vidHtml).toContain('gameplay.mp4');

    // Remote video before preview loads -> clickable load trigger (NOT plain text Baixar)
    const vidPlaceholder = renderFileCardHtml(vidMeta, null, false, null);
    expect(vidPlaceholder).toContain('data-preview-file="f-vid-1"');
    expect(vidPlaceholder).toContain('msg-media-placeholder--video');

    // Non-photo / non-video file (.zip / .pdf / .bin / .svg): Download symbol ONLY (SVG icon, NO visible "Baixar" text inside button!)
    const zipMeta: TransferFileMeta = {
      id: 'f-zip-1',
      name: 'projeto.zip',
      size: 1_048_576,
      mime: 'application/zip',
      ownerPeerId: 'peer-a',
    };
    const zipHtml = renderFileCardHtml(zipMeta, null, false, null);
    expect(zipHtml).toContain('data-download-file="f-zip-1"');
    expect(zipHtml).toContain('class="btn btn--primary btn--sm msg-file-icon-btn"');
    expect(zipHtml).toContain('aria-label="Baixar projeto.zip"');
    expect(zipHtml).toContain('<svg ');
    expect(zipHtml).not.toContain('>Baixar</button>');

    // Active download shows Cancel icon-only button
    const zipActiveHtml = renderFileCardHtml(
      zipMeta,
      {
        fileId: 'f-zip-1',
        direction: 'download',
        status: 'downloading',
        progress: 42,
        transferred: 440_000,
        total: 1_048_576,
        speed: 500_000,
        eta: 1.2,
      },
      false,
      null
    );
    expect(zipActiveHtml).toContain('data-cancel-file="f-zip-1"');
    expect(zipActiveHtml).toContain('<svg ');
    expect(zipActiveHtml).not.toContain('>Cancelar</button>');

    // Full chat message row passes filePreviewUrl through cleanly
    const rowHtml = renderChatMessageRowHtml({
      msg: {
        id: 'm-vid-1',
        channelId: 'geral',
        communityId: 'room-1',
        peerId: 'peer-a',
        toPeerId: null,
        name: 'Richard',
        color: '#5865f2',
        avatar: null,
        text: 'Olha esse clipe!',
        image: null,
        audio: null,
        file: vidMeta,
        replyTo: null,
        reactions: {},
        ts: Date.now(),
      },
      grouped: false,
      localPeerId: 'peer-b',
      author: { name: 'Richard', color: '#5865f2', avatar: null },
      safeImage: null,
      isValidAudio: false,
      audioPlayback: { isThis: false, isPlaying: false, duration: 0, currentTime: 0, speed: 1 },
      fileTransferState: null,
      hasLocalFile: false,
      filePreviewUrl: 'blob:https://ridisc.pages.dev/vid-1',
    });
    expect(rowHtml).toContain('data-lightbox-video="f-vid-1"');
    expect(rowHtml).toContain('<video class="msg-video-preview"');
  });

  it('delivers P2P video preview Blob silently in mode:"preview" without invoking showSaveFilePicker or Save toasts', async () => {
    const pickerSpy = vi.fn();
    const origWin = globalThis.window;
    (globalThis as unknown as { window: unknown }).window = {
      showSaveFilePicker: pickerSpy,
    };

    try {
      const sentControl: Array<{ peerId: string; payload: Record<string, unknown> }> = [];
      const toasts: string[] = [];
      const previews: Array<{ fileId: string; size: number; type: string }> = [];

      const fakeRtc = {
        peers: new Map([['peer-sender', { dc: { readyState: 'open' }, pc: { connectionState: 'connected' } }]]),
        sendToPeerById: (peerId: string, payload: Record<string, unknown>) => {
          sentControl.push({ peerId, payload });
          return true;
        },
      } as unknown as RTCMesh;

      const mgr = new FileTransferManager({
        localPeerId: 'peer-receiver',
        getRtc: () => fakeRtc,
        onPreviewReady: (fileId, blob) => {
          previews.push({ fileId, size: blob.size, type: blob.type });
        },
        onToast: (msg) => {
          toasts.push(msg);
        },
      });

      const meta: TransferFileMeta = {
        id: 'f-mp4-preview',
        name: 'demo.mp4',
        size: 16,
        mime: 'application/octet-stream',
        ownerPeerId: 'peer-sender',
      };

      await mgr.startDownload(meta, { mode: 'preview', silent: true });
      expect(pickerSpy).not.toHaveBeenCalled();
      expect(sentControl).toHaveLength(1);
      const req = sentControl[0]!.payload;
      expect(req.type).toBe('file-req');
      const numId = Number(req.transferNumId);

      // Simulate sender accepting, streaming 16 bytes, and sending EOF
      mgr.handleControlMessage('peer-sender', {
        type: 'file-accept',
        fileId: meta.id,
        transferNumId: numId,
        size: 16,
      });
      const pkt = new ArrayBuffer(12 + 16);
      const dv = new DataView(pkt);
      dv.setUint32(0, numId, true);
      dv.setFloat64(4, 0, true);
      new Uint8Array(pkt, 12).fill(0x42);
      mgr.handleBinaryChunk('peer-sender', pkt);
      mgr.handleControlMessage('peer-sender', {
        type: 'file-eof',
        fileId: meta.id,
        transferNumId: numId,
        totalBytes: 16,
      });

      // Allow finishInbound microtasks to settle
      await new Promise((r) => setTimeout(r, 20));

      expect(pickerSpy).not.toHaveBeenCalled();
      expect(toasts).toHaveLength(0);
      expect(previews).toEqual([{ fileId: 'f-mp4-preview', size: 16, type: 'video/mp4' }]);

      mgr.destroy();
    } finally {
      (globalThis as unknown as { window: unknown }).window = origWin;
    }
  });

  it('keeps SW cache bumped to ridisc-web-v2.1.0, bundles AI voice-sound-icon.jpg, and removes person icon from Settings Profile', () => {
    const sw = readFileSync(resolve(ROOT, 'apps/web/public/sw.js'), 'utf8');
    const appCtrl = readUiControllersSource();
    const tpl = renderAppTemplate();
    const iconBytes = readFileSync(resolve(ROOT, 'public/voice-sound-icon.jpg'));

    expect(sw).toContain("const CACHE_NAME = 'ridisc-web-v2.1.0';");
    expect(sw).toContain("'/voice-sound-icon.jpg'");
    expect(appCtrl).toContain("voiceSidetone: loadStorage('lc_voice_sidetone') === '1'");
    expect(appCtrl).toContain('function toggleSettingsMicTest()');
    expect(appCtrl).toContain('function openVideoLightbox(');
    expect(appCtrl).toContain('function openImageLightbox(');

    // AI Liquid Glass sound icon above Chamada de Voz
    expect(iconBytes.length).toBeGreaterThan(2000);
    expect(iconBytes[0]).toBe(0xff);
    expect(iconBytes[1]).toBe(0xd8);
    const voiceEmptyStart = tpl.indexOf('id="voice-empty-prompt"');
    const voiceEmptyEnd = tpl.indexOf('id="voice-grid"', voiceEmptyStart);
    const voiceEmptyBlock = tpl.slice(voiceEmptyStart, voiceEmptyEnd);
    expect(voiceEmptyBlock).toContain('src="/voice-sound-icon.jpg"');
    expect(voiceEmptyBlock).toContain('class="voice-empty-icon-img"');
    expect(voiceEmptyBlock).not.toContain('<svg');

    // Settings Profile section: NO person icon next to "Perfil", Foto de perfil elevated cleanly
    const profileStart = tpl.indexOf('id="settings-sec-profile"');
    const profileEnd = tpl.indexOf('</section>', profileStart);
    const profileSection = tpl.slice(profileStart, profileEnd);
    expect(profileSection).not.toContain('theme-card-icon');
    expect(profileSection).not.toContain('M20 21v-2a4 4 0 0 0-4-4H8');
    expect(profileSection).toContain('<span>Perfil</span>');
    expect(profileSection).toContain('<span>Foto de perfil</span>');
    expect(profileSection).toContain('id="settings-avatar-preview"');
  });
});
