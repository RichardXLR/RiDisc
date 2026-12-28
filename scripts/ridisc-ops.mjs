#!/usr/bin/env node
/**
 * RiDisc Release, Deploy & Auto-Watch Automation CLI (Zero External Dependencies)
 *
 * Commands:
 *   node scripts/ridisc-ops.mjs status           -> Shows version, pending changes & deploy readiness
 *   node scripts/ridisc-ops.mjs setup            -> 10-second Cloudflare API Token wizard (.env.deploy.local)
 *   node scripts/ridisc-ops.mjs web [--force] [--skip-check] [--skip-upload]
 *                                                -> Builds & publishes https://ridisc.pages.dev (static, delta SHA-256)
 *   node scripts/ridisc-ops.mjs exe [--full] [--no-bundle] [--force] [--skip-check] [--open]
 *                                                -> Fast incremental .exe + NSIS installer -> release-output/
 *   node scripts/ridisc-ops.mjs all [--full] [--force] [--open]
 *                                                -> Smart-detects changes, publishes Web + builds EXE/NSIS
 *   node scripts/ridisc-ops.mjs watch [--web-only | --exe-only] [--bundle]
 *                                                -> Auto-rebuilds/publishes whenever any source file changes
 *   node scripts/ridisc-ops.mjs bump <X.Y.Z>     -> Atomically updates version across Cargo, Tauri, npm, SW & tests
 */

import { execSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WEB_DIST = path.join(ROOT, 'apps', 'web', 'dist');
const DESKTOP_DIST = path.join(ROOT, 'apps', 'desktop', 'dist');
const RELEASE_OUT = path.join(ROOT, 'release-output');
const CACHE_FILE = path.join(ROOT, '.ridisc-build-cache.json');
const ENV_DEPLOY_FILE = path.join(ROOT, '.env.deploy.local');

const DEFAULT_CF_ACCOUNT_ID = 'bbc13bf8a39c6019109d0f3f450fa60b';
const DEFAULT_CF_PROJECT = 'ridisc';
const DEFAULT_PROD_URL = 'https://ridisc.pages.dev';
const LEGACY_STYLES_SHA256 =
  '9121B7CDA02C6D09C730C19F95718134B820D89C97BECA0FE0ABA76CFABDFBAB';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.wasm': 'application/wasm',
  '.onnx': 'application/octet-stream',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

const CF_SKIP_MANIFEST_FILES = new Set([
  '/_headers',
  '/_redirects',
  '/_routes.json',
  '/_worker.js',
]);

// ---------------------------------------------------------------------------
// Console Styling & Helpers
// ---------------------------------------------------------------------------
const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
  magenta: '\x1b[35m',
};

function logInfo(msg) {
  console.log(`${C.cyan}[RiDisc]${C.reset} ${msg}`);
}
function logOk(msg) {
  console.log(`${C.green}[OK]${C.reset} ${msg}`);
}
function logWarn(msg) {
  console.log(`${C.yellow}[AVISO]${C.reset} ${msg}`);
}
function logErr(msg) {
  console.error(`${C.red}[ERRO]${C.reset} ${msg}`);
}
function fmtSecs(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}
function fmtMiB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function getCargoTargetDir() {
  if (process.env.CARGO_TARGET_DIR) return process.env.CARGO_TARGET_DIR;
  if (fs.existsSync('D:\\')) return 'D:\\cargo-target';
  return path.join(ROOT, 'target');
}

function getCurrentVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  return pkg.version;
}

function loadDeployEnv() {
  const out = {
    token: process.env.CLOUDFLARE_API_TOKEN || '',
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID || DEFAULT_CF_ACCOUNT_ID,
    project: process.env.CLOUDFLARE_PAGES_PROJECT || DEFAULT_CF_PROJECT,
  };
  if (fs.existsSync(ENV_DEPLOY_FILE)) {
    const raw = fs.readFileSync(ENV_DEPLOY_FILE, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
      if (k === 'CLOUDFLARE_API_TOKEN' && !out.token) out.token = v;
      if (k === 'CLOUDFLARE_ACCOUNT_ID' && v) out.accountId = v;
      if (k === 'CLOUDFLARE_PAGES_PROJECT' && v) out.project = v;
    }
  }
  return out;
}

function loadCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    }
  } catch {
    // ignore corrupt cache
  }
  return {};
}

