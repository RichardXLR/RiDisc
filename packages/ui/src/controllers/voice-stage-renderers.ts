// Pure XSS-safe renderers for Voice Stage participant cards, Theater Switcher, and Screen Share Presets.

import {
  SCREEN_PRESETS,
  escapeHtml,
  type RTCPeerProfile,
  type ScreenPresetConfig,
} from '@ridisc/core';
import { renderAvatarInner } from './chat-renderers.js';
import { sanitizeSafeColor, sanitizeSafeName } from './storage-device.js';

export interface VoiceParticipantView extends RTCPeerProfile {
  isSelf: boolean;
  connectionType?: string;
}

export interface StreamerSummary {
  peerId: string;
  name: string;
}

export interface RenderVoiceStageGridOptions {
  participants: readonly VoiceParticipantView[];
  isConnectedHere: boolean;
  micGain: number;
  localScreenActive: boolean;
  localCameraActive: boolean;
  localCameraMirrored: boolean;
  remoteScreenPeerIds: ReadonlySet<string>;
  remoteCameraPeerIds: ReadonlySet<string>;
  getPeerVolume: (peerId: string) => number;
  isLocalOwner?: boolean;
  ownerPeerId?: string | null;
  forcedMutedPeers?: ReadonlySet<string>;
  forcedDeafenedPeers?: ReadonlySet<string>;
  spotlight?: { peerId: string; kind: 'screen' | 'camera' } | null;
}

export function renderTheaterSwitcherHtml(
  streamers: readonly StreamerSummary[],
  activePeerId: string | null
): string {
  if (streamers.length <= 1) return '';
  return streamers
    .map(
      (s) =>
        `<button type="button" class="theater-btn ${s.peerId === activePeerId ? 'active' : ''}" data-watch-stream="${escapeHtml(s.peerId)}" aria-pressed="${s.peerId === activePeerId ? 'true' : 'false'}" aria-label="Assistir transmissão de ${escapeHtml(s.name)}">${escapeHtml(s.name)}</button>`
    )
    .join('');
}

interface VoiceCardComputed {
  peerId: string;
  sig: string;
  structSig: string;
  badgeSig: string;
  footerSig: string;
  mediaKey: string;
  isSelf: boolean;
  isMutedOrOff: boolean;
  micStatusText: string;
  volPct: number;
  renderBadgesHtml: () => string;
  renderFooterHtml: () => string;
  renderHtml: () => string;
}

let sharedVoiceTemplate: HTMLTemplateElement | null = null;

function htmlToVoiceCardElement(html: string, doc: Document): HTMLElement | null {
  if (!sharedVoiceTemplate || sharedVoiceTemplate.ownerDocument !== doc) {
    sharedVoiceTemplate = doc.createElement('template');
  }
  sharedVoiceTemplate.innerHTML = html.trim();
  const el = sharedVoiceTemplate.content.firstElementChild as HTMLElement | null;
  sharedVoiceTemplate.content.replaceChildren();
  return el;
}

