import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AudioEngine } from '../packages/core/src/audio.js';
import { readUiControllersSource } from './helpers.ts';

const ROOT = resolve(__dirname, '..');

const EXPECTED_R_PATH =
  'M19 15 H34.5 C41.6 15 46.2 19.3 46.2 25.7 C46.2 30.6 43.4 34.4 38.6 35.8 L47 49 H38.8 L31.2 36.8 H26.2 V49 H19 Z M26.2 21.2 V30.7 H33.8 C37.2 30.7 39 28.9 39 25.95 C39 23.0 37.2 21.2 33.8 21.2 Z';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readPngHeader(relPath: string): { width: number; height: number; bitDepth: number; colorType: number } {
  const buf = readFileSync(resolve(ROOT, relPath));
  expect(buf.subarray(0, 8).equals(PNG_SIG), `${relPath} must have valid PNG signature`).toBe(true);
  expect(buf.subarray(12, 16).toString('ascii'), `${relPath} must start with IHDR`).toBe('IHDR');
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bitDepth: buf.readUInt8(24),
    colorType: buf.readUInt8(25),
  };
}

describe('v2.0.9 Brand Identity: Minimalist Geometric R Icon & Logo across Web & Desktop', () => {
  it('uses pure vector geometric R path (zero <text>, no old headphones) in favicon.svg, Hub .brand-badge & Topbar .topbar-brand-mark', () => {
    const favicon = readFileSync(resolve(ROOT, 'public/favicon.svg'), 'utf8');
    const tpl = readFileSync(resolve(ROOT, 'packages/ui/src/template.ts'), 'utf8');
    const css = readFileSync(resolve(ROOT, 'packages/ui/src/styles.css'), 'utf8');
    const webHtml = readFileSync(resolve(ROOT, 'apps/web/index.html'), 'utf8');
    const desktopHtml = readFileSync(resolve(ROOT, 'apps/desktop/index.html'), 'utf8');

    expect(favicon).toContain('viewBox="0 0 64 64"');
    expect(favicon).toContain(EXPECTED_R_PATH);
    expect(favicon).not.toMatch(/<text\b/i);

    // Hub brand-badge & Topbar brand-mark both embed the exact R geometric vector path
    expect(tpl).toContain('class="topbar-brand-mark"');
    expect(tpl).toContain('class="brand-badge"');
    const rPathOccurrences = tpl.split(EXPECTED_R_PATH).length - 1;
    expect(rPathOccurrences).toBeGreaterThanOrEqual(2);
    expect(css).toContain('.topbar-brand-mark');

    // Cache-busted favicon & apple-touch-icon links + clean meta description (no 120fps/GTCRN)
    expect(webHtml).toContain('href="/favicon.svg?v=209"');
    expect(webHtml).toContain('href="/icons/icon-192.png?v=209"');
    expect(webHtml).not.toMatch(/120fps|GTCRN/i);
    expect(desktopHtml).toContain('href="/favicon.svg?v=209"');
    expect(desktopHtml).not.toMatch(/120fps|GTCRN/i);

    // Built dist mirrors favicon.svg and sw.js v2.0.9 when dist exists
    if (existsSync(resolve(ROOT, 'apps/web/dist/favicon.svg'))) {
      expect(readFileSync(resolve(ROOT, 'apps/web/dist/favicon.svg'), 'utf8')).toBe(favicon);
    }
    if (existsSync(resolve(ROOT, 'apps/desktop/dist/favicon.svg'))) {
      expect(readFileSync(resolve(ROOT, 'apps/desktop/dist/favicon.svg'), 'utf8')).toBe(favicon);
    }
    if (existsSync(resolve(ROOT, 'apps/web/dist/sw.js'))) {
      expect(readFileSync(resolve(ROOT, 'apps/web/dist/sw.js'), 'utf8')).toContain(
        "const CACHE_NAME = 'ridisc-web-v2.1.0';"
      );
    }
  });

  it('ships valid 8-bit RGBA PNG icons at exact required dimensions and valid 6-resolution Windows icon.ico', () => {
    const expectedPngs: Array<[string, number, number]> = [
      ['apps/web/public/icons/icon-192.png', 192, 192],
      ['apps/web/public/icons/icon-512.png', 512, 512],
      ['apps/web/public/icons/icon-maskable-512.png', 512, 512],
      ['apps/desktop/src-tauri/icons/32x32.png', 32, 32],
      ['apps/desktop/src-tauri/icons/128x128.png', 128, 128],
      ['apps/desktop/src-tauri/icons/icon.png', 512, 512],
    ];

    for (const [relPath, w, h] of expectedPngs) {
      const hdr = readPngHeader(relPath);
      expect(hdr, relPath).toEqual({ width: w, height: h, bitDepth: 8, colorType: 6 });
    }

    // Validate multi-resolution Windows ICO header (00 00 01 00 06 00) & all 6 embedded PNGs (16..256px)
    const ico = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/icons/icon.ico'));
    expect(ico.readUInt16LE(0)).toBe(0); // reserved
    expect(ico.readUInt16LE(2)).toBe(1); // type = ICO
    const count = ico.readUInt16LE(4);
    expect(count).toBe(6);

    const icoDims: number[] = [];
    for (let i = 0; i < count; i += 1) {
      const base = 6 + i * 16;
      const wByte = ico.readUInt8(base);
      const hByte = ico.readUInt8(base + 1);
      const width = wByte === 0 ? 256 : wByte;
      const height = hByte === 0 ? 256 : hByte;
      const bpp = ico.readUInt16LE(base + 6);
      const size = ico.readUInt32LE(base + 8);
      const offset = ico.readUInt32LE(base + 12);
      expect(width).toBe(height);
      expect(bpp).toBe(32);
      expect(offset + size).toBeLessThanOrEqual(ico.byteLength);
      const entryBytes = ico.subarray(offset, offset + size);
      expect(entryBytes.subarray(0, 8).equals(PNG_SIG), `ICO entry ${i} (${width}px) must embed valid PNG`).toBe(true);
      expect(entryBytes.readUInt32BE(16)).toBe(width);
      expect(entryBytes.readUInt32BE(20)).toBe(height);
      icoDims.push(width);
    }
    expect(icoDims).toEqual([16, 32, 48, 64, 128, 256]);
  });
});

