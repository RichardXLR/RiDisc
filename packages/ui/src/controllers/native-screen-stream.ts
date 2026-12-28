// Lazy-loaded Windows Desktop Native Screen & Window Capture MediaStream builder.
// Imported ONLY via `await import('./controllers/native-screen-stream.js')` when
// `hasNativeScreenCapture()` is true, keeping ~25-30 kB out of the Web initial bundle.

import type { ScreenPresetConfig } from '@ridisc/core';
import type { PlatformBridge } from '@ridisc/platform';

export interface NativeScreenPumpHandle {
  stop(): void;
}

export interface BuildNativeScreenStreamOptions {
  bridge: PlatformBridge;
  preset: Pick<ScreenPresetConfig, 'width' | 'height' | 'frameRate'>;
  screenIndex?: number;
  windowHwnd?: number | null;
  includeAudio: boolean;
  contentHint?: 'motion' | 'detail';
  onBeforeStart: () => void;
  isCancelled?: () => boolean;
  onSetPump: (pump: NativeScreenPumpHandle) => void;
  onCaptureEnded: () => void;
}

export interface NativeScreenStreamResult {
  stream: MediaStream;
  backend: string;
  hasAudio: boolean;
}

type ExtendedNativeScreenSession = Awaited<
  ReturnType<NonNullable<PlatformBridge['startNativeScreenCapture']>>
> & {
  streamUrl?: string | null;
  pixelFormat?: 'nv12' | 'i420' | 'bgra' | string;
};

type TrackGenCtor = new (init: { kind: 'video' }) => MediaStreamTrack & {
  writable: WritableStream<unknown>;
};

type VideoFrameColorSpaceInit = {
  primaries?: string;
  transfer?: string;
  matrix?: string;
  fullRange?: boolean;
};

type VideoFrameCtor = new (
  data: Uint8Array,
  init: {
    format: string;
    codedWidth: number;
    codedHeight: number;
    timestamp: number;
    duration?: number;
    colorSpace?: VideoFrameColorSpaceInit;
  }
) => { close(): void };

const NV12_BT709_COLOR_SPACE: VideoFrameColorSpaceInit = {
  primaries: 'bt709',
  transfer: 'bt709',
  matrix: 'bt709',
  fullRange: false,
};

const I420_BT601_COLOR_SPACE: VideoFrameColorSpaceInit = {
  primaries: 'smpte170m',
  transfer: 'smpte170m',
  matrix: 'smpte170m',
  fullRange: false,
};

const FRAME_MAGIC_BGRA = 0x52445346; // "RDSF" (legacy BGRA)
const FRAME_MAGIC_I420 = 0x34494452; // "RDI4" (native I420 planar YUV420)
const FRAME_MAGIC_NV12 = 0x324e4452; // "RDN2" (native GPU NV12 semi-planar YUV420)
const AUDIO_MAGIC_PCM = 0x41534452; // "RDSA" (WASAPI loopback f32 PCM)

let cachedVideoFrameCaps: {
  trackGen: TrackGenCtor | undefined;
  videoFrame: VideoFrameCtor | undefined;
  nv12: boolean;
  i420: boolean;
  bgrx: boolean;
} | null = null;

function probeVideoFrameCaps(g: {
  MediaStreamTrackGenerator?: TrackGenCtor;
  VideoFrame?: VideoFrameCtor;
}): { nv12: boolean; i420: boolean; bgrx: boolean } {
  if (
    cachedVideoFrameCaps &&
    cachedVideoFrameCaps.trackGen === g.MediaStreamTrackGenerator &&
    cachedVideoFrameCaps.videoFrame === g.VideoFrame
  ) {
    return {
      nv12: cachedVideoFrameCaps.nv12,
      i420: cachedVideoFrameCaps.i420,
      bgrx: cachedVideoFrameCaps.bgrx,
    };
  }
  let nv12 = false;
  let i420 = false;
  let bgrx = false;
  if (typeof g.MediaStreamTrackGenerator === 'function' && typeof g.VideoFrame === 'function') {
    try {
      const probeNv12 = new g.VideoFrame(new Uint8Array(6), {
        format: 'NV12',
        codedWidth: 2,
        codedHeight: 2,
        timestamp: 0,
      });
      probeNv12.close();
      nv12 = true;
    } catch {
      nv12 = false;
    }
    try {
      const probeI420 = new g.VideoFrame(new Uint8Array(6), {
        format: 'I420',
        codedWidth: 2,
        codedHeight: 2,
        timestamp: 0,
      });
      probeI420.close();
      i420 = true;
    } catch {
      i420 = false;
    }
    try {
      const probeBgrx = new g.VideoFrame(new Uint8Array(16), {
        format: 'BGRX',
        codedWidth: 2,
        codedHeight: 2,
        timestamp: 0,
      });
      probeBgrx.close();
      bgrx = true;
    } catch {
      bgrx = false;
    }
  }
  cachedVideoFrameCaps = {
    trackGen: g.MediaStreamTrackGenerator,
    videoFrame: g.VideoFrame,
    nv12,
    i420,
    bgrx,
  };
  return { nv12, i420, bgrx };
}

