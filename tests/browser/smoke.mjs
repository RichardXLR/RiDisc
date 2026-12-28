import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright-core';
import { build, preview } from 'vite';

async function checkRoomTools(page) {
  const click = (id) => page.locator('#' + id).click({ timeout: 8000 });
  const visible = (id) => page.locator('#' + id).waitFor({ timeout: 8000 });
  await click('btn-vc-notepad');
  const notes = page.locator('#notepad-textarea');
  await notes.fill('Tarefas da sala');
  await click('btn-notepad-close');
  await click('btn-vc-notepad');
  assert.equal(await notes.inputValue(), 'Tarefas da sala');
  await click('btn-notepad-close');
  await click('btn-vc-whiteboard');
  await visible('wb-canvas');
  await click('btn-wb-zoom-in');
  assert.notEqual(await page.locator('#wb-zoom-label').textContent(), '100%');
  await click('btn-wb-zoom-reset');
  assert.equal(await page.locator('#wb-zoom-label').textContent(), '100%');
  await click('btn-wb-close');
  await click('btn-vc-watchparty');
  await visible('watch-party-panel');
  await click('btn-wp-minimize');
  await click('btn-vc-soundboard');
  await visible('soundboard-panel');
  await click('btn-sb-close');
  await click('btn-top-settings');
  await visible('settings-name');
  await page.locator('#settings-name').fill('João QA');
  await click('btn-save-settings');
  await page.locator('#modal-settings').waitFor({ state: 'hidden', timeout: 8000 });
  await click('btn-top-settings');
  assert.equal(await page.locator('#settings-name').inputValue(), 'João QA');
  await page.locator('#modal-settings .modal-close').click();
  console.log('OK: shared notes, whiteboard zoom, watch-party and soundboard panels, profile settings');
}

async function checkPwa(page, origin) {
  page.setDefaultTimeout(30_000);
  await page.goto(origin);
  await page.locator('#hub-name').waitFor();
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  await page.context().setOffline(true);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(document.querySelector('#hub-name')?.value));
  const dsp = await page.evaluate(async () => {
    const response = await fetch('/wasm/ridisc_dsp.wasm');
    return response.ok && WebAssembly.validate(await response.arrayBuffer());
  });
  assert.equal(dsp, true);
  await page.locator('#hub-name').fill('João');
  await page.locator('[data-hub-mode="create"]').click();
  await page.locator('#hub-room-password').fill(randomUUID());
  await page.locator('#btn-hub-submit').click();
  const chat = page.locator('#btn-vc-sidechat');
  await chat.waitFor();
  const input = page.locator('#chat-input');
  if (!await input.isVisible()) await chat.click();
  for (const message of ['Teste local', 'Reunião de áudio marcada para hoje', 'Até mais!']) {
    await input.fill(message);
    await input.press('Enter');
    await page.locator('.msg-row').filter({ hasText: message }).first().waitFor();
  }
  await input.fill('Rascunho');
  await input.press('Control+f');
  const search = page.locator('#chat-search-input');
  const results = page.locator('.chat-search-result');
  await search.fill('joao reu audi');
  await results.first().waitFor();
  // Chrome can lay out an auto-contained row one frame before painting its text.
  await page.waitForFunction(() =>
    document.querySelector('.chat-search-result')?.innerText?.trim().length > 0, null, { timeout: 5_000 });
  assert.equal(await results.count(), 1);
  assert.match(await results.first().innerText(), /Reunião de áudio/);
  await search.press('Enter');
  await page.locator('.msg-row.chat-search-hit').waitFor();
  assert.equal(await input.inputValue(), 'Rascunho');

  await page.setViewportSize({ width: 390, height: 844 });
  if (!await input.isVisible()) await chat.click();
  await page.locator('#btn-chat-search').click();
  await search.fill('joão');
  await results.nth(2).waitFor();
  assert.equal(await results.count(), 3);
  await search.press('Escape');
  assert.equal(await search.isVisible(), false);
  await page.setViewportSize({ width: 1360, height: 826 });
  await checkRoomTools(page);
  await page.locator('#btn-switch-room').click();
  await page.locator('#hub-name').waitFor();
  assert.equal(await input.inputValue(), '');
  assert.equal(await results.count(), 0);
  assert.equal(await page.locator('.msg-row').count(), 0);
  assert.equal(await page.locator('#notepad-textarea').inputValue(), '');
}

async function checkWebRtc(page, origin) {
  const bundle = await build({
    configFile: false, logLevel: 'error',
    build: {
      write: false, minify: false,
      lib: { entry: 'tests/browser/loopback.mjs', formats: ['iife'], name: 'loopback' },
    },
  });
  const script = bundle.flatMap((item) => item.output).find((item) => item.type === 'chunk' && item.isEntry);
  await page.route(origin, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  await page.goto(origin);
  await page.addScriptTag({ content: script.code });
  const history = await page.evaluate(() => window.loopback.checkHistory());
  assert.deepEqual(history, [['c', 'z'], ['a', 'b'], ['old'], ['old'], []]);
  console.log('OK: IndexedDB v2 migration, chronological quota eviction, tied timestamps and cleanup');
  await page.evaluate(() => window.loopback.checkProfiles());
  console.log('OK: concurrent startup, isolated room storage per tab, profile warning and recovery');
  await page.evaluate(() => window.loopback.checkProfileImport());
  console.log('OK: restoring a backup while an older tab is still editing the previous profile');
  return page.evaluate(() => window.loopback.run());
}

const server = await preview({
  root: 'apps/web', configFile: false, logLevel: 'error',
  preview: {
    host: '127.0.0.1', port: 0,
    headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'credentialless' },
  },
});
const origin = 'http://127.0.0.1:' + server.httpServer.address().port + '/';
let browser;
try {
  browser = await chromium.launch({
    channel: process.env.RIDISC_BROWSER || 'chrome',
    headless: true,
    args: [
      '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
      '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
    ],
  });
  const errors = [];
  const newPage = async () => {
    const page = await browser.newPage({ viewport: { width: 1360, height: 826 }, locale: 'pt-BR' });
    page.on('pageerror', (error) => {
      console.error(error.message);
      errors.push(error.message);
    });
    page.on('requestfailed', (request) => {
      if (request.url().startsWith(origin) && request.failure()?.errorText !== 'net::ERR_ABORTED') {
        errors.push(request.url() + ' ' + request.failure()?.errorText);
      }
    });
    return page;
  };
  const app = await newPage();
  await checkPwa(app, origin);
  await app.close();
  console.log('OK: offline PWA, room creation, desktop/mobile chat, search and session cleanup');
  const bytes = await checkWebRtc(await newPage(), origin);
  assert.deepEqual(errors, []);
  console.log('OK: 3 clients, synthetic camera and screen, source replacement, screen audio removal, isolation and rejoin');
  console.log('OK: two-way WebRTC audio, ICE restart, chat repair, simultaneous file channels and ' +
    bytes + ' identical bytes saved to OPFS');
} finally {
  await browser?.close();
  await server.close();
}