describe('v2.0.9 Settings & Screen-Share Policy: Hidden Advanced Color Pickers + No Full-Screen-No-Audio Option', () => {
  const tpl = readFileSync(resolve(ROOT, 'packages/ui/src/template.ts'), 'utf8');
  const ctrl = readUiControllersSource();

  it('hides .theme-color-grid (4 advanced color pickers) while preserving DOM IDs, visible theme/accent/backgrounds & Richard credits', () => {
    expect(tpl).toMatch(/<div class="theme-color-grid hidden"\s+hidden\s+aria-hidden="true">/);
    for (const id of ['theme-color-bg', 'theme-color-surface', 'theme-color-text', 'theme-color-border']) {
      expect(tpl).toContain(`id="${id}"`);
    }
    // Zero JS code unhiding .theme-color-grid
    expect(ctrl).not.toContain('theme-color-grid');
    // Visible controls preserved
    expect(tpl).toContain('id="theme-preset-grid"');
    expect(tpl).toContain('id="theme-accent-swatches"');
    expect(tpl).toContain('id="btn-theme-reset"');
    expect(tpl).toContain('id="settings-credits"');
    expect(tpl).toContain('@richard.ittou');
  });

  it('removes "Tela Inteira (Sem Som)", hides monitor tabs/wrap, excludes monitorTypeSurfaces on Web Desktop, keeps Android single-shot without monitorTypeSurfaces', () => {
    expect(tpl).not.toContain('Tela Inteira (Sem Som)');
    expect(tpl).not.toContain('Tela Inteira transmite sem som');
    expect(ctrl).not.toContain('Tela Inteira (Sem Som)');
    expect(ctrl).not.toContain('Tela Inteira transmite sem som');
    expect(ctrl).not.toContain('suppressLocalAudioPlayback');
    expect(ctrl).not.toContain("displaySurface: 'monitor'");

    // Modal tabs & monitor picker hidden in template
    expect(tpl).toMatch(/id="screen-mode-tabs"[^>]*class="[^"]*\bhidden\b[^"]*"\s+hidden\s+aria-hidden="true"/);
    expect(tpl).toMatch(/id="screen-monitor-wrap"[^>]*class="[^"]*\bhidden\b[^"]*"\s+hidden\s+aria-hidden="true"/);

    // Web Desktop uses monitorTypeSurfaces: 'exclude', systemAudio: 'exclude', windowAudio: 'window'
    expect(ctrl).toContain("monitorTypeSurfaces: 'exclude'");
    expect(ctrl).toContain("systemAudio: 'exclude'");
    expect(ctrl).toContain("windowAudio: 'window'");
    // Web always locks screenCaptureMode to 'window'; Desktop (.exe with hasNativeScreenCapture) defaults to 'native'
    expect(ctrl).toMatch(/screenCaptureMode:\s*\([\s\S]{0,180}\?\s*'native'\s*:\s*'window'/);
    expect(ctrl).toMatch(/if\s*\(!nativeCap\)\s*\{[\s\S]{0,180}state\.screenCaptureMode\s*=\s*'window';/);

    // Android/mobile constraints object MUST NOT include monitorTypeSurfaces: 'exclude'
    const mobileConstraintsMatch = ctrl.match(/const mobileConstraints:\s*Record<string,\s*unknown>\s*=\s*\{([\s\S]{0,250})\};/);
    expect(mobileConstraintsMatch).not.toBeNull();
    expect(mobileConstraintsMatch![1]).not.toContain('monitorTypeSurfaces');

    // Legacy post-capture + mid-stream monitor audio strip guard still active
    expect(ctrl).toContain("vSettings.displaySurface === 'monitor'");
    expect(ctrl).toContain("videoTrack.addEventListener('configurationchange', checkSurfaceSwitch);");
  });
});

describe('v2.0.10 Polish: Remove Settings Pills + Audio Output Device Picker + Clean Call Join Prompt', () => {
  const tpl = readFileSync(resolve(ROOT, 'packages/ui/src/template.ts'), 'utf8');
  const ctrl = readUiControllersSource();
  const origWindow = (globalThis as Record<string, unknown>).window;
  const origNav = globalThis.navigator;

  afterEach(() => {
    (globalThis as Record<string, unknown>).window = origWindow;
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
    vi.restoreAllMocks();
  });

  it('removes settings nav pills, removes verbose Opus/GTCRN text on call join prompt, and places audio output selector directly below mic input', () => {
    expect(tpl).not.toContain('id="settings-nav"');
    expect(tpl).not.toContain('settings-nav-pill');
    expect(tpl).not.toContain('Áudio Opus HD 256 kbps estéreo com GTCRN Neural');

    const micIdx = tpl.indexOf('id="settings-mic-select"');
    const spkIdx = tpl.indexOf('id="settings-speaker-select"');
    const gainIdx = tpl.indexOf('id="settings-mic-gain"');
    expect(micIdx).toBeGreaterThan(0);
    expect(spkIdx).toBeGreaterThan(micIdx);
    expect(gainIdx).toBeGreaterThan(spkIdx);
    expect(tpl).toContain('Dispositivo padrão de saída de som');

    expect(ctrl).toContain("loadStorage('lc_output_device_id', '')");
    expect(ctrl).toContain("saveStorage('lc_output_device_id',");
    expect(ctrl).toContain('applyOutputDeviceToAllSinks');
    expect(ctrl).toContain("d.kind === 'audiooutput'");
  });

  it('AudioEngine.setOutputDevice routes AudioContext.setSinkId and falls back cleanly on rejected device IDs', async () => {
    const sinkCalls: string[] = [];
    class MockSinkAudioContext {
      state: AudioContextState = 'running';
      async setSinkId(id: string): Promise<void> {
        sinkCalls.push(id);
        if (id === 'unplugged-id') throw new DOMException('Not found', 'NotFoundError');
      }
      addEventListener(): void {}
      removeEventListener(): void {}
      async resume(): Promise<void> {}
      async close(): Promise<void> {}
    }

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { userAgent: 'Mozilla/5.0 Chrome/131.0', maxTouchPoints: 0 },
    });
    (globalThis as Record<string, unknown>).window = { AudioContext: MockSinkAudioContext };

    const engine = new AudioEngine();
    // Pre-set before context creation -> auto-applied on ensureContext()
    await engine.setOutputDevice('headset-1');
    engine.ensureContext();
    await Promise.resolve();
    expect(sinkCalls).toContain('headset-1');

    // Explicit switch to valid sink
    const ok = await engine.setOutputDevice('speakers-2');
    expect(ok).toBe(true);
    expect(sinkCalls[sinkCalls.length - 1]).toBe('speakers-2');

    // Rejected unplugged sink gracefully falls back to system default ''
    const fallbackRes = await engine.setOutputDevice('unplugged-id');
    expect(fallbackRes).toBe(false);
    expect(sinkCalls.slice(-2)).toEqual(['unplugged-id', '']);
    engine.destroy();
  });
});
