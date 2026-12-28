import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CollaborativeNotepadEngine, CollaborativeWhiteboardEngine, MAX_WB_ELEMENTS,
  type WhiteboardSnapshot, type WhiteboardStrokeElement,
} from '../packages/core/src/collab-workspace.js';
import {
  createWhiteboardController, type WhiteboardControllerDeps,
} from '../packages/ui/src/controllers/whiteboard-controller.js';

const stroke = (id: string): WhiteboardStrokeElement => ({
  id, authorPeerId: 'a', authorName: 'A', color: '#abcdef', width: 3,
  createdAt: 10, clearEpoch: 0, kind: 'pen', points: [0, 0],
});

describe('whiteboard snapshots and concurrent drawing', () => {
  it('keeps the same topmost stroke for the eraser regardless of arrival order', () => {
    const board = new CollaborativeWhiteboardEngine();
    board.upsertElement(stroke('b'));
    board.upsertElement(stroke('a'));
    expect(board.hitTestElement(0, 0)?.id).toBe('b');
  });

  it('never resurrects an evicted stroke after erasing a newer one and receiving a late snapshot', () => {
    const board = new CollaborativeWhiteboardEngine();
    board.upsertElement(stroke('old'));
    const before = board.exportSnapshot();
    for (let i = 0; i < MAX_WB_ELEMENTS; i++) {
      board.upsertElement({ ...stroke(String(i)), createdAt: 100 + i });
    }
    expect(board.getElement('old')).toBeNull();
    board.deleteElement('0');
    board.mergeSnapshot(before);
    expect(board.getElement('old')).toBeNull();
  });

  it('reconciles map removal independently of a concurrent drawing-only clear', () => {
    const board = new CollaborativeWhiteboardEngine();
    const remote = new CollaborativeWhiteboardEngine();
    board.setBackground({ id: 'bg', dataUrl: 'data:image/png;base64,AAAA', width: 64, height: 64, addedBy: 'a', ts: 20 });
    remote.mergeSnapshot(board.exportSnapshot());
    board.clearBoard();
    remote.upsertElement(stroke('stale'));
    remote.setBackground(null, 21);
    board.mergeSnapshot(remote.exportSnapshot());
    expect(board.getElementCount()).toBe(0);
    expect(board.getBackground()).toBeNull();
  });

  it('keeps the original stroke author when another peer reuses its ID', () => {
    const board = new CollaborativeWhiteboardEngine();
    board.upsertElement(stroke('line'));
    const unrelated = { ...stroke('line'), authorPeerId: 'b', points: [2, 2, 3, 3] };
    board.mergeSnapshot({ clearEpoch: 0, elements: [unrelated] });
    expect(board.getElement('line')).toEqual(stroke('line'));
    expect(board.upsertElement(unrelated)).toBe(false);
    expect(board.getElement('line')).toEqual(stroke('line'));
  });
});

describe('notepad conflicts after rejoining with the same identity', () => {
  it('resolves equal length edits and titles identically on both peers', () => {
    const a = new CollaborativeNotepadEngine();
    const b = new CollaborativeNotepadEngine();
    a.applyLocalContent('alpha', 'peer', 'A');
    b.applyLocalContent('bravo', 'peer', 'B');
    a.applyLocalTitle('alpha', 'peer');
    b.applyLocalTitle('bravo', 'peer');
    const left = a.exportSnapshot();
    const right = b.exportSnapshot();
    a.mergeSnapshot(right);
    b.mergeSnapshot(left);
    expect(a.getContent()).toBe(b.getContent());
    expect(a.getTitle()).toBe(b.getTitle());
  });

  it('requests a snapshot for conflicting same-author deltas but not for replays', () => {
    const a = new CollaborativeNotepadEngine();
    const b = new CollaborativeNotepadEngine();
    a.applyLocalContent('alpha', 'peer', 'A');
    const edit = b.applyLocalContent('bravo', 'peer', 'B')!;
    expect(a.applyRemoteDelta(edit)).toEqual({ applied: false, needsResync: true });
    a.mergeSnapshot(b.exportSnapshot());
    expect(a.applyRemoteDelta(edit)).toEqual({ applied: false, needsResync: false });
  });
});

