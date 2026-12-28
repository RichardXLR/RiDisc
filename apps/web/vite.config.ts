import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoPublicDir = path.resolve(__dirname, '../../public');
const CLOUDFLARE_MAX_FILE_BYTES = 25 * 1024 * 1024; // 25 MiB official Cloudflare Pages limit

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
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
};

function verifyCloudflareFileSizeLimit(dir: string): void {
  const stack: string[] = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        const size = fs.statSync(fullPath).size;
        if (size >= CLOUDFLARE_MAX_FILE_BYTES) {
          const rel = path.relative(dir, fullPath);
          throw new Error(
            `Cloudflare Pages 25 MiB limit exceeded by ${rel} (${(size / 1_048_576).toFixed(2)} MiB)`
          );
        }
      }
    }
  }
}

function ridiscWebAssetsPlugin(): Plugin {
  let outDir = path.resolve(__dirname, 'dist');
  return {
    name: 'ridisc-web-public-assets',
    configResolved(cfg) {
      outDir = path.resolve(cfg.root, cfg.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        // Mirror Cloudflare Pages COOP/COEP headers during local Vite dev
        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
        res.setHeader('Cross-Origin-Embedder-Policy', 'credentialless');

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
    writeBundle(_, bundle) {
      // The first page load happens before the worker controls it. Include all
      // hashed chunks (including dynamic imports) in the initial offline snapshot.
      const assets = Object.keys(bundle)
        .filter((file) => file.startsWith('assets/') && /\.(js|css)$/.test(file))
        .sort()
        .map((file) => '/' + file);
      const worker = fs.readFileSync(path.join(__dirname, 'public/sw.js'), 'utf8');
      const revisionHash = createHash('sha256')
        .update(worker)
        .update(fs.readFileSync(path.join(outDir, 'index.html')))
        .update(JSON.stringify(assets));
      if (!assets.length) throw new Error('Missing PWA build manifest');

      for (const rel of STATIC_ASSET_COPIES) {
        const src = path.join(repoPublicDir, rel);
        const dst = path.join(outDir, rel);
        if (!fs.existsSync(src)) continue;
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.cpSync(src, dst, { recursive: true, force: true });
      }
      // Unhashed worklets, models and icons can change without affecting any JS chunk.
      // Include their actual bytes so a static-only release gets a fresh offline cache.
      const hashResource = (relative: string): void => {
        const full = path.join(outDir, relative);
        if (fs.statSync(full).isDirectory()) {
          for (const child of fs.readdirSync(full).sort()) hashResource(relative + '/' + child);
          return;
        }
        const digest = createHash('sha256').update(fs.readFileSync(full)).digest();
        revisionHash.update(relative).update(digest);
      };
      for (const rel of [...STATIC_ASSET_COPIES, 'icons', 'manifest.webmanifest']) {
        if (rel !== 'soundboard' && fs.existsSync(path.join(outDir, rel))) hashResource(rel);
      }
      const revision = revisionHash.digest('hex').slice(0, 16);
      fs.writeFileSync(path.join(outDir, 'sw.js'),
        `self.__RIDISC_BUILD = ${JSON.stringify({ revision, assets })};\n${worker}`);
      verifyCloudflareFileSizeLimit(outDir);
    },
  };
}

function resolveManualChunk(id: string): string | undefined {
  const normalized = id.replace(/\\/g, '/');

  // Keep lazy-loaded js-libp2p + its transitive deps isolated in an async chunk
  if (
    normalized.includes('/packages/platform/src/web-libp2p') ||
    normalized.includes('/node_modules/libp2p/') ||
    normalized.includes('/node_modules/@libp2p/') ||
    normalized.includes('/node_modules/@chainsafe/') ||
    normalized.includes('/node_modules/@multiformats/') ||
    normalized.includes('/node_modules/multiformats/') ||
    normalized.includes('/node_modules/uint8arrays/') ||
    normalized.includes('/node_modules/uint8arraylist/') ||
    normalized.includes('/node_modules/protons-runtime/') ||
    normalized.includes('/node_modules/it-') ||
    normalized.includes('/node_modules/@noble/') ||
    normalized.includes('/node_modules/race-signal/') ||
    normalized.includes('/node_modules/any-signal/') ||
    normalized.includes('/node_modules/abort-error/') ||
    normalized.includes('/node_modules/mortice/') ||
    normalized.includes('/node_modules/main-event/') ||
    normalized.includes('/node_modules/progress-events/') ||
    normalized.includes('/node_modules/p-queue/') ||
    normalized.includes('/node_modules/p-timeout/') ||
    normalized.includes('/node_modules/p-defer/') ||
    normalized.includes('/node_modules/p-fifo/') ||
    normalized.includes('/node_modules/cborg/') ||
    normalized.includes('/node_modules/err-code/') ||
    normalized.includes('/node_modules/retimer/')
  ) {
    return 'libp2p';
  }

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
  // Keep lazy-loaded Desktop native capture, Diagnostics modal & Collab/Soundboard UI strictly out of eager Web UI chunk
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
  // Serve & copy apps/web/public/* (_headers, _redirects, manifest.webmanifest, sw.js, icons/*)
  publicDir: 'public',
  plugins: [ridiscWebAssetsPlugin()],
  server: {
    port: 5174,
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
        manualChunks: resolveManualChunk,
      },
    },
  },
});
