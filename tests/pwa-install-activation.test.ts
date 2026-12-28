import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readText, repoPath, readUiControllersSource } from './helpers.ts';

const LEGACY_STYLES_SHA256 =
  '9121B7CDA02C6D09C730C19F95718134B820D89C97BECA0FE0ABA76CFABDFBAB';

describe('RiDisc Web PWA — ativação completa de instalação e atualização', () => {
  it('manifest.webmanifest declara standalone, window-controls-overlay, launch_handler, shortcuts e ícones válidos em disco', () => {
    const manifest = JSON.parse(
      readText('apps', 'web', 'public', 'manifest.webmanifest')
    ) as {
      id: string;
      name: string;
      short_name: string;
      start_url: string;
      scope: string;
      display: string;
      display_override: string[];
      prefer_related_applications: boolean;
      launch_handler: { client_mode: string[] };
      shortcuts: Array<{ name: string; url: string; icons: Array<{ src: string }> }>;
      icons: Array<{ src: string; sizes: string; type: string; purpose?: string }>;
    };

    expect(manifest.id).toBe('/');
    expect(manifest.short_name).toBe('RiDisc');
    expect(manifest.start_url).toBe('/');
    expect(manifest.scope).toBe('/');
    expect(manifest.display).toBe('standalone');
    expect(manifest.display_override).toContain('window-controls-overlay');
    expect(manifest.display_override).toContain('standalone');
    expect(manifest.prefer_related_applications).toBe(false);
    expect(manifest.launch_handler.client_mode).toContain('focus-existing');
    expect(manifest.shortcuts.length).toBeGreaterThan(0);

    expect(manifest.icons.some((i) => i.sizes === '192x192')).toBe(true);
    expect(manifest.icons.some((i) => i.sizes === '512x512' && i.purpose === 'any')).toBe(true);
    expect(manifest.icons.some((i) => i.sizes === '512x512' && i.purpose === 'maskable')).toBe(true);

    for (const icon of manifest.icons) {
      const relPath = icon.src.replace(/^\//, '');
      expect(existsSync(repoPath('apps', 'web', 'public', relPath)), `missing icon ${icon.src}`).toBe(true);
    }
  });

  it('apps/web/index.html inclui manifest e meta tags PWA para Windows, Android e iOS', () => {
    const html = readText('apps', 'web', 'index.html');
    expect(html).toContain('rel="manifest" href="/manifest.webmanifest"');
    expect(html).toContain('name="mobile-web-app-capable" content="yes"');
    expect(html).toContain('name="apple-mobile-web-app-capable" content="yes"');
    expect(html).toContain('name="apple-mobile-web-app-title" content="RiDisc"');
    expect(html).toContain('rel="apple-touch-icon"');
  });

  it('apps/web/src/main.ts captura beforeinstallprompt/appinstalled, sincroniza via ridisc:pwa-ready e registra /sw.js', () => {
    const mainTs = readText('apps', 'web', 'src', 'main.ts');
    expect(mainTs).toContain("window.addEventListener('beforeinstallprompt'");
    expect(mainTs).toContain("window.addEventListener('appinstalled'");
    expect(mainTs).toContain("window.addEventListener('ridisc:pwa-ready'");
    expect(mainTs).toContain("new CustomEvent('ridisc:pwa-installable'");
    expect(mainTs).toContain("new CustomEvent('ridisc:pwa-installed'");
    expect(mainTs).toContain("new CustomEvent('ridisc:pwa-update'");
    expect(mainTs).toContain("register('/sw.js', { scope: '/' })");
    expect(mainTs).toContain("type: 'SKIP_WAITING'");
  });

  it('template.ts possui IDs únicos e todos os controles PWA ocultos por padrão', () => {
    const tpl = readText('packages', 'ui', 'src', 'template.ts');
    const seenIds = new Set<string>();
    const duplicateIds: string[] = [];
    for (const m of tpl.matchAll(/\bid="([^"]+)"/g)) {
      const id = m[1];
      if (!id) continue;
      if (seenIds.has(id)) duplicateIds.push(id);
      seenIds.add(id);
    }
    expect(duplicateIds).toEqual([]);

    expect(tpl).toContain('id="btn-topbar-pwa-install" class="pwa-install-pill hidden"');
    expect(tpl).toContain('id="hub-pwa-install-btn" class="hub-pwa-install hidden"');
    expect(tpl).toContain('id="hub-pwa-install-label"');
    expect(tpl).toContain('id="pwa-update-banner" class="pwa-update-banner hidden"');
    expect(tpl).toContain('id="btn-pwa-apply-update"');
  });

  it('app-controller.ts conecta os botões de instalação, detecção standalone, iOS Safari, banner de update e limpeza de listeners', () => {
    const ctrl = readUiControllersSource();
    expect(ctrl).toContain("btnTopbarPwaInstall: $<HTMLButtonElement>('btn-topbar-pwa-install')");
    expect(ctrl).toContain("hubPwaInstallBtn: $<HTMLButtonElement>('hub-pwa-install-btn')");
    expect(ctrl).toContain("pwaUpdateBanner: $('pwa-update-banner')");
    expect(ctrl).toContain("btnPwaApplyUpdate: $<HTMLButtonElement>('btn-pwa-apply-update')");
    expect(ctrl).toContain('function isStandalonePwa(): boolean');
    expect(ctrl).toContain('function syncPwaInstallUi(): void');
    expect(ctrl).toContain("window.addEventListener('ridisc:pwa-installable', onPwaInstallable)");
    expect(ctrl).toContain("window.addEventListener('ridisc:pwa-installed', onPwaInstalled)");
    expect(ctrl).toContain("window.removeEventListener('ridisc:pwa-installed', onPwaInstalled)");
    expect(ctrl).toContain("window.dispatchEvent(new CustomEvent('ridisc:pwa-ready'))");
    expect(ctrl).toContain('Adicionar à Tela de Início');
  });

  it('CSS modular pwa-install.css está importado e styles.css legado permanece bit-a-bit intacto', () => {
    const uiIndex = readText('packages', 'ui', 'src', 'index.ts');
    const pwaCss = readText('packages', 'ui', 'src', 'styles', 'pwa-install.css');
    expect(uiIndex).toContain("import './styles/pwa-install.css';");
    expect(pwaCss).toContain('.pwa-install-pill');
    expect(pwaCss).toContain('.hub-pwa-install');
    expect(pwaCss).toContain('.pwa-update-banner');
    expect(pwaCss).toContain('@media (max-width: 720px)');

    const hash = createHash('sha256')
      .update(readFileSync(repoPath('packages', 'ui', 'src', 'styles.css')))
      .digest('hex')
      .toUpperCase();
    expect(hash).toBe(LEGACY_STYLES_SHA256);
  });
});
