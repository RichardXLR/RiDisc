import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CollaborativeNotepadEngine,
  CollaborativeWhiteboardEngine,
  computeSyncedPlaybackTime,
  computeTextDelta,
  computeWatchPartyPllRate,
  parseWatchPartyUrl,
  shouldResyncPlaybackClock,
  shouldResyncYouTubeClock,
  transformCursorPosition,
  type WhiteboardShapeElement,
  type WhiteboardStrokeElement,
  type WhiteboardTextElement,
} from '../packages/core/src/index.js';
import {
  DOMAIN_ROOM_AUTH_V1,
  buildRoomWatchPartyCanonical,
  buildRoomWatchPartyGrantCanonical,
  generateEd25519KeyPair,
  signEd25519Bytes,
  utf8Encode,
  verifyAuthorizedWatchPartyState,
  verifyRoomWatchPartyGrant,
  verifyRoomWatchPartyState,
  type RoomWatchPartyGrant,
  type RoomWatchPartyState,
} from '../packages/protocol/src/index.js';
import { renderAppTemplate } from '../packages/ui/src/template.js';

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

describe('Watch Party P2P, Infinite Collaborative Whiteboard & Shared Notepad (v2.5)', () => {
  it('verifies Ed25519-signed RoomWatchPartyState and rejects forged, tampered, or unsafe URLs', async () => {
    const owner = await makeEd25519Actor();
    const member = await makeEd25519Actor();
    const now = Date.now();

    const unsignedLocal = {
      version: 1 as const,
      roomId: 'room-wp',
      roomSessionId: 'sess-wp-1',
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      active: true,
      sourceKind: 'local-file' as const,
      title: 'filme-4k-sem-perda.mp4',
      url: null,
      youtubeId: null,
      fileMeta: {
        id: 'wp_abc123',
        name: 'filme-4k-sem-perda.mp4',
        size: 524_288_000,
        mime: 'video/mp4',
        ownerPeerId: owner.peerId,
      },
      paused: false,
      currentTime: 42.5,
      playbackRate: 1.0,
      updatedAt: now,
      seq: 1,
    };

    const sig = await owner.signRoomAuthPayload(buildRoomWatchPartyCanonical(unsignedLocal));
    const signed: RoomWatchPartyState = { ...unsignedLocal, signatureHex: sig };
    const expected = {
      roomId: 'room-wp',
      roomSessionId: 'sess-wp-1',
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      nowMs: now,
    };

    expect(await verifyRoomWatchPartyState(signed, expected)).toBe(true);
    // Tampering with paused or currentTime fails Ed25519 check
    expect(await verifyRoomWatchPartyState({ ...signed, paused: true }, expected)).toBe(false);
    expect(await verifyRoomWatchPartyState({ ...signed, currentTime: 99 }, expected)).toBe(false);
    // Forging as a non-owner member fails
    const forgedSig = await member.signRoomAuthPayload(buildRoomWatchPartyCanonical(unsignedLocal));
    expect(await verifyRoomWatchPartyState({ ...unsignedLocal, signatureHex: forgedSig }, expected)).toBe(false);
    // Unsafe URL schemes are rejected even if signed
    const unsafeUnsigned = {
      ...unsignedLocal,
      sourceKind: 'direct-url' as const,
      fileMeta: null,
      url: 'javascript:alert(1)',
      seq: 2,
    };
    const unsafeSig = await owner.signRoomAuthPayload(buildRoomWatchPartyCanonical(unsafeUnsigned));
    expect(await verifyRoomWatchPartyState({ ...unsafeUnsigned, signatureHex: unsafeSig }, expected)).toBe(false);
  });

  it('parses Watch Party YouTube / Direct HTTPS URLs safely and computes drift-compensated playback time', () => {
    expect(parseWatchPartyUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toEqual({
      kind: 'youtube',
      youtubeId: 'dQw4w9WgXcQ',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      title: 'YouTube (dQw4w9WgXcQ)',
    });
    expect(parseWatchPartyUrl('https://youtu.be/dQw4w9WgXcQ?t=42')?.kind).toBe('youtube');
    expect(parseWatchPartyUrl('https://youtube.com/shorts/dQw4w9WgXcQ')?.kind).toBe('youtube');
    expect(parseWatchPartyUrl('https://cdn.example.com/clips/raid-boss.mp4')).toEqual({
      kind: 'direct-url',
      url: 'https://cdn.example.com/clips/raid-boss.mp4',
      title: 'raid-boss.mp4',
    });

    // Reject dangerous / non-http schemes
    expect(parseWatchPartyUrl('javascript:alert(1)')).toBeNull();
    expect(parseWatchPartyUrl('file:///C:/movie.mp4')).toBeNull();
    expect(parseWatchPartyUrl('data:video/mp4;base64,AAAA')).toBeNull();
    expect(parseWatchPartyUrl('not a url')).toBeNull();

    // Clock drift math
    const t0 = 1_000_000;
    expect(
      computeSyncedPlaybackTime(
        { paused: false, currentTime: 10, playbackRate: 1.5, updatedAt: t0 },
        t0 + 4000
      )
    ).toBeCloseTo(16.0, 3);
    expect(
      computeSyncedPlaybackTime(
        { paused: true, currentTime: 10, playbackRate: 1.5, updatedAt: t0 },
        t0 + 4000
      )
    ).toBe(10);

    expect(shouldResyncPlaybackClock(10.2, 10.4, false)).toBe(false);
    expect(shouldResyncPlaybackClock(10.0, 10.9, false)).toBe(true);
    expect(shouldResyncPlaybackClock(10.0, 10.25, true)).toBe(true);
  });

  it('synchronizes Infinite Collaborative Whiteboard across peers without owner lock (strokes, shapes, text, eraser, per-user undo, clearEpoch & snapshot)', () => {
    const boardA = new CollaborativeWhiteboardEngine();
    const boardB = new CollaborativeWhiteboardEngine();

    const strokeA: WhiteboardStrokeElement = {
      id: 's_a1',
      kind: 'pen',
      authorPeerId: 'peer-A',
      authorName: 'Alice',
      color: '#ef4444',
      width: 4,
      createdAt: 1000,
      clearEpoch: 0,
      points: [0, 0, 50, 50],
    };
    const arrowB: WhiteboardShapeElement = {
      id: 'h_b1',
      kind: 'arrow',
      authorPeerId: 'peer-B',
      authorName: 'Bob',
      color: '#22c55e',
      width: 3,
      createdAt: 1010,
      clearEpoch: 0,
      x1: 100,
      y1: 100,
      x2: 240,
      y2: 100,
    };
    const textA: WhiteboardTextElement = {
      id: 't_a2',
      kind: 'text',
      authorPeerId: 'peer-A',
      authorName: 'Alice',
      color: '#f8fafc',
      width: 3,
      createdAt: 1020,
      clearEpoch: 0,
      x: 150,
      y: 80,
      text: 'Bomb A',
      fontSize: 20,
    };

    expect(boardA.upsertElement(strokeA)).toBe(true);
    expect(boardA.appendStrokePoints('s_a1', [100, 100, 140, 120])).toBe(true);
    expect(boardA.upsertElement(arrowB)).toBe(true);
    expect(boardA.upsertElement(textA)).toBe(true);

    // Late joiner B merges snapshot from A
    expect(boardB.mergeSnapshot(boardA.exportSnapshot())).toBe(true);
    expect(boardB.getElementCount()).toBe(3);

    // Hit-test eraser finds Bob's arrow accurately
    const hit = boardB.hitTestElement(170, 102, 10);
    expect(hit?.id).toBe('h_b1');

    // Per-author Undo by Alice ONLY removes Alice's latest element (textA), keeping Bob's arrow!
    const undone = boardA.undoLastByAuthor('peer-A');
    expect(undone).toBe('t_a2');
    expect(boardA.getElement('h_b1')).not.toBeNull();

    // Tombstone prevents deleted element from resurrecting when merging older snapshot
    expect(boardA.mergeSnapshot(boardB.exportSnapshot())).toBe(false);
    expect(boardA.getElement('t_a2')).toBeNull();

    // Clear advances clearEpoch and rejects stale pre-clear elements
    const nextEpoch = boardA.clearBoard();
    expect(nextEpoch).toBe(1);
    expect(boardA.getElementCount()).toBe(0);
    expect(boardA.upsertElement(strokeA)).toBe(false);
    expect(boardB.mergeSnapshot(boardA.exportSnapshot())).toBe(true);
    expect(boardB.getElementCount()).toBe(0);
  });

  it('synchronizes Shared Collaborative Notepad with minimal delta ops, cursor preservation, title LWW & late-join snapshot', () => {
    const noteA = new CollaborativeNotepadEngine();
    const noteB = new CollaborativeNotepadEngine();

    // Peer A types initial strategy notes
    const pkt1 = noteA.applyLocalContent('Mapa Mirage:\n- Smoke CT\n- Flash A', 'peer-A', 'Alice');
    expect(pkt1).not.toBeNull();
    const resB1 = noteB.applyRemoteDelta(pkt1!);
    expect(resB1.applied).toBe(true);
    expect(resB1.needsResync).toBe(false);
    expect(noteB.getContent()).toBe(noteA.getContent());

    // Peer B has caret at the end of "- Flash A" (index 33); Peer A inserts a line ABOVE at index 0!
    const cursorBefore = noteB.getContent().length;
    const pkt2 = noteA.applyLocalContent('ROUND 1\nMapa Mirage:\n- Smoke CT\n- Flash A', 'peer-A', 'Alice');
    expect(pkt2?.delta).toEqual({ pos: 0, delCount: 0, insert: 'ROUND 1\n' });

    const resB2 = noteB.applyRemoteDelta(pkt2!, { start: cursorBefore, end: cursorBefore });
    expect(resB2.applied).toBe(true);
    expect(resB2.needsResync).toBe(false);
    expect(noteB.getContent()).toBe('ROUND 1\nMapa Mirage:\n- Smoke CT\n- Flash A');
    // Peer B's cursor shifted cleanly by +"ROUND 1\n".length (8) so it stays anchored!
    expect(resB2.nextSelection).toEqual({ start: cursorBefore + 8, end: cursorBefore + 8 });

    // Shared title sync
    const titleUpdate = noteB.applyLocalTitle('Call Tática Mirage', 'peer-B');
    expect(titleUpdate).not.toBeNull();
    expect(noteA.applyRemoteTitle(titleUpdate!)).toBe(true);
    expect(noteA.getTitle()).toBe('Call Tática Mirage');

    // Late joiner C merges full snapshot cleanly
    const noteC = new CollaborativeNotepadEngine();
    expect(noteC.mergeSnapshot(noteA.exportSnapshot())).toBe(true);
    expect(noteC.getTitle()).toBe('Call Tática Mirage');
    expect(noteC.getContent()).toBe('ROUND 1\nMapa Mirage:\n- Smoke CT\n- Flash A');

    // Pure delta + cursor helper edge cases
    const d = computeTextDelta('abc def', 'abc XYZ def')!;
    expect(transformCursorPosition(2, d)).toBe(2);
    expect(transformCursorPosition(7, d)).toBe(11);
  });

  it('wires Watch Party, Whiteboard & Shared Notepad in template + CSP while preserving styles.css SHA-256 and zero @tauri-apps leaks', () => {
    const html = renderAppTemplate();
    expect(html).toContain('id="room-tools-bar"');
    expect(html).toContain('id="btn-vc-watchparty"');
    expect(html).toContain('id="btn-vc-whiteboard"');
    expect(html).toContain('id="btn-vc-notepad"');
    expect(html).toContain('id="watch-party-panel"');
    expect(html).toContain('id="whiteboard-panel"');
    expect(html).toContain('id="notepad-panel"');
    expect(html).toContain('id="wb-canvas"');
    expect(html).toContain('id="notepad-textarea"');
    expect(html).toContain('data-wb-tool="arrow"');
    expect(html).toContain('data-wb-tool="laser"');

    // Clean layout contract: bottom voice dock has ONLY primary call controls; secondary tools live in topbar
    const voiceDockSlice = html.slice(
      html.indexOf('id="voice-controls-bar"'),
      html.indexOf('</section>', html.indexOf('id="voice-controls-bar"'))
    );
    expect(voiceDockSlice).toContain('id="btn-vc-mute"');
    expect(voiceDockSlice).toContain('id="btn-vc-deafen"');
    expect(voiceDockSlice).toContain('id="btn-vc-camera"');
    expect(voiceDockSlice).toContain('id="btn-vc-screen"');
    expect(voiceDockSlice).toContain('id="btn-vc-leave"');
    expect(voiceDockSlice).not.toContain('id="btn-vc-soundboard"');
    expect(voiceDockSlice).not.toContain('id="btn-vc-watchparty"');
    expect(voiceDockSlice).not.toContain('id="btn-vc-whiteboard"');
    expect(voiceDockSlice).not.toContain('id="btn-vc-notepad"');
    expect(voiceDockSlice).not.toContain('id="btn-vc-sidechat"');

    const tauriConf = JSON.parse(
      readFileSync(resolve(process.cwd(), 'apps/desktop/src-tauri/tauri.conf.json'), 'utf8')
    ) as { app: { security: { csp: string } } };
    expect(tauriConf.app.security.csp).toContain("media-src 'self' data: blob: http://127.0.0.1:* http://localhost:* https:");
    expect(tauriConf.app.security.csp).toContain('frame-src https://www.youtube-nocookie.com https://www.youtube.com');

    // Hard invariants
    const stylesHash = createHash('sha256')
      .update(readFileSync(resolve(process.cwd(), 'packages/ui/src/styles.css')))
      .digest('hex')
      .toUpperCase();
    expect(stylesHash).toBe('9121B7CDA02C6D09C730C19F95718134B820D89C97BECA0FE0ABA76CFABDFBAB');

    for (const rel of [
      'packages/ui/src/controllers/watch-party-controller.ts',
      'packages/ui/src/controllers/whiteboard-controller.ts',
      'packages/ui/src/controllers/notepad-controller.ts',
      'packages/core/src/collab-workspace.ts',
    ]) {
      const src = readFileSync(resolve(process.cwd(), rel), 'utf8');
      expect(src).not.toContain('@tauri-apps/');
    }

    // Regression guard: roomSessionCtrl MUST be initialized BEFORE roomModCtrl & watchPartyCtrl
    // so synchronous init (e.g. watchPartyCtrl renderUi -> getActiveRoomAuth) can never hit TDZ!
    const appCtrlSrc = readFileSync(
      resolve(process.cwd(), 'packages/ui/src/app-controller.ts'),
      'utf8'
    );
    const roomSessionIdx = appCtrlSrc.indexOf('const roomSessionCtrl = createRoomSessionController(');
    const roomModIdx = appCtrlSrc.indexOf('const roomModCtrl = createRoomModerationController(');
    const watchPartyIdx = appCtrlSrc.indexOf('const watchPartyCtrl = createWatchPartyController(');
    expect(roomSessionIdx).toBeGreaterThan(0);
    expect(roomModIdx).toBeGreaterThan(roomSessionIdx);
    expect(watchPartyIdx).toBeGreaterThan(roomSessionIdx);
  });

  it('handles Watch Party malformed % URLs, Whiteboard stale clears/background tombstones, and Notepad NaN/out-of-order rev regressions', () => {
    // 1. Watch Party URL with raw '%' must NOT throw URIError
    const pctUrl = parseWatchPartyUrl('https://cdn.example.com/videos/100%_raw_clip.mp4');
    expect(pctUrl).not.toBeNull();
    expect(pctUrl?.kind).toBe('direct-url');
    expect(pctUrl?.title).toContain('100%');

    // 2. Whiteboard stale/duplicate clearBoard(oldEpoch) MUST NOT bump epoch or wipe newer strokes
    const wb = new CollaborativeWhiteboardEngine();
    expect(wb.clearBoard(1)).toBe(1);
    const newerStroke: WhiteboardStrokeElement = {
      id: 's_after_clear',
      kind: 'pen',
      authorPeerId: 'peer-A',
      authorName: 'Alice',
      color: '#38bdf8',
      width: 3,
      createdAt: 2000,
      clearEpoch: 1,
      points: [10, 10, 60, 60],
    };
    expect(wb.upsertElement(newerStroke)).toBe(true);
    // Stale/duplicate clear at epoch 1 or 0 must be ignored!
    expect(wb.clearBoard(1)).toBe(1);
    expect(wb.clearBoard(0)).toBe(1);
    expect(wb.getElement('s_after_clear')).not.toBeNull();

    // Whiteboard background tombstone prevents cleared map from resurrecting on reconnect snapshot
    const wbPeer = new CollaborativeWhiteboardEngine();
    wb.setBackground(
      { id: 'bg-dust2', dataUrl: 'data:image/png;base64,AAAA', width: 800, height: 600, addedBy: 'Alice', ts: 1000 },
      1000
    );
    expect(wbPeer.mergeSnapshot(wb.exportSnapshot())).toBe(true);
    expect(wbPeer.getBackground()?.id).toBe('bg-dust2');
    // Now wb clears the background at ts=2000
    wb.setBackground(null, 2000);
    expect(wb.getBackground()).toBeNull();
    // Stale snapshot from wbPeer (ts=1000) MUST NOT resurrect Dust2 on wb!
    wb.mergeSnapshot(wbPeer.exportSnapshot());
    expect(wb.getBackground()).toBeNull();
    // Newer snapshot from wb (ts=2000) clears Dust2 on wbPeer!
    expect(wbPeer.mergeSnapshot(wb.exportSnapshot())).toBe(true);
    expect(wbPeer.getBackground()).toBeNull();

    // 3. Notepad rejects NaN/invalid rev without bricking state & never inflates rev above pkt.rev on mismatch
    const note = new CollaborativeNotepadEngine();
    const p1 = note.applyLocalContent('Linha 1', 'peer-A', 'Alice')!;
    expect(note.getRev()).toBe(1);

    const nanRes = note.applyRemoteDelta({
      ...p1,
      rev: Number.NaN,
    });
    expect(nanRes.applied).toBe(false);
    expect(note.getRev()).toBe(1);
    expect(note.getContent()).toBe('Linha 1');

    // Out-of-order late-join delta (rev 5 when local rev is 0) triggers needsResync WITHOUT inflating local rev
    const lateJoin = new CollaborativeNotepadEngine();
    const gapRes = lateJoin.applyRemoteDelta({
      opId: 'np_5_peerA_gap',
      rev: 5,
      baseHash: 'deadbeef',
      afterHash: 'cafebabe',
      delta: { pos: 20, delCount: 0, insert: 'fim' },
      authorPeerId: 'peer-A',
      authorName: 'Alice',
      ts: Date.now(),
    });
    expect(gapRes.applied).toBe(false);
    expect(gapRes.needsResync).toBe(true);
    expect(lateJoin.getRev()).toBe(0);
    expect(lateJoin.getContent()).toBe('');

    // Mismatched concurrent edit at rev 2 must NOT inflate rev to 3 (would poison room convergence)
    const mismatchRes = note.applyRemoteDelta({
      opId: 'np_2_peerB_mismatch',
      rev: 2,
      baseHash: 'mismatch_hash',
      afterHash: 'after_mismatch',
      delta: { pos: 0, delCount: 0, insert: 'X' },
      authorPeerId: 'peer-B',
      authorName: 'Bob',
      ts: Date.now(),
    });
    expect(mismatchRes.needsResync).toBe(true);
    expect(note.getRev()).toBeLessThanOrEqual(2);
  });

  it('enforces Ultra-Live v2.6 latency contracts: broadcast PLL micro-rate, tight YT sync, cached O(1) Whiteboard elements, zero-HoL ridisc-live DC & 0ms Watch Party playout', () => {
    // 1. Broadcast PLL micro-rate correction smoothly locks 35ms..280ms drift without hard seeks
    expect(computeWatchPartyPllRate(10.0, 10.02, 1.0, false)).toBe(1.0); // within 35ms deadband
    expect(computeWatchPartyPllRate(10.0, 10.18, 1.0, false)).toBeGreaterThan(1.0); // behind -> gentle speed-up
    expect(computeWatchPartyPllRate(10.0, 10.18, 1.0, false)).toBeLessThanOrEqual(1.075);
    expect(computeWatchPartyPllRate(10.18, 10.0, 1.0, false)).toBeLessThan(1.0); // ahead -> gentle slow-down
    expect(computeWatchPartyPllRate(10.18, 10.0, 1.0, false)).toBeGreaterThanOrEqual(0.925);
    expect(computeWatchPartyPllRate(10.0, 10.6, 1.0, false)).toBe(1.0); // > 280ms -> hard seek handles it
    expect(computeWatchPartyPllRate(10.0, 10.18, 1.0, true)).toBe(1.0); // paused -> base rate

    // 2. Tighter Watch Party HTML5 & YouTube drift lock thresholds
    expect(shouldResyncPlaybackClock(10.0, 10.32, false)).toBe(true); // > 0.28s
    expect(shouldResyncPlaybackClock(10.0, 10.15, true)).toBe(true); // > 0.12s paused
    expect(shouldResyncYouTubeClock(10.0, 10.52, false)).toBe(true); // > 0.45s YT playing
    expect(shouldResyncYouTubeClock(10.0, 10.25, true)).toBe(true); // > 0.22s YT paused

    // 3. CollaborativeWhiteboardEngine caches sorted elements in O(1) and invalidates cleanly on mutation
    const wb = new CollaborativeWhiteboardEngine();
    const s1: WhiteboardStrokeElement = {
      id: 's1',
      kind: 'pen',
      authorPeerId: 'p1',
      authorName: 'A',
      color: '#f8fafc',
      width: 3,
      createdAt: 200,
      clearEpoch: 0,
      points: [0, 0, 10, 10],
    };
    const s2: WhiteboardStrokeElement = {
      ...s1,
      id: 's2',
      createdAt: 100,
    };
    wb.upsertElement(s1);
    wb.upsertElement(s2);
    const ref1 = wb.getElements();
    const ref2 = wb.getElements();
    expect(ref1).toBe(ref2); // zero-allocation cached reference
    expect(ref1.map((e) => e.id)).toEqual(['s2', 's1']); // sorted by createdAt
    wb.deleteElement('s2');
    const ref3 = wb.getElements();
    expect(ref3).not.toBe(ref1);
    expect(ref3.map((e) => e.id)).toEqual(['s1']);

    // 4. Zero-HoL ridisc-live unordered DataChannel + 0ms Watch Party receiver playoutDelayHint wired in rtc.ts
    const rtcSrc = readFileSync(resolve(process.cwd(), 'packages/core/src/rtc.ts'), 'utf8');
    expect(rtcSrc).toContain("createDataChannel('ridisc-live'");
    expect(rtcSrc).toContain('broadcastRealtime(');
    expect(rtcSrc).toContain('const WATCH_PARTY_PLAYOUT_DELAY_SEC = 0;');
    expect(rtcSrc).toContain('applyReceiverLatencyHint(event.receiver, WATCH_PARTY_PLAYOUT_DELAY_SEC)');

    // 5. Template includes live multiplayer carets overlay inside Notepad
    const html = renderAppTemplate();
    expect(html).toContain('id="notepad-carets-layer"');
    expect(html).toContain('class="notepad-editor-wrap"');
  });

  it('allows any participant to request YouTube or local video in Watch Party ONLY with Ed25519 Owner authorization (rejecting spoofing/tampering)', async () => {
    const owner = await makeEd25519Actor();
    const member = await makeEd25519Actor();
    const attacker = await makeEd25519Actor();
    const now = Date.now();
    const expectedOwner = {
      roomId: 'room-wp-auth',
      roomSessionId: 'sess-wp-auth-1',
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      nowMs: now,
    };

    // 1. Owner signs a Watch Party Grant authorizing member for a specific YouTube video
    const ytUrl = 'https://www.youtube.com/watch?v=VsJeQWZqCpU';
    const unsignedYtGrant = {
      version: 1 as const,
      grantId: 'wpgrant_yt_1',
      roomId: expectedOwner.roomId,
      roomSessionId: expectedOwner.roomSessionId,
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      authorizedPeerId: member.peerId,
      authorizedPublicKeyHex: member.publicKeyHex,
      sourceKind: 'youtube' as const,
      title: 'YouTube',
      url: ytUrl,
      youtubeId: 'VsJeQWZqCpU',
      fileId: null,
      seq: 1,
      issuedAt: now,
      expiresAt: now + 3_600_000,
    };
    const ytGrantSig = await owner.signRoomAuthPayload(
      buildRoomWatchPartyGrantCanonical(unsignedYtGrant)
    );
    const signedYtGrant: RoomWatchPartyGrant = { ...unsignedYtGrant, signatureHex: ytGrantSig };
    expect(await verifyRoomWatchPartyGrant(signedYtGrant, expectedOwner)).toBe(true);

    // 2. Member signs Watch Party state for the approved YouTube video -> VALID
    const unsignedMemberYtState = {
      version: 1 as const,
      roomId: expectedOwner.roomId,
      roomSessionId: expectedOwner.roomSessionId,
      ownerPeerId: member.peerId,
      ownerPublicKeyHex: member.publicKeyHex,
      active: true,
      sourceKind: 'youtube' as const,
      title: 'YouTube',
      url: ytUrl,
      youtubeId: 'VsJeQWZqCpU',
      fileMeta: null,
      paused: false,
      currentTime: 12.5,
      playbackRate: 1.0,
      updatedAt: now + 500,
      seq: 1,
    };
    const memberYtState: RoomWatchPartyState = {
      ...unsignedMemberYtState,
      signatureHex: await member.signRoomAuthPayload(
        buildRoomWatchPartyCanonical(unsignedMemberYtState)
      ),
    };
    expect(await verifyAuthorizedWatchPartyState(memberYtState, signedYtGrant, expectedOwner)).toBe(true);

    // 3. Without Owner's grant, member's state MUST be rejected
    expect(await verifyAuthorizedWatchPartyState(memberYtState, null, expectedOwner)).toBe(false);

    // 4. Member tries to self-sign / forge an Owner grant -> REJECTED
    const forgedGrant: RoomWatchPartyGrant = {
      ...unsignedYtGrant,
      signatureHex: await member.signRoomAuthPayload(
        buildRoomWatchPartyGrantCanonical(unsignedYtGrant)
      ),
    };
    expect(await verifyRoomWatchPartyGrant(forgedGrant, expectedOwner)).toBe(false);
    expect(await verifyAuthorizedWatchPartyState(memberYtState, forgedGrant, expectedOwner)).toBe(false);

    // 5. Member tries to swap the approved YouTube video for a DIFFERENT unauthorized video -> REJECTED
    const swappedUnsigned = {
      ...unsignedMemberYtState,
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      youtubeId: 'dQw4w9WgXcQ',
    };
    const swappedState: RoomWatchPartyState = {
      ...swappedUnsigned,
      signatureHex: await member.signRoomAuthPayload(buildRoomWatchPartyCanonical(swappedUnsigned)),
    };
    expect(await verifyAuthorizedWatchPartyState(swappedState, signedYtGrant, expectedOwner)).toBe(false);

    // 6. Another peer (attacker) tries to reuse member's grant -> REJECTED
    const hijackedUnsigned = {
      ...unsignedMemberYtState,
      ownerPeerId: attacker.peerId,
      ownerPublicKeyHex: attacker.publicKeyHex,
    };
    const hijackedState: RoomWatchPartyState = {
      ...hijackedUnsigned,
      signatureHex: await attacker.signRoomAuthPayload(buildRoomWatchPartyCanonical(hijackedUnsigned)),
    };
    expect(await verifyAuthorizedWatchPartyState(hijackedState, signedYtGrant, expectedOwner)).toBe(false);

    // 7. Expired grant -> REJECTED
    expect(
      await verifyAuthorizedWatchPartyState(memberYtState, signedYtGrant, {
        ...expectedOwner,
        nowMs: now + 3_600_000 + 200_000,
      })
    ).toBe(false);

    // 8. Owner-authorized local video file from member -> VALID, and mismatched fileId -> REJECTED
    const unsignedFileGrant = {
      version: 1 as const,
      grantId: 'wpgrant_file_2',
      roomId: expectedOwner.roomId,
      roomSessionId: expectedOwner.roomSessionId,
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      authorizedPeerId: member.peerId,
      authorizedPublicKeyHex: member.publicKeyHex,
      sourceKind: 'local-file' as const,
      title: 'filme-do-membro.mp4',
      url: null,
      youtubeId: null,
      fileId: 'wp_member_file_1',
      seq: 2,
      issuedAt: now,
      expiresAt: now + 3_600_000,
    };
    const signedFileGrant: RoomWatchPartyGrant = {
      ...unsignedFileGrant,
      signatureHex: await owner.signRoomAuthPayload(
        buildRoomWatchPartyGrantCanonical(unsignedFileGrant)
      ),
    };
    const unsignedMemberFileState = {
      version: 1 as const,
      roomId: expectedOwner.roomId,
      roomSessionId: expectedOwner.roomSessionId,
      ownerPeerId: member.peerId,
      ownerPublicKeyHex: member.publicKeyHex,
      active: true,
      sourceKind: 'local-file' as const,
      title: 'filme-do-membro.mp4',
      url: null,
      youtubeId: null,
      fileMeta: {
        id: 'wp_member_file_1',
        name: 'filme-do-membro.mp4',
        size: 12_345_678,
        mime: 'video/mp4',
        ownerPeerId: member.peerId,
      },
      paused: false,
      currentTime: 0,
      playbackRate: 1.0,
      updatedAt: now + 500,
      seq: 1,
    };
    const memberFileState: RoomWatchPartyState = {
      ...unsignedMemberFileState,
      signatureHex: await member.signRoomAuthPayload(
        buildRoomWatchPartyCanonical(unsignedMemberFileState)
      ),
    };
    expect(await verifyAuthorizedWatchPartyState(memberFileState, signedFileGrant, expectedOwner)).toBe(true);

    const wrongFileUnsigned = {
      ...unsignedMemberFileState,
      fileMeta: { ...unsignedMemberFileState.fileMeta, id: 'wp_other_file' },
    };
    const wrongFileState: RoomWatchPartyState = {
      ...wrongFileUnsigned,
      signatureHex: await member.signRoomAuthPayload(buildRoomWatchPartyCanonical(wrongFileUnsigned)),
    };
    expect(await verifyAuthorizedWatchPartyState(wrongFileState, signedFileGrant, expectedOwner)).toBe(false);

    // 9. UI & controller contracts: every joined member sees upload/URL bar; Owner sees Autorizar/Recusar banner
    const html = renderAppTemplate();
    expect(html).toContain('id="wp-request-bar"');
    expect(html).toContain('id="btn-wp-request-cancel"');
    expect(html).toContain('id="wp-approval-banner"');
    expect(html).toContain('id="btn-wp-approval-accept"');
    expect(html).toContain('id="btn-wp-approval-reject"');

    const wpCtrlSrc = readFileSync(
      resolve(process.cwd(), 'packages/ui/src/controllers/watch-party-controller.ts'),
      'utf8'
    );
    expect(wpCtrlSrc).toContain("els.wpOwnerSetup.classList.toggle('hidden', !state.joined);");
    expect(wpCtrlSrc).toContain('verifyAuthorizedWatchPartyState');
    expect(wpCtrlSrc).toContain("type: 'watch-party-req'");
    expect(wpCtrlSrc).toContain("type: 'watch-party-req-decision'");
    expect(wpCtrlSrc).toContain("type: 'watch-party-grant'");
  });

  it('keeps Notepad strictly private (zero P2P sync, zero remote overwrites, private UI labels)', () => {
    const html = renderAppTemplate();
    expect(html).toContain('aria-label="Bloco de Notas Privado"');
    expect(html).toContain('value="Minhas Notas"');
    expect(html).toContain('<span>Privado · Só você vê</span>');
    expect(html).not.toContain('Bloco de Notas Compartilhado');
    expect(html).not.toContain('Sincronizado com a sala');

    const notepadSrc = readFileSync(
      resolve(process.cwd(), 'packages/ui/src/controllers/notepad-controller.ts'),
      'utf8'
    );
    expect(notepadSrc).not.toContain('broadcast(');
    expect(notepadSrc).not.toContain('broadcastRealtime(');
    expect(notepadSrc).not.toContain('sendToPeerById(');
    expect(notepadSrc).not.toContain('sendDataWithBackpressure(');
    expect(notepadSrc).toContain("type.startsWith('note-')");

    const proxySrc = readFileSync(
      resolve(process.cwd(), 'packages/ui/src/controllers/collab-lazy-proxies.ts'),
      'utf8'
    );
    const notepadProxySlice = proxySrc.slice(
      proxySrc.indexOf('createLazyNotepadController'),
      proxySrc.indexOf('createLazySoundboardController')
    );
    expect(notepadProxySlice).not.toContain('enqueueBounded(');
    expect(notepadProxySlice).toContain("return type.startsWith('note-');");
  });
});
