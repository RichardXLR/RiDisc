// Pure Web Audio API engine:
// 1. Synthesized Apple/iOS-inspired crystalline glass UI chimes (0 KB external audio assets)
// 2. Broadcast-grade local voice DSP chain (highpass, presence EQ, compressor, makeup, brickwall limiter)
// 3. Remote peer voice output bus with master brickwall limiter (prevents clipping up to 4.5x gain)
// 4. Real-time Voice Activity Detection (speaking rings, live mic meter, smooth liquid level)

export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.soundsEnabled = true;
    this.monitors = new Map(); // id -> monitor state
    this.remoteNodes = new Map(); // peerId -> { source, gain, stream }
    this.remoteMasterLimiter = null;
    this.speakingCallback = null;
    this.meterCallback = null;
    this.levelCallback = null;
    this.pollTimer = null;
    this._gtcrnModulePromise = null;
  }

  ensureContext() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      try {
        this.ctx = new AC({ latencyHint: 'interactive', sampleRate: 48000 });
      } catch {
        this.ctx = new AC();
      }
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  // Broadcast-grade voice loudness & clarity chain with optional GTCRN AI Noise Suppression:
  // raw -> [GTCRN AudioWorkletNode] -> highpass 85Hz -> presence EQ 2.8kHz -> inputGain (0..4, default 2.2)
  //     -> compressor -> makeup (2.2 vs 1.2) -> brickwall limiter -> dest (1ch or 2ch stereo)
  //                                                               \-> testGain (0..0.95) -> ctx.destination
  createVoiceProcessor(
    rawStream,
    {
      inputGain = 2.2,
      voiceBoost = true,
      channelCount = 1,
      nsEnabled = true,
      nsIntensity = 0.85,
      nsMode = 'fidelity',
      voiceIsolation = true,
      onNsStatus = null,
    } = {}
  ) {
    if (!rawStream || rawStream.getAudioTracks().length === 0) return null;
    const ctx = this.ensureContext();
    if (!ctx) return null;
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }

    const boostEnabled = Boolean(voiceBoost);
    const source = ctx.createMediaStreamSource(rawStream);

    const highpass = ctx.createBiquadFilter();
    highpass.type = 'highpass';
    highpass.frequency.value = 100;
    highpass.Q.value = 0.7;

    const presence = ctx.createBiquadFilter();
    presence.type = 'peaking';
    presence.frequency.value = 2600;
    presence.Q.value = 0.9;
    presence.gain.value = boostEnabled ? 2.5 : 0;

    const inGain = ctx.createGain();
    const initialGain = Math.max(
      0,
      Math.min(4, Number.isFinite(Number(inputGain)) ? Number(inputGain) : 2.2)
    );
    inGain.gain.value = initialGain;

    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -26;
    compressor.knee.value = 14;
    compressor.ratio.value = 4;
    compressor.attack.value = 0.004;
    compressor.release.value = 0.16;

    const makeup = ctx.createGain();
    makeup.gain.value = boostEnabled ? 2.0 : 1.2;

    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -1.5;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.001;
    limiter.release.value = 0.06;

    const dest = ctx.createMediaStreamDestination();
    const ch = channelCount === 2 ? 2 : 1;
    try {
      dest.channelCount = ch;
    } catch {
      // ignore if browser locks destination channelCount
    }

    // Local real-time mic test bus (never leaks into WebRTC dest.stream)
    const testGain = ctx.createGain();
    testGain.gain.value = 0;

    // Initial clean bypass routing until GTCRN worklet is ready
    source.connect(highpass);
    highpass.connect(presence);
    presence.connect(inGain);
    inGain.connect(compressor);
    compressor.connect(makeup);
    makeup.connect(limiter);
    limiter.connect(dest);
    limiter.connect(testGain);
    testGain.connect(ctx.destination);

    const nodes = [source, highpass, presence, inGain, compressor, makeup, limiter, dest, testGain];

    const nsState = {
      status: nsEnabled ? 'loading' : 'disabled',
      enabled: Boolean(nsEnabled),
      intensity: Math.max(0, Math.min(1, Number.isFinite(Number(nsIntensity)) ? Number(nsIntensity) : 0.85)),
      mode: nsMode === 'adaptive' || nsMode === 'balanced' ? nsMode : 'fidelity',
      voiceIsolation: Boolean(voiceIsolation),
      abMode: 'processed',
      simd: false,
      inferMs: 0,
      nrDb: 0,
      speechRatio: 0,
      framesProcessed: 0,
      error: null,
    };

    const emitNsStatus = () => {
      if (typeof onNsStatus === 'function') {
        try {
          onNsStatus({ ...nsState });
        } catch {
          // ignore listener errors
        }
      }
    };

    let destroyed = false;
    let gtcrnNode = null;
    let gtcrnWorker = null;

    const pushConfigToWorklet = () => {
      if (!gtcrnNode) return;
      try {
        gtcrnNode.port.postMessage({
          type: 'config',
          enabled: nsState.enabled,
          intensity: nsState.intensity,
          mode: nsState.mode,
          voiceIsolation: nsState.voiceIsolation,
          abMode: nsState.abMode,
        });
      } catch {
        // ignore
      }
    };

    // Async GTCRN initialization (non-blocking, falls back cleanly if unsupported or failed)
    if (ctx.audioWorklet && typeof Worker !== 'undefined') {
      emitNsStatus();
      (async () => {
        try {
          if (!this._gtcrnModulePromise) {
            this._gtcrnModulePromise = ctx.audioWorklet.addModule('/js/gtcrn-worklet.js');
          }
          await this._gtcrnModulePromise;
          if (destroyed) return;

          const worklet = new AudioWorkletNode(ctx, 'gtcrn-processor', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [ch],
          });

          const worker = new Worker('/js/gtcrn-worker.js', { type: 'module' });
          const channel = new MessageChannel();

          worklet.port.onmessage = (ev) => {
            if (destroyed) return;
            const msg = ev.data;
            if (msg && msg.type === 'fallback') {
              nsState.status = msg.active
                ? nsState.enabled
                  ? 'fallback'
                  : 'disabled'
                : nsState.enabled
                  ? 'ready'
                  : 'disabled';
              emitNsStatus();
            }
          };

          worker.onmessage = (ev) => {
            if (destroyed) return;
            const msg = ev.data;
            if (!msg) return;
            if (msg.type === 'ready') {
              nsState.simd = Boolean(msg.simd);
              nsState.status = nsState.enabled ? 'ready' : 'disabled';
              nsState.error = null;
              try {
                worklet.port.postMessage({ type: 'ready' });
              } catch {
                // ignore
              }
              emitNsStatus();
            } else if (msg.type === 'stats') {
              nsState.inferMs = msg.inferMs || 0;
              nsState.nrDb = msg.nrDb || 0;
              nsState.speechRatio = msg.speechRatio || 0;
              nsState.framesProcessed = msg.framesProcessed || 0;
              emitNsStatus();
            } else if (msg.type === 'error') {
              nsState.status = 'error';
              nsState.error = msg.message || 'GTCRN worker error';
              emitNsStatus();
            }
          };

          worker.onerror = (err) => {
            if (destroyed) return;
            nsState.status = 'error';
            nsState.error = err?.message || 'GTCRN worker failed';
            emitNsStatus();
          };

          worklet.port.postMessage({ type: 'port', port: channel.port1 }, [channel.port1]);
          worker.postMessage({ type: 'init', port: channel.port2 }, [channel.port2]);

          gtcrnNode = worklet;
          gtcrnWorker = worker;
          nodes.push(worklet);
          pushConfigToWorklet();

          // Splice worklet in front of highpass with zero dropout (starts in bypass until worker ready)
          try {
            source.disconnect(highpass);
          } catch {
            // ignore
          }
          source.connect(worklet);
          worklet.connect(highpass);
        } catch (err) {
          this._gtcrnModulePromise = null;
          if (!destroyed) {
            nsState.status = 'fallback';
            nsState.error = err?.message || 'AudioWorklet unavailable';
            emitNsStatus();
          }
        }
      })();
    } else {
      nsState.status = 'fallback';
      nsState.error = 'AudioWorklet or Worker unsupported';
      emitNsStatus();
    }

    return {
      stream: dest.stream,
      setInputGain(val) {
        const clamped = Math.max(
          0,
          Math.min(4, Number.isFinite(Number(val)) ? Number(val) : 2.2)
        );
        try {
          inGain.gain.setTargetAtTime(clamped, ctx.currentTime, 0.015);
        } catch {
          inGain.gain.value = clamped;
        }
      },
      setVoiceBoost(enabled) {
        const on = Boolean(enabled);
        const targetMakeup = on ? 2.0 : 1.2;
        const targetPresence = on ? 2.5 : 0;
        try {
          makeup.gain.setTargetAtTime(targetMakeup, ctx.currentTime, 0.02);
        } catch {
          makeup.gain.value = targetMakeup;
        }
        try {
          presence.gain.setTargetAtTime(targetPresence, ctx.currentTime, 0.02);
        } catch {
          presence.gain.value = targetPresence;
        }
      },
      setNsConfig({ enabled, intensity, mode, voiceIsolation: iso, abMode } = {}) {
        if (typeof enabled === 'boolean') {
          nsState.enabled = enabled;
          if (!enabled) {
            nsState.status = 'disabled';
          } else if (nsState.status === 'disabled') {
            nsState.status = gtcrnWorker ? 'ready' : 'loading';
          }
        }
        if (typeof intensity === 'number' && Number.isFinite(intensity)) {
          nsState.intensity = Math.max(0, Math.min(1, intensity));
        }
        if (mode === 'adaptive' || mode === 'fidelity' || mode === 'balanced') {
          nsState.mode = mode;
        }
        if (typeof iso === 'boolean') {
          nsState.voiceIsolation = iso;
        }
        if (abMode === 'processed' || abMode === 'original') {
          nsState.abMode = abMode;
        }
        pushConfigToWorklet();
        emitNsStatus();
      },
      setMicTest(enabled) {
        const target = enabled ? 0.95 : 0;
        if (ctx.state === 'suspended' && enabled) {
          ctx.resume().catch(() => {});
        }
        try {
          testGain.gain.setTargetAtTime(target, ctx.currentTime, 0.015);
        } catch {
          testGain.gain.value = target;
        }
      },
      getNsState() {
        return { ...nsState };
      },
      destroy() {
        destroyed = true;
        if (gtcrnWorker) {
          try {
            gtcrnWorker.postMessage({ type: 'dispose' });
          } catch {
            // ignore
          }
          try {
            gtcrnWorker.terminate();
          } catch {
            // ignore
          }
          gtcrnWorker = null;
        }
        gtcrnNode = null;
        for (const node of nodes) {
          try {
            node.disconnect();
          } catch {
            // ignore
          }
        }
      },
    };
  }

  // Lazy master brickwall limiter for all remote voice outputs
  ensureRemoteBus() {
    const ctx = this.ensureContext();
    if (!ctx) return null;
    if (!this.remoteMasterLimiter) {
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -1.5;
      limiter.knee.value = 0;
      limiter.ratio.value = 20;
      limiter.attack.value = 0.001;
      limiter.release.value = 0.06;
      limiter.connect(ctx.destination);
      this.remoteMasterLimiter = limiter;
    }
    return this.remoteMasterLimiter;
  }

  attachRemoteVoice(peerId, stream, initialGain = 1.35) {
    this.detachRemoteVoice(peerId);
    if (!peerId || !stream || stream.getAudioTracks().length === 0) {
      return { routedViaWebAudio: false, hasNode: false };
    }

    const ctx = this.ensureContext();
    const bus = this.ensureRemoteBus();
    if (!ctx || !bus) {
      return { routedViaWebAudio: false, hasNode: false };
    }

    try {
      const source = ctx.createMediaStreamSource(stream);
      const gain = ctx.createGain();
      const clamped = Math.max(
        0,
        Math.min(4.5, Number.isFinite(Number(initialGain)) ? Number(initialGain) : 1.35)
      );
      gain.gain.value = clamped;
      source.connect(gain);
      gain.connect(bus);

      this.remoteNodes.set(peerId, { source, gain, stream });
      return { routedViaWebAudio: ctx.state === 'running', hasNode: true };
    } catch {
      this.detachRemoteVoice(peerId);
      return { routedViaWebAudio: false, hasNode: false };
    }
  }

  setRemoteVoiceGain(peerId, gain) {
    const node = this.remoteNodes.get(peerId);
    const ctx = this.ctx;
    if (!node || !ctx) return false;

    const clamped = Math.max(
      0,
      Math.min(4.5, Number.isFinite(Number(gain)) ? Number(gain) : 1.35)
    );

    if (ctx.state === 'running') {
      try {
        node.gain.gain.setTargetAtTime(clamped, ctx.currentTime, 0.015);
      } catch {
        node.gain.gain.value = clamped;
      }
      return true;
    }

    // Keep gain synced even while suspended so resume starts at the exact target
    try {
      node.gain.gain.value = clamped;
    } catch {
      // ignore
    }
    return false;
  }

  detachRemoteVoice(peerId) {
    const node = this.remoteNodes.get(peerId);
    if (!node) return;
    try {
      node.source.disconnect();
    } catch {
      // ignore
    }
    try {
      node.gain.disconnect();
    } catch {
      // ignore
    }
    this.remoteNodes.delete(peerId);
  }

  detachAllRemoteVoice() {
    for (const peerId of Array.from(this.remoteNodes.keys())) {
      this.detachRemoteVoice(peerId);
    }
  }

  setSoundsEnabled(enabled) {
    this.soundsEnabled = Boolean(enabled);
  }

  play(type) {
    if (!this.soundsEnabled) return;
    const ctx = this.ensureContext();
    if (!ctx || ctx.state !== 'running') return;

    const now = ctx.currentTime;

    // Gentle lowpass filter removes harsh digital edge for an airy glass character
    const glassTone = ({
      freq,
      endFreq = null,
      start = 0,
      duration = 0.16,
      vol = 0.035,
      harmonicRatio = 2,
      harmonicGain = 0.16,
      filterFreq = 3800,
    }) => {
      const t0 = now + start;
      const attack = Math.min(0.012, duration * 0.2);

      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(filterFreq, t0);
      filter.Q.setValueAtTime(0.6, t0);
      filter.connect(ctx.destination);

      // Pure sine fundamental
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t0);
      if (endFreq) {
        osc.frequency.exponentialRampToValueAtTime(endFreq, t0 + duration);
      }

      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.linearRampToValueAtTime(vol, t0 + attack);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);

      osc.connect(gain);
      gain.connect(filter);
      osc.start(t0);
      osc.stop(t0 + duration + 0.025);

      // Subtle crystalline glass overtone with faster shimmer decay
      if (harmonicRatio && harmonicGain > 0) {
        const shimmerDur = Math.max(0.045, duration * 0.62);
        const harm = ctx.createOscillator();
        const hGain = ctx.createGain();
        harm.type = 'sine';
        harm.frequency.setValueAtTime(freq * harmonicRatio, t0);
        if (endFreq) {
          harm.frequency.exponentialRampToValueAtTime(endFreq * harmonicRatio, t0 + shimmerDur);
        }

        hGain.gain.setValueAtTime(0.0001, t0);
        hGain.gain.linearRampToValueAtTime(vol * harmonicGain, t0 + attack * 0.8);
        hGain.gain.exponentialRampToValueAtTime(0.0001, t0 + shimmerDur);

        harm.connect(hGain);
        hGain.connect(filter);
        harm.start(t0);
        harm.stop(t0 + shimmerDur + 0.025);
      }
    };

    switch (type) {
      case 'join':
        // Ascending crystalline glass triad (G5 -> B5 -> D6)
        glassTone({ freq: 783.99, start: 0, duration: 0.16, vol: 0.036, harmonicRatio: 2, harmonicGain: 0.18 });
        glassTone({ freq: 987.77, start: 0.065, duration: 0.18, vol: 0.038, harmonicRatio: 2, harmonicGain: 0.16 });
        glassTone({ freq: 1174.66, start: 0.13, duration: 0.24, vol: 0.034, harmonicRatio: 1.5, harmonicGain: 0.14 });
        break;
      case 'leave':
        // Airy descending glass fourth (A5 -> E5)
        glassTone({ freq: 880.0, start: 0, duration: 0.14, vol: 0.034, harmonicRatio: 2, harmonicGain: 0.12, filterFreq: 3200 });
        glassTone({ freq: 659.25, start: 0.075, duration: 0.2, vol: 0.032, harmonicRatio: 1.5, harmonicGain: 0.1, filterFreq: 2800 });
        break;
      case 'mute':
        // Subtle downward glass tap (E5 -> B4)
        glassTone({ freq: 659.25, endFreq: 493.88, start: 0, duration: 0.085, vol: 0.03, harmonicRatio: 1.5, harmonicGain: 0.1, filterFreq: 2600 });
        break;
      case 'unmute':
        // Subtle upward glass tap (B4 -> E5)
        glassTone({ freq: 493.88, endFreq: 659.25, start: 0, duration: 0.09, vol: 0.032, harmonicRatio: 2, harmonicGain: 0.15, filterFreq: 3600 });
        break;
      case 'deafen':
        // Soft damped descending glass pulse (D5 -> A4)
        glassTone({ freq: 587.33, start: 0, duration: 0.09, vol: 0.032, harmonicRatio: 1.5, harmonicGain: 0.08, filterFreq: 2200 });
        glassTone({ freq: 440.0, endFreq: 369.99, start: 0.06, duration: 0.14, vol: 0.03, harmonicRatio: 1.5, harmonicGain: 0.06, filterFreq: 1900 });
        break;
      case 'stream-start':
        // Radiant crystalline glass arpeggio (C6 -> E6 -> G6)
        glassTone({ freq: 1046.5, start: 0, duration: 0.15, vol: 0.032, harmonicRatio: 1.5, harmonicGain: 0.14, filterFreq: 4200 });
        glassTone({ freq: 1318.51, start: 0.06, duration: 0.17, vol: 0.034, harmonicRatio: 1.5, harmonicGain: 0.14, filterFreq: 4200 });
        glassTone({ freq: 1567.98, start: 0.12, duration: 0.24, vol: 0.03, harmonicRatio: 2, harmonicGain: 0.1, filterFreq: 4400 });
        break;
      case 'stream-stop':
        // Gentle descending glass close (G5 -> D5)
        glassTone({ freq: 783.99, start: 0, duration: 0.12, vol: 0.03, harmonicRatio: 1.5, harmonicGain: 0.1, filterFreq: 3200 });
        glassTone({ freq: 587.33, start: 0.07, duration: 0.17, vol: 0.028, harmonicRatio: 1.5, harmonicGain: 0.08, filterFreq: 2800 });
        break;
      case 'message':
        // Ultra-delicate water-glass droplet (B5 -> C6)
        glassTone({ freq: 987.77, endFreq: 1046.5, start: 0, duration: 0.11, vol: 0.022, harmonicRatio: 2, harmonicGain: 0.16, filterFreq: 4000 });
        break;
      default:
        break;
    }
  }

  // Attach a MediaStream for speaking detection & smooth visual level metering
  attachMonitor(id, stream, { isLocal = false } = {}) {
    this.detachMonitor(id);
    if (!stream || stream.getAudioTracks().length === 0) return;

    const ctx = this.ensureContext();
    if (!ctx) return;

    try {
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.5;
      source.connect(analyser);

      this.monitors.set(id, {
        source,
        analyser,
        data: new Uint8Array(analyser.fftSize),
        speaking: false,
        lastActive: 0,
        isLocal,
        level: 0,
        smoothedLevel: 0,
        lastEmittedLevel: -1,
      });

      this.ensureLoop();
    } catch {
      // Ignore streams that cannot be analyzed
    }
  }

  detachMonitor(id) {
    const mon = this.monitors.get(id);
    if (!mon) return;
    try {
      mon.source.disconnect();
      mon.analyser.disconnect();
    } catch {
      // ignore
    }
    const wasSpeaking = mon.speaking;
    const hadLevel = mon.lastEmittedLevel > 0;
    this.monitors.delete(id);

    if (wasSpeaking && this.speakingCallback) {
      this.speakingCallback(id, false);
    }
    if (hadLevel && this.levelCallback) {
      this.levelCallback(id, 0);
    }
    if (this.monitors.size === 0 && this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  ensureLoop() {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      const now = performance.now();
      for (const [id, mon] of this.monitors) {
        mon.analyser.getByteTimeDomainData(mon.data);
        let sumSq = 0;
        for (let i = 0; i < mon.data.length; i++) {
          const norm = (mon.data[i] - 128) / 128;
          sumSq += norm * norm;
        }
        const rms = Math.sqrt(sumSq / mon.data.length);
        mon.level = Math.min(1, rms * 4.5);

        if (mon.isLocal && this.meterCallback) {
          this.meterCallback(mon.level);
        }

        // Smooth attack/release envelope (0..1) for liquid avatar halo animation
        const targetLevel =
          rms > 0.008 ? Math.min(1, Math.pow((rms - 0.006) * 5.2, 0.85)) : 0;
        const alpha = targetLevel > mon.smoothedLevel ? 0.45 : 0.22;
        mon.smoothedLevel += (targetLevel - mon.smoothedLevel) * alpha;
        if (mon.smoothedLevel < 0.01) mon.smoothedLevel = 0;

        if (this.levelCallback) {
          const quantized = Math.round(mon.smoothedLevel * 100) / 100;
          if (quantized !== mon.lastEmittedLevel) {
            mon.lastEmittedLevel = quantized;
            this.levelCallback(id, quantized);
          }
        }

        const threshold = 0.022;
        if (rms > threshold) {
          mon.lastActive = now;
          if (!mon.speaking) {
            mon.speaking = true;
            this.speakingCallback?.(id, true);
          }
        } else if (mon.speaking && now - mon.lastActive > 280) {
          mon.speaking = false;
          this.speakingCallback?.(id, false);
        }
      }
    }, 50);
  }

  destroy() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const id of Array.from(this.monitors.keys())) {
      this.detachMonitor(id);
    }
    this.detachAllRemoteVoice();
    if (this.remoteMasterLimiter) {
      try {
        this.remoteMasterLimiter.disconnect();
      } catch {
        // ignore
      }
      this.remoteMasterLimiter = null;
    }
  }
}
