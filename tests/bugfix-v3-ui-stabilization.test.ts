import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeSoundHash,
  SoundboardP2PMesh,
  type AudioBufferPlaybackHandle,
  type AudioEngine,
  type FileTransferManager,
  type RTCMesh,
} from '../packages/core/src/index.js';
import {
  DOMAIN_ROOM_AUTH_V1,
  buildRoomWatchPartyCanonical,
  generateEd25519KeyPair,
  signEd25519Bytes,
  utf8Encode,
  type RoomWatchPartyGrant,
  type RoomWatchPartyState,
} from '../packages/protocol/src/index.js';
import type { PlatformBridge } from '../packages/platform/src/index.js';
import {
  MembersListPatcher,
  type RenderMembersListOptions,
} from '../packages/ui/src/controllers/chat-renderers.js';
import {
  createWatchPartyController,
  type WatchPartyControllerDeps,
} from '../packages/ui/src/controllers/watch-party-controller.js';
import {
  createSoundboardController,
  type SoundboardControllerDeps,
} from '../packages/ui/src/controllers/soundboard-controller.js';
import type { ActiveRoomAuthSession, AppElements, AppState } from '../packages/ui/src/controllers/app-dom-state.js';

// -----------------------------------------------------------------------------
// Shared lightweight DOM & crypto test utilities (Vitest Node environment)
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
  toggle(name: string, force?: boolean): boolean {
    if (force === undefined) {
      if (this.set.has(name)) {
        this.set.delete(name);
        return false;
      }
      this.set.add(name);
      return true;
    }
    if (force) this.set.add(name);
    else this.set.delete(name);
    return force;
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
  id = '';
  parentNode: FakeElement | null = null;
  children: FakeElement[] = [];
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  classList: FakeClassList;
  styleProps: Record<string, string> = {};
  style = {
    width: '',
    setProperty: (k: string, v: string) => {
      this.styleProps[k] = v;
    },
    getPropertyValue: (k: string) => this.styleProps[k] ?? '',
  };
  ownerDocument: FakeDocument;
  value = '';
  checked = false;
  disabled = false;
  tabIndex = 0;
  title = '';
  max = '100';
  min = '0';
  muted = false;
  volume = 1;
  paused = true;
  duration = 120;
  currentTime = 0;
  playbackRate = 1;
  readyState = 4;
  videoWidth = 1280;
  videoHeight = 720;
  src = '';
  srcObject: unknown = null;
  scrollTop = 0;
  clientHeight = 400;
  scrollHeight = 400;
  isConnected = true;
  isContentEditable = false;
  files: File[] | null = null;
  contentWindow: { postMessage: ReturnType<typeof vi.fn> } | null = null;
  onloadedmetadata: (() => void) | null = null;
  oncanplay: (() => void) | null = null;
  private _text = '';
  private listeners = new Map<string, Set<(ev: unknown) => void>>();

  constructor(tag: string, doc: FakeDocument, attrs: Record<string, string> = {}) {
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
    this.attrs = { ...attrs };
    if (attrs.id) this.id = attrs.id;
    this.classList = new FakeClassList(attrs.class ?? '');
    for (const [k, v] of Object.entries(attrs)) {
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
        this.dataset[camel] = v;
      }
    }
  }

  get className(): string {
    return this.classList.toString();
  }
  set className(val: string) {
    this.classList.setFromString(val);
  }
  get childElementCount(): number {
    return this.children.length;
  }
  get firstElementChild(): FakeElement | null {
    return this.children[0] ?? null;
  }
  get textContent(): string {
    if (this.children.length === 0) return this._text;
    return this._text + this.children.map((c) => c.textContent).join('');
  }
  set textContent(val: string) {
    this.children = [];
    this._text = val;
  }
  get innerHTML(): string {
    return this.children.map((c) => c.outerHTML).join('') || this._text;
  }
  set innerHTML(html: string) {
    this.children = [];
    this._text = '';
    const parsed = parseSimpleHtml(html, this.ownerDocument);
    for (const ch of parsed) {
      ch.parentNode = this;
      this.children.push(ch);
    }
  }
  get outerHTML(): string {
    const tag = this.tagName.toLowerCase();
    const attrsObj: Record<string, string> = { ...this.attrs };
    const cls = this.classList.toString();
    if (cls) attrsObj.class = cls;
    const attrStr = Object.entries(attrsObj)
      .map(([k, v]) => ` ${k}="${v}"`)
      .join('');
    return `<${tag}${attrStr}>${this.children.length > 0 ? this.children.map((c) => c.outerHTML).join('') : this._text}</${tag}>`;
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchEvent(ev: { type: string; [key: string]: unknown }): boolean {
    const list = Array.from(this.listeners.get(ev.type) ?? []);
    for (const fn of list) {
      fn(ev);
    }
    return true;
  }

  click(): void {
    this.dispatchEvent({ type: 'click', target: this, preventDefault: vi.fn(), stopPropagation: vi.fn() });
  }

  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
    if (name === 'class') this.classList.setFromString(value);
    if (name === 'src') this.src = value;
    if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[camel] = value;
    }
  }

  getAttribute(name: string): string | null {
    if (name === 'src') return this.src || this.attrs.src || null;
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name]! : null;
  }

  hasAttribute(name: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.attrs, name);
  }

  removeAttribute(name: string): void {
    delete this.attrs[name];
    if (name === 'src') this.src = '';
  }

  contains(other: unknown): boolean {
    if (other === this) return true;
    for (const ch of this.children) {
      if (ch.contains(other)) return true;
    }
    return false;
  }

  appendChild(node: FakeElement): FakeElement {
    node.parentNode = this;
    this.children.push(node);
    return node;
  }

  replaceChildren(...nodes: FakeElement[]): void {
    this.children = [];
    for (const n of nodes) {
      n.parentNode = this;
      this.children.push(n);
    }
  }

  replaceChild(next: FakeElement, prev: FakeElement): FakeElement {
    const idx = this.children.indexOf(prev);
    if (idx >= 0) {
      next.parentNode = this;
      this.children[idx] = next;
    }
    return prev;
  }

  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }

  focus(): void {}
  blur(): void {}

  pause = vi.fn(() => {
    this.paused = true;
    this.dispatchEvent({ type: 'pause' });
  });

  play = vi.fn(() => {
    this.paused = false;
    return Promise.resolve();
  });

  load = vi.fn();

  matches(sel: string): boolean {
    if (sel.startsWith('.')) return this.classList.contains(sel.slice(1));
    const attrEq = /^\[([^=\]]+)="([^"]*)"\]$/.exec(sel);
    if (attrEq) return this.attrs[attrEq[1]!] === attrEq[2];
    const attrHas = /^\[([^\]]+)\]$/.exec(sel);
    if (attrHas) return Object.prototype.hasOwnProperty.call(this.attrs, attrHas[1]!);
    return this.tagName === sel.toUpperCase();
  }

  closest(sel: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.matches(sel)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  querySelector(sel: string): FakeElement | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }

  querySelectorAll(sel: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (el: FakeElement) => {
      for (const ch of el.children) {
        if (ch.matches(sel)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
}

class FakeDocument {
  fullscreenElement: unknown = null;
  visibilityState: DocumentVisibilityState = 'visible';
  private listeners = new Map<string, Set<(ev: unknown) => void>>();

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchEvent(ev: { type: string; [key: string]: unknown }): boolean {
    for (const fn of Array.from(this.listeners.get(ev.type) ?? [])) fn(ev);
    return true;
  }
}

class FakeWindow {
  location = { origin: 'https://ridisc.test' };
  crossOriginIsolated = false;
  private listeners = new Map<string, Set<(ev: unknown) => void>>();

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchEvent(ev: { type: string; [key: string]: unknown }): boolean {
    for (const fn of Array.from(this.listeners.get(ev.type) ?? [])) fn(ev);
    return true;
  }
}

function parseSimpleHtml(html: string, doc: FakeDocument): FakeElement[] {
  const roots: FakeElement[] = [];
  const stack: FakeElement[] = [];
  const re = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)>|<([a-zA-Z0-9-]+)((?:\s+[^<>]*?)?)(\/?)>|([^<]+)/g;
  const voidTags = new Set(['img', 'input', 'br', 'hr', 'meta', 'link', 'source', 'line', 'circle', 'rect', 'polygon', 'polyline', 'path']);
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    if (m[1]) {
      if (stack.length > 0) stack.pop();
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      const rawAttrs = m[3] ?? '';
      const selfClosing = m[4] === '/' || voidTags.has(tag);
      const attrs: Record<string, string> = {};
      const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*"([^"]*)")?/g;
      let am: RegExpExecArray | null;
      while ((am = attrRe.exec(rawAttrs)) !== null) {
        attrs[am[1]!] = am[2] ?? '';
      }
      const el = new FakeElement(tag, doc, attrs);
      if (stack.length > 0) {
        const parent = stack[stack.length - 1]!;
        el.parentNode = parent;
        parent.children.push(el);
      } else {
        roots.push(el);
      }
      if (!selfClosing) stack.push(el);
    } else if (m[5]) {
      const txt = m[5];
      if (stack.length > 0 && txt.trim()) {
        const parent = stack[stack.length - 1]!;
        if (parent.children.length === 0) {
          parent.textContent = (parent.textContent || '') + txt;
        }
      }
    }
  }
  return roots;
}

