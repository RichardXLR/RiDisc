import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  applyVideoCodecPreferences,
  getPreferredVideoCodecs,
  rankVideoCodec,
} from '../packages/core/src/rtc/sdp.ts';
import { RTCMesh } from '../packages/core/src/rtc.ts';
import { readUiControllersSource } from './helpers.ts';

const ROOT = resolve(import.meta.dirname, '..');

describe('Web ↔ Desktop (.exe) Interoperability v2.0.17', () => {
  const origSender = globalThis.RTCRtpSender;
  const origReceiver = globalThis.RTCRtpReceiver;

  afterEach(() => {
    globalThis.RTCRtpSender = origSender;
    globalThis.RTCRtpReceiver = origReceiver;
    vi.restoreAllMocks();
  });

  it('ranks VP8 and VP9 profile-id=0 above H.264 when preferRoyaltyFree is true (Desktop WebView2)', () => {
    const h264Baseline = { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=42e01f;packetization-mode=1' } as RTCRtpCodec;
    const vp8 = { mimeType: 'video/VP8' } as RTCRtpCodec;
    const vp9P0 = { mimeType: 'video/VP9', sdpFmtpLine: 'profile-id=0' } as RTCRtpCodec;

    // Default (Web) preserves H.264 baseline #1
    expect(rankVideoCodec(h264Baseline, 'screen', false)).toBeLessThan(rankVideoCodec(vp8, 'screen', false));

    // Desktop (preferRoyaltyFree = true) ranks VP8 and VP9 ahead of H.264 so WebView2 decodes natively
    expect(rankVideoCodec(vp8, 'screen', true)).toBeLessThan(rankVideoCodec(h264Baseline, 'screen', true));
    expect(rankVideoCodec(vp9P0, 'screen', true)).toBeLessThan(rankVideoCodec(h264Baseline, 'screen', true));
    expect(rankVideoCodec(vp8, 'camera', true)).toBeLessThan(rankVideoCodec(h264Baseline, 'camera', true));
  });

  it('uses RTCRtpReceiver.getCapabilities directly on recvonly transceivers without intersecting sender caps', () => {
    const h264 = { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'profile-level-id=42e01f' } as RTCRtpCodec;
    const vp8 = { mimeType: 'video/VP8', clockRate: 90000 } as RTCRtpCodec;
    const vp9 = { mimeType: 'video/VP9', clockRate: 90000, sdpFmtpLine: 'profile-id=0' } as RTCRtpCodec;

    // Simulate a WebView2/Windows host where sender caps only list H264, while receiver decodes VP8/VP9/H264
    globalThis.RTCRtpSender = {
      getCapabilities: () => ({ codecs: [h264], headerExtensions: [] }),
    } as unknown as typeof RTCRtpSender;
    globalThis.RTCRtpReceiver = {
      getCapabilities: () => ({ codecs: [h264, vp9, vp8], headerExtensions: [] }),
    } as unknown as typeof RTCRtpReceiver;

    const recvPrefs = getPreferredVideoCodecs('screen', { preferRoyaltyFree: true, receiveOnly: true });
    expect(recvPrefs[0]?.mimeType).toBe('video/VP8');
    expect(recvPrefs.some((c) => c.mimeType === 'video/VP9')).toBe(true);

    const setCodecPreferences = vi.fn();
    const fakePc = {
      getTransceivers: () => [
        {
          sender: { track: null },
          receiver: { track: { kind: 'video' } },
          setCodecPreferences,
        },
      ],
    } as unknown as RTCPeerConnection;

    applyVideoCodecPreferences(fakePc, null, 'screen', true);
    expect(setCodecPreferences).toHaveBeenCalledTimes(1);
    const chosen = setCodecPreferences.mock.calls[0][0] as RTCRtpCodec[];
    expect(chosen[0]?.mimeType).toBe('video/VP8');
  });

  it('preserves live unclaimed remote screen video in reclassifyRemoteTracks when offer arrives before media-meta', () => {
    const origMediaStream = globalThis.MediaStream;
    if (typeof globalThis.MediaStream === 'undefined') {
      globalThis.MediaStream = class FakeMediaStream {
        private tracks: MediaStreamTrack[];
        constructor(tracks: MediaStreamTrack[] = []) {
          this.tracks = [...tracks];
        }
        getTracks() {
          return this.tracks;
        }
        getVideoTracks() {
          return this.tracks.filter((t) => t.kind === 'video');
        }
        getAudioTracks() {
          return this.tracks.filter((t) => t.kind === 'audio');
        }
      } as unknown as typeof MediaStream;
    }

    try {
      const screenStreams: Array<MediaStream | null> = [];
      const mesh = new RTCMesh({
        localPeerId: 'desktop-peer',
        signaling: {
          sendSignal: () => {},
          setP2PCount: () => {},
        },
        getLocalProfile: () => ({
          peerId: 'desktop-peer',
          name: 'Desktop',
          color: '#ffffff',
          avatar: '',
          voiceChannel: 'voice-1',
          muted: false,
          deafened: false,
          screenSharing: false,
          cameraOn: false,
          micAvailable: true,
          stateSeq: 1,
        }),
        onRemoteScreenStream: (_pid, stream) => {
          screenStreams.push(stream);
        },
        preferRoyaltyFreeVideo: true,
      });

      const fakeTrack = {
        id: 'web-screen-track-1',
        kind: 'video',
        readyState: 'live',
        muted: false,
      } as unknown as MediaStreamTrack;
      const fakeReceiver = { track: fakeTrack } as unknown as RTCRtpReceiver;
      const fakeTransceiver = {
        mid: '1',
        currentDirection: 'recvonly',
        receiver: fakeReceiver,
        sender: { track: null },
      };

      const entry = {
        peerId: 'web-peer',
        pc: {
          getTransceivers: () => [fakeTransceiver],
          getReceivers: () => [fakeReceiver],
        },
        profile: { screenSharing: true, cameraOn: false },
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
        remoteCameraStream: null,
      };

      // Call private reclassifyRemoteTracks directly with a live video track and seq === 0 (before media-meta)
      (mesh as unknown as { reclassifyRemoteTracks: (e: unknown) => void }).reclassifyRemoteTracks(entry);
      expect(entry.remoteScreenStream).not.toBeNull();
      expect(screenStreams.at(-1)).not.toBeNull();
    } finally {
      globalThis.MediaStream = origMediaStream;
    }
  });

  it('wires Desktop preferRoyaltyFreeVideo, immediate P2P broadcastState, and stale same-seq heartbeat protection in app-controller.ts', () => {
    const controller = readUiControllersSource();
    const sw = readFileSync(resolve(ROOT, 'apps/web/public/sw.js'), 'utf8');

    expect(controller).toContain("preferRoyaltyFreeVideo: bridge.platform === 'desktop'");
    expect(controller).toContain('isDuplicateSameSeq && hasLiveRemoteScreen && !peer.screenSharing');
    expect(controller).toContain('if (livePeer && !livePeer.screenSharing)');
    expect(sw).toContain("const CACHE_NAME = 'ridisc-web-v2.1.0';");
  });
});
