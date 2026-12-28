import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  PROTOCOL_VERSION,
  canonicalStringify,
  derivePasswordRoom,
  generateEd25519KeyPair,
  signEventBody,
  verifySignedEvent,
  type ChatMessage,
  type ChatMessageEventPayload,
} from '@ridisc/protocol';

import {
  RTCMesh,
  RoomRendezvousMesh,
  formatMessageText,
  getDmChannelId,
  probeRendezvousRoom,
  type LocalProfile,
} from '@ridisc/core';

import {
  createChatFilesController,
  verifyChatMessageSignature,
} from '../packages/ui/src/controllers/chat-files-controller.js';
import { createChatAudioController } from '../packages/ui/src/controllers/chat-audio-controller.js';
import { loadSessionRoom } from '../packages/ui/src/controllers/storage-device.js';
import { LocalIdbV2Store } from '../packages/platform/src/web-idb.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeMinimalClassList(initial: string[] = []) {
  const set = new Set(initial);
  return {
    add: (...c: string[]) => c.forEach((x) => set.add(x)),
    remove: (...c: string[]) => c.forEach((x) => set.delete(x)),
    toggle: (c: string, force?: boolean) => {
      if (force === undefined) {
        if (set.has(c)) {
          set.delete(c);
          return false;
        }
        set.add(c);
        return true;
      }
      if (force) set.add(c);
      else set.delete(c);
      return force;
    },
    contains: (c: string) => set.has(c),
  };
}

function makeFakeEl(initialClasses: string[] = []) {
  return {
    classList: makeMinimalClassList(initialClasses),
    textContent: '',
    innerHTML: '',
    scrollTop: 0,
    scrollHeight: 200,
    clientHeight: 200,
    children: [] as unknown[],
    childNodes: [] as unknown[],
    dataset: {} as Record<string, string>,
    style: {} as Record<string, string>,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
    replaceChildren: () => {},
    appendChild: () => {},
  };
}

