import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { RTCMesh } from '../packages/core/src/rtc.ts';
import { readUiControllersSource } from './helpers.ts';
import {
  computeChatMessageRowSignature,
  renderFileCardHtml,
} from '../packages/ui/src/controllers/chat-renderers.ts';

const ROOT = resolve(import.meta.dirname, '..');

describe('Desktop Pure-IPC Video & Zero-Lag MS Optimizations v2.0.18', () => {
  it('renders #ridisc-thumb IPC blob JPEG thumbnails as <img> previews and invalidates row signature on upgrade', () => {
    const fileMeta = {
      id: 'f_tiktok_1',
      name: 'foryouamvv_2_TikTokDownloader.com_x4idad.mp4',
      size: 4_200_000,
      mime: 'video/mp4',
      ownerPeerId: 'peer-1',
    };

    const html = renderFileCardHtml(
      fileMeta,
      null,
      true,
      'blob:http://tauri.localhost/1111-2222-3333#ridisc-thumb'
    );
    expect(html).toContain('<img class="msg-video-preview"');
    expect(html).toContain('blob:http://tauri.localhost/1111-2222-3333#ridisc-thumb');
    expect(html).not.toContain('<video class="msg-video-preview"');

    const baseRow = {
      msg: {
        id: 'm1',
        communityId: 'c1',
        channelId: 'geral',
        senderId: 'peer-1',
        senderName: 'Richard',
        text: '',
        ts: 1,
        file: fileMeta,
      },
      grouped: false,
      localPeerId: 'peer-1',
      author: { name: 'Richard', color: '#fff', avatar: null },
      safeImage: null,
      isValidAudio: false,
      audioPlayback: { isThis: false, isPlaying: false, currentTime: 0, duration: 0, speed: 1 },
      fileTransferState: null,
      hasLocalFile: true,
    };

    const sigBefore = computeChatMessageRowSignature({
      ...baseRow,
      filePreviewUrl: 'blob:http://tauri.localhost/aaaabbbbccccddddeeeeffff',
    });
    const sigAfter = computeChatMessageRowSignature({
      ...baseRow,
      filePreviewUrl: 'blob:http://tauri.localhost/111122223333444455556666#ridisc-thumb',
    });
    expect(sigBefore).not.toBe(sigAfter);
  });

  it('treats videos as download-only file cards on Desktop (.exe) while keeping images inline and Web videos unchanged', () => {
    const videoMeta = {
      id: 'f_vid_desktop_dl',
      name: 'foryouamvv_2_TikTokDownloader.com_x4idad.mp4',
      size: 9_164_135,
      mime: 'video/mp4',
      ownerPeerId: 'peer-1',
    };
    const imgMeta = {
      id: 'f_img_desktop_inline',
      name: 'foto.png',
      size: 420_000,
      mime: 'image/png',
      ownerPeerId: 'peer-1',
    };

    // Desktop (.exe): video -> standard download file card ONLY (no <video>, no lightbox video trigger)
    const desktopVideoHtml = renderFileCardHtml(videoMeta, null, false, null, {
      treatVideosAsDownloadFiles: true,
    });
    expect(desktopVideoHtml).toContain('class="msg-file-card"');
    expect(desktopVideoHtml).toContain('data-media-kind="file"');
    expect(desktopVideoHtml).toContain('data-download-file="f_vid_desktop_dl"');
    expect(desktopVideoHtml).not.toContain('data-lightbox-video');
    expect(desktopVideoHtml).not.toContain('<video');

    // Desktop (.exe): image -> still inline & clickable!
    const desktopImgHtml = renderFileCardHtml(imgMeta, null, true, 'blob:http://tauri.localhost/img-1', {
      treatVideosAsDownloadFiles: true,
    });
    expect(desktopImgHtml).toContain('class="msg-img"');
    expect(desktopImgHtml).toContain('data-lightbox="1"');

    // Web: video -> keeps inline <video> preview + Lightbox trigger unchanged!
    const webVideoHtml = renderFileCardHtml(videoMeta, null, true, 'blob:https://ridisc.pages.dev/vid-1', {
      treatVideosAsDownloadFiles: false,
    });
    expect(webVideoHtml).toContain('class="msg-video-card"');
    expect(webVideoHtml).toContain('data-media-kind="video"');
    expect(webVideoHtml).toContain('data-lightbox-video="f_vid_desktop_dl"');
    expect(webVideoHtml).toContain('<video class="msg-video-preview"');

    const controller = readUiControllersSource();
    expect(controller).toContain("const treatVideosAsDownloadFiles = bridge.platform === 'desktop';");
  });

  it('wires Pure Tauri IPC media staging/playback unconditionally for Desktop videos and bans .is-audio-only on Desktop', () => {
    const controller = readUiControllersSource();
    const tauriConf = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/tauri.conf.json'), 'utf8');
    const commandsRs = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/src/commands.rs'), 'utf8');
    const sw = readFileSync(resolve(ROOT, 'apps/web/public/sw.js'), 'utf8');

    expect(controller).toContain('bridge.stageNativeMediaChunk');
    expect(controller).toContain('bridge.getNativeVideoThumb');
    expect(controller).toContain('bridge.startNativeVideoPlayback');
    expect(controller).toContain('bridge.readNativeVideoFrames');
    expect(controller).toContain("bridge.platform !== 'desktop' &&");
    expect(controller).toContain('const latencyMs = rttMs !== null ? rttMs : playoutMs;');
    expect(controller).toContain('els.screenVideo.playbackRate = 1.04');
    expect(tauriConf).toContain('ws://127.0.0.1:*');
    expect(commandsRs).toContain('pub async fn stage_native_media_chunk');
    expect(commandsRs).toContain('pub async fn read_native_video_frames');
    expect(sw).toContain("const CACHE_NAME = 'ridisc-web-v2.1.0';");
  });

  it('smoothPeerRtt drops instantly to lower RTT and damps SCTP/keyframe upward spikes', () => {
    const mesh = new RTCMesh({
      localPeerId: 'peer-a',
      signaling: { sendSignal: () => {}, setP2PCount: () => {} },
      getLocalProfile: () => ({
        peerId: 'peer-a',
        name: 'A',
        color: '#ffffff',
        avatar: null,
        voiceChannel: 'voice-1',
        muted: false,
        deafened: false,
        screenSharing: false,
        cameraOn: false,
        micAvailable: true,
        stateSeq: 1,
      }),
    });

    try {
      // First sample adopted directly
      expect(mesh.smoothPeerRtt(null, 42, false)).toBe(42);
      // Lower sample drops instantaneously (zero laggy decay!)
      expect(mesh.smoothPeerRtt(180, 12, false)).toBe(12);
      // Small ICE delta (<= 20ms) passes directly so congestion detection works cleanly
      expect(mesh.smoothPeerRtt(12, 31, false)).toBe(31);
      // Large single-tick ICE keyframe burst (>20ms jump) is damped 75/25
      expect(mesh.smoothPeerRtt(12, 112, false)).toBe(37);
      // JS main-thread SCTP DataChannel ping spike is capped at +10ms per tick
      expect(mesh.smoothPeerRtt(15, 220, true)).toBe(25);
    } finally {
      mesh.destroy();
    }
  });

  it('isolates screenAudio onto a distinct carrier MediaStream msid while preserving screenStreamId in media-meta', () => {
    const origMediaStream = globalThis.MediaStream;
    let streamCounter = 0;
    globalThis.MediaStream = class MockIsolatedMediaStream {
      id: string;
      private tracks: MediaStreamTrack[];
      constructor(tracks: MediaStreamTrack[] = []) {
        streamCounter += 1;
        this.id = `mock_ms_${streamCounter}`;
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

    try {
      const sentSignals: Array<Record<string, unknown>> = [];
      const addedCalls: Array<{ trackId: string; streamId: string }> = [];

      const mesh = new RTCMesh({
        localPeerId: 'peer-a',
        signaling: {
          sendSignal: (_to, data) => {
            sentSignals.push(data);
          },
          setP2PCount: () => {},
        },
        getLocalProfile: () => ({
          peerId: 'peer-a',
          name: 'A',
          color: '#ffffff',
          avatar: null,
          voiceChannel: 'voice-1',
          muted: false,
          deafened: false,
          screenSharing: true,
          cameraOn: false,
          micAvailable: true,
          stateSeq: 1,
        }),
      });

      const fakePc = {
        signalingState: 'stable',
        connectionState: 'connected',
        iceConnectionState: 'connected',
        addTrack: vi.fn((track: MediaStreamTrack, stream: MediaStream) => {
          addedCalls.push({ trackId: track.id, streamId: stream.id });
          return {
            track,
            getParameters: () => ({ encodings: [{}] }),
            setParameters: () => Promise.resolve(),
          };
        }),
        removeTrack: vi.fn(),
        getTransceivers: () => [],
        getReceivers: () => [],
        close: vi.fn(),
      };

      const entry = {
        peerId: 'peer-b',
        polite: false,
        pc: fakePc,
        dc: null,
        fileDc: null,
        pingDc: null,
        profile: {
          peerId: 'peer-b',
          name: 'B',
          color: '#ffffff',
          avatar: null,
          voiceChannel: 'voice-1',
          muted: false,
          deafened: false,
          screenSharing: false,
          cameraOn: false,
          micAvailable: true,
          stateSeq: 1,
        },
        senders: { voiceAudio: null, screenVideo: null, screenAudio: null, cameraVideo: null },
        boundStreamIds: { voiceAudio: null, screenVideo: null, screenAudio: null, cameraVideo: null },
        lastSentMediaMetaKey: '',
        remoteMeta: {
          voiceStreamId: null,
          screenStreamId: null,
          screenAudioStreamId: null,
          cameraStreamId: null,
          seq: 0,
        },
      };

      const vTrack = { id: 'sv-1', kind: 'video', readyState: 'live', enabled: true } as unknown as MediaStreamTrack;
      const aTrack = { id: 'sa-1', kind: 'audio', readyState: 'live', enabled: true } as unknown as MediaStreamTrack;
      const screenStream = new MediaStream([vTrack, aTrack]);
      mesh.localScreenStream = screenStream;

      (mesh as unknown as { syncMediaToPeer: (e: unknown) => void }).syncMediaToPeer(entry);

      const videoCall = addedCalls.find((c) => c.trackId === 'sv-1');
      const audioCall = addedCalls.find((c) => c.trackId === 'sa-1');
      expect(videoCall?.streamId).toBe(screenStream.id);
      expect(audioCall?.streamId).toBeDefined();
      expect(audioCall?.streamId).not.toBe(videoCall?.streamId);

      const metaMsg = sentSignals.find((s) => s.type === 'media-meta');
      expect(metaMsg?.screenStreamId).toBe(screenStream.id);
      expect(metaMsg?.screenAudioStreamId).toBe(audioCall?.streamId);

      mesh.destroy();
    } finally {
      globalThis.MediaStream = origMediaStream;
    }
  });
});
