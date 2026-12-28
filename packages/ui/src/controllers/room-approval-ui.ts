// Modular UI controller for Room Entry Approval (Waiting Room + Owner Real-Time Approvals)
// Zero-leak event lifecycle, strict XSS sanitization, Apple Liquid Glass responsive UX.

import { escapeHtml } from '@ridisc/core';
import type { RoomKnockRequest } from '@ridisc/protocol';
import {
  sanitizeSafeAvatar,
  sanitizeSafeColor,
  sanitizeSafeName,
} from './storage-device.js';

export type WaitingRoomVisualState = 'hidden' | 'pending' | 'approved' | 'rejected' | 'closed';

export interface WaitingRoomRenderPayload {
  status: WaitingRoomVisualState;
  roomName?: string;
  ownerName?: string;
  selfName?: string;
  selfColor?: string;
  selfAvatar?: string | null;
  statusText?: string;
  statusSub?: string;
}

export interface RoomApprovalUiCallbacks {
  onApprovePeer: (peerId: string) => Promise<void> | void;
  onRejectPeer: (peerId: string) => Promise<void> | void;
  onCancelWaiting: () => Promise<void> | void;
  onBackFromWaiting: () => void;
  onNewRequestAlert: (req: RoomKnockRequest) => void;
}

export interface RoomApprovalUiController {
  isWaitingActive(): boolean;
  setWaitingState(payload: WaitingRoomRenderPayload): void;
  setOwnerVisibility(isOwnerInRoom: boolean): void;
  updatePendingRequests(requests: readonly RoomKnockRequest[]): void;
  closePanel(): void;
  resetAll(): void;
  destroy(): void;
}

function renderAvatarInto(
  el: HTMLElement,
  name: string,
  color: string,
  avatar: string | null
): void {
  const safeName = sanitizeSafeName(name, 'Participante');
  const safeColor = sanitizeSafeColor(color);
  const safeAvatar = sanitizeSafeAvatar(avatar);
  el.textContent = '';
  el.style.background = safeAvatar ? 'transparent' : safeColor;
  if (safeAvatar) {
    const img = document.createElement('img');
    img.src = safeAvatar;
    img.alt = safeName;
    img.decoding = 'async';
    img.className = 'avatar-img';
    el.appendChild(img);
  } else {
    el.textContent = (safeName[0] || '?').toUpperCase();
  }
}

function formatRelativeAge(tsMs: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
  if (sec < 5) return 'agora mesmo';
  if (sec < 60) return `há ${sec}s`;
  const min = Math.floor(sec / 60);
  return `há ${min} min`;
}

