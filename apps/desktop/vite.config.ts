import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoPublicDir = path.resolve(__dirname, '../../public');

const STATIC_ASSET_PREFIXES = [
  '/models/',
  '/vendor/ort/',
  '/wasm/',
  '/soundboard/',
  '/js/gtcrn-worklet.js',
  '/js/gtcrn-worker.js',
  '/favicon.svg',
  '/richard-avatar.jpg',
  '/voice-sound-icon.jpg',
];
const STATIC_ASSET_COPIES = [
  'favicon.svg',
  'richard-avatar.jpg',
  'voice-sound-icon.jpg',
  'models',
  'vendor/ort',
  'soundboard',
  'wasm/ridisc_dsp.wasm',
  'wasm/ridisc_dsp_simd.wasm',
  'js/gtcrn-worklet.js',
  'js/gtcrn-worker.js',
];

const MIME_MAP: Record<string, string> = {
  '.svg': 'image/svg+xml',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.onnx': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.json': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg',
};

function ridiscPublicAssetsPlugin(): Plugin {
  let outDir = path.resolve(__dirname, 'dist');
  return {
    name: 'ridisc-public-assets',
    configResolved(cfg) {
      outDir = path.resolve(cfg.root, cfg.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const cleanUrl = (req.url ?? '').split('?')[0] ?? '';
        const allowed = STATIC_ASSET_PREFIXES.some((prefix) =>
          prefix.endsWith('/') ? cleanUrl.startsWith(prefix) : cleanUrl === prefix
        );
        if (!allowed) {
          next();
          return;
        }
        const rel = cleanUrl.replace(/^\/+/, '');
        const abs = path.resolve(repoPublicDir, rel);
        if (!abs.startsWith(repoPublicDir) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
          next();
          return;
        }
        const ext = path.extname(abs).toLowerCase();
        const stat = fs.statSync(abs);
        res.setHeader('Content-Type', MIME_MAP[ext] ?? 'application/octet-stream');
        res.setHeader('Accept-Ranges', 'bytes');
        const range = req.headers.range;
        if (typeof range === 'string') {
          const m = /^bytes=(\d+)-(\d*)$/i.exec(range.trim());
          if (m) {
            const start = Number(m[1]);
            const end = m[2] ? Math.min(stat.size - 1, Number(m[2])) : stat.size - 1;
            if (start >= 0 && start <= end && end < stat.size) {
              res.statusCode = 206;
              res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
              res.setHeader('Content-Length', String(end - start + 1));
              fs.createReadStream(abs, { start, end }).pipe(res);
              return;
            }
          }
        }
        res.setHeader('Content-Length', String(stat.size));
        fs.createReadStream(abs).pipe(res);
      });
    },
    closeBundle() {
      for (const rel of STATIC_ASSET_COPIES) {
        const src = path.join(repoPublicDir, rel);
        const dst = path.join(outDir, rel);
        if (!fs.existsSync(src)) continue;
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.cpSync(src, dst, { recursive: true, force: true });
      }
    },
  };
}

function resolveDesktopManualChunk(id: string): string | undefined {
  const normalized = id.replace(/\\/g, '/');

  if (normalized.includes('/packages/protocol/')) {
    return 'protocol';
  }
  // Route lazy collab & soundboard core modules into their own async chunks BEFORE `/packages/core/` catch-all
  if (normalized.includes('/packages/core/') && normalized.includes('/collab-workspace')) {
    return 'collab-core';
  }
  if (
    normalized.includes('/packages/core/') &&
    (normalized.includes('/soundboard.') || normalized.includes('/soundboard-pack.'))
  ) {
    return 'soundboard';
  }
  if (normalized.includes('/packages/core/')) {
    return 'core';
  }
  if (
    normalized.includes('/packages/ui/') &&
    normalized.includes('/controllers/native-screen-stream')
  ) {
    return 'native-screen';
  }
  if (
    normalized.includes('/packages/ui/') &&
    normalized.includes('/controllers/diagnostics-modal')
  ) {
    return 'diag-modal';
  }
  if (
    normalized.includes('/packages/ui/') &&
    normalized.includes('/controllers/watch-party-controller')
  ) {
    return 'watch-party';
  }
  if (
    normalized.includes('/packages/ui/') &&
    normalized.includes('/controllers/soundboard-controller')
  ) {
    return 'soundboard';
  }
  if (
    normalized.includes('/packages/ui/') &&
    normalized.includes('/controllers/whiteboard-controller')
  ) {
    return 'whiteboard';
  }
  if (
    normalized.includes('/packages/ui/') &&
    normalized.includes('/controllers/notepad-controller')
  ) {
    return 'notepad';
  }
  if (normalized.includes('/packages/ui/')) {
    return 'ui';
  }
  return undefined;
}

export default defineConfig({
  publicDir: false,
  plugins: [ridiscPublicAssetsPlugin()],
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
    fs: {
      allow: [path.resolve(__dirname, '../..')],
    },
  },
  build: {
    outDir: 'dist',
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 700,
    rollupOptions: {
      treeshake: {
        moduleSideEffects(id) {
          const normalized = id.replace(/\\/g, '/');
          if (
            /\/packages\/core\/(?:src|dist)\/(?:soundboard|soundboard-pack|collab-workspace)\.(?:ts|js)$/.test(
              normalized
            )
          ) {
            return false;
          }
          return true;
        },
      },
      output: {
        manualChunks: resolveDesktopManualChunk,
      },
    },
  },
});