function computeVoiceCard(
  u: VoiceParticipantView,
  opts: RenderVoiceStageGridOptions,
  micGainText: string
): VoiceCardComputed {
  const isLocalOwner = Boolean(opts.isLocalOwner);
  const spotlight = opts.spotlight ?? null;
  const forcedMuted = opts.forcedMutedPeers;
  const forcedDeafened = opts.forcedDeafenedPeers;

  const hasRemoteStream = opts.remoteScreenPeerIds.has(u.peerId);
  const isLive = u.isSelf
    ? opts.localScreenActive
    : hasRemoteStream || Boolean(u.screenSharing);
  const isLiveConnecting = !u.isSelf && Boolean(u.screenSharing) && !hasRemoteStream;
  const hasCamStream = u.isSelf
    ? opts.localCameraActive
    : opts.remoteCameraPeerIds.has(u.peerId);
  const isCameraOnly = hasCamStream && !isLive;
  const isOwnerMuted = Boolean(forcedMuted?.has(u.peerId));
  const isOwnerDeafened = Boolean(forcedDeafened?.has(u.peerId));
  const isScreenSpotlight = Boolean(
    spotlight && spotlight.peerId === u.peerId && spotlight.kind === 'screen' && isLive
  );
  const isCamSpotlight = Boolean(
    spotlight && spotlight.peerId === u.peerId && spotlight.kind === 'camera' && hasCamStream
  );
  const isSpotlightCard = isScreenSpotlight || isCamSpotlight;
  const volPct = Math.round(opts.getPeerVolume(u.peerId) * 100);
  const safeName = sanitizeSafeName(u.name, 'Participante');
  const safeColor = sanitizeSafeColor(u.color);
  const localCamMirrored = u.isSelf && opts.localCameraMirrored;
  const isMutedOrOff = !u.micAvailable || u.muted || u.deafened;
  const selfStatusText = !u.micAvailable
    ? 'Modo ouvinte'
    : isOwnerDeafened
      ? 'Silenciado pelo dono'
      : u.deafened
        ? 'Áudio ensurdecido'
        : isOwnerMuted
          ? 'Mutado pelo dono'
          : u.muted
            ? 'Microfone mutado'
            : micGainText;

  const mediaKey = `${isLive ? 1 : 0}:${isLiveConnecting ? 1 : 0}:${hasCamStream ? 1 : 0}:${isCameraOnly ? 1 : 0}:${localCamMirrored ? 1 : 0}`;
  const avatarSig = u.avatar ? `${u.avatar.length}:${u.avatar.slice(0, 20)}` : '';
  const structSig = `${u.peerId}|${u.isSelf ? 1 : 0}|${opts.isConnectedHere ? 1 : 0}|${isLocalOwner ? 1 : 0}|${mediaKey}|${isScreenSpotlight ? 1 : 0}${isCamSpotlight ? 1 : 0}|${safeName}|${safeColor}|${avatarSig}`;
  const badgeSig = `${isSpotlightCard ? 1 : 0}${isOwnerDeafened ? 1 : 0}${u.deafened ? 1 : 0}${isOwnerMuted ? 1 : 0}${u.muted ? 1 : 0}${u.micAvailable ? 1 : 0}${hasCamStream ? 1 : 0}${isLive ? 1 : 0}`;
  const footerSig = u.isSelf ? `${isMutedOrOff ? 1 : 0}|${selfStatusText}` : String(volPct);
  const sig = `${structSig}|${badgeSig}|${footerSig}`;

  const watchId = u.isSelf ? 'local' : u.peerId;

  const renderBadgesHtml = (): string => {
    const safeWatchId = escapeHtml(watchId);
    return `${isSpotlightCard ? '<span class="vc-chip vc-chip--spotlight">★ Em destaque</span>' : ''}${isOwnerDeafened ? '<span class="vc-chip vc-chip--owner-lock">Surdo · dono</span>' : u.deafened ? '<span class="vc-chip vc-chip--danger">Surdo</span>' : ''}${!isOwnerDeafened && isOwnerMuted ? '<span class="vc-chip vc-chip--owner-lock">Mudo · dono</span>' : !u.deafened && u.muted ? '<span class="vc-chip vc-chip--danger">Mudo</span>' : ''}${!u.micAvailable ? '<span class="vc-chip">Ouvinte</span>' : ''}${hasCamStream ? '<span class="vc-chip vc-chip--cam">CÂM</span>' : ''}${isLive ? `<button type="button" class="vc-chip vc-chip--live" data-watch-stream="${safeWatchId}" aria-label="Assistir transmissão ao vivo de ${escapeHtml(safeName)}">AO VIVO</button>` : ''}`;
  };

  const renderFooterHtml = (): string => {
    if (u.isSelf) {
      const micIconSvg = isMutedOrOff
        ? `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="2" y1="2" x2="22" y2="22"/><path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2M5 10v2a7 7 0 0 0 12 5M15 9.34V5a3 3 0 0 0-5.68-1.33M9 9v3a3 3 0 0 0 5.12 2.12M12 19v3"/></svg>`
        : `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2M12 19v3"/></svg>`;

      return `
          <div class="self-mic-row ${isMutedOrOff ? 'is-muted' : ''}">
            <span class="self-mic-label">${micIconSvg}<span data-self-mic-label>${escapeHtml(selfStatusText)}</span></span>
            <span class="self-mic-bar" aria-hidden="true"><span class="self-mic-fill"></span></span>
          </div>
        `;
    }
    if (opts.isConnectedHere) {
      return `
          <div class="peer-vol-row">
            <span class="peer-vol-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
                <path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>
              </svg>
            </span>
            <input type="range" min="0" max="250" value="${volPct}" style="--range-pct:${Math.min(100, (volPct / 250) * 100)}%" data-peer-vol="${escapeHtml(u.peerId)}" aria-label="Volume de ${escapeHtml(safeName)}" />
            <span class="peer-vol-pct">${volPct}%</span>
          </div>
        `;
    }
    return '<span class="peer-vol-hint">Entre na chamada para ajustar o volume</span>';
  };

  const renderHtml = (): string => {
    const safeWatchId = escapeHtml(watchId);
    const safePeerId = escapeHtml(u.peerId);
    const watchTitle = isLiveConnecting
      ? 'Conectando transmissão — clique para conectar ao vídeo ao vivo'
      : 'Clique para assistir a transmissão';

    let ownerCardActs = '';
    if (isLocalOwner && (isLive || hasCamStream)) {
      const spotKind = isLive ? 'screen' : 'camera';
      const isSpotActive = isLive ? isScreenSpotlight : isCamSpotlight;
      ownerCardActs = `
          <div class="voice-card-owner-acts">
            <button type="button" class="vc-owner-btn ${isSpotActive ? 'is-active' : ''}" data-stage-mod="spotlight-${spotKind}" data-stage-peer="${safePeerId}" title="${isSpotActive ? 'Remover destaque para a sala' : 'Destacar transmissão para toda a sala'}">
              ${isSpotActive ? '★ Destaque' : '☆ Destacar'}
            </button>
            ${
              !u.isSelf
                ? `<button type="button" class="vc-owner-btn vc-owner-btn--danger" data-stage-mod="stop-${spotKind}" data-stage-peer="${safePeerId}" title="Encerrar ${isLive ? 'transmissão de tela' : 'câmera'} de ${escapeHtml(safeName)}" aria-label="Encerrar ${isLive ? 'transmissão de tela' : 'câmera'}">
                     <svg viewBox="0 0 24 24" width="11" height="11" fill="currentColor" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>
                   </button>`
                : ''
            }
          </div>
        `;
    }

    return `
        <div class="voice-card ${u.isSelf ? 'is-self' : ''} ${isLive ? 'voice-card--live' : ''} ${isLiveConnecting ? 'voice-card--live-connecting' : ''} ${isCameraOnly ? 'voice-card--camera' : ''} ${isSpotlightCard ? 'voice-card--spotlight' : ''}" data-speaking-id="${safePeerId}">
          ${
            isLive && !isLiveConnecting
              ? `<video class="voice-card-preview-video" data-preview-stream="${safeWatchId}" autoplay playsinline muted></video>
                 <div class="voice-card-preview-scrim" aria-hidden="true"></div>`
              : isLiveConnecting
                ? `<div class="voice-card-preview-scrim voice-card-preview-scrim--connecting" aria-hidden="true"></div>`
                : isCameraOnly
                  ? `<video class="voice-card-cam-video ${localCamMirrored ? 'is-local-cam' : ''}" data-camera-stream="${safeWatchId}" autoplay playsinline muted></video>
                     <div class="voice-card-cam-scrim" aria-hidden="true"></div>`
                  : ''
          }
          ${
            isLive && hasCamStream
              ? `<div class="voice-card-cam-pip" aria-hidden="true">
                   <video class="voice-card-cam-pip-video ${localCamMirrored ? 'is-local-cam' : ''}" data-camera-stream="${safeWatchId}" autoplay playsinline muted></video>
                 </div>`
              : ''
          }
          <div class="voice-card-head">
            <div class="voice-card-badges">${renderBadgesHtml()}</div>
            ${ownerCardActs}
          </div>
          <div class="voice-card-body ${isLive ? 'voice-card-body--live' : ''}" ${isLive ? `data-watch-stream="${safeWatchId}" role="button" tabindex="0" title="${watchTitle}" aria-label="${isLiveConnecting ? `Conectar à transmissão de ${escapeHtml(safeName)}` : `Assistir transmissão de ${escapeHtml(safeName)}`}"` : ''}>
            ${
              isCameraOnly
                ? ''
                : `<div class="avatar avatar--lg" data-speaking-id="${safePeerId}" style="background:${safeColor}">
                     ${renderAvatarInner(safeName, u.avatar)}
                   </div>`
            }
            <div class="voice-card-name">
              <span>${escapeHtml(safeName)}</span>
              ${u.isSelf ? '<span class="voice-card-you">você</span>' : ''}
            </div>
            ${
              isLiveConnecting
                ? '<span class="voice-card-watch-hint voice-card-watch-hint--connecting">Conectando transmissão...</span>'
                : isLive
                  ? '<span class="voice-card-watch-hint">Clique para assistir</span>'
                  : ''
            }
          </div>
          <div class="voice-card-footer">
            ${renderFooterHtml()}
          </div>
        </div>
      `;
  };

  return {
    peerId: u.peerId,
    sig,
    structSig,
    badgeSig,
    footerSig,
    mediaKey,
    isSelf: u.isSelf,
    isMutedOrOff,
    micStatusText: selfStatusText,
    volPct,
    renderBadgesHtml,
    renderFooterHtml,
    renderHtml,
  };
}

