// Lazy-loaded P2P Diagnostics, Identity Backup Portability & TURN Configuration Modal.
// Imported ONLY via `await import('./controllers/diagnostics-modal.js')` on demand.

import {
  detectBrowserCapabilities,
  escapeHtml,
  formatBitrate,
  formatCodecLabel,
  sampleWebMemoryMb,
  shortenPeerId,
  type AdaptiveQualityState,
  type BrowserCapabilities,
  type NsStatusInfo,
  type RTCPeerDiagnostic,
} from '@ridisc/core';
import type {
  HardwareEncoderProbe,
  NativeBroadcastStats,
  PlatformBridge,
} from '@ridisc/platform';
import type { LocalIdentityInfo } from '@ridisc/protocol';
import {
  formatAdaptiveQualityState,
  formatUptime,
  loadStorage,
  removeStorage,
  saveStorage,
} from './storage-device.js';

type ExtendedPeerDiagnostic = RTCPeerDiagnostic & {
  audioPlayoutDelayMs?: number | null;
  videoPlayoutDelayMs?: number | null;
  signalingPath?: 'p2p-dc' | 'rendezvous';
  streamPipeline?:
    | 'native-gpu-zero-copy'
    | 'native-hw-staging'
    | 'native-sw-cpu'
    | 'fallback-webview2'
    | null;
  zeroCopyVram?: boolean | null;
  renderDelayMs?: number | null;
};

export interface DiagnosticsModalElements {
  modalDiag: HTMLElement;
  diagLocalPeerId: HTMLElement;
  btnCopyDiagPeerId: HTMLElement;
  btnDiagReconnect: HTMLElement;
  diagSummary: HTMLElement;
  diagBrowserCapsBlock: HTMLElement;
  diagBrowserCaps: HTMLElement;
  diagPeers: HTMLElement;
  diagAddrsErrors: HTMLElement;
  turnForm: HTMLFormElement;
  turnUrl: HTMLInputElement;
  turnUser: HTMLInputElement;
  turnPass: HTMLInputElement;
  btnDiagExportId: HTMLElement;
  btnDiagImportId: HTMLElement;
  diagImportIdFile: HTMLInputElement;
  diagIdPassForm: HTMLFormElement;
  diagIdPassword: HTMLInputElement;
  btnDiagIdConfirm: HTMLButtonElement;
  btnDiagIdCancel: HTMLElement;
}

export interface DiagnosticsModalContext {
  bridge: PlatformBridge;
  els: DiagnosticsModalElements;
  isDestroyed: () => boolean;
  getLocalPeerId: () => string;
  getNsEnabled: () => boolean;
  getNsInfo: () => NsStatusInfo;
  getRtcDiagnostics: () => Promise<RTCPeerDiagnostic[]>;
  getAdaptiveQualityState: () => AdaptiveQualityState | null;
  hasOutgoingVideo: () => boolean;
  hasActiveScreenShare?: () => boolean;
  getNativeBroadcastStats?: () => Promise<NativeBroadcastStats | null>;
  getVideoRenderDelayMs?: () => number | null;
  getSignalingErrors: () => readonly string[];
  setCustomIceServers: (servers: RTCIceServer[]) => void;
  triggerNetworkReconnect: () => Promise<void>;
  onIdentityImported: (imported: LocalIdentityInfo) => Promise<void>;
  copyText: (text: string, okMsg: string) => Promise<void>;
  toast: (msg: string, type?: 'info' | 'ok' | 'warn' | 'err', ms?: number) => void;
  openModalWithFocus: (modalEl: HTMLElement) => void;
}

export interface DiagnosticsModalController {
  open(): Promise<void>;
  close(): void;
  resetBackupForm(): void;
  refresh(): Promise<void>;
  destroy(): void;
}

