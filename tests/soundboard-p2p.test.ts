import { existsSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  AudioEngine,
  BuiltinSoundPackStore,
  SOUNDBOARD_MAX_TRIGGERS_PER_WINDOW,
  SoundboardP2PMesh,
  SoundboardStore,
  clampSoundVolume,
  clampTrimRange,
  computeSoundHash,
  encodeTrimmedWavFromBuffer,
  formatHotkeyLabel,
  generateWavBytes,
  isLegacyBuiltinSoundClip,
  normalizeHotkeyEvent,
  normalizeHotkeyString,
  normalizeSoundSearchText,
  parseBuiltinSoundPackManifest,
  sanitizeSoundEmoji,
  sanitizeSoundMime,
  sanitizeSoundName,
  type BuiltinSoundPackManifest,
} from '@ridisc/core';
import { renderAppTemplate } from '@ridisc/ui';
import { shuffleSoundboardItems } from '../packages/ui/src/controllers/soundboard-controller.js';

const ROOT = resolve(import.meta.dirname, '..');

function makeMockAudioBuffer(durationSec: number, sampleRate = 22050): AudioBuffer {
  const length = Math.max(1, Math.round(durationSec * sampleRate));
  const data = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    data[i] = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.5;
  }
  return {
    duration: length / sampleRate,
    length,
    numberOfChannels: 1,
    sampleRate,
    getChannelData: () => data,
    copyFromChannel: () => {},
    copyToChannel: () => {},
  } as unknown as AudioBuffer;
}

