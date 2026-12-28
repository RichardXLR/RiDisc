import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  loadWasmDsp,
  supportsWasmSimd128,
} from '../packages/core/src/wasm-dsp.js';
import { TAURI_EVENTS } from '../packages/protocol/src/schema.js';
import { WebPlatformBridge } from '../packages/platform/src/web.js';

const ROOT = resolve(__dirname, '..');
const EXPECTED_STYLES_SHA256 =
  '9121B7CDA02C6D09C730C19F95718134B820D89C97BECA0FE0ABA76CFABDFBAB';

interface RawWasmExports {
  memory: WebAssembly.Memory;
  wasm_abi_version: () => number;
  has_simd128: () => number;
  get_pcm_ptr: () => number;
  get_buffer_capacity: () => number;
  get_out_ptr: () => number;
  compute_rms_peak: (len: number) => number;
  compute_vad_score: (len: number, noiseFloorRms: number) => number;
  apply_soft_limiter: (len: number, gain: number, ceiling: number) => void;
  extract_waveform_peaks: (len: number, bars: number) => number;
  apply_voice_eq_compressor: (
    len: number,
    lowGain: number,
    presenceGain: number,
    compThresh: number,
    compRatio: number,
    ceiling: number
  ) => void;
  reset_voice_dsp_state: () => void;
}

async function instantiateWasmFile(relPath: string): Promise<RawWasmExports> {
  const bytes = readFileSync(join(ROOT, relPath));
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return instance.exports as unknown as RawWasmExports;
}

