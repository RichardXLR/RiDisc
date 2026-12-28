import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readText, repoPath, walkFiles } from './helpers.ts';

const TAURI = /@tauri-apps/;
const SRC_EXTS = ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.css', '.html', '.json'];

function scan(files: string[]): string[] {
  return files.filter((f) => TAURI.test(readFileSync(f, 'utf8')));
}

describe('auditoria: zero @tauri-apps em código compartilhado/web', () => {
  const targets: Array<[string, string]> = [
    ['packages/protocol (src+test-vectors)', 'packages/protocol'],
    ['packages/core', 'packages/core'],
    ['packages/ui', 'packages/ui'],
    ['apps/web/src', 'apps/web/src'],
  ];
  for (const [label, rel] of targets) {
    it(`${label}`, () => {
      const dir = repoPath(...rel.split('/'));
      const files = walkFiles(dir, SRC_EXTS).filter(
        // artefatos de build (dist/tsbuildinfo) são cobertos pelo teste de dist quando aplicável
        (f) => !/[\\/]dist[\\/]/.test(f) && !f.endsWith('tsbuildinfo')
      );
      expect(files.length).toBeGreaterThan(0);
      expect(scan(files)).toEqual([]);
    });
  }

  it('packages/platform/src/index.ts e web.ts não referenciam @tauri-apps', () => {
    for (const f of ['index.ts', 'web.ts', 'interfaces.ts']) {
      expect(TAURI.test(readText('packages', 'platform', 'src', f)), f).toBe(false);
    }
  });

  it('em packages/platform, somente desktop.ts importa @tauri-apps', () => {
    const files = walkFiles(repoPath('packages', 'platform', 'src'), ['.ts']);
    const offenders = scan(files).map((f) => f.split(/[\\/]/).pop());
    expect(offenders.every((n) => n === 'desktop.ts')).toBe(true);
  });

  it('apps/web não declara dependência em @tauri-apps nem importa @ridisc/platform/desktop', () => {
    const pkg = readText('apps', 'web', 'package.json');
    expect(TAURI.test(pkg)).toBe(false);
    for (const f of walkFiles(repoPath('apps', 'web', 'src'), ['.ts'])) {
      expect(readFileSync(f, 'utf8')).not.toMatch(/platform\/desktop/);
    }
  });

  it('apps/web/dist (build estático) não contém @tauri-apps nem __TAURI__ (requer build:web)', () => {
    const dist = repoPath('apps', 'web', 'dist');
    if (!existsSync(dist)) {
      // sem build: não é falha de código — o script de CI roda build:web antes.
      console.warn('apps/web/dist ausente; rode `npm run build:web` para auditar o bundle.');
      return;
    }
    const files = walkFiles(dist, ['.js', '.mjs', '.html', '.css']);
    expect(files.length).toBeGreaterThan(0);
    const offenders = files.filter((f) => /@tauri-apps|__TAURI_INTERNALS__|__TAURI__|plugin:tauri|ipc\.localhost/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
