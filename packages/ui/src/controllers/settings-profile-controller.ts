// Settings, Profile, Hub Mode, Noise Suppression UI, Standalone Mic Test, Audio Sinks & Diagnostics Modal Controller.
// Platform-agnostic — communicates exclusively through injected PlatformBridge.

import {
  AVATAR_COLORS,
  AudioEngine,
  FileTransferManager,
  MAX_NAME_LEN,
  RTCMesh,
  applyPerformanceMode,
  compressAvatarFile,
  isValidAvatarUrl,
  routeAudioSink,
  type NsStatusInfo,
  type ThemeStudioHandle,
  type VoiceProcessorHandle,
} from '@ridisc/core';
import type { NativeBroadcastStats, PlatformBridge } from '@ridisc/platform';
import type { DiagnosticsModalController } from './diagnostics-modal.js';
import type { RoomApprovalUiController } from './room-approval-ui.js';
import {
  removeStorage,
  sanitizeSafeAvatar,
  sanitizeSafeColor,
  saveStorage,
  type createModalFocusTrap,
} from './storage-device.js';
import type { AppElements, AppState, ToastFn } from './app-dom-state.js';

const STANDALONE_MIC_TEST_MONITOR_ID = '__mic_test_local__';

type MediaElementWithSinkId = HTMLMediaElement & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

export interface SettingsProfileControllerDeps {
  bridge: PlatformBridge;
  state: AppState;
  els: AppElements;
  audio: AudioEngine;
  modalFocusTrap: ReturnType<typeof createModalFocusTrap>;
  toast: ToastFn;
  isDestroyed: () => boolean;
  getRtc: () => RTCMesh | null;
  getFileTransfer: () => FileTransferManager;
  getThemeStudio: () => ThemeStudioHandle | null;
  getRoomApprovalUi: () => RoomApprovalUiController | null;
  getLastSyncedBridgeName: () => string;
  syncAvatarPickers: (overrideName?: string | null) => void;
  syncPwaInstallUi: () => void;
  broadcastProfileUpdate: () => Promise<void>;
  syncVoiceSidetone: () => void;
  syncRtcVoiceMode: () => void;
  acquireRawMicStream: (stillRequested?: () => boolean) => Promise<MediaStream>;
  reacquireLocalMicIfNeeded: () => Promise<void>;
  applyDeafenToAudioElements: () => void;
  isNativeBroadcastActive: () => boolean;
  getNativeBroadcastStats: () => Promise<NativeBroadcastStats | null>;
  getLiveVideoRenderDelayMs: () => number | null;
  triggerNetworkReconnectForDiag: () => Promise<void>;
  disconnectFromActiveRoom: () => void;
  initRtcMesh: () => void;
  reconcileActiveRoomPeers: () => void;
  renderAll: () => void;
  renderNetworkStatus: () => void;
  onCloseExtraMobileDrawers?: () => void;
}

