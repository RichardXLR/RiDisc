import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AudioEngine } from '../packages/core/src/audio.js';
import { WebPlatformBridge } from '../packages/platform/src/web.js';
import { readUiControllersSource } from './helpers.ts';

const ROOT = resolve(__dirname, '..');

class MockAudioParam {
  value = 1;
  setTargetAtTime = vi.fn((v: number) => {
    this.value = v;
  });
}

class MockAudioNode {
  readonly label: string;
  readonly connections = new Set<MockAudioNode>();
  channelCount = 2;
  channelCountMode = 'max';
  gain = new MockAudioParam();
  fftSize = 256;
  smoothingTimeConstant = 0.5;
  stream?: MediaStream;
  private byteFill = 128;

  constructor(label: string) {
    this.label = label;
  }

  setSimulatedByteLevel(deltaFrom128: number): void {
    this.byteFill = Math.max(0, Math.min(255, 128 + deltaFrom128));
  }

  getByteTimeDomainData(arr: Uint8Array): void {
    arr.fill(this.byteFill);
  }

  connect(dest: MockAudioNode): MockAudioNode {
    this.connections.add(dest);
    return dest;
  }

  disconnect(dest?: MockAudioNode): void {
    if (dest) this.connections.delete(dest);
    else this.connections.clear();
  }
}

class MockTrack {
  readonly id: string;
  readonly kind: 'audio' | 'video';
  readyState: MediaStreamTrackState = 'live';
  enabled = true;
  constructor(kind: 'audio' | 'video', id: string) {
    this.kind = kind;
    this.id = id;
  }
  stop(): void {
    this.readyState = 'ended';
  }
}

class MockMediaStream {
  readonly id: string;
  private tracks: MockTrack[];
  constructor(tracks: MockTrack[] = [], id = `ms_${Math.random().toString(36).slice(2)}`) {
    this.id = id;
    this.tracks = [...tracks];
  }
  getTracks(): MockTrack[] {
    return [...this.tracks];
  }
  getAudioTracks(): MockTrack[] {
    return this.tracks.filter((t) => t.kind === 'audio');
  }
  getVideoTracks(): MockTrack[] {
    return this.tracks.filter((t) => t.kind === 'video');
  }
}

class MockAudioContext {
  state: AudioContextState = 'running';
  currentTime = 1.0;
  readonly destination = new MockAudioNode('ctx.destination');
  readonly createdNodes: MockAudioNode[] = [];
  readonly analysers: MockAudioNode[] = [];
  close = vi.fn(async () => {
    this.state = 'closed';
  });
  resume = vi.fn(async () => {
    this.state = 'running';
  });

  private track(n: MockAudioNode): MockAudioNode {
    this.createdNodes.push(n);
    return n;
  }

  createMediaStreamSource(_s: MediaStream): MockAudioNode {
    return this.track(new MockAudioNode('Source'));
  }
  createGain(): MockAudioNode {
    return this.track(new MockAudioNode('Gain'));
  }
  createAnalyser(): MockAudioNode {
    const a = new MockAudioNode('Analyser');
    this.analysers.push(a);
    return this.track(a);
  }
  createMediaStreamDestination(): MockAudioNode {
    const d = this.track(new MockAudioNode('Dest'));
    d.stream = new MockMediaStream(
      [new MockTrack('audio', `anti_echo_out_${this.createdNodes.length}`)],
      `anti_echo_stream_${this.createdNodes.length}`
    ) as unknown as MediaStream;
    return d;
  }

  hasAnyPathToDestination(): boolean {
    return this.createdNodes.some((n) => n.connections.has(this.destination));
  }
}

describe('Bug A (v2.0.7): Emoji reaction 1st-click idempotency, deep-cloned cache isolation & history-sync preservation', () => {
  it('never reverts 1st-click reaction due to shared messageCache.reactions reference and respects explicit active flag', async () => {
    const bridge = new WebPlatformBridge();
    const id = await bridge.init();

    const comm = await bridge.joinCommunityByPassword('pw-emoji-test', 'Sala Emoji');
    const sent = await bridge.sendChatMessage({
      channelId: 'geral',
      communityId: comm.id,
      text: 'Primeira mensagem',
    });

    // Simulate caller mutating returned msg.reactions locally (exact pre-v2.0.7 Bug A pattern)
    sent.reactions['👍'] = [id.peerId];

    // Even after caller mutated its copy, toggleReaction with active: true MUST keep the reaction active (not double-toggle/delete!)
    const afterFirstClick = await bridge.toggleReaction({
      id: sent.id,
      channelId: 'geral',
      communityId: comm.id,
      emoji: '👍',
      active: true,
    });
    expect(afterFirstClick).not.toBeNull();
    expect(afterFirstClick!.reactions['👍']).toEqual([id.peerId]);

    // Calling again with active: true remains idempotent (still present)
    const afterIdempotent = await bridge.toggleReaction({
      id: sent.id,
      channelId: 'geral',
      communityId: comm.id,
      emoji: '👍',
      active: true,
    });
    expect(afterIdempotent!.reactions['👍']).toEqual([id.peerId]);

    // Incoming history-sync with empty reactions MUST preserve existing local reactions!
    await bridge.persistIncomingMessage({
      ...sent,
      reactions: {},
      updatedAt: sent.ts,
    });
    const listed = await bridge.listMessages({ channelId: 'geral', communityId: comm.id });
    const stored = listed.find((m) => m.id === sent.id);
    expect(stored?.reactions['👍']).toEqual([id.peerId]);

    // Explicit active: false removes it cleanly
    const afterRemove = await bridge.toggleReaction({
      id: sent.id,
      channelId: 'geral',
      communityId: comm.id,
      emoji: '👍',
      active: false,
    });
    expect(afterRemove!.reactions['👍']).toBeUndefined();

    await bridge.destroy();
  });

  it('uses getActiveChatChannelId() and cloneReactions() in app-controller so DMs and rooms never share/revert reactions', () => {
    const appSrc = readUiControllersSource();
    expect(appSrc).toContain('function cloneReactions(');
    expect(appSrc).toContain('active: nextActive');
    expect(appSrc).toMatch(/function applyReactionLocally[\s\S]{0,1400}msg\.channelId === getActiveChatChannelId\(\)/);
  });
});

