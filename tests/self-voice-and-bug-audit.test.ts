import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AudioEngine } from '../packages/core/src/audio.js';
import { FileTransferManager } from '../packages/core/src/file-transfer.js';
import { RTCMesh } from '../packages/core/src/rtc.js';
import type { RTCPeerProfile } from '../packages/core/src/rtc.js';
import { readUiControllersSource } from './helpers.ts';

// ---------------------------------------------------------------------------
// Minimal Web Audio API Graph Spy (tracks every connect/disconnect edge!)
// ---------------------------------------------------------------------------
class MockAudioParam {
  value = 0;
  cancelScheduledValues = vi.fn();
  setValueAtTime = vi.fn((v: number) => {
    this.value = v;
  });
  linearRampToValueAtTime = vi.fn((v: number) => {
    this.value = v;
  });
  setTargetAtTime = vi.fn((v: number) => {
    this.value = v;
  });
}

class MockAudioNode {
  readonly label: string;
  readonly connections = new Set<MockAudioNode>();
  channelCount = 1;
  gain = new MockAudioParam();
  frequency = new MockAudioParam();
  Q = new MockAudioParam();
  threshold = new MockAudioParam();
  knee = new MockAudioParam();
  ratio = new MockAudioParam();
  attack = new MockAudioParam();
  release = new MockAudioParam();
  type = 'lowpass';
  fftSize = 256;
  smoothingTimeConstant = 0.5;
  stream?: MediaStream;

  constructor(label: string) {
    this.label = label;
  }

  connect(dest: MockAudioNode): MockAudioNode {
    this.connections.add(dest);
    return dest;
  }

  disconnect(dest?: MockAudioNode): void {
    if (dest) {
      this.connections.delete(dest);
    } else {
      this.connections.clear();
    }
  }
}

class MockMediaStreamTrack {
  readonly id: string;
  readonly kind: 'audio' | 'video';
  readyState: MediaStreamTrackState = 'live';
  enabled = true;
  private listeners = new Map<string, Set<() => void>>();

  constructor(kind: 'audio' | 'video', id: string) {
    this.kind = kind;
    this.id = id;
  }

  addEventListener(type: string, cb: () => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(cb);
  }

  stop(): void {
    this.readyState = 'ended';
  }
}

class MockMediaStream {
  readonly id: string;
  private tracks: MockMediaStreamTrack[];

  constructor(tracks: MockMediaStreamTrack[] = [], id = `ms_${Math.random().toString(36).slice(2)}`) {
    this.id = id;
    this.tracks = [...tracks];
  }

  getTracks(): MockMediaStreamTrack[] {
    return [...this.tracks];
  }

  getAudioTracks(): MockMediaStreamTrack[] {
    return this.tracks.filter((t) => t.kind === 'audio');
  }

  getVideoTracks(): MockMediaStreamTrack[] {
    return this.tracks.filter((t) => t.kind === 'video');
  }

  addTrack(t: MockMediaStreamTrack): void {
    if (!this.tracks.includes(t)) this.tracks.push(t);
  }

  removeTrack(t: MockMediaStreamTrack): void {
    this.tracks = this.tracks.filter((x) => x !== t);
  }
}

class MockAudioContext {
  state: AudioContextState = 'running';
  currentTime = 1.0;
  readonly destination = new MockAudioNode('ctx.destination');
  readonly createdNodes: MockAudioNode[] = [];
  close = vi.fn(async () => {
    this.state = 'closed';
  });
  resume = vi.fn(async () => {
    this.state = 'running';
  });

  private track(node: MockAudioNode): MockAudioNode {
    this.createdNodes.push(node);
    return node;
  }

  createMediaStreamSource(_stream: MediaStream): MockAudioNode {
    return this.track(new MockAudioNode('MediaStreamSource'));
  }

  createBiquadFilter(): MockAudioNode {
    return this.track(new MockAudioNode('BiquadFilter'));
  }

