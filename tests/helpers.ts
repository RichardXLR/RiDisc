import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function repoPath(...parts: string[]): string {
  return join(REPO_ROOT, ...parts);
}

export function readText(...parts: string[]): string {
  return readFileSync(repoPath(...parts), 'utf8');
}

/**
 * The 8 independent domain controllers extracted from `packages/ui/src/app-controller.ts`.
 */
export const EXTRACTED_APP_CONTROLLER_FILES = [
  'app-dom-state.ts',
  'chat-audio-controller.ts',
  'chat-files-controller.ts',
  'media-lightbox-controller.ts',
  'room-session-controller.ts',
  'screen-share-controller.ts',
  'settings-profile-controller.ts',
  'voice-camera-controller.ts',
] as const;

/**
 * Returns the concatenated source of `packages/ui/src/app-controller.ts` and
 * the 8 domain controllers extracted from it under `packages/ui/src/controllers/`.
 * Preserves the exact scope of the pre-modularization `app-controller.ts` for
 * static source-guard tests without pulling in unrelated utility modules.
 */
export function readUiControllersSource(): string {
  const controllersDir = repoPath('packages', 'ui', 'src', 'controllers');
  const controllerFiles = EXTRACTED_APP_CONTROLLER_FILES.map((name) =>
    readFileSync(join(controllersDir, name), 'utf8')
  );
  return [readText('packages', 'ui', 'src', 'app-controller.ts'), ...controllerFiles].join('\n\n');
}

export interface Vectors {
  version: number;
  identity: { seedHex: string; publicKeyHex: string; peerId: string };
  canonical: { input: unknown; expectedJson: string; expectedUtf8Hex: string };
  signedInvite: {
    payload: {
      version: 1;
      issuerPeerId: string;
      issuerPublicKeyHex: string;
      issuerName: string;
      addrs: string[];
      communityId: string | null;
      communityName: string | null;
      issuedAt: number;
      expiresAt: number;
    };
    signingBytesUtf8: string;
    signatureHex: string;
    inviteCode: string;
  };
  signedChatEvent: {
    body: {
      version: 1;
      eventId: string;
      kind: string;
      communityId: string | null;
      channelId: string | null;
      authorPeerId: string;
      authorPublicKeyHex: string;
      ts: number;
      payload: unknown;
    };
    signingBytesUtf8: string;
    signatureHex: string;
  };
  passwordRoom: { password: string; roomId: string; gossipTopic: string; roomKeyHex: string };
  encryptedBackup: { password: string; backup: Record<string, unknown> };
}

export function loadVectors(): Vectors {
  return JSON.parse(readText('packages', 'protocol', 'test-vectors', 'canonical-v1.json')) as Vectors;
}

/** Percorre recursivamente arquivos (ignora node_modules/target/.git). */
export function walkFiles(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (name === 'node_modules' || name === 'target' || name === '.git') continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkFiles(full, exts));
    else if (exts.some((e) => name.endsWith(e))) out.push(full);
  }
  return out;
}