export function renderVoiceStageGridHtml(opts: RenderVoiceStageGridOptions): string {
  const micPct = Math.round(opts.micGain * 100);
  const micGainText = micPct > 100 ? `Microfone +${micPct}%` : `Microfone ${micPct}%`;
  const spotlight = opts.spotlight ?? null;

  // Move any spotlighted participant to the top of the Voice Grid so their featured card leads cleanly
  const ordered = spotlight
    ? [...opts.participants].sort((a, b) => {
        const aSpot = a.peerId === spotlight.peerId ? 1 : 0;
        const bSpot = b.peerId === spotlight.peerId ? 1 : 0;
        return bSpot - aSpot;
      })
    : opts.participants;

  return ordered.map((u) => computeVoiceCard(u, opts, micGainText).renderHtml()).join('');
}

interface TrackedVoiceCard {
  el: HTMLElement;
  sig: string;
  structSig: string;
  badgeSig: string;
  footerSig: string;
  isMutedOrOff: boolean;
  mediaKey: string;
  badgesEl: HTMLElement | null;
  footerEl: HTMLElement | null;
  selfLabelEl: HTMLElement | null;
  volSlider: HTMLInputElement | null;
  volPctEl: Element | null;
}

function captureTrackedCard(el: HTMLElement, c: VoiceCardComputed): TrackedVoiceCard {
  const volSlider = c.isSelf ? null : el.querySelector<HTMLInputElement>('[data-peer-vol]');
  return {
    el,
    sig: c.sig,
    structSig: c.structSig,
    badgeSig: c.badgeSig,
    footerSig: c.footerSig,
    isMutedOrOff: c.isMutedOrOff,
    mediaKey: c.mediaKey,
    badgesEl: el.querySelector<HTMLElement>('.voice-card-badges'),
    footerEl: el.querySelector<HTMLElement>('.voice-card-footer'),
    selfLabelEl: c.isSelf ? el.querySelector<HTMLElement>('[data-self-mic-label]') : null,
    volSlider,
    volPctEl: volSlider ? volSlider.nextElementSibling : null,
  };
}

