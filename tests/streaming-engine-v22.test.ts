import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readText, readUiControllersSource, repoPath } from './helpers.ts';

describe('GPU Zero-Copy Streaming Engine v2.2 & Clean Surface (Zero Friends UI)', () => {
  it('verifies all 8 GPU Zero-Copy v2.2 streaming engine upgrades, ClearView cursor fix, zero @tauri-apps in UI and untouched styles.css', () => {
    const encRs = readText('apps', 'desktop', 'src-tauri', 'src', 'native_encoder.rs');
    const capRs = readText('apps', 'desktop', 'src-tauri', 'src', 'screen_capture.rs');
    const rtcRs = readText('apps', 'desktop', 'src-tauri', 'src', 'native_webrtc.rs');
    const tpl = readText('packages', 'ui', 'src', 'template.ts');
    const ctrl = readUiControllersSource();
    const rtcTs = readText('packages', 'core', 'src', 'rtc.ts');

    // 1. AV1 & VP9 optional codecs + automatic negotiation
    expect(encRs).toContain('pub enum NativeVideoCodec');
    expect(encRs).toContain('MF_VIDEO_FORMAT_VP90');
    expect(encRs).toContain('MF_VIDEO_FORMAT_AV01');
    expect(encRs).toContain('pub fn negotiate_codec_and_capabilities');
    expect(rtcRs).toContain('enable_vp9(true)');
    expect(rtcRs).toContain('enable_av1(true)');

    // 2. 90/120 fps experimental
    expect(capRs).toContain('pub fn clamp_native_capture_bounds_v22');
    expect(tpl).toContain('data-screen-fps="90"');
    expect(tpl).toContain('data-screen-fps="120"');

    // 3. Optional HDR BT.2020 PQ
    expect(encRs).toContain('HdrBt2020Pq');
    expect(rtcRs).toContain('BT2020_PQ_HDR_COLOR_SPACE');
    expect(tpl).toContain('id="opt-screen-hdr"');

    // 4. Content-aware + per-viewer bitrate
    expect(capRs).toContain('pub struct ContentMotionClassifier');
    expect(rtcRs).toContain('pub fn evaluate_interval_v22');

    // 5. Dynamic capture backend selection (DXGI/WGC/GDI)
    expect(capRs).toContain('pub struct DynamicCaptureBackendSelector');
    expect(tpl).toContain('id="screen-capture-backend-group"');

    // 6. Dynamic resolution ladder
    expect(rtcRs).toContain('pub struct DynamicResolutionLadder');
    expect(capRs).toContain('pub fn update_native_resolution');
    expect(tpl).toContain('id="opt-screen-dynamic-res"');

    // 7. Adaptive jitter playout delay
    expect(rtcRs).toContain('pub struct AdaptiveJitterPlayoutController');
    expect(tpl).toContain('id="opt-screen-adaptive-playout"');

    // 8. Automatic viewer codec capability negotiation + zero-black-box ClearView GPU cursor
    expect(rtcTs).toContain("type: 'media-capabilities'");
    expect(rtcTs).toContain('getConnectedViewerCodecs');
    expect(encRs).toContain('pub fn cursor_arrow_clear_rects');
    expect(encRs).toContain('ClearView');

    // 9. Zero Friends / Contacts UI, controller, mesh, or protocol files remain
    expect(tpl).not.toContain('modal-friends');
    expect(tpl).not.toContain('btn-open-friends');
    expect(ctrl).not.toContain('friendsContactsCtrl');
    expect(ctrl).not.toContain('data-add-contact');
    expect(existsSync(repoPath('packages', 'ui', 'src', 'controllers', 'friends-contacts-controller.ts'))).toBe(false);
    expect(existsSync(repoPath('packages', 'core', 'src', 'contacts-mesh.ts'))).toBe(false);
    expect(existsSync(repoPath('packages', 'protocol', 'src', 'contacts.ts'))).toBe(false);
    expect(ctrl).not.toMatch(/@tauri-apps/);

    // 10. Base styles.css stays 100% byte-for-byte untouched
    const cssSha = createHash('sha256')
      .update(readFileSync(repoPath('packages', 'ui', 'src', 'styles.css')))
      .digest('hex')
      .toUpperCase();
    expect(cssSha).toBe('9121B7CDA02C6D09C730C19F95718134B820D89C97BECA0FE0ABA76CFABDFBAB');
  });
});
