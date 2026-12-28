import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLibp2p } from 'libp2p';
import { webSockets } from '@libp2p/websockets';
import { identify } from '@libp2p/identify';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import {
  AudioEngine,
  FileTransferManager,
  RoomRendezvousMesh,
  RTCMesh,
  type RTCPeerProfile,
} from '../packages/core/src/index.js';
import {
  generateEd25519KeyPair,
  hexToBytes,
  type ChatMessage,
  type CommunitySummary,
  type PeerPresence,
} from '../packages/protocol/src/index.js';
import { LocalIdbV2Store } from '../packages/platform/src/web-idb.js';
import {
  createWebLibp2pNode,
  DIRECT_PROTOCOL,
  readStreamBytes,
} from '../packages/platform/src/web-libp2p.js';

vi.mock('@libp2p/webrtc', () => ({
  webRTC: () => {
    throw new Error('unexpected WebRTC transport in Node test');
  },
}));

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function pumpUntil(predicate: () => boolean, steps = 200): Promise<void> {
  for (let i = 0; i < steps && !predicate(); i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(20);
  }
}

async function waitForMeshReady(mesh: { waitUntilReady(timeoutMs?: number): Promise<boolean> }): Promise<void> {
  let settled = false;
  const ready = mesh.waitUntilReady(2000).then((ok) => {
    settled = true;
    return ok;
  });
  await pumpUntil(() => settled);
  await ready;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// BUG-005: AudioEngine async ctx.suspend() race & 'interrupted' recovery
// ---------------------------------------------------------------------------

describe('BUG-005: AudioEngine async idle suspend() race and interrupted state recovery', () => {
  function makeMockAudioContext() {
    const listeners = new Map<string, Set<() => void>>();
    let pendingSuspend: ReturnType<typeof deferred<void>> | null = null;

    const makeGain = () => ({
      gain: {
        value: 1,
        cancelScheduledValues: vi.fn(),
        setValueAtTime: vi.fn(),
        setTargetAtTime: vi.fn(),
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
    });

    const ctx = {
      state: 'running' as 'running' | 'suspended' | 'interrupted' | 'closed',
      currentTime: 0,
      sampleRate: 48000,
      destination: { connect: vi.fn(), disconnect: vi.fn() },
      suspendCalls: 0,
      resumeCalls: 0,
      addEventListener(ev: string, fn: () => void) {
        let set = listeners.get(ev);
        if (!set) {
          set = new Set();
          listeners.set(ev, set);
        }
        set.add(fn);
      },
      removeEventListener(ev: string, fn: () => void) {
        listeners.get(ev)?.delete(fn);
      },
      emitStateChange() {
        for (const fn of Array.from(listeners.get('statechange') ?? [])) fn();
      },
      suspend: vi.fn(() => {
        ctx.suspendCalls += 1;
        pendingSuspend = deferred<void>();
        return pendingSuspend.promise;
      }),
      finishSuspend(emitEvent = true) {
        ctx.state = 'suspended';
        if (emitEvent) ctx.emitStateChange();
        const d = pendingSuspend;
        pendingSuspend = null;
        d?.resolve();
      },
      resume: vi.fn(async () => {
        ctx.resumeCalls += 1;
        // Simulate real browser behavior where resume() called while suspend() is in flight
        // only completes after suspend() settles, or transitions back to running immediately.
        if (pendingSuspend) {
          await pendingSuspend.promise;
        }
        ctx.state = 'running';
        ctx.emitStateChange();
      }),
      close: vi.fn(async () => {
        ctx.state = 'closed';
      }),
      createGain: vi.fn(makeGain),
      createDynamicsCompressor: vi.fn(() => ({
        threshold: { value: 0 },
        knee: { value: 0 },
        ratio: { value: 1 },
        attack: { value: 0 },
        release: { value: 0 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      })),
      createBiquadFilter: vi.fn(() => ({
        type: 'highpass',
        frequency: { value: 100, setValueAtTime: vi.fn() },
        Q: { value: 0.7, setValueAtTime: vi.fn() },
        gain: { value: 0 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      })),
      createWaveShaper: vi.fn(() => ({
        curve: null,
        oversample: 'none',
        connect: vi.fn(),
        disconnect: vi.fn(),
      })),
      createBufferSource: vi.fn(() => ({
        buffer: null,
        playbackRate: { value: 1 },
        onended: null as (() => void) | null,
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
      })),
      createMediaStreamSource: vi.fn(() => ({
        connect: vi.fn(),
        disconnect: vi.fn(),
      })),
      createMediaStreamDestination: vi.fn(() => ({
        stream: { getAudioTracks: () => [{ id: 'dest-a1', kind: 'audio', readyState: 'live', stop: vi.fn() }], getTracks: () => [] },
        channelCount: 1,
        connect: vi.fn(),
        disconnect: vi.fn(),
      })),
    };
    return ctx;
  }

  it('recovers AudioContext to running when playAudioBuffer starts while async suspend() is in flight', async () => {
    const mockCtx = makeMockAudioContext();
    vi.stubGlobal('AudioContext', vi.fn(() => mockCtx));

    const audio = new AudioEngine();
    audio.ensureContext();
    expect(mockCtx.state).toBe('running');

    // Start async idle suspend; ctx.state is STILL 'running' while suspend() is in flight
    audio.suspendIfIdle();
    expect(mockCtx.suspendCalls).toBe(1);
    expect(mockCtx.state).toBe('running');

    // A new soundboard/voice playback begins during the async suspend window
    const fakeBuf = { duration: 2.0, length: 96000, sampleRate: 48000, numberOfChannels: 1 } as unknown as AudioBuffer;
    const handle = audio.playAudioBuffer(fakeBuf);
    expect(handle).not.toBeNull();

    // Now the in-flight suspend() completes and transitions AudioContext -> 'suspended'
    mockCtx.finishSuspend(true);
    await tick();
    await tick();

    expect(mockCtx.resumeCalls).toBeGreaterThanOrEqual(1);
    expect(mockCtx.state).toBe('running');
    handle?.stop();
    audio.destroy();
  });

  it('recovers even without statechange event via suspend().then() and awaits in-flight suspend in resumeIfNeeded()', async () => {
    const mockCtx = makeMockAudioContext();
    vi.stubGlobal('AudioContext', vi.fn(() => mockCtx));

    const audio = new AudioEngine();
    audio.ensureContext();
    audio.suspendIfIdle();

    const resumePromise = audio.resumeIfNeeded();
    // Complete suspend without emitting statechange
    mockCtx.finishSuspend(false);

    const running = await resumePromise;
    expect(running).toBe(true);
    expect(mockCtx.state).toBe('running');
    expect(mockCtx.resumeCalls).toBeGreaterThanOrEqual(1);
    audio.destroy();
  });

  it('resumes AudioContext from interrupted state in syncLocalMonitorGraph (setMicTest / setCallSidetone)', () => {
    const mockCtx = makeMockAudioContext();
    vi.stubGlobal('AudioContext', vi.fn(() => mockCtx));

    const audio = new AudioEngine();
    const rawStream = {
      getAudioTracks: () => [{ id: 'mic-1', kind: 'audio', readyState: 'live', stop: vi.fn() }],
      getTracks: () => [{ id: 'mic-1', kind: 'audio', readyState: 'live', stop: vi.fn() }],
    } as unknown as MediaStream;

    const vp = audio.createVoiceProcessor(rawStream, { nsEnabled: false, voiceBoost: false });
    expect(vp).not.toBeNull();

    mockCtx.state = 'interrupted';
    const before = mockCtx.resumeCalls;
    vp!.setMicTest(true);
    expect(mockCtx.resumeCalls).toBeGreaterThan(before);

    vp!.setMicTest(false);
    mockCtx.state = 'interrupted';
    const before2 = mockCtx.resumeCalls;
    vp!.setCallSidetone(true);
    expect(mockCtx.resumeCalls).toBeGreaterThan(before2);

    vp!.destroy();
    audio.destroy();
  });
});

// ---------------------------------------------------------------------------
// BUG-006: LocalIdbV2Store fast leave->rejoin serialization & zero phantom reads
// ---------------------------------------------------------------------------

describe('BUG-006: LocalIdbV2Store serializes message batch flushes with roomTxQueue', () => {
  function makeDelayedFakeIdb() {
    const stores = {
      kv: new Map<string, unknown>(),
      communities: new Map<string, CommunitySummary>(),
      messages: new Map<string, ChatMessage>(),
      known_peers: new Map<string, unknown>(),
    };
    const txLog: string[] = [];
    let holdCommunityPut: ReturnType<typeof deferred<void>> | null = null;

    const makeReq = <T,>(resultFn: () => T, delay?: Promise<void>) => {
      const req: Record<string, unknown> = {
        result: undefined,
        error: null,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
      };
      const finish = () => {
        req.result = resultFn();
        (req.onsuccess as (() => void) | null)?.();
      };
      if (delay) {
        void delay.then(finish);
      } else {
        queueMicrotask(finish);
      }
      return req;
    };

    const db = {
      objectStoreNames: { contains: () => true },
      close: vi.fn(),
      transaction(names: string | string[], mode: 'readonly' | 'readwrite' = 'readonly') {
        const list = Array.isArray(names) ? names : [names];
        const tx: Record<string, unknown> = {
          error: null,
          oncomplete: null as (() => void) | null,
          onerror: null as (() => void) | null,
          onabort: null as (() => void) | null,
          objectStore(storeName: keyof typeof stores) {
            const map = stores[storeName];
            return {
              put(val: Record<string, unknown>, key?: string) {
                const k = String(key ?? val.id ?? val.peerId);
                txLog.push(`put:${storeName}:${k}`);
                map.set(k, val as never);
                return makeReq(() => k);
              },
              clear() {
                txLog.push(`clear:${storeName}`);
                map.clear();
                return makeReq(() => undefined);
              },
              get(k: string) {
                return makeReq(() => map.get(k));
              },
              getAll() {
                return makeReq(() => Array.from(map.values()));
              },
              index() {
                return {
                  openCursor() {
                    const items = Array.from(map.values());
                    let idx = 0;
                    const req: Record<string, unknown> = {
                      result: null,
                      onsuccess: null as (() => void) | null,
                      onerror: null as (() => void) | null,
                    };
                    const step = () => {
                      if (idx >= items.length) {
                        req.result = null;
                        (req.onsuccess as (() => void) | null)?.();
                        return;
                      }
                      const value = items[idx++];
                      req.result = {
                        value,
                        continue: () => queueMicrotask(step),
                      };
                      (req.onsuccess as (() => void) | null)?.();
                    };
                    queueMicrotask(step);
                    return req;
                  },
                };
              },
              openCursor() {
                return this.index().openCursor();
              },
            };
          },
        };

        if (mode === 'readwrite') {
          const gate = list.includes('communities') && !list.includes('messages') && holdCommunityPut
            ? holdCommunityPut.promise
            : Promise.resolve();
          void gate.then(() => {
            queueMicrotask(() => {
              (tx.oncomplete as (() => void) | null)?.();
            });
          });
        }
        return tx;
      },
    };

    const indexedDBMock = {
      open: () => {
        const req: Record<string, unknown> = {
          result: db,
          error: null,
          onupgradeneeded: null as (() => void) | null,
          onblocked: null as (() => void) | null,
          onsuccess: null as (() => void) | null,
          onerror: null as (() => void) | null,
        };
        queueMicrotask(() => {
          (req.onsuccess as (() => void) | null)?.();
        });
        return req;
      },
    };

    return {
      stores,
      txLog,
      indexedDBMock,
      holdNextCommunityPut() {
        holdCommunityPut = deferred<void>();
        return holdCommunityPut;
      },
      clearHold() {
        holdCommunityPut = null;
      },
    };
  }

  function makeMsg(id: string, communityId: string, text: string, ts: number): ChatMessage {
    return {
      id,
      communityId,
      channelId: `${communityId}:geral`,
      peerId: 'peer-1',
      toPeerId: null,
      authorName: 'Alice',
      authorColor: '#5865f2',
      text,
      ts,
      editedAt: null,
      deleted: false,
      replyToId: null,
      attachments: [],
      reactions: {},
    } as unknown as ChatMessage;
  }

  function makeRoom(id: string): CommunitySummary {
    return {
      id,
      name: id,
      description: '',
      ownerPeerId: 'peer-1',
      ownerPublicKeyHex: '',
      myRole: 'owner',
      channels: [],
      createdAt: 1,
      updatedAt: 1,
    } as unknown as CommunitySummary;
  }

  it('preserves Room B messages on fast leave Room A -> join Room B while putCommunity(roomA) is in flight', async () => {
    const fake = makeDelayedFakeIdb();
    vi.stubGlobal('indexedDB', fake.indexedDBMock);

    const store = new LocalIdbV2Store('bug006-test');
    await store.open();

    // Pre-seed Room A message in IDB
    const msgA = makeMsg('msg-a', 'room-a', 'Sala A antiga', 1000);
    await store.putMessage(msgA);
    expect(fake.stores.messages.has('msg-a')).toBe(true);

    // 1. Start slow putCommunity(roomA) on roomTxQueue
    const gateA = fake.holdNextCommunityPut();
    const putRoomA = store.putCommunity(makeRoom('room-a'));

    // 2. User rapidly leaves Room A -> queues rooms:purge-all behind putCommunity(roomA)
    const purgePromise = store.clearAllEphemeralRooms();

    // 3. User immediately joins Room B and sends msgB BEFORE putCommunity(roomA) / purge finish
    const putRoomB = store.putCommunity(makeRoom('room-b'));
    const msgB = makeMsg('msg-b', 'room-b', 'Bem-vindo à Sala B', 2000);
    const putMsgB = store.putMessage(msgB);

    // 4. Attempting to read msgA while purge is pending MUST NOT return phantom Room A data
    const phantomReadPromise = store.getMessage('msg-a');
    const phantomQueryPromise = store.queryMessages({
      channelId: 'room-a:geral',
      communityId: 'room-a',
      dmPeerId: null,
      localPeerId: 'peer-1',
      beforeTs: null,
      beforeId: null,
      limit: 50,
    });

    // Release Room A transaction and let the queue drain
    fake.clearHold();
    gateA.resolve();
    await Promise.all([putRoomA, purgePromise, putRoomB, putMsgB]);

    // Verify exact ordering: clear:messages MUST precede put:messages:msg-b
    const clearIdx = fake.txLog.indexOf('clear:messages');
    const putBIdx = fake.txLog.indexOf('put:messages:msg-b');
    expect(clearIdx).toBeGreaterThanOrEqual(0);
    expect(putBIdx).toBeGreaterThan(clearIdx);

    // Verify msgB survived in IDB and reads cleanly, while msgA is permanently gone
    expect(await phantomReadPromise).toBeNull();
    expect(await phantomQueryPromise).toEqual([]);
    expect(fake.stores.messages.has('msg-a')).toBe(false);
    expect(fake.stores.messages.has('msg-b')).toBe(true);
    expect((await store.getMessage('msg-b'))?.text).toBe('Bem-vindo à Sala B');

    const queriedB = await store.queryMessages({
      channelId: 'room-b:geral',
      communityId: 'room-b',
      dmPeerId: null,
      localPeerId: 'peer-1',
      beforeTs: null,
      beforeId: null,
      limit: 50,
    });
    expect(queriedB.map((m) => m.id)).toEqual(['msg-b']);
    store.close();
  });
});

// ---------------------------------------------------------------------------
// BUG-007: FileTransferManager OPFS multi-GB leak on cancel/destroy during write()/close()
// ---------------------------------------------------------------------------

describe('BUG-007: FileTransferManager cleans OPFS files when cancelled/destroyed during write() or close()', () => {
  const OPFS_SIZE = 33 * 1024 * 1024; // > 32 MiB triggers OPFS writerMode

  function makePacket(transferNumId: number, offset: number, bytes: Uint8Array): ArrayBuffer {
    const buf = new ArrayBuffer(12 + bytes.byteLength);
    const dv = new DataView(buf);
    dv.setUint32(0, transferNumId, true);
    dv.setFloat64(4, offset, true);
    new Uint8Array(buf, 12).set(bytes);
    return buf;
  }

  function makeStrictOpfsEnv(opts: { holdWrite?: boolean; holdClose?: boolean }) {
    const files = new Set<string>();
    let writeGate: ReturnType<typeof deferred<void>> | null = null;
    let closeGate: ReturnType<typeof deferred<void>> | null = null;
    let writerState: 'open' | 'writing' | 'closing' | 'closed' = 'open';
    let abortCalls = 0;
    let removeSuccessCalls = 0;
    let removeLockFailures = 0;

    const createWritable = vi.fn(async () => {
      writerState = 'open';
      return {
        write: vi.fn(async () => {
          writerState = 'writing';
          if (opts.holdWrite) {
            writeGate = deferred<void>();
            await writeGate.promise;
          }
          writerState = 'open';
        }),
        close: vi.fn(async () => {
          if (writerState !== 'open') {
            throw new TypeError(`Cannot close writable while in state ${writerState}`);
          }
          writerState = 'closing';
          if (opts.holdClose) {
            closeGate = deferred<void>();
            await closeGate.promise;
          }
          writerState = 'closed';
        }),
        abort: vi.fn(async () => {
          abortCalls += 1;
          if (writerState === 'writing' || writerState === 'closing') {
            throw new TypeError(`Cannot abort locked writable (${writerState})`);
          }
          writerState = 'closed';
        }),
      };
    });

    const root = {
      getFileHandle: vi.fn(async (name: string) => {
        files.add(name);
        return {
          createWritable,
          getFile: vi.fn(async () => new File(['ok'], name)),
        };
      }),
      removeEntry: vi.fn(async (name: string) => {
        if (writerState !== 'closed') {
          removeLockFailures += 1;
          throw new DOMException('File is locked by active writable', 'NoModificationAllowedError');
        }
        if (files.delete(name)) {
          removeSuccessCalls += 1;
        }
      }),
    };

    vi.stubGlobal('navigator', {
      storage: {
        getDirectory: vi.fn(async () => root),
      },
    });
    vi.stubGlobal('window', {});

    return {
      files,
      getWriteGate: () => writeGate,
      getCloseGate: () => closeGate,
      getAbortCalls: () => abortCalls,
      getRemoveSuccessCalls: () => removeSuccessCalls,
      getRemoveLockFailures: () => removeLockFailures,
    };
  }

  it('waits for in-flight fsWritable.write() before aborting and removing the OPFS file on cancelTransfer()', async () => {
    const env = makeStrictOpfsEnv({ holdWrite: true });
    const ft = new FileTransferManager({
      localPeerId: 'local',
      getRtc: () => ({ peers: new Map([['sender', {}]]), sendToPeerById: vi.fn(() => true) }) as unknown as RTCMesh,
    });

    await ft.startDownload({
      id: 'big-write-cancel',
      name: 'movie.mkv',
      ownerPeerId: 'sender',
      size: OPFS_SIZE,
      mime: 'video/x-matroska',
    });
    expect(env.files.size).toBe(1);

    // Send a 2 MiB chunk (= WRITE_BATCH_SIZE) to trigger flushInboundBatch -> fsWritable.write() (held pending)
    ft.handleBinaryChunk('sender', makePacket(1, 0, new Uint8Array(2 * 1024 * 1024)));
    await tick();
    expect(env.getWriteGate()).not.toBeNull();

    // Cancel while write() holds the OPFS lock
    ft.cancelTransfer('big-write-cancel');
    await tick();
    expect(env.getRemoveLockFailures()).toBe(0);

    // Unlock write() -> cleanup must cleanly abort() and removeEntry()
    env.getWriteGate()!.resolve();
    await vi.waitFor(() => expect(env.files.size).toBe(0));
    expect(env.getAbortCalls()).toBe(1);
    expect(env.getRemoveSuccessCalls()).toBe(1);
    expect(env.getRemoveLockFailures()).toBe(0);
    ft.destroy();
  });

  it('waits for in-flight fsWritable.close() before removing the OPFS file on file-cancel and destroy()', async () => {
    for (const mode of ['file-cancel', 'destroy'] as const) {
      const env = makeStrictOpfsEnv({ holdClose: true });
      const ft = new FileTransferManager({
        localPeerId: 'local',
        getRtc: () => ({ peers: new Map([['sender', {}]]), sendToPeerById: vi.fn(() => true) }) as unknown as RTCMesh,
      });

      const fileId = `big-close-${mode}`;
      await ft.startDownload({
        id: fileId,
        name: 'archive.zip',
        ownerPeerId: 'sender',
        size: OPFS_SIZE,
        mime: 'application/zip',
      });
      expect(env.files.size).toBe(1);

      // Feed exact size in 2 MiB (= WRITE_BATCH_SIZE) chunks, yielding periodically so writeChain
      // stays within MAX_QUEUED_WRITE_BYTES (32 MiB) just like real SCTP delivery.
      const chunk2m = new Uint8Array(2 * 1024 * 1024);
      let offset = 0;
      while (offset + chunk2m.byteLength <= OPFS_SIZE) {
        ft.handleBinaryChunk('sender', makePacket(1, offset, chunk2m));
        offset += chunk2m.byteLength;
        if (offset % (8 * 1024 * 1024) === 0) {
          await tick();
        }
      }
      if (offset < OPFS_SIZE) {
        ft.handleBinaryChunk('sender', makePacket(1, offset, new Uint8Array(OPFS_SIZE - offset)));
      }
      await tick();
      ft.handleControlMessage('sender', {
        type: 'file-eof',
        fileId,
        transferNumId: 1,
        totalBytes: OPFS_SIZE,
      });

      await vi.waitFor(() => expect(env.getCloseGate()).not.toBeNull());

      if (mode === 'file-cancel') {
        ft.handleControlMessage('sender', { type: 'file-cancel', fileId, transferNumId: 1 });
      } else {
        ft.destroy();
      }

      await tick();
      expect(env.getRemoveLockFailures()).toBe(0);

      env.getCloseGate()!.resolve();
      await vi.waitFor(() => expect(env.files.size).toBe(0));
      expect(env.getRemoveSuccessCalls()).toBe(1);
      expect(env.getRemoveLockFailures()).toBe(0);
      ft.destroy();
    }
  });
});

// ---------------------------------------------------------------------------
// BUG-008: RTCMesh adaptive voice bitrate preserved across FEC renegotiation
// ---------------------------------------------------------------------------

describe('BUG-008: RTCMesh keeps adaptive voice bitrate across FEC renegotiation', () => {
  it('applies getEffectiveVoiceBitrate() (80 kbps) during onsignalingstatechange stable instead of resetting to 256 kbps', async () => {
    class MockTrack extends EventTarget {
      readonly id = crypto.randomUUID();
      readyState = 'live';
      constructor(readonly kind: 'audio' | 'video') {
        super();
      }
    }
    class MockStream {
      readonly id = crypto.randomUUID();
      constructor(readonly tracks: MockTrack[]) {}
      getAudioTracks() {
        return this.tracks.filter((t) => t.kind === 'audio');
      }
      getVideoTracks() {
        return this.tracks.filter((t) => t.kind === 'video');
      }
      getTracks() {
        return [...this.tracks];
      }
    }
    const appliedVoiceBitrates: number[] = [];
    class MockSender {
      private params: RTCRtpSendParameters = { encodings: [{}] } as RTCRtpSendParameters;
      constructor(public track: MockTrack | null) {}
      getParameters = () => this.params;
      setParameters = vi.fn(async (next: RTCRtpSendParameters) => {
        this.params = next;
        const maxBps = next.encodings?.[0]?.maxBitrate;
        if (typeof maxBps === 'number') appliedVoiceBitrates.push(maxBps);
      });
      replaceTrack = vi.fn(async (t: MockTrack | null) => {
        this.track = t;
      });
    }
    class MockPc {
      signalingState: RTCSignalingState = 'stable';
      connectionState: RTCPeerConnectionState = 'connected';
      iceConnectionState: RTCIceConnectionState = 'connected';
      onsignalingstatechange: ((ev: Event) => void) | null = null;
      getReceivers = () => [];
      getTransceivers = () => [];
      createDataChannel = () => ({ readyState: 'open', close() {} });
      addTrack = vi.fn((track: MockTrack) => new MockSender(track));
      removeTrack = vi.fn();
      close = vi.fn(() => {
        this.signalingState = 'closed';
      });
    }

    vi.stubGlobal('MediaStream', MockStream);
    vi.stubGlobal('RTCPeerConnection', MockPc);

    const localProfile: RTCPeerProfile = {
      peerId: 'local',
      name: 'Local',
      color: '#5865f2',
      avatar: null,
      voiceChannel: 'geral',
      muted: false,
      deafened: false,
      screenSharing: false,
      cameraOn: false,
      micAvailable: true,
      stateSeq: 1,
    };

    const mesh = new RTCMesh({
      localPeerId: 'local',
      getLocalProfile: () => localProfile,
      signaling: { sendSignal: vi.fn() },
    });
    mesh.voiceMaxBitrate = 256_000;

    const entry = mesh.ensurePeer('remote', { ...localProfile, peerId: 'remote' });
    const voiceSender = new MockSender(new MockTrack('audio'));
    entry.senders.voiceAudio = voiceSender as unknown as RTCRtpSender;

    // Trigger 2 ticks of >4% loss -> enables FEC & steps down adaptive voice bitrate to 80_000
    mesh.applyVoiceLossSample(6.5);
    mesh.applyVoiceLossSample(7.2);
    await tick();
    expect(appliedVoiceBitrates[appliedVoiceBitrates.length - 1]).toBe(80_000);

    // Simulate FEC renegotiation completing -> triggers pc.onsignalingstatechange -> applyAllSenderParameters()
    const pc = entry.pc as unknown as MockPc;
    pc.signalingState = 'stable';
    pc.onsignalingstatechange?.(new Event('signalingstatechange'));
    await tick();

    // Must STILL be 80_000, NOT reset back to 256_000!
    expect(appliedVoiceBitrates[appliedVoiceBitrates.length - 1]).toBe(80_000);

    // After 2 clean ticks (< 0.5% loss), adaptive cap clears and returns to 256_000
    mesh.applyVoiceLossSample(0.1);
    mesh.applyVoiceLossSample(0.0);
    await tick();
    expect(appliedVoiceBitrates[appliedVoiceBitrates.length - 1]).toBe(256_000);

    mesh.destroy();
  });
});

// ---------------------------------------------------------------------------
// BUG-012: web-libp2p readStreamBytes & direct handler timeout / stream.abort()
// ---------------------------------------------------------------------------

describe('BUG-012: web-libp2p bounds direct stream reads and aborts stalled streams', () => {
  it('aborts readStreamBytes immediately on AbortSignal timeout without hanging', async () => {
    vi.useFakeTimers();
    const abortMock = vi.fn();
    const neverEndingStream = {
      abort: abortMock,
      [Symbol.asyncIterator]() {
        return {
          next: () => new Promise<IteratorResult<Uint8Array>>(() => {}),
        };
      },
    };

    const ctrl = new AbortController();
    const readP = readStreamBytes(neverEndingStream, 1024, ctrl.signal);
    setTimeout(() => ctrl.abort(new Error('stream timeout')), 500);

    const assertion = expect(readP).rejects.toThrow('stream timeout');
    await vi.advanceTimersByTimeAsync(500);
    await assertion;
    expect(abortMock).toHaveBeenCalledTimes(1);
  });

  it('aborts readStreamBytes when incoming frame exceeds maxBytes', async () => {
    const abortMock = vi.fn();
    const hugeStream = {
      abort: abortMock,
      async *[Symbol.asyncIterator]() {
        yield new Uint8Array(64);
        yield new Uint8Array(64);
      },
    };

    const res = await readStreamBytes(hugeStream, 100);
    expect(res).toBeNull();
    expect(abortMock).toHaveBeenCalledTimes(1);
  });

  it('does not hang sendDirect() when remote peer accepts /ridisc/direct/1.0.0 and never closes its write half', async () => {
    const host = await createLibp2p({
      addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] },
      transports: [webSockets()],
      connectionEncrypters: [noise()],
      streamMuxers: [yamux()],
      services: { identify: identify({ protocolPrefix: 'ridisc' }) },
    });

    let receivedFromGuest = false;
    let hostReadDone = false;
    await host.handle(DIRECT_PROTOCOL, async (stream) => {
      // Read the guest's payload, then intentionally NEVER close stream (stalled remote peer!)
      for await (const _chunk of stream) {
        receivedFromGuest = true;
      }
      hostReadDone = true;
      // Intentionally omit stream.close() to reproduce stalled write-half hang
    });

    const id = await generateEd25519KeyPair();
    const guest = await createWebLibp2pNode(
      { localPeerId: id.peerId },
      hexToBytes(id.seedHex)
    );

    try {
      const dialed = await guest.dialMultiaddr(host.getMultiaddrs()[0]!.toString());
      expect(dialed.ok, dialed.error).toBe(true);
      await vi.waitFor(() => expect(host.getConnections()).toHaveLength(1));

      // Outbound sendDirect must complete via bounded ACK timeout (~2.5s) instead of hanging forever
      const t0 = Date.now();
      const ok = await guest.sendDirect(host.peerId.toString(), {
        kind: 'rtc_signal',
        community_id: 'room-1',
        data: { type: 'ping' },
      });
      const elapsed = Date.now() - t0;

      expect(ok).toBe(true);
      expect(receivedFromGuest).toBe(true);
      expect(hostReadDone).toBe(true);
      expect(elapsed).toBeLessThan(6000);
    } finally {
      await guest.stop();
      await host.stop();
    }
  }, 15_000);
});

// ---------------------------------------------------------------------------
// BUG-015: EncryptedBrokerBus WAN outage HOL-blocking & immediate destroy()
// ---------------------------------------------------------------------------

describe('BUG-015: EncryptedBrokerBus avoids WAN HOL-blocking and drains immediately on destroy()', () => {
  class HangingWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readyState = HangingWebSocket.CONNECTING;
    binaryType: BinaryType = 'arraybuffer';
    onopen: ((ev: Event) => void) | null = null;
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onerror: ((ev: Event) => void) | null = null;
    onclose: ((ev: CloseEvent) => void) | null = null;
    constructor(readonly url: string) {}
    send = vi.fn();
    close = vi.fn(() => {
      this.readyState = HangingWebSocket.CLOSED;
    });
  }

  function makePresence(peerId: string): PeerPresence {
    return {
      peerId,
      name: peerId,
      color: '#5865f2',
      avatar: null,
      voiceChannel: null,
      muted: false,
      deafened: false,
      micAvailable: true,
      screenSharing: false,
      cameraOn: false,
      stateSeq: 1,
    };
  }

  it('completes a burst of 10 RTC signals + presence under WAN outage in ~1.2s instead of 12s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.stubGlobal('WebSocket', HangingWebSocket);
    vi.stubGlobal('navigator', { onLine: true });

    const localPublishes: Uint8Array[] = [];
    let tracking = false;
    const firstBurstPublished = deferred<void>();
    const mesh = new RoomRendezvousMesh({
      password: 'bug015-hol-test-password',
      localPeerId: 'peer-local',
      getLocalPresence: () => makePresence('peer-local'),
      brokers: ['wss://offline-broker.local/mqtt'],
      localTransport: {
        subscribe: () => () => {},
        publish: async (_topic, raw) => {
          localPublishes.push(raw);
          if (tracking) firstBurstPublished.resolve();
          return 0; // 0 LAN peers -> forces WAN wait path
        },
      },
      onPeersChanged: vi.fn(),
      onRtcSignal: vi.fn(),
    });

    await waitForMeshReady(mesh);
    // Drain any initial startup hello/presence on txChain before starting the burst measurement
    await mesh.broadcastPresence();
    localPublishes.length = 0;
    tracking = true;

    // Enqueue 10 ICE signals (each requests waitForWanMs: 1200) followed by presence
    const promises: Promise<boolean>[] = [];
    for (let i = 0; i < 10; i++) {
      promises.push(
        mesh.sendRtcSignal('peer-remote', { type: 'candidate', candidate: { candidate: `c-${i}` } })
      );
    }
    const presenceP = mesh.broadcastPresence();

    // Wait for the 1st signal to finish real WebCrypto AES-GCM and enter waitForWanReady(1200)
    let firstPublished = false;
    void firstBurstPublished.promise.then(() => {
      firstPublished = true;
    });
    await pumpUntil(() => firstPublished);
    if (!firstPublished) throw new Error('first RTC signal was not published');
    await firstBurstPublished.promise;
    await new Promise<void>((r) => setImmediate(r));

    // Advance only 1.25s (1x 1200ms wait + 3s cooldown skips the next 9 waits!) — NEVER 12s!
    await vi.advanceTimersByTimeAsync(1250);
    await Promise.all([...promises, presenceP]);

    // All 10 ICE candidates + 1 presence must have completed after just 1.25s of virtual time
    expect(localPublishes.length).toBe(11);
    await mesh.destroy();
  });

  it('unblocks destroy() in 0ms during in-flight waitForWanReady and skips stale queued signals', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.stubGlobal('WebSocket', HangingWebSocket);
    vi.stubGlobal('navigator', { onLine: true });

    let publishCount = 0;
    let tracking = false;
    const firstSignalInWait = deferred<void>();
    const mesh = new RoomRendezvousMesh({
      password: 'bug015-destroy-test-password',
      localPeerId: 'peer-local',
      getLocalPresence: () => makePresence('peer-local'),
      brokers: ['wss://offline-broker.local/mqtt'],
      localTransport: {
        subscribe: () => () => {},
        publish: async () => {
          publishCount += 1;
          if (tracking) firstSignalInWait.resolve();
          return 0; // 0 LAN peers -> triggers waitForWanReady(1200)
        },
      },
      onPeersChanged: vi.fn(),
      onRtcSignal: vi.fn(),
    });

    await waitForMeshReady(mesh);
    await mesh.broadcastPresence();
    publishCount = 0;
    tracking = true;

    // First signal enters waitForWanReady(1200); 3 more signals queue behind it on txChain
    const s1 = mesh.sendRtcSignal('peer-remote', { type: 'candidate', candidate: { candidate: 'c-0' } });
    const s2 = mesh.sendRtcSignal('peer-remote', { type: 'candidate', candidate: { candidate: 'c-1' } });
    const s3 = mesh.sendRtcSignal('peer-remote', { type: 'candidate', candidate: { candidate: 'c-2' } });
    const s4 = mesh.sendRtcSignal('peer-remote', { type: 'candidate', candidate: { candidate: 'c-3' } });

    // Wait for s1 to finish AES-GCM + localTransport.publish and sit inside waitForWanReady(1200)
    let firstSignalPublished = false;
    void firstSignalInWait.promise.then(() => {
      firstSignalPublished = true;
    });
    await pumpUntil(() => firstSignalPublished);
    if (!firstSignalPublished) throw new Error('first queued RTC signal was not published');
    await firstSignalInWait.promise;
    await new Promise<void>((r) => setImmediate(r));
    expect(publishCount).toBe(1);

    // Call destroy() immediately — MUST resolve with 0ms fake timer advancement!
    await mesh.destroy();

    const results = await Promise.all([s1, s2, s3, s4]);
    expect(results).toEqual([false, false, false, false]);

    // Only s1 (already started before destroy) + final 'bye' envelope should have published;
    // s2, s3, s4 MUST have been aborted before encrypting/publishing!
    expect(publishCount).toBe(2);
  });
});
