// Owner-Only Room Permissions, Moderation, Mute All, Spotlight & Room Soundboard Controller
// All owner commands are Ed25519-signed under DOMAIN_ROOM_AUTH_V1 and cryptographically verified
// against the active room's authoritative ownerPublicKeyHex & roomSessionId.

import {
  RTCMesh,
  type SoundboardPlayScope,
  type SoundboardPlayWireMessage,
} from '@ridisc/core';

// Inlined tiny pure sanitizers so eager RoomModerationController never pulls the lazy Soundboard core chunk
function sanitizeSoundName(raw: unknown, fallback = 'Som'): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 36);
  return cleaned || fallback;
}

function sanitizeSoundEmoji(raw: unknown, fallback = '🔊'): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f<>&"'`]/g, '')
    .trim()
    .slice(0, 8);
  return cleaned || fallback;
}

function clampSoundVolume(val: unknown, fallback = 1): number {
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0.1, Math.min(2.0, Math.round(n * 100) / 100));
}

function normalizeSoundPeaks(raw: unknown, bars = 24): number[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return Array.from({ length: bars }, (_, idx) => {
      const wave = Math.sin((idx / Math.max(1, bars - 1)) * Math.PI);
      return Math.round(18 + wave * 42);
    });
  }
  const out: number[] = [];
  for (let i = 0; i < bars; i += 1) {
    const srcIdx = Math.min(raw.length - 1, Math.floor((i * raw.length) / bars));
    const v = Number(raw[srcIdx]);
    out.push(Number.isFinite(v) ? Math.max(6, Math.min(100, Math.round(v))) : 20);
  }
  return out;
}
import type { PlatformBridge } from '@ridisc/platform';
import {
  MAX_ROOM_SOUNDBOARD_CLIPS,
  ROOM_ADMISSION_MAX_TTL_MS,
  buildRoomModerationActionCanonical,
  buildRoomPermissionsCanonical,
  buildRoomSoundboardManifestCanonical,
  verifyRoomModerationAction,
  verifyRoomPermissionsState,
  verifyRoomSoundboardManifest,
  type RoomModerationAction,
  type RoomModerationActionKind,
  type RoomPermissionsState,
  type RoomSoundboardClipMeta,
  type RoomSoundboardManifest,
  type RoomSpotlightKind,
  type RoomSpotlightTarget,
} from '@ridisc/protocol';
import type { ActiveRoomAuthSession, AppState, ToastFn } from './app-dom-state.js';
import { sanitizeSafeName } from './storage-device.js';

export interface RoomModerationControllerDeps {
  bridge: PlatformBridge;
  state: AppState;
  toast: ToastFn;
  isDestroyed: () => boolean;
  getRtc: () => RTCMesh | null;
  getActiveRoomAuth: () => ActiveRoomAuthSession | null;
  revokePeerAdmission: (peerId: string, revokedAt?: number) => void;
  isPeerAdmittedAfter?: (peerId: string, ts: number) => boolean;
  dropPeerLocally: (peerId: string) => void;
  onLocalKicked: () => void;
  onLocalStopScreen: () => void;
  onLocalStopCamera: () => void;
  onApplyLocalOwnerVoiceLocks: (locks: {
    forceMuted: boolean;
    forceDeafened: boolean;
    justMuted?: boolean;
    justDeafened?: boolean;
  }) => void;
  onApplyScreenSpotlight: (peerId: string) => void;
  onApplyCameraSpotlight: (peerId: string) => void;
  onClearSpotlight?: () => void;
  onRoomSoundboardChanged: (sounds: readonly RoomSoundboardClipMeta[]) => void;
  isBuiltinSoundHash?: (hash: string) => boolean;
  onPermissionsUiChanged: () => void;
}

function makeActionId(): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `mod_${rand}`;
}

function spotlightEquals(
  a: RoomSpotlightTarget | null,
  b: RoomSpotlightTarget | null
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.peerId === b.peerId && a.kind === b.kind;
}