function transplantLiveVideos(oldCard: HTMLElement, newCard: HTMLElement): void {
  const selectors = ['video[data-preview-stream]', 'video[data-camera-stream]'] as const;
  for (let i = 0; i < selectors.length; i += 1) {
    const sel = selectors[i]!;
    const oldVid = oldCard.querySelector<HTMLVideoElement>(sel);
    const newVid = newCard.querySelector<HTMLVideoElement>(sel);
    if (
      oldVid &&
      newVid &&
      oldVid.dataset.previewStream === newVid.dataset.previewStream &&
      oldVid.dataset.cameraStream === newVid.dataset.cameraStream
    ) {
      const wasPaused = oldVid.paused;
      oldVid.className = newVid.className;
      newVid.replaceWith(oldVid);
      if (!wasPaused && oldVid.paused && typeof oldVid.play === 'function') {
        void oldVid.play().catch(() => {});
      }
    }
  }
}

export class VoiceStageGridPatcher {
  private readonly cards = new Map<string, TrackedVoiceCard>();
  private order: string[] = [];

  reset(): void {
    this.cards.clear();
    this.order = [];
    if (sharedVoiceTemplate) {
      sharedVoiceTemplate.innerHTML = '';
      sharedVoiceTemplate = null;
    }
  }

  patch(
    container: HTMLElement,
    opts: RenderVoiceStageGridOptions
  ): { mutated: boolean; structuralChanged: boolean } {
    const doc = container.ownerDocument || document;
    const micPct = Math.round(opts.micGain * 100);
    const micGainText = micPct > 100 ? `Microfone +${micPct}%` : `Microfone ${micPct}%`;
    const spotlight = opts.spotlight ?? null;

    const ordered = spotlight
      ? [...opts.participants].sort((a, b) => {
          const aSpot = a.peerId === spotlight.peerId ? 1 : 0;
          const bSpot = b.peerId === spotlight.peerId ? 1 : 0;
          return bSpot - aSpot;
        })
      : opts.participants;

    const computed: VoiceCardComputed[] = new Array(ordered.length);
    for (let i = 0; i < ordered.length; i += 1) {
      computed[i] = computeVoiceCard(ordered[i]!, opts, micGainText);
    }

    // Strict DOM integrity guard: if external code populated/cleared/mutated container,
    // wipe stale DOM children before rebuilding tracked map so cards can NEVER duplicate.
    if (container.children.length !== this.cards.size) {
      if (container.children.length > 0) {
        container.replaceChildren();
      }
      this.cards.clear();
      this.order = [];
    }

    // Fast zero-op path
    if (computed.length === this.order.length && computed.length === this.cards.size) {
      let allSame = true;
      for (let i = 0; i < computed.length; i += 1) {
        const c = computed[i]!;
        if (this.order[i] !== c.peerId || this.cards.get(c.peerId)?.sig !== c.sig) {
          allSame = false;
          break;
        }
      }
      if (allSame) {
        return { mutated: false, structuralChanged: false };
      }
    }

    let mutated = false;
    let structuralChanged = false;

    const nextPeerSet = new Set<string>();
    for (let i = 0; i < computed.length; i += 1) {
      nextPeerSet.add(computed[i]!.peerId);
    }

    // 1) Remove departed peers
    for (const [pid, tracked] of Array.from(this.cards.entries())) {
      if (!nextPeerSet.has(pid)) {
        tracked.el.remove();
        this.cards.delete(pid);
        mutated = true;
        structuralChanged = true;
      }
    }

    // 2) Update existing cards or create newly joined ones
    const activeEl = doc.activeElement;
    for (let i = 0; i < computed.length; i += 1) {
      const c = computed[i]!;
      const tracked = this.cards.get(c.peerId);
      if (!tracked) {
        const fresh = htmlToVoiceCardElement(c.renderHtml(), doc);
        if (!fresh) continue;
        this.cards.set(c.peerId, captureTrackedCard(fresh, c));
        const refNode = container.children[i] ?? null;
        container.insertBefore(fresh, refNode);
        mutated = true;
        structuralChanged = true;
        continue;
      }

      if (tracked.sig === c.sig) {
        // Ensure DOM position matches ordered index
        if (container.children[i] !== tracked.el) {
          container.insertBefore(tracked.el, container.children[i] ?? null);
          mutated = true;
        }
        continue;
      }

      // High-speed in-place micro-patch: card skeleton & media slots unchanged
      // (covers mute/deafen/owner-lock/micGain/peer-volume ticks with ZERO card rebuild or <video> detach!)
      if (tracked.structSig === c.structSig) {
        if (tracked.badgeSig !== c.badgeSig) {
          if (tracked.badgesEl) {
            tracked.badgesEl.innerHTML = c.renderBadgesHtml();
          }
          tracked.badgeSig = c.badgeSig;
        }
        if (tracked.footerSig !== c.footerSig) {
          if (c.isSelf) {
            if (tracked.isMutedOrOff !== c.isMutedOrOff) {
              if (tracked.footerEl) {
                tracked.footerEl.innerHTML = c.renderFooterHtml();
                tracked.selfLabelEl = tracked.footerEl.querySelector<HTMLElement>('[data-self-mic-label]');
              }
              tracked.isMutedOrOff = c.isMutedOrOff;
            } else if (tracked.selfLabelEl && tracked.selfLabelEl.textContent !== c.micStatusText) {
              tracked.selfLabelEl.textContent = c.micStatusText;
            }
          } else {
            const slider = tracked.volSlider;
            if (slider && slider !== activeEl) {
              slider.value = String(c.volPct);
              slider.style.setProperty('--range-pct', `${Math.min(100, (c.volPct / 250) * 100)}%`);
              if (tracked.volPctEl) tracked.volPctEl.textContent = `${c.volPct}%`;
            }
          }
          tracked.footerSig = c.footerSig;
        }
        tracked.sig = c.sig;
        mutated = true;
        if (container.children[i] !== tracked.el) {
          container.insertBefore(tracked.el, container.children[i] ?? null);
        }
        continue;
      }

      // Replace ONLY this peer's card (never disturbing other peers' <video> elements),
      // and transplant live <video> nodes when this peer's own video slots remained identical!
      const nextEl = htmlToVoiceCardElement(c.renderHtml(), doc);
      if (nextEl) {
        if (tracked.mediaKey === c.mediaKey) {
          transplantLiveVideos(tracked.el, nextEl);
        }
        if (tracked.el.classList.contains('speaking')) {
          nextEl.classList.add('speaking');
        }
        tracked.el.replaceWith(nextEl);
        this.cards.set(c.peerId, captureTrackedCard(nextEl, c));
        mutated = true;
        structuralChanged = true;
        if (container.children[i] !== nextEl) {
          container.insertBefore(nextEl, container.children[i] ?? null);
        }
      }
    }

    this.order = computed.map((c) => c.peerId);
    return { mutated, structuralChanged };
  }
}

