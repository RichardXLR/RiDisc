import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BuiltinSoundPackStore,
  FileTransferManager,
  type RTCMesh,
} from '../packages/core/src/index.js';
import {
  matchesMessageSearch,
  messageSearchTokens,
  type ChatMessage,
} from '../packages/protocol/src/index.js';
import { LocalIdbV2Store } from '../packages/platform/src/web-idb.js';
import {
  ChatMessageListPatcher,
  MembersListPatcher,
  type ChatRowRenderInput,
  type RenderMembersListOptions,
} from '../packages/ui/src/controllers/chat-renderers.js';
import {
  VoiceStageGridPatcher,
  type RenderVoiceStageGridOptions,
} from '../packages/ui/src/controllers/voice-stage-renderers.js';

// Mock lazy-loaded controller modules to verify proxy queuing, idle-packet gating & roomEpoch safety
const wpMockCtrl = {
  isActive: vi.fn(() => false),
  isOpen: vi.fn(() => false),
  isVideoController: vi.fn(() => false),
  getLaunchedByPeerId: vi.fn(() => null),
  setPanelOpen: vi.fn(),
  togglePanel: vi.fn(),
  syncLocalAudioSettings: vi.fn(),
  syncLiveStreamToRtc: vi.fn(),
  handleP2PMessage: vi.fn(() => true),
  handleRemoteLiveStream: vi.fn(),
  handleStreamRequestedByPeer: vi.fn(),
  handleFileTransferUpdate: vi.fn(() => false),
  handleFilePreviewReady: vi.fn(() => false),
  handlePeerConnected: vi.fn(),
  handlePeerDisconnected: vi.fn(),
  handleOwnerChanged: vi.fn(),
  refreshPermissionsUi: vi.fn(),
  resetRoom: vi.fn(),
  destroy: vi.fn(),
};
const createWpMock = vi.fn(() => wpMockCtrl);

const wbMockCtrl = {
  isOpen: vi.fn(() => false),
  setPanelOpen: vi.fn(),
  togglePanel: vi.fn(),
  handleP2PMessage: vi.fn(() => true),
  handlePeerConnected: vi.fn(),
  handlePeerDisconnected: vi.fn(),
  resetRoom: vi.fn(),
  destroy: vi.fn(),
};
const createWbMock = vi.fn(() => wbMockCtrl);

const sbMockCtrl = {
  togglePanel: vi.fn(),
  setPanelOpen: vi.fn(),
  isPanelOpen: vi.fn(() => false),
  isEditorOpen: vi.fn(() => false),
  isListeningHotkey: vi.fn(() => false),
  closeEditor: vi.fn(),
  isBuiltinSoundHash: vi.fn(() => false),
  stopAllPlaybacks: vi.fn(),
  stopLocalBroadcastOnMute: vi.fn(),
  stopPeerPlaybacks: vi.fn(),
  syncActivePlaybackGains: vi.fn(),
  handleP2PMessage: vi.fn(() => true),
  handlePeerDisconnected: vi.fn(),
  handleRoomReset: vi.fn(),
  handleRoomSoundboardChanged: vi.fn(),
  refreshPermissionsUi: vi.fn(),
  handleKeydown: vi.fn(() => false),
  getRegisteredHotkeys: vi.fn(() => []),
  triggerHotkey: vi.fn(() => true),
  ensureInitialized: vi.fn(async () => {}),
  destroy: vi.fn(),
};
const createSbMock = vi.fn(() => sbMockCtrl);

vi.mock('../packages/ui/src/controllers/watch-party-controller.js', () => ({
  createWatchPartyController: createWpMock,
}));
vi.mock('../packages/ui/src/controllers/whiteboard-controller.js', () => ({
  createWhiteboardController: createWbMock,
}));
vi.mock('../packages/ui/src/controllers/soundboard-controller.js', () => ({
  createSoundboardController: createSbMock,
}));

const {
  createLazySoundboardController,
  createLazyWatchPartyController,
  createLazyWhiteboardController,
} = await import('../packages/ui/src/controllers/collab-lazy-proxies.js');

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

// -----------------------------------------------------------------------------
// Minimal faithful DOM shim for testing real DOM patchers in Vitest Node env
// -----------------------------------------------------------------------------

class FakeClassList {
  private set = new Set<string>();
  constructor(initial = '') {
    this.setFromString(initial);
  }
  setFromString(str: string): void {
    this.set = new Set(str.split(/\s+/).filter(Boolean));
  }
  add(...names: string[]): void {
    for (const n of names) if (n) this.set.add(n);
  }
  remove(...names: string[]): void {
    for (const n of names) this.set.delete(n);
  }
  contains(name: string): boolean {
    return this.set.has(name);
  }
  toString(): string {
    return Array.from(this.set).join(' ');
  }
}

