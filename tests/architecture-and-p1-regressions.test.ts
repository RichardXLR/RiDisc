import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  mergeSafePeerProfile,
  sanitizeRtcAvatar,
  sanitizeRtcColor,
  sanitizeRtcName,
  type RTCPeerProfile,
} from '../packages/core/src/rtc/types.ts';
import { enhanceSdp, rankVideoCodec } from '../packages/core/src/rtc/sdp.ts';
import {
  computeDeltaFps,
  computeDeltaKbps,
  computePlayoutDelayMs,
  formatCodecName,
} from '../packages/core/src/rtc/stats.ts';
import { LocalIdbV2Store } from '../packages/platform/src/web-idb.ts';
import { WebPlatformBridge } from '../packages/platform/src/web.ts';
import {
  ChatMessageListPatcher,
  computeChatMessageRowSignature,
  formatTypingBarText,
  renderChatHeaderBannerHtml,
  renderChatMessageRowHtml,
  renderMembersListHtml,
  type ChatRowRenderInput,
} from '../packages/ui/src/controllers/chat-renderers.ts';
import {
  renderScreenPresetsHtml,
  renderTheaterSwitcherHtml,
  renderVoiceStageGridHtml,
} from '../packages/ui/src/controllers/voice-stage-renderers.ts';
import {
  decodeDataUrlToBytes,
  formatAdaptiveQualityState,
  formatUptime,
  normalizeWaveformPeaks,
  resolveScreenPresetKey,
  sanitizeSafeColor,
  sanitizeSafeName,
} from '../packages/ui/src/controllers/storage-device.ts';
import type { ChatMessage } from '../packages/protocol/src/index.ts';
import { readText, repoPath } from './helpers.ts';

const SAMPLE_SDP = [
  'v=0',
  'o=- 1 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'c=IN IP4 0.0.0.0',
  'a=rtpmap:111 opus/48000/2',
  'a=fmtp:111 minptime=10;useinbandfec=1',
  'm=video 9 UDP/TLS/RTP/SAVPF 102',
  'c=IN IP4 0.0.0.0',
  'a=rtpmap:102 H264/90000',
  '',
].join('\r\n');

describe('P0 Latência Extrema: SDP Opus sem LBRR hold-off, Zero-B-frame codec ranking & rtc/stats', () => {
  it('enhanceSdp emite useinbandfec=0 em link limpo e useinbandfec=1 sob perda adaptativa', () => {
    const clean = enhanceSdp(SAMPLE_SDP, true, false);
    expect(clean).toContain('useinbandfec=0');
    expect(clean).toContain('minptime=10');
    expect(clean).toContain('ptime=10');
    expect(clean).toMatch(/^a=ptime:10$/m);
    expect(clean).toMatch(/^a=maxptime:10$/m);

    const lossy = enhanceSdp(SAMPLE_SDP, true, true);
    expect(lossy).toContain('useinbandfec=1');
  });

  it('rankVideoCodec prioriza estritamente H264 Constrained Baseline (42e0) -> 4200 -> VP8 antes de High/Main com B-frames', () => {
    const h264Cb = { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'packetization-mode=1;profile-level-id=42e01f' };
    const h264Base = { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'packetization-mode=1;profile-level-id=42001f' };
    const vp8 = { mimeType: 'video/VP8', clockRate: 90000 };
    const h264Main = { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'packetization-mode=1;profile-level-id=4d001f' };
    const h264High = { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'packetization-mode=1;profile-level-id=64001f' };
    const av1 = { mimeType: 'video/AV1', clockRate: 90000 };

    const ranked = [h264High, av1, h264Main, vp8, h264Base, h264Cb].sort(
      (a, b) => rankVideoCodec(a, 'screen') - rankVideoCodec(b, 'screen')
    );
    expect(ranked[0]).toBe(h264Cb);
    expect(ranked[1]).toBe(h264Base);
    expect(ranked[2]).toBe(vp8);
    expect(rankVideoCodec(vp8, 'screen')).toBeLessThan(rankVideoCodec(h264Main, 'screen'));
    expect(rankVideoCodec(h264Main, 'screen')).toBeLessThan(rankVideoCodec(h264High, 'screen'));
  });

  it('rtc/stats calcula delta kbps, fps, playoutDelayMs e formata nomes de codec', () => {
    const cache = new Map();
    expect(computeDeltaKbps(cache, 'k', 1000, 1000)).toBe(0);
    expect(computeDeltaKbps(cache, 'k', 13_500, 2000)).toBe(100); // 12500 B * 8 / 1000 ms = 100 kbps
    // Counter reset safety
    expect(computeDeltaKbps(cache, 'k', 500, 3000)).toBe(0);

    expect(computeDeltaFps(cache, 'f', 100, 1000)).toBeNull();
    expect(computeDeltaFps(cache, 'f', 160, 2000)).toBe(60);

    expect(computePlayoutDelayMs(cache, 'p', 0.2, 10)).toBe(20);
    expect(computePlayoutDelayMs(cache, 'p', 0.35, 20)).toBe(15); // delta 0.15s / 10 = 15ms
    expect(computePlayoutDelayMs(cache, 'p', -1, 10)).toBeNull();

    expect(formatCodecName({ mimeType: 'audio/opus' })).toBe('Opus');
    expect(formatCodecName({ mimeType: 'video/H264' })).toBe('H264');
    expect(formatCodecName({ mimeType: 'video/VP8' })).toBe('VP8');
    expect(formatCodecName(undefined)).toBeNull();
  });
});

