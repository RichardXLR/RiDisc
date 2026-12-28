import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderAppTemplate } from '../packages/ui/src/template.ts';

const ROOT = resolve(import.meta.dirname, '..');

describe('RiDisc v2.0.13: Richard full-color portrait next to Instagram & cinematic motion contracts', () => {
  it('bundles valid JPEG portrait at public/richard-avatar.jpg and mirrors into Web & Desktop dist when built', () => {
    const srcPath = resolve(ROOT, 'public/richard-avatar.jpg');
    expect(existsSync(srcPath)).toBe(true);
    const bytes = readFileSync(srcPath);
    // JPEG SOI (FF D8 FF) & EOI (FF D9)
    expect(bytes.length).toBeGreaterThan(2_000);
    expect(bytes[0]).toBe(0xff);
    expect(bytes[1]).toBe(0xd8);
    expect(bytes[2]).toBe(0xff);
    expect(bytes[bytes.length - 2]).toBe(0xff);
    expect(bytes[bytes.length - 1]).toBe(0xd9);

    const webDist = resolve(ROOT, 'apps/web/dist/richard-avatar.jpg');
    if (existsSync(webDist)) {
      expect(readFileSync(webDist).equals(bytes)).toBe(true);
    }
    const desktopDist = resolve(ROOT, 'apps/desktop/dist/richard-avatar.jpg');
    if (existsSync(desktopDist)) {
      expect(readFileSync(desktopDist).equals(bytes)).toBe(true);
    }
  });

  it('places Richard portrait right next to @richard.ittou in BOTH Hub (#hub-credits) and Settings (#settings-credits)', () => {
    const html = renderAppTemplate();

    const hubMatch = html.match(/<footer id="hub-credits"[\s\S]*?<\/footer>/);
    expect(hubMatch).not.toBeNull();
    const hubBlock = hubMatch![0];
    expect(hubBlock).toContain('class="credits-ig-cluster"');
    expect(hubBlock).toContain('src="/richard-avatar.jpg"');
    expect(hubBlock).toContain('<span>@richard.ittou</span>');
    expect(hubBlock.indexOf('/richard-avatar.jpg')).toBeLessThan(hubBlock.indexOf('<span>@richard.ittou</span>'));

    const settingsMatch = html.match(/<section id="settings-credits"[\s\S]*?<\/section>/);
    expect(settingsMatch).not.toBeNull();
    const settingsBlock = settingsMatch![0];
    expect(settingsBlock).toContain('class="credits-ig-cluster"');
    expect(settingsBlock).not.toContain('credits-monogram');
    expect(settingsBlock).toContain('src="/richard-avatar.jpg"');
    expect(settingsBlock).toContain('<span>@richard.ittou</span>');
    expect(settingsBlock.indexOf('/richard-avatar.jpg')).toBeLessThan(
      settingsBlock.indexOf('<span>@richard.ittou</span>')
    );
  });

  it('guarantees original full color by default (no grayscale/desaturation/dimming) on .credits-portrait-img', () => {
    const css = readFileSync(resolve(ROOT, 'packages/ui/src/styles/credits-showcase.css'), 'utf8');
    const ruleMatch = css.match(/\.credits-portrait-img\s*\{[\s\S]*?\}/);
    expect(ruleMatch).not.toBeNull();
    const rule = ruleMatch![0];
    expect(rule).toContain('filter: none !important;');
    expect(rule).toContain('opacity: 1 !important;');
    expect(rule).toContain('mix-blend-mode: normal !important;');
    expect(css).not.toMatch(/grayscale/i);
  });

  it('precaches /richard-avatar.jpg in sw.js v2.0.13 and configures static copies in Web & Desktop Vite configs', () => {
    const sw = readFileSync(resolve(ROOT, 'apps/web/public/sw.js'), 'utf8');
    expect(sw).toContain("const CACHE_NAME = 'ridisc-web-v2.1.0';");
    expect(sw).toContain("'/richard-avatar.jpg'");

    const webVite = readFileSync(resolve(ROOT, 'apps/web/vite.config.ts'), 'utf8');
    const desktopVite = readFileSync(resolve(ROOT, 'apps/desktop/vite.config.ts'), 'utf8');
    expect(webVite).toContain("'richard-avatar.jpg'");
    expect(desktopVite).toContain("'richard-avatar.jpg'");
  });
});