  createGain(): MockAudioNode {
    return this.track(new MockAudioNode('Gain'));
  }

  createDynamicsCompressor(): MockAudioNode {
    return this.track(new MockAudioNode('DynamicsCompressor'));
  }

  createAnalyser(): MockAudioNode {
    return this.track(new MockAudioNode('Analyser'));
  }

  createMediaStreamDestination(): MockAudioNode {
    const node = this.track(new MockAudioNode('MediaStreamDestination'));
    node.stream = new MockMediaStream(
      [new MockMediaStreamTrack('audio', `dest_track_${this.createdNodes.length}`)],
      `dest_stream_${this.createdNodes.length}`
    ) as unknown as MediaStream;
    return node;
  }

  hasAnyPathToDestination(): boolean {
    return this.createdNodes.some((n) => n.connections.has(this.destination));
  }
}

describe('Anti-Self-Voice Guarantee (AudioEngine physical graph isolation)', () => {
  let mockCtx: MockAudioContext;
  const origWindow = globalThis.window;
  const origMediaStream = globalThis.MediaStream;

  beforeEach(() => {
    vi.useFakeTimers();
    mockCtx = new MockAudioContext();
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      AudioContext: function () {
        return mockCtx;
      },
    };
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = MockMediaStream;
  });

  afterEach(() => {
    vi.useRealTimers();
    (globalThis as unknown as { window: unknown }).window = origWindow;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = origMediaStream;
  });

  it('keeps local microphone PHYSICALLY disconnected from ctx.destination until setMicTest(true) is explicitly enabled', () => {
    const engine = new AudioEngine();
    const rawTrack = new MockMediaStreamTrack('audio', 'local-mic-track-1');
    const rawStream = new MockMediaStream([rawTrack], 'local-raw-stream') as unknown as MediaStream;

    const proc = engine.createVoiceProcessor(rawStream, { nsEnabled: false });
    expect(proc).not.toBeNull();
    expect(proc!.isMicTestEnabled()).toBe(false);

    // ZERO path to speakers when mic test was never enabled!
    expect(mockCtx.hasAnyPathToDestination()).toBe(false);

    // Explicitly activating "Testar Microfone" connects testGain -> ctx.destination
    proc!.setMicTest(true);
    expect(proc!.isMicTestEnabled()).toBe(true);
    expect(mockCtx.hasAnyPathToDestination()).toBe(true);

    // Turning mic test OFF fades to 0 and physically disconnects from ctx.destination
    proc!.setMicTest(false);
    expect(proc!.isMicTestEnabled()).toBe(false);
    vi.advanceTimersByTime(40);
    expect(mockCtx.hasAnyPathToDestination()).toBe(false);

    // Turning mic test ON then destroying processor disconnects immediately
    proc!.setMicTest(true);
    expect(mockCtx.hasAnyPathToDestination()).toBe(true);
    proc!.destroy();
    expect(proc!.isMicTestEnabled()).toBe(false);
    expect(mockCtx.hasAnyPathToDestination()).toBe(false);

    engine.destroy();
    expect(mockCtx.close).toHaveBeenCalledTimes(1);
    expect(engine.ctx).toBeNull();
  });

  it('rejects routing any local microphone or processed voice track into attachRemoteVoice()', () => {
    const engine = new AudioEngine();
    const rawTrack = new MockMediaStreamTrack('audio', 'local-mic-track-99');
    const rawStream = new MockMediaStream([rawTrack], 'local-raw-99') as unknown as MediaStream;

    const proc = engine.createVoiceProcessor(rawStream, { nsEnabled: false });
    expect(proc).not.toBeNull();

    // Attempting to play back either raw mic or processed local voice as "remote voice" MUST be blocked!
    const resRaw = engine.attachRemoteVoice('spoofed-peer', rawStream, 1.5);
    expect(resRaw).toEqual({ routedViaWebAudio: false, hasNode: false });
    expect(mockCtx.hasAnyPathToDestination()).toBe(false);

    const resProc = engine.attachRemoteVoice('spoofed-peer', proc!.stream, 1.5);
    expect(resProc).toEqual({ routedViaWebAudio: false, hasNode: false });
    expect(mockCtx.hasAnyPathToDestination()).toBe(false);

    // Genuine remote track DOES attach cleanly
    const remoteTrack = new MockMediaStreamTrack('audio', 'remote-peer-track-1');
    const remoteStream = new MockMediaStream([remoteTrack], 'remote-stream-1') as unknown as MediaStream;
    const resRemote = engine.attachRemoteVoice('real-remote-peer', remoteStream, 1.5);
    expect(resRemote).toEqual({ routedViaWebAudio: true, hasNode: true });

    proc!.destroy();
    engine.destroy();
  });
});