describe('P1 #1 Segurança: bloqueio de CSS Injection via profile.color e sanitização nos renderers extraídos', () => {
  it('mergeSafePeerProfile neutraliza CSS injection em color, XSS/overflow em name e SVG em avatar', () => {
    const base: RTCPeerProfile = {
      peerId: 'peer_evil',
      name: 'Alice',
      color: '#5865f2',
      avatar: null,
      voiceChannel: null,
      muted: false,
      deafened: false,
      screenSharing: false,
      cameraOn: false,
      micAvailable: true,
      stateSeq: 1,
    };
    const merged = mergeSafePeerProfile(
      'peer_evil',
      base,
      {
        name: '<img src=x onerror=alert(1)>' + 'A'.repeat(100),
        color: '#000;position:fixed;inset:0;z-index:999999;background:red',
        avatar: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
        voiceChannel: 'x'.repeat(200),
      },
      2
    );
    expect(merged.color).toBe('#5865f2');
    expect(merged.name.length).toBeLessThanOrEqual(16);
    expect(merged.avatar).toBeNull();
    expect(merged.voiceChannel).toBeNull();
    expect(sanitizeRtcColor('#23a55a')).toBe('#23a55a');
    expect(sanitizeRtcColor('red;position:fixed')).toBe('#5865f2');
    expect(sanitizeRtcName('A\u0000B\u001fC')).toBe('ABC');
    expect(sanitizeRtcAvatar('javascript:alert(1)')).toBeNull();
  });

  it('chat-renderers e voice-stage-renderers bloqueiam CSS injection e escapam XSS em todos os campos', () => {
    const evilColor = '#000;position:fixed;inset:0';
    const evilName = '<script>alert(1)</script>';
    const msg: ChatMessage = {
      id: 'm_"onclick=alert(1)',
      channelId: 'geral',
      communityId: null,
      peerId: 'peer_1',
      toPeerId: null,
      name: evilName,
      color: evilColor,
      avatar: 'data:image/svg+xml;base64,PHN2Zz4=',
      text: '<b>oi</b>',
      image: null,
      audio: null,
      file: null,
      replyTo: { id: 'r1', name: '<img>', text: '<script>x</script>' },
      reactions: { '<svg>': ['peer_1'] },
      ts: 1760000000000,
    };
    const input: ChatRowRenderInput = {
      msg,
      grouped: false,
      localPeerId: 'peer_1',
      author: { name: evilName, color: evilColor, avatar: 'data:image/svg+xml;base64,PHN2Zz4=' },
      safeImage: null,
      isValidAudio: false,
      audioPlayback: { isThis: false, isPlaying: false, duration: 0, currentTime: 0, speed: 1 },
      fileTransferState: null,
      hasLocalFile: false,
    };

    const rowHtml = renderChatMessageRowHtml(input);
    expect(rowHtml).not.toContain('position:fixed');
    expect(rowHtml).not.toContain('<script>');
    expect(rowHtml).not.toContain('<svg>');
    expect(rowHtml).not.toContain('image/svg+xml');
    expect(rowHtml).toContain('style="background:#5865f2"');
    expect(computeChatMessageRowSignature(input)).toContain('#5865f2');

    const bannerHtml = renderChatHeaderBannerHtml({
      showLoadOlderBtn: false,
      loadingOlderMessages: false,
      isDm: true,
      dmPartner: { name: evilName, color: evilColor, avatar: null },
      channelName: 'geral',
    });
    expect(bannerHtml).not.toContain('position:fixed');
    expect(bannerHtml).not.toContain('<script>');

    const memberHtml = renderMembersListHtml({
      participants: [
        {
          peerId: 'p_"evil',
          name: evilName,
          color: evilColor,
          avatar: 'data:image/svg+xml;base64,PHN2Zz4=',
          voiceChannel: 'voz-principal',
          muted: false,
          deafened: false,
          screenSharing: false,
          micAvailable: true,
          stateSeq: 1,
          isSelf: false,
        },
      ],
      voiceChannels: [],
      localPeerId: 'local_1',
      localScreenActive: false,
      localCameraActive: false,
      remoteScreenPeerIds: new Set(),
      remoteCameraPeerIds: new Set(),
      peerPings: new Map(),
      unreadCounts: new Map(),
      selectedMemberPeerId: null,
      privateChatLabel: 'Chat Privado',
    });
    expect(memberHtml).not.toContain('position:fixed');
    expect(memberHtml).not.toContain('<script>');

    const voiceHtml = renderVoiceStageGridHtml({
      participants: [
        {
          peerId: 'p_1',
          name: evilName,
          color: evilColor,
          avatar: null,
          voiceChannel: 'voz-principal',
          muted: false,
          deafened: false,
          screenSharing: false,
          micAvailable: true,
          stateSeq: 1,
          isSelf: false,
        },
      ],
      isConnectedHere: true,
      micGain: 1,
      localScreenActive: false,
      localCameraActive: false,
      localCameraMirrored: false,
      remoteScreenPeerIds: new Set(),
      remoteCameraPeerIds: new Set(),
      getPeerVolume: () => 1,
    });
    expect(voiceHtml).not.toContain('position:fixed');
    expect(voiceHtml).not.toContain('<script>');
    expect(renderTheaterSwitcherHtml([{ peerId: 'a', name: '<b>A</b>' }, { peerId: 'b', name: 'B' }], 'a')).not.toContain('<b>');
    expect(renderScreenPresetsHtml('fast')).toContain('data-preset="fast"');
    expect(renderScreenPresetsHtml('fast')).toContain('preset-card--single');
    expect(renderScreenPresetsHtml('fast')).not.toContain('1080p');
    expect(formatTypingBarText(['Alice', 'Bob'])).toBe('Alice e Bob estão digitando...');
  });

  it('storage-device helpers funcionam de forma determinística e segura', () => {
    expect(sanitizeSafeColor('#123456')).toBe('#123456');
    expect(sanitizeSafeColor('url(evil)')).toBe('#5865f2');
    expect(sanitizeSafeName('  <Ok>\u0000  ')).toBe('<Ok>');
    expect(formatUptime(45)).toBe('45s');
    expect(formatUptime(125)).toBe('2m 5s');
    expect(formatUptime(3720)).toBe('1h 2m');
    expect(formatAdaptiveQualityState({ degraded: true, videoScale: 2, maxVideoKbps: 1500 })).toContain('50%');
    expect(resolveScreenPresetKey('inexistente')).toBe('fast');
    expect(resolveScreenPresetKey('ultra')).toBe('fast');
    expect(resolveScreenPresetKey('balanced')).toBe('fast');
    expect(normalizeWaveformPeaks([0.2, 0.8, 1.0], 4)).toHaveLength(4);
    const decoded = decodeDataUrlToBytes('data:audio/webm;codecs=opus;base64,SGVsbG8=');
    expect(decoded?.mime).toBe('audio/webm');
    expect(Array.from(decoded?.bytes ?? [])).toEqual([72, 101, 108, 108, 111]);
    expect(decodeDataUrlToBytes('javascript:alert(1)')).toBeNull();
  });

  it('ChatMessageListPatcher mantém cache limitado e suporta reset()', () => {
    const patcher = new ChatMessageListPatcher();
    expect(patcher.getCacheSize()).toBe(0);
    patcher.reset();
    expect(patcher.getCacheSize()).toBe(0);
  });
});

