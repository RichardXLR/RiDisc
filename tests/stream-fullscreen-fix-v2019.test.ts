import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildNativeScreenMediaStream,
  convertNv12ToBgrx,
  convertNv12ToRgba,
} from '../packages/ui/src/controllers/native-screen-stream.ts';
import type { PlatformBridge } from '../packages/platform/src/interfaces.ts';
import { readUiControllersSource } from './helpers.ts';

const ROOT = resolve(import.meta.dirname, '..');

describe('Stream Fullscreen Deformation & Bugs Fix v2.0.19 (App .exe + Web)', () => {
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

  it('uses exact BT.709 studio-range coefficients in convertNv12ToRgba and convertNv12ToBgrx without green drift', () => {
    const make2x2Nv12 = (y: number, u: number, v: number): Uint8Array =>
      new Uint8Array([y, y, y, y, u, v]);

    // 1. Neutral mid-grey (Y=126, U=128, V=128) must have zero color tint
    const rgbaGrey = new Uint8ClampedArray(16);
    convertNv12ToRgba(make2x2Nv12(126, 128, 128), 2, 2, rgbaGrey);
    expect(Math.abs(rgbaGrey[0]! - rgbaGrey[1]!)).toBeLessThanOrEqual(1);
    expect(Math.abs(rgbaGrey[2]! - rgbaGrey[1]!)).toBeLessThanOrEqual(1);
    expect(rgbaGrey[3]).toBe(255);

    // 2. BT.709 pure red (R=255, G=0, B=0 -> Y=63, U=102, V=240)
    const rgbaRed = new Uint8ClampedArray(16);
    convertNv12ToRgba(make2x2Nv12(63, 102, 240), 2, 2, rgbaRed);
    expect(rgbaRed[0]).toBeGreaterThanOrEqual(248);
    expect(rgbaRed[1]).toBeLessThanOrEqual(8);
    expect(rgbaRed[2]).toBeLessThanOrEqual(8);

    // 3. BT.709 pure blue (R=0, G=0, B=255 -> Y=32, U=240, V=118) in BGRX order
    const bgrxBlue = new Uint8Array(16);
    convertNv12ToBgrx(make2x2Nv12(32, 240, 118), 2, 2, bgrxBlue);
    expect(bgrxBlue[0]).toBeGreaterThanOrEqual(248); // B
    expect(bgrxBlue[1]).toBeLessThanOrEqual(8); // G
    expect(bgrxBlue[2]).toBeLessThanOrEqual(8); // R
    expect(bgrxBlue[3]).toBe(255); // X
  });

  it('declares explicit BT.709 colorSpace on NV12 VideoFrames and BT.601 on I420 VideoFrames', async () => {
    const capturedInits: Array<{ format: string; colorSpace?: Record<string, unknown> }> = [];

    class MockVideoFrame {
      constructor(
        _data: Uint8Array,
        init: {
          format: string;
          codedWidth: number;
          codedHeight: number;
          colorSpace?: Record<string, unknown>;
        }
      ) {
        if (init.codedWidth > 2) {
          capturedInits.push({ format: init.format, colorSpace: init.colorSpace });
        }
      }
      close(): void {}
    }

    class MockTrackGen {
      kind = 'video';
      readyState: MediaStreamTrackState = 'live';
      contentHint = '';
      writable = {
        getWriter: () => ({
          write: vi.fn(async () => {}),
          close: vi.fn(async () => {}),
        }),
      };
      stop(): void {
        this.readyState = 'ended';
      }
    }

    class MockMediaStream {
      tracks: unknown[];
      constructor(tracks: unknown[] = []) {
        this.tracks = [...tracks];
      }
      getTracks() {
        return [...this.tracks];
      }
      getVideoTracks() {
        return this.tracks;
      }
      getAudioTracks() {
        return [];
      }
    }

    let wsInstance: {
      binaryType: string;
      onopen: (() => void) | null;
      onmessage: ((ev: MessageEvent) => void) | null;
      onclose: ((ev: CloseEvent) => void) | null;
      close: ReturnType<typeof vi.fn>;
    } | null = null;
    class MockWebSocket {
      binaryType = 'blob';
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      close = vi.fn();
      constructor() {
        wsInstance = this;
      }
    }

    (globalThis as Record<string, unknown>).MediaStreamTrackGenerator = MockTrackGen;
    (globalThis as Record<string, unknown>).VideoFrame = MockVideoFrame;
    (globalThis as Record<string, unknown>).MediaStream = MockMediaStream;
    (globalThis as Record<string, unknown>).WebSocket = MockWebSocket;

    const makePacket = (magic: number, seq: number, w: number, h: number): ArrayBuffer => {
      const ab = new ArrayBuffer(16 + ((w * h * 3) >>> 1));
      const dv = new DataView(ab);
      dv.setUint32(0, magic, true);
      dv.setUint32(4, seq, true);
      dv.setUint32(8, w, true);
      dv.setUint32(12, h, true);
      return ab;
    };

    let pumpHandle: { stop(): void } | null = null;
    const bridge = {
      platform: 'desktop',
      startNativeScreenCapture: vi.fn(async () => ({
        width: 16,
        height: 16,
        fps: 60,
        backend: 'dxgi',
        hasAudio: false,
        audioSampleRate: 48000,
        audioChannels: 2,
        streamUrl: 'ws://127.0.0.1:41234/?token=test',
        pixelFormat: 'nv12' as const,
      })),
      readNativeScreenFrame: vi.fn(async () => new ArrayBuffer(0)),
      stopNativeScreenCapture: vi.fn(async () => {}),
    } as unknown as PlatformBridge;

    await buildNativeScreenMediaStream({
      bridge,
      preset: { width: 1920, height: 1080, frameRate: 60 },
      screenIndex: 0,
      includeAudio: false,
      onBeforeStart: () => {},
      onSetPump: (p) => {
        pumpHandle = p;
      },
      onCaptureEnded: () => {},
    });

    expect(wsInstance).not.toBeNull();
    wsInstance!.onopen?.();
    wsInstance!.onmessage?.({ data: makePacket(0x324e4452, 1, 16, 16) } as MessageEvent);
    await Promise.resolve();
    await Promise.resolve();
    wsInstance!.onmessage?.({ data: makePacket(0x34494452, 2, 16, 16) } as MessageEvent);
    await Promise.resolve();
    await Promise.resolve();
    pumpHandle?.stop();

    const nv12Init = capturedInits.find((x) => x.format === 'NV12');
    const i420Init = capturedInits.find((x) => x.format === 'I420');
    expect(nv12Init?.colorSpace).toEqual({
      primaries: 'bt709',
      transfer: 'bt709',
      matrix: 'bt709',
      fullRange: false,
    });
    expect(i420Init?.colorSpace).toEqual({
      primaries: 'smpte170m',
      transfer: 'smpte170m',
      matrix: 'smpte170m',
      fullRange: false,
    });
  });

  it('enforces fullscreen lifecycle, Desktop setWindowFullscreen sync, Escape/Minimizar/stream-end auto-exit, and idle HUD/cursor hide in app-controller.ts', () => {
    const ctrl = readUiControllersSource();
    const platformIfaces = readFileSync(resolve(ROOT, 'packages/platform/src/interfaces.ts'), 'utf8');
    const desktopBridge = readFileSync(resolve(ROOT, 'packages/platform/src/desktop.ts'), 'utf8');

    // Platform bridge contract
    expect(platformIfaces).toContain('setWindowFullscreen?(fullscreen: boolean): Promise<boolean>;');
    expect(desktopBridge).toContain("invoke<boolean>('set_window_fullscreen', { fullscreen })");

    // Fullscreen state machine + button text/aria + title anti-mirror marker set BEFORE entering
    expect(ctrl).toContain("const FULLSCREEN_DOC_TITLE = 'RiDisc — Tela Cheia';");
    expect(ctrl).toContain('function isTheaterFullscreen(): boolean');
    expect(ctrl).toContain("els.btnStreamFullscreen.textContent = active ? 'Sair da tela cheia' : 'Tela cheia';");
    expect(ctrl).toContain("els.btnStreamFullscreen.setAttribute('aria-pressed', String(active));");
    expect(ctrl).toContain("bridge.platform === 'desktop' && typeof bridge.setWindowFullscreen === 'function'");
    expect(ctrl).toContain("document.addEventListener('fullscreenchange', onDocFullscreenChange);");
    expect(ctrl).toContain("document.addEventListener('webkitfullscreenchange', onDocFullscreenChange);");

    // Auto-exit guards on Minimize, Escape, renderVoiceStage stream-end/leave, and destroy
    const autoExitMatches = ctrl.match(/if\s*\(isTheaterFullscreen\(\)\)\s*\{\s*(?:e\.preventDefault\(\);\s*)?void exitTheaterFullscreen\(\);/g);
    expect(autoExitMatches?.length ?? 0).toBeGreaterThanOrEqual(5);

    // Desktop + coarse pointer idle auto-hide + hover protection + cursor-idle
    expect(ctrl).toContain('function isPointerHoveringTheaterChrome(): boolean');
    expect(ctrl).toContain("els.screenTheater.classList.toggle('cursor-idle', !visible && fsActive);");
    expect(ctrl).toContain('const delayMs = isCoarsePointer() ? 3500 : 2200;');
    expect(ctrl).toContain("els.screenTheater.addEventListener('pointermove', wakeTheaterControlsOnPointerMove");
  });

  it('enforces modular CSS fullscreen contracts (leaving base styles.css untouched), Rust native fullscreen + anti-loopback contracts, and SW v2.0.19', () => {
    const baseStyles = readFileSync(resolve(ROOT, 'packages/ui/src/styles.css'), 'utf8');
    const cinematic = readFileSync(resolve(ROOT, 'packages/ui/src/styles/cinematic-motion.css'), 'utf8');
    const layout = readFileSync(resolve(ROOT, 'packages/ui/src/styles/layout-typography.css'), 'utf8');
    const motion = readFileSync(resolve(ROOT, 'packages/ui/src/styles/motion-responsive.css'), 'utf8');
    const tokens = readFileSync(resolve(ROOT, 'packages/ui/src/styles/tokens-glass.css'), 'utf8');
    const sw = readFileSync(resolve(ROOT, 'apps/web/public/sw.js'), 'utf8');
    const commandsRs = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/src/commands.rs'), 'utf8');
    const libRs = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/src/lib.rs'), 'utf8');
    const screenCaptureRs = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/src/screen_capture.rs'), 'utf8');

    // Base styles.css MUST remain untouched
    expect(baseStyles).not.toContain('is-theater-fullscreen');
    expect(baseStyles).not.toContain('cursor-idle');

    // Modular CSS rules
    expect(cinematic).toMatch(/#screen-theater:fullscreen,[\s\S]*?#screen-theater\.is-theater-fullscreen\s*\{[\s\S]*?animation:\s*none\s*!important;[\s\S]*?transform:\s*none\s*!important;/);
    expect(layout).toContain('.screen-theater.is-theater-fullscreen');
    expect(layout).toContain('width: 100vw !important;');
    expect(layout).toContain('height: 100vh !important;');
    expect(layout).toContain('cursor: none;');
    expect(motion).toContain('.screen-theater:fullscreen:not(.controls-visible):not(:focus-within):hover .theater-topbar');
    expect(tokens).toContain('backdrop-filter: none !important;');

    // Rust Tauri fullscreen sync + DXGI anti-feedback contracts
    expect(commandsRs).toContain('pub async fn set_window_fullscreen(');
    expect(commandsRs).toContain('window_was_maximized');
    expect(libRs).toContain('commands::set_window_fullscreen');
    expect(screenCaptureRs).toContain('pub fn is_ridisc_fullscreen_title(');
    expect(screenCaptureRs).toContain('fn is_monitor_covered_by_ridisc_fullscreen(');

    // SW v2.0.19
    expect(sw).toContain("const CACHE_NAME = 'ridisc-web-v2.1.0';");
  });
});