describe('FileTransferManager reliability bug fixes', () => {
  beforeEach(() => {
    // EOF checks use elapsed time since the last binary packet, not a fixed deadline.
    vi.useFakeTimers({ toFake: ['performance', 'Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('fails inbound transfer on EOF timeout when bytes are missing instead of saving a corrupted truncated file', async () => {
    const updates: Array<{ fileId: string; status: string; error?: string }> = [];
    const fakeRtc = {
      peers: new Map([['peer-sender', {}]]),
      sendToPeerById: vi.fn(() => true),
    } as unknown as RTCMesh;

    const ftm = new FileTransferManager({
      localPeerId: 'peer-receiver',
      getRtc: () => fakeRtc,
      onUpdate: (fileId, st) => updates.push({ fileId, status: st.status, error: st.error }),
    });

    await ftm.startDownload({
      id: 'f_trunc_1',
      name: 'important.zip',
      size: 1000,
      mime: 'application/zip',
      ownerPeerId: 'peer-sender',
    });

    // Simulate accept + partial chunk (only 100 of 1000 bytes) + premature EOF
    ftm.handleControlMessage('peer-sender', { type: 'file-accept', transferNumId: 1, size: 1000 });
    const pkt = new ArrayBuffer(12 + 100);
    new DataView(pkt).setUint32(0, 1, true);
    new DataView(pkt).setFloat64(4, 0, true);
    ftm.handleBinaryChunk('peer-sender', pkt);
    ftm.handleControlMessage('peer-sender', {
      type: 'file-eof',
      transferNumId: 1,
      totalBytes: 1000,
    });

    // Advance past the 10s EOF grace timer
    await vi.advanceTimersByTimeAsync(10_500);

    const last = updates[updates.length - 1];
    expect(last?.status).toBe('error');
    expect(last?.error).toContain('incompleta');
    expect(updates.some((u) => u.status === 'done')).toBe(false);
    ftm.destroy();
  });

  it('times out a stalled file-req that never receives file-accept instead of hanging forever in connecting', async () => {
    const updates: Array<{ fileId: string; status: string }> = [];
    const fakeRtc = {
      peers: new Map([['peer-offline', {}]]),
      sendToPeerById: vi.fn(() => true),
    } as unknown as RTCMesh;

    const ftm = new FileTransferManager({
      localPeerId: 'peer-receiver',
      getRtc: () => fakeRtc,
      onUpdate: (fileId, st) => updates.push({ fileId, status: st.status }),
    });

    await ftm.startDownload({
      id: 'f_stall_1',
      name: 'stalled.bin',
      size: 4096,
      mime: 'application/octet-stream',
      ownerPeerId: 'peer-offline',
    });

    expect(ftm.getTransferState('f_stall_1')?.status).toBe('connecting');
    await vi.advanceTimersByTimeAsync(15_500);
    expect(ftm.getTransferState('f_stall_1')?.status).toBe('error');
    ftm.destroy();
  });

  it('does NOT send file-eof or report status=done when DataChannel closes mid-transfer during backpressure', async () => {
    const sentMsgs: Array<Record<string, unknown>> = [];
    const updates: Array<{ fileId: string; status: string }> = [];

    const closeListeners: Array<() => void> = [];
    const fakeFileDc = {
      readyState: 'open' as RTCDataChannelState,
      bufferedAmount: 5 * 1024 * 1024, // above HIGH_WATER (4 MiB) -> triggers waitBufferDrain!
      bufferedAmountLowThreshold: 0,
      send: vi.fn(),
      addEventListener: vi.fn((ev: string, cb: () => void) => {
        if (ev === 'close') closeListeners.push(cb);
      }),
      removeEventListener: vi.fn(),
    } as unknown as RTCDataChannel;

    const fakeRtc = {
      peers: new Map([['peer-dl', {}]]),
      ensureFileChannel: vi.fn(async () => fakeFileDc),
      sendToPeerById: vi.fn((_pid: string, msg: Record<string, unknown>) => {
        sentMsgs.push(msg);
        return true;
      }),
    } as unknown as RTCMesh;

    const ftm = new FileTransferManager({
      localPeerId: 'peer-up',
      getRtc: () => fakeRtc,
      onUpdate: (fileId, st) => updates.push({ fileId, status: st.status }),
    });

    const blob = new Blob([new Uint8Array(1024)], { type: 'application/octet-stream' });
    const file = Object.assign(blob, { name: 'chunk.bin', lastModified: Date.now() }) as unknown as File;
    ftm.registerLocalFile('f_drop_1', file, {
      id: 'f_drop_1',
      name: 'chunk.bin',
      size: 1024,
      mime: 'application/octet-stream',
      ownerPeerId: 'peer-up',
    });

    ftm.handleControlMessage('peer-dl', { type: 'file-req', fileId: 'f_drop_1', transferNumId: 7 });
    await vi.advanceTimersByTimeAsync(10);

    // Drop the DataChannel while pumpOutbound is awaiting buffer drain
    (fakeFileDc as { readyState: string }).readyState = 'closed';
    for (const cb of closeListeners) cb();
    await vi.advanceTimersByTimeAsync(20);

    expect(sentMsgs.some((m) => m.type === 'file-eof')).toBe(false);
    expect(sentMsgs.some((m) => m.type === 'file-error')).toBe(true);
    expect(updates.some((u) => u.status === 'done')).toBe(false);
    expect(updates[updates.length - 1]?.status).toBe('error');
    ftm.destroy();
  });
});

describe('RTCMesh screen-audio vs voice-audio isolation', () => {
  const origMediaStream = globalThis.MediaStream;

  beforeEach(() => {
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = MockMediaStream;
  });

  afterEach(() => {
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = origMediaStream;
  });

  it('never routes a screen-share audio track (accompanying video) into remoteVoiceStream', () => {
    const voiceStreams: Array<MediaStream | null> = [];
    const screenStreams: Array<MediaStream | null> = [];

    const profile = (peerId: string): RTCPeerProfile => ({
      peerId,
      name: peerId,
      color: '#5865f2',
      avatar: null,
      voiceChannel: 'voz-1',
      muted: false,
      deafened: false,
      screenSharing: false,
      micAvailable: true,
      stateSeq: 1,
    });

    const mesh = new RTCMesh({
      localPeerId: 'peer-a',
      signaling: { sendSignal: () => {} },
      getLocalProfile: () => profile('peer-a'),
      onRemoteVoiceStream: (_pid, s) => voiceStreams.push(s),
      onRemoteScreenStream: (_pid, s) => screenStreams.push(s),
    });

    // Inject fake peer entry with no media-meta received yet (race condition!)
    const videoTrack = new MockMediaStreamTrack('video', 'scr-vid-1');
    const audioTrack = new MockMediaStreamTrack('audio', 'scr-aud-1');
    const combinedScreenStream = new MockMediaStream([videoTrack, audioTrack], 'screen-stream-1');

    const fakeEntry = {
      peerId: 'peer-listener',
      profile: { ...profile('peer-listener'), micAvailable: false, screenSharing: true },
      remoteMeta: { voiceStreamId: null, screenStreamId: null, seq: 0 },
      remoteVoiceStream: null,
      remoteScreenStream: null,
    };

    (mesh as unknown as { handleRemoteTrack: (e: unknown, ev: unknown) => void }).handleRemoteTrack(
      fakeEntry,
      {
        track: audioTrack,
        streams: [combinedScreenStream],
        receiver: {},
      }
    );

    expect(voiceStreams).toHaveLength(0);
    expect(screenStreams).toHaveLength(1);
    expect(screenStreams[0]?.getAudioTracks()).toHaveLength(1);

    mesh.destroy();
  });
});

describe('Source-level regression guards for echo cancellation, WASAPI exclusion & bug fixes', () => {
  const root = resolve(process.cwd());
  const appControllerSrc = readUiControllersSource();
  const templateSrc = readFileSync(resolve(root, 'packages/ui/src/template.ts'), 'utf8');
  const screenCaptureRs = readFileSync(
    resolve(root, 'apps/desktop/src-tauri/src/screen_capture.rs'),
    'utf8'
  );

  it('captures mic in mono (1ch) by default via lc_audio_v7 Direct Bypass and uses echo-safe 100%/100% defaults + AEC-safe hybrid routing', () => {
    const storageDeviceSrc = readFileSync(
      resolve(root, 'packages/ui/src/controllers/storage-device.ts'),
      'utf8'
    );
    expect(appControllerSrc).toContain('channelCount: { ideal: s.studioMode ? 2 : 1 }');
    expect(appControllerSrc).toContain('latency = { ideal: 0 }');
    expect(appControllerSrc).toContain("loadNumber('lc_mic_gain', 1.0, 0, 4)");
    expect(appControllerSrc).toContain("loadNumber('lc_out_vol', 1.0, 0, 2.5)");
    expect(storageDeviceSrc).toContain("loadStorage('lc_audio_v7') !== '1'");
    expect(appControllerSrc).toContain('const needsWebAudioBoost = !state.profile.deafened && targetGain > 1.001;');
    expect(appControllerSrc).toContain('if (!peerId || peerId === state.peerId) return;');
    expect(templateSrc).toContain('id="settings-mic-gain-val" class="field-slider-val">100%');
    expect(templateSrc).toContain('id="settings-out-vol-val" class="field-slider-val">100%');
  });

  it('strips audio tracks from local screen preview and stops mic test on hide/pagehide/tray hide', () => {
    expect(appControllerSrc).toContain('const isLocalPreview = activeStreamObj.peerId === \'local\';');
    expect(appControllerSrc).toContain("document.addEventListener('visibilitychange', onVisibilityOrHide);");
    expect(appControllerSrc).toContain("window.addEventListener('pagehide', onPageHide);");
    expect(appControllerSrc).toContain("else if (ev.action === 'hide_window') stopMicTestSafe();");
  });

  it('enforces strict DM participant check in getDmPartnerPeerId and TTL pruning on chatAudioChunks', () => {
    expect(appControllerSrc).toContain('if (parts[0] === state.peerId) return parts[1] || null;');
    expect(appControllerSrc).toContain('if (parts[1] === state.peerId) return parts[0] || null;');
    expect(appControllerSrc).toContain('if (now - staleAcc.createdAt > 30_000)');
  });

  it('enforces Windows WASAPI process-isolated loopback (INCLUDE window / EXCLUDE self on monitor, zero unfiltered fallback)', () => {
    expect(screenCaptureRs).toContain('PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE');
    expect(screenCaptureRs).toContain('PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE');
    expect(screenCaptureRs).toContain('VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK');
    expect(screenCaptureRs).toContain('ActivateAudioInterfaceAsync');
    expect(screenCaptureRs).toContain('select_wasapi_loopback_policy');
    expect(screenCaptureRs).toContain('select_wasapi_window_pid');
  });
});