export function convertNv12ToRgba(
  nv12: Uint8Array,
  w: number,
  h: number,
  rgba: Uint8ClampedArray
): void {
  const ySize = w * h;
  const halfW = w >>> 1;
  const halfH = h >>> 1;
  const out32 = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.byteLength >>> 2);
  for (let by = 0; by < halfH; by += 1) {
    const yRow0 = (by << 1) * w;
    const yRow1 = yRow0 + w;
    const uvRow = ySize + by * w;
    for (let bx = 0; bx < halfW; bx += 1) {
      const x0 = bx << 1;
      const uvOff = uvRow + x0;
      const uVal = (nv12[uvOff]! | 0) - 128;
      const vVal = (nv12[uvOff + 1]! | 0) - 128;
      // Exact BT.709 studio-range (16..235) matrix matching Rust D3D11 GpuVideoScaler NV12 output
      const rAdd = 459 * vVal + 128;
      const gAdd = -55 * uVal - 136 * vVal + 128;
      const bAdd = 541 * uVal + 128;

      let c = 298 * ((nv12[yRow0 + x0]! | 0) - 16);
      let r = (c + rAdd) >> 8;
      let gv = (c + gAdd) >> 8;
      let b = (c + bAdd) >> 8;
      out32[yRow0 + x0] =
        0xff000000 |
        ((b < 0 ? 0 : b > 255 ? 255 : b) << 16) |
        ((gv < 0 ? 0 : gv > 255 ? 255 : gv) << 8) |
        (r < 0 ? 0 : r > 255 ? 255 : r);

      c = 298 * ((nv12[yRow0 + x0 + 1]! | 0) - 16);
      r = (c + rAdd) >> 8;
      gv = (c + gAdd) >> 8;
      b = (c + bAdd) >> 8;
      out32[yRow0 + x0 + 1] =
        0xff000000 |
        ((b < 0 ? 0 : b > 255 ? 255 : b) << 16) |
        ((gv < 0 ? 0 : gv > 255 ? 255 : gv) << 8) |
        (r < 0 ? 0 : r > 255 ? 255 : r);

      c = 298 * ((nv12[yRow1 + x0]! | 0) - 16);
      r = (c + rAdd) >> 8;
      gv = (c + gAdd) >> 8;
      b = (c + bAdd) >> 8;
      out32[yRow1 + x0] =
        0xff000000 |
        ((b < 0 ? 0 : b > 255 ? 255 : b) << 16) |
        ((gv < 0 ? 0 : gv > 255 ? 255 : gv) << 8) |
        (r < 0 ? 0 : r > 255 ? 255 : r);

      c = 298 * ((nv12[yRow1 + x0 + 1]! | 0) - 16);
      r = (c + rAdd) >> 8;
      gv = (c + gAdd) >> 8;
      b = (c + bAdd) >> 8;
      out32[yRow1 + x0 + 1] =
        0xff000000 |
        ((b < 0 ? 0 : b > 255 ? 255 : b) << 16) |
        ((gv < 0 ? 0 : gv > 255 ? 255 : gv) << 8) |
        (r < 0 ? 0 : r > 255 ? 255 : r);
    }
  }
}

export function convertNv12ToBgrx(
  nv12: Uint8Array,
  w: number,
  h: number,
  bgrx: Uint8Array
): void {
  const ySize = w * h;
  const halfW = w >>> 1;
  const halfH = h >>> 1;
  const out32 = new Uint32Array(bgrx.buffer, bgrx.byteOffset, bgrx.byteLength >>> 2);
  for (let by = 0; by < halfH; by += 1) {
    const yRow0 = (by << 1) * w;
    const yRow1 = yRow0 + w;
    const uvRow = ySize + by * w;
    for (let bx = 0; bx < halfW; bx += 1) {
      const x0 = bx << 1;
      const uvOff = uvRow + x0;
      const uVal = (nv12[uvOff]! | 0) - 128;
      const vVal = (nv12[uvOff + 1]! | 0) - 128;
      // Exact BT.709 studio-range (16..235) matrix matching Rust D3D11 GpuVideoScaler NV12 output
      const rAdd = 459 * vVal + 128;
      const gAdd = -55 * uVal - 136 * vVal + 128;
      const bAdd = 541 * uVal + 128;

      let c = 298 * ((nv12[yRow0 + x0]! | 0) - 16);
      let r = (c + rAdd) >> 8;
      let gv = (c + gAdd) >> 8;
      let b = (c + bAdd) >> 8;
      out32[yRow0 + x0] =
        0xff000000 |
        ((r < 0 ? 0 : r > 255 ? 255 : r) << 16) |
        ((gv < 0 ? 0 : gv > 255 ? 255 : gv) << 8) |
        (b < 0 ? 0 : b > 255 ? 255 : b);

      c = 298 * ((nv12[yRow0 + x0 + 1]! | 0) - 16);
      r = (c + rAdd) >> 8;
      gv = (c + gAdd) >> 8;
      b = (c + bAdd) >> 8;
      out32[yRow0 + x0 + 1] =
        0xff000000 |
        ((r < 0 ? 0 : r > 255 ? 255 : r) << 16) |
        ((gv < 0 ? 0 : gv > 255 ? 255 : gv) << 8) |
        (b < 0 ? 0 : b > 255 ? 255 : b);

      c = 298 * ((nv12[yRow1 + x0]! | 0) - 16);
      r = (c + rAdd) >> 8;
      gv = (c + gAdd) >> 8;
      b = (c + bAdd) >> 8;
      out32[yRow1 + x0] =
        0xff000000 |
        ((r < 0 ? 0 : r > 255 ? 255 : r) << 16) |
        ((gv < 0 ? 0 : gv > 255 ? 255 : gv) << 8) |
        (b < 0 ? 0 : b > 255 ? 255 : b);

      c = 298 * ((nv12[yRow1 + x0 + 1]! | 0) - 16);
      r = (c + rAdd) >> 8;
      gv = (c + gAdd) >> 8;
      b = (c + bAdd) >> 8;
      out32[yRow1 + x0 + 1] =
        0xff000000 |
        ((r < 0 ? 0 : r > 255 ? 255 : r) << 16) |
        ((gv < 0 ? 0 : gv > 255 ? 255 : gv) << 8) |
        (b < 0 ? 0 : b > 255 ? 255 : b);
    }
  }
}