export function renderScreenPresetsHtml(
  selectedPresetKey: string,
  presets: Readonly<Record<string, ScreenPresetConfig>> = SCREEN_PRESETS,
  opts?: { fpsOverride?: number | null }
): string {
  const entries = Object.entries(presets);
  const singlePreset = entries.length === 1;
  const overrideFps =
    !singlePreset &&
    typeof opts?.fpsOverride === 'number' &&
    Number.isFinite(opts.fpsOverride) &&
    opts.fpsOverride > 0
      ? Math.round(opts.fpsOverride)
      : null;
  return entries
    .map(([key, p]) => {
      const splitTitle = p.label.split(' (');
      const rawTitle = splitTitle[0] ?? p.label;
      const parenSub = splitTitle[1] ? splitTitle[1].replace(/\)\s*$/, '').trim() : '';
      const dotParts = rawTitle
        .split('·')
        .map((s) => s.trim())
        .filter(Boolean);
      const resLabel = dotParts[0] || (p.height ? `${p.height}p` : rawTitle);
      const subLabel =
        p.width && p.height ? `${p.width} × ${p.height}` : '';
      const fps = overrideFps ?? (Number(p.frameRate) || 60);
      const isHighFps = fps >= 60;
      const fpsLabel = fps >= 120 ? `Max ${fps}fps` : `${fps}fps`;
      const mbps = p.maxBitrate
        ? `${(p.maxBitrate / 1_000_000).toFixed(p.maxBitrate % 1_000_000 === 0 ? 0 : 1)} Mbps`
        : '';
      const isSelected = selectedPresetKey === key || singlePreset;
      return `
        <button
          type="button"
          class="preset-card ${singlePreset ? 'preset-card--single' : ''} ${isSelected ? 'selected' : ''}"
          data-preset="${escapeHtml(key)}"
          aria-pressed="${isSelected ? 'true' : 'false'}"
        >
          <div class="preset-head">
            <div class="preset-title-wrap">
              <span class="preset-radio" aria-hidden="true"></span>
              <span class="preset-title">${escapeHtml(resLabel)}</span>
            </div>
            <div class="preset-badges">
              <span class="preset-fps ${isHighFps ? 'preset-fps--60' : ''}">${escapeHtml(fpsLabel)}</span>
              ${mbps ? `<span class="preset-rate">${escapeHtml(mbps)}</span>` : ''}
            </div>
          </div>
          ${subLabel ? `<div class="preset-sub">${escapeHtml(subLabel)}</div>` : ''}
        </button>
      `;
    })
    .join('');
}