export function createRoomApprovalUiController(
  callbacks: RoomApprovalUiCallbacks
): RoomApprovalUiController {
  const $opt = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
    document.getElementById(id) as T | null;

  const btnApprovals = $opt<HTMLButtonElement>('btn-room-approvals');
  const approvalsBadge = $opt('room-approvals-badge');
  const approvalsPanel = $opt('room-approvals-panel');
  const approvalsList = $opt('room-approvals-list');
  const approvalsCountLabel = $opt('room-approvals-count-label');
  const btnApprovalsClose = $opt<HTMLButtonElement>('btn-approvals-close');

  const knockBanner = $opt('room-knock-banner');
  const knockBannerAvatar = $opt('room-knock-banner-avatar');
  const knockBannerName = $opt('room-knock-banner-name');
  const knockBannerSub = $opt('room-knock-banner-sub');
  const btnKnockBannerAccept = $opt<HTMLButtonElement>('btn-knock-banner-accept');
  const btnKnockBannerReject = $opt<HTMLButtonElement>('btn-knock-banner-reject');
  const btnKnockBannerDismiss = $opt<HTMLButtonElement>('btn-knock-banner-dismiss');

  const waitingRoomEl = $opt('room-waiting-room');
  const waitingCardEl = $opt('room-waiting-card');
  const waitingKickerEl = $opt('waiting-kicker');
  const waitingRoomNameEl = $opt('waiting-room-name');
  const waitingOwnerNameEl = $opt('waiting-owner-name');
  const waitingStatusTextEl = $opt('waiting-status-text');
  const waitingStatusSubEl = $opt('waiting-status-sub');
  const waitingSelfAvatarEl = $opt('waiting-self-avatar');
  const waitingSelfNameEl = $opt('waiting-self-name');
  const btnWaitingCancel = $opt<HTMLButtonElement>('btn-waiting-cancel');
  const btnWaitingBack = $opt<HTMLButtonElement>('btn-waiting-back');

  let waitingState: WaitingRoomVisualState = 'hidden';
  let ownerVisible = false;
  let panelOpen = false;
  let pendingRequests: RoomKnockRequest[] = [];
  let bannerPeerId: string | null = null;
  let bannerDismissedForId: string | null = null;
  const knownRequestKeys = new Set<string>();
  const decisions = new Map<string, { requestId: string; approve: boolean }>();
  let decisionError: string | null = null;
  let destroyed = false;

  const setPanelOpen = (open: boolean): void => {
    panelOpen = open && ownerVisible;
    approvalsPanel?.classList.toggle('hidden', !panelOpen);
    btnApprovals?.setAttribute('aria-expanded', String(panelOpen));
    btnApprovals?.classList.toggle('active', panelOpen);
    if (panelOpen) {
      // Hide floating banner while full queue panel is open to prevent duplicate controls
      knockBanner?.classList.add('hidden');
    } else {
      renderBanner();
    }
  };

  const renderBadgeAndButton = (): void => {
    if (!btnApprovals || !approvalsBadge) return;
    btnApprovals.classList.toggle('hidden', !ownerVisible);
    const count = pendingRequests.length;
    btnApprovals.classList.toggle('has-pending', ownerVisible && count > 0);
    if (count > 0) {
      approvalsBadge.textContent = count > 99 ? '99+' : String(count);
      approvalsBadge.classList.remove('hidden');
      btnApprovals.title = count === 1
        ? '1 solicitação de entrada pendente'
        : `${count} solicitações de entrada pendentes`;
    } else {
      approvalsBadge.textContent = '0';
      approvalsBadge.classList.add('hidden');
      btnApprovals.title = 'Solicitações de entrada na sala';
    }
  };

  const renderBanner = (): void => {
    if (!knockBanner || !ownerVisible || panelOpen) {
      knockBanner?.classList.add('hidden');
      return;
    }
    const latest = pendingRequests[0] ?? null;
    if (!latest) {
      bannerPeerId = null;
      knockBanner.classList.add('hidden');
      return;
    }
    const reqKey = `${latest.peerId}:${latest.requestId}`;
    if (bannerDismissedForId === reqKey) {
      knockBanner.classList.add('hidden');
      return;
    }
    bannerPeerId = latest.peerId;
    const safeName = sanitizeSafeName(latest.name, 'Visitante');
    if (knockBannerAvatar) {
      renderAvatarInto(knockBannerAvatar, safeName, latest.color, latest.avatar);
    }
    if (knockBannerName) knockBannerName.textContent = safeName;
    if (knockBannerSub) {
      const extra = pendingRequests.length - 1;
      knockBannerSub.textContent =
        decisionError === reqKey ? 'Falha ao responder. Tente novamente.' : extra > 0
          ? `Deseja entrar na sua sala (+${extra} na fila)`
          : 'Inseriu a senha correta e aguarda aprovação';
    }
    const isBusy = decisions.get(latest.peerId)?.requestId === latest.requestId;
    if (btnKnockBannerAccept) btnKnockBannerAccept.disabled = isBusy;
    if (btnKnockBannerReject) btnKnockBannerReject.disabled = isBusy;
    knockBanner.classList.remove('hidden');
  };

  const renderList = (): void => {
    if (!approvalsList || !approvalsCountLabel) return;
    const count = pendingRequests.length;
    approvalsCountLabel.textContent =
      count === 0
        ? 'Nenhuma solicitação pendente'
        : count === 1
          ? '1 pessoa aguardando aprovação'
          : `${count} pessoas aguardando aprovação`;

    if (count === 0) {
      approvalsList.innerHTML =
        '<div class="room-approvals-empty">Quando alguém digitar a senha correta da sua sala, a solicitação aparecerá aqui em tempo real.</div>';
      return;
    }

    const frag = document.createDocumentFragment();
    for (const req of pendingRequests) {
      const safeName = sanitizeSafeName(req.name, 'Visitante');
      const decision = decisions.get(req.peerId);
      const isBusy = decision?.requestId === req.requestId;
      const item = document.createElement('div');
      item.className = 'room-approval-item';
      item.dataset.peerId = req.peerId;

      const userRow = document.createElement('div');
      userRow.className = 'room-approval-item-user';

      const av = document.createElement('div');
      av.className = 'avatar avatar--sm';
      renderAvatarInto(av, safeName, req.color, req.avatar);

      const info = document.createElement('div');
      info.className = 'room-approval-item-info';
      info.innerHTML = `<span class="room-approval-item-name">${escapeHtml(safeName)}</span><span class="room-approval-item-meta">Senha validada · ${escapeHtml(formatRelativeAge(req.receivedAt))}</span>`;
      if (decisionError === `${req.peerId}:${req.requestId}`) {
        const error = document.createElement('span');
        error.setAttribute('role', 'alert');
        error.textContent = 'Falha ao responder. Tente novamente.';
        info.appendChild(error);
      }

      userRow.append(av, info);

      const actions = document.createElement('div');
      actions.className = 'room-approval-item-actions';

      const rejectBtn = document.createElement('button');
      rejectBtn.type = 'button';
      rejectBtn.className = 'btn btn--ghost btn--sm';
      rejectBtn.dataset.approvalAction = 'reject';
      rejectBtn.dataset.peerId = req.peerId;
      rejectBtn.textContent = isBusy && !decision?.approve ? 'Recusando...' : 'Recusar';
      rejectBtn.disabled = isBusy;

      const acceptBtn = document.createElement('button');
      acceptBtn.type = 'button';
      acceptBtn.className = 'btn btn--success btn--sm';
      acceptBtn.dataset.approvalAction = 'accept';
      acceptBtn.dataset.peerId = req.peerId;
      acceptBtn.textContent = isBusy && decision?.approve ? 'Aprovando...' : 'Aceitar';
      acceptBtn.disabled = isBusy;

      actions.append(rejectBtn, acceptBtn);
      item.append(userRow, actions);
      frag.appendChild(item);
    }
    approvalsList.textContent = '';
    approvalsList.appendChild(frag);
  };

  const runDecision = async (peerId: string, approve: boolean): Promise<void> => {
    const req = pendingRequests.find((r) => r.peerId === peerId);
    if (destroyed || !ownerVisible || !req || decisions.get(peerId)?.requestId === req.requestId) return;
    const decision = { requestId: req.requestId, approve };
    decisions.set(peerId, decision);
    decisionError = null;
    renderBanner();
    renderList();
    try {
      if (approve) {
        await callbacks.onApprovePeer(peerId);
      } else {
        await callbacks.onRejectPeer(peerId);
      }
    } catch {
      if (decisions.get(peerId) === decision) decisionError = `${peerId}:${req.requestId}`;
    } finally {
      if (!destroyed && decisions.get(peerId) === decision) {
        decisions.delete(peerId);
        renderBanner();
        renderList();
      }
    }
  };

  const onBtnApprovalsClick = (e: MouseEvent): void => {
    e.stopPropagation();
    setPanelOpen(!panelOpen);
  };

  const onBtnApprovalsCloseClick = (): void => setPanelOpen(false);

  const onApprovalsListClick = (e: MouseEvent): void => {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(
      '[data-approval-action]'
    );
    if (!btn) return;
    const peerId = btn.dataset.peerId;
    const action = btn.dataset.approvalAction;
    if (!peerId) return;
    if (action === 'accept') {
      void runDecision(peerId, true);
    } else if (action === 'reject') {
      void runDecision(peerId, false);
    }
  };

  const onBannerAccept = (): void => {
    if (bannerPeerId) void runDecision(bannerPeerId, true);
  };

  const onBannerReject = (): void => {
    if (bannerPeerId) void runDecision(bannerPeerId, false);
  };

  const onBannerDismiss = (): void => {
    const latest = pendingRequests[0];
    if (latest) {
      bannerDismissedForId = `${latest.peerId}:${latest.requestId}`;
    }
    knockBanner?.classList.add('hidden');
  };

  const onWaitingCancelClick = (): void => {
    void callbacks.onCancelWaiting();
  };

  const onWaitingBackClick = (): void => {
    callbacks.onBackFromWaiting();
  };

  const onDocKeyDown = (e: KeyboardEvent): void => {
    if (e.key === 'Escape' && panelOpen) {
      e.preventDefault();
      e.stopPropagation();
      setPanelOpen(false);
    }
  };

  const onDocPointerDown = (e: PointerEvent): void => {
    if (!panelOpen) return;
    const target = e.target as Node | null;
    if (
      target &&
      !approvalsPanel?.contains(target) &&
      !btnApprovals?.contains(target)
    ) {
      setPanelOpen(false);
    }
  };

  btnApprovals?.addEventListener('click', onBtnApprovalsClick);
  btnApprovalsClose?.addEventListener('click', onBtnApprovalsCloseClick);
  approvalsList?.addEventListener('click', onApprovalsListClick);
  btnKnockBannerAccept?.addEventListener('click', onBannerAccept);
  btnKnockBannerReject?.addEventListener('click', onBannerReject);
  btnKnockBannerDismiss?.addEventListener('click', onBannerDismiss);
  btnWaitingCancel?.addEventListener('click', onWaitingCancelClick);
  btnWaitingBack?.addEventListener('click', onWaitingBackClick);
  document.addEventListener('keydown', onDocKeyDown);
  document.addEventListener('pointerdown', onDocPointerDown);

  return {
    isWaitingActive(): boolean {
      return waitingState !== 'hidden';
    },

    setWaitingState(payload: WaitingRoomRenderPayload): void {
      waitingState = payload.status;
      if (!waitingRoomEl || !waitingCardEl) return;

      if (payload.status === 'hidden') {
        waitingRoomEl.classList.add('hidden');
        return;
      }

      waitingCardEl.dataset.waitingState = payload.status;
      if (waitingRoomNameEl && payload.roomName !== undefined) {
        waitingRoomNameEl.textContent = payload.roomName || 'Sala Privada';
      }
      if (waitingOwnerNameEl && payload.ownerName !== undefined) {
        waitingOwnerNameEl.textContent = sanitizeSafeName(payload.ownerName, 'Proprietário');
      }
      if (waitingSelfNameEl && payload.selfName !== undefined) {
        waitingSelfNameEl.textContent = sanitizeSafeName(payload.selfName, 'Você');
      }
      if (waitingSelfAvatarEl && payload.selfName !== undefined) {
        renderAvatarInto(
          waitingSelfAvatarEl,
          payload.selfName,
          payload.selfColor ?? '#5865f2',
          payload.selfAvatar ?? null
        );
      }

      if (waitingKickerEl) {
        waitingKickerEl.textContent =
          payload.status === 'rejected'
            ? 'Acesso Recusado'
            : payload.status === 'closed'
              ? 'Sala Encerrada'
              : payload.status === 'approved'
                ? 'Acesso Aprovado'
                : 'Sala de Espera';
      }
      if (waitingStatusTextEl) {
        waitingStatusTextEl.textContent =
          payload.statusText ??
          (payload.status === 'rejected'
            ? 'O proprietário recusou sua solicitação.'
            : payload.status === 'closed'
              ? 'A sala foi encerrada pelo criador.'
              : payload.status === 'approved'
                ? 'Aprovado! Conectando à sala...'
                : 'Aguardando aprovação do proprietário...');
      }
      if (waitingStatusSubEl) {
        waitingStatusSubEl.textContent =
          payload.statusSub ??
          (payload.status === 'rejected'
            ? 'O acesso à sala só é liberado após aprovação explícita do criador.'
            : payload.status === 'closed'
              ? 'O criador desconectou antes de aprovar sua entrada.'
              : payload.status === 'approved'
                ? 'Validando credencial criptográfica da sessão...'
                : 'Sua senha foi validada. Assim que o criador aceitar, você entrará automaticamente.');
      }

      const showCancel = payload.status === 'pending';
      const showBack = payload.status === 'rejected' || payload.status === 'closed';
      btnWaitingCancel?.classList.toggle('hidden', !showCancel);
      btnWaitingBack?.classList.toggle('hidden', !showBack);
      waitingRoomEl.classList.remove('hidden');
    },

    setOwnerVisibility(isOwnerInRoom: boolean): void {
      ownerVisible = isOwnerInRoom;
      if (!ownerVisible) {
        pendingRequests = [];
        decisions.clear();
        decisionError = null;
        knownRequestKeys.clear();
        bannerDismissedForId = null;
        bannerPeerId = null;
        setPanelOpen(false);
      }
      renderBadgeAndButton();
      renderBanner();
      renderList();
    },

    updatePendingRequests(requests: readonly RoomKnockRequest[]): void {
      if (!ownerVisible || destroyed) return;
      const next = [...requests].sort((a, b) => b.receivedAt - a.receivedAt);
      const activeKeys = new Set<string>();
      const newlyArrived: RoomKnockRequest[] = [];

      for (const req of next) {
        const key = `${req.peerId}:${req.requestId}`;
        activeKeys.add(key);
        if (!knownRequestKeys.has(key)) {
          knownRequestKeys.add(key);
          newlyArrived.push(req);
        }
      }
      for (const oldKey of Array.from(knownRequestKeys)) {
        if (!activeKeys.has(oldKey)) {
          knownRequestKeys.delete(oldKey);
        }
      }

      for (const [peerId, decision] of decisions) {
        if (!activeKeys.has(`${peerId}:${decision.requestId}`)) decisions.delete(peerId);
      }
      if (decisionError && !activeKeys.has(decisionError)) decisionError = null;
      pendingRequests = next;
      if (newlyArrived.length > 0) {
        bannerDismissedForId = null;
        const newest = newlyArrived[0]!;
        callbacks.onNewRequestAlert(newest);
        if (
          typeof document !== 'undefined' &&
          document.hidden &&
          typeof Notification !== 'undefined' &&
          Notification.permission === 'granted'
        ) {
          try {
            new Notification('RiDisc — Solicitação de entrada', {
              body: `${sanitizeSafeName(newest.name, 'Visitante')} deseja entrar na sua sala.`,
              tag: `ridisc-knock-${newest.peerId}`,
            });
          } catch {
            // Non-fatal in sandboxed WebView/browser contexts
          }
        }
      }

      renderBadgeAndButton();
      renderBanner();
      renderList();
    },

    closePanel(): void {
      setPanelOpen(false);
    },

    resetAll(): void {
      this.setWaitingState({ status: 'hidden' });
      this.setOwnerVisibility(false);
    },

    destroy(): void {
      destroyed = true;
      btnApprovals?.removeEventListener('click', onBtnApprovalsClick);
      btnApprovalsClose?.removeEventListener('click', onBtnApprovalsCloseClick);
      approvalsList?.removeEventListener('click', onApprovalsListClick);
      btnKnockBannerAccept?.removeEventListener('click', onBannerAccept);
      btnKnockBannerReject?.removeEventListener('click', onBannerReject);
      btnKnockBannerDismiss?.removeEventListener('click', onBannerDismiss);
      btnWaitingCancel?.removeEventListener('click', onWaitingCancelClick);
      btnWaitingBack?.removeEventListener('click', onWaitingBackClick);
      document.removeEventListener('keydown', onDocKeyDown);
      document.removeEventListener('pointerdown', onDocPointerDown);
      this.resetAll();
    },
  };
}
