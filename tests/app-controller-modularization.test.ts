import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readText, repoPath } from './helpers.ts';

describe('Modularização do app-controller.ts em controladores de domínio independentes', () => {
  const EXPECTED_CONTROLLERS = [
    { file: 'app-dom-state.ts', exports: ['createInitialAppState', 'bindAppElements'] },
    { file: 'media-lightbox-controller.ts', exports: ['createMediaLightboxController'] },
    { file: 'chat-audio-controller.ts', exports: ['createChatAudioController'] },
    { file: 'screen-share-controller.ts', exports: ['createScreenShareController'] },
    { file: 'voice-camera-controller.ts', exports: ['createVoiceCameraController'] },
    { file: 'chat-files-controller.ts', exports: ['createChatFilesController'] },
    { file: 'room-session-controller.ts', exports: ['createRoomSessionController'] },
    { file: 'settings-profile-controller.ts', exports: ['createSettingsProfileController'] },
  ] as const;

  it('mantém packages/ui/src/app-controller.ts enxuto (< 3.500 linhas) atuando como orquestrador', () => {
    const src = readText('packages', 'ui', 'src', 'app-controller.ts');
    const lineCount = src.split(/\r?\n/).length;
    expect(lineCount).toBeLessThan(3500);

    for (const entry of EXPECTED_CONTROLLERS) {
      for (const fnName of entry.exports) {
        expect(src, `app-controller.ts deve conectar ${fnName}`).toContain(fnName);
      }
    }
  });

  it('separa voz, tela nativa, chat/arquivos, áudio, mídia/lightbox, sala e configurações em módulos independentes', () => {
    const controllersDir = repoPath('packages', 'ui', 'src', 'controllers');
    for (const entry of EXPECTED_CONTROLLERS) {
      const filePath = join(controllersDir, entry.file);
      expect(existsSync(filePath), `${entry.file} deve existir`).toBe(true);
      const content = readFileSync(filePath, 'utf8');
      for (const fnName of entry.exports) {
        expect(content, `${entry.file} deve exportar ${fnName}`).toContain(`export function ${fnName}`);
      }
    }
  });

  it('garante zero importações de @tauri-apps em app-controller.ts e em todos os controladores de packages/ui', () => {
    const appSrc = readText('packages', 'ui', 'src', 'app-controller.ts');
    expect(appSrc).not.toMatch(/@tauri-apps/);

    const controllersDir = repoPath('packages', 'ui', 'src', 'controllers');
    const files = readdirSync(controllersDir).filter((name) => name.endsWith('.ts'));
    expect(files.length).toBeGreaterThanOrEqual(EXPECTED_CONTROLLERS.length);
    for (const name of files) {
      const content = readFileSync(join(controllersDir, name), 'utf8');
      expect(content, `packages/ui/src/controllers/${name} não deve importar @tauri-apps`).not.toMatch(
        /@tauri-apps/
      );
    }
  });

  it('preserva packages/ui/src/styles.css byte-a-byte intocado (SHA-256)', () => {
    const cssBytes = readFileSync(repoPath('packages', 'ui', 'src', 'styles.css'));
    const sha256 = createHash('sha256').update(cssBytes).digest('hex').toUpperCase();
    expect(sha256).toBe('9121B7CDA02C6D09C730C19F95718134B820D89C97BECA0FE0ABA76CFABDFBAB');
  });
});