function saveCache(patch) {
  const next = { ...loadCache(), ...patch, updatedAt: new Date().toISOString() };
  fs.writeFileSync(CACHE_FILE, JSON.stringify(next, null, 2), 'utf8');
}

function verifyLegacyStylesImmutable() {
  const stylesPath = path.join(ROOT, 'packages', 'ui', 'src', 'styles.css');
  if (!fs.existsSync(stylesPath)) return;
  const hash = crypto
    .createHash('sha256')
    .update(fs.readFileSync(stylesPath))
    .digest('hex')
    .toUpperCase();
  if (hash !== LEGACY_STYLES_SHA256) {
    throw new Error(
      `Guarda de segurança: packages/ui/src/styles.css foi modificado! Esperado ${LEGACY_STYLES_SHA256}, obtido ${hash}`
    );
  }
}

// ---------------------------------------------------------------------------
// Fast Directory Fingerprinting (mtime + size for instant change detection)
// ---------------------------------------------------------------------------
const IGNORE_DIRS = new Set([
  'node_modules',
  'dist',
  'target',
  '.git',
  'release-output',
  '.vite',
]);

function walkFiles(absPath, out = []) {
  if (!fs.existsSync(absPath)) return out;
  const st = fs.statSync(absPath);
  if (st.isFile()) {
    out.push({ abs: absPath, size: st.size, mtimeMs: Math.trunc(st.mtimeMs) });
    return out;
  }
  if (!st.isDirectory()) return out;
  for (const entry of fs.readdirSync(absPath, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const child = path.join(absPath, entry.name);
    if (entry.isDirectory()) {
      walkFiles(child, out);
    } else if (entry.isFile()) {
      const fst = fs.statSync(child);
      out.push({ abs: child, size: fst.size, mtimeMs: Math.trunc(fst.mtimeMs) });
    }
  }
  return out;
}

function fingerprintPaths(relPaths) {
  const files = [];
  for (const rel of relPaths) {
    walkFiles(path.join(ROOT, rel), files);
  }
  files.sort((a, b) => a.abs.localeCompare(b.abs));
  const h = crypto.createHash('sha256');
  for (const f of files) {
    h.update(`${path.relative(ROOT, f.abs)}|${f.size}|${f.mtimeMs}\n`);
  }
  return h.digest('hex').slice(0, 20);
}

function getFingerprints() {
  return {
    web: fingerprintPaths([
      'packages/protocol/src',
      'packages/platform/src',
      'packages/core/src',
      'packages/ui/src',
      'apps/web/src',
      'apps/web/public',
      'apps/web/index.html',
      'apps/web/vite.config.ts',
      'apps/web/package.json',
      'public',
    ]),
    desktopUi: fingerprintPaths([
      'packages/protocol/src',
      'packages/platform/src',
      'packages/core/src',
      'packages/ui/src',
      'apps/desktop/src',
      'apps/desktop/index.html',
      'apps/desktop/vite.config.ts',
      'apps/desktop/package.json',
      'public',
    ]),
    rust: fingerprintPaths([
      'Cargo.toml',
      'Cargo.lock',
      'crates/core/src',
      'crates/core/Cargo.toml',
      'crates/network/src',
      'crates/network/Cargo.toml',
      'apps/desktop/src-tauri/src',
      'apps/desktop/src-tauri/Cargo.toml',
      'apps/desktop/src-tauri/tauri.conf.json',
      'apps/desktop/src-tauri/build.rs',
      'apps/desktop/src-tauri/capabilities',
    ]),
  };
}

// ---------------------------------------------------------------------------
// Command Runner (Windows-safe, streaming output)
// ---------------------------------------------------------------------------
function runCmd(cmd, args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const isWin = process.platform === 'win32';
    const env = {
      ...process.env,
      CARGO_TARGET_DIR: getCargoTargetDir(),
      ...extraEnv,
    };
    const spawnCmd = isWin && (cmd === 'npm' || cmd === 'npx') ? 'cmd.exe' : cmd;
    const spawnArgs =
      isWin && (cmd === 'npm' || cmd === 'npx') ? ['/d', '/s', '/c', `${cmd}.cmd`, ...args] : args;
    const child = spawn(spawnCmd, spawnArgs, {
      cwd: ROOT,
      stdio: 'inherit',
      shell: false,
      env,
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Comando falhou (${cmd} ${args.join(' ')}): exit code ${code}`));
    });
  });
}

function stopRunningDesktopApp() {
  if (process.platform !== 'win32') return;
  try {
    execSync('taskkill /F /IM ridisc-desktop.exe 2>nul', { stdio: 'ignore' });
  } catch {
    // not running
  }
}

// ---------------------------------------------------------------------------
// Cloudflare Pages Direct Static Deploy (Zero Dependencies, Delta SHA-256)
// ---------------------------------------------------------------------------
async function cfJsonRequest(urlPath, { method = 'GET', token, body } = {}) {
  const headers = { Authorization: `Bearer ${token}` };
  let finalBody = body;
  if (body !== undefined && !(body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    finalBody = JSON.stringify(body);
  }
  const res = await fetch(`https://api.cloudflare.com/client/v4${urlPath}`, {
    method,
    headers,
    body: finalBody,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Cloudflare HTTP ${res.status} (não-JSON) em ${urlPath}: ${text.slice(0, 220)}`);
  }
  if (!res.ok || !json.success) {
    throw new Error(
      `Cloudflare HTTP ${res.status} em ${urlPath}: ${JSON.stringify(json.errors || json)}`
    );
  }
  return json.result;
}

async function deployWebToCloudflarePages() {
  const { token, accountId, project } = loadDeployEnv();
  if (!token) {
    logWarn('CLOUDFLARE_API_TOKEN não configurado.');
    console.log(
      `  ${C.bold}Execute uma única vez:${C.reset} ${C.cyan}npm run pub:setup${C.reset} (ou clique em ${C.cyan}Configurar-Cloudflare.cmd${C.reset})`
    );
    console.log(
      `  ${C.dim}O build local em apps/web/dist já está pronto; configure o token para publicar em 5s.${C.reset}`
    );
    return { uploaded: false, reason: 'missing-token' };
  }

  // Safety guard: NEVER allow Workers/Functions to slip into static Pages
  if (
    fs.existsSync(path.join(WEB_DIST, '_worker.js')) ||
    fs.existsSync(path.join(WEB_DIST, 'functions'))
  ) {
    throw new Error(
      'Bloqueado: _worker.js ou functions/ encontrado em apps/web/dist. O RiDisc Web deve permanecer 100% estático (uses_functions: false).'
    );
  }

  const t0 = Date.now();
  logInfo(`Obtendo token de upload do Cloudflare Pages (${project})...`);
  const tokRes = await cfJsonRequest(
    `/accounts/${accountId}/pages/projects/${project}/upload-token`,
    { method: 'GET', token }
  );
  const uploadJwt = tokRes.jwt;

  // Walk & hash all static assets in apps/web/dist
  const distFiles = walkFiles(WEB_DIST).map((f) => {
    const rel = '/' + path.relative(WEB_DIST, f.abs).replace(/\\/g, '/');
    return { ...f, rel };
  });

  const staticAssets = distFiles
    .filter((f) => !CF_SKIP_MANIFEST_FILES.has(f.rel))
    .map((f) => {
      const raw = fs.readFileSync(f.abs);
      const b64 = raw.toString('base64');
      const ext = path.extname(f.abs).toLowerCase();
      const extNoDot = ext.startsWith('.') ? ext.slice(1) : '';
      const hash = crypto
        .createHash('sha256')
        .update(b64 + extNoDot)
        .digest('hex')
        .slice(0, 32);
      return {
        rel: f.rel,
        size: f.size,
        hash,
        contentType: MIME_TYPES[ext] || 'application/octet-stream',
        b64,
      };
    });

  const manifest = {};
  for (const a of staticAssets) manifest[a.rel] = a.hash;
  const allHashes = staticAssets.map((a) => a.hash);

  // Delta check: upload ONLY changed/missing assets
  const missing = await cfJsonRequest('/pages/assets/check-missing', {
    method: 'POST',
    token: uploadJwt,
    body: { hashes: allHashes },
  });
  const missingSet = new Set(missing);
  const toUpload = staticAssets.filter((a) => missingSet.has(a.hash));
  logInfo(
    `Assets preparados: ${staticAssets.length} totais · ${C.bold}${toUpload.length} novos/alterados${C.reset} para envio.`
  );

  // Batch upload (<= 18 MiB base64 per batch)
  const batches = [];
  let cur = [];
  let curBytes = 0;
  for (const a of toUpload) {
    const est = a.b64.length + 256;
    if (cur.length > 0 && curBytes + est > 18 * 1024 * 1024) {
      batches.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(a);
    curBytes += est;
  }
  if (cur.length > 0) batches.push(cur);

  for (let i = 0; i < batches.length; i += 1) {
    const batch = batches[i];
    const kb = Math.round(batch.reduce((s, x) => s + x.size, 0) / 1024);
    logInfo(`Enviando lote ${i + 1}/${batches.length} (${batch.length} arquivos, ${kb} KB)...`);
    await cfJsonRequest('/pages/assets/upload', {
      method: 'POST',
      token: uploadJwt,
      body: batch.map((f) => ({
        key: f.hash,
        value: f.b64,
        metadata: { contentType: f.contentType },
        base64: true,
      })),
    });
  }

  await cfJsonRequest('/pages/assets/upsert-hashes', {
    method: 'POST',
    token: uploadJwt,
    body: { hashes: allHashes },
  });

  // Create production deployment with _headers + _redirects
  const form = new FormData();
  form.append('manifest', JSON.stringify(manifest));
  const headersPath = path.join(WEB_DIST, '_headers');
  if (fs.existsSync(headersPath)) {
    form.append(
      '_headers',
      new Blob([fs.readFileSync(headersPath, 'utf8')], { type: 'text/plain' }),
      '_headers'
    );
  }
  const redirectsPath = path.join(WEB_DIST, '_redirects');
  if (fs.existsSync(redirectsPath)) {
    form.append(
      '_redirects',
      new Blob([fs.readFileSync(redirectsPath, 'utf8')], { type: 'text/plain' }),
      '_redirects'
    );
  }

  logInfo('Publicando deploy em produção...');
  const deploy = await cfJsonRequest(`/accounts/${accountId}/pages/projects/${project}/deployments`, {
    method: 'POST',
    token,
    body: form,
  });

  // Poll until active
  let finalDeploy = deploy;
  for (let i = 0; i < 20; i += 1) {
    const st = finalDeploy.latest_stage;
    if (st && (st.status === 'success' || st.status === 'failure')) break;
    await new Promise((r) => setTimeout(r, 1500));
    finalDeploy = await cfJsonRequest(
      `/accounts/${accountId}/pages/projects/${project}/deployments/${deploy.id}`,
      { method: 'GET', token }
    );
  }

  if (finalDeploy.latest_stage?.status !== 'success') {
    throw new Error(
      `Deploy Cloudflare falhou: ${JSON.stringify(finalDeploy.latest_stage)}`
    );
  }
  if (finalDeploy.uses_functions) {
    throw new Error('ERRO CRÍTICO: deploy ativou Pages Functions (uses_functions: true)!');
  }

  // Quick live smoke check on https://ridisc.pages.dev
  const [rootRes, swRes] = await Promise.all([
    fetch(`${DEFAULT_PROD_URL}/`, { cache: 'no-store' }),
    fetch(`${DEFAULT_PROD_URL}/sw.js`, { cache: 'no-store' }),
  ]);
  const swText = await swRes.text();
  const coop = rootRes.headers.get('cross-origin-opener-policy');
  const coep = rootRes.headers.get('cross-origin-embedder-policy');
  const ver = getCurrentVersion();
  const swMatch = swText.includes(`ridisc-web-v${ver}`);

  logOk(
    `Site publicado em ${fmtSecs(Date.now() - t0)}! Deploy ${finalDeploy.id} (uses_functions: false)`
  );
  logOk(
    `Live check ${DEFAULT_PROD_URL}: HTTP ${rootRes.status} · COOP=${coop} · COEP=${coep} · SW=ridisc-web-v${ver} (${swMatch ? 'OK' : 'DIFF'})`
  );
  return { uploaded: true, id: finalDeploy.id, url: DEFAULT_PROD_URL };
}

// ---------------------------------------------------------------------------
// Core Tasks: web, exe, all, setup, status, bump, watch
// ---------------------------------------------------------------------------
async function taskWeb({ force = false, skipCheck = false, skipUpload = false } = {}) {
  const t0 = Date.now();
  verifyLegacyStylesImmutable();
  const fps = getFingerprints();
  const cache = loadCache();

  if (!force && cache.webBuiltFp === fps.web && fs.existsSync(path.join(WEB_DIST, 'index.html'))) {
    logInfo('Nenhuma alteração detectada no código Web — reutilizando apps/web/dist atual.');
  } else {
    if (!skipCheck) {
      logInfo('Validando tipos TypeScript (incremental)...');
      await runCmd('npm', ['run', 'typecheck']);
    }
    logInfo('Compilando Site Web (Vite produção)...');
    await runCmd('npm', ['run', 'build:web']);
    saveCache({ webBuiltFp: fps.web });
    logOk(`Build Web concluído em ${fmtSecs(Date.now() - t0)}.`);
  }

  if (skipUpload) {
    logInfo('--skip-upload ativo: pulando envio para Cloudflare Pages.');
    return;
  }

  if (!force && cache.webDeployedFp === fps.web) {
    logOk('Produção já está atualizada com este exato build Web (use --force para reenviar).');
    return;
  }

  const res = await deployWebToCloudflarePages();
  if (res.uploaded) {
    saveCache({ webDeployedFp: fps.web, lastDeployId: res.id });
  }
}

async function taskExe({
  full = false,
  noBundle = false,
  force = false,
  skipCheck = false,
  openDir = false,
} = {}) {
  const t0 = Date.now();
  verifyLegacyStylesImmutable();
  const fps = getFingerprints();
  const cache = loadCache();
  const modeLabel = full ? 'release-lto' : 'release-fast';
  const ver = getCurrentVersion();
  const targetDir = getCargoTargetDir();
  const combinedFp = `${fps.desktopUi}:${fps.rust}:${modeLabel}:${noBundle ? 'exe' : 'nsis'}`;

  const outExe = path.join(RELEASE_OUT, 'RiDisc.exe');
  const outSetup = path.join(RELEASE_OUT, 'RiDisc Instalador.exe');

  if (
    !force &&
    cache.exeBuiltFp === combinedFp &&
    fs.existsSync(outExe) &&
    (noBundle || fs.existsSync(outSetup))
  ) {
    logOk(`EXE já atualizado em release-output/ (use --force para recompilar).`);
    if (openDir && process.platform === 'win32') {
      spawn('explorer.exe', [RELEASE_OUT], { detached: true, stdio: 'ignore' }).unref();
    }
    return;
  }

  stopRunningDesktopApp();

  if (!skipCheck) {
    logInfo('Validando tipos TypeScript (incremental)...');
    await runCmd('npm', ['run', 'typecheck']);
  }

  logInfo(
    `Compilando Desktop Windows [modo=${C.bold}${modeLabel}${C.reset}${noBundle ? ', somente .exe' : ', .exe + instalador NSIS'}]...`
  );

  const tauriArgs = ['--workspace=@ridisc/desktop', 'run', 'tauri:build'];
  if (noBundle) {
    tauriArgs.push('--', '--no-bundle');
  }
  const cargoEnv = full
    ? {
        CARGO_PROFILE_RELEASE_LTO: 'thin',
        CARGO_PROFILE_RELEASE_CODEGEN_UNITS: '1',
        CARGO_PROFILE_RELEASE_INCREMENTAL: 'false',
      }
    : {
        CARGO_PROFILE_RELEASE_LTO: 'false',
        CARGO_PROFILE_RELEASE_INCREMENTAL: 'true',
      };
  await runCmd('npm', tauriArgs, cargoEnv);

  // Copy artifacts into clean root folder release-output/
  fs.mkdirSync(RELEASE_OUT, { recursive: true });
  const builtExe = path.join(targetDir, 'release', 'ridisc-desktop.exe');
  if (!fs.existsSync(builtExe)) {
    throw new Error(`Executável não encontrado em ${builtExe}`);
  }
  fs.copyFileSync(builtExe, outExe);
  const exeSize = fs.statSync(outExe).size;

  let setupSummary = '';
  if (!noBundle) {
    const builtSetup = path.join(
      targetDir,
      'release',
      'bundle',
      'nsis',
      `RiDisc_${ver}_x64-setup.exe`
    );
    if (fs.existsSync(builtSetup)) {
      fs.copyFileSync(builtSetup, outSetup);
      // Remove legacy versioned setup filename so release-output/ stays clean
      for (const entry of fs.readdirSync(RELEASE_OUT)) {
        if (/^RiDisc_.*-setup\.exe$/i.test(entry)) {
          fs.rmSync(path.join(RELEASE_OUT, entry), { force: true });
        }
      }
      setupSummary = ` | Instalador: ${outSetup} (${fmtMiB(fs.statSync(outSetup).size)})`;
    }
  }

  saveCache({ exeBuiltFp: combinedFp, lastExeProfile: modeLabel });
  logOk(`Desktop pronto em ${fmtSecs(Date.now() - t0)}!`);
  logOk(`Executável: ${outExe} (${fmtMiB(exeSize)})${setupSummary}`);

  if (openDir && process.platform === 'win32') {
    spawn('explorer.exe', [RELEASE_OUT], { detached: true, stdio: 'ignore' }).unref();
  }
}

async function taskAll(opts) {
  const t0 = Date.now();
  verifyLegacyStylesImmutable();
  if (!opts.skipCheck) {
    logInfo('Validando tipos TypeScript (1 única passagem para Web + Desktop)...');
    await runCmd('npm', ['run', 'typecheck']);
  }
  await taskWeb({ ...opts, skipCheck: true });
  await taskExe({ ...opts, skipCheck: true });
  logOk(`${C.bold}Tudo concluído em ${fmtSecs(Date.now() - t0)}!${C.reset}`);
}

async function taskSetup() {
  console.log(`\n${C.bold}=== Configuração Rápida — Deploy Automático Cloudflare Pages ===${C.reset}`);
  console.log('1. Acesse: https://dash.cloudflare.com/profile/api-tokens');
  console.log('2. Clique em "Create Token" -> "Create Custom Token"');
  console.log('3. Permissão necessária: Account -> Cloudflare Pages -> Edit');
  console.log(`4. Account ID já configurado: ${C.cyan}${DEFAULT_CF_ACCOUNT_ID}${C.reset} (projeto: ${C.cyan}${DEFAULT_CF_PROJECT}${C.reset})\n`);

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const token = (await rl.question('Cole seu CLOUDFLARE_API_TOKEN aqui: ')).trim();
    if (!token) {
      logErr('Token vazio — configuração cancelada.');
      process.exitCode = 1;
      return;
    }
    logInfo('Testando token na API da Cloudflare...');
    const proj = await cfJsonRequest(
      `/accounts/${DEFAULT_CF_ACCOUNT_ID}/pages/projects/${DEFAULT_CF_PROJECT}`,
      { method: 'GET', token }
    );
    fs.writeFileSync(
      ENV_DEPLOY_FILE,
      `# Credenciais locais de deploy RiDisc (NUNCA publicar na Web)\nCLOUDFLARE_API_TOKEN=${token}\nCLOUDFLARE_ACCOUNT_ID=${DEFAULT_CF_ACCOUNT_ID}\nCLOUDFLARE_PAGES_PROJECT=${DEFAULT_CF_PROJECT}\n`,
      'utf8'
    );
    logOk(`Token validado com sucesso para o projeto "${proj.name}" (${proj.subdomain})!`);
    logOk(`Salvo em ${ENV_DEPLOY_FILE}. Agora basta rodar "npm run pub:web" ou clicar em Publicar-Site.cmd!`);
  } finally {
    rl.close();
  }
}

function taskStatus() {
  const ver = getCurrentVersion();
  const fps = getFingerprints();
  const cache = loadCache();
  const env = loadDeployEnv();
  const outExe = path.join(RELEASE_OUT, 'RiDisc.exe');
  const outSetup = path.join(RELEASE_OUT, 'RiDisc Instalador.exe');

  let stylesOk = true;
  try {
    verifyLegacyStylesImmutable();
  } catch {
    stylesOk = false;
  }

  console.log(`\n${C.bold}=== RiDisc v${ver} — Status de Build & Deploy ===${C.reset}`);
  console.log(`  styles.css legado : ${stylesOk ? `${C.green}INTOCADO (OK)${C.reset}` : `${C.red}ALTERADO!${C.reset}`}`);
  console.log(`  CARGO_TARGET_DIR  : ${getCargoTargetDir()}`);
  console.log(`  Cloudflare Token  : ${env.token ? `${C.green}Configurado${C.reset}` : `${C.yellow}Não configurado (rode npm run pub:setup)${C.reset}`}`);
  console.log(`  Web (dist)        : ${cache.webBuiltFp === fps.web ? `${C.green}Atualizado${C.reset}` : `${C.yellow}Alterações pendentes${C.reset}`}`);
  console.log(`  Web (Cloudflare)  : ${cache.webDeployedFp === fps.web ? `${C.green}Publicado (${cache.lastDeployId || 'OK'})${C.reset}` : `${C.yellow}Pendente de publicação${C.reset}`}`);
  console.log(`  Desktop UI/Rust   : ${(cache.exeBuiltFp || '').startsWith(`${fps.desktopUi}:${fps.rust}:`) ? `${C.green}Atualizado (${cache.lastExeProfile})${C.reset}` : `${C.yellow}Alterações pendentes${C.reset}`}`);
  console.log(`  release-output/   :`);
  console.log(`    - RiDisc.exe            : ${fs.existsSync(outExe) ? `${C.green}${fmtMiB(fs.statSync(outExe).size)}${C.reset}` : `${C.dim}(ainda não gerado)${C.reset}`}`);
  console.log(`    - RiDisc Instalador.exe : ${fs.existsSync(outSetup) ? `${C.green}${fmtMiB(fs.statSync(outSetup).size)}${C.reset}` : `${C.dim}(ainda não gerado)${C.reset}`}\n`);
}

function taskBump(newVer) {
  if (!newVer || !/^\d+\.\d+\.\d+$/.test(newVer)) {
    logErr('Uso: npm run bump -- <X.Y.Z>  (ex.: npm run bump -- 2.1.1)');
    process.exitCode = 1;
    return;
  }
  const oldVer = getCurrentVersion();
  if (oldVer === newVer) {
    logWarn(`Projeto já está na versão ${newVer}.`);
    return;
  }

  const jsonFiles = [
    'package.json',
    'apps/desktop/package.json',
    'apps/web/package.json',
    'packages/core/package.json',
    'packages/platform/package.json',
    'packages/protocol/package.json',
    'packages/ui/package.json',
    'apps/desktop/src-tauri/tauri.conf.json',
  ];
  for (const rel of jsonFiles) {
    const p = path.join(ROOT, rel);
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    data.version = newVer;
    fs.writeFileSync(p, JSON.stringify(data, null, 2) + '\n', 'utf8');
  }

  for (const rel of ['Cargo.toml', 'crates/wasm/Cargo.toml']) {
    const p = path.join(ROOT, rel);
    const txt = fs.readFileSync(p, 'utf8').replace(
      new RegExp(`version = "${oldVer.replace(/\./g, '\\.')}"`),
      `version = "${newVer}"`
    );
    fs.writeFileSync(p, txt, 'utf8');
  }

  const webLibp2p = path.join(ROOT, 'packages/platform/src/web-libp2p.ts');
  fs.writeFileSync(
    webLibp2p,
    fs.readFileSync(webLibp2p, 'utf8').replaceAll(`ridisc-web/${oldVer}`, `ridisc-web/${newVer}`),
    'utf8'
  );

  const swPath = path.join(ROOT, 'apps/web/public/sw.js');
  fs.writeFileSync(
    swPath,
    fs.readFileSync(swPath, 'utf8').replace(/ridisc-web-v\d+\.\d+\.\d+/g, `ridisc-web-v${newVer}`),
    'utf8'
  );

  // Sync SW cache assertions across tests/*.ts
  const testsDir = path.join(ROOT, 'tests');
  let updatedTests = 0;
  for (const f of fs.readdirSync(testsDir)) {
    if (!f.endsWith('.ts')) continue;
    const p = path.join(testsDir, f);
    const orig = fs.readFileSync(p, 'utf8');
    const next = orig.replaceAll(`ridisc-web-v${oldVer}`, `ridisc-web-v${newVer}`);
    if (next !== orig) {
      fs.writeFileSync(p, next, 'utf8');
      updatedTests += 1;
    }
  }

  logOk(
    `Versão atualizada atomicamente: ${oldVer} -> ${C.bold}${newVer}${C.reset} (Cargo, Tauri, 7 package.json, web-libp2p.ts, sw.js e ${updatedTests} testes).`
  );
}

async function taskWatch({ webOnly = false, exeOnly = false, bundle = false } = {}) {
  const watchRoots = [
    'packages',
    'apps/web/src',
    'apps/web/public',
    'apps/desktop/src',
    'apps/desktop/src-tauri/src',
    'crates/core/src',
    'crates/network/src',
    'public',
  ];

  let dirtyWeb = false;
  let dirtyExe = false;
  let debounceTimer = null;
  let running = false;

  const flush = async () => {
    if (running || (!dirtyWeb && !dirtyExe)) return;
    running = true;
    const doWeb = dirtyWeb && !exeOnly;
    const doExe = dirtyExe && !webOnly;
    dirtyWeb = false;
    dirtyExe = false;

    console.log('');
    logInfo(
      `Alteração detectada → atualizando: ${[doWeb && 'Site Web', doExe && (bundle ? 'EXE + NSIS' : 'EXE rápido')].filter(Boolean).join(' + ')}`
    );
    try {
      if (doWeb) {
        await taskWeb({ skipCheck: true });
      }
      if (doExe) {
        await taskExe({ full: false, noBundle: !bundle, skipCheck: true });
      }
    } catch (err) {
      logErr(err instanceof Error ? err.message : String(err));
    } finally {
      running = false;
      if (dirtyWeb || dirtyExe) {
        debounceTimer = setTimeout(() => void flush(), 1200);
      } else {
        logInfo(`${C.dim}Aguardando novas alterações (Ctrl+C para encerrar)...${C.reset}`);
      }
    }
  };

  const schedule = (relPath) => {
    const norm = relPath.replace(/\\/g, '/');
    if (
      norm.includes('/dist/') ||
      norm.includes('/target/') ||
      norm.includes('node_modules') ||
      norm.endsWith('.tmp')
    ) {
      return;
    }
    if (norm.startsWith('apps/web/')) {
      dirtyWeb = true;
    } else if (norm.startsWith('apps/desktop/') || norm.startsWith('crates/')) {
      dirtyExe = true;
    } else {
      // packages/* or public/* affect both Web and Desktop
      dirtyWeb = true;
      dirtyExe = true;
    }
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => void flush(), 2500);
  };

  const watchers = [];
  for (const rel of watchRoots) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    const w = fs.watch(abs, { recursive: true }, (_event, filename) => {
      if (!filename) return;
      schedule(path.join(rel, String(filename)));
    });
    watchers.push(w);
  }

  console.log(`\n${C.bold}=== RiDisc Auto-Watch Ativo ===${C.reset}`);
  console.log(`  Web automático : ${exeOnly ? 'desativado' : 'build + deploy Cloudflare Pages (se token configurado)'}`);
  console.log(`  EXE automático : ${webOnly ? 'desativado' : `release-fast${bundle ? ' + NSIS' : ' (somente .exe)'} -> release-output/RiDisc.exe`}`);
  console.log(`  Monitorando    : ${watchRoots.join(', ')}`);
  console.log(`  ${C.dim}Salve qualquer arquivo para disparar automaticamente. Pressione Ctrl+C para sair.${C.reset}\n`);

  process.on('SIGINT', () => {
    for (const w of watchers) w.close();
    console.log('\nAuto-Watch encerrado.');
    process.exit(0);
  });
}

