import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  AudioEngine,
  classifyChatMediaKind,
  getBrowserPlayableVideoMimeCandidates,
  inferMediaMimeFromFilename,
  needsNativeDesktopImageDecode,
  needsNativeDesktopTranscode,
} from '../packages/core/src/index.ts';
import { renderFileCardHtml } from '../packages/ui/src/controllers/chat-renderers.ts';
import { renderAppTemplate } from '../packages/ui/src/template.ts';
import { readUiControllersSource } from './helpers.ts';

const ROOT = resolve(__dirname, '..');

class MockTrack {
  readonly id: string;
  readonly kind: 'audio' | 'video';
  readyState: MediaStreamTrackState = 'live';
  stopped = false;
  constructor(kind: 'audio' | 'video', id: string) {
    this.kind = kind;
    this.id = id;
  }
  stop(): void {
    this.stopped = true;
    this.readyState = 'ended';
  }
}

class MockStream {
  readonly id: string;
  private readonly tracks: MockTrack[];
  constructor(tracks: MockTrack[] = [], id = 'ms_test') {
    this.id = id;
    this.tracks = [...tracks];
  }
  getTracks(): MockTrack[] {
    return [...this.tracks];
  }
  getAudioTracks(): MockTrack[] {
    return this.tracks.filter((t) => t.kind === 'audio');
  }
  getVideoTracks(): MockTrack[] {
    return this.tracks.filter((t) => t.kind === 'video');
  }
}