export function createDiagnosticsModalController(
  ctx: DiagnosticsModalContext
): DiagnosticsModalController {
  const { bridge, els } = ctx;
  let cachedBrowserCaps: BrowserCapabilities | null = null;
  let cachedHwProbe: HardwareEncoderProbe | null = null;
  let diagRefreshTimer: ReturnType<typeof setInterval> | null = null;
  let idBackupMode: 'export' | 'import' | null = null;
  let pendingImportJson: string | null = null;

  function stopRefreshTimer(): void {
    if (diagRefreshTimer) {
      clearInterval(diagRefreshTimer);
      diagRefreshTimer = null;
    }
  }

  function resetBackupForm(): void {
    idBackupMode = null;
    pendingImportJson = null;
    els.diagIdPassword.value = '';
    els.diagIdPassForm.classList.add('hidden');
  }

  async function renderBrowserCapabilities(): Promise<void> {
    const isWeb = bridge.platform === 'web';
    els.diagBrowserCapsBlock.classList.toggle('hidden', !isWeb);
    if (!isWeb) return;
    try {
      if (!cachedBrowserCaps) {
        cachedBrowserCaps = await detectBrowserCapabilities();
      }
      if (ctx.isDestroyed()) return;
      const c = cachedBrowserCaps;
      const hasWebCodecs =
        typeof globalThis !== 'undefined' &&
        ('VideoEncoder' in globalThis || 'VideoDecoder' in globalThis);
      const items: Array<{ label: string; supported: boolean }> = [
        { label: 'WebRTC', supported: c.webrtc },
        { label: 'WebCodecs', supported: hasWebCodecs },
        { label: 'AudioWorklet', supported: c.audioWorklet },
        { label: 'WASM SIMD', supported: c.wasmSimd },
        { label: 'Workers', supported: c.webWorkers },
        { label: 'IndexedDB', supported: c.indexedDb },
        { label: 'OPFS', supported: c.opfs },
        { label: 'Web Crypto', supported: c.webCrypto },
        { label: 'WebTransport', supported: c.webTransport },
        { label: 'Captura de Tela', supported: c.screenCapture },
        { label: 'Câmera', supported: c.cameraCapture },
        { label: 'Persistência', supported: c.storagePersisted },
      ];
      const browserPill =
        c.browserName && c.browserName !== 'Unknown'
          ? `<span class="diag-cap-pill is-ok"><span class="diag-cap-dot" aria-hidden="true"></span><span>${escapeHtml(c.browserName)}</span></span>`
          : '';
      els.diagBrowserCaps.innerHTML =
        browserPill +
        items
          .map(
            (item) =>
              `<span class="diag-cap-pill ${item.supported ? 'is-ok' : 'is-no'}" title="${escapeHtml(item.label)}: ${item.supported ? 'Suportado' : 'Indisponível'}"><span class="diag-cap-dot" aria-hidden="true"></span><span>${escapeHtml(item.label)}</span></span>`
          )
          .join('');
    } catch {
      els.diagBrowserCaps.innerHTML = '';
    }
  }

  async function refresh(): Promise<void> {
    if (ctx.isDestroyed() || els.modalDiag.classList.contains('hidden')) {
      stopRefreshTimer();
      return;
    }

    const [snap, rtcPeers, nativeBroadcastStats] = await Promise.all([
      bridge.getDiagnostics().catch(() => null),
      ctx.getRtcDiagnostics(),
      ctx.getNativeBroadcastStats ? ctx.getNativeBroadcastStats().catch(() => null) : Promise.resolve(null),
    ]);
    if (ctx.isDestroyed()) return;

    if (!cachedHwProbe && bridge.probeNativeHwEncoders) {
      cachedHwProbe = await bridge.probeNativeHwEncoders().catch(() => null);
      if (ctx.isDestroyed()) return;
    }

    els.diagLocalPeerId.textContent = snap?.localPeerId || ctx.getLocalPeerId() || '—';

    const isWeb = bridge.platform === 'web';
    const natLabel =
      snap?.natStatus === 'public'
        ? 'Público (Direto)'
        : snap?.natStatus === 'private'
          ? 'NAT Privado (DCUtR/Relay)'
          : isWeb
            ? 'WebRTC ICE'
            : 'Detectando...';

    let directCount = snap?.directConnections ?? 0;
    let relayedCount = snap?.relayedConnections ?? 0;
    if (isWeb && directCount === 0 && relayedCount === 0 && rtcPeers.length > 0) {
      for (const rp of rtcPeers) {
        if (rp.connectionState !== 'connected') continue;
        if (/relay/i.test(rp.candidateType || '')) relayedCount += 1;
        else directCount += 1;
      }
    }

    let ramMetricStr = 'Não exposto pelo navegador';
    if (typeof snap?.processRamMb === 'number' && Number.isFinite(snap.processRamMb)) {
      const cpuSuffix =
        typeof snap.processCpuPct === 'number' && Number.isFinite(snap.processCpuPct)
          ? ` · CPU ${snap.processCpuPct.toFixed(1)}%`
          : '';
      ramMetricStr = `${snap.processRamMb.toFixed(1)} MB${cpuSuffix}`;
    } else if (isWeb) {
      const webRamMb = sampleWebMemoryMb();
      ramMetricStr =
        webRamMb !== null ? `${webRamMb.toFixed(1)} MB (Heap JS)` : 'Não exposto pelo navegador';
    }

    const nsInfo = ctx.getNsInfo();
    const nsDiagLabel = !ctx.getNsEnabled()
      ? 'Desativado'
      : nsInfo.status === 'ready' || nsInfo.status === 'active'
        ? `${nsInfo.simd ? 'WASM SIMD' : 'WASM'} · ${nsInfo.inferMs.toFixed(1)}ms · ${nsInfo.nrDb <= 0 ? nsInfo.nrDb.toFixed(0) : `-${nsInfo.nrDb.toFixed(0)}`} dB`
        : nsInfo.status === 'loading'
          ? 'Carregando...'
          : 'Sob demanda (voz)';

    const formatUniversalProbeLabel = (probe: HardwareEncoderProbe): string => {
      const adapterName = probe.gpuAdapterName?.trim() || '';
      const gpuCount = probe.multiGpuCount ?? probe.adapters?.length ?? 0;
      const multiGpuSuffix = gpuCount > 1 ? ` · ${gpuCount} GPUs` : '';
      switch (probe.preferredTier) {
        case 'amf-zero-copy':
          return `Native GPU Zero-Copy · AMD AMF${adapterName ? ` (${adapterName})` : ''}${multiGpuSuffix}`;
        case 'nvenc-zero-copy':
          return `Native GPU Zero-Copy · NVIDIA NVENC${adapterName ? ` (${adapterName})` : ''}${multiGpuSuffix}`;
        case 'qsv-zero-copy':
          return `Native GPU Zero-Copy · Intel Quick Sync${adapterName ? ` (${adapterName})` : ''}${multiGpuSuffix}`;
        case 'mf-hw-zero-copy':
          return `Native GPU Zero-Copy · ${probe.mfEncoderName || 'Media Foundation HW'}${adapterName ? ` (${adapterName})` : ''}${multiGpuSuffix}`;
        case 'mf-sw-native':
          return `Native Engine · MF Software CPU (${probe.mfEncoderName || 'H.264 MFT'})${multiGpuSuffix}`;
        default: {
          if (probe.amfAvailable) {
            return `Native GPU Zero-Copy · AMD AMF${adapterName ? ` (${adapterName})` : ''}${multiGpuSuffix}`;
          }
          if (probe.nvencAvailable) {
            return `Native GPU Zero-Copy · NVIDIA NVENC${adapterName ? ` (${adapterName})` : ''}${multiGpuSuffix}`;
          }
          if (probe.qsvAvailable) {
            return `Native GPU Zero-Copy · Intel Quick Sync${adapterName ? ` (${adapterName})` : ''}${multiGpuSuffix}`;
          }
          if (probe.mfHwAvailable) {
            return `Native GPU Zero-Copy · ${probe.mfEncoderName || 'Media Foundation HW'}${multiGpuSuffix}`;
          }
          if (probe.mfSwAvailable) {
            return `Native Engine · MF Software CPU${multiGpuSuffix}`;
          }
          return `Fallback WebView2 · Browser WebRTC${multiGpuSuffix}`;
        }
      }
    };

    const hasActiveScreen = Boolean(ctx.hasActiveScreenShare?.());
    let pipelineStr: string;
    if (nativeBroadcastStats?.active) {
      const stages = [
        `Cap ${nativeBroadcastStats.captureMs.toFixed(1)}ms`,
        `GPU ${nativeBroadcastStats.gpuScaleMs.toFixed(1)}ms`,
        `Enc ${nativeBroadcastStats.hwEncodeMs.toFixed(1)}ms`,
        `RTP ${nativeBroadcastStats.rtpSendMs.toFixed(1)}ms`,
      ].join(' · ');
      const modePrefix = nativeBroadcastStats.zeroCopyVram
        ? 'Native GPU Zero-Copy'
        : nativeBroadcastStats.mode === 'native-sw-cpu'
          ? 'Native Software (CPU)'
          : 'Native HW (Staging)';
      pipelineStr = `${modePrefix} · ${nativeBroadcastStats.encoderName} (${stages})`;
    } else if (hasActiveScreen) {
      pipelineStr = isWeb
        ? `Browser WebRTC · ${formatAdaptiveQualityState(ctx.getAdaptiveQualityState())}`
        : `Fallback WebView2 · ${formatAdaptiveQualityState(ctx.getAdaptiveQualityState())}`;
    } else if (cachedHwProbe) {
      pipelineStr = `Pronto: ${formatUniversalProbeLabel(cachedHwProbe)}`;
    } else if (isWeb) {
      pipelineStr = 'Pronto: Browser/WebView2 WebRTC (Universal)';
    } else if (ctx.hasOutgoingVideo()) {
      pipelineStr = formatAdaptiveQualityState(ctx.getAdaptiveQualityState());
    } else {
      pipelineStr = 'Automático (sem vídeo ativo)';
    }

    els.diagSummary.innerHTML = `
      <div class="diag-stat">
        <div class="diag-stat-label">Plataforma & Uptime</div>
        <div class="diag-stat-val">${snap?.platform === 'desktop' ? 'Windows libp2p' : 'Web P2P'} · ${formatUptime(snap?.uptimeSecs ?? 0)}</div>
      </div>
      <div class="diag-stat">
        <div class="diag-stat-label">Conexões (Diretas / Relay)</div>
        <div class="diag-stat-val">${directCount} diretas · ${relayedCount} relay</div>
      </div>
      <div class="diag-stat">
        <div class="diag-stat-label">Memória & Desempenho Real</div>
        <div class="diag-stat-val">${escapeHtml(ramMetricStr)}</div>
      </div>
      <div class="diag-stat">
        <div class="diag-stat-label">GTCRN Neural (Latência / NR)</div>
        <div class="diag-stat-val">${escapeHtml(nsDiagLabel)}</div>
      </div>
      <div class="diag-stat">
        <div class="diag-stat-label">Pipeline de Transmissão (Tela Fixa)</div>
        <div class="diag-stat-val">${escapeHtml(pipelineStr)}</div>
      </div>
      <div class="diag-stat">
        <div class="diag-stat-label">Descoberta & NAT</div>
        <div class="diag-stat-val">${escapeHtml(natLabel)} · ${snap?.mdnsActive ? 'mDNS ON' : `${snap?.dhtPeersCount ?? 0} DHT`}</div>
      </div>
    `;

    const buildRtcPeerChips = (rp: ExtendedPeerDiagnostic): string[] => {
      const rtcChips: string[] = [];
      if (rp.signalingPath === 'p2p-dc') {
        rtcChips.push(
          '<span class="diag-chip diag-chip--signal-p2p">Sinalização · P2P direto</span>'
        );
      } else if (rp.signalingPath === 'rendezvous') {
        rtcChips.push(
          '<span class="diag-chip diag-chip--signal-rendezvous">Sinalização · Rendezvous</span>'
        );
      }
      const audioPlayoutMs =
        typeof rp.audioPlayoutDelayMs === 'number' &&
        Number.isFinite(rp.audioPlayoutDelayMs) &&
        rp.audioPlayoutDelayMs >= 0
          ? Math.round(rp.audioPlayoutDelayMs * 10) / 10
          : null;
      const audioParts = [
        rp.audioCodec ? formatCodecLabel(rp.audioCodec) : null,
        rp.audioKbps > 0 ? formatBitrate(rp.audioKbps) : null,
        audioPlayoutMs !== null ? `JB ${audioPlayoutMs}ms` : null,
      ].filter(Boolean);
      if (audioParts.length > 0) {
        rtcChips.push(
          `<span class="diag-chip diag-chip--audio">Áudio · ${escapeHtml(audioParts.join(' · '))}</span>`
        );
      }
      const videoPlayoutMs =
        typeof rp.videoPlayoutDelayMs === 'number' &&
        Number.isFinite(rp.videoPlayoutDelayMs) &&
        rp.videoPlayoutDelayMs >= 0
          ? Math.round(rp.videoPlayoutDelayMs * 10) / 10
          : null;
      const hwBadge =
        rp.hwAccelerated === true ? 'HW' : rp.hwAccelerated === false ? 'SW' : null;
      const implLabel = rp.encoderImpl || rp.decoderImpl || null;
      const videoParts = [
        rp.videoCodec ? formatCodecLabel(rp.videoCodec) : null,
        hwBadge,
        typeof rp.videoFps === 'number' && rp.videoFps > 0 ? `${rp.videoFps}fps` : null,
        rp.videoKbps > 0 ? formatBitrate(rp.videoKbps) : null,
        videoPlayoutMs !== null ? `JB ${videoPlayoutMs}ms` : null,
      ].filter(Boolean);
      if (videoParts.length > 0) {
        const titleAttr = implLabel ? ` title="${escapeHtml(implLabel)}"` : '';
        rtcChips.push(
          `<span class="diag-chip diag-chip--video"${titleAttr}>Vídeo · ${escapeHtml(videoParts.join(' · '))}</span>`
        );
      }
      if (rp.streamPipeline === 'native-gpu-zero-copy') {
        const encTag = rp.encoderImpl ? ` · ${rp.encoderImpl}` : '';
        rtcChips.push(
          `<span class="diag-chip diag-chip--direct">Native GPU Zero-Copy${escapeHtml(encTag)}</span>`
        );
      } else if (rp.streamPipeline === 'native-hw-staging') {
        const encTag = rp.encoderImpl ? ` · ${rp.encoderImpl}` : '';
        rtcChips.push(
          `<span class="diag-chip diag-chip--video">Native HW Staging${escapeHtml(encTag)}</span>`
        );
      } else if (rp.streamPipeline === 'native-sw-cpu') {
        const encTag = rp.encoderImpl ? ` · ${rp.encoderImpl}` : '';
        rtcChips.push(
          `<span class="diag-chip">Native Software (CPU)${escapeHtml(encTag)}</span>`
        );
      } else if (rp.streamPipeline === 'fallback-webview2') {
        rtcChips.push('<span class="diag-chip">Fallback WebView2</span>');
      }
      const liveRenderMs =
        typeof rp.renderDelayMs === 'number' && Number.isFinite(rp.renderDelayMs)
          ? rp.renderDelayMs
          : ctx.getVideoRenderDelayMs?.() ?? null;
      const stageParts = [
        typeof rp.encodeDelayMs === 'number' && Number.isFinite(rp.encodeDelayMs)
          ? `enc ${rp.encodeDelayMs}ms`
          : null,
        typeof rp.packetSendDelayMs === 'number' && Number.isFinite(rp.packetSendDelayMs)
          ? `tx ${rp.packetSendDelayMs}ms`
          : null,
        typeof rp.oneWayNetworkMs === 'number' && Number.isFinite(rp.oneWayNetworkMs)
          ? `rede ${rp.oneWayNetworkMs}ms`
          : null,
        typeof rp.jitterBufferDelayMs === 'number' && Number.isFinite(rp.jitterBufferDelayMs)
          ? `jb ${rp.jitterBufferDelayMs}ms`
          : null,
        typeof rp.decodeDelayMs === 'number' && Number.isFinite(rp.decodeDelayMs)
          ? `dec ${rp.decodeDelayMs}ms`
          : null,
        typeof liveRenderMs === 'number' && Number.isFinite(liveRenderMs)
          ? `render ${liveRenderMs}ms`
          : null,
        typeof rp.estimatedE2eMs === 'number' && Number.isFinite(rp.estimatedE2eMs)
          ? `E2E ${rp.estimatedE2eMs}ms`
          : null,
        typeof rp.framesDropped === 'number' && rp.framesDropped > 0
          ? `drops ${rp.framesDropped}`
          : null,
        rp.qualityLimitationReason && rp.qualityLimitationReason !== 'none'
          ? `lim:${rp.qualityLimitationReason}`
          : null,
      ].filter(Boolean);
      if (stageParts.length > 0) {
        rtcChips.push(
          `<span class="diag-chip diag-chip--video">Etapas · ${escapeHtml(stageParts.join(' · '))}</span>`
        );
      }
      return rtcChips;
    };

    const rtcMap = new Map(rtcPeers.map((p) => [p.peerId, p as ExtendedPeerDiagnostic]));
    const netPeers = snap?.peers ?? [];
    const seen = new Set<string>();
    const rows: string[] = [];

    for (const np of netPeers) {
      seen.add(np.peerId);
      const rp = rtcMap.get(np.peerId);
      const rtt = rp?.rttMs ?? np.rttMs;
      const metaParts = [
        np.transport.toUpperCase(),
        rtt !== null ? `${rtt}ms` : '—',
        typeof rp?.jitterMs === 'number' ? `jitter ${rp.jitterMs}ms` : null,
        typeof rp?.packetLossPct === 'number' ? `perda ${rp.packetLossPct}%` : null,
        rp?.candidateType && rp.candidateType !== '—' ? rp.candidateType : null,
      ].filter(Boolean);

      const chips: string[] = [
        `<span class="diag-chip ${np.direct ? 'diag-chip--direct' : 'diag-chip--relayed'}">${np.direct ? 'Direta' : 'Retransmitida'}</span>`,
      ];
      if (rp) chips.push(...buildRtcPeerChips(rp));

      rows.push(`
        <div class="diag-peer-row">
          <div class="diag-peer-top">
            <strong>${escapeHtml(np.name || shortenPeerId(np.peerId))}</strong>
            <span class="diag-peer-meta">${escapeHtml(metaParts.join(' · '))}</span>
          </div>
          <div class="diag-peer-streams">${chips.join('')}</div>
        </div>
      `);
    }

    for (const rawRp of rtcPeers) {
      if (seen.has(rawRp.peerId)) continue;
      const rp = rawRp as ExtendedPeerDiagnostic;
      const metaParts = [
        rp.connectionState,
        `DC:${rp.dcState}`,
        rp.rttMs !== null ? `${rp.rttMs}ms` : '—',
        typeof rp.jitterMs === 'number' ? `jitter ${rp.jitterMs}ms` : null,
        typeof rp.packetLossPct === 'number' ? `perda ${rp.packetLossPct}%` : null,
        rp.candidateType,
      ].filter(Boolean);

      const chips = buildRtcPeerChips(rp);

      rows.push(`
        <div class="diag-peer-row">
          <div class="diag-peer-top">
            <strong>${escapeHtml(rp.name)}</strong>
            <span class="diag-peer-meta">${escapeHtml(metaParts.join(' · '))}</span>
          </div>
          ${chips.length > 0 ? `<div class="diag-peer-streams">${chips.join('')}</div>` : ''}
        </div>
      `);
    }

    els.diagPeers.innerHTML =
      rows.length > 0
        ? rows.join('')
        : '<div class="diag-peer-row"><span>Nenhum peer conectado no momento. Entre em uma sala usando a mesma senha para iniciar conexões P2P.</span></div>';

    const addrsHtml =
      snap && snap.listenAddrs.length > 0
        ? `<div><strong>Listen Addrs:</strong><br>${snap.listenAddrs.map((a) => escapeHtml(a)).join('<br>')}</div>`
        : '<div><strong>Listen Addrs:</strong> Nenhum endereço de escuta TCP/QUIC (modo navegador)</div>';
    const combinedErrors = [...(snap?.recentErrors ?? []), ...ctx.getSignalingErrors()].slice(-8);
    const errsHtml =
      combinedErrors.length > 0
        ? `<div class="diag-err-line"><strong>Erros recentes de rede / sinalização:</strong><br>${combinedErrors.map((e) => escapeHtml(e)).join('<br>')}</div>`
        : '<div><strong>Erros recentes:</strong> Nenhum erro registrado</div>';
    els.diagAddrsErrors.innerHTML = addrsHtml + errsHtml;
  }

  // Bind diagnostics-only event listeners once on lazy initialization
  const onCopyPeerId = (): void => {
    void ctx.copyText(ctx.getLocalPeerId(), 'Peer ID copiado!');
  };

  const onReconnect = async (): Promise<void> => {
    ctx.toast('Reconectando rede P2P e rotas...', 'info');
    try {
      await ctx.triggerNetworkReconnect();
      await refresh();
      ctx.toast('Reconexão P2P concluída!', 'ok');
    } catch (err) {
      ctx.toast(err instanceof Error ? err.message : 'Erro ao reconectar.', 'err');
    }
  };

  const onTurnSubmit = (e: Event): void => {
    e.preventDefault();
    const urls = els.turnUrl.value.trim();
    if (!urls) {
      removeStorage('lc_turn');
      ctx.setCustomIceServers([]);
      ctx.toast('Servidor TURN removido.', 'info');
      return;
    }
    const cfg: RTCIceServer = {
      urls,
      username: els.turnUser.value.trim() || undefined,
      credential: els.turnPass.value.trim() || undefined,
    };
    saveStorage('lc_turn', JSON.stringify(cfg));
    ctx.setCustomIceServers([cfg]);
    ctx.toast('Servidor TURN salvo para próximas conexões P2P!', 'ok');
  };

  const onExportClick = (): void => {
    idBackupMode = 'export';
    pendingImportJson = null;
    els.diagIdPassword.value = '';
    els.diagIdPassword.placeholder = 'Crie uma senha para o arquivo de backup (mín. 6 caracteres)';
    els.btnDiagIdConfirm.textContent = 'Baixar Backup';
    els.diagIdPassForm.classList.remove('hidden');
    els.diagIdPassword.focus();
  };

  const onImportClick = (): void => {
    els.diagImportIdFile.value = '';
    els.diagImportIdFile.click();
  };

  const onImportFileChange = async (): Promise<void> => {
    const file = els.diagImportIdFile.files?.[0];
    els.diagImportIdFile.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      if (!text.trim()) {
        ctx.toast('O arquivo de backup está vazio.', 'warn');
        return;
      }
      idBackupMode = 'import';
      pendingImportJson = text;
      els.diagIdPassword.value = '';
      els.diagIdPassword.placeholder = `Senha do backup "${file.name}"`;
      els.btnDiagIdConfirm.textContent = 'Importar';
      els.diagIdPassForm.classList.remove('hidden');
      els.diagIdPassword.focus();
    } catch {
      ctx.toast('Não foi possível ler o arquivo selecionado.', 'err');
    }
  };

  const onIdPassSubmit = async (e: Event): Promise<void> => {
    e.preventDefault();
    const mode = idBackupMode;
    const pass = els.diagIdPassword.value;
    if (!mode) return;
    if (mode === 'export' && (!pass || pass.length < 6)) {
      ctx.toast('Digite uma senha com pelo menos 6 caracteres.', 'warn');
      els.diagIdPassword.focus();
      return;
    }
    if (mode === 'import' && !pass) {
      ctx.toast('Digite a senha do backup.', 'warn');
      els.diagIdPassword.focus();
      return;
    }

    els.btnDiagIdConfirm.disabled = true;
    try {
      if (mode === 'export') {
        const json = await bridge.exportIdentity(pass);
        const blob = new Blob([json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        const suffix =
          (ctx.getLocalPeerId() || 'local').replace(/[^a-zA-Z0-9_-]/g, '').slice(-8) || 'backup';
        a.href = url;
        a.download = `ridisc-identity-${suffix}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        resetBackupForm();
        ctx.toast('Backup de identidade exportado com sucesso!', 'ok', 3600);
      } else if (mode === 'import' && pendingImportJson) {
        const imported = await bridge.importIdentity(pendingImportJson, pass);
        if (ctx.isDestroyed()) return;
        await ctx.onIdentityImported(imported);
        resetBackupForm();
        await refresh();
        ctx.toast('Identidade restaurada! Seu Peer ID agora está sincronizado.', 'ok', 4200);
      }
    } catch (err) {
      ctx.toast(
        err instanceof Error && err.message
          ? err.message
          : 'Falha ao processar backup. Verifique a senha e o arquivo.',
        'err',
        4500
      );
    } finally {
      els.btnDiagIdConfirm.disabled = false;
    }
  };

  els.btnCopyDiagPeerId.addEventListener('click', onCopyPeerId);
  els.btnDiagReconnect.addEventListener('click', onReconnect);
  els.turnForm.addEventListener('submit', onTurnSubmit);
  els.btnDiagExportId.addEventListener('click', onExportClick);
  els.btnDiagImportId.addEventListener('click', onImportClick);
  els.diagImportIdFile.addEventListener('change', onImportFileChange);
  els.btnDiagIdCancel.addEventListener('click', resetBackupForm);
  els.diagIdPassForm.addEventListener('submit', onIdPassSubmit);

  return {
    async open(): Promise<void> {
      resetBackupForm();
      void renderBrowserCapabilities();
      ctx.openModalWithFocus(els.modalDiag);
      els.diagLocalPeerId.textContent = ctx.getLocalPeerId() || '—';
      try {
        const savedTurn = JSON.parse(loadStorage('lc_turn', 'null') || 'null') as {
          urls?: string;
          username?: string;
          credential?: string;
        } | null;
        if (savedTurn) {
          els.turnUrl.value = savedTurn.urls ?? '';
          els.turnUser.value = savedTurn.username ?? '';
          els.turnPass.value = savedTurn.credential ?? '';
        }
      } catch {
        // ignore
      }
      await refresh();
      stopRefreshTimer();
      diagRefreshTimer = setInterval(() => {
        void refresh();
      }, 2000);
    },
    close(): void {
      stopRefreshTimer();
      resetBackupForm();
    },
    resetBackupForm,
    refresh,
    destroy(): void {
      stopRefreshTimer();
      resetBackupForm();
      els.btnCopyDiagPeerId.removeEventListener('click', onCopyPeerId);
      els.btnDiagReconnect.removeEventListener('click', onReconnect);
      els.turnForm.removeEventListener('submit', onTurnSubmit);
      els.btnDiagExportId.removeEventListener('click', onExportClick);
      els.btnDiagImportId.removeEventListener('click', onImportClick);
      els.diagImportIdFile.removeEventListener('change', onImportFileChange);
      els.btnDiagIdCancel.removeEventListener('click', resetBackupForm);
      els.diagIdPassForm.removeEventListener('submit', onIdPassSubmit);
    },
  };
}
