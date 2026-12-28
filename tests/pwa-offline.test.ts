import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { readText } from './helpers.ts';

const origin = 'https://app.test';
const entry = '/assets/index-abc123.js';
const css = '/assets/ui-abc123.css';
const html = '<script type="module" src="' + entry + '"></script>';

type WorkerEvent = {
  request?: Request;
  waitUntil: (promise: Promise<unknown>) => void;
  respondWith?: (promise: Promise<Response>) => void;
};

function createWorker() {
  const handlers = new Map<string, (event: WorkerEvent) => void>();
  const files = new Map<string, Response>();
  const path = (key: string | Request) => typeof key === 'string' ? key : new URL(key.url).pathname;
  const cache = {
    put: vi.fn(async (key: Request | string, response: Response) => { files.set(path(key), response); }),
    match: vi.fn(async (key: Request | string) => files.get(path(key))?.clone()),
  };
  const caches = {
    open: vi.fn(async (_key: string) => cache),
    keys: vi.fn(async () => ['another-application', 'ridisc-web-v1.0.0', caches.open.mock.calls[0]![0]]),
    delete: vi.fn(async (_key: string) => true),
  };
  const fetch = vi.fn(async (key: Request | string) => {
    const url = path(key);
    const type = url.endsWith('.js') ? 'text/javascript' : url.endsWith('.wasm') ? 'application/wasm' :
      url === css ? 'text/css' : url === '/index.html' ? 'text/html' : 'application/octet-stream';
    return new Response(url === '/index.html' ? html : url, { headers: { 'content-type': type } });
  });
  const self = {
    location: { origin },
    clients: { claim: vi.fn() },
    __RIDISC_BUILD: { assets: [entry, css], revision: 'release-id' },
    addEventListener: (name: string, handler: (event: WorkerEvent) => void) => handlers.set(name, handler),
  };
  runInNewContext(readText('apps', 'web', 'public', 'sw.js'), { caches, self, fetch, Response });
  async function dispatch(name: string, request?: Request) {
    const tasks: Promise<unknown>[] = [];
    let response: Promise<Response> | undefined;
    handlers.get(name)!({
      request, waitUntil: (promise) => { tasks.push(promise); },
      respondWith: (promise) => { response = promise; },
    });
    const result = await response;
    await Promise.all(tasks);
    return result;
  }
  return { dispatch, fetch, files, self, caches, cache };
}

describe('Offline app shell', () => {
  it('works after the first install without a second online visit, including direct CSS and JS requests', async () => {
    const { dispatch, fetch, caches, self } = createWorker();
    await dispatch('install');
    await dispatch('activate');
    expect(caches.open.mock.calls[0]![0]).toMatch(/-release-id$/);
    expect(caches.delete.mock.calls).toEqual([['ridisc-web-v1.0.0']]);
    expect(self.clients.claim).toHaveBeenCalledTimes(1);
    fetch.mockRejectedValue(new Error('offline'));
    for (const url of ['/', entry, css, '/favicon.svg?v=209', '/wasm/ridisc_dsp_simd.wasm', '/js/gtcrn-worklet.js']) {
      const response = await dispatch('fetch', new Request(origin + url));
      expect(await response?.text()).toBe(url === '/' ? html : url.split('?')[0]);
    }
  });

  it('reuses the hashed build across Origin variants without ignoring Vary on unrelated assets', async () => {
    const { dispatch, cache } = createWorker();
    await dispatch('install');
    await dispatch('fetch', new Request(origin + entry));
    expect(cache.match).toHaveBeenLastCalledWith(expect.any(Request), { ignoreVary: true });
    await dispatch('fetch', new Request(origin + '/models/model.onnx'));
    expect(cache.match).toHaveBeenLastCalledWith(expect.any(Request), { ignoreSearch: false });
  });

  it.each([entry, css, '/index.html', '/icons/icon-192.png', '/manifest.webmanifest', '/wasm/ridisc_dsp.wasm'])('rejects an incomplete or mixed release when %s is replaced by a fallback page', async (broken) => {
    const { dispatch, fetch, cache } = createWorker();
    const realFetch = fetch.getMockImplementation()!;
    fetch.mockImplementation((key) => key === broken
      ? Promise.resolve(new Response('<html>old version</html>', { headers: { 'content-type': 'text/html' } }))
      : realFetch(key));
    await expect(dispatch('install')).rejects.toThrow(/PWA/);
    expect(cache.put).not.toHaveBeenCalled();
  });

  it('keeps working audio code offline after an online refresh returns the SPA shell', async () => {
    const { dispatch, fetch, files } = createWorker();
    await dispatch('install');
    const url = '/js/gtcrn-worklet.js';
    const fallback = new Response(html, { headers: { 'content-type': 'text/html' } });
    Object.defineProperty(fallback, 'type', { value: 'basic' });
    fetch.mockResolvedValueOnce(fallback);
    await dispatch('fetch', new Request(origin + url));
    expect(await files.get(url)!.clone().text()).toBe(url);
    fetch.mockRejectedValue(new Error('offline'));
    expect(await (await dispatch('fetch', new Request(origin + url)))?.text()).toBe(url);
  });

  it('serves the active snapshot on a server failure without overwriting it on navigation', async () => {
    const { dispatch, fetch, files } = createWorker();
    await dispatch('install');
    fetch.mockResolvedValueOnce(new Response('new build'));
    expect(await (await dispatch('fetch', new Request(origin + '/')))?.text()).toBe('new build');
    fetch.mockResolvedValueOnce(new Response('error', { status: 503 }));
    expect(await (await dispatch('fetch', new Request(origin + '/')))?.text()).toBe(html);
    expect(await files.get('/index.html')!.text()).toBe(html);
  });

  it('falls back to the network when storage is blocked and skips private, partial or cross-origin requests', async () => {
    const { dispatch, fetch, caches } = createWorker();
    caches.open.mockRejectedValue(new Error('storage denied'));
    expect(await (await dispatch('fetch', new Request(origin + entry)))?.text()).toBe(entry);
    const skipped = [
      new Request(origin + '/api/private'), new Request(origin + '/soundboard/pack.bin'),
      new Request(origin + entry, { headers: { Range: 'bytes=0-2' } }),
      new Request('https://another.test' + entry), new Request(origin + entry, { method: 'POST' }),
    ];
    for (const req of skipped) expect(await dispatch('fetch', req)).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
