import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SCREEN_PRESETS } from '../packages/core/src/index.ts';
import { enhanceSdp } from '../packages/core/src/rtc/sdp.ts';
import { buildNativeScreenMediaStream } from '../packages/ui/src/controllers/native-screen-stream.ts';
import type { PlatformBridge } from '../packages/platform/src/interfaces.ts';
import { readUiControllersSource } from './helpers.ts';

const ROOT = resolve(__dirname, '..');

describe('Desktop-FullScreen-720p60: Contratos UI Desktop (.exe) vs Site Web 100% Intocado', () => {
  const tpl = readFileSync(resolve(ROOT, 'packages/ui/src/template.ts'), 'utf8');
  const ctrl = readUiControllersSource();
  const sw = readFileSync(resolve(ROOT, 'apps/web/public/sw.js'), 'utf8');

  it('mantém o Site Web 100% intocado (HTML estático hidden, sw.js v2.0.13, monitorTypeSurfaces: exclude e 0 Tela Inteira no Web)', () => {
    // 1. Static HTML keeps monitor controls hidden by default so Web never renders them
    expect(tpl).toMatch(/id="screen-source-block"[^>]*class="[^"]*\bhidden\b/);
    expect(tpl).toMatch(/id="screen-mode-tabs"[^>]*class="[^"]*\bhidden\b[^"]*"\s+hidden\s+aria-hidden="true"/);
    expect(tpl).toMatch(/id="btn-screen-mode-native"[^>]*class="[^"]*\bhidden\b[^"]*"\s+hidden\s+aria-hidden="true"/);
    expect(tpl).toMatch(/id="screen-monitor-wrap"[^>]*class="[^"]*\bhidden\b[^"]*"\s+hidden\s+aria-hidden="true"/);

    // 2. Service Worker bumped cleanly to v2.0.20
    expect(sw).toContain("const CACHE_NAME = 'ridisc-web-v2.1.0';");

    // 3. Web path keeps Full Screen strictly disabled & uses monitorTypeSurfaces: 'exclude'
    expect(ctrl).toMatch(/if\s*\(!nativeCap\)\s*\{[\s\S]{0,220}state\.screenCaptureMode\s*=\s*'window';/);
    expect(ctrl).toMatch(/els\.screenModeTabs\.addEventListener\('click'[\s\S]{0,80}if\s*\(!hasNativeScreenCapture\(\)\)\s*return;/);
    expect(ctrl).toContain("monitorTypeSurfaces: 'exclude'");
    expect(ctrl).toContain("systemAudio: 'exclude'");
    expect(ctrl).toContain("windowAudio: 'window'");
    expect(ctrl).not.toContain('suppressLocalAudioPlayback');

    // 4. Android mobile constraints do NOT pass monitorTypeSurfaces
    const mobileMatch = ctrl.match(/const mobileConstraints:\s*Record<string,\s*unknown>\s*=\s*\{([\s\S]{0,250})\};/);
    expect(mobileMatch).not.toBeNull();
    expect(mobileMatch![1]).not.toContain('monitorTypeSurfaces');
  });

  it('habilita Tela Inteira (padrão, 0 áudio) + Janela (áudio isolado) exclusivamente no Desktop .exe sem race condition de stop/start', () => {
    // Default screenCaptureMode is 'native' ONLY when Desktop native capture bridge exists
    expect(ctrl).toMatch(
      /screenCaptureMode:\s*\(\s*bridge\.platform === 'desktop'[\s\S]{0,160}\?\s*'native'\s*:\s*'window'/
    );

    // Dynamic unhide strictly inside nativeCap branch
    expect(ctrl).toContain('function setElementVisibility(el: HTMLElement, visible: boolean)');
    expect(ctrl).toContain('setElementVisibility(els.screenModeTabs, true);');
    expect(ctrl).toContain('setElementVisibility(els.btnScreenModeNative, true);');
    expect(ctrl).toContain('setElementVisibility(els.screenMonitorWrap, isMonitorMode);');

    // Desktop Full Screen & Window always enable isolated zero-echo audio by default & hide the checkbox
    expect(ctrl).not.toContain('Incluir áudio da tela (sem sua voz · 48kHz estéreo)');
    expect(ctrl).not.toContain('Incluir áudio somente desta janela (sem sua voz · 48kHz estéreo)');
    expect(ctrl).toContain('setElementVisibility(els.screenAudioRow, false);');
    expect(ctrl).toContain('const includeAudio = true;');
    expect(ctrl).toContain('isNativeMonitor: isMonitorMode');
    expect(ctrl).toContain('audio.stripLocalMicTracksFromScreenStream(');

    // Refresh updates both monitors & windows in parallel
    expect(ctrl).toContain('await Promise.all([refreshNativeScreensList(), refreshNativeWindowsList()]);');

    // Async race-condition guard: onBeforeStart stops only JS pump while Rust start() stops prior session atomically
    const beforeStart = ctrl.match(/onBeforeStart:\s*\(\) => \{([\s\S]*?)\},\s*onSetPump:/)?.[1] ?? '';
    expect(beforeStart).toContain('if (isCancelled()) throw');
    expect(beforeStart).toContain('stopNativeScreenPump({ stopBackend: false })');
    expect(beforeStart.indexOf('isCancelled()')).toBeLessThan(beforeStart.indexOf('stopNativeScreenPump('));
    expect(beforeStart).not.toContain('stopNativeScreenCapture(');
    // Guard against empty <select> overwriting secondary monitor index with Number('') === 0
    expect(ctrl).toContain("rawMonitorVal !== ''");
  });

  it('configura WebRTC 720p60 de alta nitidez (5.0 Mbps, b=AS:5200, start=3000, min=600, max=5200, L1T1, contentHint=motion)', () => {
    expect(Object.keys(SCREEN_PRESETS)).toEqual(['fast']);
    expect(SCREEN_PRESETS.fast!.width).toBe(1280);
    expect(SCREEN_PRESETS.fast!.height).toBe(720);
    expect(SCREEN_PRESETS.fast!.frameRate).toBe(60);
    expect(SCREEN_PRESETS.fast!.maxBitrate).toBe(5_000_000);
    expect(SCREEN_PRESETS.fast!.degradation).toBe('maintain-resolution');

    const sampleSdp = [
      'v=0',
      'o=- 1 2 IN IP4 127.0.0.1',
      's=-',
      't=0 0',
      'm=audio 9 UDP/TLS/RTP/SAVPF 111',
      'c=IN IP4 0.0.0.0',
      'a=rtpmap:111 opus/48000/2',
      'm=video 9 UDP/TLS/RTP/SAVPF 102',
      'c=IN IP4 0.0.0.0',
      'a=rtpmap:102 H264/90000',
      '',
    ].join('\r\n');
    const enhanced = enhanceSdp(sampleSdp, true, false);
    expect(enhanced).toMatch(/^a=ptime:10$/m);
    expect(enhanced).toMatch(/^a=maxptime:10$/m);
    expect(enhanced).toMatch(/^b=AS:5200$/m);
    expect(enhanced).toContain('x-google-start-bitrate=3000');
    expect(enhanced).toContain('x-google-min-bitrate=600');
    expect(enhanced).toContain('x-google-max-bitrate=5200');

    const rtcSrc = readFileSync(resolve(ROOT, 'packages/core/src/rtc.ts'), 'utf8');
    expect(rtcSrc).toContain("desiredScreenVideo.contentHint === 'detail' ? 'detail' : 'motion'");
    expect(rtcSrc).toContain('desiredScreenVideo.contentHint = targetHint;');
    expect(rtcSrc).toContain("scalabilityMode = 'L1T1'");
  });
});

describe('Desktop-FullScreen-720p60: Pipeline JS native-screen-stream.ts (contentHint=motion, zero fila, start/stop repetido)', () => {
  const origTrackGen = (globalThis as Record<string, unknown>).MediaStreamTrackGenerator;
  const origVideoFrame = (globalThis as Record<string, unknown>).VideoFrame;
  const origMediaStream = (globalThis as Record<string, unknown>).MediaStream;
  const origWebSocket = (globalThis as Record<string, unknown>).WebSocket;

  afterEach(() => {
    (globalThis as Record<string, unknown>).MediaStreamTrackGenerator = origTrackGen;
    (globalThis as Record<string, unknown>).VideoFrame = origVideoFrame;
    (globalThis as Record<string, unknown>).MediaStream = origMediaStream;
    (globalThis as Record<string, unknown>).WebSocket = origWebSocket;
    vi.restoreAllMocks();
  });

  function makeI420Packet(seq: number, w: number, h: number): ArrayBuffer {
    const payloadLen = (w * h * 3) >>> 1;
    const ab = new ArrayBuffer(16 + payloadLen);
    const dv = new DataView(ab);
    dv.setUint32(0, 0x34494452, true); // "RDI4"
    dv.setUint32(4, seq, true);
    dv.setUint32(8, w, true);
    dv.setUint32(12, h, true);
    new Uint8Array(ab, 16).fill(128);
    return ab;
  }

  it('aplica contentHint=motion, faz coalescing latest-frame-only sem fila, fecha VideoFrame e tolera 3 ciclos start/stop sem leak', async () => {
    const writtenSeqs: number[] = [];
    let closedFrames = 0;
    let openFrames = 0;
    let wsInstances: Array<{
      binaryType: string;
      onopen: (() => void) | null;
      onmessage: ((ev: MessageEvent) => void) | null;
      onerror: (() => void) | null;
      onclose: ((ev: CloseEvent) => void) | null;
      close: ReturnType<typeof vi.fn>;
    }> = [];

    class MockVideoFrame {
      readonly format: string;
      readonly codedWidth: number;
      readonly codedHeight: number;
      closed = false;
      constructor(_data: Uint8Array, init: { format: string; codedWidth: number; codedHeight: number }) {
        this.format = init.format;
        this.codedWidth = init.codedWidth;
        this.codedHeight = init.codedHeight;
        openFrames += 1;
      }
      close(): void {
        if (!this.closed) {
          this.closed = true;
          closedFrames += 1;
        }
      }
    }

    let pendingWriteResolve: (() => void) | null = null;
    class MockTrackGen {
      kind = 'video';
      readyState: MediaStreamTrackState = 'live';
      contentHint = '';
      writable = {
        getWriter: () => ({
          write: vi.fn(async (vf: MockVideoFrame) => {
            writtenSeqs.push(vf.codedWidth);
            if (pendingWriteResolve === null && writtenSeqs.length === 1) {
              await new Promise<void>((res) => {
                pendingWriteResolve = res;
              });
            }
          }),
          close: vi.fn(async () => {}),
        }),
      };
      stop(): void {
        this.readyState = 'ended';
      }
    }

    class MockMediaStream {
      private tracks: unknown[];
      constructor(tracks: unknown[] = []) {
        this.tracks = [...tracks];
      }
      getTracks() {
        return [...this.tracks];
      }
      getVideoTracks() {
        return this.tracks.filter((t) => (t as { kind?: string }).kind === 'video');
      }
      getAudioTracks() {
        return this.tracks.filter((t) => (t as { kind?: string }).kind === 'audio');
      }
    }

    class MockWebSocket {
      binaryType = 'blob';
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      close = vi.fn();
      constructor(_url: string) {
        wsInstances.push(this);
      }
    }

    (globalThis as Record<string, unknown>).MediaStreamTrackGenerator = MockTrackGen;
    (globalThis as Record<string, unknown>).VideoFrame = MockVideoFrame;
    (globalThis as Record<string, unknown>).MediaStream = MockMediaStream;
    (globalThis as Record<string, unknown>).WebSocket = MockWebSocket;

    const fakeBridge = {
      platform: 'desktop',
      startNativeScreenCapture: vi.fn(async () => ({
        width: 1280,
        height: 720,
        fps: 60,
        backend: 'dxgi',
        hasAudio: false,
        audioSampleRate: 48000,
        audioChannels: 2,
        streamUrl: 'ws://127.0.0.1:41234/?token=test',
        pixelFormat: 'i420',
      })),
      readNativeScreenFrame: vi.fn(async () => makeI420Packet(1, 1280, 720)),
      stopNativeScreenCapture: vi.fn(async () => {}),
    } as unknown as PlatformBridge;

    for (let cycle = 0; cycle < 3; cycle += 1) {
      let pump: { stop(): void } | null = null;
      const res = await buildNativeScreenMediaStream({
        bridge: fakeBridge,
        preset: { width: 1280, height: 720, frameRate: 60 },
        screenIndex: 0,
        windowHwnd: null,
        includeAudio: false,
        onBeforeStart: () => {},
        onSetPump: (p) => {
          pump = p;
        },
        onCaptureEnded: () => {},
      });

      expect(res.hasAudio).toBe(false);
      expect(res.stream.getAudioTracks()).toHaveLength(0);
      expect(res.stream.getVideoTracks()).toHaveLength(1);
      expect(res.stream.getVideoTracks()[0]!.contentHint).toBe('motion');

      const ws = wsInstances.at(-1)!;
      expect(ws.binaryType).toBe('arraybuffer');
      ws.onopen?.();

      if (cycle === 0) {
        // Push 4 frames while write #1 is blocked -> intermediate frames #2 & #3 MUST be coalesced away, leaving only #1 + #4!
        ws.onmessage?.({ data: makeI420Packet(1, 1280, 720) } as MessageEvent);
        ws.onmessage?.({ data: makeI420Packet(2, 640, 360) } as MessageEvent);
        ws.onmessage?.({ data: makeI420Packet(3, 800, 450) } as MessageEvent);
        ws.onmessage?.({ data: makeI420Packet(4, 1280, 720) } as MessageEvent);
        pendingWriteResolve?.();
        pendingWriteResolve = null;
        await new Promise((r) => setTimeout(r, 15));
        expect(writtenSeqs).toEqual([1280, 1280]);
      }

      pump!.stop();
      expect(ws.close).toHaveBeenCalledTimes(1);
      expect(res.stream.getVideoTracks()[0]!.readyState).toBe('ended');
    }

    // Every allocated VideoFrame (including capability probes + rendered frames) was explicitly closed
    expect(closedFrames).toBe(openFrames);
  });
});

describe('Desktop-FullScreen-720p60: Garantias Rust screen_capture.rs (DPI-immune, HDR, GPU VideoProcessor, DXGI recovery, SO_SNDBUF)', () => {
  const rs = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/src/screen_capture.rs'), 'utf8');

  it('implementa matching DPI-immune, DuplicateOutput1 HDR, GPU VideoProcessor, box-filter SIMD, recuperação contínua DXGI, SO_SNDBUF e 0 áudio em monitor', () => {
    // 1. DPI-immune HMONITOR + DeviceName matching
    expect(rs).toContain('pub fn match_dxgi_output_index(');
    expect(rs).toContain('MONITORINFOEXW');
    expect(rs).toContain('szDevice');

    // 2. HDR / 10-bit safe DuplicateOutput1 with BGRA8
    expect(rs).toContain('IDXGIOutput5');
    expect(rs).toContain('DuplicateOutput1');
    expect(rs).toContain('DXGI_FORMAT_B8G8R8A8_UNORM');

    // 3. Hardware GPU D3D11 VideoProcessor scaler with explicit ManuallyDrop COM release + CPU box filter
    expect(rs).toContain('struct GpuVideoScaler');
    expect(rs).toContain('ID3D11VideoProcessor');
    expect(rs).toContain('D3D11_VIDEO_USAGE_OPTIMAL_QUALITY');
    expect(rs).toContain('ManuallyDrop::drop(&mut streams[0].pInputSurface)');
    expect(rs).toContain('pub fn bgra_to_i420_box_filtered(');

    // 4. Continuous DXGI recovery (never stuck in GDI) + LastPresentTime==0 safe + Condvar instant TTFF
    expect(rs).toContain('fn run_gdi_epoch(');
    expect(rs).toContain('frame_info.LastPresentTime == 0');
    expect(rs).toContain('drop(dup_opt.take())');
    expect(rs).toContain('fn wait_for_first_frame(');

    // 5. Loopback WebSocket 2 MiB socket buffers + TCP_NODELAY
    expect(rs).toContain('SO_SNDBUF');
    expect(rs).toContain('SO_RCVBUF');
    expect(rs).toContain('set_nodelay(true)');

    // 6. Desktop Full Screen (self-excluded WASAPI) & Window (target-included WASAPI) without unfiltered system fallback
    expect(rs).toContain('let want_audio = input.include_audio.unwrap_or(false);');
    expect(rs).toContain('PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE');
    expect(rs).toContain('PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE');
    expect(rs).not.toContain('init_legacy_endpoint_loopback_client');
  });
});