function controller() {
  const listeners = new Map<string, (ev: unknown) => void>();
  const canvas = {
    dataset: {}, clientWidth: 100, clientHeight: 100,
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    addEventListener: (type: string, fn: (ev: unknown) => void) => listeners.set(type, fn),
    removeEventListener: () => {},
  };
  const element = {
    addEventListener() {}, removeEventListener() {}, setAttribute() {}, querySelectorAll: () => [],
    classList: { add() {}, remove() {}, toggle() {} }, style: { setProperty() {} },
  };
  const els = new Proxy({ wbCanvas: canvas }, { get: (obj, prop) => prop === 'wbCanvas' ? obj.wbCanvas : element });
  const packets: Record<string, unknown>[] = [];
  const rtc = {
    broadcast: (msg: Record<string, unknown>) => packets.push(structuredClone(msg)),
    getPeerMaxMessageSize: () => 16_384,
    sendToPeerById: vi.fn(),
    sendDataWithBackpressure: vi.fn(async (_peer: string, _msg: { chunk: string }) => true),
  };
  const board = createWhiteboardController({
    els, getRtc: () => rtc, state: { joined: true, peerId: 'a', profile: { name: 'A' } },
    isDestroyed: () => false, toast: vi.fn(),
  } as unknown as WhiteboardControllerDeps);
  const snapshot = () => {
    board.handleP2PMessage('b', { type: 'wb-sync-req' });
    const chunk = rtc.sendDataWithBackpressure.mock.lastCall![1].chunk;
    return JSON.parse(chunk) as WhiteboardSnapshot;
  };
  return { board, rtc, packets, snapshot, listeners };
}

describe('overlap between reliable drawing batches and late-join snapshots', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('repairs a gap with a single targeted request and forgets it on room change', () => {
    vi.stubGlobal('window', new EventTarget());
    const sender = controller();
    const receiver = controller();
    const gap = { type: 'wb-stroke-pts', id: 'line', pointOffset: 2, pts: [10, 0] };
    const complete = { ...stroke('line'), points: [0, 0, 5, 0, 10, 0] };
    try {
      sender.board.handleP2PMessage('a', { type: 'wb-elem-upsert', element: complete });
      sender.board.handleP2PMessage('a', { type: 'wb-elem-upsert', element: stroke('other') });
      receiver.board.handleP2PMessage('a', { type: 'wb-elem-upsert', element: stroke('line') });
      receiver.board.handleP2PMessage('a', gap);
      receiver.board.handleP2PMessage('a', gap);
      expect(receiver.snapshot().elements).toEqual([stroke('line')]);
      expect(receiver.rtc.sendToPeerById).toHaveBeenCalledTimes(1);
      const request = receiver.rtc.sendToPeerById.mock.lastCall![1];
      sender.board.handleP2PMessage('b', request);
      const repair = sender.rtc.sendDataWithBackpressure.mock.lastCall![1];
      receiver.board.handleP2PMessage('a', repair);
      expect(receiver.snapshot().elements).toEqual([complete]);
      receiver.board.resetRoom();
      receiver.board.handleP2PMessage('a', gap);
      expect(receiver.rtc.sendToPeerById).toHaveBeenCalledTimes(2);
    } finally {
      sender.board.destroy();
      receiver.board.destroy();
    }
  });

  it('never appends points covered by a snapshot twice and still accepts legacy batches', () => {
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const sender = controller();
    const receiver = controller();
    try {
      sender.board.setPanelOpen(true);
      const pointer = { button: 0, pointerId: 1, clientX: 50, clientY: 50 };
      sender.listeners.get('pointerdown')!(pointer);
      sender.listeners.get('pointermove')!({ ...pointer, clientX: 55 });
      const initial = sender.snapshot();
      receiver.board.handleP2PMessage('a', {
        type: 'wb-sync-chunk', txId: 'late', total: 1, index: 0, chunk: JSON.stringify(initial),
      });
      sender.listeners.get('pointermove')!({ ...pointer, clientX: 60 });
      sender.listeners.get('pointerup')!(pointer);
      const batches = sender.packets.filter((pkt) => pkt.type === 'wb-stroke-pts');
      expect(batches.length).toBeGreaterThan(0);
      for (const batch of [...batches, ...batches]) receiver.board.handleP2PMessage('a', batch);
      expect(receiver.snapshot().elements).toEqual(sender.snapshot().elements);
      receiver.board.handleP2PMessage('a', { type: 'wb-stroke-pts', id: initial.elements[0]!.id, pts: [15, 0] });
      expect(receiver.snapshot().elements[0]).toMatchObject({ points: [0, 0, 5, 0, 10, 0, 15, 0] });
    } finally {
      sender.board.destroy();
      receiver.board.destroy();
    }
  });
});