describe('RiDisc v2.3 Rust, WASM SIMD128 & Web/Desktop Upgrades', () => {
  it('compiled scalar and SIMD128 Rust-WASM DSP binaries match ABI v1 and produce identical math', async () => {
    const scalar = await instantiateWasmFile('public/wasm/ridisc_dsp.wasm');
    const simd = await instantiateWasmFile('public/wasm/ridisc_dsp_simd.wasm');

    expect(scalar.wasm_abi_version()).toBe(1);
    expect(simd.wasm_abi_version()).toBe(1);
    expect(scalar.has_simd128()).toBe(0);
    expect(simd.has_simd128()).toBe(1);

    const sampleCount = 1024;
    const signal = new Float32Array(sampleCount);
    for (let i = 0; i < sampleCount; i += 1) {
      signal[i] = Math.sin((i / 48000) * Math.PI * 2 * 440) * 1.15;
    }

    const runOn = (exp: RawWasmExports) => {
      exp.reset_voice_dsp_state();
      const pcm = new Float32Array(exp.memory.buffer, exp.get_pcm_ptr(), sampleCount);
      const out = new Float32Array(exp.memory.buffer, exp.get_out_ptr(), sampleCount);
      pcm.set(signal);
      const rms = exp.compute_rms_peak(sampleCount);
      const peak = out[1] ?? 0;

      const vad = exp.compute_vad_score(sampleCount, 0.01);

      const bars = exp.extract_waveform_peaks(sampleCount, 32);
      const peakBars = Array.from(new Float32Array(exp.memory.buffer, exp.get_out_ptr(), bars));

      pcm.set(signal);
      exp.apply_soft_limiter(sampleCount, 1.0, 0.99);
      let limitedPeak = 0;
      for (let i = 0; i < sampleCount; i += 1) {
        const av = Math.abs(out[i] ?? 0);
        if (av > limitedPeak) limitedPeak = av;
      }
      const limitedTail = out[sampleCount - 1] ?? 0;

      pcm.set(signal);
      exp.apply_voice_eq_compressor(sampleCount, 1.15, 1.1, 0.28, 3.0, 0.98);
      let eqSumSq = 0;
      for (let i = 0; i < sampleCount; i += 1) {
        const v = out[i] ?? 0;
        eqSumSq += v * v;
      }
      const eqRms = Math.sqrt(eqSumSq / sampleCount);

      return { rms, peak, vad, bars, peakBars, limitedPeak, limitedTail, eqRms };
    };

    const a = runOn(scalar);
    const b = runOn(simd);

    expect(a.rms).toBeGreaterThan(0.75);
    expect(Math.abs(a.rms - b.rms)).toBeLessThan(1e-4);
    expect(Math.abs(a.peak - b.peak)).toBeLessThan(1e-5);
    expect(a.vad).toBeGreaterThan(0.8);
    expect(Math.abs(a.vad - b.vad)).toBeLessThan(1e-4);
    expect(a.bars).toBe(32);
    expect(b.bars).toBe(32);
    expect(a.peakBars.every((v) => v >= 0 && v <= 100)).toBe(true);
    expect(a.limitedPeak).toBeLessThanOrEqual(0.995);
    expect(Math.abs(a.limitedPeak - b.limitedPeak)).toBeLessThan(1e-5);
    expect(Math.abs(a.limitedTail - b.limitedTail)).toBeLessThan(1e-5);
    expect(a.eqRms).toBeGreaterThan(0.1);
    expect(Math.abs(a.eqRms - b.eqRms)).toBeLessThan(1e-4);
  });

  it('loadWasmDsp auto-loads SIMD128 binary in Node/Chromium and falls back gracefully', async () => {
    expect(supportsWasmSimd128()).toBe(true);

    const scalarBytes = readFileSync(join(ROOT, 'public/wasm/ridisc_dsp.wasm'));
    const simdBytes = readFileSync(join(ROOT, 'public/wasm/ridisc_dsp_simd.wasm'));
    const requestedUrls: string[] = [];

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      const s = String(url);
      requestedUrls.push(s);
      const buf = s.includes('simd') ? simdBytes : scalarBytes;
      return new Response(buf, {
        status: 200,
        headers: { 'content-type': 'application/wasm' },
      });
    }) as typeof fetch;

    let dsp: Awaited<ReturnType<typeof loadWasmDsp>> = null;
    try {
      dsp = await loadWasmDsp();
      expect(dsp).not.toBeNull();
      expect(dsp?.simd128).toBe(true);
      expect(requestedUrls[0]).toBe('/wasm/ridisc_dsp_simd.wasm');

      const pcm = new Float32Array(960);
      for (let i = 0; i < pcm.length; i += 1) {
        pcm[i] = Math.sin(i * 0.08) * 0.9;
      }
      const peaks = dsp!.extractWaveformPeaks(pcm, 24);
      expect(peaks).toHaveLength(24);
      expect(Math.max(...peaks)).toBeGreaterThan(50);

      const eqOut = dsp!.applyVoiceEqCompressor(pcm, {
        lowGain: 1.15,
        presenceGain: 1.1,
        compThresh: 0.28,
        compRatio: 3.0,
        ceiling: 0.98,
      });
      expect(eqOut.length).toBe(pcm.length);
      let eqPeak = 0;
      for (let i = 0; i < eqOut.length; i += 1) {
        const a = Math.abs(eqOut[i] ?? 0);
        if (a > eqPeak) eqPeak = a;
      }
      expect(eqPeak).toBeGreaterThan(0.05);
      expect(eqPeak).toBeLessThanOrEqual(0.99);
      dsp!.resetVoiceDspState();

      // Verify direct scalar binary fallback path works identically
      const scalarHandle = await loadWasmDsp(new Uint8Array(scalarBytes));
      expect(scalarHandle).not.toBeNull();
      expect(scalarHandle?.simd128).toBe(false);
      scalarHandle?.dispose();
    } finally {
      dsp?.dispose();
      globalThis.fetch = origFetch;
    }
  });

  it('WebPlatformBridge.searchMessages supports diacritic-insensitive multi-token search and skips deletes', async () => {
    const bridge = new WebPlatformBridge({
      profileId: `v23_search_${Date.now()}_${Math.random().toString(36).slice(2)}`,
      signalEndpoint: null,
    });
    await bridge.init();
    try {
      const room = await bridge.joinCommunityByPassword('SenhaV23Search99', 'Sala FTS');
      const m1 = await bridge.sendChatMessage({
        channelId: 'geral',
        communityId: room.id,
        text: 'Reunião sobre gravação de áudio no estúdio',
      });
      const m2 = await bridge.sendChatMessage({
        channelId: 'geral',
        communityId: room.id,
        text: 'Mensagem apagada sobre reunião secreta',
      });
      await bridge.deleteChatMessage({
        id: m2.id,
        channelId: 'geral',
        communityId: room.id,
      });

      const hits = await bridge.searchMessages({
        query: 'reuniao audio',
        channelId: 'geral',
        communityId: room.id,
        limit: 20,
      });
      expect(hits).toHaveLength(1);
      expect(hits[0]?.id).toBe(m1.id);
    } finally {
      await bridge.destroy();
    }
  });

  it('preserves strict architecture invariants (styles.css SHA-256, zero @tauri-apps leaks, v2.3 events)', () => {
    // 1. styles.css 100% byte-for-byte untouched
    const cssBytes = readFileSync(join(ROOT, 'packages/ui/src/styles.css'));
    const sha256 = createHash('sha256').update(cssBytes).digest('hex').toUpperCase();
    expect(sha256).toBe(EXPECTED_STYLES_SHA256);

    // 2. New Tauri event constants exported cleanly
    expect(TAURI_EVENTS.GLOBAL_HOTKEY).toBe('ridisc://global-hotkey');
    expect(TAURI_EVENTS.GAME_MODE).toBe('ridisc://game-mode');
    expect(TAURI_EVENTS.SYSTEM_RESUMED).toBe('ridisc://system-resumed');

    // 3. Zero @tauri-apps/* imports in packages/{ui,core,protocol}
    const scanDirs = [
      join(ROOT, 'packages/ui/src'),
      join(ROOT, 'packages/core/src'),
      join(ROOT, 'packages/protocol/src'),
    ];
    const walk = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) out.push(...walk(full));
        else if (full.endsWith('.ts')) out.push(full);
      }
      return out;
    };
    for (const dir of scanDirs) {
      for (const file of walk(dir)) {
        const src = readFileSync(file, 'utf8');
        expect(src, `Forbidden @tauri-apps import in ${file}`).not.toContain('@tauri-apps/');
      }
    }

    // 4. Desktop Rust backend registers all v2.3 modules and IPC commands
    const libRs = readFileSync(join(ROOT, 'apps/desktop/src-tauri/src/lib.rs'), 'utf8');
    expect(libRs).toContain('pub mod cursor_shader;');
    expect(libRs).toContain('pub mod opus_audio;');
    expect(libRs).toContain('pub mod turn_client;');
    expect(libRs).toContain('pub mod wgc_capture;');
    expect(libRs).toContain('pub mod win_system;');
    expect(libRs).toContain('commands::search_messages');
    expect(libRs).toContain('commands::sync_global_hotkeys');
  });
});
