// Real Runtime Browser Capability Detection & Honest Memory Telemetry (Zero Fake Metrics)

export type DetectedBrowserName = 'Chrome' | 'Brave' | 'Edge' | 'Firefox' | 'Safari' | 'Unknown';

export interface BrowserCapabilities {
  browserName: DetectedBrowserName;
  webrtc: boolean;
  audioWorklet: boolean;
  wasmSimd: boolean;
  webWorkers: boolean;
  indexedDb: boolean;
  opfs: boolean;
  webCrypto: boolean;
  webTransport: boolean;
  screenCapture: boolean;
  cameraCapture: boolean;
  serviceWorker: boolean;
  storagePersisted: boolean;
  sharedArrayBuffer: boolean;
  jsHeapMb: number | null;
}

// 26-byte valid WebAssembly module declaring a v128 (0x7b) SIMD local:
// (module (func (local v128)))
// Fails WebAssembly.validate() immediately on engines without WASM SIMD128 support.
export const WASM_SIMD_PROBE_BYTES = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, // \0asm
  0x01, 0x00, 0x00, 0x00, // version 1
  0x01, 0x04, 0x01, 0x60, 0x00, 0x00, // type section: () -> ()
  0x03, 0x02, 0x01, 0x00, // function section: 1 func of type 0
  0x0a, 0x06, 0x01, 0x04, 0x01, 0x01, 0x7b, 0x0b, // code section: 1 local of type v128, end
]);

interface PerformanceWithMemory extends Performance {
  memory?: {
    usedJSHeapSize?: number;
    totalJSHeapSize?: number;
    jsHeapSizeLimit?: number;
  };
}

interface NavigatorWithBrave extends Navigator {
  brave?: {
    isBrave?: () => Promise<boolean>;
  };
}

/**
 * Samples real JS heap usage in MiB when exposed by the browser (`performance.memory.usedJSHeapSize`).
 * Returns `null` on browsers that do not expose memory telemetry (e.g. Firefox/Safari) — never invents values.
 */
export function sampleWebMemoryMb(): number | null {
  try {
    const perf = globalThis.performance as PerformanceWithMemory | undefined;
    const usedBytes = perf?.memory?.usedJSHeapSize;
    if (typeof usedBytes === 'number' && Number.isFinite(usedBytes) && usedBytes > 0) {
      return Math.round((usedBytes / 1_048_576) * 10) / 10;
    }
  } catch {
    // ignore restricted environment
  }
  return null;
}

let cachedWasmSimd: boolean | null = null;

export function probeWasmSimd(): boolean {
  if (cachedWasmSimd !== null) return cachedWasmSimd;
  try {
    cachedWasmSimd =
      typeof WebAssembly !== 'undefined' &&
      typeof WebAssembly.validate === 'function' &&
      WebAssembly.validate(WASM_SIMD_PROBE_BYTES);
    return cachedWasmSimd;
  } catch {
    cachedWasmSimd = false;
    return false;
  }
}

async function detectBrowserName(): Promise<DetectedBrowserName> {
  if (typeof navigator === 'undefined') return 'Unknown';

  try {
    const nav = navigator as NavigatorWithBrave;
    if (nav.brave && typeof nav.brave.isBrave === 'function') {
      const isBrave = await nav.brave.isBrave();
      if (isBrave) return 'Brave';
    }
  } catch {
    // ignore Brave detection failure
  }

  const ua = typeof navigator.userAgent === 'string' ? navigator.userAgent : '';
  if (/\bEdg(?:A|iOS)?\//.test(ua)) return 'Edge';
  if (/\bFirefox\/|\bFxiOS\//.test(ua)) return 'Firefox';
  if (/\b(?:HeadlessChrome|Chrome|CriOS|Chromium)\//.test(ua)) return 'Chrome';
  if (/\bSafari\//.test(ua) && !/\b(?:HeadlessChrome|Chrome|CriOS|Chromium|Edg|Firefox)\//.test(ua)) {
    return 'Safari';
  }
  return 'Unknown';
}

export async function detectBrowserCapabilities(): Promise<BrowserCapabilities> {
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  const g = globalThis as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
    AudioWorkletNode?: unknown;
    WebTransport?: unknown;
    SharedArrayBuffer?: unknown;
  };

  const [browserName, storagePersisted] = await Promise.all([
    detectBrowserName(),
    nav?.storage && typeof nav.storage.persisted === 'function'
      ? nav.storage.persisted().then(Boolean).catch(() => false)
      : Promise.resolve(false),
  ]);

  const audioCtxCtor = g.AudioContext ?? g.webkitAudioContext;
  const audioWorklet =
    typeof g.AudioWorkletNode !== 'undefined' ||
    Boolean(audioCtxCtor && 'audioWorklet' in audioCtxCtor.prototype);

  const mediaDevices = nav?.mediaDevices;

  return {
    browserName,
    webrtc: typeof RTCPeerConnection === 'function',
    audioWorklet,
    wasmSimd: probeWasmSimd(),
    webWorkers: typeof Worker !== 'undefined',
    indexedDb: typeof indexedDB !== 'undefined',
    opfs: Boolean(nav?.storage && typeof nav.storage.getDirectory === 'function'),
    webCrypto: Boolean(globalThis.crypto && globalThis.crypto.subtle),
    webTransport: typeof g.WebTransport === 'function',
    screenCapture: Boolean(mediaDevices && typeof mediaDevices.getDisplayMedia === 'function'),
    cameraCapture: Boolean(mediaDevices && typeof mediaDevices.getUserMedia === 'function'),
    serviceWorker: Boolean(nav && 'serviceWorker' in nav),
    storagePersisted,
    sharedArrayBuffer: typeof g.SharedArrayBuffer !== 'undefined',
    jsHeapMb: sampleWebMemoryMb(),
  };
}

export interface LocalVideoDecoderCapabilities {
  codecs: ('h264' | 'vp9' | 'av1')[];
  hdrDisplay: boolean;
}

/**
 * Queries real WebRTC video receive codec capabilities (`RTCRtpReceiver.getCapabilities('video')`)
 * and HDR display capability so desktop streamers can negotiate AV1 / VP9 / H.264 automatically
 * across all connected viewers without ever offering an unsupported codec.
 */
export function detectLocalVideoDecoderCapabilities(): LocalVideoDecoderCapabilities {
  const codecs = new Set<'h264' | 'vp9' | 'av1'>();
  try {
    const caps =
      typeof RTCRtpReceiver !== 'undefined' &&
      typeof RTCRtpReceiver.getCapabilities === 'function'
        ? RTCRtpReceiver.getCapabilities('video')
        : null;
    if (caps?.codecs) {
      for (const c of caps.codecs) {
        const mime = (c.mimeType || '').toLowerCase();
        if (mime === 'video/h264') codecs.add('h264');
        else if (mime === 'video/vp9') codecs.add('vp9');
        else if (mime === 'video/av1') codecs.add('av1');
      }
    }
  } catch {
    // ignore restricted WebRTC capability query
  }
  if (codecs.size === 0) {
    codecs.add('h264');
  }
  const ordered: ('h264' | 'vp9' | 'av1')[] = [];
  if (codecs.has('av1')) ordered.push('av1');
  if (codecs.has('vp9')) ordered.push('vp9');
  if (codecs.has('h264')) ordered.push('h264');

  let hdrDisplay = false;
  try {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      hdrDisplay = window.matchMedia('(dynamic-range: high)').matches;
    }
  } catch {
    hdrDisplay = false;
  }

  return { codecs: ordered, hdrDisplay };
}