function makeChatState(overrides: Record<string, unknown> = {}) {
  return {
    peerId: 'peer-alice',
    joined: true,
    activeCommunityId: 'comm-1',
    activeTextChannel: 'geral',
    activeDmPeerId: null as string | null,
    sideChatOpen: true,
    messages: new Map<string, ChatMessage>(),
    deletedMsgIds: new Set<string>(),
    unreadCounts: new Map<string, number>(),
    dmPeerProfiles: new Map<string, { name: string; color: string; avatar: string | null }>(),
    channelHistoryHasMore: new Map<string, boolean>(),
    channelHistoryLoading: new Set<string>(),
    channelDisplayLimit: new Map<string, number>(),
    exhaustedOlderChannels: new Set<string>(),
    loadingOlderChannels: new Set<string>(),
    peers: new Map(),
    profile: {
      peerId: 'peer-alice',
      name: 'Alice',
      color: '#5865f2',
      avatar: null,
      muted: false,
      deafened: false,
      voiceChannel: null,
      screenSharing: false,
      cameraOn: false,
      micAvailable: true,
    },
    audioSettings: {
      outputVolume: 1,
      deviceId: '',
    },
    recording: {
      active: false,
      cancelled: false,
      stream: null,
      ownsStreamTracks: false,
      branchCleanup: null,
      recorder: null,
      chunks: [],
      peaks: [],
      maxPeak: 0,
      startedAt: 0,
      analyser: null,
      rafId: null,
      timer: null,
    },
    activeAudioPlayer: {
      msgId: null,
      mode: null,
      audio: null,
      handle: null,
      duration: 0,
      playToken: 0,
    },
    typingPeers: new Map(),
    replyTo: null,
    pendingImage: null,
    pendingFile: null,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Round #2 Regression Suite (BUG-R2-01 .. BUG-R2-17)', () => {
  it('BUG-R2-01: canonicalStringify matches ECMA-262 / Rust JCS f64 formatting and verifies signed audio events', async () => {
    const cases: Array<[number, string]> = [
      [0.0, '0'],
      [-0.0, '0'],
      [3.0, '3'],
      [-12.0, '-12'],
      [0.5, '0.5'],
      [1e-6, '0.000001'],
      [1e-7, '1e-7'],
      [1e20, '100000000000000000000'],
      [1e21, '1e+21'],
    ];
    for (const [val, expected] of cases) {
      expect(canonicalStringify(val)).toBe(expected);
    }

    const kp = await generateEd25519KeyPair();
    const audioPayload = {
      dataUrl: 'data:audio/webm;base64,AAAA',
      duration: 3.0,
      peaks: [0.0, 12.0, 45.5, 100.0],
    };
    expect(canonicalStringify(audioPayload)).toBe(
      '{"dataUrl":"data:audio/webm;base64,AAAA","duration":3,"peaks":[0,12,45.5,100]}'
    );

    const payload: ChatMessageEventPayload = {
      id: 'msg-audio-r2-01',
      toPeerId: null,
      name: 'Alice',
      color: '#5865f2',
      avatar: null,
      text: '',
      image: null,
      audio: audioPayload,
      file: null,
      replyTo: null,
    };
    const signed = await signEventBody(
      {
        version: PROTOCOL_VERSION,
        eventId: payload.id,
        kind: 'chat_message',
        communityId: 'pw_room1',
        channelId: 'geral',
        authorPeerId: kp.peerId,
        authorPublicKeyHex: kp.publicKeyHex,
        ts: 1765149000123,
        payload,
      },
      kp.seedHex
    );
    expect(await verifySignedEvent(signed)).toBe(true);
  });

  it('BUG-R2-03: blocks spoofed third-party history-sync / DM messages, accepts validly Ed25519-signed relays, and signs before P2P broadcast', async () => {
    const aliceKp = await generateEd25519KeyPair();
    const ownerKp = await generateEd25519KeyPair();
    const bobKp = await generateEd25519KeyPair();
    const malloryKp = await generateEd25519KeyPair();

    const state = makeChatState({
      peerId: aliceKp.peerId,
      sideChatOpen: false,
      profile: {
        peerId: aliceKp.peerId,
        name: 'Alice',
        color: '#5865f2',
        avatar: null,
        muted: false,
        deafened: false,
        voiceChannel: null,
        screenSharing: false,
        cameraOn: false,
        micAvailable: true,
      },
    });

    const broadcastPayloads: unknown[] = [];
    const prevDocument = globalThis.document;
    (globalThis as Record<string, unknown>).document = {
      hidden: false,
      createElement: () => makeFakeEl(),
      createDocumentFragment: () => ({ appendChild: () => {} }),
    };

    try {
      const chatInput = { value: 'Olá assinada', focus: () => {}, style: { height: '', overflowY: '' } };
      const bridgeSend = vi.fn(async (input: Record<string, unknown>): Promise<ChatMessage> => {
        const ts = 1765150000500;
        const payload: ChatMessageEventPayload = {
          id: String(input.id),
          toPeerId: (input.toPeerId as string | null) ?? null,
          name: 'Alice',
          color: '#5865f2',
          avatar: null,
          text: String(input.text ?? ''),
          image: null,
          audio: null,
          file: null,
          replyTo: null,
        };
        const signed = await signEventBody(
          {
            version: PROTOCOL_VERSION,
            eventId: payload.id,
            kind: 'chat_message',
            communityId: (input.communityId as string | null) ?? null,
            channelId: String(input.channelId),
            authorPeerId: aliceKp.peerId,
            authorPublicKeyHex: aliceKp.publicKeyHex,
            ts,
            payload,
          },
          aliceKp.seedHex
        );
        return {
          id: payload.id,
          communityId: (input.communityId as string | null) ?? null,
          channelId: String(input.channelId),
          peerId: aliceKp.peerId,
          toPeerId: payload.toPeerId,
          name: payload.name,
          color: payload.color,
          avatar: null,
          text: payload.text,
          image: null,
          audio: null,
          file: null,
          replyTo: null,
          reactions: {},
          ts,
          signatureHex: signed.signatureHex,
        };
      });

      const ctrl = createChatFilesController({
        bridge: {
          sendNativeNotification: vi.fn().mockResolvedValue(undefined),
          sendChatMessage: bridgeSend,
        } as never,
        state: state as never,
        els: {
          chatMessages: makeFakeEl(),
          typingBar: makeFakeEl(),
          chatInput,
          replyBanner: makeFakeEl(['hidden']),
          imagePreviewBar: makeFakeEl(['hidden']),
          imagePreviewThumb: { src: '' },
          filePreviewBar: makeFakeEl(['hidden']),
          chatFileInput: { value: '' },
        } as never,
        audio: { play: vi.fn() } as never,
        toast: vi.fn(),
        isDestroyed: () => false,
        getRtc: () =>
          ({
            peers: new Map([[bobKp.peerId, { dc: { readyState: 'open' } }]]),
            getSafeDataChannelChunkSize: () => 64_000,
            broadcastDataWithBackpressure: async (pkt: unknown) => {
              broadcastPayloads.push(pkt);
            },
            sendDataWithBackpressure: async (pid: string, pkt: unknown) => {
              broadcastPayloads.push({ to: pid, pkt });
              return true;
            },
            broadcast: (pkt: unknown) => {
              broadcastPayloads.push(pkt);
              return 1;
            },
            sendToPeerById: (pid: string, pkt: unknown) => {
              broadcastPayloads.push({ to: pid, pkt });
              return true;
            },
          }) as never,
        getFileTransfer: () => ({ getTransfer: () => null }) as never,
        getActiveChatChannelId: () => 'geral',
        getActiveCommunityTextChannels: () => [{ id: 'geral', name: 'geral', type: 'text', communityId: 'comm-1' }],
        isCachedValidMessageImage: (img): img is string => Boolean(img),
        focusChatInputIfDesktop: () => {},
        closeMobileDrawers: () => {},
        treatVideosAsDownloadFiles: false,
        mediaPreviewCache: new Map(),
        classifyPlatformChatMediaKind: () => 'file',
        hasNativeDesktopMediaIpc: () => false,
        toSafeNativeMediaId: (s) => s,
        stageBlobViaNativeIpc: async () => false,
        getNativeMediaServerInfoOnce: async () => null,
        buildNativeMediaUploadUrl: () => '',
        registerMediaPreviewBlob: () => null,
        findChatFileMetaById: () => null,
        requestMediaPreview: () => {},
        deleteCachedAudioBuffer: () => {},
        stopActiveAudioPlayback: () => {},
        getAudioCardPlaybackSnapshot: () => ({ playing: false, currentTime: 0, duration: 0, speed: 1 }),
        renderHeaderAndLayout: () => {},
        renderChatHeader: () => {},
        renderChannels: () => {},
        renderControls: () => {},
        renderMembers: () => {},
      });

      // (a) Forged unsigned messages from Mallory impersonating Owner & Bob DM MUST be rejected
      const forgedOwner: ChatMessage = {
        id: 'forged-owner-1',
        communityId: 'comm-1',
        channelId: 'geral',
        peerId: ownerKp.peerId,
        toPeerId: null,
        name: 'Owner',
        color: '#ed4245',
        avatar: null,
        text: 'Aviso falso',
        image: null,
        audio: null,
        file: null,
        replyTo: null,
        reactions: {},
        ts: Date.now(),
      };
      const forgedDm: ChatMessage = {
        id: 'forged-dm-1',
        communityId: null,
        channelId: getDmChannelId(aliceKp.peerId, bobKp.peerId),
        peerId: bobKp.peerId,
        toPeerId: aliceKp.peerId,
        name: 'Bob',
        color: '#3ba55c',
        avatar: null,
        text: 'DM falsa',
        image: null,
        audio: null,
        file: null,
        replyTo: null,
        reactions: {},
        ts: Date.now(),
      };
      const rejected = ctrl.handleIncomingMessages([forgedOwner, forgedDm], {
        silent: true,
        fromPeerId: malloryKp.peerId,
      });
      expect(rejected).toEqual([]);
      expect(state.messages.has('forged-owner-1')).toBe(false);
      expect(state.messages.has('forged-dm-1')).toBe(false);
      expect(state.dmPeerProfiles.has(bobKp.peerId)).toBe(false);

      // (b) Legitimately signed Owner public message relayed by Mallory
      const realOwnerTs = 1765150000100;
      const realOwnerPayload: ChatMessageEventPayload = {
        id: 'real-owner-1',
        toPeerId: null,
        name: 'Owner',
        color: '#ed4245',
        avatar: null,
        text: 'Mensagem oficial assinada',
        image: null,
        audio: null,
        file: null,
        replyTo: null,
      };
      const ownerSigned = await signEventBody(
        {
          version: PROTOCOL_VERSION,
          eventId: realOwnerPayload.id,
          kind: 'chat_message',
          communityId: 'comm-1',
          channelId: 'geral',
          authorPeerId: ownerKp.peerId,
          authorPublicKeyHex: ownerKp.publicKeyHex,
          ts: realOwnerTs,
          payload: realOwnerPayload,
        },
        ownerKp.seedHex
      );
      const validOwnerMsg: ChatMessage = {
        id: realOwnerPayload.id,
        communityId: 'comm-1',
        channelId: 'geral',
        peerId: ownerKp.peerId,
        toPeerId: null,
        name: realOwnerPayload.name,
        color: realOwnerPayload.color,
        avatar: null,
        text: realOwnerPayload.text,
        image: null,
        audio: null,
        file: null,
        replyTo: null,
        reactions: {},
        ts: realOwnerTs,
        signatureHex: ownerSigned.signatureHex,
      };
      expect(await verifyChatMessageSignature(validOwnerMsg)).toBe(true);
      // (c) Tampered message fails verification
      expect(await verifyChatMessageSignature({ ...validOwnerMsg, text: 'Adulterada!' })).toBe(false);

      const acceptedValid = ctrl.handleIncomingMessages([validOwnerMsg], {
        silent: true,
        fromPeerId: malloryKp.peerId,
        verifiedThirdPartyIds: new Set([validOwnerMsg.id]),
      });
      expect(acceptedValid.map((m) => m.id)).toEqual(['real-owner-1']);

      // (d) Even a validly signed DM between Bob & Alice MUST be rejected if relayed by third-party Mallory
      const dmTs = 1765150000200;
      const dmChan = getDmChannelId(aliceKp.peerId, bobKp.peerId);
      const dmPayload: ChatMessageEventPayload = {
        id: 'signed-dm-bob-1',
        toPeerId: aliceKp.peerId,
        name: 'Bob',
        color: '#3ba55c',
        avatar: null,
        text: 'DM assinada por Bob',
        image: null,
        audio: null,
        file: null,
        replyTo: null,
      };
      const bobSigned = await signEventBody(
        {
          version: PROTOCOL_VERSION,
          eventId: dmPayload.id,
          kind: 'chat_message',
          communityId: null,
          channelId: dmChan,
          authorPeerId: bobKp.peerId,
          authorPublicKeyHex: bobKp.publicKeyHex,
          ts: dmTs,
          payload: dmPayload,
        },
        bobKp.seedHex
      );
      const validDmMsg: ChatMessage = {
        id: dmPayload.id,
        communityId: null,
        channelId: dmChan,
        peerId: bobKp.peerId,
        toPeerId: aliceKp.peerId,
        name: dmPayload.name,
        color: dmPayload.color,
        avatar: null,
        text: dmPayload.text,
        image: null,
        audio: null,
        file: null,
        replyTo: null,
        reactions: {},
        ts: dmTs,
        signatureHex: bobSigned.signatureHex,
      };
      expect(await verifyChatMessageSignature(validDmMsg)).toBe(true);
      const rejectedRelayedDm = ctrl.handleIncomingMessages([validDmMsg], {
        silent: true,
        fromPeerId: malloryKp.peerId,
        verifiedThirdPartyIds: new Set([validDmMsg.id]),
      });
      expect(rejectedRelayedDm).toEqual([]);
      expect(state.messages.has('signed-dm-bob-1')).toBe(false);

      // (e) sendChatMessage persists & signs BEFORE broadcasting over P2P RTC
      await ctrl.sendChatMessage();
      expect(bridgeSend).toHaveBeenCalledTimes(1);
      expect(broadcastPayloads).toHaveLength(1);
      const sentWire = broadcastPayloads[0] as { type: string; message: ChatMessage };
      expect(sentWire.type).toBe('chat');
      expect(sentWire.message.signatureHex).toMatch(/^[0-9a-f]{128}$/);
      expect(await verifyChatMessageSignature(sentWire.message)).toBe(true);
    } finally {
      (globalThis as Record<string, unknown>).document = prevDocument;
    }
  });

  it('BUG-R2-04: live DM renders without unread/toast while #geral increments unread without hijacking DM, and deleting in DM re-renders', () => {
    const alice = 'peer-alice';
    const bob = 'peer-bob';
    const dmChan = getDmChannelId(alice, bob);
    const state = makeChatState({
      peerId: alice,
      sideChatOpen: true,
      activeTextChannel: 'geral',
      activeDmPeerId: bob,
    });

    const toasts: string[] = [];
    let renderMembersCount = 0;
    let renderChatHeaderCount = 0;
    let chatMessagesScrollTopWrites = 0;
    const chatMessagesEl = {
      ...makeFakeEl(),
      _scrollTop: 50,
      get scrollTop() {
        return this._scrollTop;
      },
      set scrollTop(v: number) {
        chatMessagesScrollTopWrites += 1;
        this._scrollTop = v;
      },
    };

    const prevDocument = globalThis.document;
    (globalThis as Record<string, unknown>).document = {
      hidden: false,
      createElement: () => makeFakeEl(),
      createDocumentFragment: () => ({ appendChild: () => {} }),
    };

    try {
      const ctrl = createChatFilesController({
        bridge: { sendNativeNotification: vi.fn().mockResolvedValue(undefined) } as never,
        state: state as never,
        els: {
          chatMessages: chatMessagesEl,
          typingBar: makeFakeEl(),
          btnEmojiToggle: makeFakeEl(),
          chatInput: { value: '', focus: () => {}, style: {} },
          replyPreviewBar: makeFakeEl(['hidden']),
          pendingImageBar: makeFakeEl(['hidden']),
        } as never,
        audio: { play: vi.fn() } as never,
        toast: (msg: string) => toasts.push(msg),
        isDestroyed: () => false,
        getRtc: () => null,
        getFileTransfer: () => ({ getTransfer: () => null }) as never,
        getActiveChatChannelId: () =>
          state.activeDmPeerId ? getDmChannelId(state.peerId, state.activeDmPeerId) : state.activeTextChannel,
        getActiveCommunityTextChannels: () => [{ id: 'geral', name: 'geral', type: 'text', communityId: 'comm-1' }],
        isCachedValidMessageImage: (img): img is string => Boolean(img),
        focusChatInputIfDesktop: () => {},
        closeMobileDrawers: () => {},
        treatVideosAsDownloadFiles: false,
        mediaPreviewCache: new Map(),
        classifyPlatformChatMediaKind: () => 'file',
        hasNativeDesktopMediaIpc: () => false,
        toSafeNativeMediaId: (s) => s,
        stageBlobViaNativeIpc: async () => false,
        getNativeMediaServerInfoOnce: async () => null,
        buildNativeMediaUploadUrl: () => '',
        registerMediaPreviewBlob: () => null,
        findChatFileMetaById: () => null,
        requestMediaPreview: () => {},
        deleteCachedAudioBuffer: () => {},
        stopActiveAudioPlayback: () => {},
        getAudioCardPlaybackSnapshot: () => ({ playing: false, currentTime: 0, duration: 0, speed: 1 }),
        renderHeaderAndLayout: () => {},
        renderChatHeader: () => {
          renderChatHeaderCount += 1;
        },
        renderChannels: () => {},
        renderControls: () => {},
        renderMembers: () => {
          renderMembersCount += 1;
        },
      });

      // 1) Live DM from Bob while viewing Bob's DM
      ctrl.handleIncomingMessages([
        {
          id: 'dm-msg-1',
          communityId: null,
          channelId: dmChan,
          peerId: bob,
          toPeerId: alice,
          name: 'Bob',
          color: '#3ba55c',
          avatar: null,
          text: 'Oi Alice!',
          image: null,
          audio: null,
          file: null,
          replyTo: null,
          reactions: {},
          ts: Date.now(),
        },
      ]);
      expect(chatMessagesScrollTopWrites).toBeGreaterThan(0);
      expect(state.unreadCounts.get(dmChan)).toBeUndefined();
      expect(toasts).toEqual([]);
      expect(renderMembersCount).toBe(0);

      // 2) Live #geral message while still viewing Bob's DM
      const writesBeforeGeral = chatMessagesScrollTopWrites;
      ctrl.handleIncomingMessages([
        {
          id: 'geral-msg-1',
          communityId: 'comm-1',
          channelId: 'geral',
          peerId: bob,
          toPeerId: null,
          name: 'Bob',
          color: '#3ba55c',
          avatar: null,
          text: 'Oi no geral',
          image: null,
          audio: null,
          file: null,
          replyTo: null,
          reactions: {},
          ts: Date.now() + 1,
        },
      ]);
      expect(state.unreadCounts.get('geral')).toBe(1);
      expect(chatMessagesScrollTopWrites).toBe(writesBeforeGeral);

      // 3) Deleting Bob's DM message while viewing Bob's DM re-renders chatMessages
      const rendersBeforeDel = renderChatHeaderCount;
      ctrl.applyMessageDeleteLocally('dm-msg-1', bob);
      expect(state.messages.has('dm-msg-1')).toBe(false);
      expect(renderChatHeaderCount).toBeGreaterThan(rendersBeforeDel);
    } finally {
      (globalThis as Record<string, unknown>).document = prevDocument;
    }
  });

  it('BUG-R2-05: disabling GTCRN worklet never blacks out mic via MessagePort or SAB and preserves A/B original mode', () => {
    const workletSrc = fs.readFileSync(path.join(REPO_ROOT, 'public/js/gtcrn-worklet.js'), 'utf8');
    let RegisteredClass: (new () => {
      port: { onmessage: ((ev: { data: unknown }) => void) | null; postMessage: (msg: unknown) => void };
      enabled: boolean;
      streaming: boolean;
      fallbackActive: boolean;
      abMode: string;
      sabOutRead: number;
      process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
    }) | null = null;

    class MockAudioWorkletProcessor {
      port = {
        onmessage: null as ((ev: { data: unknown }) => void) | null,
        postMessage: () => {},
      };
    }

    const sandbox = {
      AudioWorkletProcessor: MockAudioWorkletProcessor,
      registerProcessor: (_name: string, cls: typeof RegisteredClass) => {
        RegisteredClass = cls;
      },
      sampleRate: 48000,
      Float32Array,
      Int32Array,
      Int16Array,
      Uint8Array,
      SharedArrayBuffer,
      Atomics,
      Math,
      Number,
      Boolean,
      Array,
      Object,
    };
    vm.runInNewContext(workletSrc, sandbox);
    expect(RegisteredClass).not.toBeNull();

    // Case A: MessagePort path
    const proc = new RegisteredClass!();
    const sendMsg = (data: unknown) => proc.port.onmessage?.({ data });
    const sentHopSeqs: number[] = [];
    const workerPort = {
      onmessage: null as ((ev: { data: unknown }) => void) | null,
      postMessage: (msg: { type?: string; seq?: number }) => {
        if (msg?.type === 'hop' && typeof msg.seq === 'number') sentHopSeqs.push(msg.seq);
      },
    };
    sendMsg({ type: 'port', port: workerPort });
    sendMsg({ type: 'ready' });
    sendMsg({ type: 'config', enabled: true, intensity: 1.0 });

    const input = new Float32Array(128).fill(0.5);
    const output = new Float32Array(128);
    for (let q = 0; q < 12; q += 1) proc.process([[input]], [[output]]);
    workerPort.onmessage?.({ data: { type: 'enh', seq: 0, samples: new Float32Array(256).fill(0.4) } });
    workerPort.onmessage?.({ data: { type: 'enh', seq: 1, samples: new Float32Array(256).fill(0.4) } });
    expect(proc.streaming).toBe(true);

    // Disable NS + deliver 2 in-flight hops -> must NOT flip streaming=true or mute mic!
    sendMsg({ type: 'config', enabled: false });
    workerPort.onmessage?.({ data: { type: 'enh', seq: 2, samples: new Float32Array(256).fill(0.4) } });
    workerPort.onmessage?.({ data: { type: 'enh', seq: 3, samples: new Float32Array(256).fill(0.4) } });
    expect(proc.enabled).toBe(false);
    expect(proc.streaming).toBe(false);
    expect(proc.fallbackActive).toBe(true);

    for (let q = 0; q < 200; q += 1) {
      output.fill(0);
      proc.process([[input]], [[output]]);
    }
    let peakOut = 0;
    for (let i = 0; i < output.length; i += 1) peakOut = Math.max(peakOut, Math.abs(output[i]!));
    expect(peakOut).toBeGreaterThan(0.45);

    // Case B: SharedArrayBuffer path (advances SAB_OUT_READ without activating streaming while disabled)
    const procSab = new RegisteredClass!();
    const sab = new SharedArrayBuffer(64 + 8 * 256 * 4 + 8 * 256 * 4 + 8 * 4);
    const ctrl = new Int32Array(sab, 0, 16);
    const workerPort2 = { onmessage: null, postMessage: () => {} };
    procSab.port.onmessage?.({ data: { type: 'port', port: workerPort2, sab } });
    procSab.port.onmessage?.({ data: { type: 'ready' } });
    procSab.port.onmessage?.({ data: { type: 'config', enabled: false } });
    // Simulate 2 in-flight SAB output slots written by worker (SAB_OUT_WRITE=2, SAB_OUT_READ=3, SAB_OUT_SEQ_BASE=12)
    ctrl[12 + 0] = 0;
    ctrl[12 + 1] = 1;
    Atomics.store(ctrl, 2, 2); // SAB_OUT_WRITE = 2
    for (let q = 0; q < 20; q += 1) {
      output.fill(0);
      procSab.process([[input]], [[output]]);
    }
    expect(Atomics.load(ctrl, 3)).toBe(2); // SAB_OUT_READ advanced to match write
    expect(procSab.streaming).toBe(false);
    let peakSab = 0;
    for (let i = 0; i < output.length; i += 1) peakSab = Math.max(peakSab, Math.abs(output[i]!));
    expect(peakSab).toBeGreaterThan(0.45);

    // Case C: A/B 'original' mode with enabled === true still passes dry signal cleanly
    sentHopSeqs.length = 0;
    sendMsg({ type: 'config', enabled: true, abMode: 'original' });
    for (let q = 0; q < 12; q += 1) proc.process([[input]], [[output]]);
    expect(sentHopSeqs.length).toBeGreaterThanOrEqual(2);
    for (const seq of sentHopSeqs.slice(-2)) {
      workerPort.onmessage?.({ data: { type: 'enh', seq, samples: new Float32Array(256).fill(0.0) } });
    }
    output.fill(0);
    proc.process([[input]], [[output]]);
    let peakAb = 0;
    for (let i = 0; i < output.length; i += 1) peakAb = Math.max(peakAb, Math.abs(output[i]!));
    expect(peakAb).toBeGreaterThan(0.4);
  });

  it('BUG-R2-07: RTCMesh.reclassifyRemoteTracks preserves unmeta remote camera when seq===0 & cameraOn, clears when off or seq>0 without meta', () => {
    const prevMediaStream = globalThis.MediaStream;
    class FakeMediaStream {
      private tracks: unknown[];
      constructor(tracks: unknown[] = []) {
        this.tracks = [...tracks];
      }
      getTracks() {
        return this.tracks;
      }
    }
    (globalThis as Record<string, unknown>).MediaStream = FakeMediaStream;

    try {
      const cameraCallbacks: Array<{ peerId: string; stream: unknown }> = [];
      const mesh = new RTCMesh({
        localPeerId: 'peer-alice',
        signaling: { sendSignal: () => {} },
        getLocalProfile: (): LocalProfile => ({
          peerId: 'peer-alice',
          name: 'Alice',
          color: '#5865f2',
          avatar: null,
          muted: false,
          deafened: false,
          voiceChannel: 'voz-1',
          screenSharing: false,
          cameraOn: false,
          micAvailable: true,
          stateSeq: 1,
        }),
        onRemoteCameraStream: (peerId, stream) => {
          cameraCallbacks.push({ peerId, stream });
        },
      });

      const fakeCamTrack = { id: 'cam-vid-1', kind: 'video', readyState: 'live', enabled: true };
      const fakeEntry = {
        peerId: 'peer-bob',
        profile: {
          peerId: 'peer-bob',
          name: 'Bob',
          color: '#3ba55c',
          avatar: null,
          muted: false,
          deafened: false,
          voiceChannel: 'voz-1',
          screenSharing: false,
          cameraOn: true,
          micAvailable: true,
          stateSeq: 1,
        },
        pc: {
          getReceivers: () => [{ track: fakeCamTrack }],
          getTransceivers: () => [
            { mid: '1', currentDirection: 'recvonly', receiver: { track: fakeCamTrack } },
          ],
        },
        remoteMeta: {
          seq: 0,
          voiceStreamId: null,
          screenStreamId: null,
          cameraStreamId: null,
          voiceMid: null,
          screenVideoMid: null,
          screenAudioMid: null,
          cameraMid: null,
        },
        remoteVoiceStream: null,
        remoteScreenStream: null,
        remoteCameraStream: null as unknown,
        nativeRemoteVideoTrack: null,
      };

      const reclassify = (mesh as unknown as { reclassifyRemoteTracks: (e: unknown) => void })
        .reclassifyRemoteTracks.bind(mesh);

      // 1) seq === 0 && cameraOn === true -> creates & preserves remoteCameraStream
      reclassify(fakeEntry);
      expect(fakeEntry.remoteCameraStream).not.toBeNull();
      expect(cameraCallbacks).toHaveLength(1);
      expect(cameraCallbacks[0]?.stream).not.toBeNull();

      // Calling again does not wipe it
      reclassify(fakeEntry);
      expect(fakeEntry.remoteCameraStream).not.toBeNull();

      // 2) seq > 0 without cameraMid/cameraStreamId -> clears remoteCameraStream
      fakeEntry.remoteMeta.seq = 2;
      reclassify(fakeEntry);
      expect(fakeEntry.remoteCameraStream).toBeNull();

      // 3) Re-enable unmeta (seq === 0) then turn cameraOn === false -> clears
      fakeEntry.remoteMeta.seq = 0;
      reclassify(fakeEntry);
      expect(fakeEntry.remoteCameraStream).not.toBeNull();
      fakeEntry.profile.cameraOn = false;
      reclassify(fakeEntry);
      expect(fakeEntry.remoteCameraStream).toBeNull();

      mesh.destroy();
    } finally {
      (globalThis as Record<string, unknown>).MediaStream = prevMediaStream;
    }
  });

  it('BUG-R2-08: RTCMesh rebuild runs incoming offer/answer on fresh.signalQueue before any createOffer (both sync & async negotiationneeded)', async () => {
    const prevRTCPC = globalThis.RTCPeerConnection;
    const prevRTCSessDesc = globalThis.RTCSessionDescription;

    for (const syncNegotiationNeeded of [false, true]) {
      let pcCounter = 0;
      const pcOps: Array<{ pcId: number; op: string }> = [];

      class FakeRTCPeerConnection {
        pcId = ++pcCounter;
        signalingState: RTCSignalingState = 'stable';
        iceConnectionState = 'new';
        connectionState = 'new';
        remoteDescription: { type: string; sdp: string } | null = null;
        localDescription: { type: string; sdp: string } | null = null;
        onnegotiationneeded: (() => void) | null = null;
        onicecandidate: ((e: unknown) => void) | null = null;
        ontrack: ((e: unknown) => void) | null = null;
        ondatachannel: ((e: unknown) => void) | null = null;
        onconnectionstatechange: (() => void) | null = null;
        oniceconnectionstatechange: (() => void) | null = null;
        onsignalingstatechange: (() => void) | null = null;

        createDataChannel(label: string) {
          if (syncNegotiationNeeded) {
            this.onnegotiationneeded?.();
          } else {
            queueMicrotask(() => this.onnegotiationneeded?.());
          }
          return {
            label,
            readyState: 'connecting',
            bufferedAmount: 0,
            send: () => {},
            close: () => {},
          };
        }
        getSenders() {
          return [];
        }
        getReceivers() {
          return [];
        }
        getTransceivers() {
          return [];
        }
        async setRemoteDescription(desc: { type: string; sdp: string }) {
          pcOps.push({ pcId: this.pcId, op: `setRemoteDescription(${desc.type})[state=${this.signalingState}]` });
          if (this.pcId === 1) {
            const err = new Error('order of m-lines does not match');
            err.name = 'OperationError';
            throw err;
          }
          await Promise.resolve();
          await Promise.resolve();
          if (this.signalingState !== 'stable') {
            pcOps.push({ pcId: this.pcId, op: `SELF-GLARE-CONFLICT(state=${this.signalingState})` });
          }
          this.remoteDescription = desc;
          this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
          this.onsignalingstatechange?.();
        }
        async createOffer() {
          pcOps.push({ pcId: this.pcId, op: `createOffer[state=${this.signalingState}]` });
          return { type: 'offer', sdp: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' };
        }
        async createAnswer() {
          pcOps.push({ pcId: this.pcId, op: `createAnswer[state=${this.signalingState}]` });
          return { type: 'answer', sdp: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' };
        }
        async setLocalDescription(desc: { type: string; sdp: string }) {
          pcOps.push({ pcId: this.pcId, op: `setLocalDescription(${desc.type})[state=${this.signalingState}]` });
          this.localDescription = desc;
          this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable';
          this.onsignalingstatechange?.();
        }
        async addIceCandidate() {}
        close() {
          this.signalingState = 'closed';
        }
      }

      (globalThis as Record<string, unknown>).RTCPeerConnection = FakeRTCPeerConnection;
      (globalThis as Record<string, unknown>).RTCSessionDescription = class {
        type: string;
        sdp: string;
        constructor(d: { type: string; sdp: string }) {
          this.type = d.type;
          this.sdp = d.sdp;
        }
      };

      try {
        const mesh = new RTCMesh({
          localPeerId: 'peer-z-initiator',
          signaling: { sendSignal: () => {} },
          getLocalProfile: (): LocalProfile => ({
            peerId: 'peer-z-initiator',
            name: 'Alice',
            color: '#5865f2',
            avatar: null,
            muted: false,
            deafened: false,
            voiceChannel: null,
            screenSharing: false,
            cameraOn: false,
            micAvailable: false,
            stateSeq: 1,
          }),
        });

        const entry1 = mesh.ensurePeer('peer-a-remote', {
          peerId: 'peer-a-remote',
          name: 'Bob',
          color: '#3ba55c',
          avatar: null,
          muted: false,
          deafened: false,
          voiceChannel: null,
          screenSharing: false,
          cameraOn: false,
          micAvailable: false,
          stateSeq: 1,
        });
        await new Promise((r) => setTimeout(r, 40));
        (entry1.pc as unknown as FakeRTCPeerConnection).signalingState = 'stable';
        (entry1.pc as unknown as FakeRTCPeerConnection).remoteDescription = { type: 'answer', sdp: 'v=0\r\n' };
        pcOps.length = 0;

        await mesh.handleSignal('peer-a-remote', {
          type: 'description',
          description: {
            type: 'offer',
            sdp: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=ice-ufrag:u1\r\n',
          },
        });
        await new Promise((r) => setTimeout(r, 40));

        const pc2Ops = pcOps.filter((x) => x.pcId === 2).map((x) => x.op);
        expect(pc2Ops.some((op) => op.includes('SELF-GLARE-CONFLICT'))).toBe(false);
        const idxRemoteOffer = pc2Ops.findIndex((op) => op.startsWith('setRemoteDescription(offer)'));
        const idxAnswer = pc2Ops.findIndex((op) => op.startsWith('createAnswer'));
        const idxSetLocalAnswer = pc2Ops.findIndex((op) => op.startsWith('setLocalDescription(answer)'));
        const idxLocalOffer = pc2Ops.findIndex((op) => op.startsWith('createOffer'));
        expect(idxRemoteOffer).toBe(0);
        expect(idxAnswer).toBeGreaterThan(idxRemoteOffer);
        expect(idxSetLocalAnswer).toBeGreaterThan(idxAnswer);
        if (idxLocalOffer !== -1) {
          expect(idxLocalOffer).toBeGreaterThan(idxSetLocalAnswer);
          expect(pc2Ops[idxLocalOffer]).toContain('[state=stable]');
        }
        mesh.destroy();
      } finally {
        (globalThis as Record<string, unknown>).RTCPeerConnection = prevRTCPC;
        (globalThis as Record<string, unknown>).RTCSessionDescription = prevRTCSessDesc;
      }
    }
  });

  it('BUG-R2-10 & BUG-R2-16(audio): cleans up UI/timer/mic on MediaRecorder.start() throw and onerror, and allows 0% outputVolume', async () => {
    const state = makeChatState({
      audioSettings: { outputVolume: 0, deviceId: '' },
    });
    const composerBar = makeFakeEl();
    const audioRecordBar = makeFakeEl(['hidden']);
    const audioRecTimer = makeFakeEl();
    const audioRecWave = makeFakeEl();
    const toasts: string[] = [];

    const makeMic = () => {
      const track = {
        id: 'mic-rec-1',
        kind: 'audio',
        readyState: 'live',
        enabled: true,
        muted: false,
        stop: () => {
          track.readyState = 'ended';
        },
      };
      return { track, stream: { getTracks: () => [track], getAudioTracks: () => [track] } };
    };

    const prevMediaRecorder = (globalThis as Record<string, unknown>).MediaRecorder;
    const prevNavigator = globalThis.navigator;
    const prevRaf = (globalThis as Record<string, unknown>).requestAnimationFrame;
    const prevCancelRaf = (globalThis as Record<string, unknown>).cancelAnimationFrame;

    let currentMic = makeMic();
    let lastRecorder: { onerror: (() => void) | null } | null = null;
    let shouldThrowOnStart = true;

    class MockMediaRecorder {
      static isTypeSupported = () => true;
      state = 'inactive';
      mimeType = 'audio/webm';
      ondataavailable: unknown = null;
      onstop: unknown = null;
      onerror: (() => void) | null = null;
      constructor() {
        lastRecorder = this;
      }
      start() {
        if (shouldThrowOnStart) {
          const err = new Error('Unsupported track codec');
          err.name = 'NotSupportedError';
          throw err;
        }
        this.state = 'recording';
      }
      stop() {
        this.state = 'inactive';
      }
    }

    (globalThis as Record<string, unknown>).MediaRecorder = MockMediaRecorder;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        mediaDevices: { getUserMedia: async () => currentMic.stream },
      },
    });
    (globalThis as Record<string, unknown>).requestAnimationFrame = () => 1;
    (globalThis as Record<string, unknown>).cancelAnimationFrame = () => {};

    try {
      let appliedGain = -1;
      const ctrl = createChatAudioController({
        state: state as never,
        els: {
          composerBar,
          audioRecordBar,
          audioRecTimer,
          audioRecWave,
          chatMessages: makeFakeEl(),
        } as never,
        audio: {
          ensureContext: () => {},
          resumeIfNeeded: async () => {},
          registerLocalTrackIds: () => () => {},
          createAnalyserTap: () => null,
          ctx: null,
        } as never,
        toast: (msg: string) => toasts.push(msg),
        isDestroyed: () => false,
        syncVoiceSidetone: vi.fn(),
        stopMicTestSafe: vi.fn(),
        applySinkIdToElement: async () => true,
        sendChatMessage: async () => {},
      });

      // 1) start() throws -> cleaned up without uncaught rejection
      await expect(ctrl.startAudioRecording()).resolves.toBeUndefined();
      expect(state.recording.active).toBe(false);
      expect(composerBar.classList.contains('hidden')).toBe(false);
      expect(audioRecordBar.classList.contains('hidden')).toBe(true);
      expect(state.recording.timer).toBeNull();
      expect(currentMic.track.readyState).toBe('ended');
      expect(toasts.some((t) => /iniciar gravação/i.test(t))).toBe(true);

      // 2) onerror mid-recording without onstop -> cleaned up cleanly
      shouldThrowOnStart = false;
      currentMic = makeMic();
      await ctrl.startAudioRecording();
      expect(state.recording.active).toBe(true);
      expect(lastRecorder?.onerror).toBeTypeOf('function');
      lastRecorder?.onerror?.();
      expect(state.recording.active).toBe(false);
      expect(composerBar.classList.contains('hidden')).toBe(false);
      expect(audioRecordBar.classList.contains('hidden')).toBe(true);
      expect(state.recording.timer).toBeNull();
      expect(currentMic.track.readyState).toBe('ended');

      // 3) BUG-R2-16: outputVolume === 0 gives exact gain 0 (no 0.05 floor)
      state.activeAudioPlayer = {
        msgId: 'msg-1',
        mode: 'webaudio',
        audio: null,
        handle: {
          setGain: (g: number) => {
            appliedGain = g;
          },
        } as never,
        duration: 5,
        playToken: 1,
      };
      ctrl.syncActiveAudioPlayerGain();
      expect(appliedGain).toBe(0);

      state.audioSettings.outputVolume = Number.NaN;
      ctrl.syncActiveAudioPlayerGain();
      expect(appliedGain).toBe(1);
    } finally {
      (globalThis as Record<string, unknown>).MediaRecorder = prevMediaRecorder;
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNavigator });
      (globalThis as Record<string, unknown>).requestAnimationFrame = prevRaf;
      (globalThis as Record<string, unknown>).cancelAnimationFrame = prevCancelRaf;
    }
  });

  it('BUG-R2-12: LocalIdbV2Store clears memMessages on successful putMessage (direct & quota-retry) so deleted messages never resurrect', async () => {
    const dbMap = new Map<string, ChatMessage>();
    let quotaFailuresRemaining = 1;

    const fakeDb = {
      transaction: (_store: string, _mode: string) => {
        const tx: {
          oncomplete: (() => void) | null;
          onerror: (() => void) | null;
          onabort: (() => void) | null;
          error: Error | null;
          objectStore: () => Record<string, unknown>;
        } = {
          oncomplete: null,
          onerror: null,
          onabort: null,
          error: null,
          objectStore: () => ({
            get: (id: string) => {
              const req: { onsuccess: (() => void) | null; onerror: unknown; result: unknown } = {
                onsuccess: null,
                onerror: null,
                result: undefined,
              };
              queueMicrotask(() => {
                req.result = dbMap.get(id);
                req.onsuccess?.();
              });
              return req;
            },
            put: (m: ChatMessage) => {
              if (quotaFailuresRemaining > 0) {
                quotaFailuresRemaining -= 1;
                const err = new Error('QuotaExceededError');
                err.name = 'QuotaExceededError';
                tx.error = err;
                queueMicrotask(() => tx.onerror?.());
                return;
              }
              dbMap.set(m.id, { ...m });
              queueMicrotask(() => tx.oncomplete?.());
            },
            openCursor: () => {
              const req: { onsuccess: (() => void) | null; onerror: unknown; result: unknown } = {
                onsuccess: null,
                onerror: null,
                result: null,
              };
              const rows = Array.from(dbMap.values());
              let idx = 0;
              const step = () => {
                if (idx < rows.length) {
                  const value = rows[idx++];
                  req.result = {
                    value,
                    delete: () => {
                      dbMap.delete(value!.id);
                    },
                    continue: () => queueMicrotask(step),
                  };
                  req.onsuccess?.();
                } else {
                  req.result = null;
                  req.onsuccess?.();
                  queueMicrotask(() => tx.oncomplete?.());
                }
              };
              queueMicrotask(step);
              return req;
            },
            index: (indexName: string) => ({
              openCursor: () => {
                const req: { onsuccess: (() => void) | null; onerror: unknown; result: unknown } = {
                  onsuccess: null,
                  onerror: null,
                  result: null,
                };
                const rows = Array.from(dbMap.values());
                if (indexName === 'by_ts') rows.sort((a, b) => a.ts - b.ts);
                let idx = 0;
                const step = () => {
                  if (idx < rows.length) {
                    const value = rows[idx++];
                    req.result = {
                      value,
                      delete: () => {
                        dbMap.delete(value!.id);
                      },
                      continue: () => queueMicrotask(step),
                    };
                    req.onsuccess?.();
                  } else {
                    req.result = null;
                    req.onsuccess?.();
                    queueMicrotask(() => tx.oncomplete?.());
                  }
                };
                queueMicrotask(step);
                return req;
              },
            }),
          }),
        };
        return tx;
      },
      close: () => {},
    };

    const store = new LocalIdbV2Store();
    (store as unknown as { db: unknown }).db = fakeDb;

    const msg: ChatMessage = {
      id: 'msg-del-1',
      communityId: 'comm-1',
      channelId: 'geral',
      peerId: 'peer-alice',
      toPeerId: null,
      name: 'Alice',
      color: '#5865f2',
      avatar: null,
      text: 'Segredo deletado',
      image: null,
      audio: null,
      file: null,
      replyTo: null,
      reactions: {},
      ts: 1700000001000,
      deleted: false,
    };

    // 1. Quota fail -> goes to memMessages
    await store.putMessage(msg);
    // 2. Direct success on delete -> removes stale memMessages entry
    await store.putMessage({ ...msg, text: '', deleted: true, updatedAt: 1700000002000 });

    const prevKeyRange = (globalThis as Record<string, unknown>).IDBKeyRange;
    (globalThis as Record<string, unknown>).IDBKeyRange = undefined;
    try {
      const queried = await store.queryMessages({
        communityId: 'comm-1',
        channelId: 'geral',
        dmPeerId: null,
        localPeerId: 'peer-alice',
        beforeTs: null,
        limit: 50,
      });
      expect(queried).toHaveLength(1);
      expect(queried[0]?.deleted).toBe(true);
      expect(queried[0]?.text).toBe('');
      expect((await store.getMessage('msg-del-1'))?.deleted).toBe(true);

      // 3. Quota-retry path: seed an old message in DB so eviction succeeds, then quota-fail + retry-succeed
      dbMap.set('old-evictable', { ...msg, id: 'old-evictable', ts: 1600000000000 });
      (store as unknown as { memMessages: Map<string, ChatMessage> }).memMessages.set(
        'msg-retry-1',
        { ...msg, id: 'msg-retry-1', text: 'stale-ram', deleted: false }
      );
      quotaFailuresRemaining = 1;
      await store.putMessage({ ...msg, id: 'msg-retry-1', text: '', deleted: true, ts: 1700000003000 });
      expect(dbMap.has('old-evictable')).toBe(false);
      expect((await store.getMessage('msg-retry-1'))?.deleted).toBe(true);
      expect(
        (store as unknown as { memMessages: Map<string, ChatMessage> }).memMessages.has('msg-retry-1')
      ).toBe(false);
    } finally {
      (globalThis as Record<string, unknown>).IDBKeyRange = prevKeyRange;
    }
  });

  it('BUG-R2-13: MQTT overflow closes/reconnects EncryptedBrokerBus socket and probeRendezvousRoom rejects SUBACK 0x80 / bad varint / overflow', async () => {
    // Part A: EncryptedBrokerBus overflow tears down socket & schedules reconnect
    const mesh = new RoomRendezvousMesh({
      localPeerId: 'peer-alice',
      communityId: 'comm-1',
      password: 'secret-password',
      getLocalProfile: () => ({
        name: 'Alice',
        color: '#5865f2',
        avatar: null,
        muted: false,
        deafened: false,
        voiceChannel: null,
        screenSharing: false,
        cameraOn: false,
        micAvailable: false,
      }),
      onSignal: () => {},
    });

    let wsClosed = false;
    const fakeWs = {
      readyState: 1,
      send: () => {},
      close: () => {
        wsClosed = true;
      },
    };
    const fakeConn = {
      url: 'wss://fake-broker.invalid/mqtt',
      ws: fakeWs as unknown,
      rxBuf: new Uint8Array([0x30, 0xff, 0xff, 0x05]),
      lastRxAt: 0,
      subscribed: true,
      ready: true,
      attempts: 0,
      reconnectTimer: null as ReturnType<typeof setTimeout> | null,
      pingTimer: null,
      connectTimer: null,
      connectedAt: Date.now(),
      connectStartedAt: Date.now(),
      pendingPingAt: 0,
    };

    const bus = (mesh as unknown as {
      bus: { handleBrokerBytes: (conn: typeof fakeConn, incoming: Uint8Array) => void };
    }).bus;
    bus.handleBrokerBytes(fakeConn, new Uint8Array(400_000).fill(0x41));
    expect(fakeConn.rxBuf.length).toBe(0);
    expect(wsClosed).toBe(true);
    expect(fakeConn.ws).toBeNull();
    expect(fakeConn.reconnectTimer).not.toBeNull();
    if (fakeConn.reconnectTimer) clearTimeout(fakeConn.reconnectTimer);
    mesh.destroy();

    // Part B: probeRendezvousRoom SUBACK 0x80 vs 0x00 & overflow/bad varint
    const prevWS = globalThis.WebSocket;
    try {
      const runProbeScenario = async (mode: 'suback-80' | 'suback-00' | 'bad-varint' | 'overflow') => {
        let sentPackets = 0;
        let closed = false;

        class FakeMqttWS {
          static OPEN = 1;
          readyState = 1;
          binaryType = 'arraybuffer';
          onopen: (() => void) | null = null;
          onmessage: ((ev: { data: ArrayBuffer }) => void) | null = null;
          onerror: (() => void) | null = null;
          onclose: (() => void) | null = null;
          constructor() {
            queueMicrotask(() => this.onopen?.());
          }
          send(data: Uint8Array) {
            sentPackets += 1;
            const pktType = data[0]! >> 4;
            if (pktType === 1) {
              if (mode === 'bad-varint') {
                const bad = new Uint8Array([0x30, 0x80, 0x80, 0x80, 0x80, 0x01]);
                queueMicrotask(() => this.onmessage?.({ data: bad.buffer }));
              } else if (mode === 'overflow') {
                const huge = new Uint8Array(400_000).fill(0x41);
                queueMicrotask(() => this.onmessage?.({ data: huge.buffer }));
              } else {
                const connack = new Uint8Array([0x20, 0x02, 0x00, 0x00]);
                queueMicrotask(() => this.onmessage?.({ data: connack.buffer }));
              }
            } else if (pktType === 8) {
              const code = mode === 'suback-80' ? 0x80 : 0x00;
              const suback = new Uint8Array([0x90, 0x03, 0x00, 0x01, code]);
              queueMicrotask(() => this.onmessage?.({ data: suback.buffer }));
            }
          }
          close() {
            closed = true;
            this.readyState = 3;
          }
        }
        (globalThis as Record<string, unknown>).WebSocket = FakeMqttWS;
        await probeRendezvousRoom('secret-room', 'peer-alice', {
          timeoutMs: 120,
          brokers: ['wss://fake-broker.invalid/mqtt'],
        });
        return { sentPackets, closed };
      };

      const r80 = await runProbeScenario('suback-80');
      expect(r80.sentPackets).toBe(2); // CONNECT + SUBSCRIBE only, ZERO PUBLISH
      expect(r80.closed).toBe(true);

      const r00 = await runProbeScenario('suback-00');
      expect(r00.sentPackets).toBeGreaterThanOrEqual(3); // CONNECT + SUBSCRIBE + PUBLISH(probe)

      const rBadVar = await runProbeScenario('bad-varint');
      expect(rBadVar.sentPackets).toBe(1);
      expect(rBadVar.closed).toBe(true);

      const rOverflow = await runProbeScenario('overflow');
      expect(rOverflow.sentPackets).toBe(1);
      expect(rOverflow.closed).toBe(true);
    } finally {
      (globalThis as Record<string, unknown>).WebSocket = prevWS;
    }
  });

  it('BUG-R2-15: formatMessageText keeps clean hrefs for quoted/bracketed URLs, preserves &amp; query strings, and blocks quote XSS', () => {
    expect(formatMessageText('Veja "https://example.com"')).toBe(
      'Veja &quot;<a class="msg-link" href="https://example.com" target="_blank" rel="noopener noreferrer">https://example.com</a>&quot;'
    );
    expect(formatMessageText('Link: <https://example.com>')).toBe(
      'Link: &lt;<a class="msg-link" href="https://example.com" target="_blank" rel="noopener noreferrer">https://example.com</a>&gt;'
    );
    expect(formatMessageText("Url: 'https://example.com'")).toBe(
      'Url: &#39;<a class="msg-link" href="https://example.com" target="_blank" rel="noopener noreferrer">https://example.com</a>&#39;'
    );
    expect(formatMessageText('("https://example.com".)')).toBe(
      '(&quot;<a class="msg-link" href="https://example.com" target="_blank" rel="noopener noreferrer">https://example.com</a>&quot;.)'
    );
    expect(formatMessageText('https://a.com/?a=1&b=2')).toBe(
      '<a class="msg-link" href="https://a.com/?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">https://a.com/?a=1&amp;b=2</a>'
    );
    const xss = formatMessageText('https://a.com/"onclick="alert(1)');
    expect(xss).toContain('href="https://a.com/"');
    expect(xss).not.toContain('href="https://a.com/&quot;');
  });

  it('BUG-R2-16: room password minimum length is consistently 3 chars across protocol, UI controller, and session storage', async () => {
    await expect(derivePasswordRoom('ab')).rejects.toThrow(
      'A senha da sala deve ter pelo menos 3 caracteres.'
    );
    await expect(derivePasswordRoom('abc')).resolves.toBeDefined();

    const appCtrlSrc = fs.readFileSync(path.join(REPO_ROOT, 'packages/ui/src/app-controller.ts'), 'utf8');
    expect(appCtrlSrc).toContain('if (password.length < 3)');
    expect(appCtrlSrc).not.toContain('if (password.length < 2)');

    const prevSessionStorage = (globalThis as Record<string, unknown>).sessionStorage;
    const store = new Map<string, string>();
    (globalThis as Record<string, unknown>).sessionStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    };
    try {
      const base = {
        role: 'owner',
        roomSessionId: '0123456789abcdef',
        roomSessionKeyHex: 'a'.repeat(64),
        ownerPeerId: 'peer-owner',
        ownerPublicKeyHex: 'b'.repeat(64),
        admissionGrant: { roomSessionId: '0123456789abcdef' },
      };
      store.set('ridisc_session_room', JSON.stringify({ ...base, password: 'ab' }));
      expect(loadSessionRoom()).toBeNull();
      store.set('ridisc_session_room', JSON.stringify({ ...base, password: 'abc' }));
      expect(loadSessionRoom()?.password).toBe('abc');
    } finally {
      (globalThis as Record<string, unknown>).sessionStorage = prevSessionStorage;
    }
  });
});