describe('Bug B (v2.0.7): First chat message .msg-actions anti-clipping & hover bridge CSS', () => {
  const css = readFileSync(resolve(ROOT, 'packages/ui/src/styles.css'), 'utf8');

  it('keeps 1st message .msg-actions inside scrollport top, disables paint-clipping on active row, and bridges hover gap', () => {
    expect(css).toContain('.msg-row:first-child .msg-actions');
    expect(css).toContain('.channel-welcome + .msg-row .msg-actions');
    expect(css).toMatch(/\.msg-row:first-child \.msg-actions[\s\S]{0,160}top:\s*2px;/);
    expect(css).toMatch(/\.msg-row:hover,\s*\.msg-row:focus-within,\s*\.msg-row\.is-actions-open\s*\{[\s\S]{0,100}content-visibility:\s*visible;/);
    expect(css).toContain('.msg-actions::after');
  });
});

describe('Bug C (v2.0.7): Web monitor screen-audio anti-echo sidechain processor & local-preview isolation', () => {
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

  it('ducks screen audio rapidly on remote voice RMS, releases smoothly after holdMs, never connects ctx.destination, and registers localTrackIds', () => {
    const engine = new AudioEngine();
    const remoteStream = new MockMediaStream(
      [new MockTrack('audio', 'remote-peer-voice-1')],
      'rem-voice-s1'
    ) as unknown as MediaStream;
    engine.attachMonitor('remote-peer-1', remoteStream, { isLocal: false });
    const remoteAnalyser = mockCtx.analysers[0]!;
    remoteAnalyser.setSimulatedByteLevel(0); // silent initially

    const screenStream = new MockMediaStream(
      [new MockTrack('audio', 'sys-screen-aud-1')],
      'scr-aud-s1'
    ) as unknown as MediaStream;

    const proc = engine.createScreenAudioAntiEchoProcessor(screenStream, {
      threshold: 0.012,
      duckGain: 0.04,
      holdMs: 140,
      attackSec: 0.008,
      releaseSec: 0.18,
    });

    expect(proc).not.toBeNull();
    // NEVER connects to ctx.destination!
    expect(mockCtx.hasAnyPathToDestination()).toBe(false);
    // Output stream registered as local track so attachRemoteVoice can never loop it back
    expect(engine.isLocalStream(proc!.stream)).toBe(true);
    expect(proc!.isDucked()).toBe(false);
    expect(proc!.getCurrentGain()).toBe(1.0);

    // Remote peer speaks (delta=40 => RMS ~0.31 >> 0.012): ducks immediately within 12 ms tick!
    remoteAnalyser.setSimulatedByteLevel(40);
    vi.advanceTimersByTime(24);
    expect(proc!.isDucked()).toBe(true);
    expect(proc!.getCurrentGain()).toBe(0.04);

    // Remote peer stops speaking -> stays ducked during holdMs (140 ms), then recovers to 1.0!
    remoteAnalyser.setSimulatedByteLevel(0);
    vi.advanceTimersByTime(60);
    expect(proc!.isDucked()).toBe(true);
    vi.advanceTimersByTime(150);
    expect(proc!.isDucked()).toBe(false);
    expect(proc!.getCurrentGain()).toBe(1.0);

    // Destroy cleans up local track registration and interval
    proc!.destroy();
    expect(engine.isLocalStream(proc!.stream)).toBe(false);
    engine.destroy();
  });

  it('strips ALL audio tracks on Web displaySurface === monitor (zero echo, zero suppressLocalAudioPlayback) and keeps local preview muted', () => {
    const appSrc = readUiControllersSource();
    expect(appSrc).not.toContain('suppressLocalAudioPlayback');
    expect(appSrc).toMatch(/vSettings\.displaySurface\s*===\s*'monitor'/);
    expect(appSrc).toContain('activeStream = new MediaStream([videoTrack]);');
    expect(appSrc).toContain("videoTrack.addEventListener('configurationchange', checkSurfaceSwitch);");
  });
});