describe('v2.0.16 Universal Image & Video Format Support (Web + Desktop .exe)', () => {
  it('classifies all common, mobile, cinema and professional image & video formats while keeping active scripts download-only', () => {
    const imageFiles = [
      'photo.png', 'pic.jpg', 'pic.jpeg', 'pic.jfif', 'anim.gif', 'modern.webp',
      'hdr.avif', 'raw.bmp', 'fav.ico', 'cursor.cur', 'anim.apng', 'iphone.heic',
      'iphone.heif', 'scan.tif', 'scan.tiff', 'next.jxl', 'win.jxr', 'win.wdp',
      'tex.dds', 'camera.dng', 'canon.cr2', 'canon.cr3', 'nikon.nef', 'sony.arw',
      'game.tga', 'art.psd', 'fast.qoi', 'old.ppm',
    ];
    for (const name of imageFiles) {
      expect(classifyChatMediaKind(name, ''), name).toBe('image');
      expect(inferMediaMimeFromFilename(name, ''), name).toMatch(/^image\//);
    }

    const videoFiles = [
      'clip.mp4', 'clip.m4v', 'clip.webm', 'iphone.mov', 'old.qt', 'movie.mkv',
      'legacy.avi', 'divx.divx', 'xvid.xvid', 'win.wmv', 'win.asf', 'web.flv',
      'web.f4v', 'broadcast.ts', 'bluray.m2ts', 'cam.mts', 'dvd.mpeg', 'dvd.mpg',
      'dvd.vob', 'open.ogv', 'open.ogm', 'phone.3gp', 'phone.3g2', 'real.rmvb',
      'studio.mxf', 'tv.wtv', 'raw.hevc', 'raw.h264', 'raw.h265',
    ];
    for (const name of videoFiles) {
      expect(classifyChatMediaKind(name, ''), name).toBe('video');
      expect(inferMediaMimeFromFilename(name, ''), name).toMatch(/^video\//);
    }

    // Security: active/scriptable formats MUST NEVER render inline as image/video
    const dangerousFiles: Array<[string, string]> = [
      ['vector.svg', 'image/svg+xml'],
      ['vector.svgz', 'image/svg+xml'],
      ['page.html', 'text/html'],
      ['page.htm', 'text/html'],
      ['doc.xhtml', 'application/xhtml+xml'],
      ['feed.xml', 'application/xml'],
      ['script.js', 'text/javascript'],
      ['spoofed.png', 'image/svg+xml'],
      ['spoofed.mp4', 'text/html'],
    ];
    for (const [name, mime] of dangerousFiles) {
      expect(classifyChatMediaKind(name, mime), `${name} (${mime})`).toBe('file');
    }

    // Regular non-media documents stay download-only ('file')
    for (const doc of ['report.pdf', 'archive.zip', 'notes.txt', 'setup.exe', 'song.mp3']) {
      expect(classifyChatMediaKind(doc, ''), doc).toBe('file');
    }
  });

  it('produces browser-compatible MIME candidate lists and flags transcode-first / WIC-first desktop formats', () => {
    expect(getBrowserPlayableVideoMimeCandidates('iphone.mov', 'video/quicktime')[0]).toBe('video/mp4');
    expect(getBrowserPlayableVideoMimeCandidates('movie.mkv', 'video/x-matroska')).toEqual([
      'video/webm',
      'video/mp4',
      '',
    ]);
    expect(getBrowserPlayableVideoMimeCandidates('clip.mp4', 'video/mp4')[0]).toBe('video/mp4');

    expect(needsNativeDesktopTranscode('clip.avi', 'video/x-msvideo')).toBe(true);
    expect(needsNativeDesktopTranscode('clip.wmv', 'video/x-ms-wmv')).toBe(true);
    expect(needsNativeDesktopTranscode('clip.flv', 'video/x-flv')).toBe(true);
    expect(needsNativeDesktopTranscode('clip.mpeg', 'video/mpeg')).toBe(true);
    expect(needsNativeDesktopTranscode('clip.mp4', 'video/mp4')).toBe(false);
    expect(needsNativeDesktopTranscode('clip.webm', 'video/webm')).toBe(false);

    expect(needsNativeDesktopImageDecode('iphone.heic', 'image/heic')).toBe(true);
    expect(needsNativeDesktopImageDecode('scan.tiff', 'image/tiff')).toBe(true);
    expect(needsNativeDesktopImageDecode('tex.dds', '')).toBe(true);
    expect(needsNativeDesktopImageDecode('photo.png', 'image/png')).toBe(false);
    expect(needsNativeDesktopImageDecode('photo.webp', 'image/webp')).toBe(false);
  });

  it('renders crisp cinema poster for transcode-first videos and #t=0.05 thumbnail seek for playable videos', () => {
    const aviHtml = renderFileCardHtml(
      { id: 'f_avi', name: 'gameplay.avi', size: 2_500_000, mime: 'video/x-msvideo', ownerPeerId: 'p1' },
      null,
      true,
      'http://127.0.0.1:43210/media/f_avi?token=abc'
    );
    expect(aviHtml).toContain('is-poster-fallback');
    expect(aviHtml).toContain('msg-video-preview--poster');
    expect(aviHtml).toContain('data-lightbox-video="f_avi"');

    const mp4Html = renderFileCardHtml(
      { id: 'f_mp4', name: 'clip.mp4', size: 1_200_000, mime: 'video/mp4', ownerPeerId: 'p1' },
      null,
      true,
      'http://127.0.0.1:43210/media/f_mp4?token=abc'
    );
    expect(mp4Html).toContain('<video class="msg-video-preview"');
    expect(mp4Html).toContain('#t=0.05');

    const thumbHtml = renderFileCardHtml(
      { id: 'f_thumb', name: 'clip.mp4', size: 1_200_000, mime: 'video/mp4', ownerPeerId: 'p1' },
      null,
      true,
      'http://127.0.0.1:43210/thumb/f_thumb?token=abc'
    );
    expect(thumbHtml).toContain('<img class="msg-video-preview"');
    expect(thumbHtml).toContain('/thumb/f_thumb?token=abc');
    expect(thumbHtml).not.toContain('<video');
  });

  it('fixes the Desktop .exe black-box video bug with HTTP 206 bridge, videoWidth===0 guard, MF transcode, WIC decode and CSP', () => {
    const tauriConf = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/tauri.conf.json'), 'utf8');
    const mediaBridgeRs = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/src/media_bridge.rs'), 'utf8');
    const appCtrl = readUiControllersSource();
    const tpl = renderAppTemplate();

    // CSP allows loopback HTTP media server for 206 Partial Content streaming & binary upload
    expect(tauriConf).toContain("img-src 'self' data: blob: http://127.0.0.1:*");
    expect(tauriConf).toContain("media-src 'self' data: blob: http://127.0.0.1:*");
    expect(tauriConf).toContain('http://127.0.0.1:*');

    // Rust media bridge enforces token auth, RFC 7233 206 Partial Content, WIC PNG & Media Foundation H.264/AAC
    expect(mediaBridgeRs).toContain('206 Partial Content');
    expect(mediaBridgeRs).toContain('Accept-Ranges: bytes');
    expect(mediaBridgeRs).toContain('X-Content-Type-Options: nosniff');
    expect(mediaBridgeRs).toContain('403');
    expect(mediaBridgeRs).toContain('pub fn decode_image_to_png(');
    expect(mediaBridgeRs).toContain('pub fn transcode_video_to_h264_mp4(');
    expect(mediaBridgeRs).toContain('MFVideoFormat_H264');
    expect(mediaBridgeRs).toContain('MFAudioFormat_AAC');

    // Lightbox markup & controller eliminate empty 300x150 black box on videoWidth===0
    expect(tpl).toContain('id="lightbox-loading"');
    expect(tpl).toContain('id="lightbox-fallback-open"');
    expect(appCtrl).toContain('ensureNativeMediaUploaded');
    expect(appCtrl).toContain('vid.videoWidth > 0 && vid.videoHeight > 0');
    expect(appCtrl).toContain('is-audio-only');
  });
});

describe('v2.0.16 Screen-Share Audio in Full Screen (.exe) & Window (.exe + Web) with Strict Zero-Self-Voice Condition', () => {
  it('AudioEngine.stripLocalMicTracksFromScreenStream strips local mic tracks without killing live call mic and preserves external audio', () => {
    const origMs = (globalThis as Record<string, unknown>).MediaStream;
    (globalThis as Record<string, unknown>).MediaStream = MockStream;
    try {
      const engine = new AudioEngine();
      const rawMic = new MockTrack('audio', 'mic-raw-1');
      const procMic = new MockTrack('audio', 'mic-proc-1');
      const extGameAudio = new MockTrack('audio', 'wasapi-game-audio');
      const videoTrack = new MockTrack('video', 'screen-video-1');

      const rawMicStream = new MockStream([rawMic], 'ms-raw-mic') as unknown as MediaStream;
      const procMicStream = new MockStream([procMic], 'ms-proc-mic') as unknown as MediaStream;
      const releaseRaw = engine.registerLocalMicTrackIds(rawMicStream);
      const releaseProc = engine.registerLocalMicTrackIds(procMicStream);

      expect(engine.isLocalMicTrack(rawMic as unknown as MediaStreamTrack)).toBe(true);
      expect(engine.isLocalMicTrack(procMic as unknown as MediaStreamTrack)).toBe(true);
      expect(engine.isLocalMicTrack(extGameAudio as unknown as MediaStreamTrack)).toBe(false);

      // Case 1: Screen stream accidentally contains live mic track alongside external game audio
      const contaminated = new MockStream(
        [videoTrack, rawMic, extGameAudio],
        'ms-screen-bad'
      ) as unknown as MediaStream;
      const cleaned = engine.stripLocalMicTracksFromScreenStream(contaminated, [
        rawMicStream,
        procMicStream,
      ]);
      expect(cleaned.strippedCount).toBe(1);
      expect(cleaned.stream.getVideoTracks().map((t) => t.id)).toEqual(['screen-video-1']);
      expect(cleaned.stream.getAudioTracks().map((t) => t.id)).toEqual(['wasapi-game-audio']);
      // Live voice-call mic track MUST stay alive (not stopped!)
      expect(rawMic.stopped).toBe(false);
      expect(extGameAudio.stopped).toBe(false);

      // Case 2: Clean screen stream (only external WASAPI / tab audio) passes untouched
      const cleanScreen = new MockStream(
        [videoTrack, extGameAudio],
        'ms-screen-clean'
      ) as unknown as MediaStream;
      const unchanged = engine.stripLocalMicTracksFromScreenStream(cleanScreen, [
        rawMicStream,
        procMicStream,
      ]);
      expect(unchanged.strippedCount).toBe(0);
      expect(unchanged.stream).toBe(cleanScreen);

      releaseRaw();
      releaseProc();
      expect(engine.isLocalMicTrack(rawMic as unknown as MediaStreamTrack)).toBe(false);
      engine.destroy();
    } finally {
      (globalThis as Record<string, unknown>).MediaStream = origMs;
    }
  });

  it('enables Full Screen self-excluded audio on Desktop .exe while keeping Web strictly NO Full Screen (Window/Tab only)', () => {
    const appCtrl = readUiControllersSource();
    const screenCaptureRs = readFileSync(
      resolve(ROOT, 'apps/desktop/src-tauri/src/screen_capture.rs'),
      'utf8'
    );
    const sw = readFileSync(resolve(ROOT, 'apps/web/public/sw.js'), 'utf8');

    // Desktop .exe: Full Screen excludes WebView2 Browser PID (Depth 1 -> direct parent of AudioService)
    // and Window includes target external process tree (zero RiDisc call-voice echo!)
    expect(screenCaptureRs).toContain('let want_audio = input.include_audio.unwrap_or(false);');
    expect(screenCaptureRs).toContain('PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE');
    expect(screenCaptureRs).toContain('PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE');
    expect(screenCaptureRs).toContain('WasapiLoopbackPolicy::ExcludeSelfProcessTree');
    expect(screenCaptureRs).toContain('WasapiLoopbackPolicy::IncludeExternalProcess');
    expect(screenCaptureRs).toContain('select_wasapi_loopback_policy_with_audio_root');
    expect(screenCaptureRs).toContain('find_webview2_browser_pid_in_snapshot');
    expect(screenCaptureRs).not.toContain('init_legacy_endpoint_loopback_client');

    // Frontend: Desktop Full Screen & Window enable isolated audio ON by default & remove the Desktop audio checkbox;
    // Web keeps its isolated audio toggle label cleanly.
    expect(appCtrl).not.toContain('Incluir áudio da tela (sem sua voz · 48kHz estéreo)');
    expect(appCtrl).not.toContain('Incluir áudio somente desta janela (sem sua voz · 48kHz estéreo)');
    expect(appCtrl).toContain('setElementVisibility(els.screenAudioRow, false);');
    expect(appCtrl).toContain('const includeAudio = true;');
    expect(appCtrl).toContain("Incluir áudio somente da guia ou janela transmitida (sem sua voz · 48kHz estéreo)");
    expect(appCtrl).toContain('audio.stripLocalMicTracksFromScreenStream(');

    // Web: STRICTLY NO Full Screen (monitor excluded, systemAudio excluded, selfBrowserSurface excluded, 720p-only)
    expect(appCtrl).toContain("monitorTypeSurfaces: 'exclude'");
    expect(appCtrl).toContain("systemAudio: 'exclude'");
    expect(appCtrl).toContain("windowAudio: 'window'");
    expect(appCtrl).toContain("selfBrowserSurface: 'exclude'");
    expect(appCtrl).toContain("const isWebLegacyMonitorSurface = !isNative && vSettings.displaySurface === 'monitor';");

    // SW cache bumped cleanly to v2.0.16
    expect(sw).toContain("const CACHE_NAME = 'ridisc-web-v2.1.0';");
  });
});