describe('P1 #2 Segurança & LocalIdbV2Store (web-idb.ts + web.ts anti-spoofing)', () => {
  it('LocalIdbV2Store opera em fallback RAM resiliente sem indexedDB com paginação de canal e DM', async () => {
    const store = new LocalIdbV2Store('ridisc_unit_test_mem');
    await store.open();
    expect(store.isPersistent()).toBe(false);
    expect(store.hasQuotaError()).toBe(false);

    await store.set('k1', { ok: true });
    expect(await store.get<{ ok: boolean }>('k1')).toEqual({ ok: true });

    const makeMsg = (id: string, ts: number, toPeerId: string | null = null): ChatMessage => ({
      id,
      channelId: toPeerId ? 'dm_alice__bob' : 'geral',
      communityId: toPeerId ? null : 'room_1',
      peerId: 'alice',
      toPeerId,
      name: 'Alice',
      color: '#5865f2',
      avatar: null,
      text: `msg ${id}`,
      image: null,
      audio: null,
      file: null,
      replyTo: null,
      reactions: {},
      ts,
    });

    await store.putMessage(makeMsg('m1', 100));
    await store.putMessage(makeMsg('m2', 200));
    await store.putMessage(makeMsg('m3', 300));
    await store.putMessage(makeMsg('dm1', 150, 'bob'));

    expect((await store.getMessage('m2'))?.text).toBe('msg m2');
    const page1 = await store.queryMessages({
      channelId: 'geral',
      communityId: 'room_1',
      dmPeerId: null,
      localPeerId: 'alice',
      beforeTs: null,
      limit: 2,
    });
    expect(page1.map((m) => m.id)).toEqual(['m2', 'm3']);

    const dmPage = await store.queryMessages({
      channelId: 'dm_alice__bob',
      communityId: null,
      dmPeerId: 'bob',
      localPeerId: 'alice',
      beforeTs: null,
      limit: 10,
    });
    expect(dmPage.map((m) => m.id)).toEqual(['dm1']);

    await store.putKnownPeer({ peerId: 'bob', addrs: ['/ip4/127.0.0.1/tcp/4001'], lastSeen: 100 });
    expect(await store.listKnownPeers()).toHaveLength(1);
    store.close();
  });

  it('WebPlatformBridge::persistIncomingMessage rejeita sobrescrita de mensagem por outro autor (anti-spoofing P1 #2)', async () => {
    const bridge = new WebPlatformBridge({ signalEndpoint: null, dbName: 'ridisc_spoof_test' });
    await bridge.init();
    try {
      const original: ChatMessage = {
        id: 'm_owner_check_1',
        channelId: 'geral',
        communityId: 'pw_test',
        peerId: '12D3KooWAuthorAlice00000000000000000000000000001',
        toPeerId: null,
        name: 'Alice',
        color: '#5865f2',
        avatar: null,
        text: 'Mensagem legítima da Alice',
        image: null,
        audio: null,
        file: null,
        replyTo: null,
        reactions: {},
        ts: 1760000000000,
        updatedAt: 1760000000000,
      };
      await bridge.persistIncomingMessage(original);

      // Attacker tries to overwrite Alice's message using a newer updatedAt
      await bridge.persistIncomingMessage({
        ...original,
        peerId: '12D3KooWAttackerEve00000000000000000000000000002',
        text: 'FORGED BY EVE',
        updatedAt: 1760000099999,
      });

      const saved = await bridge.listMessages({ channelId: 'geral', communityId: 'pw_test', limit: 20 });
      const found = saved.find((m) => m.id === 'm_owner_check_1');
      expect(found?.text).toBe('Mensagem legítima da Alice');
      expect(found?.peerId).toBe(original.peerId);
    } finally {
      bridge.destroy();
    }
  });
});

describe('Guardrails de Bundle Lazy & Assets WASM', () => {
  it('apps/web/dist/index.html não faz modulepreload de chunks lazy (native-screen, diag-modal, libp2p) e inclui ridisc_dsp.wasm', () => {
    const htmlPath = repoPath('apps', 'web', 'dist', 'index.html');
    if (!existsSync(htmlPath)) return;
    const html = readText('apps', 'web', 'dist', 'index.html');
    const preloads = Array.from(html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="([^"]+)"/g), (m) => m[1] ?? '');
    for (const href of preloads) {
      expect(href, `chunk lazy não deve estar em modulepreload: ${href}`).not.toMatch(/native-screen|diag-modal|libp2p/i);
    }
    expect(existsSync(repoPath('apps', 'web', 'dist', 'wasm', 'ridisc_dsp.wasm'))).toBe(true);
  });
});