class FakeElement {
  tagName: string;
  parentNode: FakeElement | null = null;
  children: FakeElement[] = [];
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  classList: FakeClassList;
  styleProps: Record<string, string> = {};
  style = {
    setProperty: (k: string, v: string) => {
      this.styleProps[k] = v;
    },
  };
  value = '';
  paused = false;
  playCalls = 0;
  pauseOnReinsert = false;
  private _text = '';
  private _rawHtml = '';
  ownerDocument: FakeDocument;

  constructor(tag: string, doc: FakeDocument, attrs: Record<string, string> = {}) {
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
    this.attrs = { ...attrs };
    this.classList = new FakeClassList(attrs.class ?? '');
    for (const [k, v] of Object.entries(attrs)) {
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
        this.dataset[camel] = v;
      }
      if (k === 'value') this.value = v;
    }
  }

  get className(): string {
    return this.classList.toString();
  }
  set className(val: string) {
    this.attrs.class = val;
    this.classList.setFromString(val);
  }

  get childElementCount(): number {
    return this.children.length;
  }

  get firstElementChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  get nextElementSibling(): FakeElement | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx >= 0 ? (this.parentNode.children[idx + 1] ?? null) : null;
  }

  get textContent(): string {
    if (this.children.length === 0) return this._text;
    return this._text + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    this._text = v;
    this.children = [];
  }

  get innerHTML(): string {
    return this._rawHtml;
  }
  set innerHTML(html: string) {
    this._rawHtml = html;
    this.children = parseSimpleHtml(html, this.ownerDocument);
    for (const c of this.children) c.parentNode = this;
  }

  play(): Promise<void> {
    this.playCalls += 1;
    this.paused = false;
    return Promise.resolve();
  }

  appendChild(node: FakeElement | FakeFragment): FakeElement | FakeFragment {
    if (node instanceof FakeFragment) {
      for (const c of node.children.slice()) {
        this.appendChild(c);
      }
      node.children = [];
      return node;
    }
    if (node.parentNode) node.remove();
    node.parentNode = this;
    this.children.push(node);
    return node;
  }

  insertBefore(node: FakeElement | FakeFragment, ref: FakeElement | null): FakeElement | FakeFragment {
    if (node instanceof FakeFragment) {
      for (const c of node.children.slice()) {
        this.insertBefore(c, ref);
      }
      node.children = [];
      return node;
    }
    if (node.parentNode) node.remove();
    node.parentNode = this;
    if (!ref) {
      this.children.push(node);
      return node;
    }
    const idx = this.children.indexOf(ref);
    if (idx === -1) this.children.push(node);
    else this.children.splice(idx, 0, node);
    return node;
  }

  replaceWith(next: FakeElement): void {
    const parent = this.parentNode;
    if (!parent) return;
    if (next.parentNode) {
      if (next.pauseOnReinsert) next.paused = true;
      next.remove();
    }
    const idx = parent.children.indexOf(this);
    if (idx !== -1) {
      next.parentNode = parent;
      parent.children[idx] = next;
      this.parentNode = null;
    }
  }

  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx !== -1) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }

  replaceChildren(...nodes: FakeElement[]): void {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    for (const n of nodes) this.appendChild(n);
  }

  matchesSelector(sel: string): boolean {
    const s = sel.trim();
    const tagAttr = /^([a-z]+)\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i.exec(s);
    if (tagAttr) {
      const [, tag, attr, val] = tagAttr;
      if (this.tagName !== tag!.toUpperCase()) return false;
      if (!(attr! in this.attrs)) return false;
      return val === undefined ? true : this.attrs[attr!] === val;
    }
    const attrOnly = /^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i.exec(s);
    if (attrOnly) {
      const [, attr, val] = attrOnly;
      if (!(attr! in this.attrs)) return false;
      return val === undefined ? true : this.attrs[attr!] === val;
    }
    if (s.startsWith('.')) {
      return this.classList.contains(s.slice(1));
    }
    return this.tagName === s.toUpperCase();
  }

  querySelectorAll(sel: string): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (el: FakeElement) => {
      for (const c of el.children) {
        if (c.matchesSelector(sel)) out.push(c);
        visit(c);
      }
    };
    visit(this);
    return out;
  }

  querySelector(sel: string): FakeElement | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
}

class FakeFragment {
  children: FakeElement[] = [];
  get firstElementChild(): FakeElement | null {
    return this.children[0] ?? null;
  }
  appendChild(node: FakeElement | FakeFragment): FakeElement | FakeFragment {
    if (node instanceof FakeFragment) {
      for (const c of node.children.slice()) {
        c.parentNode = null;
        this.children.push(c);
      }
      node.children = [];
      return node;
    }
    if (node.parentNode) node.remove();
    this.children.push(node);
    return node;
  }
  replaceChildren(...nodes: FakeElement[]): void {
    this.children = [...nodes];
  }
}