function makeFakeElements(doc: FakeDocument): { els: AppElements; map: Map<string, FakeElement> } {
  const map = new Map<string, FakeElement>();
  const getEl = (key: string): FakeElement => {
    let el = map.get(key);
    if (!el) {
      const tag =
        key === 'wpVideo'
          ? 'video'
          : key === 'wpIframe'
            ? 'iframe'
            : key === 'wpUrlForm'
              ? 'form'
              : key.includes('Input') || key.includes('Seek') || key.includes('Vol') || key.includes('Trim') || key.includes('Search') || key.includes('AsRoom')
                ? 'input'
                : key.includes('Select')
                  ? 'select'
                  : key.startsWith('btn')
                    ? 'button'
                    : 'div';
      el = new FakeElement(tag, doc, { id: key });
      if (key === 'wpIframe') {
        el.contentWindow = { postMessage: vi.fn() };
      }
      map.set(key, el);
    }
    return el;
  };
  const els = new Proxy({} as Record<string, FakeElement>, {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined;
      return getEl(prop);
    },
    set(_target, prop, value: FakeElement) {
      if (typeof prop === 'string') {
        map.set(prop, value);
      }
      return true;
    },
  }) as unknown as AppElements;
  return { els, map };
}

function createFakeLocalStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => {
      store.set(k, String(v));
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => {
      store.clear();
    },
  };
}

async function makeEd25519Actor() {
  const kp = await generateEd25519KeyPair();
  const signRoomAuthPayload = async (canonical: string): Promise<string> =>
    signEd25519Bytes(kp.seedHex, utf8Encode(`${DOMAIN_ROOM_AUTH_V1}${canonical}`));
  return {
    peerId: kp.peerId,
    publicKeyHex: kp.publicKeyHex.toLowerCase(),
    signRoomAuthPayload,
  };
}

