// Zero-dependency local dev server mirroring Vercel's static + /api/signal.js runtime 1:1.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import signalHandler from './api/signal.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 3000);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.wasm': 'application/wasm',
  '.onnx': 'application/octet-stream',
};

function enhanceResponse(res) {
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (data) => {
    if (!res.headersSent) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
    }
    res.end(JSON.stringify(data));
  };
  return res;
}

async function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 3 * 1024 * 1024) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve(raw);
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  enhanceResponse(res);
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  // Mount Vercel Serverless Function at /api/signal
  if (pathname === '/api/signal' || pathname === '/api/signal.js') {
    if (req.method === 'POST') {
      try {
        req.body = await readBody(req);
      } catch {
        res.status(413).json({ ok: false, error: 'Payload muito grande' });
        return;
      }
    }
    return signalHandler(req, res);
  }

  // Static files from public/
  const relPath = pathname === '/' ? '/index.html' : pathname;
  const normalized = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
  let filePath = path.join(PUBLIC_DIR, normalized);

  try {
    let stat = await fs.stat(filePath).catch(() => null);
    if (!stat || !stat.isFile()) {
      // SPA fallback like vercel.json rewrite
      filePath = path.join(PUBLIC_DIR, 'index.html');
      stat = await fs.stat(filePath);
    }
    const ext = path.extname(filePath).toLowerCase();
    res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-cache');
    const content = await fs.readFile(filePath);
    res.statusCode = 200;
    res.end(content);
  } catch {
    res.statusCode = 404;
    res.end('Not found');
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n  RiDisc rodando em http://localhost:${PORT}`);
  console.log(`  API de sinalizacao: http://localhost:${PORT}/api/signal\n`);
});