function convertI420ToRgba(
  i420: Uint8Array,
  w: number,
  h: number,
  rgba: Uint8ClampedArray
): void {
  const ySize = w * h;
  const halfW = w >>> 1;
  const halfH = h >>> 1;
  const uOff = ySize;
  const vOff = ySize + halfW * halfH;
  const out32 = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.byteLength >>> 2);
  for (let by = 0; by < halfH; by += 1) {
    const yRow0 = (by << 1) * w;
    const yRow1 = yRow0 + w;
    const uvRow = by * halfW;
    for (let bx = 0; bx < halfW; bx += 1) {
      const x0 = bx << 1;
      const uvIdx = uvRow + bx;
      const uVal = (i420[uOff + uvIdx]! | 0) - 128;
      const vVal = (i420[vOff + uvIdx]! | 0) - 128;
      const rAdd = 409 * vVal + 128;
      const gAdd = -100 * uVal - 208 * vVal + 128;
      const bAdd = 516 * uVal + 128;

      let c = 298 * ((i420[yRow0 + x0]! | 0) - 16);
      let r = (c + rAdd) >> 8;
      let gv = (c + gAdd) >> 8;
      let b = (c + bAdd) >> 8;
      out32[yRow0 + x0] =
        0xff000000 |
        ((b < 0 ? 0 : b > 255 ? 255 : b) << 16) |
        ((gv < 0 ? 0 : gv > 255 ? 255 : gv) << 8) |
        (r < 0 ? 0 : r > 255 ? 255 : r);

      c = 298 * ((i420[yRow0 + x0 + 1]! | 0) - 16);
      r = (c + rAdd) >> 8;
      gv = (c + gAdd) >> 8;
      b = (c + bAdd) >> 8;
      out32[yRow0 + x0 + 1] =
        0xff000000 |
        ((b < 0 ? 0 : b > 255 ? 255 : b) << 16) |
        ((gv < 0 ? 0 : gv > 255 ? 255 : gv) << 8) |
        (r < 0 ? 0 : r > 255 ? 255 : r);

      c = 298 * ((i420[yRow1 + x0]! | 0) - 16);
      r = (c + rAdd) >> 8;
      gv = (c + gAdd) >> 8;
      b = (c + bAdd) >> 8;
      out32[yRow1 + x0] =
        0xff000000 |
        ((b < 0 ? 0 : b > 255 ? 255 : b) << 16) |
        ((gv < 0 ? 0 : gv > 255 ? 255 : gv) << 8) |
        (r < 0 ? 0 : r > 255 ? 255 : r);

      c = 298 * ((i420[yRow1 + x0 + 1]! | 0) - 16);
      r = (c + rAdd) >> 8;
      gv = (c + gAdd) >> 8;
      b = (c + bAdd) >> 8;
      out32[yRow1 + x0 + 1] =
        0xff000000 |
        ((b < 0 ? 0 : b > 255 ? 255 : b) << 16) |
        ((gv < 0 ? 0 : gv > 255 ? 255 : gv) << 8) |
        (r < 0 ? 0 : r > 255 ? 255 : r);
    }
  }
}

function convertI420ToBgrx(
  i420: Uint8Array,
  w: number,
  h: number,
  bgrx: Uint8Array
): void {
  const ySize = w * h;
  const halfW = w >>> 1;
  const halfH = h >>> 1;
  const uOff = ySize;
  const vOff = ySize + halfW * halfH;
  const out32 = new Uint32Array(bgrx.buffer, bgrx.byteOffset, bgrx.byteLength >>> 2);
  for (let by = 0; by < halfH; by += 1) {
    const yRow0 = (by << 1) * w;
    const yRow1 = yRow0 + w;
    const uvRow = by * halfW;
    for (let bx = 0; bx < halfW; bx += 1) {
      const x0 = bx << 1;
      const uvIdx = uvRow + bx;
      const uVal = (i420[uOff + uvIdx]! | 0) - 128;
      const vVal = (i420[vOff + uvIdx]! | 0) - 128;
      const rAdd = 409 * vVal + 128;
      const gAdd = -100 * uVal - 208 * vVal + 128;
      const bAdd = 516 * uVal + 128;

      let c = 298 * ((i420[yRow0 + x0]! | 0) - 16);
      let r = (c + rAdd) >> 8;
      let gv = (c + gAdd) >> 8;
      let b = (c + bAdd) >> 8;
      out32[yRow0 + x0] =
        0xff000000 |
        ((r < 0 ? 0 : r > 255 ? 255 : r) << 16) |
        ((gv < 0 ? 0 : gv > 255 ? 255 : gv) << 8) |
        (b < 0 ? 0 : b > 255 ? 255 : b);

      c = 298 * ((i420[yRow0 + x0 + 1]! | 0) - 16);
      r = (c + rAdd) >> 8;
      gv = (c + gAdd) >> 8;
      b = (c + bAdd) >> 8;
      out32[yRow0 + x0 + 1] =
        0xff000000 |
        ((r < 0 ? 0 : r > 255 ? 255 : r) << 16) |
        ((gv < 0 ? 0 : gv > 255 ? 255 : gv) << 8) |
        (b < 0 ? 0 : b > 255 ? 255 : b);

      c = 298 * ((i420[yRow1 + x0]! | 0) - 16);
      r = (c + rAdd) >> 8;
      gv = (c + gAdd) >> 8;
      b = (c + bAdd) >> 8;
      out32[yRow1 + x0] =
        0xff000000 |
        ((r < 0 ? 0 : r > 255 ? 255 : r) << 16) |
        ((gv < 0 ? 0 : gv > 255 ? 255 : gv) << 8) |
        (b < 0 ? 0 : b > 255 ? 255 : b);

      c = 298 * ((i420[yRow1 + x0 + 1]! | 0) - 16);
      r = (c + rAdd) >> 8;
      gv = (c + gAdd) >> 8;
      b = (c + bAdd) >> 8;
      out32[yRow1 + x0 + 1] =
        0xff000000 |
        ((r < 0 ? 0 : r > 255 ? 255 : r) << 16) |
        ((gv < 0 ? 0 : gv > 255 ? 255 : gv) << 8) |
        (b < 0 ? 0 : b > 255 ? 255 : b);
    }
  }
}

