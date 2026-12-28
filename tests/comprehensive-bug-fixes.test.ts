import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { formatMessageText, RTCMesh, type RTCPeerProfile } from '../packages/core/src/index.js';
import {
  decryptIdentityBackup,
  encryptIdentityBackup,
  generateEd25519KeyPair,
  isValidDmChannelId,
  isValidImageDataUrl,
  isValidReactionEmoji,
  MAX_MESSAGE_IMAGE_LENGTH,
  PROTOCOL_VERSION,
  validateChatMessage,
} from '../packages/protocol/src/index.js';
import { WebPlatformBridge } from '../packages/platform/src/web.js';

describe('Comprehensive Bug Audit — Regression Suite', () => {
  it('formatMessageText keeps URLs with * and ~ intact and trims trailing punctuation safely', () => {
    const htmlTilde = formatMessageText('Veja https://example.com/~user/a~b e ~~tachado~~');
    expect(htmlTilde).toContain(
      '<a class="msg-link" href="https://example.com/~user/a~b" target="_blank" rel="noopener noreferrer">https://example.com/~user/a~b</a>'
    );
    expect(htmlTilde).toContain('<del>tachado</del>');
    expect(htmlTilde).not.toContain('href="https://example.com/<del>');

    const htmlStar = formatMessageText('Link https://site.org/foo*bar*baz e *italico*');
    expect(htmlStar).toContain('href="https://site.org/foo*bar*baz"');
    expect(htmlStar).toContain('<em>italico</em>');

    const htmlPunct = formatMessageText('Confira (https://ridisc.app/docs), ok!');
    expect(htmlPunct).toContain('(<a class="msg-link" href="https://ridisc.app/docs"');
    expect(htmlPunct).toContain('</a>), ok!');

    // Balanced parentheses inside Wikipedia-style URLs must be preserved
    const htmlWiki = formatMessageText('https://en.wikipedia.org/wiki/Rust_(programming_language).');
    expect(htmlWiki).toContain('href="https://en.wikipedia.org/wiki/Rust_(programming_language)"');
    expect(htmlWiki).toContain('</a>.');
  });

  it('protocol validation blocks SVG XSS images, bare dm_ channels, and invalid reaction emojis', () => {
    const svg = 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+';
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    expect(isValidImageDataUrl(svg, MAX_MESSAGE_IMAGE_LENGTH)).toBe(false);
    expect(isValidImageDataUrl(png, MAX_MESSAGE_IMAGE_LENGTH)).toBe(true);

    const peerA = '12D3KooWD4fx1Bce8TDDaRTa46PCkHQ1aqjiJVmmJouUFWon6fk9';
    const peerB = '12D3KooWMoyK9jF3yEK6YLGJ2bwq3U8MFREdD8XFv8XVuDPRrNSY';
    expect(isValidDmChannelId(`dm_${peerA}__${peerB}`)).toBe(true);
    expect(isValidDmChannelId('dm_')).toBe(false);
    expect(isValidDmChannelId('dm_onlyonepeer')).toBe(false);
    expect(isValidDmChannelId('dm_ab__cd')).toBe(false);
    expect(isValidDmChannelId(`dm_${peerA}__${peerB}__extra`)).toBe(false);

    const baseMsg = {
      id: 'm_1',
      channelId: `dm_${peerA}__${peerB}`,
      communityId: null,
      peerId: peerA,
      toPeerId: peerB,
      name: 'Alice',
      color: '#5865f2',
      avatar: null,
      text: 'oi',
      image: png,
      audio: null,
      file: null,
      replyTo: null,
      reactions: {},
      ts: Date.now(),
    };
    expect(validateChatMessage(baseMsg)).toBe(true);
    expect(validateChatMessage({ ...baseMsg, image: svg })).toBe(false);
    expect(validateChatMessage({ ...baseMsg, channelId: 'dm_onlyone' })).toBe(false);

    expect(isValidReactionEmoji('🔥')).toBe(true);
    expect(isValidReactionEmoji('❤️')).toBe(true);
    expect(isValidReactionEmoji('')).toBe(false);
    expect(isValidReactionEmoji('   ')).toBe(false);
    expect(isValidReactionEmoji('x'.repeat(33))).toBe(false);
    expect(isValidReactionEmoji('a\x00b')).toBe(false);
  });

  it('RTCMesh accepts initial DataChannel state after peer restart, caps pendingCandidates, and cleans handlers on removePeer', async () => {
    class MockDataChannel {
      label: string;
      readyState = 'open';
      binaryType = 'arraybuffer';
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      sent: string[] = [];
      constructor(label: string) {
        this.label = label;
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 'closed';
      }
      addEventListener() {}
      removeEventListener() {}
    }

    class MockPC {
      signalingState = 'stable';
      connectionState = 'connected';
      iceConnectionState = 'connected';
      remoteDescription: RTCSessionDescriptionInit | null = null;
      localDescription: RTCSessionDescriptionInit | null = null;
      onnegotiationneeded: (() => void) | null = null;
      onsignalingstatechange: (() => void) | null = null;
      onicecandidate: ((e: unknown) => void) | null = null;
      oniceconnectionstatechange: (() => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      ondatachannel: ((e: { channel: MockDataChannel }) => void) | null = null;
      ontrack: ((e: unknown) => void) | null = null;
      createDataChannel(label: string) {
        return new MockDataChannel(label);
      }
      getReceivers() {
        return [];
      }
      getTransceivers() {
        return [];
      }
      addTrack() {
        return {
          track: null,
          getParameters: () => ({ encodings: [{}] }),
          setParameters: async () => {},
          replaceTrack: async () => {},
        };
      }
      removeTrack() {}
      close() {
        this.signalingState = 'closed';
        this.connectionState = 'closed';
      }
    }

    const prevPC = globalThis.RTCPeerConnection;
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = MockPC;

    try {
      const updates: Array<RTCPeerProfile | null> = [];
      const mesh = new RTCMesh({
        localPeerId: 'peer_zzz',
        signaling: { sendSignal: vi.fn() },
        getLocalProfile: () => ({
          peerId: 'peer_zzz',
          name: 'Local',
          color: '#5865f2',
          avatar: null,
          voiceChannel: 'voz-principal',
          muted: false,
          deafened: false,
          screenSharing: false,
          micAvailable: true,
          stateSeq: 500,
        }),
        onPeerStateChange: (_pid, prof) => updates.push(prof),
      });

      const entry = mesh.ensurePeer('peer_aaa', {
        name: 'AliceOld',
        stateSeq: 99_999,
        voiceChannel: null,
      });

      // Simulate freshly opened DataChannel after remote peer restarted with lower stateSeq = 2
      const dc = entry.dc as unknown as MockDataChannel;
      expect(dc).toBeTruthy();
      dc.onmessage?.({
        data: JSON.stringify({
          type: 'state',
          profile: {
            peerId: 'peer_aaa',
            name: 'AliceRestarted',
            color: '#23a55a',
            avatar: null,
            voiceChannel: 'voz-principal',
            muted: false,
            deafened: false,
            screenSharing: true,
            micAvailable: true,
            stateSeq: 2,
          },
        }),
      } as MessageEvent);

      expect(updates.length).toBe(1);
      expect(updates[0]?.name).toBe('AliceRestarted');
      expect(updates[0]?.screenSharing).toBe(true);
      expect(updates[0]?.stateSeq).toBe(2);

      // Subsequent stale packet (stateSeq 1 < 2) MUST be ignored
      dc.onmessage?.({
        data: JSON.stringify({
          type: 'state',
          profile: {
            peerId: 'peer_aaa',
            name: 'AliceStale',
            stateSeq: 1,
          },
        }),
      } as MessageEvent);
      expect(updates.length).toBe(1);

      // Pending ICE candidate flood must be bounded at 128
      for (let i = 0; i < 200; i += 1) {
        await mesh.handleSignal('peer_aaa', {
          type: 'candidate',
          candidate: { candidate: `cand_${i}`, sdpMLineIndex: 0 },
        });
      }
      expect((entry as unknown as { pendingCandidates: unknown[] }).pendingCandidates.length).toBe(128);

      // removePeer must detach all RTCPeerConnection callbacks to prevent leaks
      const pc = entry.pc as unknown as MockPC;
      mesh.removePeer('peer_aaa');
      expect(pc.onicecandidate).toBeNull();
      expect(pc.ontrack).toBeNull();
      expect(pc.ondatachannel).toBeNull();
      expect(pc.onnegotiationneeded).toBeNull();
      mesh.destroy();
    } finally {
      (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = prevPC;
    }
  });

  it('GTCRN worklet stops feeding worker when disabled and worker disposes replaced ONNX tensors', () => {
    const workletSrc = readFileSync(resolve(process.cwd(), 'public/js/gtcrn-worklet.js'), 'utf8');
    const workerSrc = readFileSync(resolve(process.cwd(), 'public/js/gtcrn-worker.js'), 'utf8');
    expect(workletSrc).toContain('if (!this.workerPort || !this.enabled) return;');
    expect(workletSrc).toContain("this.workerPort.postMessage({ type: 'reset' });");
    expect(workerSrc).toContain('function disposeTensorSafe(');
    expect(workerSrc).toContain('disposeTensorSafe(prevConv);');
    expect(workerSrc).toContain('disposeTensorSafe(enhTensor);');
  });

  it('PBKDF2 identity backup rejects excessive iterations (> 2_000_000) to prevent CPU DoS', async () => {
    const kp = await generateEd25519KeyPair();
    const plaintext = {
      version: PROTOCOL_VERSION,
      secretKeyHex: kp.seedHex,
      publicKeyHex: kp.publicKeyHex,
      peerId: kp.peerId,
      profile: {
        peerId: kp.peerId,
        publicKeyHex: kp.publicKeyHex,
        name: 'Alice',
        color: '#5865f2',
        avatar: null,
        updatedAt: Date.now(),
      },
    };
    await expect(encryptIdentityBackup(plaintext, 'secret123', 5_000_000)).rejects.toThrow();

    const validBackup = await encryptIdentityBackup(plaintext, 'secret123', 10_000);
    await expect(
      decryptIdentityBackup({ ...validBackup, iterations: 99_999_999 }, 'secret123')
    ).rejects.toThrow();
  });

  it('WebPlatformBridge routes receiver DM reactions to the sender (never self) and uses epoch-scaled stateSeq', async () => {
    const busName = `ridisc_test_react_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const alice = new WebPlatformBridge({
      profileId: `alice_${Date.now()}`,
      signalEndpoint: null,
      broadcastChannelName: busName,
    });
    const bob = new WebPlatformBridge({
      profileId: `bob_${Date.now()}`,
      signalEndpoint: null,
      broadcastChannelName: busName,
    });
    try {
      const aId = await alice.init();
      const bId = await bob.init();
      const presence = await alice.updateVoiceState({
        communityId: null,
        voiceChannel: null,
        muted: false,
        deafened: false,
        screenSharing: false,
        micAvailable: true,
      });
      expect(presence.stateSeq).toBeGreaterThan(1_000_000_000);

      const receivedReactions: Array<{ id: string; toPeerId: string | null; emoji: string }> = [];
      alice.on('message-reaction', (ev) => {
        receivedReactions.push({ id: ev.id, toPeerId: ev.toPeerId, emoji: ev.emoji });
      });

      const dmChannel = `dm_${[aId.peerId, bId.peerId].sort().join('__')}`;
      const dmMsg = await alice.sendChatMessage({
        channelId: dmChannel,
        communityId: null,
        toPeerId: bId.peerId,
        text: 'DM privada web',
      });

      // Wait briefly for BroadcastChannel delivery to Bob
      await new Promise((r) => setTimeout(r, 40));

      // Bob reacts to Alice's DM -> target MUST be Alice (`aId.peerId`), NOT Bob!
      const updated = await bob.toggleReaction({
        id: dmMsg.id,
        channelId: dmChannel,
        communityId: null,
        toPeerId: aId.peerId,
        emoji: '🔥',
      });
      expect(updated?.reactions['🔥']).toContain(bId.peerId);

      await new Promise((r) => setTimeout(r, 40));
      expect(receivedReactions.some((r) => r.id === dmMsg.id && r.toPeerId === aId.peerId && r.emoji === '🔥')).toBe(
        true
      );

      // Invalid reaction emoji must be rejected
      const badReact = await bob.toggleReaction({
        id: dmMsg.id,
        channelId: dmChannel,
        communityId: null,
        toPeerId: aId.peerId,
        emoji: '   ',
      });
      expect(badReact).toBeNull();
    } finally {
      await alice.destroy();
      await bob.destroy();
    }
  });
});