export function createSettingsProfileController(deps: SettingsProfileControllerDeps) {
  const {
    bridge,
    state,
    els,
    audio,
    modalFocusTrap,
    toast,
    isDestroyed,
    getRtc,
    getFileTransfer,
    getThemeStudio,
    getRoomApprovalUi,
    getLastSyncedBridgeName,
    syncAvatarPickers,
    syncPwaInstallUi,
    broadcastProfileUpdate,
    syncVoiceSidetone,
    syncRtcVoiceMode,
    acquireRawMicStream,
    reacquireLocalMicIfNeeded,
    applyDeafenToAudioElements,
    isNativeBroadcastActive,
    getNativeBroadcastStats,
    getLiveVideoRenderDelayMs,
    triggerNetworkReconnectForDiag,
    disconnectFromActiveRoom,
    initRtcMesh,
    reconcileActiveRoomPeers,
    renderAll,
    renderNetworkStatus,
  } = deps;

  let standaloneMicTestStream: MediaStream | null = null;
  let standaloneMicTestProcessor: VoiceProcessorHandle | null = null;
  let standaloneMicTestSeq = 0;
  let avatarSeq = 0;
  let deviceListSeq = 0;
  let micTestPending = false;
  let diagModalCtrl: DiagnosticsModalController | null = null;
  let diagModalLoadPromise: Promise<DiagnosticsModalController> | null = null;
  let settingsNameTimer: ReturnType<typeof setTimeout> | null = null;
  let settingsRevision = 0;

  function setHubMode(mode: 'create' | 'join'): void {
    state.hubMode = mode === 'create' ? 'create' : 'join';
    const isCreate = state.hubMode === 'create';
    els.hubModeTabs.querySelectorAll<HTMLElement>('[data-hub-mode]').forEach((btn) => {
      const active = btn.dataset.hubMode === state.hubMode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });

    els.hubRoomNameWrap.classList.toggle('hidden', !isCreate);
    els.hubPassWrap.classList.remove('hidden');
    els.hubRoomNameLabel.innerHTML = 'Nome da sala <em class="field-opt">(opcional)</em>';
    els.hubRoomName.placeholder = 'Ex: Call da galera, Jogos...';
    els.hubPassLabel.textContent = isCreate ? 'Crie uma senha para a sala' : 'Senha da sala';
    els.hubRoomPassword.placeholder = isCreate
      ? 'Defina a senha da sala'
      : 'Digite a senha da sala';
    els.btnHubSubmit.textContent = isCreate ? 'Criar e Entrar na Sala' : 'Entrar na Sala';
    els.hubError.classList.add('hidden');
  }

  function showHubError(message: string): void {
    els.hubError.textContent = message;
    els.hubError.classList.remove('hidden', 'is-shake');
    void els.hubError.offsetWidth;
    els.hubError.classList.add('is-shake');
  }

  function renderColorSwatches(container: HTMLElement): void {
    container.innerHTML = AVATAR_COLORS.map(
      (c) =>
        `<button type="button" class="swatch ${c === state.profile.color ? 'selected' : ''}" data-color="${c}" style="background-color:${c}" aria-label="Cor ${c}"></button>`
    ).join('');
  }

  async function handleAvatarFileSelected(file: File, { liveSync = false } = {}): Promise<void> {
    const request = ++avatarSeq;
    const peerId = state.peerId;
    const current = () => request === avatarSeq && !isDestroyed() && peerId === state.peerId;
    if (!file.type.startsWith('image/')) {
      toast('Selecione um arquivo de imagem válido (PNG, JPG ou WebP).', 'warn');
      return;
    }
    try {
      const dataUrl = await compressAvatarFile(file);
      if (!current()) return;
      if (!isValidAvatarUrl(dataUrl)) throw new Error('Formato de imagem não suportado.');
      state.profile.avatar = dataUrl;
      saveStorage('lc_avatar', dataUrl);
      syncAvatarPickers();
      if (liveSync) {
        await broadcastProfileUpdate();
        if (!current()) return;
        toast('Foto de perfil atualizada!', 'ok');
      }
    } catch (err) {
      if (!current()) return;
      toast(err instanceof Error ? err.message : 'Não foi possível processar a foto.', 'err');
    }
  }

  function removeProfileAvatar({ liveSync = false } = {}): void {
    avatarSeq++;
    if (!state.profile.avatar) return;
    state.profile.avatar = null;
    removeStorage('lc_avatar');
    syncAvatarPickers();
    if (liveSync) {
      void broadcastProfileUpdate();
      toast('Foto de perfil removida.', 'info');
    }
  }

  function flushSettingsName(): void {
    if (settingsNameTimer) {
      clearTimeout(settingsNameTimer);
      settingsNameTimer = null;
    }
    const newName = els.settingsName.value.trim().slice(0, MAX_NAME_LEN);
    if (newName && (newName !== state.profile.name || newName !== getLastSyncedBridgeName())) {
      state.profile.name = newName;
      els.hubName.value = newName;
      saveStorage('lc_name', newName);
      syncAvatarPickers(newName);
      void broadcastProfileUpdate();
    }
  }

  function scheduleSettingsNameFlush(draft: string): void {
    if (settingsNameTimer) clearTimeout(settingsNameTimer);
    if (draft) settingsNameTimer = setTimeout(flushSettingsName, 320);
  }

  function handleNsStatusUpdate(info: NsStatusInfo): void {
    state.nsStatus = { ...state.nsStatus, ...info };
    // If GTCRN worker fails or enters fallback on an unsupported device, gracefully enable native browser NS
    if ((info.status === 'error' || info.status === 'fallback') && state.audioSettings.nsEnabled) {
      const rawTrack = state.rawMicStream?.getAudioTracks()[0];
      if (rawTrack?.applyConstraints) {
        rawTrack
          .applyConstraints({
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          })
          .catch(() => {});
      }
    }
    renderNsUi();
  }

  function pushNsConfigToProcessor(): void {
    state.voiceProcessor?.setNsConfig({
      enabled: state.audioSettings.nsEnabled,
      intensity: state.audioSettings.nsIntensity,
      mode: state.audioSettings.nsMode,
      voiceIsolation: state.audioSettings.voiceIsolation,
      abMode: state.abMode,
    });
  }

  function stopStandaloneMicTest(): void {
    standaloneMicTestSeq += 1;
    micTestPending = false;
    els.btnSettingsMicTest.disabled = false;
    els.btnMicTest.disabled = false;
    audio.detachMonitor(STANDALONE_MIC_TEST_MONITOR_ID);
    if (standaloneMicTestProcessor) {
      try {
        standaloneMicTestProcessor.setCallSidetone(false);
        standaloneMicTestProcessor.setMicTest(false);
      } catch {
        // ignore
      }
      try { standaloneMicTestProcessor.destroy(); } catch { /* still release the input */ }
      standaloneMicTestProcessor = null;
    }
    if (standaloneMicTestStream) {
      const old = standaloneMicTestStream;
      standaloneMicTestStream = null;
      for (const t of old.getTracks()) {
        try {
          t.stop();
        } catch {
          // ignore
        }
      }
    }
    if (!state.voiceProcessor) {
      els.settingsMicMeter.style.width = '0%';
    }
  }

  function renderMicTestUi(): void {
    els.optVoiceSidetone.checked = state.audioSettings.voiceSidetone;
    const active = state.micTestActive;
    els.btnSettingsMicTest.classList.toggle('is-testing', active);
    els.btnSettingsMicTest.setAttribute('aria-pressed', String(active));
    els.settingsMicTestLabel.textContent = active ? 'Parar Teste' : 'Testar Microfone';
    els.settingsMicTestStatus.classList.toggle('is-active', active);
    els.settingsMicTestStatus.textContent = active
      ? 'Ouvindo seu microfone agora (0 ms)'
      : 'Ouça seu microfone agora';
  }

  function stopMicTestSafe(): void {
    const wasActive = state.micTestActive || state.abMode !== 'processed' || Boolean(standaloneMicTestStream);
    stopStandaloneMicTest();
    state.micTestActive = false;
    state.abMode = 'processed';
    state.voiceProcessor?.setMicTest(false);
    syncVoiceSidetone();
    if (wasActive) pushNsConfigToProcessor();
    renderMicTestUi();
    renderNsUi();
  }

  async function toggleSettingsMicTest(): Promise<void> {
    if (state.micTestActive || micTestPending) {
      stopMicTestSafe();
      return;
    }
    if (els.modalSettings.classList.contains('hidden')) {
      stopMicTestSafe();
      return;
    }

    const reqId = ++standaloneMicTestSeq;
    const valid = () => reqId === standaloneMicTestSeq && !isDestroyed() &&
      !els.modalSettings.classList.contains('hidden');
    micTestPending = true;
    try {
      await audio.resumeIfNeeded();
    } catch {
      if (valid()) toast('Não foi possível ativar o áudio neste dispositivo.', 'warn');
      if (reqId === standaloneMicTestSeq) micTestPending = false;
      return;
    }
    if (reqId !== standaloneMicTestSeq) return;
    micTestPending = false;
    if (!valid()) return;
    if (state.audioSettings.outputDeviceId) {
      void audio.setOutputDevice(state.audioSettings.outputDeviceId);
    }

    // Inside an active voice call: reuse existing VoiceProcessor without dropping the call or doubling sidetone
    if (state.voiceProcessor) {
      if (state.profile.muted || state.profile.deafened) {
        stopMicTestSafe();
        toast('Desmute o microfone antes de testar o retorno local.', 'warn');
        return;
      }
      state.micTestActive = true;
      state.voiceProcessor.setCallSidetone(false);
      state.voiceProcessor.setMicTest(true);
      renderMicTestUi();
      renderNsUi();
      return;
    }

    // Outside a voice call: acquire selected microphone cleanly for real-time 0 ms self-test + live meter
    if (!navigator.mediaDevices?.getUserMedia) {
      toast('Microfone não suportado neste navegador ou dispositivo.', 'warn');
      return;
    }
    micTestPending = true;
    els.btnSettingsMicTest.disabled = true;
    els.btnMicTest.disabled = true;
    els.settingsMicTestStatus.textContent = 'Acessando microfone...';
    try {
      const rawStream = await acquireRawMicStream(() => valid() && !state.voiceProcessor);
      const track = rawStream.getAudioTracks()[0];
      if (!valid() || state.voiceProcessor || !track || track.readyState === 'ended') {
        for (const t of rawStream.getTracks()) t.stop();
        return;
      }
      standaloneMicTestStream = rawStream;
      track.addEventListener('ended', () => {
        if (reqId === standaloneMicTestSeq && standaloneMicTestStream === rawStream) stopMicTestSafe();
      }, { once: true });
      const proc = audio.createVoiceProcessor(rawStream, {
        inputGain: state.audioSettings.micGain,
        voiceBoost: false,
        channelCount: 1,
        nsEnabled: false,
      });
      if (!proc) {
        stopMicTestSafe();
        toast('Não foi possível iniciar o motor de áudio para teste.', 'err');
        return;
      }
      standaloneMicTestProcessor = proc;
      audio.attachMonitor(STANDALONE_MIC_TEST_MONITOR_ID, rawStream, { isLocal: true });
      proc.setMicTest(true);
      state.micTestActive = true;
      void refreshMicSelectList();
    } catch {
      if (reqId === standaloneMicTestSeq && !isDestroyed()) {
        stopMicTestSafe();
        toast('Não foi possível acessar o microfone. Verifique as permissões.', 'warn', 4000);
      }
    } finally {
      if (reqId === standaloneMicTestSeq && !isDestroyed()) {
        micTestPending = false;
        els.btnSettingsMicTest.disabled = false;
        els.btnMicTest.disabled = false;
        renderMicTestUi();
        renderNsUi();
      }
    }
  }

  function renderNsUi(): void {
    const s = state.audioSettings;
    const info = state.voiceProcessor?.getNsState() ?? state.nsStatus;
    const status = !s.nsEnabled
      ? 'disabled'
      : info.status || (state.voiceProcessor ? 'loading' : 'disabled');

    els.optNsEnabled.checked = s.nsEnabled;
    els.nsControlsBody.classList.toggle('is-disabled', !s.nsEnabled);

    const intensityPct = Math.round(s.nsIntensity * 100);
    els.settingsNsIntensity.value = String(intensityPct);
    els.settingsNsIntensity.style.setProperty('--range-pct', `${intensityPct}%`);
    els.settingsNsIntensityVal.textContent = `${intensityPct}%`;
    els.optVoiceIsolation.checked = s.voiceIsolation;

    els.nsModeGroup.querySelectorAll<HTMLElement>('[data-ns-mode]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.nsMode === s.nsMode);
    });

    els.abCompareGroup.querySelectorAll<HTMLElement>('[data-ab-mode]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.abMode === state.abMode);
    });

    els.btnMicTest.classList.toggle('is-testing', state.micTestActive);
    els.btnMicTest.textContent = state.micTestActive ? 'Parar Teste' : 'Testar Microfone';

    els.nsStatusDot.className = 'ns-status-dot';
    if ((status === 'active' || status === 'ready') && s.nsEnabled) {
      els.nsStatusDot.classList.add('is-active');
      const engine = info.simd ? 'GTCRN WASM SIMD' : 'GTCRN WASM';
      const ms = typeof info.inferMs === 'number' ? ` · ${info.inferMs.toFixed(1)} ms` : '';
      els.nsStatusText.textContent = `${engine}${ms}`;
    } else if (status === 'loading') {
      els.nsStatusDot.classList.add('is-loading');
      els.nsStatusText.textContent = 'Carregando modelo...';
    } else if (status === 'fallback') {
      els.nsStatusDot.classList.add('is-fallback');
      els.nsStatusText.textContent = 'Fallback';
    } else if (status === 'error') {
      els.nsStatusDot.classList.add('is-error');
      els.nsStatusText.textContent = 'Erro';
    } else {
      els.nsStatusDot.classList.add('is-disabled');
      els.nsStatusText.textContent = s.nsEnabled ? 'Pronto' : 'Desativado';
    }

    if (!s.nsEnabled) {
      els.nsTelemetry.textContent = 'Supressão neural desativada';
    } else if (status === 'active' || status === 'ready') {
      const inferStr = `${info.inferMs.toFixed(1)} ms / 16 ms`;
      const nrVal = `${info.nrDb <= 0 ? info.nrDb.toFixed(0) : `-${info.nrDb.toFixed(0)}`} dB`;
      const abTag = state.abMode === 'original' ? ' · Ouvindo Original (Bypass)' : '';
      els.nsTelemetry.textContent = `Inferência: ${inferStr} · Redução: ${nrVal}${abTag}`;
    } else if (status === 'loading') {
      els.nsTelemetry.textContent = 'Inicializando motor neural GTCRN em WebAssembly...';
    } else if (status === 'fallback' || status === 'error') {
      els.nsTelemetry.textContent = info.message || info.error || 'Usando filtro de fallback do navegador';
    } else {
      els.nsTelemetry.textContent = 'Aguardando entrada na sala de voz para telemetria ao vivo';
    }
  }

  const SETTINGS_RAIL_SECTION_IDS = [
    'settings-sec-profile',
    'settings-sec-appearance',
    'settings-sec-audio',
  ] as const;

  const settingsRailEl =
    typeof els.modalSettings?.querySelector === 'function'
      ? els.modalSettings.querySelector<HTMLElement>('#settings-rail')
      : null;
  const settingsBodyEl =
    typeof els.modalSettings?.querySelector === 'function'
      ? els.modalSettings.querySelector<HTMLElement>('#settings-modal-body')
      : null;

  let settingsRailScrollRaf = 0;
  let settingsRailScrollLockUntil = 0;

  function setActiveSettingsRail(sectionId: string): void {
    if (!settingsRailEl || typeof settingsRailEl.querySelectorAll !== 'function') return;
    const buttons = settingsRailEl.querySelectorAll<HTMLElement>('[data-settings-rail]');
    buttons.forEach((btn) => {
      const active = btn.dataset.settingsRail === sectionId;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-current', active ? 'true' : 'false');
    });
  }

  function syncSettingsRailFromScroll(): void {
    if (!settingsRailEl || !settingsBodyEl || typeof settingsBodyEl.querySelector !== 'function') return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now < settingsRailScrollLockUntil) return;

    const scrollTop = settingsBodyEl.scrollTop;
    const maxScroll = Math.max(0, settingsBodyEl.scrollHeight - settingsBodyEl.clientHeight);
    if (maxScroll > 20 && scrollTop >= maxScroll - 24) {
      setActiveSettingsRail('settings-sec-audio');
      return;
    }

    const bodyRect =
      typeof settingsBodyEl.getBoundingClientRect === 'function'
        ? settingsBodyEl.getBoundingClientRect()
        : null;
    let activeId: string = SETTINGS_RAIL_SECTION_IDS[0];
    for (const secId of SETTINGS_RAIL_SECTION_IDS) {
      const secEl = settingsBodyEl.querySelector<HTMLElement>(`#${secId}`);
      if (!secEl) continue;
      const offsetTop = bodyRect && typeof secEl.getBoundingClientRect === 'function'
        ? secEl.getBoundingClientRect().top - bodyRect.top
        : secEl.offsetTop - settingsBodyEl.offsetTop - scrollTop;
      if (offsetTop <= 72) {
        activeId = secId;
      }
    }
    setActiveSettingsRail(activeId);
  }

  const onSettingsRailClick = (ev: Event): void => {
    const target = ev.target as HTMLElement | null;
    const btn = target?.closest<HTMLElement>('[data-settings-rail]');
    const secId = btn?.dataset.settingsRail;
    if (!secId || !settingsBodyEl || typeof settingsBodyEl.querySelector !== 'function') return;
    const secEl = settingsBodyEl.querySelector<HTMLElement>(`#${secId}`);
    if (!secEl) return;
    setActiveSettingsRail(secId);
    settingsRailScrollLockUntil =
      (typeof performance !== 'undefined' ? performance.now() : Date.now()) + 440;
    if (typeof secEl.scrollIntoView === 'function') {
      secEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  const onSettingsBodyScroll = (): void => {
    if (settingsRailScrollRaf) return;
    if (typeof requestAnimationFrame === 'function') {
      settingsRailScrollRaf = requestAnimationFrame(() => {
        settingsRailScrollRaf = 0;
        syncSettingsRailFromScroll();
      });
    } else {
      syncSettingsRailFromScroll();
    }
  };

  if (settingsRailEl && typeof settingsRailEl.addEventListener === 'function') {
    settingsRailEl.addEventListener('click', onSettingsRailClick);
  }
  if (settingsBodyEl && typeof settingsBodyEl.addEventListener === 'function') {
    settingsBodyEl.addEventListener('scroll', onSettingsBodyScroll, { passive: true });
  }

  async function openSettingsModal(): Promise<void> {
    settingsRevision++;
    if (settingsBodyEl && typeof settingsBodyEl.scrollTop === 'number') {
      settingsBodyEl.scrollTop = 0;
    }
    setActiveSettingsRail('settings-sec-profile');
    els.settingsName.value = state.profile.name;
    renderColorSwatches(els.settingsColors);
    syncAvatarPickers(state.profile.name);

    const micPct = Math.round(state.audioSettings.micGain * 100);
    const outPct = Math.round(state.audioSettings.outputVolume * 100);
    els.settingsMicGain.value = String(micPct);
    els.settingsMicGain.style.setProperty('--range-pct', `${Math.round((micPct / 400) * 100)}%`);
    els.settingsMicGainVal.textContent = `${micPct}%`;
    els.settingsOutVol.value = String(outPct);
    els.settingsOutVol.style.setProperty('--range-pct', `${Math.round((outPct / 250) * 100)}%`);
    els.settingsOutVolVal.textContent = `${outPct}%`;
    els.optVoiceBoost.checked = state.audioSettings.voiceBoost;
    els.optVoiceSidetone.checked = state.audioSettings.voiceSidetone;
    els.optStudio.checked = state.audioSettings.studioMode;
    els.optSfx.checked = state.audioSettings.soundsEnabled;

    // Desktop Behavior
    els.settingsPlatformBadge.textContent =
      bridge.platform === 'desktop' ? 'Windows Desktop' : 'Web Estático';

    const isDesktop = bridge.platform === 'desktop';
    els.desktopTrayRow.classList.toggle('hidden', !isDesktop);
    els.desktopAutostartRow.classList.toggle('hidden', !isDesktop);
    syncPwaInstallUi();

    els.optPerfMode.checked = state.appBehavior.performanceMode;
    els.optMinimizeTray.checked = state.appBehavior.minimizeToTray;
    els.optAutostart.checked = state.appBehavior.autostart;

    renderMicTestUi();
    renderNsUi();
    renderNetworkStatus();
    getThemeStudio()?.syncUi();
    modalFocusTrap.open(els.modalSettings, els.settingsName);
    await refreshMicSelectList();
  }

  async function applySinkIdToElement(
    el: HTMLMediaElement | null | undefined,
    sinkId: string
  ): Promise<boolean> {
    if (!el) return false;
    const ext = el as MediaElementWithSinkId;
    return routeAudioSink(ext, sinkId, () => !isDestroyed());
  }

  async function applyOutputDeviceToAllSinks(sinkId: string): Promise<void> {
    const targetId = typeof sinkId === 'string' ? sinkId : '';
    const tasks: Promise<unknown>[] = [
      audio.setOutputDevice(targetId),
      applySinkIdToElement(els.screenVideo, targetId),
      applySinkIdToElement(els.lightboxVideo, targetId),
      applySinkIdToElement(els.wpVideo, targetId),
    ];
    for (const el of state.remoteAudioEls.values()) {
      tasks.push(applySinkIdToElement(el, targetId));
    }
    if (state.activeAudioPlayer.audio) {
      tasks.push(applySinkIdToElement(state.activeAudioPlayer.audio, targetId));
    }
    await Promise.allSettled(tasks);
  }

  async function refreshMicSelectList(): Promise<void> {
    const request = ++deviceListSeq;
    const systemOption = '<option value="">Padrão do sistema</option>';
    if (!els.settingsMicSelect.options.length) els.settingsMicSelect.innerHTML = systemOption;
    if (!els.settingsSpeakerSelect.options.length) els.settingsSpeakerSelect.innerHTML = systemOption;
    const sinkSupported =
      typeof HTMLMediaElement !== 'undefined' &&
      typeof (HTMLMediaElement.prototype as MediaElementWithSinkId).setSinkId === 'function';
    els.settingsSpeakerSelect.disabled = !sinkSupported;
    els.settingsSpeakerSelect.title = sinkSupported
      ? 'Escolher dispositivo padrão de saída de som'
      : 'Seleção de dispositivo de saída controlada pelo sistema neste navegador';
    try {
      if (navigator.mediaDevices?.enumerateDevices) {
        const devices = await navigator.mediaDevices.enumerateDevices();
        if (request !== deviceListSeq || isDestroyed()) return;
        els.settingsMicSelect.innerHTML = systemOption;
        els.settingsSpeakerSelect.innerHTML = systemOption;
        const mics = devices.filter((d) => d.kind === 'audioinput');
        let micIdx = 1;
        for (const mic of mics) {
          if (!mic.deviceId || mic.deviceId === 'default') continue;
          const opt = document.createElement('option');
          opt.value = mic.deviceId;
          opt.textContent = mic.label || `Microfone ${micIdx} (${mic.deviceId.slice(0, 6)})`;
          if (mic.deviceId === state.audioSettings.deviceId) opt.selected = true;
          els.settingsMicSelect.appendChild(opt);
          micIdx += 1;
        }
        const speakers = devices.filter((d) => d.kind === 'audiooutput');
        let spkIdx = 1;
        for (const spk of speakers) {
          if (!spk.deviceId || spk.deviceId === 'default') continue;
          const opt = document.createElement('option');
          opt.value = spk.deviceId;
          opt.textContent = spk.label || `Saída de áudio ${spkIdx} (${spk.deviceId.slice(0, 6)})`;
          if (spk.deviceId === state.audioSettings.outputDeviceId) opt.selected = true;
          els.settingsSpeakerSelect.appendChild(opt);
          spkIdx += 1;
        }
      }
    } catch {
      // ignore
    }
  }

  async function saveSettings(): Promise<void> {
    const revision = ++settingsRevision;
    const current = () => revision === settingsRevision && !isDestroyed();
    let complete = true;
    const persist = (key: string, value: string | null) => {
      if (!saveStorage(key, value)) complete = false;
    };
    if (settingsNameTimer) {
      clearTimeout(settingsNameTimer);
      settingsNameTimer = null;
    }

    const newName = els.settingsName.value.trim().slice(0, MAX_NAME_LEN);
    if (newName) {
      state.profile.name = newName;
      els.hubName.value = newName;
      persist('lc_name', newName);
    }

    const prevStudio = state.audioSettings.studioMode;

    // Both selectors persist explicit changes immediately. Empty option lists
    // while permissions are pending must not erase a previously chosen device.
    state.audioSettings.voiceBoost = els.optVoiceBoost.checked;
    state.audioSettings.voiceSidetone = els.optVoiceSidetone.checked;
    state.audioSettings.studioMode = els.optStudio.checked;
    state.audioSettings.micGain = Math.max(0, Math.min(4, Number(els.settingsMicGain.value) / 100));
    state.audioSettings.outputVolume = Math.max(0, Math.min(2.5, Number(els.settingsOutVol.value) / 100));
    state.audioSettings.soundsEnabled = els.optSfx.checked;
    state.audioSettings.nsEnabled = els.optNsEnabled.checked;
    state.audioSettings.nsIntensity = Math.max(0, Math.min(1, Number(els.settingsNsIntensity.value) / 100));
    state.audioSettings.voiceIsolation = els.optVoiceIsolation.checked;

    audio.setSoundsEnabled(state.audioSettings.soundsEnabled);
    persist('lc_device_id', state.audioSettings.deviceId);
    persist('lc_output_device_id', state.audioSettings.outputDeviceId);
    persist('lc_sfx', state.audioSettings.soundsEnabled ? '1' : '0');
    persist('lc_voice_boost', state.audioSettings.voiceBoost ? '1' : '0');
    persist('lc_voice_sidetone', state.audioSettings.voiceSidetone ? '1' : '0');
    persist('lc_studio', state.audioSettings.studioMode ? '1' : '0');
    persist('lc_mic_gain', String(state.audioSettings.micGain));
    persist('lc_out_vol', String(state.audioSettings.outputVolume));
    persist('lc_ns_enabled', state.audioSettings.nsEnabled ? '1' : '0');
    persist('lc_ns_intensity', String(state.audioSettings.nsIntensity));
    persist('lc_ns_mode', state.audioSettings.nsMode);
    persist('lc_voice_isolation', state.audioSettings.voiceIsolation ? '1' : '0');
    persist('lc_color', state.profile.color);
    persist('lc_avatar', state.profile.avatar);

    state.voiceProcessor?.setInputGain(state.audioSettings.micGain);
    state.voiceProcessor?.setVoiceBoost(state.audioSettings.voiceBoost);
    stopMicTestSafe();
    syncVoiceSidetone();
    pushNsConfigToProcessor();
    applyDeafenToAudioElements();
    syncRtcVoiceMode();

    // Save App Behavior via PlatformBridge
    const requested = {
      performanceMode: els.optPerfMode.checked,
      minimizeToTray: els.optMinimizeTray.checked,
      autostart: els.optAutostart.checked,
    };
    try {
      const applied = await bridge.setAppBehavior(requested);
      if (!current()) return;
      state.appBehavior = applied;
      applyPerformanceMode(applied.performanceMode);
      if (applied.autostart !== requested.autostart || applied.minimizeToTray !== requested.minimizeToTray ||
        applied.performanceMode !== requested.performanceMode) complete = false;
    } catch {
      complete = false;
    }

    if (!current()) return;
    if (prevStudio !== state.audioSettings.studioMode) {
      await reacquireLocalMicIfNeeded();
    }

    if (!current()) return;
    await broadcastProfileUpdate();
    if (!current()) return;
    modalFocusTrap.close(els.modalSettings);
    renderAll();
    if (complete) toast('Configurações salvas!', 'ok');
    else toast('Algumas configurações não puderam ser salvas. Confira as preferências ao reabrir o app.', 'warn', 5000);
  }

  async function ensureDiagModalController(): Promise<DiagnosticsModalController> {
    if (diagModalCtrl) return diagModalCtrl;
    if (!diagModalLoadPromise) {
      diagModalLoadPromise = import('./diagnostics-modal.js').then((mod) => {
        const ctrl = mod.createDiagnosticsModalController({
          bridge,
          els: {
            modalDiag: els.modalDiag,
            diagLocalPeerId: els.diagLocalPeerId,
            btnCopyDiagPeerId: els.btnCopyDiagPeerId,
            btnDiagReconnect: els.btnDiagReconnect,
            diagSummary: els.diagSummary,
            diagBrowserCapsBlock: els.diagBrowserCapsBlock,
            diagBrowserCaps: els.diagBrowserCaps,
            diagPeers: els.diagPeers,
            diagAddrsErrors: els.diagAddrsErrors,
            turnForm: els.turnForm,
            turnUrl: els.turnUrl,
            turnUser: els.turnUser,
            turnPass: els.turnPass,
            btnDiagExportId: els.btnDiagExportId,
            btnDiagImportId: els.btnDiagImportId,
            diagImportIdFile: els.diagImportIdFile,
            diagIdPassForm: els.diagIdPassForm,
            diagIdPassword: els.diagIdPassword,
            btnDiagIdConfirm: els.btnDiagIdConfirm,
            btnDiagIdCancel: els.btnDiagIdCancel,
          },
          isDestroyed,
          getLocalPeerId: () => state.peerId,
          getNsEnabled: () => state.audioSettings.nsEnabled,
          getNsInfo: () => state.voiceProcessor?.getNsState() ?? state.nsStatus,
          getRtcDiagnostics: () => {
            const rtc = getRtc();
            return rtc ? rtc.getDiagnostics() : Promise.resolve([]);
          },
          getAdaptiveQualityState: () => {
            const rtc = getRtc();
            return rtc ? rtc.getAdaptiveQualityState() : null;
          },
          hasOutgoingVideo: () => Boolean(state.localScreenStream || state.localCameraStream),
          hasActiveScreenShare: () => Boolean(state.localScreenStream || isNativeBroadcastActive()),
          getNativeBroadcastStats: () => getNativeBroadcastStats(),
          getVideoRenderDelayMs: () => getLiveVideoRenderDelayMs(),
          getSignalingErrors: () => state.signalingErrors,
          setCustomIceServers: (servers) => {
            getRtc()?.setCustomIceServers(servers);
          },
          triggerNetworkReconnect: () => triggerNetworkReconnectForDiag(),
          onIdentityImported: async (imported) => {
            if (isDestroyed()) return;
            settingsRevision++;
            avatarSeq++;
            if (settingsNameTimer) clearTimeout(settingsNameTimer);
            settingsNameTimer = null;
            stopMicTestSafe();
            state.identity = imported;
            state.peerId = imported.peerId;
            state.profile.peerId = imported.peerId;
            if (imported.profile.name) {
              state.profile.name = imported.profile.name.slice(0, MAX_NAME_LEN);
              saveStorage('lc_name', state.profile.name);
              els.hubName.value = state.profile.name;
            }
            if (imported.profile.color) {
              state.profile.color = sanitizeSafeColor(imported.profile.color);
              saveStorage('lc_color', state.profile.color);
            }
            state.profile.avatar = sanitizeSafeAvatar(imported.profile.avatar);
            if (state.profile.avatar) saveStorage('lc_avatar', state.profile.avatar);
            else removeStorage('lc_avatar');

            getFileTransfer().setLocalPeerId(state.peerId);
            if (state.joined || getRoomApprovalUi()?.isWaitingActive()) {
              // Identity changed: invalidate previous peerId-bound admission grants cleanly
              disconnectFromActiveRoom();
            }
            initRtcMesh();
            reconcileActiveRoomPeers();
            syncAvatarPickers(state.profile.name);
            renderAll();
          },
          copyText,
          toast,
          openModalWithFocus: (modalEl) => modalFocusTrap.open(modalEl),
        });
        diagModalCtrl = ctrl;
        return ctrl;
      });
    }
    return diagModalLoadPromise;
  }

  async function openDiagModal(): Promise<void> {
    const ctrl = await ensureDiagModalController();
    if (isDestroyed()) return;
    await ctrl.open();
  }

  function closeDiagModalIfOpen(): void {
    diagModalCtrl?.close();
  }

  function closeMobileDrawers(): void {
    els.membersSidebar.classList.remove('mobile-open');
    els.mobileBackdrop.classList.add('hidden');
    deps.onCloseExtraMobileDrawers?.();
  }

  async function copyText(text: string, okMsg: string): Promise<void> {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      toast(okMsg, 'ok');
    } catch {
      toast(text, 'info', 5000);
    }
  }

  function setStandaloneMicTestInputGain(gain: number): void {
    standaloneMicTestProcessor?.setInputGain(gain);
  }

  function destroy(): void {
    settingsRevision++;
    avatarSeq++;
    deviceListSeq++;
    if (settingsRailScrollRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(settingsRailScrollRaf);
      settingsRailScrollRaf = 0;
    }
    if (settingsRailEl && typeof settingsRailEl.removeEventListener === 'function') {
      settingsRailEl.removeEventListener('click', onSettingsRailClick);
    }
    if (settingsBodyEl && typeof settingsBodyEl.removeEventListener === 'function') {
      settingsBodyEl.removeEventListener('scroll', onSettingsBodyScroll);
    }
    stopMicTestSafe();
    diagModalCtrl?.destroy();
    diagModalCtrl = null;
    diagModalLoadPromise = null;
    if (settingsNameTimer) {
      clearTimeout(settingsNameTimer);
      settingsNameTimer = null;
    }
  }

  return {
    getStandaloneMicTestStream: () => standaloneMicTestStream,
    isMicTestPending: () => micTestPending,
    setStandaloneMicTestInputGain,
    scheduleSettingsNameFlush,
    closeDiagModalIfOpen,
    setHubMode,
    showHubError,
    renderColorSwatches,
    handleAvatarFileSelected,
    removeProfileAvatar,
    flushSettingsName,
    handleNsStatusUpdate,
    pushNsConfigToProcessor,
    stopStandaloneMicTest,
    renderMicTestUi,
    stopMicTestSafe,
    toggleSettingsMicTest,
    renderNsUi,
    openSettingsModal,
    applySinkIdToElement,
    applyOutputDeviceToAllSinks,
    refreshMicSelectList,
    saveSettings,
    ensureDiagModalController,
    openDiagModal,
    closeMobileDrawers,
    copyText,
    destroy,
  };
}

export type SettingsProfileController = ReturnType<typeof createSettingsProfileController>;