function makeDeferred<T = void>() {
  let resolve!: (val: T | PromiseLike<T>) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

async function waitForAsyncCondition(
  predicate: () => boolean,
  maxTicks = 200
): Promise<void> {
  for (let i = 0; i < maxTicks; i += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error('Timed out waiting for async test condition');
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.doUnmock('../packages/ui/src/controllers/watch-party-controller.js');
  vi.doUnmock('../packages/ui/src/controllers/whiteboard-controller.js');
  vi.doUnmock('../packages/ui/src/controllers/notepad-controller.js');
  vi.doUnmock('../packages/ui/src/controllers/soundboard-controller.js');
  vi.resetModules();
});

// =============================================================================
// BUG-009 (S1): Watch Party Ed25519 Delegated Grant Race
// =============================================================================

describe('BUG-009: Watch Party Ed25519 delegated grant race protection', () => {
  function setupWatchPartyOwner(owner: Awaited<ReturnType<typeof makeEd25519Actor>>, peerIds: string[]) {
    const doc = new FakeDocument();
    const win = new FakeWindow();
    const storage = createFakeLocalStorage();
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', win);
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('HTMLElement', FakeElement);

    const { els, map } = makeFakeElements(doc);
    // Attach wpIframe under wpStage so ensureCleanYouTubeIframe has a parentNode
    const stage = map.get('wpStage') ?? (els.wpStage as unknown as FakeElement);
    const iframe = els.wpIframe as unknown as FakeElement;
    stage.appendChild(iframe);

    const broadcasts: Array<Record<string, unknown>> = [];
    const directSends: Array<{ to: string; msg: Record<string, unknown> }> = [];
    const rtcPeers = new Map<string, { dc: { readyState: string } }>();
    for (const pid of peerIds) {
      rtcPeers.set(pid, { dc: { readyState: 'open' } });
    }
    const rtc = {
      peers: rtcPeers,
      broadcast: vi.fn((msg: Record<string, unknown>) => {
        broadcasts.push(structuredClone(msg));
      }),
      sendToPeerById: vi.fn((to: string, msg: Record<string, unknown>) => {
        directSends.push({ to, msg: structuredClone(msg) });
        return true;
      }),
      setLocalWatchPartyStream: vi.fn(),
      syncMediaToAllPeers: vi.fn(),
      requestRemoteWatchPartyStream: vi.fn(),
      getRemoteWatchPartyStream: vi.fn(() => null),
    };

    const fileTransfer = {
      registerLocalFile: vi.fn(),
      unregisterLocalFile: vi.fn(),
      hasLocalFile: vi.fn(() => false),
      cancelTransfer: vi.fn(),
      releasePreview: vi.fn(),
      getTransferState: vi.fn(() => null),
      getLocalFile: vi.fn(() => null),
      startDownload: vi.fn(),
    };

    const state = {
      joined: true,
      peerId: owner.peerId,
      identity: {
        peerId: owner.peerId,
        publicKeyHex: owner.publicKeyHex,
      },
      profile: {
        peerId: owner.peerId,
        name: 'Dono',
        color: '#5865f2',
        avatar: null,
        voiceChannel: 'vc-1',
        muted: false,
        deafened: false,
        screenSharing: false,
        cameraOn: false,
        micAvailable: true,
      },
      peers: new Map(
        peerIds.map((pid, idx) => [
          pid,
          {
            peerId: pid,
            name: idx === 0 ? 'PeerB' : `Peer${idx + 1}`,
            color: '#22c55e',
            avatar: null,
            voiceChannel: 'vc-1',
            muted: false,
            deafened: false,
            screenSharing: false,
            cameraOn: false,
            micAvailable: true,
          },
        ])
      ),
      peerPings: new Map(),
      audioSettings: {
        outputDeviceId: '',
        outputVolume: 1.0,
      },
    } as unknown as AppState;

    const auth: ActiveRoomAuthSession = {
      communityId: 'room-wp-bug009',
      roomSessionId: 'sess-wp-bug009',
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      isOwner: true,
    };

    const bridge = {
      signRoomAuthPayload: vi.fn(owner.signRoomAuthPayload),
    } as unknown as PlatformBridge;

    const ctrl = createWatchPartyController({
      bridge,
      state,
      els,
      toast: vi.fn(),
      isDestroyed: () => false,
      getRtc: () => rtc as unknown as RTCMesh,
      getFileTransfer: () => fileTransfer as unknown as FileTransferManager,
      getActiveRoomAuth: () => auth,
      applySinkIdToElement: vi.fn(async () => true),
    } satisfies WatchPartyControllerDeps);

    return { ctrl, els, map, win, doc, rtc, broadcasts, directSends, auth, state };
  }

  it('prevents passive owner sync (sync-req + YouTube infoDelivery) from revoking a newly approved YouTube grant before peer B sends its first sync, and allows explicit stopWatchParty revocation', async () => {
    const owner = await makeEd25519Actor();
    const peerB = await makeEd25519Actor();
    const peerC = await makeEd25519Actor();
    const h = setupWatchPartyOwner(owner, [peerB.peerId, peerC.peerId]);

    try {
      // 1. Owner starts playing a YouTube video
      const urlInput = h.els.wpUrlInput as unknown as FakeElement;
      const urlForm = h.els.wpUrlForm as unknown as FakeElement;
      urlInput.value = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
      urlForm.dispatchEvent({ type: 'submit', preventDefault: vi.fn() });
      await vi.waitFor(() => {
        expect(h.broadcasts.some((m) => m.type === 'watch-party-sync')).toBe(true);
      });
      expect(h.ctrl.isActive()).toBe(true);
      expect(h.ctrl.isVideoController()).toBe(true);
      expect((h.els.wpIframe as unknown as FakeElement).src).toContain('dQw4w9WgXcQ');

      // 2. Peer B requests a new YouTube video
      const reqAccepted = h.ctrl.handleP2PMessage(peerB.peerId, {
        type: 'watch-party-req',
        requestId: 'req-b-yt-1',
        requesterPublicKeyHex: peerB.publicKeyHex,
        requesterName: 'PeerB',
        sourceKind: 'youtube',
        title: 'Clip do Peer B',
        url: 'https://www.youtube.com/watch?v=M7lc1UVf-VE',
        youtubeId: 'M7lc1UVf-VE',
        fileMeta: null,
      });
      expect(reqAccepted).toBe(true);

      // 3. Owner approves Peer B's request
      const iframeWindowBeforeYield = (h.els.wpIframe as unknown as FakeElement).contentWindow;
      const syncsBeforeApprove =
        h.broadcasts.filter((m) => m.type === 'watch-party-sync').length +
        h.directSends.filter((s) => s.msg.type === 'watch-party-sync').length;

      (h.els.btnWpApprovalAccept as unknown as FakeElement).click();
      await vi.waitFor(() => {
        expect(h.broadcasts.some((m) => m.type === 'watch-party-grant')).toBe(true);
      });

      const grantMsg = h.broadcasts.find((m) => m.type === 'watch-party-grant')!;
      const grant = grantMsg.grant as RoomWatchPartyGrant;
      expect(grant.authorizedPeerId).toBe(peerB.peerId);
      expect(grant.youtubeId).toBe('M7lc1UVf-VE');

      // Owner yielded local playback & control WITHOUT broadcasting a direct owner sync
      expect(h.ctrl.isVideoController()).toBe(false);
      expect(h.ctrl.getLaunchedByPeerId()).toBe(peerB.peerId);
      expect((h.els.wpIframe as unknown as FakeElement).src).toBe('about:blank');
      expect((h.els.wpIframe as unknown as FakeElement).classList.contains('hidden')).toBe(true);
      expect((h.els.wpVideo as unknown as FakeElement).pause).toHaveBeenCalled();

      // 4. Before Peer B's 1st sync: simulate late-joiner watch-party-sync-req AND stale YouTube infoDelivery
      h.ctrl.handleP2PMessage(peerC.peerId, { type: 'watch-party-sync-req' });
      h.win.dispatchEvent({
        type: 'message',
        origin: 'https://www.youtube.com',
        source: iframeWindowBeforeYield,
        data: JSON.stringify({
          event: 'infoDelivery',
          info: { playerState: 0, currentTime: 42, duration: 120 },
        }),
      });
      await flushMicrotasks(12);

      // CRITICAL: NO revoking direct owner sync was sent (neither broadcast nor sendToPeerById)!
      const syncsAfterProbes =
        h.broadcasts.filter((m) => m.type === 'watch-party-sync').length +
        h.directSends.filter((s) => s.msg.type === 'watch-party-sync').length;
      expect(syncsAfterProbes).toBe(syncsBeforeApprove);

      // 5. Peer B sends its 1st Ed25519-signed sync carrying the grant -> MUST be accepted (lastOwnerOverrideAt did NOT advance!)
      const bUnsigned = {
        version: 1 as const,
        roomId: h.auth.communityId,
        roomSessionId: h.auth.roomSessionId,
        ownerPeerId: peerB.peerId,
        ownerPublicKeyHex: peerB.publicKeyHex,
        active: true,
        sourceKind: 'youtube' as const,
        title: 'Clip do Peer B',
        url: 'https://www.youtube.com/watch?v=M7lc1UVf-VE',
        youtubeId: 'M7lc1UVf-VE',
        fileMeta: null,
        paused: false,
        currentTime: 5,
        playbackRate: 1,
        updatedAt: grant.issuedAt + 10,
        seq: 1,
      };
      const bSigned: RoomWatchPartyState = {
        ...bUnsigned,
        signatureHex: await peerB.signRoomAuthPayload(buildRoomWatchPartyCanonical(bUnsigned)),
      };

      h.ctrl.handleP2PMessage(peerB.peerId, {
        type: 'watch-party-sync',
        wp: bSigned,
        grant,
        duration: 180,
        hostName: 'PeerB',
        liveStream: false,
      });

      await vi.waitFor(() => {
        expect((h.els.wpTitle as unknown as FakeElement).textContent).toBe('Clip do Peer B');
      });
      expect(h.ctrl.isActive()).toBe(true);
      expect(h.ctrl.isVideoController()).toBe(false);
      expect(h.ctrl.getLaunchedByPeerId()).toBe(peerB.peerId);
      expect((h.els.wpIframe as unknown as FakeElement).src).toContain('M7lc1UVf-VE');

      // Late-joiner sync-req now receives cachedRemoteAuthorizedPacket (with B's grant, NOT a direct owner sync)
      h.ctrl.handleP2PMessage(peerC.peerId, { type: 'watch-party-sync-req' });
      const relayedToC = h.directSends.find(
        (s) => s.to === peerC.peerId && s.msg.type === 'watch-party-sync'
      );
      expect(relayedToC).toBeDefined();
      expect((relayedToC!.msg.grant as RoomWatchPartyGrant | null)?.grantId).toBe(grant.grantId);

      // 6. Explicit Owner stopWatchParty() MUST revoke the grant and broadcast direct owner sync with updatedAt > grant.issuedAt
      const broadcastsBeforeStop = h.broadcasts.length;
      await h.ctrl.stopWatchParty();
      const revokeSync = h.broadcasts
        .slice(broadcastsBeforeStop)
        .find((m) => m.type === 'watch-party-sync');
      expect(revokeSync).toBeDefined();
      expect(revokeSync!.grant).toBeNull();
      const revokeWp = revokeSync!.wp as RoomWatchPartyState;
      expect(revokeWp.active).toBe(false);
      expect(revokeWp.ownerPeerId).toBe(owner.peerId);
      expect(revokeWp.updatedAt).toBeGreaterThan(grant.issuedAt);
      expect(h.ctrl.isActive()).toBe(false);
      expect(h.ctrl.isVideoController()).toBe(true);

      // Subsequent sync from Peer B using the revoked grant MUST be rejected
      const bStaleUnsigned = { ...bUnsigned, seq: 2, currentTime: 20, updatedAt: revokeWp.updatedAt + 10 };
      const bStaleSigned: RoomWatchPartyState = {
        ...bStaleUnsigned,
        signatureHex: await peerB.signRoomAuthPayload(buildRoomWatchPartyCanonical(bStaleUnsigned)),
      };
      h.ctrl.handleP2PMessage(peerB.peerId, {
        type: 'watch-party-sync',
        wp: bStaleSigned,
        grant,
        duration: 180,
        hostName: 'PeerB',
        liveStream: false,
      });
      await flushMicrotasks(12);
      expect(h.ctrl.isActive()).toBe(false);
    } finally {
      h.ctrl.destroy();
    }
  });

  it('ignores direct-url ended event before peer B first sync and clears activeGrant when authorized peer disconnects', async () => {
    const owner = await makeEd25519Actor();
    const peerB = await makeEd25519Actor();
    const peerC = await makeEd25519Actor();
    const h = setupWatchPartyOwner(owner, [peerB.peerId, peerC.peerId]);

    try {
      // 1. Owner starts playing a direct HTTPS video URL
      const urlInput = h.els.wpUrlInput as unknown as FakeElement;
      const urlForm = h.els.wpUrlForm as unknown as FakeElement;
      urlInput.value = 'https://cdn.example.com/owner-clip.mp4';
      urlForm.dispatchEvent({ type: 'submit', preventDefault: vi.fn() });
      await vi.waitFor(() => {
        expect(h.broadcasts.some((m) => m.type === 'watch-party-sync')).toBe(true);
      });

      // 2. Peer B requests direct-url and Owner approves
      h.ctrl.handleP2PMessage(peerB.peerId, {
        type: 'watch-party-req',
        requestId: 'req-b-mp4-1',
        requesterPublicKeyHex: peerB.publicKeyHex,
        requesterName: 'PeerB',
        sourceKind: 'direct-url',
        title: 'peer-b-clip.mp4',
        url: 'https://cdn.example.com/peer-b-clip.mp4',
        youtubeId: null,
        fileMeta: null,
      });

      const syncCountBeforeApprove = h.broadcasts.filter((m) => m.type === 'watch-party-sync').length;
      (h.els.btnWpApprovalAccept as unknown as FakeElement).click();
      await vi.waitFor(() => {
        expect(h.broadcasts.some((m) => m.type === 'watch-party-grant')).toBe(true);
      });
      const grant = h.broadcasts.find((m) => m.type === 'watch-party-grant')!
        .grant as RoomWatchPartyGrant;

      // 3. Fire <video> ended + watch-party-sync-req before Peer B's 1st sync (even outside 250ms suppress window!)
      const videoEl = h.els.wpVideo as unknown as FakeElement;
      videoEl.dispatchEvent({ type: 'ended' });
      h.ctrl.handleP2PMessage(peerC.peerId, { type: 'watch-party-sync-req' });
      await flushMicrotasks(10);
      expect(h.broadcasts.filter((m) => m.type === 'watch-party-sync').length).toBe(syncCountBeforeApprove);
      expect(h.directSends.filter((s) => s.msg.type === 'watch-party-sync').length).toBe(0);

      // 4. Peer B's 1st sync is accepted
      const bUnsigned = {
        version: 1 as const,
        roomId: h.auth.communityId,
        roomSessionId: h.auth.roomSessionId,
        ownerPeerId: peerB.peerId,
        ownerPublicKeyHex: peerB.publicKeyHex,
        active: true,
        sourceKind: 'direct-url' as const,
        title: 'peer-b-clip.mp4',
        url: 'https://cdn.example.com/peer-b-clip.mp4',
        youtubeId: null,
        fileMeta: null,
        paused: false,
        currentTime: 2,
        playbackRate: 1,
        updatedAt: grant.issuedAt + 5,
        seq: 1,
      };
      const bSigned: RoomWatchPartyState = {
        ...bUnsigned,
        signatureHex: await peerB.signRoomAuthPayload(buildRoomWatchPartyCanonical(bUnsigned)),
      };
      h.ctrl.handleP2PMessage(peerB.peerId, {
        type: 'watch-party-sync',
        wp: bSigned,
        grant,
        duration: 90,
        hostName: 'PeerB',
        liveStream: false,
      });
      await vi.waitFor(() => {
        expect((h.els.wpTitle as unknown as FakeElement).textContent).toBe('peer-b-clip.mp4');
      });

      // 5. Peer B disconnects -> activeGrant cleared and Owner regains control cleanly
      h.ctrl.handlePeerDisconnected(peerB.peerId);
      await vi.waitFor(() => {
        expect(h.ctrl.isActive()).toBe(false);
        expect(h.ctrl.isVideoController()).toBe(true);
      });

      // 6. Idle owner approves Peer B, then Peer B disconnects BEFORE ever sending 1st sync -> Owner MUST NOT stay locked!
      h.ctrl.handleP2PMessage(peerB.peerId, {
        type: 'watch-party-req',
        requestId: 'req-b-idle-2',
        requesterPublicKeyHex: peerB.publicKeyHex,
        requesterName: 'PeerB',
        sourceKind: 'direct-url',
        title: 'never-sent.mp4',
        url: 'https://cdn.example.com/never-sent.mp4',
        youtubeId: null,
        fileMeta: null,
      });
      const grantCountBefore = h.broadcasts.filter((m) => m.type === 'watch-party-grant').length;
      (h.els.btnWpApprovalAccept as unknown as FakeElement).click();
      await vi.waitFor(() => {
        expect(h.broadcasts.filter((m) => m.type === 'watch-party-grant').length).toBe(
          grantCountBefore + 1
        );
      });
      await vi.waitFor(() => {
        expect(h.ctrl.isActive()).toBe(false);
        expect(h.ctrl.isVideoController()).toBe(false);
      });

      h.ctrl.handlePeerDisconnected(peerB.peerId);
      await vi.waitFor(() => {
        expect(h.ctrl.isVideoController()).toBe(true);
        expect(h.ctrl.getLaunchedByPeerId()).toBeNull();
      });
    } finally {
      h.ctrl.destroy();
    }
  });
});

// =============================================================================
// BUG-010 (S1): Lazy Collab & Soundboard Proxies
// =============================================================================

describe('BUG-010: Lazy proxies hotkeys, FIFO causality during load & pending open cancellation', () => {
  function makeDockBtn() {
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
    };
  }

  async function loadProxiesWithDeferredMocks() {
    vi.resetModules();
    const callLog: string[] = [];
    const wpGate = makeDeferred<void>();
    const wbGate = makeDeferred<void>();
    const npGate = makeDeferred<void>();
    const sbGate = makeDeferred<void>();
    const sbInitGate = makeDeferred<void>();

    const wpCtrl = {
      isActive: vi.fn(() => false),
      isOpen: vi.fn(() => false),
      isVideoController: vi.fn(() => false),
      getLaunchedByPeerId: vi.fn(() => null),
      setPanelOpen: vi.fn((open: boolean) => callLog.push(`wp:setPanelOpen:${open}`)),
      togglePanel: vi.fn(() => callLog.push('wp:togglePanel')),
      syncLocalAudioSettings: vi.fn(() => callLog.push('wp:syncLocalAudioSettings')),
      syncLiveStreamToRtc: vi.fn(() => callLog.push('wp:syncLiveStreamToRtc')),
      handleP2PMessage: vi.fn((p: string, m: Record<string, unknown>) => {
        callLog.push(`wp:p2p:${p}:${String(m.type)}`);
        return true;
      }),
      handleRemoteLiveStream: vi.fn((p: string, s: unknown) => {
        callLog.push(`wp:stream:${p}:${s ? 'live' : 'null'}`);
      }),
      handleStreamRequestedByPeer: vi.fn(),
      handleFileTransferUpdate: vi.fn(() => false),
      handleFilePreviewReady: vi.fn(() => false),
      handlePeerConnected: vi.fn((p: string) => callLog.push(`wp:peerConn:${p}`)),
      handlePeerDisconnected: vi.fn((p: string) => callLog.push(`wp:peerDisc:${p}`)),
      handleOwnerChanged: vi.fn(() => callLog.push('wp:ownerChanged')),
      refreshPermissionsUi: vi.fn(() => callLog.push('wp:refreshPerms')),
      resetRoom: vi.fn(),
      destroy: vi.fn(),
    };

    const wbCtrl = {
      isOpen: vi.fn(() => false),
      setPanelOpen: vi.fn((open: boolean) => callLog.push(`wb:setPanelOpen:${open}`)),
      togglePanel: vi.fn(),
      handleP2PMessage: vi.fn((p: string, m: Record<string, unknown>) => {
        callLog.push(`wb:p2p:${p}:${String(m.type)}`);
        return true;
      }),
      handlePeerConnected: vi.fn((p: string) => callLog.push(`wb:peerConn:${p}`)),
      handlePeerDisconnected: vi.fn((p: string) => callLog.push(`wb:peerDisc:${p}`)),
      resetRoom: vi.fn(),
      destroy: vi.fn(),
    };

    const npCtrl = {
      isOpen: vi.fn(() => false),
      setPanelOpen: vi.fn((open: boolean) => callLog.push(`np:setPanelOpen:${open}`)),
      togglePanel: vi.fn(),
      handleP2PMessage: vi.fn(() => false),
      handlePeerConnected: vi.fn(),
      handlePeerDisconnected: vi.fn(),
      resetRoom: vi.fn(),
      destroy: vi.fn(),
    };

    const sbCtrl = {
      togglePanel: vi.fn(),
      setPanelOpen: vi.fn((open: boolean) => callLog.push(`sb:setPanelOpen:${open}`)),
      isPanelOpen: vi.fn(() => false),
      isEditorOpen: vi.fn(() => false),
      isListeningHotkey: vi.fn(() => false),
      closeEditor: vi.fn(),
      isBuiltinSoundHash: vi.fn(() => false),
      stopAllPlaybacks: vi.fn((opts?: unknown) => callLog.push(`sb:stopAll:${JSON.stringify(opts ?? {})}`)),
      stopLocalBroadcastOnMute: vi.fn(() => callLog.push('sb:stopMute')),
      stopPeerPlaybacks: vi.fn((p: string) => callLog.push(`sb:stopPeer:${p}`)),
      syncActivePlaybackGains: vi.fn(() => callLog.push('sb:syncGains')),
      handleP2PMessage: vi.fn((p: string, m: Record<string, unknown>) => {
        callLog.push(`sb:p2p:${p}:${String(m.type)}`);
        return true;
      }),
      handlePeerDisconnected: vi.fn((p: string) => callLog.push(`sb:peerDisc:${p}`)),
      handleRoomReset: vi.fn(() => callLog.push('sb:roomReset')),
      handleRoomSoundboardChanged: vi.fn((list: readonly unknown[]) =>
        callLog.push(`sb:roomSounds:${list.length}`)
      ),
      refreshPermissionsUi: vi.fn(() => callLog.push('sb:refreshPerms')),
      handleKeydown: vi.fn(() => false),
      getRegisteredHotkeys: vi.fn(() => []),
      triggerHotkey: vi.fn((combo: string) => {
        callLog.push(`sb:triggerHotkey:${combo}`);
        return true;
      }),
      ensureInitialized: vi.fn(() => sbInitGate.promise),
      destroy: vi.fn(),
    };

    const createWp = vi.fn(() => wpCtrl);
    const createWb = vi.fn(() => wbCtrl);
    const createNp = vi.fn(() => npCtrl);
    const createSb = vi.fn(() => sbCtrl);

    vi.doMock('../packages/ui/src/controllers/watch-party-controller.js', async () => {
      await wpGate.promise;
      return { createWatchPartyController: createWp };
    });
    vi.doMock('../packages/ui/src/controllers/whiteboard-controller.js', async () => {
      await wbGate.promise;
      return { createWhiteboardController: createWb };
    });
    vi.doMock('../packages/ui/src/controllers/notepad-controller.js', async () => {
      await npGate.promise;
      return { createNotepadController: createNp };
    });
    vi.doMock('../packages/ui/src/controllers/soundboard-controller.js', async () => {
      await sbGate.promise;
      return { createSoundboardController: createSb };
    });

    const mod = await import('../packages/ui/src/controllers/collab-lazy-proxies.js');
    return {
      mod,
      callLog,
      gates: { wpGate, wbGate, npGate, sbGate, sbInitGate },
      ctrls: { wpCtrl, wbCtrl, npCtrl, sbCtrl },
      factories: { createWp, createWb, createNp, createSb },
    };
  }

  it('(A) matches saved Soundboard hotkeys (F8 / Alt+1) on the VERY FIRST keydown, calls preventDefault(), returns true, and cancels pending triggerHotkey on mute/stop/reset', async () => {
    const storage = createFakeLocalStorage();
    storage.setItem('lc_sb_hotkeys_cache', JSON.stringify(['f8', 'Alt+1']));
    vi.stubGlobal('localStorage', storage);
    const doc = new FakeDocument();
    vi.stubGlobal('HTMLElement', FakeElement);

    // 1. Editable input target must NOT swallow hotkey; first keydown of saved F8 triggers 'F8'
    {
      const { mod, gates, ctrls, factories } = await loadProxiesWithDeferredMocks();
      const sb1 = mod.createLazySoundboardController({
        state: { joined: true, peerId: 'self' },
        els: { btnVcSoundboard: makeDockBtn() },
        isDestroyed: () => false,
      } as never);

      const inputTarget = new FakeElement('input', doc);
      const editableEv = {
        key: 'F8',
        code: 'F8',
        altKey: false,
        ctrlKey: false,
        shiftKey: false,
        metaKey: false,
        target: inputTarget,
        preventDefault: vi.fn(),
      } as unknown as KeyboardEvent;
      expect(sb1.handleKeydown(editableEv)).toBe(false);
      expect(editableEv.preventDefault).not.toHaveBeenCalled();

      const f8Ev = {
        key: 'F8',
        code: 'F8',
        altKey: false,
        ctrlKey: false,
        shiftKey: false,
        metaKey: false,
        target: null,
        preventDefault: vi.fn(),
      } as unknown as KeyboardEvent;
      expect(sb1.handleKeydown(f8Ev)).toBe(true);
      expect(f8Ev.preventDefault).toHaveBeenCalledTimes(1);

      gates.sbGate.resolve();
      gates.sbInitGate.resolve();
      await vi.waitFor(() => {
        expect(factories.createSb).toHaveBeenCalledTimes(1);
        expect(ctrls.sbCtrl.triggerHotkey).toHaveBeenCalledTimes(1);
      });
      expect(ctrls.sbCtrl.triggerHotkey).toHaveBeenCalledWith('F8');
      sb1.destroy();
    }

    // 2. First keydown of Alt+1 followed by stopLocalBroadcastOnMute during load -> triggerHotkey cancelled!
    {
      const { mod, gates, ctrls, factories } = await loadProxiesWithDeferredMocks();
      const sb2 = mod.createLazySoundboardController({
        state: { joined: true, peerId: 'self' },
        els: { btnVcSoundboard: makeDockBtn() },
        isDestroyed: () => false,
      } as never);
      const alt1Ev = {
        key: '1',
        code: 'Digit1',
        altKey: true,
        ctrlKey: false,
        shiftKey: false,
        metaKey: false,
        target: null,
        preventDefault: vi.fn(),
      } as unknown as KeyboardEvent;
      expect(sb2.handleKeydown(alt1Ev)).toBe(true);
      expect(alt1Ev.preventDefault).toHaveBeenCalledTimes(1);
      sb2.stopLocalBroadcastOnMute();

      gates.sbGate.resolve();
      gates.sbInitGate.resolve();
      await vi.waitFor(() => {
        expect(factories.createSb).toHaveBeenCalledTimes(1);
        expect(ctrls.sbCtrl.stopLocalBroadcastOnMute).toHaveBeenCalledTimes(1);
      });
      await flushMicrotasks(8);
      expect(ctrls.sbCtrl.triggerHotkey).not.toHaveBeenCalled();
      sb2.destroy();
    }

    // 3. First keydown of Alt+1 followed by stopAllPlaybacks() during load -> triggerHotkey cancelled!
    {
      const { mod, gates, ctrls, factories } = await loadProxiesWithDeferredMocks();
      const sb3 = mod.createLazySoundboardController({
        state: { joined: true, peerId: 'self' },
        els: { btnVcSoundboard: makeDockBtn() },
        isDestroyed: () => false,
      } as never);
      const alt1Ev = {
        key: '1',
        code: 'Digit1',
        altKey: true,
        ctrlKey: false,
        shiftKey: false,
        metaKey: false,
        target: null,
        preventDefault: vi.fn(),
      } as unknown as KeyboardEvent;
      expect(sb3.handleKeydown(alt1Ev)).toBe(true);
      sb3.stopAllPlaybacks();

      gates.sbGate.resolve();
      gates.sbInitGate.resolve();
      await vi.waitFor(() => {
        expect(factories.createSb).toHaveBeenCalledTimes(1);
        expect(ctrls.sbCtrl.stopAllPlaybacks).toHaveBeenCalledTimes(1);
      });
      await flushMicrotasks(8);
      expect(ctrls.sbCtrl.triggerHotkey).not.toHaveBeenCalled();
      sb3.destroy();
    }

    // 4. First keydown of F8 followed by handleRoomReset() during load -> triggerHotkey cancelled!
    {
      const { mod, gates, ctrls, factories } = await loadProxiesWithDeferredMocks();
      const sb4 = mod.createLazySoundboardController({
        state: { joined: true, peerId: 'self' },
        els: { btnVcSoundboard: makeDockBtn() },
        isDestroyed: () => false,
      } as never);
      const f8Ev = {
        key: 'F8',
        code: 'F8',
        altKey: false,
        ctrlKey: false,
        shiftKey: false,
        metaKey: false,
        target: null,
        preventDefault: vi.fn(),
      } as unknown as KeyboardEvent;
      expect(sb4.handleKeydown(f8Ev)).toBe(true);
      sb4.handleRoomReset();

      gates.sbGate.resolve();
      gates.sbInitGate.resolve();
      await vi.waitFor(() => {
        expect(factories.createSb).toHaveBeenCalledTimes(1);
      });
      await flushMicrotasks(8);
      expect(ctrls.sbCtrl.triggerHotkey).not.toHaveBeenCalled();
      sb4.destroy();
    }
  });

  it('(B) preserves strict FIFO causality for stop/disconnect/null-stream/lifecycle calls during load WITHOUT triggering import() when 100% cold', async () => {
    vi.stubGlobal('localStorage', createFakeLocalStorage());
    const { mod, callLog, gates, factories } = await loadProxiesWithDeferredMocks();

    const coldDeps = {
      state: { joined: true, peerId: 'self' },
      els: {
        btnVcWatchParty: makeDockBtn(),
        btnVcWhiteboard: makeDockBtn(),
        btnVcSoundboard: makeDockBtn(),
      },
      isDestroyed: () => false,
    };

    // 1. 100% cold proxies must NOT trigger dynamic import() on cancel/lifecycle events
    const wpCold = mod.createLazyWatchPartyController(coldDeps as never);
    const wbCold = mod.createLazyWhiteboardController(coldDeps as never);
    const sbCold = mod.createLazySoundboardController(coldDeps as never);

    sbCold.handleP2PMessage('p1', { type: 'soundboard-stop' });
    sbCold.handleP2PMessage('p1', { type: 'soundboard-req' });
    sbCold.stopAllPlaybacks();
    sbCold.stopLocalBroadcastOnMute();
    sbCold.stopPeerPlaybacks('p1');
    sbCold.syncActivePlaybackGains();
    sbCold.handlePeerDisconnected('p1');
    sbCold.handleRoomSoundboardChanged([]);
    sbCold.refreshPermissionsUi();

    wpCold.handleRemoteLiveStream('p1', null);
    wpCold.handlePeerConnected('p1');
    wpCold.handlePeerDisconnected('p1');
    wpCold.handleOwnerChanged();
    wpCold.refreshPermissionsUi();
    wpCold.syncLocalAudioSettings();
    wpCold.syncLiveStreamToRtc();
    wpCold.handleP2PMessage('p1', { type: 'watch-party-sync-req' });

    wbCold.handlePeerConnected('p1');
    wbCold.handlePeerDisconnected('p1');
    wbCold.handleP2PMessage('p1', { type: 'wb-sync-req' });

    await flushMicrotasks(6);
    expect(factories.createSb).not.toHaveBeenCalled();
    expect(factories.createWp).not.toHaveBeenCalled();
    expect(factories.createWb).not.toHaveBeenCalled();
    wpCold.destroy();
    wbCold.destroy();
    sbCold.destroy();

    // 2. Warm Soundboard: play followed by stop / mute / disconnect / empty room sounds / perms during import()
    const sbWarm = mod.createLazySoundboardController({
      state: { joined: true, peerId: 'self' },
      els: { btnVcSoundboard: makeDockBtn() },
      isDestroyed: () => false,
    } as never);
    sbWarm.handleP2PMessage('p1', { type: 'soundboard-play', playId: 'pl1' });
    sbWarm.handleP2PMessage('p1', { type: 'soundboard-stop', playId: 'pl1' });
    sbWarm.handleP2PMessage('p2', { type: 'soundboard-req', hash: 'abc' });
    sbWarm.stopLocalBroadcastOnMute();
    sbWarm.stopPeerPlaybacks('p1');
    sbWarm.syncActivePlaybackGains();
    sbWarm.handlePeerDisconnected('p1');
    sbWarm.handleRoomSoundboardChanged([]);
    sbWarm.refreshPermissionsUi();

    // 3. Warm Watch Party: stream(live) followed by stream(null) + lifecycle calls during import()
    const wpWarm = mod.createLazyWatchPartyController({
      state: { joined: true, peerId: 'self' },
      els: { btnVcWatchParty: makeDockBtn() },
      isDestroyed: () => false,
    } as never);
    const fakeStream = { id: 'live-1' } as unknown as MediaStream;
    wpWarm.handleRemoteLiveStream('p1', fakeStream);
    wpWarm.handleRemoteLiveStream('p1', null);
    wpWarm.handlePeerConnected('p2');
    wpWarm.handlePeerDisconnected('p1');
    wpWarm.handleOwnerChanged();
    wpWarm.refreshPermissionsUi();
    wpWarm.syncLocalAudioSettings();
    wpWarm.syncLiveStreamToRtc();
    wpWarm.handleP2PMessage('p2', { type: 'watch-party-sync-req' });

    // 4. Warm Whiteboard: stroke followed by peer connected + disconnected during import()
    const wbWarm = mod.createLazyWhiteboardController({
      state: { joined: true, peerId: 'self' },
      els: { btnVcWhiteboard: makeDockBtn() },
      isDestroyed: () => false,
    } as never);
    wbWarm.handleP2PMessage('p1', { type: 'wb-elem-upsert', id: 's1' });
    wbWarm.handlePeerConnected('p2');
    wbWarm.handlePeerDisconnected('p1');

    gates.sbGate.resolve();
    gates.wpGate.resolve();
    gates.wbGate.resolve();
    await vi.waitFor(() => {
      expect(factories.createSb).toHaveBeenCalledTimes(1);
      expect(factories.createWp).toHaveBeenCalledTimes(1);
      expect(factories.createWb).toHaveBeenCalledTimes(1);
    });

    expect(callLog.filter((x) => x.startsWith('sb:'))).toEqual([
      'sb:p2p:p1:soundboard-play',
      'sb:p2p:p1:soundboard-stop',
      'sb:p2p:p2:soundboard-req',
      'sb:stopMute',
      'sb:stopPeer:p1',
      'sb:syncGains',
      'sb:peerDisc:p1',
      'sb:roomSounds:0',
      'sb:refreshPerms',
    ]);

    expect(callLog.filter((x) => x.startsWith('wp:'))).toEqual([
      'wp:stream:p1:live',
      'wp:stream:p1:null',
      'wp:peerConn:p2',
      'wp:peerDisc:p1',
      'wp:ownerChanged',
      'wp:refreshPerms',
      'wp:syncLocalAudioSettings',
      'wp:syncLiveStreamToRtc',
      'wp:p2p:p2:watch-party-sync-req',
    ]);

    expect(callLog.filter((x) => x.startsWith('wb:'))).toEqual([
      'wb:p2p:p1:wb-elem-upsert',
      'wb:peerConn:p2',
      'wb:peerDisc:p1',
    ]);

    sbWarm.destroy();
    wpWarm.destroy();
    wbWarm.destroy();
  });

  it('(B-real) soundboard-play followed by handlePeerDisconnected or soundboard-stop during dynamic import() never plays cancelled audio on real controller', async () => {
    const doc = new FakeDocument();
    const win = new FakeWindow();
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', win);
    vi.stubGlobal('localStorage', createFakeLocalStorage());
    vi.stubGlobal('HTMLElement', FakeElement);
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});

    const { els } = makeFakeElements(doc);
    const playSpy = vi.fn(() => ({
      pause: () => 0,
      stop: vi.fn(),
      setPlaybackRate: () => {},
      setGain: () => {},
      getCurrentTime: () => 0,
      getDuration: () => 1,
      isPlaying: () => true,
    }));
    const fakeAudio = {
      resumeIfNeeded: vi.fn(async () => {}),
      decodeAudioBuffer: vi.fn(async () => ({ duration: 1, length: 48000, numberOfChannels: 1 } as unknown as AudioBuffer)),
      playAudioBuffer: playSpy,
    } as unknown as AudioEngine;

    const { createLazySoundboardController } = await import(
      '../packages/ui/src/controllers/collab-lazy-proxies.js'
    );
    const sb = createLazySoundboardController({
      state: {
        joined: true,
        peerId: 'self',
        profile: {
          peerId: 'self',
          name: 'Eu',
          voiceChannel: 'vc-1',
          muted: false,
          deafened: false,
        },
        peers: new Map([
          ['peer-a', { peerId: 'peer-a', name: 'Alice', voiceChannel: 'vc-1', muted: false, deafened: false }],
        ]),
        audioSettings: { outputVolume: 1.0 },
      } as unknown as AppState,
      els,
      audio: fakeAudio,
      toast: vi.fn(),
      isDestroyed: () => false,
      getRtc: () => null,
    } satisfies SoundboardControllerDeps);

    try {
      const bytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
      const hash = await computeSoundHash(bytes);
      const mesh = new SoundboardP2PMesh();
      const chunk = mesh.buildAudioChunks(hash, 'audio/wav', bytes)[0]!;
      const playPacket = {
        type: 'soundboard-play',
        playId: 'pl-cancel-1',
        hash,
        sizeBytes: bytes.length,
        mime: 'audio/wav',
        name: 'Cancelado',
        emoji: '🔇',
        trimStartSec: 0,
        trimEndSec: 1,
        volume: 1,
        voiceChannel: 'vc-1',
      };

      // Queue play + chunk + disconnect while import() is still in flight
      sb.handleP2PMessage('peer-a', playPacket);
      sb.handleP2PMessage('peer-a', chunk as unknown as Record<string, unknown>);
      sb.handlePeerDisconnected('peer-a');

      await new Promise((r) => setTimeout(r, 30));
      expect(playSpy).not.toHaveBeenCalled();
    } finally {
      sb.destroy();
    }
  });

  it('(C) reports isOpen()/isPanelOpen() as true during pending load and cancels opening when setPanelOpen(false) is called before import() resolves', async () => {
    vi.stubGlobal('localStorage', createFakeLocalStorage());
    const { mod, gates, ctrls } = await loadProxiesWithDeferredMocks();

    const wp = mod.createLazyWatchPartyController({
      state: { joined: true },
      els: { btnVcWatchParty: makeDockBtn() },
      isDestroyed: () => false,
    } as never);
    const wb = mod.createLazyWhiteboardController({
      state: { joined: true },
      els: { btnVcWhiteboard: makeDockBtn() },
      isDestroyed: () => false,
    } as never);
    const np = mod.createLazyNotepadController({
      state: { joined: true },
      els: { btnVcNotepad: makeDockBtn() },
      isDestroyed: () => false,
    } as never);
    const sb = mod.createLazySoundboardController({
      state: { joined: true },
      els: { btnVcSoundboard: makeDockBtn() },
      isDestroyed: () => false,
    } as never);

    expect(wp.isOpen()).toBe(false);
    expect(wb.isOpen()).toBe(false);
    expect(np.isOpen()).toBe(false);
    expect(sb.isPanelOpen()).toBe(false);

    // Open all 4 while import() is deferred
    wp.setPanelOpen(true);
    wb.setPanelOpen(true);
    np.setPanelOpen(true);
    sb.setPanelOpen(true);

    expect(wp.isOpen()).toBe(true);
    expect(wb.isOpen()).toBe(true);
    expect(np.isOpen()).toBe(true);
    expect(sb.isPanelOpen()).toBe(true);

    // Cancel all 4 (e.g. Escape key) BEFORE import() resolves
    wp.setPanelOpen(false);
    wb.setPanelOpen(false);
    np.setPanelOpen(false);
    sb.setPanelOpen(false);

    expect(wp.isOpen()).toBe(false);
    expect(wb.isOpen()).toBe(false);
    expect(np.isOpen()).toBe(false);
    expect(sb.isPanelOpen()).toBe(false);

    // Resolve all 4 imports -> real controllers MUST receive setPanelOpen(false), NEVER true
    gates.wpGate.resolve();
    gates.wbGate.resolve();
    gates.npGate.resolve();
    gates.sbGate.resolve();

    await vi.waitFor(() => {
      expect(ctrls.wpCtrl.setPanelOpen).toHaveBeenCalledWith(false);
      expect(ctrls.wbCtrl.setPanelOpen).toHaveBeenCalledWith(false);
      expect(ctrls.npCtrl.setPanelOpen).toHaveBeenCalledWith(false);
      expect(ctrls.sbCtrl.setPanelOpen).toHaveBeenCalledWith(false);
    });
    expect(ctrls.wpCtrl.setPanelOpen).not.toHaveBeenCalledWith(true);
    expect(ctrls.wbCtrl.setPanelOpen).not.toHaveBeenCalledWith(true);
    expect(ctrls.npCtrl.setPanelOpen).not.toHaveBeenCalledWith(true);
    expect(ctrls.sbCtrl.setPanelOpen).not.toHaveBeenCalledWith(true);

    wp.destroy();
    wb.destroy();
    np.destroy();
    sb.destroy();
  });
});

