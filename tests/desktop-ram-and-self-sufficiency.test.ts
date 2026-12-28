import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readUiControllersSource } from './helpers.ts';

const ROOT = resolve(__dirname, '..');

function readText(...parts: string[]): string {
  return readFileSync(resolve(ROOT, ...parts), 'utf8');
}

describe('Desktop RAM Optimizations (#1-#4, #5 skipped) & 100% Web-API Self-Sufficiency', () => {
  it('Desktop entrypoint and Vite config never import or bundle @ridisc/platform/web', () => {
    const mainTs = readText('apps', 'desktop', 'src', 'main.ts');
    const viteCfg = readText('apps', 'desktop', 'vite.config.ts');
    const indexHtml = readText('apps', 'desktop', 'index.html');

    expect(mainTs).toContain('createDesktopBridge');
    expect(mainTs).not.toContain('@ridisc/platform/web');
    expect(mainTs).not.toContain('createWebBridge');

    expect(viteCfg).not.toContain('web-fallback');
    expect(viteCfg).not.toContain('web-libp2p');

    // No external CDN scripts, stylesheets, or web fonts in Desktop HTML
    expect(indexHtml).not.toMatch(/https?:\/\//i);
  });

  it('tauri.conf.json blocks external https:/ws: in connect-src and configures safe low-RAM WebView2 args', () => {
    const conf = JSON.parse(readText('apps', 'desktop', 'src-tauri', 'tauri.conf.json')) as {
      app: {
        windows: Array<{ additionalBrowserArgs?: string }>;
        security: { csp: string };
      };
    };

    const csp = conf.app.security.csp;
    const connectDirective = csp
      .split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith('connect-src'));
    expect(connectDirective).toBeDefined();
    const tokens = connectDirective!.split(/\s+/).slice(1);

    // Zero wildcard external https: or plaintext external ws: allowed in Desktop WebView2
    expect(tokens).not.toContain('https:');
    expect(tokens).not.toContain('ws:');
    // Preserves Tauri IPC, local loopback media/screen bridges, and encrypted P2P WSS rendezvous
    expect(tokens).toContain("'self'");
    expect(tokens).toContain('ipc:');
    expect(tokens).toContain('http://ipc.localhost');
    expect(tokens).toContain('https://ipc.localhost');
    expect(tokens).toContain('http://127.0.0.1:*');
    expect(tokens).toContain('ws://127.0.0.1:*');
    expect(tokens).toContain('wss:');

    const args = conf.app.windows[0]?.additionalBrowserArgs ?? '';
    expect(args).toContain('--disable-background-networking');
    expect(args).toContain('--disable-component-update');
    expect(args).toContain('--disable-sync');
    expect(args).toContain('--disable-extensions');
    expect(args).toContain('--metrics-recording-only');
    expect(args).toContain('--no-pings');
    // Preserves wry defaults alongside RAM-saving disabled features
    expect(args).toContain('msWebOOUI');
    expect(args).toContain('msPdfOOUI');
    expect(args).toContain('msSmartScreenProtection');
    expect(args).toContain('BackForwardCache');
    // Never disables GPU, WebRTC, or audio subsystems
    expect(args).not.toMatch(/disable-gpu|disable-webrtc|mute-audio/i);
  });

  it('Desktop Rust implements WebView2 low-memory tray toggle, working-set trim, and preserves eager NativeMediaBridge (#5 skipped)', () => {
    const libRs = readText('apps', 'desktop', 'src-tauri', 'src', 'lib.rs');
    const commandsRs = readText('apps', 'desktop', 'src-tauri', 'src', 'commands.rs');
    const cargoToml = readText('apps', 'desktop', 'src-tauri', 'Cargo.toml');

    expect(cargoToml).toContain('webview2-com = "0.39"');
    expect(libRs).toContain('pub fn set_webview_memory_target');
    expect(libRs).toContain('ICoreWebView2_19');
    expect(libRs).toContain('SetMemoryUsageTargetLevel');
    expect(libRs).toContain('COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW');
    expect(libRs).toContain('COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL');
    expect(libRs).toContain('pub fn trim_process_working_set');
    expect(libRs).toContain('SetProcessWorkingSetSize');
    expect(libRs).toContain('WindowEvent::Focused(true)');

    // Item #5 explicitly skipped: NativeMediaBridge still starts eagerly on boot
    expect(libRs).toContain('media_bridge: NativeMediaBridge::start()');

    // Room leave trims working set after purging ephemeral SQLite & staged media
    const leaveSection = commandsRs.slice(
      commandsRs.indexOf('pub async fn leave_and_purge_room'),
      commandsRs.indexOf('pub async fn leave_and_purge_room') + 1500
    );
    expect(leaveSection).toContain('state.media_bridge.clear_staged_media();');
    expect(leaveSection).toContain('crate::trim_process_working_set();');
  });

  it('SQLite storage enforces low-RAM PRAGMAs and shrinks memory after room purges (#2)', () => {
    const storageRs = readText('crates', 'core', 'src', 'storage.rs');

    expect(storageRs).toContain('PRAGMA cache_size = -2000;');
    expect(storageRs).toContain('PRAGMA mmap_size = 0;');
    expect(storageRs).toContain('PRAGMA journal_size_limit = 4194304;');
    expect(storageRs).not.toContain('PRAGMA cache_size = -16000;');
    expect(storageRs).not.toContain('PRAGMA mmap_size = 67108864;');

    const shrinkMatches = storageRs.match(/PRAGMA wal_checkpoint\(TRUNCATE\); PRAGMA shrink_memory;/g) ?? [];
    expect(shrinkMatches.length).toBeGreaterThanOrEqual(2);
  });

  it('UI controller bounds decoded audio cache by bytes (#3) and caps media preview cache (#4)', () => {
    const controller = readUiControllersSource();

    expect(controller).toContain('const MAX_DECODED_AUDIO_CACHE = 6;');
    expect(controller).toContain('const MAX_DECODED_AUDIO_BYTES = 12 * 1024 * 1024;');
    expect(controller).toContain('let decodedAudioBufferCacheBytes = 0;');
    expect(controller).toContain('function audioBufferByteSize(');
    expect(controller).toContain('function deleteCachedAudioBuffer(');
    expect(controller).toContain('function clearDecodedAudioBufferCache(');

    // Every clear/delete outside the cache helper block must go through tracked helpers
    const rawClears = controller.match(/decodedAudioBufferCache\.clear\(\)/g) ?? [];
    expect(rawClears.length).toBe(1); // only inside clearDecodedAudioBufferCache()
    const rawDeletes = controller.match(/decodedAudioBufferCache\.delete\(/g) ?? [];
    expect(rawDeletes.length).toBe(2); // only inside deleteCachedAudioBuffer() and getCachedAudioBuffer() LRU refresh

    expect(controller).toContain('const MAX_MEDIA_PREVIEW_ENTRIES = 16;');
    expect(controller).toContain('const MAX_MEDIA_PREVIEW_BYTES = 48 * 1024 * 1024;');
  });

  it('Native screen capture frees recycled video/audio buffers and trims working set on stop (#4)', () => {
    const captureRs = readText('apps', 'desktop', 'src-tauri', 'src', 'screen_capture.rs');

    expect(captureRs).toContain('fn release_buffers(&self)');
    expect(captureRs).toContain('st.recycled_video_packets.shrink_to_fit();');
    expect(captureRs).toContain('st.ws_audio_packets.shrink_to_fit();');
    expect(captureRs).toContain('st.ipc_audio_samples.shrink_to_fit();');
    expect(captureRs).toContain('self.hub.release_buffers();');
    expect(captureRs).toContain('crate::trim_process_working_set();');
  });
});