class FakeTemplate {
  content = new FakeFragment();
  constructor(private readonly doc: FakeDocument) {}
  set innerHTML(html: string) {
    this.content = new FakeFragment();
    this.content.children = parseSimpleHtml(html, this.doc);
  }
}

class FakeDocument {
  activeElement: FakeElement | null = null;
  createDocumentFragment(): FakeFragment {
    return new FakeFragment();
  }
  createElement(tag: string): FakeElement | FakeTemplate {
    if (tag.toLowerCase() === 'template') return new FakeTemplate(this);
    return new FakeElement(tag, this);
  }
}

const VOID_TAGS = new Set(['input', 'img', 'br', 'hr', 'meta', 'link', 'path', 'line', 'rect', 'circle', 'polyline', 'polygon']);

function parseSimpleHtml(html: string, doc: FakeDocument): FakeElement[] {
  const roots: FakeElement[] = [];
  const stack: FakeElement[] = [];
  const tokenRe = /<\/([a-z0-9-]+)\s*>|<([a-z0-9-]+)([^>]*?)\s*(\/?)>|([^<]+)/gi;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(html)) !== null) {
    const [, closeTag, openTag, rawAttrs, selfClose, text] = match;
    if (closeTag) {
      const upper = closeTag.toUpperCase();
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i]!.tagName === upper) {
          stack.length = i;
          break;
        }
      }
    } else if (openTag) {
      const attrs: Record<string, string> = {};
      if (rawAttrs) {
        const attrRe = /([a-z0-9:-]+)(?:\s*=\s*"([^"]*)")?/gi;
        let am: RegExpExecArray | null;
        while ((am = attrRe.exec(rawAttrs)) !== null) {
          attrs[am[1]!] = am[2] ?? '';
        }
      }
      const el = new FakeElement(openTag, doc, attrs);
      if (stack.length > 0) {
        const parent = stack[stack.length - 1]!;
        el.parentNode = parent;
        parent.children.push(el);
      } else {
        roots.push(el);
      }
      if (!selfClose && !VOID_TAGS.has(openTag.toLowerCase())) {
        stack.push(el);
      }
    } else if (text && stack.length > 0) {
      const trimmed = text.replace(/\s+/g, ' ');
      if (trimmed.trim().length > 0) {
        const top = stack[stack.length - 1]!;
        top.textContent = (top.textContent + trimmed).trim();
      }
    }
  }
  return roots;
}

// -----------------------------------------------------------------------------
// 1. VETO #1: FileTransferManager byte-for-byte integrity across 2 MiB boundary
// -----------------------------------------------------------------------------

describe('VETO #1: FileTransferManager ping-pong staging integrity under async slow disk writes', () => {
  async function runFsTransferIntegrityTest(size: number, diskDelayMs: number) {
    const original = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) {
      original[i] = ((i * 37) ^ (i >>> 8) ^ (i >>> 16) ^ 0x5a) & 0xff;
    }
    const file = new File([original], `integrity-${size}.bin`, { type: 'application/octet-stream' });

    const writtenChunks: Uint8Array[] = [];
    let senderMgr!: FileTransferManager;
    let receiverMgr!: FileTransferManager;
    let resolveDone!: (status: string) => void;
    const donePromise = new Promise<string>((r) => {
      resolveDone = r;
    });

    const binaryDc = {
      readyState: 'open',
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      send(pkt: ArrayBuffer) {
        // Real RTCDataChannel synchronously copies the sender's buffer
        receiverMgr.handleBinaryChunk('peer_sender', pkt.slice(0));
      },
      addEventListener() {},
      removeEventListener() {},
    };

    const senderRtc = {
      peers: new Map([['peer_receiver', {}]]),
      ensureFileChannel: async () => binaryDc as unknown as RTCDataChannel,
      sendToPeerById: (_to: string, msg: Record<string, unknown>) => {
        receiverMgr.handleControlMessage('peer_sender', msg);
        return true;
      },
    } as unknown as RTCMesh;

    const receiverRtc = {
      peers: new Map([['peer_sender', {}]]),
      sendToPeerById: (_to: string, msg: Record<string, unknown>) => {
        senderMgr.handleControlMessage('peer_receiver', msg);
        return true;
      },
    } as unknown as RTCMesh;

    vi.stubGlobal('window', {
      showSaveFilePicker: async () => ({
        createWritable: async () => ({
          write: async (chunk: Uint8Array) => {
            if (diskDelayMs > 0) {
              await new Promise((r) => setTimeout(r, diskDelayMs));
            } else {
              await Promise.resolve();
            }
            writtenChunks.push(chunk.slice(0));
          },
          close: async () => {},
          abort: async () => {},
        }),
      }),
    });

    senderMgr = new FileTransferManager({ localPeerId: 'peer_sender', getRtc: () => senderRtc });
    receiverMgr = new FileTransferManager({
      localPeerId: 'peer_receiver',
      getRtc: () => receiverRtc,
      onUpdate: (_f, st) => {
        if (st.status === 'done' || st.status === 'error' || st.status === 'cancelled') {
          resolveDone(st.status);
        }
      },
    });

    const meta = {
      id: `ft_${size}`,
      name: `integrity-${size}.bin`,
      size,
      mime: 'application/octet-stream',
      ownerPeerId: 'peer_sender',
    };
    senderMgr.registerLocalFile(meta.id, file, meta);
    await receiverMgr.startDownload(meta, { mode: 'save', silent: true });
    const status = await donePromise;

    senderMgr.destroy();
    receiverMgr.destroy();

    expect(status).toBe('done');
    const totalWritten = writtenChunks.reduce((sum, c) => sum + c.byteLength, 0);
    expect(totalWritten).toBe(size);

    const reconstructed = new Uint8Array(totalWritten);
    let offset = 0;
    for (const c of writtenChunks) {
      reconstructed.set(c, offset);
      offset += c.byteLength;
    }

    let firstMismatch = -1;
    for (let i = 0; i < size; i += 1) {
      if (reconstructed[i] !== original[i]) {
        firstMismatch = i;
        break;
      }
    }
    expect(firstMismatch).toBe(-1);
  }

  it('preserves 100% byte-for-byte integrity on 2 MiB + 100 B (final chunk crosses WRITE_BATCH_SIZE)', async () => {
    await runFsTransferIntegrityTest(2 * 1024 * 1024 + 100, 3);
  });

  it('preserves 100% byte-for-byte integrity on 4 MiB + 37 B (multi-slot ping-pong & backpressure)', async () => {
    await runFsTransferIntegrityTest(4 * 1024 * 1024 + 37, 2);
  });
});