// =============================================================================
// BUG-011 (S1): MembersListPatcher spotlight badge updates for non-owners
// =============================================================================

describe('BUG-011: MembersListPatcher updates spotlight badge for non-owners while keeping O(1) RTT fast path', () => {
  it('rebuilds when spotlight is applied, switched, or removed for isLocalOwner: false, and stays O(1) on RTT ticks', () => {
    const doc = new FakeDocument();
    const container = new FakeElement('div', doc);
    const patcher = new MembersListPatcher();
    const pings = new Map([
      ['p1', { state: 'connected', rttMs: 18 }],
      ['p2', { state: 'connected', rttMs: 30 }],
    ]);

    const baseOpts: RenderMembersListOptions = {
      participants: [
        {
          peerId: 'p0',
          name: 'MembroLocal',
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
          name: 'Alice',
          color: '#22c55e',
          avatar: null,
          voiceChannel: null,
          muted: false,
          deafened: false,
          micAvailable: true,
          screenSharing: true,
          cameraOn: false,
          isSelf: false,
          connectionType: 'direct',
        },
        {
          peerId: 'p2',
          name: 'Bob',
          color: '#f59e0b',
          avatar: null,
          voiceChannel: null,
          muted: false,
          deafened: false,
          micAvailable: true,
          screenSharing: false,
          cameraOn: true,
          isSelf: false,
          connectionType: 'direct',
        },
      ],
      voiceChannels: [],
      localPeerId: 'p0',
      localScreenActive: false,
      localCameraActive: false,
      remoteScreenPeerIds: new Set(['p1']),
      remoteCameraPeerIds: new Set(['p2']),
      peerPings: pings,
      unreadCounts: new Map(),
      selectedMemberPeerId: null,
      privateChatLabel: 'Chat Privado',
      isLocalOwner: false,
      ownerPeerId: 'p1',
      spotlight: null,
    };

    // 1. Initial build without spotlight
    expect(patcher.patch(container as unknown as HTMLElement, baseOpts)).toEqual({ rebuilt: true });
    expect(container.querySelectorAll('.member-spotlight-tag')).toHaveLength(0);

    // 2. RTT tick without spotlight change -> O(1) fast path ({ rebuilt: false })
    pings.set('p1', { state: 'connected', rttMs: 41 });
    expect(patcher.patch(container as unknown as HTMLElement, baseOpts)).toEqual({ rebuilt: false });
    expect(
      container.querySelector('[data-member-peer="p1"]')?.querySelector('[data-member-sub]')?.textContent
    ).toBe('P2P · 41ms');

    // 3. Apply spotlight to p1 (non-owner MUST rebuild and render .member-spotlight-tag on p1)
    const optsSpotP1: RenderMembersListOptions = {
      ...baseOpts,
      spotlight: { peerId: 'p1', kind: 'screen' },
    };
    expect(patcher.patch(container as unknown as HTMLElement, optsSpotP1)).toEqual({ rebuilt: true });
    expect(container.querySelectorAll('.member-spotlight-tag')).toHaveLength(1);
    expect(container.querySelector('[data-member-peer="p1"]')?.querySelector('.member-spotlight-tag')).not.toBeNull();
    expect(container.querySelector('[data-member-peer="p2"]')?.querySelector('.member-spotlight-tag')).toBeNull();

    // 4. RTT tick while spotlight stays on p1 -> still O(1) ({ rebuilt: false })
    pings.set('p1', { state: 'connected', rttMs: 55 });
    expect(patcher.patch(container as unknown as HTMLElement, optsSpotP1)).toEqual({ rebuilt: false });
    expect(
      container.querySelector('[data-member-peer="p1"]')?.querySelector('[data-member-sub]')?.textContent
    ).toBe('P2P · 55ms');

    // 5. Switch spotlight to p2 (camera) -> MUST rebuild and move .member-spotlight-tag to p2
    const optsSpotP2: RenderMembersListOptions = {
      ...baseOpts,
      spotlight: { peerId: 'p2', kind: 'camera' },
    };
    expect(patcher.patch(container as unknown as HTMLElement, optsSpotP2)).toEqual({ rebuilt: true });
    expect(container.querySelectorAll('.member-spotlight-tag')).toHaveLength(1);
    expect(container.querySelector('[data-member-peer="p1"]')?.querySelector('.member-spotlight-tag')).toBeNull();
    expect(container.querySelector('[data-member-peer="p2"]')?.querySelector('.member-spotlight-tag')).not.toBeNull();

    // 6. Remove spotlight -> MUST rebuild and clear .member-spotlight-tag
    expect(patcher.patch(container as unknown as HTMLElement, baseOpts)).toEqual({ rebuilt: true });
    expect(container.querySelectorAll('.member-spotlight-tag')).toHaveLength(0);

    patcher.reset();
  });
});