describe('Soundboard P2P Ilimitado — Core, Protocol, Security & UI Contracts', () => {
  it('starts with zero pre-installed sounds and identifies legacy built-in clips for cleanup', async () => {
    const store = new SoundboardStore();
    expect(await store.listMeta()).toHaveLength(0);

    expect(isLegacyBuiltinSoundClip({ id: 'builtin-airhorn' })).toBe(true);
    expect(isLegacyBuiltinSoundClip({ id: 'custom-1', builtin: true })).toBe(true);
    expect(isLegacyBuiltinSoundClip({ id: 'sb_user_clip_1' })).toBe(false);

    const uiSrc = readFileSync(
      resolve(ROOT, 'packages/ui/src/controllers/soundboard-controller.ts'),
      'utf8'
    );
    expect(uiSrc).not.toContain('createBuiltinStarterClips');
    expect(uiSrc).toContain('isLegacyBuiltinSoundClip');
    await store.close();
  });

  it('supports unlimited clips in SoundboardStore with lazy blob retrieval and CRUD', async () => {
    const store = new SoundboardStore();
    const wav = generateWavBytes(new Float32Array(256), 22050);
    const hash = await computeSoundHash(wav);

    // Insert 45 clips (well beyond any artificial Discord/localStorage limit)
    for (let i = 0; i < 45; i += 1) {
      await store.putClip({
        id: `clip-${i}`,
        hash,
        name: `Sound ${i}`,
        emoji: '🔥',
        mime: 'audio/wav',
        sizeBytes: wav.byteLength,
        durationMs: 500,
        trimStartSec: 0,
        trimEndSec: 0.5,
        volume: 1,
        hotkey: i === 0 ? 'Alt+9' : '',
        favorite: i % 5 === 0,
        peaks: [20, 50, 80, 40],
        createdAt: 1000 + i,
        updatedAt: 1000 + i,
        bytes: wav,
      });
    }

    const listed = await store.listMeta();
    expect(listed).toHaveLength(45);
    expect('bytes' in listed[0]!).toBe(false);

    const blob = await store.getBlob('clip-44');
    expect(blob).not.toBeNull();
    expect(blob!.byteLength).toBe(wav.byteLength);

    await store.deleteClip('clip-0');
    expect((await store.listMeta())).toHaveLength(44);
    expect(await store.getBlob('clip-0')).toBeNull();
    await store.close();
  });

  it('delivers audio chunks once per peer and uses 0-byte repeat triggers (with disconnect reset)', async () => {
    const senderMesh = new SoundboardP2PMesh();
    const receiverMesh = new SoundboardP2PMesh();
    const bytes = generateWavBytes(new Float32Array(22050).fill(0.35), 22050);
    const hash = await computeSoundHash(bytes);
    const meta = {
      id: 'sb_custom_1',
      hash,
      name: 'Meu Som',
      emoji: '🔊',
      mime: 'audio/wav',
      sizeBytes: bytes.byteLength,
      durationMs: 1000,
      trimStartSec: 0,
      trimEndSec: 1,
      volume: 1,
      hotkey: 'Alt+1',
      favorite: false,
      peaks: [20, 60, 90, 40],
      createdAt: 1000,
      updatedAt: 1000,
    };

    // First play to peer-b -> sends chunks + play packet
    const firstBatch = senderMesh.prepareOutgoingForPeers(['peer-b'], meta, bytes, 'play-1', 'voz-1');
    const msgs1 = firstBatch.get('peer-b') ?? [];
    expect(msgs1.length).toBeGreaterThan(1);
    expect(msgs1[msgs1.length - 1]!.type).toBe('soundboard-play');

    // Feed all messages into receiverMesh
    let playedCount = 0;
    for (const msg of msgs1) {
      const action = await receiverMesh.handleIncomingMessage(
        'peer-a',
        msg as unknown as Record<string, unknown>,
        { localVoiceChannel: 'voz-1' }
      );
      if (action.kind === 'play') {
        playedCount += 1;
        expect(action.packet.name).toBe('Meu Som');
        expect(action.audio.bytes.byteLength).toBe(bytes.byteLength);
      }
    }
    expect(playedCount).toBe(1);

    // Repeat play -> 0 audio chunks resent, only a single play trigger packet!
    const secondBatch = senderMesh.prepareOutgoingForPeers(['peer-b'], meta, bytes, 'play-2', 'voz-1');
    const msgs2 = secondBatch.get('peer-b') ?? [];
    expect(msgs2).toHaveLength(1);
    expect(msgs2[0]!.type).toBe('soundboard-play');

    const repeatAction = await receiverMesh.handleIncomingMessage(
      'peer-a',
      msgs2[0] as unknown as Record<string, unknown>,
      { localVoiceChannel: 'voz-1' }
    );
    expect(repeatAction.kind).toBe('play');

    // After peer disconnect, sender forgets peerKnownHashes so rejoin receives chunks again
    senderMesh.markPeerDisconnected('peer-b');
    const afterReconnect = senderMesh.prepareOutgoingForPeers(['peer-b'], meta, bytes, 'play-3', 'voz-1');
    expect((afterReconnect.get('peer-b') ?? []).length).toBeGreaterThan(1);
  });

  it('rejects tampered P2P audio chunks via SHA-256 hash verification (anti cache-poisoning)', async () => {
    const senderMesh = new SoundboardP2PMesh();
    const receiverMesh = new SoundboardP2PMesh();
    const legit = generateWavBytes(new Float32Array(2048).fill(0.25), 22050);
    const legitHash = await computeSoundHash(legit);

    // Tamper the audio bytes while claiming the legitimate hash
    const tampered = legit.slice();
    tampered[60] ^= 0xff;
    const chunks = senderMesh.buildAudioChunks(legitHash, 'audio/wav', tampered);
    expect(chunks.length).toBeGreaterThan(0);

    let lastAction: Awaited<ReturnType<typeof receiverMesh.handleIncomingMessage>> | null = null;
    for (const ch of chunks) {
      lastAction = await receiverMesh.handleIncomingMessage(
        'mallory',
        ch as unknown as Record<string, unknown>,
        { localVoiceChannel: 'voz-1' }
      );
    }
    expect(lastAction?.kind).toBe('ignored');
    expect(lastAction && 'reason' in lastAction ? lastAction.reason : '').toBe('hash-mismatch');
    expect(receiverMesh.getCachedAudio(legitHash)).toBeNull();
  });

  it('auto-requests missing audio on cache miss, auto-plays when chunks arrive, and enforces rate limit + channel isolation', async () => {
    const senderMesh = new SoundboardP2PMesh();
    const receiverMesh = new SoundboardP2PMesh();
    const wav = generateWavBytes(new Float32Array(1200).fill(0.15), 22050);
    const hash = await computeSoundHash(wav);

    // 1. Play arrives for DIFFERENT voice channel -> ignored
    const wrongChan = await receiverMesh.handleIncomingMessage(
      'peer-a',
      {
        type: 'soundboard-play',
        playId: 'play_wrong',
        hash,
        name: 'Boom',
        emoji: '💥',
        mime: 'audio/wav',
        sizeBytes: wav.byteLength,
        durationMs: 400,
        trimStartSec: 0,
        trimEndSec: 0.4,
        volume: 1,
        voiceChannel: 'voz-2',
        ts: Date.now(),
      },
      { localVoiceChannel: 'voz-1', now: 10_000 }
    );
    expect(wrongChan.kind).toBe('ignored');

    // 2. Play arrives for matching voice channel before chunks -> requests audio
    const reqAction = await receiverMesh.handleIncomingMessage(
      'peer-a',
      {
        type: 'soundboard-play',
        playId: 'play_miss',
        hash,
        name: 'Boom',
        emoji: '💥',
        mime: 'audio/wav',
        sizeBytes: wav.byteLength,
        durationMs: 400,
        trimStartSec: 0,
        trimEndSec: 0.4,
        volume: 1,
        voiceChannel: 'voz-1',
        ts: Date.now(),
      },
      { localVoiceChannel: 'voz-1', now: 10_000 }
    );
    expect(reqAction.kind).toBe('request-audio');

    // 3. Chunks arrive -> queued play fires automatically
    const chunks = senderMesh.buildAudioChunks(hash, 'audio/wav', wav);
    let triggered: Awaited<ReturnType<typeof receiverMesh.handleIncomingMessage>> | null = null;
    for (const ch of chunks) {
      const res = await receiverMesh.handleIncomingMessage(
        'peer-a',
        ch as unknown as Record<string, unknown>,
        { localVoiceChannel: 'voz-1', now: 10_100 }
      );
      if (res.kind === 'play') triggered = res;
    }
    expect(triggered?.kind).toBe('play');

    // 4. Anti-spam rate limit blocks burst > SOUNDBOARD_MAX_TRIGGERS_PER_WINDOW
    let allowed = 1; // play_miss already consumed 1 slot at t=10_000
    let rateLimited = 0;
    for (let i = 0; i < SOUNDBOARD_MAX_TRIGGERS_PER_WINDOW + 2; i += 1) {
      const res = await receiverMesh.handleIncomingMessage(
        'peer-a',
        {
          type: 'soundboard-play',
          playId: `burst_${i}`,
          hash,
          name: 'Boom',
          emoji: '💥',
          mime: 'audio/wav',
          sizeBytes: wav.byteLength,
          durationMs: 400,
          trimStartSec: 0,
          trimEndSec: 0.4,
          volume: 1,
          voiceChannel: 'voz-1',
          ts: 10_200 + i,
        },
        { localVoiceChannel: 'voz-1', now: 10_200 + i }
      );
      if (res.kind === 'play') allowed += 1;
      else if (res.kind === 'ignored' && res.reason === 'rate-limited') rateLimited += 1;
    }
    expect(allowed).toBe(SOUNDBOARD_MAX_TRIGGERS_PER_WINDOW);
    expect(rateLimited).toBeGreaterThan(0);

    // 5. soundboard-stop returns stop action for active channel
    const stopAct = await receiverMesh.handleIncomingMessage(
      'peer-a',
      { type: 'soundboard-stop', voiceChannel: 'voz-1', playId: 'play_miss' },
      { localVoiceChannel: 'voz-1', now: 10_500 }
    );
    expect(stopAct).toEqual({
      kind: 'stop',
      fromPeerId: 'peer-a',
      voiceChannel: 'voz-1',
      playId: 'play_miss',
    });
  });

  it('sanitizes MIME/name/emoji, normalizes ABNT2 hotkeys, blocks reserved shortcuts, and trims WAV accurately', () => {
    expect(sanitizeSoundMime('text/html', 'evil.html')).toBeNull();
    expect(sanitizeSoundMime('image/svg+xml', 'xss.svg')).toBeNull();
    expect(sanitizeSoundMime('application/javascript', 'a.js')).toBeNull();
    expect(sanitizeSoundMime('audio/mp3')).toBe('audio/mpeg');
    expect(sanitizeSoundMime('', 'epic_clip.flac')).toBe('audio/flac');
    expect(sanitizeSoundName('  Airhorn\u0000\n  ')).toBe('Airhorn');
    expect(sanitizeSoundEmoji('<script>')).toBe('script');
    expect(clampSoundVolume(9)).toBe(2.0);
    expect(clampSoundVolume(-1)).toBe(0.1);

    // Hotkeys: ABNT2 Digit1 with Alt -> Alt+1, reserved app shortcuts blocked
    expect(normalizeHotkeyEvent({ code: 'Digit1', key: '¹', altKey: true })).toBe('Alt+1');
    expect(normalizeHotkeyEvent({ code: 'Numpad5', key: '5' })).toBe('Numpad5');
    expect(formatHotkeyLabel('Numpad5')).toBe('Num5');
    expect(normalizeHotkeyEvent({ code: 'F4', key: 'F4' })).toBe('F4');
    expect(normalizeHotkeyEvent({ code: 'KeyM', key: 'm', altKey: true })).toBe('');
    expect(normalizeHotkeyEvent({ code: 'KeyB', key: 'b', altKey: true })).toBe('');
    expect(normalizeHotkeyString('Alt+D')).toBe('');
    expect(normalizeHotkeyString('Alt+7')).toBe('Alt+7');

    // Trim range clamping (max 30s) & WAV slicer
    const clamped = clampTrimRange(120, 10, 90);
    expect(clamped.trimStartSec).toBe(10);
    expect(clamped.trimEndSec).toBe(40);
    expect(clamped.effectiveDurationSec).toBe(30);

    const mockBuf = makeMockAudioBuffer(4.0, 22050);
    const trimmedWav = encodeTrimmedWavFromBuffer(mockBuf, 1.0, 2.5, 22050);
    expect(String.fromCharCode(...trimmedWav.subarray(0, 4))).toBe('RIFF');
    // 1.5s * 22050 samples * 2 bytes + 44 byte header = 66194 bytes
    expect(trimmedWav.byteLength).toBe(44 + Math.floor(1.5 * 22050) * 2);
  });

  it('passes durationSec trim parameter through AudioEngine.playAudioBuffer', () => {
    const startMock = vi.fn();
    const stopMock = vi.fn();
    const fakeCtx = {
      state: 'running',
      currentTime: 0,
      destination: {},
      createBufferSource: () => ({
        buffer: null,
        playbackRate: { value: 1, setValueAtTime: vi.fn() },
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: startMock,
        stop: stopMock,
        onended: null,
      }),
      createGain: () => ({
        gain: { value: 1, setTargetAtTime: vi.fn() },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }),
      createWaveShaper: () => ({
        curve: null,
        oversample: 'none',
        connect: vi.fn(),
        disconnect: vi.fn(),
      }),
      resume: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as AudioContext;

    const engine = new AudioEngine();
    engine.ctx = fakeCtx;
    const buf = makeMockAudioBuffer(5.0, 22050);
    const handle = engine.playAudioBuffer(buf, { offsetSec: 1.2, durationSec: 1.8, gain: 0.9 });
    expect(handle).not.toBeNull();
    expect(startMock).toHaveBeenCalledWith(0, 1.2, 1.8);
    handle!.stop();
    engine.destroy();
  });

  it('wires Soundboard DOM in template and enforces zero @tauri-apps imports in shared packages', () => {
    const html = renderAppTemplate();
    expect(html).toContain('id="btn-vc-soundboard"');
    expect(html).toContain('id="soundboard-panel"');
    expect(html).toContain('id="soundboard-live-banner"');
    expect(html).toContain('id="soundboard-editor-view"');
    expect(html).toContain('data-sb-tab="memes"');
    expect(html).toContain('id="btn-sb-random"');
    expect(html).not.toContain('id="btn-sb-stop-all"');
    expect(html).not.toContain('id="btn-sb-live-stop"');

    const coreSrc = readFileSync(resolve(ROOT, 'packages/core/src/soundboard.ts'), 'utf8');
    const packSrc = readFileSync(resolve(ROOT, 'packages/core/src/soundboard-pack.ts'), 'utf8');
    const uiSrc = readFileSync(
      resolve(ROOT, 'packages/ui/src/controllers/soundboard-controller.ts'),
      'utf8'
    );
    const sbCss = readFileSync(resolve(ROOT, 'packages/ui/src/styles/soundboard.css'), 'utf8');
    expect(coreSrc).not.toContain('@tauri-apps/');
    expect(packSrc).not.toContain('@tauri-apps/');
    expect(uiSrc).not.toContain('@tauri-apps/');
    expect(uiSrc).toContain('function stopAllLocalPlaybacks(');
    expect(uiSrc).toContain('function isLocalSoundActiveOrPending(');
    expect(sbCss).toContain('.sb-instant-cap');
    expect(sbCss).toContain('.sb-instant-base');
    expect(sbCss).toContain('.sb-grid.is-myinstants');
  });

  it('embeds all 2,000 compressed Brazilian Opus memes with valid OggS slices, SHA-256 parity, Range+200 loading & 0-byte P2P triggers', async () => {
    const sbDir = resolve(ROOT, 'public/soundboard');
    const idxPath = resolve(sbDir, 'memes-index.json');
    expect(existsSync(idxPath)).toBe(true);

    const manifest = JSON.parse(readFileSync(idxPath, 'utf8')) as BuiltinSoundPackManifest;
    expect(manifest.totalClips).toBe(2000);
    expect(manifest.mime).toBe('audio/ogg');
    expect(manifest.packCount).toBe(16);
    expect(manifest.totalBytes).toBeLessThan(26 * 1024 * 1024); // Compacted >4.5x from ~120 MiB!

    const items = parseBuiltinSoundPackManifest(manifest);
    expect(items).toHaveLength(2000);
    expect(items.every((it) => /^#[0-9a-f]{6}$/i.test(it.color))).toBe(true);

    // Diacritic-insensitive search across all 2,000 memes
    const norm = normalizeSoundSearchText('ze da manga');
    expect(items.some((it) => it.searchText.includes(norm))).toBe(true);

    // Verify all 16 binary packs exist and stay well under Cloudflare Pages 25 MiB limit
    const packBytes = new Map<number, Buffer>();
    for (let p = 0; p < manifest.packCount; p += 1) {
      const pPath = resolve(sbDir, `memes-pack-${String(p).padStart(2, '0')}.bin`);
      expect(existsSync(pPath)).toBe(true);
      const sz = statSync(pPath).size;
      expect(sz).toBeGreaterThan(100_000);
      expect(sz).toBeLessThan(25 * 1024 * 1024);
      packBytes.set(p, readFileSync(pPath));
    }

    // Spot-check first, middle, last, and pack-boundary clips for OggS magic + exact SHA-256
    for (const sampleIdx of [0, 18, 125, 999, 1500, 1999]) {
      const item = items[sampleIdx]!;
      const pack = packBytes.get(item.packIndex)!;
      const slice = pack.subarray(item.offset, item.offset + item.length);
      expect(slice.subarray(0, 4).toString('ascii')).toBe('OggS');
      const actualSha = createHash('sha256').update(slice).digest('hex');
      expect(actualSha).toBe(item.hash);
    }

    // Verify BuiltinSoundPackStore supports BOTH 206 Partial Content (Web CDN) and 200 OK (Desktop embedded)
    const makeStore = (statusMode: 206 | 200) =>
      new BuiltinSoundPackStore({
        fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.endsWith('/memes-index.json')) {
            return { ok: true, status: 200, json: async () => manifest } as unknown as Response;
          }
          const m = /memes-pack-(\d+)\.bin$/.exec(url);
          const pIdx = Number(m?.[1] ?? 0);
          const pack = packBytes.get(pIdx)!;
          if (statusMode === 206) {
            const range = (init?.headers as Record<string, string> | undefined)?.Range ?? '';
            const rm = /^bytes=(\d+)-(\d+)$/.exec(range);
            const start = Number(rm![1]);
            const end = Number(rm![2]);
            const sub = pack.subarray(start, end + 1);
            return {
              ok: true,
              status: 206,
              arrayBuffer: async () => sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength),
            } as unknown as Response;
          }
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () => pack.buffer.slice(pack.byteOffset, pack.byteOffset + pack.byteLength),
          } as unknown as Response;
        }) as typeof fetch,
      });

    const webStore = makeStore(206);
    const loadedWeb = await webStore.loadIndex();
    expect(loadedWeb).toHaveLength(2000);
    const clip0 = loadedWeb[0]!;
    const bytes206 = await webStore.loadAudioBytes(clip0);
    expect(bytes206?.byteLength).toBe(clip0.length);
    expect(await computeSoundHash(bytes206!)).toBe(clip0.hash);

    const desktopStore = makeStore(200);
    await desktopStore.loadIndex();
    const bytes200 = await desktopStore.loadAudioBytes(clip0);
    expect(bytes200?.byteLength).toBe(clip0.length);
    expect(await computeSoundHash(bytes200!)).toBe(clip0.hash);

    // Verify 0-byte P2P trigger for built-in meme (skipAudioUpload: true -> single soundboard-play packet!)
    const senderMesh = new SoundboardP2PMesh();
    const receiverMesh = new SoundboardP2PMesh();
    const batch = senderMesh.prepareOutgoingForPeers(
      ['peer-b'],
      {
        hash: clip0.hash,
        name: clip0.name,
        emoji: '🔊',
        mime: clip0.mime,
        durationMs: clip0.durationMs,
        trimStartSec: 0,
        trimEndSec: clip0.durationMs / 1000,
        volume: 1,
      },
      bytes200!,
      'sbm_1',
      'voz-1',
      'builtin',
      { skipAudioUpload: true }
    );
    const msgs = batch.get('peer-b') ?? [];
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.type).toBe('soundboard-play');

    const incomingAction = await receiverMesh.handleIncomingMessage(
      'peer-a',
      msgs[0] as unknown as Record<string, unknown>,
      {
        localVoiceChannel: 'voz-1',
        canPeerPlay: (_pid, pkt) => pkt.scope === 'builtin' && desktopStore.hasHash(pkt.hash),
        resolveLocalAudio: async (hash) => {
          const found = desktopStore.getByHash(hash);
          if (!found) return null;
          const b = await desktopStore.loadAudioBytes(found);
          return b ? { hash: found.hash, mime: found.mime, sizeBytes: b.byteLength, bytes: b } : null;
        },
      }
    );
    expect(incomingAction.kind).toBe('play');
    if (incomingAction.kind === 'play') {
      expect(incomingAction.packet.scope).toBe('builtin');
      expect(incomingAction.audio.bytes.byteLength).toBe(clip0.length);
    }
  });

  it('rejects non-OggS SPA HTML responses in BuiltinSoundPackStore and wires U1/U2/U3 mute, lock & 2nd-click toggle-off contracts', async () => {
    // BUG-CORE-11: loadIndex() must not latch loaded=true on fetch failure, and loadAudioBytes()
    // must reject SPA HTML 200 fallback bodies instead of poisoning the pack cache!
    let manifestAttempt = 0;
    const htmlBytes = new TextEncoder().encode('<!DOCTYPE html><html><body>SPA</body></html>');
    const mockManifest: BuiltinSoundPackManifest = {
      version: 1,
      mime: 'audio/ogg',
      packCount: 1,
      totalClips: 1,
      totalBytes: 64,
      palette: ['#ff2b2b'],
      items: [['Teste Ogg', '0'.repeat(64), 0, 0, 8, 1000, 0]],
    };

    const store = new BuiltinSoundPackStore({
      baseUrl: '/soundboard',
      fetcher: (async (url: string) => {
        if (url.includes('memes-index.json')) {
          manifestAttempt += 1;
          if (manifestAttempt === 1) {
            return new Response('offline', { status: 503 });
          }
          return new Response(JSON.stringify(mockManifest), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        // Return SPA HTML with 200 for pack request -> MUST be rejected (no OggS magic!)
        return new Response(htmlBytes, {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }) as typeof fetch,
    });

    const firstTry = await store.loadIndex();
    expect(firstTry).toHaveLength(0);
    expect(store.isLoaded()).toBe(false);

    const secondTry = await store.loadIndex();
    expect(secondTry).toHaveLength(1);
    expect(store.isLoaded()).toBe(true);

    const badSlice = await store.loadAudioBytes(secondTry[0]!);
    expect(badSlice).toBeNull();

    // U1/U2/U3 UI & controller wiring contracts
    const sbSrc = readFileSync(
      resolve(ROOT, 'packages/ui/src/controllers/soundboard-controller.ts'),
      'utf8'
    );
    const vcSrc = readFileSync(
      resolve(ROOT, 'packages/ui/src/controllers/voice-camera-controller.ts'),
      'utf8'
    );
    const sessSrc = readFileSync(
      resolve(ROOT, 'packages/ui/src/controllers/room-session-controller.ts'),
      'utf8'
    );
    const appSrc = readFileSync(resolve(ROOT, 'packages/ui/src/app-controller.ts'), 'utf8');

    // U1: Mute/deafen blocks & cuts Soundboard immediately on both sender and receiver
    expect(sbSrc).toContain('function isLocalVoiceMuted(): boolean');
    expect(sbSrc).toContain('function stopLocalBroadcastOnMute(): void');
    expect(sbSrc).toContain('function stopPeerPlaybacks(peerId: string): void');
    expect(vcSrc).toContain('onLocalVoiceMuted?: (deafened: boolean) => void');
    expect(sessSrc).toContain('onSoundboardPeerMuted?: (peerId: string) => void');
    expect(appSrc).toContain('soundboardCtrl.stopLocalBroadcastOnMute()');
    expect(appSrc).toContain('soundboardCtrl.stopPeerPlaybacks(pid)');

    // U2: Owner lock enforced on builtin memes + cuts disallowed playbacks live
    expect(sbSrc).toContain("deps.canLocalBroadcastSound('builtin', item.hash)");
    expect(sbSrc).toContain('function stopDisallowedPlaybacks(): void');

    // U3: 2nd-click synchronous toggle-off works even when Soundboard is muted/0%
    expect(sbSrc).toContain('function createSilentFallbackHandle(');
    expect(sbSrc).toContain('function syncPlayingPadStylesNow(): void');
    expect(sbSrc).toContain('if (isLocalSoundActiveOrPending(soundKey, existingItem?.hash))');
  });

  it('always shuffles built-in memes into fresh random orders without losing or duplicating entries', () => {
    const original = Array.from({ length: 200 }, (_, i) => ({ id: `meme_${i}`, name: `Meme ${i}` }));
    const run1 = shuffleSoundboardItems(original);
    const run2 = shuffleSoundboardItems(run1);
    const run3 = shuffleSoundboardItems(run2);

    // Exact preservation of every item without mutating source
    expect(run1).toHaveLength(original.length);
    expect(new Set(run1.map((x) => x.id)).size).toBe(original.length);
    expect(original[0]!.id).toBe('meme_0');

    // Every shuffle guarantees a visibly different leading meme and different overall positions
    expect(run1[0]!.id).not.toBe(original[0]!.id);
    expect(run2[0]!.id).not.toBe(run1[0]!.id);
    expect(run3[0]!.id).not.toBe(run2[0]!.id);
    expect(run1.map((x) => x.id)).not.toEqual(original.map((x) => x.id));
    expect(run2.map((x) => x.id)).not.toEqual(run1.map((x) => x.id));

    // Verify controller hooks reshuffling on catalog load, panel open, Memes tab, search clear & room reset
    const sbSrc = readFileSync(
      resolve(ROOT, 'packages/ui/src/controllers/soundboard-controller.ts'),
      'utf8'
    );
    expect(sbSrc).toContain('setBuiltinMemesShuffled(items)');
    expect(sbSrc).toContain('if (!wasOpen) {\n        reshuffleBuiltinMemes();');
    expect(sbSrc).toContain("if (tab === 'memes') {\n          reshuffleBuiltinMemes();");
  });
});