export async function buildNativeScreenMediaStream(
  opts: BuildNativeScreenStreamOptions
): Promise<NativeScreenStreamResult> {
  const { bridge, preset } = opts;
  if (!bridge.startNativeScreenCapture || !bridge.readNativeScreenFrame) {
    throw new Error('Captura nativa indisponível.');
  }

  const maxWidth = Math.min(3840, Math.max(320, preset.width || 1280));
  const maxHeight = Math.min(2160, Math.max(240, preset.height || 720));
  const fps = Math.min(120, Math.max(30, preset.frameRate || 60));

  opts.onBeforeStart();
  const session = (await bridge.startNativeScreenCapture({
    screenIndex: opts.screenIndex,
    windowHwnd: opts.windowHwnd ?? null,
    maxWidth,
    maxHeight,
    fps,
    includeAudio: opts.includeAudio,
  })) as ExtendedNativeScreenSession;
  if (opts.isCancelled?.()) {
    await bridge.stopNativeScreenCapture?.().catch(() => {});
    throw new DOMException('Captura cancelada.', 'AbortError');
  }

  const width = session.width;
  const height = session.height;
  const targetFps = Math.min(120, Math.max(15, session.fps || fps));
  const frameIntervalMs = Math.max(8, Math.floor(1000 / targetFps));
  const resolvedContentHint: 'motion' | 'detail' =
    opts.contentHint === 'detail' ? 'detail' : 'motion';

  type NativeVideoFormat = 'nv12' | 'i420' | 'bgra';

  let stopped = false;
  let ended = false;
  const notifyEnded = (): void => {
    if (stopped || ended) return;
    ended = true;
    opts.onCaptureEnded();
  };
  // An empty 16-byte frame header is normal on a static desktop. Only the
  // explicit RDSEND packet means that the IPC capture source was closed.
  const isSourceClosed = (packet: ArrayBuffer): boolean => {
    if (packet?.byteLength !== 6) return false;
    const bytes = new Uint8Array(packet);
    return String.fromCharCode(...bytes) === 'RDSEND';
  };
  let lastSeq = 0;
  let writtenSeq = 0;
  let lastFrameFormat: NativeVideoFormat | null = null;
  let lastFrameBytes: Uint8Array | null = null;
  let lastFrameW = width;
  let lastFrameH = height;
  let lastWriteAt = 0;
  let writingFrame = false;
  let localWs: WebSocket | null = null;
  let wsConnectTimer: ReturnType<typeof setTimeout> | null = null;
  let firstFrameSeedTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let ipcFallbackStarted = false;

  const g = globalThis as unknown as {
    MediaStreamTrackGenerator?: TrackGenCtor;
    VideoFrame?: VideoFrameCtor;
  };

  const {
    nv12: supportsNv12VideoFrame,
    i420: supportsI420VideoFrame,
    bgrx: supportsBgrxVideoFrame,
  } = probeVideoFrameCaps(g);

  let videoTrack: MediaStreamTrack;
  let pushVideoFrame: (
    format: NativeVideoFormat,
    data: Uint8Array,
    w: number,
    h: number
  ) => Promise<void>;
  let cleanupVideo: () => void;

  if (
    (supportsNv12VideoFrame || supportsI420VideoFrame || supportsBgrxVideoFrame) &&
    g.MediaStreamTrackGenerator &&
    g.VideoFrame
  ) {
    const TrackGen = g.MediaStreamTrackGenerator;
    const VFrame = g.VideoFrame;
    const generator = new TrackGen({ kind: 'video' });
    const writer = generator.writable.getWriter();
    const baseMicros = performance.now() * 1000;
    const frameDurMicros = Math.round(1_000_000 / targetFps);
    let lastFrameTsMicros = -1;
    let scratchBgrx: Uint8Array | null = null;
    videoTrack = generator;
    try {
      videoTrack.contentHint = resolvedContentHint;
    } catch {
      // ignore
    }

    pushVideoFrame = async (
      format: NativeVideoFormat,
      data: Uint8Array,
      w: number,
      h: number
    ): Promise<void> => {
      if (stopped || videoTrack.readyState === 'ended') return;
      if (w < 2 || h < 2) return;
      const rawTs = Math.max(0, Math.round(performance.now() * 1000 - baseMicros));
      const ts = rawTs <= lastFrameTsMicros ? lastFrameTsMicros + 1 : rawTs;
      lastFrameTsMicros = ts;

      let vf: { close(): void } | null = null;
      if (format === 'nv12') {
        const expected = (w * h * 3) >>> 1;
        if ((w & 1) !== 0 || (h & 1) !== 0 || data.byteLength < expected) return;
        if (supportsNv12VideoFrame) {
          // Zero-copy GPU NV12 direct handoff to WebCodecs / Media Foundation HW encoder
          // Explicitly declare BT.709 studio range matching D3D11 GpuVideoScaler (prevents BT.601 green shift)
          try {
            vf = new VFrame(data, {
              format: 'NV12',
              codedWidth: w,
              codedHeight: h,
              timestamp: ts,
              duration: frameDurMicros,
              colorSpace: NV12_BT709_COLOR_SPACE,
            });
          } catch {
            vf = new VFrame(data, {
              format: 'NV12',
              codedWidth: w,
              codedHeight: h,
              timestamp: ts,
              duration: frameDurMicros,
            });
          }
        } else if (supportsBgrxVideoFrame) {
          const needed = w * h * 4;
          if (!scratchBgrx || scratchBgrx.byteLength !== needed) {
            scratchBgrx = new Uint8Array(needed);
          }
          convertNv12ToBgrx(data, w, h, scratchBgrx);
          vf = new VFrame(scratchBgrx, {
            format: 'BGRX',
            codedWidth: w,
            codedHeight: h,
            timestamp: ts,
            duration: frameDurMicros,
          });
        }
      } else if (format === 'i420') {
        const expected = (w * h * 3) >>> 1;
        if ((w & 1) !== 0 || (h & 1) !== 0 || data.byteLength < expected) return;
        if (supportsI420VideoFrame) {
          try {
            vf = new VFrame(data, {
              format: 'I420',
              codedWidth: w,
              codedHeight: h,
              timestamp: ts,
              duration: frameDurMicros,
              colorSpace: I420_BT601_COLOR_SPACE,
            });
          } catch {
            vf = new VFrame(data, {
              format: 'I420',
              codedWidth: w,
              codedHeight: h,
              timestamp: ts,
              duration: frameDurMicros,
            });
          }
        } else if (supportsBgrxVideoFrame) {
          const needed = w * h * 4;
          if (!scratchBgrx || scratchBgrx.byteLength !== needed) {
            scratchBgrx = new Uint8Array(needed);
          }
          convertI420ToBgrx(data, w, h, scratchBgrx);
          vf = new VFrame(scratchBgrx, {
            format: 'BGRX',
            codedWidth: w,
            codedHeight: h,
            timestamp: ts,
            duration: frameDurMicros,
          });
        }
      } else {
        const expected = w * h * 4;
        if (data.byteLength < expected || !supportsBgrxVideoFrame) return;
        vf = new VFrame(data, {
          format: 'BGRX',
          codedWidth: w,
          codedHeight: h,
          timestamp: ts,
          duration: frameDurMicros,
        });
      }

      if (!vf) return;
      try {
        await writer.write(vf);
      } finally {
        vf.close();
      }
    };
    cleanupVideo = () => {
      scratchBgrx = null;
      void writer.close().catch(() => {});
    };
  } else {
    // Dynamic-resize Canvas fallback (supports NV12, I420 and BGRA + window resizes)
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      await bridge.stopNativeScreenCapture?.().catch(() => {});
      throw new Error('Contexto 2D indisponível para captura de tela.');
    }
    let imgData: ImageData | null = ctx.createImageData(width, height);
    const canvasStream = canvas.captureStream(targetFps);
    const track = canvasStream.getVideoTracks()[0];
    if (!track) {
      imgData = null;
      canvas.width = 0;
      canvas.height = 0;
      await bridge.stopNativeScreenCapture?.().catch(() => {});
      throw new Error('Falha ao criar faixa de vídeo da captura nativa.');
    }
    videoTrack = track;
    try {
      videoTrack.contentHint = resolvedContentHint;
    } catch {
      // ignore
    }

    pushVideoFrame = async (
      format: NativeVideoFormat,
      data: Uint8Array,
      w: number,
      h: number
    ): Promise<void> => {
      if (stopped || videoTrack.readyState === 'ended') return;
      if (w < 2 || h < 2) return;
      if (!imgData || canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
        imgData = ctx.createImageData(w, h);
      }
      const rgba = imgData.data;
      if (format === 'nv12') {
        const expected = (w * h * 3) >>> 1;
        if ((w & 1) !== 0 || (h & 1) !== 0 || data.byteLength < expected) return;
        convertNv12ToRgba(data, w, h, rgba);
      } else if (format === 'i420') {
        const expected = (w * h * 3) >>> 1;
        if ((w & 1) !== 0 || (h & 1) !== 0 || data.byteLength < expected) return;
        convertI420ToRgba(data, w, h, rgba);
      } else {
        if (data.byteLength < w * h * 4) return;
        const len = Math.min(data.length, rgba.length);
        for (let i = 0; i < len; i += 4) {
          rgba[i] = data[i + 2] ?? 0;
          rgba[i + 1] = data[i + 1] ?? 0;
          rgba[i + 2] = data[i] ?? 0;
          rgba[i + 3] = 255;
        }
      }
      ctx.putImageData(imgData, 0, 0);
    };
    cleanupVideo = () => {
      imgData = null;
      canvas.width = 0;
      canvas.height = 0;
    };
  }

  const tracks: MediaStreamTrack[] = [videoTrack];

  // Native WASAPI isolated window audio loopback sink (fed by WS "RDSA" push or IPC fallback)
  let audioCtx: AudioContext | null = null;
  let audioTrack: MediaStreamTrack | null = null;
  const defaultSr = session.audioSampleRate || 48_000;
  const defaultCh = Math.max(1, Math.min(2, session.audioChannels || 2));
  let pushScreenAudioPcm:
    | ((
        ab: ArrayBuffer,
        byteOffset: number,
        byteLen: number,
        srOverride?: number,
        chOverride?: number
      ) => void)
    | null = null;

  if (session.hasAudio && opts.includeAudio) {
    try {
      try {
        audioCtx = new AudioContext({ latencyHint: 0, sampleRate: defaultSr });
      } catch {
        try {
          audioCtx = new AudioContext({ latencyHint: 'interactive', sampleRate: defaultSr });
        } catch {
          audioCtx = new AudioContext({ sampleRate: defaultSr });
        }
      }
      const ensureAudioCtxRunning = (): void => {
        if (stopped || !audioCtx || audioCtx.state === 'closed') return;
        if (audioCtx.state !== 'running') {
          void audioCtx.resume().catch(() => {});
        }
      };
      audioCtx.onstatechange = () => {
        ensureAudioCtxRunning();
      };
      ensureAudioCtxRunning();
      const dest = audioCtx.createMediaStreamDestination();
      const aTrack = dest.stream.getAudioTracks()[0];
      if (!aTrack) throw new Error('Faixa de áudio indisponível.');
      if (aTrack) {
        audioTrack = aTrack;
        tracks.push(aTrack);
        let nextPlayAt = 0;

        pushScreenAudioPcm = (
          ab: ArrayBuffer,
          byteOffset: number,
          byteLen: number,
          srOverride?: number,
          chOverride?: number
        ): void => {
          if (stopped || !audioCtx || audioCtx.state === 'closed') return;
          ensureAudioCtxRunning();
          const sr =
            srOverride && srOverride >= 8000 && srOverride <= 192000 ? srOverride : defaultSr;
          const ch = chOverride && chOverride >= 1 && chOverride <= 2 ? chOverride : defaultCh;
          const alignedBytes = byteLen - (byteLen % (4 * ch));
          if (alignedBytes < 4 * ch) return;

          let interleaved: Float32Array;
          if ((byteOffset & 3) === 0) {
            interleaved = new Float32Array(ab, byteOffset, alignedBytes >>> 2);
          } else {
            interleaved = new Float32Array(ab.slice(byteOffset, byteOffset + alignedBytes));
          }
          const frames = Math.floor(interleaved.length / ch);
          if (frames <= 0) return;

          const buffer = audioCtx.createBuffer(ch, frames, sr);
          for (let c = 0; c < ch; c += 1) {
            const chanData = buffer.getChannelData(c);
            for (let i = 0; i < frames; i += 1) {
              chanData[i] = interleaved[i * ch + c] ?? 0;
            }
          }
          const srcNode = audioCtx.createBufferSource();
          srcNode.buffer = buffer;
          srcNode.connect(dest);
          srcNode.onended = () => {
            try {
              srcNode.disconnect();
            } catch {
              // ignore
            }
          };
          // VID-07: Keep a 6–65ms WASAPI scheduling horizon so multi-packet bursts
          // never overlap and create comb-filter metallic echo.
          const now = audioCtx.currentTime;
          const minLead = 0.006;
          const maxLead = 0.065;
          if (nextPlayAt < now + 0.002 || nextPlayAt > now + maxLead) {
            nextPlayAt = now + minLead;
          }
          srcNode.start(nextPlayAt);
          nextPlayAt += frames / sr;
        };
      }
    } catch {
      if (audioCtx) {
        audioCtx.onstatechange = null;
        void audioCtx.close().catch(() => {});
      }
      audioCtx = null;
      pushScreenAudioPcm = null;
    }
  }

  const parseVideoPacket = (
    ab: ArrayBuffer
  ): { format: NativeVideoFormat; seq: number; w: number; h: number; view: Uint8Array } | null => {
    if (!ab || ab.byteLength < 16) return null;
    const dv = new DataView(ab);
    const magic = dv.getUint32(0, true);
    const seq = dv.getUint32(4, true);
    const fw = dv.getUint32(8, true);
    const fh = dv.getUint32(12, true);
    if (seq === 0 || fw < 2 || fh < 2) return null;

    if (magic === FRAME_MAGIC_NV12) {
      const expectedBytes = (fw * fh * 3) >>> 1;
      if ((fw & 1) === 0 && (fh & 1) === 0 && expectedBytes > 0 && ab.byteLength >= 16 + expectedBytes) {
        return {
          format: 'nv12',
          seq,
          w: fw,
          h: fh,
          view: new Uint8Array(ab, 16, expectedBytes),
        };
      }
      return null;
    }

    if (magic === FRAME_MAGIC_I420) {
      const expectedBytes = (fw * fh * 3) >>> 1;
      if ((fw & 1) === 0 && (fh & 1) === 0 && expectedBytes > 0 && ab.byteLength >= 16 + expectedBytes) {
        return {
          format: 'i420',
          seq,
          w: fw,
          h: fh,
          view: new Uint8Array(ab, 16, expectedBytes),
        };
      }
      return null;
    }

    if (magic === FRAME_MAGIC_BGRA) {
      const expectedBytes = fw * fh * 4;
      if (expectedBytes > 0 && ab.byteLength >= 16 + expectedBytes) {
        return {
          format: 'bgra',
          seq,
          w: fw,
          h: fh,
          view: new Uint8Array(ab, 16, expectedBytes),
        };
      }
      return null;
    }

    return null;
  };

  const handleWsAudioPacket = (ab: ArrayBuffer, dv: DataView): void => {
    if (!pushScreenAudioPcm || ab.byteLength < 8) return;
    if (ab.byteLength >= 16) {
      const w1 = dv.getUint32(4, true);
      const w2 = dv.getUint32(8, true);
      const w3 = dv.getUint32(12, true);
      // Layout A: [magic, sampleRate, channels, frames|samples|bytes] + f32 PCM
      if (w1 >= 8000 && w1 <= 192000 && (w2 === 1 || w2 === 2)) {
        const rem16 = ab.byteLength - 16;
        if (rem16 > 0 && (w3 === rem16 || w3 * 4 === rem16 || w3 * w2 * 4 === rem16)) {
          pushScreenAudioPcm(ab, 16, rem16, w1, w2);
          return;
        }
        const rem12 = ab.byteLength - 12;
        if (rem12 >= 4 * w2 && rem12 % (4 * w2) === 0) {
          pushScreenAudioPcm(ab, 12, rem12, w1, w2);
          return;
        }
        if (rem16 >= 4 * w2) {
          pushScreenAudioPcm(ab, 16, rem16, w1, w2);
          return;
        }
      }
      // Layout B: [magic, seq, sampleRate, channels] + f32 PCM
      if (w2 >= 8000 && w2 <= 192000 && (w3 === 1 || w3 === 2) && ab.byteLength > 16) {
        pushScreenAudioPcm(ab, 16, ab.byteLength - 16, w2, w3);
        return;
      }
    }
    if (ab.byteLength >= 12) {
      const w1 = dv.getUint32(4, true);
      const w2 = dv.getUint32(8, true);
      if (w1 >= 8000 && w1 <= 192000 && (w2 === 1 || w2 === 2)) {
        pushScreenAudioPcm(ab, 12, ab.byteLength - 12, w1, w2);
        return;
      }
    }
    const w1 = dv.getUint32(4, true);
    const rem8 = ab.byteLength - 8;
    if (rem8 >= 4 && (w1 === 1 || w1 === 2)) {
      pushScreenAudioPcm(ab, 8, rem8, undefined, w1);
      return;
    }
    if (rem8 >= 4 && w1 >= 8000 && w1 <= 192000) {
      pushScreenAudioPcm(ab, 8, rem8, w1, undefined);
      return;
    }
    if (rem8 >= 4 && w1 > 0 && (w1 === rem8 || w1 * 4 === rem8 || w1 * defaultCh * 4 === rem8)) {
      pushScreenAudioPcm(ab, 8, rem8);
      return;
    }
    pushScreenAudioPcm(ab, 4, ab.byteLength - 4);
  };

  const dispatchWsVideoFrame = (
    format: NativeVideoFormat,
    view: Uint8Array,
    fw: number,
    fh: number,
    seq: number
  ): void => {
    if (stopped || videoTrack.readyState === 'ended') return;
    if (firstFrameSeedTimer) {
      clearTimeout(firstFrameSeedTimer);
      firstFrameSeedTimer = null;
    }
    lastSeq = seq;
    lastFrameFormat = format;
    lastFrameBytes = view;
    lastFrameW = fw;
    lastFrameH = fh;

    // Strict latest-frame-only coalescing: if writer is busy, drop intermediate frames
    // and pump the single freshest frame immediately upon completion (zero queue, zero 250ms stall).
    if (writingFrame) return;
    writingFrame = true;
    writtenSeq = seq;
    void pushVideoFrame(format, view, fw, fh)
      .then(() => {
        lastWriteAt = performance.now();
      })
      .catch(() => {})
      .finally(() => {
        writingFrame = false;
        if (
          !stopped &&
          videoTrack.readyState !== 'ended' &&
          lastSeq !== writtenSeq &&
          lastFrameFormat &&
          lastFrameBytes
        ) {
          dispatchWsVideoFrame(lastFrameFormat, lastFrameBytes, lastFrameW, lastFrameH, lastSeq);
        }
      });
  };

  const startIpcFallback = (): void => {
    if (stopped || ipcFallbackStarted) return;
    ipcFallbackStarted = true;
    if (wsConnectTimer) {
      clearTimeout(wsConnectTimer);
      wsConnectTimer = null;
    }
    if (firstFrameSeedTimer) {
      clearTimeout(firstFrameSeedTimer);
      firstFrameSeedTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (localWs) {
      const ws = localWs;
      localWs = null;
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        ws.close();
      } catch {
        // ignore
      }
    }

    if (session.hasAudio && bridge.readNativeScreenAudio && pushScreenAudioPcm) {
      const readAudio = bridge.readNativeScreenAudio.bind(bridge);
      const pushAudio = pushScreenAudioPcm;
      const pumpAudio = async (): Promise<void> => {
        let emptyStreak = 0;
        let errorStreak = 0;
        while (
          !stopped &&
          audioCtx &&
          audioCtx.state !== 'closed' &&
          (!audioTrack || audioTrack.readyState !== 'ended')
        ) {
          let delayMs = 10;
          try {
            const ab = await readAudio();
            if (stopped || !audioCtx || (audioCtx.state as AudioContextState) === 'closed') break;
            errorStreak = 0;
            if (ab && ab.byteLength >= 4 * defaultCh) {
              emptyStreak = 0;
              pushAudio(ab, 0, ab.byteLength);
              delayMs = 10;
            } else {
              emptyStreak += 1;
              delayMs = emptyStreak <= 2 ? 20 : emptyStreak <= 5 ? 40 : 80;
            }
          } catch {
            errorStreak += 1;
            if (errorStreak >= 30) break;
            delayMs = Math.min(250, 20 * 2 ** Math.min(errorStreak - 1, 4));
          }
          await new Promise((r) => setTimeout(r, delayMs));
        }
      };
      void pumpAudio();
    }

    const readFrame = bridge.readNativeScreenFrame!.bind(bridge);
    const pumpVideo = async (): Promise<void> => {
      let consecutiveErrors = 0;
      while (!stopped && videoTrack.readyState !== 'ended') {
        const tickStart = performance.now();
        try {
          const ab = await readFrame(lastSeq);
          if (stopped) break;
          if (isSourceClosed(ab)) {
            notifyEnded();
            break;
          }
          const pkt = parseVideoPacket(ab);
          if (pkt) {
            lastSeq = pkt.seq;
            lastFrameFormat = pkt.format;
            lastFrameBytes = pkt.view;
            lastFrameW = pkt.w;
            lastFrameH = pkt.h;
            await pushVideoFrame(pkt.format, pkt.view, pkt.w, pkt.h);
            lastWriteAt = performance.now();
          } else if (lastFrameFormat && lastFrameBytes && performance.now() - lastWriteAt >= 250) {
            // Keep WebRTC encoder heartbeat alive on static screens/minimized windows
            await pushVideoFrame(lastFrameFormat, lastFrameBytes, lastFrameW, lastFrameH);
            lastWriteAt = performance.now();
          }
          consecutiveErrors = 0;
        } catch {
          consecutiveErrors += 1;
          if (consecutiveErrors > 50) {
            notifyEnded();
            break;
          }
        }
        const elapsed = performance.now() - tickStart;
        const waitMs = Math.max(1, frameIntervalMs - elapsed);
        await new Promise((r) => setTimeout(r, waitMs));
      }
    };
    void pumpVideo();
  };

  const streamUrl =
    typeof session.streamUrl === 'string' && session.streamUrl.trim()
      ? session.streamUrl.trim()
      : '';

  if (streamUrl && typeof WebSocket !== 'undefined') {
    let wsOpened = false;
    try {
      const ws = new WebSocket(streamUrl);
      ws.binaryType = 'arraybuffer';
      localWs = ws;

      wsConnectTimer = setTimeout(() => {
        wsConnectTimer = null;
        if (!wsOpened && !stopped) {
          startIpcFallback();
        }
      }, 450);

      ws.onopen = () => {
        if (stopped) {
          try {
            ws.close();
          } catch {
            // ignore
          }
          return;
        }
        wsOpened = true;
        if (wsConnectTimer) {
          clearTimeout(wsConnectTimer);
          wsConnectTimer = null;
        }
        // Failsafe: if WS opens before a frame push arrives, seed frame #1 via one-shot IPC
        // without ever waiting for the 250ms static-screen heartbeat.
        if (lastSeq === 0 && bridge.readNativeScreenFrame && !firstFrameSeedTimer) {
          const readOneShot = bridge.readNativeScreenFrame.bind(bridge);
          firstFrameSeedTimer = setTimeout(() => {
            firstFrameSeedTimer = null;
            if (stopped || lastSeq !== 0 || videoTrack.readyState === 'ended') return;
            void readOneShot(0)
              .then((ab) => {
                if (stopped || ipcFallbackStarted || lastSeq !== 0) return;
                if (isSourceClosed(ab)) return notifyEnded();
                const pkt = parseVideoPacket(ab);
                if (pkt) {
                  dispatchWsVideoFrame(pkt.format, pkt.view, pkt.w, pkt.h, pkt.seq);
                }
              })
              .catch(() => {});
          }, 120);
        }
        if (!heartbeatTimer) {
          heartbeatTimer = setInterval(() => {
            if (stopped || videoTrack.readyState === 'ended') return;
            if (
              !writingFrame &&
              lastFrameFormat &&
              lastFrameBytes &&
              performance.now() - lastWriteAt >= 250
            ) {
              writingFrame = true;
              void pushVideoFrame(lastFrameFormat, lastFrameBytes, lastFrameW, lastFrameH)
                .then(() => {
                  lastWriteAt = performance.now();
                })
                .catch(() => {})
                .finally(() => {
                  writingFrame = false;
                  if (
                    !stopped &&
                    videoTrack.readyState !== 'ended' &&
                    lastSeq !== writtenSeq &&
                    lastFrameFormat &&
                    lastFrameBytes
                  ) {
                    dispatchWsVideoFrame(
                      lastFrameFormat,
                      lastFrameBytes,
                      lastFrameW,
                      lastFrameH,
                      lastSeq
                    );
                  }
                });
            }
          }, 250);
        }
      };

      ws.onmessage = (ev: MessageEvent) => {
        if (stopped) return;
        const ab = ev.data;
        if (!(ab instanceof ArrayBuffer) || ab.byteLength < 4) return;
        const dv = new DataView(ab);
        const magic = dv.getUint32(0, true);

        if (magic === AUDIO_MAGIC_PCM) {
          handleWsAudioPacket(ab, dv);
          return;
        }

        if (
          magic === FRAME_MAGIC_NV12 ||
          magic === FRAME_MAGIC_I420 ||
          magic === FRAME_MAGIC_BGRA
        ) {
          const pkt = parseVideoPacket(ab);
          if (pkt) {
            dispatchWsVideoFrame(pkt.format, pkt.view, pkt.w, pkt.h, pkt.seq);
          }
        }
      };

      ws.onerror = () => {
        if (!stopped && !wsOpened) {
          startIpcFallback();
        }
      };

      ws.onclose = (ev: CloseEvent) => {
        if (wsConnectTimer) {
          clearTimeout(wsConnectTimer);
          wsConnectTimer = null;
        }
        if (firstFrameSeedTimer) {
          clearTimeout(firstFrameSeedTimer);
          firstFrameSeedTimer = null;
        }
        if (localWs === ws) localWs = null;
        if (!stopped && ev.code === 1000 && ev.reason === 'capture_ended') {
          notifyEnded();
          return;
        }
        if (!stopped && videoTrack.readyState !== 'ended') {
          startIpcFallback();
        }
      };
    } catch {
      startIpcFallback();
    }
  } else {
    startIpcFallback();
  }

  opts.onSetPump({
    stop: () => {
      if (stopped) return;
      stopped = true;
      lastFrameBytes = null;
      lastFrameFormat = null;
      if (wsConnectTimer) {
        clearTimeout(wsConnectTimer);
        wsConnectTimer = null;
      }
      if (firstFrameSeedTimer) {
        clearTimeout(firstFrameSeedTimer);
        firstFrameSeedTimer = null;
      }
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (localWs) {
        const ws = localWs;
        localWs = null;
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      cleanupVideo();
      if (videoTrack.readyState !== 'ended') {
        try {
          videoTrack.stop();
        } catch {
          // ignore
        }
      }
      if (audioTrack && audioTrack.readyState !== 'ended') {
        try {
          audioTrack.stop();
        } catch {
          // ignore
        }
      }
      audioTrack = null;
      if (audioCtx) {
        audioCtx.onstatechange = null;
        void audioCtx.close().catch(() => {});
        audioCtx = null;
      }
    },
  });

  const stream = new MediaStream(tracks);
  return { stream, backend: session.backend, hasAudio: Boolean(audioTrack) };
}