// =============================================================================
// BUG-016 (S2): Soundboard decodedCache 90s idle eviction
// =============================================================================

describe('BUG-016: Soundboard decodedCache evicts after 90s idle even while panel stays open', () => {
  it('evicts decodedCache 90_000ms after playback ends (panel open, remote clip) and forces re-decode on next play', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    const doc = new FakeDocument();
    const win = new FakeWindow();
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', win);
    vi.stubGlobal('localStorage', createFakeLocalStorage());
    vi.stubGlobal('HTMLElement', FakeElement);
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404 })));

    const { els } = makeFakeElements(doc);
    let lastOnEnded: (() => void) | null = null;

    const decodeAudioBuffer = vi.fn(async () => {
      return {
        duration: 1.2,
        length: 48_000,
        numberOfChannels: 2,
      } as unknown as AudioBuffer;
    });

    const playAudioBuffer = vi.fn(
      (_buf: AudioBuffer, opts?: { onEnded?: () => void }): AudioBufferPlaybackHandle => {
        lastOnEnded = opts?.onEnded ?? null;
        return {
          pause: () => 0,
          stop: vi.fn(),
          setPlaybackRate: () => {},
          setGain: () => {},
          getCurrentTime: () => 0,
          getDuration: () => 1.2,
          isPlaying: () => true,
        };
      }
    );

    const fakeAudio = {
      resumeIfNeeded: vi.fn(async () => {}),
      decodeAudioBuffer,
      playAudioBuffer,
    } as unknown as AudioEngine;

    const ctrl = createSoundboardController({
      state: {
        joined: true,
        peerId: 'self',
        profile: {
          peerId: 'self',
          name: 'Eu',
          voiceChannel: 'vc-1',
          muted: false,
          deafened: false,
        },
        peers: new Map([
          ['peer-a', { peerId: 'peer-a', name: 'Alice', voiceChannel: 'vc-1', muted: false, deafened: false }],
        ]),
        audioSettings: { outputVolume: 1.0 },
      } as unknown as AppState,
      els,
      audio: fakeAudio,
      toast: vi.fn(),
      isDestroyed: () => false,
      getRtc: () => null,
    } satisfies SoundboardControllerDeps);

    try {
      // Keep Soundboard panel OPEN the entire time (previously evict only ran on panel close!)
      ctrl.setPanelOpen(true);
      await waitForAsyncCondition(() => true, 2);

      const bytes = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80]);
      const hash = await computeSoundHash(bytes);
      const mesh = new SoundboardP2PMesh();
      const chunk = mesh.buildAudioChunks(hash, 'audio/wav', bytes)[0]!;

      const sendPlay = (playId: string) => {
        ctrl.handleP2PMessage('peer-a', {
          type: 'soundboard-play',
          playId,
          hash,
          sizeBytes: bytes.length,
          mime: 'audio/wav',
          name: 'Airhorn',
          emoji: '📯',
          trimStartSec: 0,
          trimEndSec: 1.2,
          volume: 1,
          voiceChannel: 'vc-1',
        });
      };

      // 1st play: delivers audio bytes -> decodes via audio.decodeAudioBuffer
      sendPlay('play-1');
      ctrl.handleP2PMessage('peer-a', chunk as unknown as Record<string, unknown>);
      await waitForAsyncCondition(() => playAudioBuffer.mock.calls.length === 1);
      expect(decodeAudioBuffer).toHaveBeenCalledTimes(1);
      expect(playAudioBuffer).toHaveBeenCalledTimes(1);
      expect(lastOnEnded).not.toBeNull();

      // Playback finishes naturally (triggers stopProgressLoop -> scheduleDecodedCacheIdleEvict)
      lastOnEnded!();

      // Before 90s (e.g. 45s): buffer MUST still be cached (no re-decode!)
      vi.advanceTimersByTime(45_000);
      sendPlay('play-2');
      await waitForAsyncCondition(() => playAudioBuffer.mock.calls.length === 2);
      expect(decodeAudioBuffer).toHaveBeenCalledTimes(1);
      expect(playAudioBuffer).toHaveBeenCalledTimes(2);

      // End 2nd playback, then sit idle for full 90_000ms while panel remains OPEN
      lastOnEnded!();
      vi.advanceTimersByTime(90_000);

      // 3rd play after 90s idle: decodedCache MUST have been evicted -> re-decodes!
      sendPlay('play-3');
      await waitForAsyncCondition(() => playAudioBuffer.mock.calls.length === 3);
      expect(decodeAudioBuffer).toHaveBeenCalledTimes(2);
      expect(playAudioBuffer).toHaveBeenCalledTimes(3);
    } finally {
      ctrl.destroy();
    }
  });

  it('evicts decodedCache 90_000ms after hotkey playback ends, respects editorPreviewHandle guard, and evicts after aborted decode', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    const doc = new FakeDocument();
    const win = new FakeWindow();
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', win);
    vi.stubGlobal('localStorage', createFakeLocalStorage());
    vi.stubGlobal('HTMLElement', FakeElement);
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404 })));

    const { els } = makeFakeElements(doc);
    let lastOnEnded: (() => void) | null = null;
    const decodeAudioBuffer = vi.fn(async () => ({
      duration: 1.0,
      length: 44_100,
      numberOfChannels: 1,
      getChannelData: () => new Float32Array(44_100),
    } as unknown as AudioBuffer));

    const playAudioBuffer = vi.fn(
      (_buf: AudioBuffer, opts?: { onEnded?: () => void }): AudioBufferPlaybackHandle => {
        lastOnEnded = opts?.onEnded ?? null;
        return {
          pause: () => 0,
          stop: vi.fn(),
          setPlaybackRate: () => {},
          setGain: () => {},
          getCurrentTime: () => 0,
          getDuration: () => 1.0,
          isPlaying: () => true,
        };
      }
    );

    const state = {
      joined: true,
      peerId: 'self',
      profile: {
        peerId: 'self',
        name: 'Eu',
        voiceChannel: 'vc-1',
        muted: false,
        deafened: false,
      },
      peers: new Map(),
      audioSettings: { outputVolume: 1.0 },
    } as unknown as AppState;

    const ctrl = createSoundboardController({
      state,
      els,
      audio: {
        resumeIfNeeded: vi.fn(async () => {}),
        decodeAudioBuffer,
        playAudioBuffer,
      } as unknown as AudioEngine,
      toast: vi.fn(),
      isDestroyed: () => false,
      getRtc: () => null,
    } satisfies SoundboardControllerDeps);

    try {
      await ctrl.ensureInitialized();
      ctrl.setPanelOpen(true);

      // Add a local clip with hotkey F8 via editor UI flow
      (els.btnSbAdd as unknown as FakeElement).click();
      await waitForAsyncCondition(() => ctrl.isEditorOpen());

      const fakeFile = {
        name: 'boom.wav',
        size: 16,
        type: 'audio/wav',
        arrayBuffer: async () => new Uint8Array(16).fill(7).buffer,
      } as unknown as File;
      const editorFileInput = els.sbEditorFileInput as unknown as FakeElement;
      editorFileInput.files = [fakeFile];
      editorFileInput.dispatchEvent({ type: 'change' });
      await waitForAsyncCondition(() => decodeAudioBuffer.mock.calls.length === 1);

      // Ensure editor name is set, assign hotkey F8, and test editorPreviewHandle guard
      (els.sbEditName as unknown as FakeElement).value = 'Boom';
      (els.btnSbEditHotkey as unknown as FakeElement).click();
      ctrl.handleKeydown({
        key: 'F8',
        code: 'F8',
        altKey: false,
        ctrlKey: false,
        shiftKey: false,
        metaKey: false,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      } as unknown as KeyboardEvent);

      (els.btnSbEditorSave as unknown as FakeElement).click();
      await waitForAsyncCondition(() => !ctrl.isEditorOpen() && ctrl.getRegisteredHotkeys().includes('F8'));

      decodeAudioBuffer.mockClear();
      playAudioBuffer.mockClear();

      // Trigger clip via hotkey F8 with panel OPEN
      expect(ctrl.triggerHotkey('F8')).toBe(true);
      await waitForAsyncCondition(() => playAudioBuffer.mock.calls.length === 1);
      expect(decodeAudioBuffer).toHaveBeenCalledTimes(1);
      expect(playAudioBuffer).toHaveBeenCalledTimes(1);

      // End playback -> idle for 90s -> evicted!
      lastOnEnded!();
      vi.advanceTimersByTime(90_000);

      // Next hotkey trigger MUST re-decode via audio.decodeAudioBuffer
      expect(ctrl.triggerHotkey('F8')).toBe(true);
      await waitForAsyncCondition(() => playAudioBuffer.mock.calls.length === 2);
      expect(decodeAudioBuffer).toHaveBeenCalledTimes(2);
      expect(playAudioBuffer).toHaveBeenCalledTimes(2);

      // End playback -> switch to 'all' tab -> open editor preview while cached -> 95s does NOT evict while editorPreviewHandle is active!
      lastOnEnded!();
      const allTabBtn = doc.createElement('button');
      allTabBtn.setAttribute('data-sb-tab', 'all');
      (els.sbFilterTabs as unknown as FakeElement).appendChild(allTabBtn);
      (els.sbFilterTabs as unknown as FakeElement).dispatchEvent({
        type: 'click',
        target: allTabBtn,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
      const editBtn = (els.sbGrid as unknown as FakeElement).querySelector('[data-sb-act="edit"]');
      expect(editBtn).not.toBeNull();
      (els.sbGrid as unknown as FakeElement).dispatchEvent({
        type: 'click',
        target: editBtn,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
      await waitForAsyncCondition(() => ctrl.isEditorOpen());
      expect(decodeAudioBuffer).toHaveBeenCalledTimes(2);
      // Start editor preview
      (els.btnSbEditorPreview as unknown as FakeElement).click();
      await waitForAsyncCondition(() => playAudioBuffer.mock.calls.length === 3);
      vi.advanceTimersByTime(95_000); // Still playing preview -> must NOT evict!
      // End preview (schedules 90s idle timer), close editor, and immediately play before 90s -> still cached!
      lastOnEnded!();
      ctrl.closeEditor();
      vi.advanceTimersByTime(30_000);
      expect(ctrl.triggerHotkey('F8')).toBe(true);
      await waitForAsyncCondition(() => playAudioBuffer.mock.calls.length === 4);
      expect(decodeAudioBuffer).toHaveBeenCalledTimes(2); // Cache survived preview!
      // End playback -> advance 90_000ms -> evicted!
      lastOnEnded!();
      vi.advanceTimersByTime(90_000);

      // Aborted decode (voice muted MID-decode -> decodeBytesCached caches then playClip aborts before play) -> MUST also evict after 90s!
      decodeAudioBuffer.mockImplementationOnce(async () => {
        state.profile.muted = true;
        return {
          duration: 1.0,
          length: 44_100,
          numberOfChannels: 1,
          getChannelData: () => new Float32Array(44_100),
        } as unknown as AudioBuffer;
      });
      expect(ctrl.triggerHotkey('F8')).toBe(true);
      await waitForAsyncCondition(() => decodeAudioBuffer.mock.calls.length === 3);
      await flushMicrotasks(8);
      expect(decodeAudioBuffer).toHaveBeenCalledTimes(3);
      expect(playAudioBuffer).toHaveBeenCalledTimes(4);

      vi.advanceTimersByTime(90_000);
      state.profile.muted = false;
      expect(ctrl.triggerHotkey('F8')).toBe(true);
      await waitForAsyncCondition(() => playAudioBuffer.mock.calls.length === 5);
      expect(decodeAudioBuffer).toHaveBeenCalledTimes(4);
      expect(playAudioBuffer).toHaveBeenCalledTimes(5);
    } finally {
      ctrl.destroy();
    }
  });
});