// ---------------------------------------------------------------------------
// Entry Point
// ---------------------------------------------------------------------------
async function main() {
  const args = process.argv.slice(2);
  const cmd = (args[0] || 'status').toLowerCase();
  const hasFlag = (flag) => args.includes(flag);

  const opts = {
    force: hasFlag('--force'),
    full: hasFlag('--full'),
    noBundle: hasFlag('--no-bundle'),
    skipCheck: hasFlag('--skip-check'),
    skipUpload: hasFlag('--skip-upload'),
    openDir: hasFlag('--open'),
    webOnly: hasFlag('--web-only'),
    exeOnly: hasFlag('--exe-only'),
    bundle: hasFlag('--bundle'),
  };

  switch (cmd) {
    case 'status':
      taskStatus();
      break;
    case 'setup':
      await taskSetup();
      break;
    case 'web':
      await taskWeb(opts);
      break;
    case 'exe':
      await taskExe(opts);
      break;
    case 'all':
      await taskAll(opts);
      break;
    case 'bump':
      taskBump(args[1]);
      break;
    case 'watch':
      await taskWatch(opts);
      break;
    default:
      logErr(`Comando desconhecido: ${cmd}`);
      console.log('Comandos disponíveis: status | setup | web | exe | all | bump <X.Y.Z> | watch');
      process.exitCode = 1;
  }
}

main().catch((err) => {
  logErr(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