export function createRoomModerationController(deps: RoomModerationControllerDeps) {
  const {
    bridge,
    state,
    toast,
    isDestroyed,
    getRtc,
    getActiveRoomAuth,
    revokePeerAdmission,
    dropPeerLocally,
    onLocalKicked,
    onLocalStopScreen,
    onLocalStopCamera,
    onApplyLocalOwnerVoiceLocks,
    onApplyScreenSpotlight,
    onApplyCameraSpotlight,
    onRoomSoundboardChanged,
    onPermissionsUiChanged,
  } = deps;

  let allowMemberSoundboard = false;
  const forcedMutedPeers = new Set<string>();
  const forcedDeafenedPeers = new Set<string>();
  let spotlight: RoomSpotlightTarget | null = null;
  let roomSounds: RoomSoundboardClipMeta[] = [];

  let localPermSeq = 0;
  let localModSeq = 0;
  let localManifestSeq = 0;
  let lastRemotePermSeq = 0;
  let lastRemoteManifestSeq = 0;
  let lastLocalMuteAction = 0;
  let lastLocalDeafenAction = 0;
  let revision = 0;
  let pendingPermissions: Promise<RoomPermissionsState | null> | null = null;
  let pendingManifest: Promise<RoomSoundboardManifest | null> | null = null;
  const seenActionIds = new Set<string>();
  const revokedKickActions = new Map<string, RoomModerationAction>();
  let incomingQueue: Promise<void> = Promise.resolve();

  function rememberKickAction(mod: RoomModerationAction): void {
    if (mod.action !== 'kick' || !mod.targetPeerId) return;
    revokedKickActions.delete(mod.targetPeerId);
    revokedKickActions.set(mod.targetPeerId, mod);
    while (revokedKickActions.size > 64) {
      const oldest = revokedKickActions.keys().next().value;
      if (!oldest) break;
      revokedKickActions.delete(oldest);
    }
  }

  function clearKickRevocation(peerId: string): void {
    if (!peerId) return;
    revokedKickActions.delete(peerId);
  }

  let latestSignedPermissions: RoomPermissionsState | null = null;
  let latestSignedManifest: RoomSoundboardManifest | null = null;
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

  function scheduleTimer(fn: () => void, ms: number): void {
    const id = setTimeout(() => {
      pendingTimers.delete(id);
      if (!isDestroyed()) fn();
    }, ms);
    pendingTimers.add(id);
  }

  function clearAllTimers(): void {
    for (const id of pendingTimers) clearTimeout(id);
    pendingTimers.clear();
  }

  function isLocalOwner(): boolean {
    const auth = getActiveRoomAuth();
    return Boolean(state.joined && auth && auth.isOwner && auth.ownerPeerId === state.peerId);
  }

  function ownerOperation(): () => boolean {
    const started = revision;
    const auth = getActiveRoomAuth();
    return () => {
      const current = getActiveRoomAuth();
      return started === revision && !isDestroyed() && state.joined && Boolean(current?.isOwner) &&
        current?.ownerPeerId === state.peerId && current?.communityId === auth?.communityId &&
        current?.roomSessionId === auth?.roomSessionId;
    };
  }

  function invalidateOperations(): void {
    ++revision;
    clearAllTimers();
    pendingPermissions = null;
    pendingManifest = null;
    lastLocalMuteAction = 0;
    lastLocalDeafenAction = 0;
  }

  function getOwnerPeerId(): string | null {
    const auth = getActiveRoomAuth();
    return auth?.ownerPeerId ?? null;
  }

  function getPeerDisplayName(peerId: string): string {
    if (peerId === state.peerId) return sanitizeSafeName(state.profile.name, 'Você');
    return sanitizeSafeName(state.peers.get(peerId)?.name, 'Participante');
  }

  function isAllowMemberSoundboard(): boolean {
    return allowMemberSoundboard;
  }

  function isPeerForcedMuted(peerId: string): boolean {
    return forcedMutedPeers.has(peerId);
  }

  function isPeerForcedDeafened(peerId: string): boolean {
    return forcedDeafenedPeers.has(peerId);
  }

  function isLocalForcedMuted(): boolean {
    return !isLocalOwner() && forcedMutedPeers.has(state.peerId);
  }

  function isLocalForcedDeafened(): boolean {
    return !isLocalOwner() && forcedDeafenedPeers.has(state.peerId);
  }

  function getForcedMutedPeers(): ReadonlySet<string> {
    return forcedMutedPeers;
  }

  function getForcedDeafenedPeers(): ReadonlySet<string> {
    return forcedDeafenedPeers;
  }

  function getSpotlight(): RoomSpotlightTarget | null {
    return spotlight ? { ...spotlight } : null;
  }

  function getRoomSounds(): readonly RoomSoundboardClipMeta[] {
    return roomSounds;
  }

  function hasRoomSoundHash(hash: string): boolean {
    const lower = hash.trim().toLowerCase();
    return roomSounds.some((s) => s.hash.toLowerCase() === lower);
  }

  function canPeerPlaySoundboard(
    fromPeerId: string,
    packet: Pick<SoundboardPlayWireMessage, 'hash' | 'scope'>
  ): boolean {
    const senderPeer = state.peers.get(fromPeerId);
    if (senderPeer && (senderPeer.muted || senderPeer.deafened)) return false;
    const auth = getActiveRoomAuth();
    if (!auth) return true;
    if (fromPeerId === auth.ownerPeerId) return true;
    if (forcedMutedPeers.has(fromPeerId) || forcedDeafenedPeers.has(fromPeerId)) return false;
    if (packet.scope === 'room' && hasRoomSoundHash(packet.hash)) return true;
    return allowMemberSoundboard;
  }

  function canLocalBroadcastSound(scope: SoundboardPlayScope, hash: string): boolean {
    if (state.profile.muted || state.profile.deafened) return false;
    const auth = getActiveRoomAuth();
    if (!auth) return true;
    if (isLocalOwner()) return true;
    if (forcedMutedPeers.has(state.peerId) || forcedDeafenedPeers.has(state.peerId)) return false;
    if (scope === 'room' && hasRoomSoundHash(hash)) return true;
    return allowMemberSoundboard;
  }

  // ---------------------------------------------------------------------------
  // Cryptographic Signing & Broadcast (Owner-Only)
  // ---------------------------------------------------------------------------

  async function signCurrentPermissions(): Promise<RoomPermissionsState | null> {
    const current = ownerOperation();
    const auth = getActiveRoomAuth();
    if (!auth || !auth.isOwner || auth.ownerPeerId !== state.peerId) return null;
    localPermSeq = Math.max(localPermSeq, lastRemotePermSeq) + 1;
    const unsigned = {
      version: 1 as const,
      roomId: auth.communityId,
      roomSessionId: auth.roomSessionId,
      ownerPeerId: auth.ownerPeerId,
      ownerPublicKeyHex: auth.ownerPublicKeyHex.toLowerCase(),
      allowMemberSoundboard,
      forcedMutedPeers: Array.from(forcedMutedPeers).sort(),
      forcedDeafenedPeers: Array.from(forcedDeafenedPeers).sort(),
      spotlight: spotlight ? { ...spotlight } : null,
      seq: localPermSeq,
      ts: Date.now(),
    };
    const canonical = buildRoomPermissionsCanonical(unsigned);
    const signatureHex = (await bridge.signRoomAuthPayload(canonical)).toLowerCase();
    if (!current() || unsigned.seq !== localPermSeq) return null;
    const signed: RoomPermissionsState = { ...unsigned, signatureHex };
    latestSignedPermissions = signed;
    return signed;
  }

  async function refreshPermissions(): Promise<RoomPermissionsState | null> {
    latestSignedPermissions = null;
    const task = signCurrentPermissions();
    pendingPermissions = task;
    try {
      return await task;
    } finally {
      if (pendingPermissions === task) pendingPermissions = null;
    }
  }

  async function broadcastPermissionsState(): Promise<RoomPermissionsState | null> {
    const signed = await refreshPermissions();
    if (!signed || isDestroyed() || signed !== latestSignedPermissions) return null;
    getRtc()?.broadcast({ type: 'room-permissions-sync', permissions: signed });
    return signed;
  }

  async function signModActionOnly(
    action: RoomModerationActionKind,
    targetPeerId: string | null
  ): Promise<RoomModerationAction | null> {
    const current = ownerOperation();
    const auth = getActiveRoomAuth();
    if (!auth || !auth.isOwner || auth.ownerPeerId !== state.peerId) return null;
    localModSeq += 1;
    const unsigned = {
      version: 1 as const,
      actionId: makeActionId(),
      roomId: auth.communityId,
      roomSessionId: auth.roomSessionId,
      ownerPeerId: auth.ownerPeerId,
      ownerPublicKeyHex: auth.ownerPublicKeyHex.toLowerCase(),
      action,
      targetPeerId,
      seq: localModSeq,
      ts: Date.now(),
    };
    const canonical = buildRoomModerationActionCanonical(unsigned);
    const signatureHex = (await bridge.signRoomAuthPayload(canonical)).toLowerCase();
    if (!current()) return null;
    return { ...unsigned, signatureHex };
  }

  async function signAndBroadcastModAction(
    action: RoomModerationActionKind,
    targetPeerId: string | null
  ): Promise<RoomModerationAction | null> {
    const signed = await signModActionOnly(action, targetPeerId);
    if (!signed) return null;
    const payload = { type: 'room-mod-action', mod: signed };
    const rtc = getRtc();
    if (rtc) {
      if (targetPeerId && action === 'kick') {
        // Guarantee direct flush to target peer before closing connection, plus room-wide broadcast
        rtc.sendToPeerById(targetPeerId, payload);
      }
      rtc.broadcast(payload);
    }
    return signed;
  }

  async function signCurrentManifest(): Promise<RoomSoundboardManifest | null> {
    const current = ownerOperation();
    const auth = getActiveRoomAuth();
    if (!auth || !auth.isOwner || auth.ownerPeerId !== state.peerId) return null;
    localManifestSeq = Math.max(localManifestSeq, lastRemoteManifestSeq) + 1;
    const unsigned = {
      version: 1 as const,
      roomId: auth.communityId,
      roomSessionId: auth.roomSessionId,
      ownerPeerId: auth.ownerPeerId,
      ownerPublicKeyHex: auth.ownerPublicKeyHex.toLowerCase(),
      sounds: roomSounds.map((s) => ({ ...s, peaks: [...s.peaks] })),
      seq: localManifestSeq,
      ts: Date.now(),
    };
    const canonical = buildRoomSoundboardManifestCanonical(unsigned);
    const signatureHex = (await bridge.signRoomAuthPayload(canonical)).toLowerCase();
    if (!current() || unsigned.seq !== localManifestSeq) return null;
    const signed: RoomSoundboardManifest = { ...unsigned, signatureHex };
    latestSignedManifest = signed;
    return signed;
  }

  async function refreshManifest(): Promise<RoomSoundboardManifest | null> {
    latestSignedManifest = null;
    const task = signCurrentManifest();
    pendingManifest = task;
    try {
      return await task;
    } finally {
      if (pendingManifest === task) pendingManifest = null;
    }
  }

  async function broadcastRoomSoundboardManifest(): Promise<RoomSoundboardManifest | null> {
    const signed = await refreshManifest();
    if (!signed || isDestroyed() || signed !== latestSignedManifest) return null;
    getRtc()?.broadcast({ type: 'room-soundboard-sync', manifest: signed });
    return signed;
  }

  // ---------------------------------------------------------------------------
  // Owner-Exclusive Actions
  // ---------------------------------------------------------------------------

  async function setAllowMemberSoundboard(allowed: boolean): Promise<boolean> {
    if (!isLocalOwner()) {
      toast('Apenas o dono da sala pode alterar permissões do Soundboard.', 'warn');
      return false;
    }
    const next = Boolean(allowed);
    const current = ownerOperation();
    if (allowMemberSoundboard === next) return true;
    allowMemberSoundboard = next;
    const operation = localPermSeq + 1;
    try {
      await broadcastPermissionsState();
    } catch {
      if (current() && operation === localPermSeq && !latestSignedPermissions) {
        allowMemberSoundboard = !next;
        onPermissionsUiChanged();
        toast('Falha ao salvar a permissão do Soundboard. Tente novamente.', 'warn');
      }
      return false;
    }
    if (!current() || allowMemberSoundboard !== next) return false;
    onPermissionsUiChanged();
    toast(
      next
        ? 'Soundboard liberado: participantes já podem usar os memes e seus próprios sons.'
        : 'Soundboard bloqueado: apenas você e Sons da Sala liberados.',
      'info',
      3200
    );
    return true;
  }

  async function addRoomSound(clip: {
    id?: string;
    hash: string;
    name: string;
    emoji: string;
    mime: string;
    sizeBytes: number;
    durationMs: number;
    trimStartSec: number;
    trimEndSec: number;
    volume: number;
    peaks: number[];
  }): Promise<RoomSoundboardClipMeta | null> {
    if (!isLocalOwner()) {
      toast('Apenas o dono da sala pode adicionar Sons da Sala.', 'warn');
      return null;
    }
    const normHash = clip.hash.trim().toLowerCase();
    const existing = roomSounds.find((s) => s.hash.toLowerCase() === normHash);
    if (existing) {
      toast(`"${existing.name}" já faz parte dos Sons da Sala.`, 'info', 2400);
      return existing;
    }
    if (roomSounds.length >= MAX_ROOM_SOUNDBOARD_CLIPS) {
      toast(
        `Limite de ${MAX_ROOM_SOUNDBOARD_CLIPS} Sons da Sala atingido. Remova algum para adicionar outro.`,
        'warn'
      );
      return null;
    }
    const meta: RoomSoundboardClipMeta = {
      id: clip.id?.trim() || `rsb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      hash: normHash,
      name: sanitizeSoundName(clip.name, 'Som da Sala'),
      emoji: sanitizeSoundEmoji(clip.emoji, '🔊'),
      mime: clip.mime,
      sizeBytes: Math.max(1, Math.round(clip.sizeBytes)),
      durationMs: Math.max(100, Math.round(clip.durationMs)),
      trimStartSec: Math.max(0, Math.round(clip.trimStartSec * 100) / 100),
      trimEndSec: Math.max(0.1, Math.round(clip.trimEndSec * 100) / 100),
      volume: clampSoundVolume(clip.volume, 1.0),
      peaks: normalizeSoundPeaks(clip.peaks, 16),
      addedAt: Date.now(),
    };
    const current = ownerOperation();
    const previous = roomSounds;
    roomSounds = [...roomSounds, meta];
    const changed = roomSounds;
    try {
      await broadcastRoomSoundboardManifest();
    } catch {
      if (current() && roomSounds === changed && !latestSignedManifest) {
        roomSounds = previous;
        toast('Não foi possível adicionar o som da sala.', 'warn');
      }
      return null;
    }
    if (!current() || !roomSounds.includes(meta)) return null;
    onRoomSoundboardChanged(roomSounds);
    onPermissionsUiChanged();
    toast(`"${meta.name}" adicionado aos Sons da Sala! Todos podem usá-lo.`, 'ok', 2800);
    return meta;
  }

  async function removeRoomSound(soundId: string): Promise<boolean> {
    if (!isLocalOwner()) {
      toast('Apenas o dono da sala pode remover Sons da Sala.', 'warn');
      return false;
    }
    const target = roomSounds.find((s) => s.id === soundId);
    if (!target) return false;
    const current = ownerOperation();
    const previous = roomSounds;
    roomSounds = roomSounds.filter((s) => s.id !== soundId);
    const changed = roomSounds;
    try {
      await broadcastRoomSoundboardManifest();
    } catch {
      if (current() && roomSounds === changed && !latestSignedManifest) {
        roomSounds = previous;
        toast('Não foi possível remover o som da sala.', 'warn');
      }
      return false;
    }
    if (!current() || roomSounds.some((s) => s.id === soundId)) return false;
    onRoomSoundboardChanged(roomSounds);
    onPermissionsUiChanged();
    toast(`"${target.name}" removido dos Sons da Sala.`, 'info', 2400);
    return true;
  }

  async function kickPeer(targetPeerId: string): Promise<boolean> {
    if (!isLocalOwner()) {
      toast('Apenas o dono da sala pode remover participantes.', 'warn');
      return false;
    }
    if (!targetPeerId || targetPeerId === state.peerId) return false;
    const name = getPeerDisplayName(targetPeerId);

    const current = ownerOperation();
    const hadMuted = forcedMutedPeers.delete(targetPeerId);
    const hadDeafened = forcedDeafenedPeers.delete(targetPeerId);
    const hadSpotlight = spotlight?.peerId === targetPeerId;
    const stateChanged = hadMuted || hadDeafened || hadSpotlight;
    if (hadSpotlight) {
      spotlight = null;
    }

    try {
      const signedKick = await signAndBroadcastModAction('kick', targetPeerId);
      if (signedKick) rememberKickAction(signedKick);
      if (!current()) return false;
      if (stateChanged) {
        await broadcastPermissionsState();
      }
    } catch {
      // still proceed with revocation locally
    }

    if (!current()) return false;
    const revokedAt = Date.now();
    revokePeerAdmission(targetPeerId, revokedAt);

    // Give SCTP DataChannel ~160ms to flush the signed kick message to the target before closing RTC
    scheduleTimer(() => {
      if (current()) dropPeerLocally(targetPeerId);
    }, 160);

    onPermissionsUiChanged();
    toast(`${name} foi removido da sala.`, 'info', 3000);
    return true;
  }

  async function stopPeerStream(
    targetPeerId: string,
    kind: RoomSpotlightKind
  ): Promise<boolean> {
    if (!isLocalOwner()) {
      toast('Apenas o dono da sala pode encerrar transmissões.', 'warn');
      return false;
    }
    if (!targetPeerId) return false;
    if (targetPeerId === state.peerId) {
      if (kind === 'screen') onLocalStopScreen();
      else onLocalStopCamera();
      if (spotlight && spotlight.peerId === targetPeerId && spotlight.kind === kind) {
        await setSpotlight(null);
      }
      return true;
    }

    const name = getPeerDisplayName(targetPeerId);
    const action: RoomModerationActionKind = kind === 'screen' ? 'stop-screen' : 'stop-camera';
    const current = ownerOperation();
    try {
      if (!await signAndBroadcastModAction(action, targetPeerId)) return false;
    } catch {
      if (current()) toast('Não foi possível enviar o pedido de encerramento.', 'warn');
      return false;
    }
    if (!current()) return false;
    if (spotlight && spotlight.peerId === targetPeerId && spotlight.kind === kind) {
      spotlight = null;
      try {
        await broadcastPermissionsState();
      } catch {
        // ignore
      }
    }
    if (!current()) return false;
    onPermissionsUiChanged();
    toast(
      kind === 'screen'
        ? `Transmissão de tela de ${name} encerrada.`
        : `Câmera de ${name} encerrada.`,
      'info',
      2800
    );
    return true;
  }

  async function publishVoiceLocks(
    action: RoomModerationActionKind,
    peerId: string | null,
    operation: number
  ): Promise<'ok' | 'sign-failed' | 'superseded'> {
    const current = ownerOperation();
    let permsBroadcasted = false;
    try {
      const signed = await broadcastPermissionsState();
      if (!current() || !signed || signed !== latestSignedPermissions) {
        return current() && operation === localPermSeq && !latestSignedPermissions
          ? 'sign-failed'
          : 'superseded';
      }
      permsBroadcasted = true;
      await signAndBroadcastModAction(action, peerId);
      return current() && signed === latestSignedPermissions ? 'ok' : 'superseded';
    } catch {
      if (current()) {
        onPermissionsUiChanged();
        toast('Falha ao enviar a alteração de áudio. Tente novamente.', 'warn');
      }
      if (permsBroadcasted || !current() || operation !== localPermSeq || Boolean(latestSignedPermissions)) {
        return 'superseded';
      }
      return 'sign-failed';
    }
  }

  async function setPeerForceMute(targetPeerId: string, locked: boolean): Promise<boolean> {
    if (!isLocalOwner()) {
      toast('Apenas o dono da sala pode mutar participantes.', 'warn');
      return false;
    }
    if (!targetPeerId || targetPeerId === state.peerId) return false;
    const name = getPeerDisplayName(targetPeerId);
    const current = ownerOperation();
    const hadPrev = forcedMutedPeers.has(targetPeerId);
    const operation = localPermSeq + 1;
    if (locked) {
      forcedMutedPeers.add(targetPeerId);
    } else {
      forcedMutedPeers.delete(targetPeerId);
    }
    const res = await publishVoiceLocks(locked ? 'force-mute' : 'unmute', targetPeerId, operation);
    if (res !== 'ok') {
      if (res === 'sign-failed' && current() && operation === localPermSeq && !latestSignedPermissions) {
        if (hadPrev) forcedMutedPeers.add(targetPeerId);
        else forcedMutedPeers.delete(targetPeerId);
        onPermissionsUiChanged();
      }
      return false;
    }
    onPermissionsUiChanged();
    toast(
      locked
        ? `Microfone de ${name} mutado pelo dono.`
        : `Microfone de ${name} liberado.`,
      'info',
      2600
    );
    return true;
  }

  async function setPeerForceDeafen(targetPeerId: string, locked: boolean): Promise<boolean> {
    if (!isLocalOwner()) {
      toast('Apenas o dono da sala pode silenciar o áudio de participantes.', 'warn');
      return false;
    }
    if (!targetPeerId || targetPeerId === state.peerId) return false;
    const name = getPeerDisplayName(targetPeerId);
    const current = ownerOperation();
    const hadPrev = forcedDeafenedPeers.has(targetPeerId);
    const operation = localPermSeq + 1;
    if (locked) {
      forcedDeafenedPeers.add(targetPeerId);
    } else {
      forcedDeafenedPeers.delete(targetPeerId);
    }
    const res = await publishVoiceLocks(
      locked ? 'force-deafen' : 'undeafen',
      targetPeerId,
      operation
    );
    if (res !== 'ok') {
      if (res === 'sign-failed' && current() && operation === localPermSeq && !latestSignedPermissions) {
        if (hadPrev) forcedDeafenedPeers.add(targetPeerId);
        else forcedDeafenedPeers.delete(targetPeerId);
        onPermissionsUiChanged();
      }
      return false;
    }
    onPermissionsUiChanged();
    toast(
      locked
        ? `Áudio de ${name} silenciado pelo dono.`
        : `Áudio de ${name} liberado.`,
      'info',
      2600
    );
    return true;
  }

  async function muteAllParticipants(): Promise<boolean> {
    if (!isLocalOwner()) {
      toast('Apenas o dono da sala pode mutar todos os participantes.', 'warn');
      return false;
    }
    const current = ownerOperation();
    const prevMutedSnapshot = Array.from(forcedMutedPeers);
    const targetIds: string[] = [];
    for (const p of state.peers.values()) {
      if (p.peerId === state.peerId) continue;
      if (state.activeCommunityId && p.communityId !== state.activeCommunityId) continue;
      if (!p.online && !getRtc()?.peers.has(p.peerId)) continue;
      forcedMutedPeers.add(p.peerId);
      targetIds.push(p.peerId);
    }
    if (targetIds.length === 0) {
      toast('Nenhum outro participante na sala para mutar.', 'info', 2400);
      return false;
    }
    const operation = localPermSeq + 1;
    const res = await publishVoiceLocks('mute-all', null, operation);
    if (res !== 'ok') {
      if (res === 'sign-failed' && current() && operation === localPermSeq && !latestSignedPermissions) {
        forcedMutedPeers.clear();
        for (const pid of prevMutedSnapshot) forcedMutedPeers.add(pid);
        onPermissionsUiChanged();
      }
      return false;
    }
    onPermissionsUiChanged();
    toast(
      `Microfone de todos (${targetIds.length}) silenciado.`,
      'ok',
      2800
    );
    return true;
  }

  async function unmuteAllParticipants(): Promise<boolean> {
    if (!isLocalOwner()) {
      toast('Apenas o dono da sala pode liberar os microfones.', 'warn');
      return false;
    }
    const hasRemotePeers = state.peers.size > 0 || (getRtc()?.peers.size ?? 0) > 0;
    if (forcedMutedPeers.size === 0 && !hasRemotePeers) return true;
    const current = ownerOperation();
    const prevMutedSnapshot = Array.from(forcedMutedPeers);
    const operation = localPermSeq + 1;
    forcedMutedPeers.clear();
    const res = await publishVoiceLocks('unmute-all', null, operation);
    if (res !== 'ok') {
      if (res === 'sign-failed' && current() && operation === localPermSeq && !latestSignedPermissions) {
        for (const pid of prevMutedSnapshot) forcedMutedPeers.add(pid);
        onPermissionsUiChanged();
      }
      return false;
    }
    onPermissionsUiChanged();
    toast('Microfone de todos os participantes liberado.', 'ok', 2600);
    return true;
  }

  async function setSpotlight(target: RoomSpotlightTarget | null): Promise<boolean> {
    if (!isLocalOwner()) {
      toast('Apenas o dono da sala pode destacar transmissões.', 'warn');
      return false;
    }
    const prev = spotlight;
    const next = target ? { peerId: target.peerId, kind: target.kind } : null;
    if (spotlightEquals(prev, next)) return true;

    const current = ownerOperation();
    spotlight = next;
    const operation = localPermSeq + 1;
    try {
      await broadcastPermissionsState();
    } catch {
      if (current() && operation === localPermSeq && !latestSignedPermissions) {
        spotlight = prev;
        onPermissionsUiChanged();
        toast('Não foi possível alterar o destaque da sala.', 'warn');
      }
      return false;
    }
    if (!current() || spotlight !== next) return false;
    if (next) {
      if (next.kind === 'screen') {
        onApplyScreenSpotlight(next.peerId);
      } else {
        onApplyCameraSpotlight(next.peerId);
      }
      const name = getPeerDisplayName(next.peerId);
      toast(
        next.kind === 'screen'
          ? `Tela de ${name} em destaque para toda a sala.`
          : `Câmera de ${name} em destaque para toda a sala.`,
        'ok',
        2800
      );
    } else {
      deps.onClearSpotlight?.();
      toast('Destaque removido.', 'info', 2200);
    }
    onPermissionsUiChanged();
    return true;
  }

  // ---------------------------------------------------------------------------
  // Incoming P2P DataChannel Message Verification & Execution
  // ---------------------------------------------------------------------------

  function handleP2PMessage(fromPeerId: string, msg: Record<string, unknown>): boolean {
    const type = typeof msg.type === 'string' ? msg.type : '';
    if (
      type !== 'room-permissions-sync' &&
      type !== 'room-mod-action' &&
      type !== 'room-soundboard-sync'
    ) {
      return false;
    }

    incomingQueue = incomingQueue
      .then(() => processIncomingMessage(fromPeerId, type, msg))
      .catch(() => {});
    return true;
  }

  async function processIncomingMessage(
    _fromPeerId: string,
    type: string,
    msg: Record<string, unknown>
  ): Promise<void> {
    const auth = getActiveRoomAuth();
    if (!auth || !state.joined || isDestroyed()) return;
    const received = revision;
    // Owner is the single source of truth; ignore echoed copies of our own state
    if (auth.isOwner && auth.ownerPeerId === state.peerId) return;

    const expected = {
      roomId: auth.communityId,
      roomSessionId: auth.roomSessionId,
      ownerPeerId: auth.ownerPeerId,
      ownerPublicKeyHex: auth.ownerPublicKeyHex,
    };

    if (type === 'room-permissions-sync') {
      const incoming = msg.permissions as RoomPermissionsState | undefined;
      if (!incoming || typeof incoming !== 'object') return;
      if (typeof incoming.seq !== 'number' || incoming.seq <= lastRemotePermSeq) return;
      const valid = await verifyRoomPermissionsState(incoming, {
        ...expected,
        minSeq: lastRemotePermSeq + 1,
      });
      if (!valid || isDestroyed() || !state.joined || received !== revision) return;

      // Re-verify active room didn't switch while async Ed25519 verification was awaiting
      const latestAuth = getActiveRoomAuth();
      if (
        !latestAuth ||
        latestAuth.roomSessionId !== auth.roomSessionId ||
        latestAuth.ownerPeerId !== auth.ownerPeerId ||
        incoming.seq <= lastRemotePermSeq
      ) {
        return;
      }

      lastRemotePermSeq = incoming.seq;
      latestSignedPermissions = incoming;

      const prevAllowSb = allowMemberSoundboard;
      const prevMuted = forcedMutedPeers.has(state.peerId);
      const prevDeafened = forcedDeafenedPeers.has(state.peerId);
      const prevSpotlight = spotlight;

      allowMemberSoundboard = Boolean(incoming.allowMemberSoundboard);
      forcedMutedPeers.clear();
      for (const pid of incoming.forcedMutedPeers) forcedMutedPeers.add(pid);
      forcedDeafenedPeers.clear();
      for (const pid of incoming.forcedDeafenedPeers) forcedDeafenedPeers.add(pid);
      spotlight = incoming.spotlight ? { ...incoming.spotlight } : null;

      const nowMuted = forcedMutedPeers.has(state.peerId);
      const nowDeafened = forcedDeafenedPeers.has(state.peerId);

      if (nowMuted || nowDeafened || prevMuted !== nowMuted || prevDeafened !== nowDeafened) {
        onApplyLocalOwnerVoiceLocks({
          forceMuted: nowMuted,
          forceDeafened: nowDeafened,
          justMuted: !prevMuted && nowMuted,
          justDeafened: !prevDeafened && nowDeafened,
        });
        if (!prevDeafened && nowDeafened) {
          toast('Seu áudio foi silenciado pelo dono da sala.', 'warn', 4000);
        } else if (prevDeafened && !nowDeafened) {
          toast('O dono da sala liberou o áudio que você escuta.', 'ok', 3000);
        } else if (!prevMuted && nowMuted) {
          toast('Seu microfone foi mutado pelo dono da sala.', 'warn', 3800);
        } else if (prevMuted && !nowMuted) {
          toast('O dono da sala liberou seu microfone.', 'ok', 3000);
        }
      }

      if (prevAllowSb !== allowMemberSoundboard) {
        toast(
          allowMemberSoundboard
            ? 'O dono da sala liberou o uso dos seus sons no Soundboard!'
            : 'O dono da sala restringiu o Soundboard apenas aos Sons da Sala.',
          'info',
          3200
        );
      }

      if (!spotlightEquals(prevSpotlight, spotlight)) {
        if (spotlight) {
          if (spotlight.kind === 'screen') {
            onApplyScreenSpotlight(spotlight.peerId);
          } else {
            onApplyCameraSpotlight(spotlight.peerId);
          }
          const name = getPeerDisplayName(spotlight.peerId);
          toast(
            spotlight.kind === 'screen'
              ? `O dono destacou a transmissão de ${name}.`
              : `O dono destacou a câmera de ${name}.`,
            'info',
            3000
          );
        } else {
          deps.onClearSpotlight?.();
        }
      }

      onPermissionsUiChanged();
      return;
    }

    if (type === 'room-mod-action') {
      const mod = msg.mod as RoomModerationAction | undefined;
      if (!mod || typeof mod !== 'object') return;
      if (typeof mod.actionId !== 'string' || seenActionIds.has(mod.actionId)) return;

      const valid = await verifyRoomModerationAction(mod, expected);
      if (!valid || isDestroyed() || !state.joined || received !== revision) return;

      const latestAuth = getActiveRoomAuth();
      if (
        !latestAuth ||
        latestAuth.roomSessionId !== auth.roomSessionId ||
        latestAuth.ownerPeerId !== auth.ownerPeerId ||
        seenActionIds.has(mod.actionId)
      ) {
        return;
      }

      seenActionIds.add(mod.actionId);
      if (seenActionIds.size > 512) {
        const oldest = seenActionIds.values().next().value;
        if (oldest) seenActionIds.delete(oldest);
      }

      if (mod.action === 'kick' && mod.targetPeerId) {
        if (mod.targetPeerId === state.peerId) {
          onLocalKicked();
          return;
        }
        // Ignore stale replayed kick if the target was already re-approved with a newer grant
        if (deps.isPeerAdmittedAfter?.(mod.targetPeerId, mod.ts)) {
          revokedKickActions.delete(mod.targetPeerId);
          return;
        }
        rememberKickAction(mod);
        // Room-wide enforcement: all peers revoke and disconnect the kicked peer
        revokePeerAdmission(mod.targetPeerId, mod.ts);
        dropPeerLocally(mod.targetPeerId);
        return;
      }

      if (mod.action === 'stop-screen' && mod.targetPeerId === state.peerId) {
        onLocalStopScreen();
        toast('Sua transmissão de tela foi encerrada pelo dono da sala.', 'warn', 4200);
        return;
      }

      if (mod.action === 'stop-camera' && mod.targetPeerId === state.peerId) {
        onLocalStopCamera();
        toast('Sua câmera foi encerrada pelo dono da sala.', 'warn', 4200);
        return;
      }

      // Ignore stale voice-lock actions older than an already-applied signed RoomPermissionsState
      const isStaleVoiceMod = Boolean(
        latestSignedPermissions && mod.ts < latestSignedPermissions.ts
      );

      // Voice actions can arrive out of order on different data channels.
      // Keep the two locks independent, and never let another target advance ours.
      if (isStaleVoiceMod) return;
      if (mod.action === 'mute-all' || mod.action === 'unmute-all' ||
        (mod.targetPeerId === state.peerId && (mod.action === 'force-mute' || mod.action === 'unmute'))) {
        if (mod.seq <= lastLocalMuteAction) return;
        lastLocalMuteAction = mod.seq;
      }
      if (mod.targetPeerId === state.peerId && (mod.action === 'force-deafen' || mod.action === 'undeafen')) {
        if (mod.seq <= lastLocalDeafenAction) return;
        lastLocalDeafenAction = mod.seq;
      }

      if (mod.action === 'force-mute' && mod.targetPeerId === state.peerId) {
        const wasMuted = forcedMutedPeers.has(state.peerId);
        forcedMutedPeers.add(state.peerId);
        onApplyLocalOwnerVoiceLocks({
          forceMuted: true,
          forceDeafened: forcedDeafenedPeers.has(state.peerId),
          justMuted: !wasMuted,
        });
        if (!wasMuted) {
          toast('Seu microfone foi mutado pelo dono da sala.', 'warn', 3800);
        }
        onPermissionsUiChanged();
        return;
      }

      if (mod.action === 'unmute' && mod.targetPeerId === state.peerId) {
        const wasMuted = forcedMutedPeers.delete(state.peerId);
        if (wasMuted) {
          onApplyLocalOwnerVoiceLocks({
            forceMuted: false,
            forceDeafened: forcedDeafenedPeers.has(state.peerId),
          });
          toast('O dono da sala liberou seu microfone.', 'ok', 3000);
          onPermissionsUiChanged();
        }
        return;
      }

      if (mod.action === 'force-deafen' && mod.targetPeerId === state.peerId) {
        const wasDeafened = forcedDeafenedPeers.has(state.peerId);
        forcedDeafenedPeers.add(state.peerId);
        onApplyLocalOwnerVoiceLocks({
          forceMuted: forcedMutedPeers.has(state.peerId),
          forceDeafened: true,
          justDeafened: !wasDeafened,
        });
        if (!wasDeafened) {
          toast('Seu áudio foi silenciado pelo dono da sala.', 'warn', 4000);
        }
        onPermissionsUiChanged();
        return;
      }

      if (mod.action === 'undeafen' && mod.targetPeerId === state.peerId) {
        const wasDeafened = forcedDeafenedPeers.delete(state.peerId);
        if (wasDeafened) {
          onApplyLocalOwnerVoiceLocks({
            forceMuted: forcedMutedPeers.has(state.peerId),
            forceDeafened: false,
          });
          toast('O dono da sala liberou o áudio que você escuta.', 'ok', 3000);
          onPermissionsUiChanged();
        }
        return;
      }

      if (mod.action === 'mute-all') {
        const wasMuted = forcedMutedPeers.has(state.peerId);
        forcedMutedPeers.add(state.peerId);
        onApplyLocalOwnerVoiceLocks({
          forceMuted: true,
          forceDeafened: forcedDeafenedPeers.has(state.peerId),
          justMuted: !wasMuted,
        });
        if (!wasMuted) {
          toast('O dono da sala silenciou o microfone de todos.', 'warn', 3600);
        }
        onPermissionsUiChanged();
        return;
      }

      if (mod.action === 'unmute-all') {
        const wasMuted = forcedMutedPeers.delete(state.peerId);
        if (wasMuted) {
          onApplyLocalOwnerVoiceLocks({
            forceMuted: false,
            forceDeafened: forcedDeafenedPeers.has(state.peerId),
          });
          toast('O dono da sala liberou o microfone de todos.', 'ok', 3000);
          onPermissionsUiChanged();
        }
        return;
      }
      return;
    }

    if (type === 'room-soundboard-sync') {
      const manifest = msg.manifest as RoomSoundboardManifest | undefined;
      if (!manifest || typeof manifest !== 'object') return;
      if (typeof manifest.seq !== 'number' || manifest.seq <= lastRemoteManifestSeq) return;
      const valid = await verifyRoomSoundboardManifest(manifest, {
        ...expected,
        minSeq: lastRemoteManifestSeq + 1,
      });
      if (!valid || isDestroyed() || !state.joined || received !== revision) return;

      const latestAuth = getActiveRoomAuth();
      if (
        !latestAuth ||
        latestAuth.roomSessionId !== auth.roomSessionId ||
        latestAuth.ownerPeerId !== auth.ownerPeerId ||
        manifest.seq <= lastRemoteManifestSeq
      ) {
        return;
      }

      lastRemoteManifestSeq = manifest.seq;
      latestSignedManifest = manifest;
      roomSounds = manifest.sounds.map((s) => ({
        ...s,
        hash: s.hash.toLowerCase(),
        peaks: [...s.peaks],
      }));
      onRoomSoundboardChanged(roomSounds);
      onPermissionsUiChanged();
    }
  }

  // ---------------------------------------------------------------------------
  // Lifecycle: Peer Connect Sync, Stream Ended Cleanup, Owner Handoff & Reset
  // ---------------------------------------------------------------------------

  async function sendStateSnapshotToPeer(peerId: string): Promise<boolean> {
    if (!isLocalOwner() || !peerId || peerId === state.peerId || isDestroyed()) return false;
    const rtc = getRtc();
    if (!rtc) return false;
    const peerEntry = rtc.peers.get(peerId);
    if (!peerEntry || peerEntry.dc?.readyState !== 'open') return false;

    const current = ownerOperation();
    const fresh = (snapshot: { ts: number }) => Math.abs(Date.now() - snapshot.ts) < ROOM_ADMISSION_MAX_TTL_MS - 60_000;
    const perms = latestSignedPermissions && fresh(latestSignedPermissions)
      ? latestSignedPermissions : await (pendingPermissions ?? refreshPermissions());
    if (!current() || !perms || perms !== latestSignedPermissions) return false;
    if (!rtc.sendToPeerById(peerId, { type: 'room-permissions-sync', permissions: perms })) return false;
    // UI-01: Replay fresh signed kick revocations to late-joiners (re-signing if >90s old or after owner handoff
    // so strict 120s anti-replay verification in verifyRoomModerationAction always passes!)
    const activeOwnerId = getActiveRoomAuth()?.ownerPeerId ?? '';
    for (const [kickedPid, kickMod] of Array.from(revokedKickActions.entries())) {
      if (!kickMod.targetPeerId || kickedPid === peerId || !fresh(kickMod)) continue;
      let modToSend: RoomModerationAction | null = kickMod;
      const needsResign =
        Math.abs(Date.now() - kickMod.ts) > 90_000 || kickMod.ownerPeerId !== activeOwnerId;
      if (needsResign) {
        modToSend = await signModActionOnly('kick', kickedPid).catch(() => null);
        if (!current()) return false;
        if (modToSend) {
          rememberKickAction(modToSend);
        }
      }
      if (modToSend && revokedKickActions.has(kickedPid)) {
        rtc.sendToPeerById(peerId, { type: 'room-mod-action', mod: modToSend });
      }
    }
    if (roomSounds.length > 0 || localManifestSeq > 0) {
      const manifest = latestSignedManifest && fresh(latestSignedManifest)
        ? latestSignedManifest : await (pendingManifest ?? refreshManifest());
      if (!current() || !manifest || manifest !== latestSignedManifest) return false;
      return rtc.sendToPeerById(peerId, { type: 'room-soundboard-sync', manifest });
    }
    return true;
  }

  function handlePeerConnected(peerId: string): void {
    if (!isLocalOwner() || !peerId || peerId === state.peerId) return;
    const current = ownerOperation();
    const delays = [500, 1200];
    const attempt = async (index: number): Promise<void> => {
      if (!current()) return;
      const sent = await sendStateSnapshotToPeer(peerId).catch(() => false);
      const delay = delays[index];
      if (!sent && current() && delay !== undefined) {
        scheduleTimer(() => void attempt(index + 1), delay);
      }
    };
    void attempt(0);
  }

  function handlePeerDisconnected(peerId: string): void {
    if (!peerId) return;
    // UI-01: Keep forcedMutedPeers & forcedDeafenedPeers persistent across disconnects/rejoins
    // so a muted/deafened participant cannot bypass owner moderation via F5 refresh!
    const hadSpotlight = spotlight?.peerId === peerId;
    if (hadSpotlight) {
      spotlight = null;
      deps.onClearSpotlight?.();
      if (isLocalOwner()) {
        latestSignedPermissions = null;
        void broadcastPermissionsState().catch(() => {});
      }
      onPermissionsUiChanged();
    }
  }

  function handleStreamEnded(peerId: string, kind: RoomSpotlightKind): void {
    if (!spotlight || spotlight.peerId !== peerId || spotlight.kind !== kind) return;
    spotlight = null;
    if (isLocalOwner()) {
      void broadcastPermissionsState().catch(() => {});
    }
    onPermissionsUiChanged();
  }

  function handleOwnerChanged(): void {
    invalidateOperations();
    lastRemotePermSeq = 0;
    lastRemoteManifestSeq = 0;
    latestSignedPermissions = null;
    latestSignedManifest = null;
    if (isLocalOwner()) {
      // New owner can never remain locked muted/deafened
      const current = ownerOperation();
      const wasMuted = forcedMutedPeers.delete(state.peerId);
      const wasDeafened = forcedDeafenedPeers.delete(state.peerId);
      if (wasMuted || wasDeafened) {
        onApplyLocalOwnerVoiceLocks({ forceMuted: false, forceDeafened: false });
      }
      void (async () => {
        try {
          await broadcastPermissionsState();
          if (current() && roomSounds.length > 0) {
            await broadcastRoomSoundboardManifest();
          }
        } catch {
          // ignore
        }
      })();
    }
    onPermissionsUiChanged();
  }

  function resetRoom(): void {
    invalidateOperations();
    allowMemberSoundboard = false;
    forcedMutedPeers.clear();
    forcedDeafenedPeers.clear();
    spotlight = null;
    roomSounds = [];
    localPermSeq = 0;
    localModSeq = 0;
    localManifestSeq = 0;
    lastRemotePermSeq = 0;
    lastRemoteManifestSeq = 0;
    seenActionIds.clear();
    revokedKickActions.clear();
    latestSignedPermissions = null;
    latestSignedManifest = null;
    onRoomSoundboardChanged([]);
    onPermissionsUiChanged();
  }

  function destroy(): void {
    invalidateOperations();
  }

  return {
    isLocalOwner,
    getOwnerPeerId,
    isAllowMemberSoundboard,
    isPeerForcedMuted,
    isPeerForcedDeafened,
    isLocalForcedMuted,
    isLocalForcedDeafened,
    getForcedMutedPeers,
    getForcedDeafenedPeers,
    getSpotlight,
    getRoomSounds,
    hasRoomSoundHash,
    canPeerPlaySoundboard,
    canLocalBroadcastSound,
    setAllowMemberSoundboard,
    addRoomSound,
    removeRoomSound,
    kickPeer,
    clearKickRevocation,
    stopPeerStream,
    setPeerForceMute,
    setPeerForceDeafen,
    muteAllParticipants,
    unmuteAllParticipants,
    setSpotlight,
    handleP2PMessage,
    handlePeerConnected,
    handlePeerDisconnected,
    handleStreamEnded,
    handleOwnerChanged,
    resetRoom,
    destroy,
  };
}

export type RoomModerationController = ReturnType<typeof createRoomModerationController>;