// -----------------------------------------------------------------------------
// 2. BUG #3: LocalIdbV2Store putMessage serialization & inflight read-your-own-writes
// -----------------------------------------------------------------------------

describe('BUG #3: LocalIdbV2Store serialized batching & inflightMsgBatch read-your-own-writes', () => {
  function makeChatMsg(id: string, text: string, ts: number): ChatMessage {
    return {
      id,
      channelId: 'geral',
      communityId: 'room_1',
      peerId: 'alice',
      toPeerId: null,
      name: 'Alice',
      color: '#5865f2',
      avatar: null,
      text,
      image: null,
      audio: null,
      file: null,
      replyTo: null,
      reactions: {},
      ts,
    };
  }

  it('exposes inflight writes in getMessage/queryMessages and strictly serializes concurrent v1 -> v2 updates', async () => {
    const persisted = new Map<string, ChatMessage>();
    let activeWriteTx = 0;
    let maxConcurrentWriteTx = 0;
    const pendingCommits: Array<() => void> = [];

    const mockDb = {
      objectStoreNames: { contains: () => true },
      close: vi.fn(),
      transaction(stores: string | string[], mode: string) {
        const isMessages = stores === 'messages' || (Array.isArray(stores) && stores.includes('messages'));
        if (mode === 'readwrite') {
          if (!isMessages) {
            const autoTx = {
              error: null as unknown,
              oncomplete: null as null | (() => void),
              onerror: null as null | (() => void),
              onabort: null as null | (() => void),
              objectStore: () => ({ put: () => {}, delete: () => {}, clear: () => {} }),
            };
            queueMicrotask(() => autoTx.oncomplete?.());
            return autoTx;
          }
          activeWriteTx += 1;
          maxConcurrentWriteTx = Math.max(maxConcurrentWriteTx, activeWriteTx);
          const staged: Array<{ id: string; msg: ChatMessage }> = [];
          const tx = {
            error: null as unknown,
            oncomplete: null as null | (() => void),
            onerror: null as null | (() => void),
            onabort: null as null | (() => void),
            objectStore: () => ({
              put: (val: ChatMessage) => {
                staged.push({ id: val.id, msg: { ...val } });
              },
              clear: () => {
                persisted.clear();
              },
            }),
          };
          pendingCommits.push(() => {
            for (const row of staged) persisted.set(row.id, row.msg);
            activeWriteTx -= 1;
            tx.oncomplete?.();
          });
          return tx;
        }
        // readonly transaction reads currently committed persisted map
        return {
          objectStore: (storeName: string) => ({
            get: (id: string) => {
              const req: { result?: unknown; onsuccess?: () => void; onerror?: () => void } = {};
              queueMicrotask(() => {
                req.result = storeName === 'kv' && id === 'migrated_v2' ? true : persisted.get(id);
                req.onsuccess?.();
              });
              return req;
            },
            openCursor: () => {
              const rows = Array.from(persisted.values());
              let idx = 0;
              const req: { result: { value: ChatMessage; continue: () => void } | null; onsuccess?: () => void } = {
                result: null,
              };
              const step = () => {
                if (idx >= rows.length) {
                  req.result = null;
                  req.onsuccess?.();
                  return;
                }
                const value = rows[idx++]!;
                req.result = { value, continue: () => queueMicrotask(step) };
                req.onsuccess?.();
              };
              queueMicrotask(step);
              return req;
            },
            index: () => ({
              openCursor: () => {
                const rows = Array.from(persisted.values());
                let idx = 0;
                const req: { result: { value: ChatMessage; continue: () => void } | null; onsuccess?: () => void } = {
                  result: null,
                };
                const step = () => {
                  if (idx >= rows.length) {
                    req.result = null;
                    req.onsuccess?.();
                    return;
                  }
                  const value = rows[idx++]!;
                  req.result = { value, continue: () => queueMicrotask(step) };
                  req.onsuccess?.();
                };
                queueMicrotask(step);
                return req;
              },
            }),
          }),
        };
      },
    };

    vi.stubGlobal('indexedDB', {
      open: () => {
        const req: { result: unknown; onsuccess?: () => void; onerror?: () => void } = { result: mockDb };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    });

    const store = new LocalIdbV2Store('ridisc_bug3_test');
    await store.open();
    expect(store.isPersistent()).toBe(true);

    // 1. Start v1 write and yield microtask so flush #1 enters runWriteTx (in-flight!)
    const p1 = store.putMessage(makeChatMsg('m1', 'v1-initial', 100));
    await Promise.resolve();
    await Promise.resolve();
    expect(pendingCommits.length).toBe(1);
    expect(persisted.has('m1')).toBe(false); // Not committed to IDB yet

    // 2. Read-your-own-writes MUST see v1 while tx #1 is still in-flight!
    expect((await store.getMessage('m1'))?.text).toBe('v1-initial');
    const queriedDuringInflight = await store.queryMessages({
      channelId: 'geral',
      communityId: 'room_1',
      dmPeerId: null,
      localPeerId: 'alice',
      beforeTs: null,
      limit: 10,
    });
    expect(queriedDuringInflight.map((m) => `${m.id}:${m.text}`)).toEqual(['m1:v1-initial']);

    // 3. Enqueue v2 while tx #1 is STILL in-flight -> MUST NOT start concurrent tx #2!
    const p2 = store.putMessage(makeChatMsg('m1', 'v2-updated', 100));
    await Promise.resolve();
    expect(pendingCommits.length).toBe(1);
    expect(maxConcurrentWriteTx).toBe(1);
    expect((await store.getMessage('m1'))?.text).toBe('v2-updated');

    // 4. Commit tx #1 -> flush loop automatically starts tx #2 for v2
    pendingCommits.shift()!();
    await p1;
    await Promise.resolve();
    await Promise.resolve();
    expect(pendingCommits.length).toBe(1);
    expect(maxConcurrentWriteTx).toBe(1);

    // 5. Commit tx #2 -> final persisted & read state MUST be v2 (never regressed to v1)
    pendingCommits.shift()!();
    await p2;
    expect(persisted.get('m1')?.text).toBe('v2-updated');
    expect((await store.getMessage('m1'))?.text).toBe('v2-updated');
    expect(maxConcurrentWriteTx).toBe(1);

    store.close();
  });
});

// -----------------------------------------------------------------------------
// 3. VETO #2 + Patchers: VoiceStageGridPatcher, ChatMessageListPatcher, MembersListPatcher
// -----------------------------------------------------------------------------

describe('VETO #2 & DOM Patchers: VoiceStageGridPatcher, ChatMessageListPatcher, MembersListPatcher', () => {
  it('VoiceStageGridPatcher clears stale DOM on integrity mismatch, micro-patches 3-tier in-place, and resumes transplanted <video>', () => {
    const doc = new FakeDocument();
    const container = new FakeElement('div', doc);
    const patcher = new VoiceStageGridPatcher();

    const makeOpts = (overrides?: Partial<RenderVoiceStageGridOptions>): RenderVoiceStageGridOptions => ({
      participants: [
        {
          peerId: 'p0',
          name: 'Dono',
          color: '#5865f2',
          avatar: null,
          voiceChannel: 'v1',
          muted: false,
          deafened: false,
          micAvailable: true,
          screenSharing: false,
          cameraOn: false,
          isSelf: true,
        },
        {
          peerId: 'p1',
          name: 'Streamer',
          color: '#22c55e',
          avatar: null,
          voiceChannel: 'v1',
          muted: false,
          deafened: false,
          micAvailable: true,
          screenSharing: true,
          cameraOn: false,
          isSelf: false,
        },
      ],
      isConnectedHere: true,
      micGain: 1.0,
      localScreenActive: false,
      localCameraActive: false,
      localCameraMirrored: true,
      remoteScreenPeerIds: new Set(['p1']),
      remoteCameraPeerIds: new Set(),
      getPeerVolume: () => 1.0,
      isLocalOwner: true,
      ownerPeerId: 'p0',
      ...overrides,
    });

    // Initial render
    const r0 = patcher.patch(container as unknown as HTMLElement, makeOpts());
    expect(r0).toEqual({ mutated: true, structuralChanged: true });
    expect(container.children).toHaveLength(2);

    const liveVideo = container.querySelector('video[data-preview-stream]')!;
    expect(liveVideo).toBeTruthy();
    liveVideo.paused = false;
    liveVideo.pauseOnReinsert = true;

    // 3-tier micro-patch: mute toggle on p1 + micGain tick -> ZERO structural change & ZERO <video> detach!
    const mutedOpts = makeOpts({ micGain: 1.25 });
    mutedOpts.participants[1]!.muted = true;
    const r1 = patcher.patch(container as unknown as HTMLElement, mutedOpts);
    expect(r1).toEqual({ mutated: true, structuralChanged: false });
    expect(container.querySelector('video[data-preview-stream]')).toBe(liveVideo);
    expect(liveVideo.playCalls).toBe(0);

    // Structural card rebuild with same mediaKey (name change) -> transplants live <video> AND resumes play()!
    const renamedOpts = makeOpts({ micGain: 1.25 });
    renamedOpts.participants[1]!.muted = true;
    renamedOpts.participants[1]!.name = 'Streamer Renomeado';
    const r2 = patcher.patch(container as unknown as HTMLElement, renamedOpts);
    expect(r2).toEqual({ mutated: true, structuralChanged: true });
    expect(container.querySelector('video[data-preview-stream]')).toBe(liveVideo);
    expect(liveVideo.playCalls).toBe(1);
    expect(liveVideo.paused).toBe(false);

    // VETO #2 regression: external stale DOM child triggers integrity fallback -> replaceChildren() prevents duplication!
    container.appendChild(new FakeElement('div', doc));
    expect(container.children).toHaveLength(3);
    patcher.patch(container as unknown as HTMLElement, renamedOpts);
    expect(container.children).toHaveLength(2);

    patcher.reset();
  });

  it('ChatMessageListPatcher handles sliding-window shift incrementally without replacing surviving DOM nodes', () => {
    const doc = new FakeDocument();
    const container = new FakeElement('div', doc);
    const patcher = new ChatMessageListPatcher();
    const headerHtml = '<div class="channel-welcome" data-chat-header="1"><h2>#geral</h2></div>';

    const makeRow = (id: number): ChatRowRenderInput => ({
      msg: {
        id: `m_${id}`,
        channelId: 'geral',
        communityId: 'r1',
        peerId: `p_${id % 2}`,
        toPeerId: null,
        name: `User ${id % 2}`,
        color: '#5865f2',
        avatar: null,
        text: `Mensagem ${id}`,
        image: null,
        audio: null,
        file: null,
        replyTo: null,
        reactions: {},
        ts: 1_735_000_000_000 + id * 1000,
      },
      grouped: false,
      localPeerId: 'p_0',
      author: { name: `User ${id % 2}`, color: '#5865f2', avatar: null },
      safeImage: null,
      isValidAudio: false,
      audioPlayback: { isThis: false, isPlaying: false, duration: 0, currentTime: 0, speed: 1 },
      fileTransferState: null,
      hasLocalFile: false,
      filePreviewUrl: null,
    });

    const initialRows = [1, 2, 3, 4, 5].map(makeRow);
    expect(patcher.patch(container as unknown as HTMLElement, 'geral', headerHtml, initialRows)).toBe(true);
    expect(container.children).toHaveLength(6); // 1 header + 5 rows
    const row3Node = container.children[3]!;

    // Sliding window shift: drop m_1 from head, append m_6 at tail -> m_3 DOM node MUST survive intact!
    const shiftedRows = [2, 3, 4, 5, 6].map(makeRow);
    expect(patcher.patch(container as unknown as HTMLElement, 'geral', headerHtml, shiftedRows)).toBe(true);
    expect(container.children).toHaveLength(6);
    expect(container.children[2]).toBe(row3Node);

    // Zero-op identical patch returns false
    expect(patcher.patch(container as unknown as HTMLElement, 'geral', headerHtml, shiftedRows)).toBe(false);
    patcher.reset();
    expect(patcher.getCacheSize()).toBe(0);
  });

  it('MembersListPatcher updates RTT subtitle in O(1) without rebuilding member rows or avatars', () => {
    const doc = new FakeDocument();
    const container = new FakeElement('div', doc);
    const patcher = new MembersListPatcher();
    const pings = new Map([['p1', { state: 'connected', rttMs: 22 }]]);

    const opts: RenderMembersListOptions = {
      participants: [
        {
          peerId: 'p0',
          name: 'Eu',
          color: '#5865f2',
          avatar: null,
          voiceChannel: null,
          muted: false,
          deafened: false,
          micAvailable: true,
          screenSharing: false,
          cameraOn: false,
          isSelf: true,
        },
        {
          peerId: 'p1',
          name: 'Amigo',
          color: '#22c55e',
          avatar: null,
          voiceChannel: null,
          muted: false,
          deafened: false,
          micAvailable: true,
          screenSharing: false,
          cameraOn: false,
          isSelf: false,
          connectionType: 'direct',
        },
      ],
      voiceChannels: [],
      localPeerId: 'p0',
      localScreenActive: false,
      localCameraActive: false,
      remoteScreenPeerIds: new Set(),
      remoteCameraPeerIds: new Set(),
      peerPings: pings,
      unreadCounts: new Map(),
      selectedMemberPeerId: null,
      privateChatLabel: 'Chat Privado',
    };

    expect(patcher.patch(container as unknown as HTMLElement, opts)).toEqual({ rebuilt: true });
    const p1ItemBefore = container.querySelectorAll('[data-member-peer]')[1]!;
    const p1SubBefore = p1ItemBefore.querySelector('[data-member-sub]')!;
    expect(p1SubBefore.textContent).toBe('P2P · 22ms');

    pings.set('p1', { state: 'connected', rttMs: 48 });
    expect(patcher.patch(container as unknown as HTMLElement, opts)).toEqual({ rebuilt: false });
    expect(container.querySelectorAll('[data-member-peer]')[1]).toBe(p1ItemBefore);
    expect(p1SubBefore.textContent).toBe('P2P · 48ms');
    patcher.reset();
  });
});

// -----------------------------------------------------------------------------
// 4. Lazy Collab & Soundboard Proxies: idle packet gating, click detach & roomEpoch
// -----------------------------------------------------------------------------

describe('Lazy Collab & Soundboard Proxies (code-splitting zero-packet-loss contract)', () => {
  function makeButton() {
    const listeners = new Map<string, Set<() => void>>();
    return {
      addEventListener(ev: string, fn: () => void) {
        let s = listeners.get(ev);
        if (!s) {
          s = new Set();
          listeners.set(ev, s);
        }
        s.add(fn);
      },
      removeEventListener(ev: string, fn: () => void) {
        listeners.get(ev)?.delete(fn);
      },
      click() {
        for (const fn of Array.from(listeners.get('click') ?? [])) fn();
      },
      listenerCount(ev: string) {
        return listeners.get(ev)?.size ?? 0;
      },
    };
  }

  it('ignores idle sync-req/stop/req packets without triggering dynamic import()', async () => {
    const btnWp = makeButton();
    const btnWb = makeButton();
    const btnSb = makeButton();
    const baseDeps = {
      state: { joined: true },
      els: { btnVcWatchParty: btnWp, btnVcWhiteboard: btnWb, btnVcSoundboard: btnSb },
      isDestroyed: () => false,
    };

    const wp = createLazyWatchPartyController(baseDeps as never);
    const wb = createLazyWhiteboardController(baseDeps as never);
    const sb = createLazySoundboardController(baseDeps as never);

    expect(wp.handleP2PMessage('peer1', { type: 'watch-party-sync-req' })).toBe(true);
    expect(wb.handleP2PMessage('peer1', { type: 'wb-sync-req' })).toBe(true);
    expect(sb.handleP2PMessage('peer1', { type: 'soundboard-stop' })).toBe(true);
    expect(sb.handleP2PMessage('peer1', { type: 'soundboard-req' })).toBe(true);
    expect(wp.handleP2PMessage('peer1', { type: 'unrelated-msg' })).toBe(false);

    await Promise.resolve();
    await Promise.resolve();
    expect(createWpMock).not.toHaveBeenCalled();
    expect(createWbMock).not.toHaveBeenCalled();
    expect(createSbMock).not.toHaveBeenCalled();

    wp.destroy();
    wb.destroy();
    sb.destroy();
  });

  it('replays active queued P2P packets in FIFO order and drops stale packets across roomEpoch reset', async () => {
    const btnWb = makeButton();
    const deps = {
      state: { joined: true },
      els: { btnVcWhiteboard: btnWb },
      isDestroyed: () => false,
    };

    // Case A: Active packet loads module & replays in order
    const wb1 = createLazyWhiteboardController(deps as never);
    expect(wb1.handleP2PMessage('peer1', { type: 'wb-stroke', seq: 1 })).toBe(true);
    expect(wb1.handleP2PMessage('peer1', { type: 'wb-stroke', seq: 2 })).toBe(true);
    await vi.waitFor(() => expect(createWbMock).toHaveBeenCalledTimes(1));
    expect(wbMockCtrl.handleP2PMessage).toHaveBeenNthCalledWith(1, 'peer1', { type: 'wb-stroke', seq: 1 });
    expect(wbMockCtrl.handleP2PMessage).toHaveBeenNthCalledWith(2, 'peer1', { type: 'wb-stroke', seq: 2 });
    wb1.destroy();

    // Case B: resetRoom() increments roomEpoch BEFORE module resolves -> old room packets dropped!
    vi.clearAllMocks();
    const btnWp = makeButton();
    const wp = createLazyWatchPartyController({
      state: { joined: true },
      els: { btnVcWatchParty: btnWp },
      isDestroyed: () => false,
    } as never);
    wp.handleP2PMessage('peer_old', { type: 'watch-party-sync', room: 'old' });
    wp.resetRoom(); // Leave room before chunk resolves
    await vi.waitFor(() => expect(createWpMock).toHaveBeenCalledTimes(1));
    expect(wpMockCtrl.handleP2PMessage).not.toHaveBeenCalled();
    wp.destroy();

    // Case C: Single dock click detaches preload listener before controller creation & opens panel once
    vi.clearAllMocks();
    const btnSb = makeButton();
    const sb = createLazySoundboardController({
      state: { joined: true },
      els: { btnVcSoundboard: btnSb },
      isDestroyed: () => false,
    } as never);
    expect(btnSb.listenerCount('click')).toBe(1);
    btnSb.click();
    await vi.waitFor(() => expect(createSbMock).toHaveBeenCalledTimes(1));
    expect(btnSb.listenerCount('click')).toBe(0);
    expect(sbMockCtrl.setPanelOpen).toHaveBeenCalledTimes(1);
    expect(sbMockCtrl.setPanelOpen).toHaveBeenCalledWith(true);
    sb.destroy();
  });
});

// -----------------------------------------------------------------------------
// 5. Algorithmic correctness: message-search & soundboard-pack idle trim
// -----------------------------------------------------------------------------

describe('Algorithmic correctness: message-search Latin-1 LUT/Unicode fallback & soundboard-pack trimIdleCaches', () => {
  it('matches diacritics, Unicode non-Latin-1 scripts, and invalidates WeakMap cache on text mutation', () => {
    const msg = { name: 'João', text: 'Reunião de áudio às 19h!' };
    expect(matchesMessageSearch(msg, messageSearchTokens('joao reuniao audio'))).toBe(true);
    expect(matchesMessageSearch(msg, messageSearchTokens('joao video'))).toBe(false);

    // Mutate message in place -> WeakMap entry MUST invalidate instead of returning stale result
    msg.text = 'Vídeo 4K60 publicado agora';
    expect(matchesMessageSearch(msg, messageSearchTokens('joao audio'))).toBe(false);
    expect(matchesMessageSearch(msg, messageSearchTokens('joao video 4k'))).toBe(true);

    // Non-Latin-1 Unicode fallback (Greek + Cyrillic)
    const uniMsg = { name: 'Αλέξανδρος', text: 'Привет мир café' };
    expect(matchesMessageSearch(uniMsg, messageSearchTokens('αλεξ привет cafe'))).toBe(true);
  });

  it('BuiltinSoundPackStore.trimIdleCaches(true) evicts cached pack/clip bytes while preserving index lookup', async () => {
    const ogg = new Uint8Array(64);
    ogg.set([0x4f, 0x67, 0x67, 0x53], 0); // "OggS"
    const hash = '0123456789abcdef0123456789abcdef';
    const manifest = {
      version: 1,
      mime: 'audio/ogg',
      packCount: 1,
      totalClips: 1,
      totalBytes: 64,
      palette: ['#ef233c'],
      items: [['Cavalo Épico', hash, 0, 0, 64, 1500, 0]],
    };
    let packFetches = 0;
    const store = new BuiltinSoundPackStore({
      fetcher: (async (url: string) => {
        if (String(url).endsWith('memes-index.json')) {
          return { ok: true, status: 200, json: async () => manifest };
        }
        packFetches += 1;
        return { ok: true, status: 200, arrayBuffer: async () => ogg.buffer.slice(0) };
      }) as unknown as typeof fetch,
    });

    const items = await store.loadIndex();
    expect(items).toHaveLength(1);
    const bytes1 = await store.loadAudioBytes(items[0]!);
    expect(bytes1?.byteLength).toBe(64);
    expect(packFetches).toBe(1);

    // Second read hits cache
    const bytes2 = await store.loadAudioBytes(items[0]!);
    expect(bytes2?.byteLength).toBe(64);
    expect(packFetches).toBe(1);

    // Force idle trim: index & hasHash MUST remain intact, next loadAudioBytes reloads cleanly
    store.trimIdleCaches(true);
    expect(store.hasHash(hash)).toBe(true);
    expect(store.getById('meme_0001')?.name).toBe('Cavalo Épico');
    const bytes3 = await store.loadAudioBytes(items[0]!);
    expect(bytes3?.byteLength).toBe(64);
    expect(packFetches).toBe(2);
  });
});
