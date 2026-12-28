// Zero-packet-loss lazy-loading proxies for heavy Collaborative Workspace & Soundboard controllers.
// Keeps Watch Party (~172 KB), Soundboard (~143 KB + ~63 KB core), Whiteboard (~68 KB), and
// Notepad (~33 KB) strictly out of the initial Hub/Room entry preload bundle until first use
// (dock button click, keyboard shortcut, active remote P2P collab packet, or room soundboard sync).

import {
  normalizeHotkeyEvent,
  normalizeHotkeyString,
  type FileTransferState,
  type TransferFileMeta,
} from '@ridisc/core';
import type { RoomSoundboardClipMeta } from '@ridisc/protocol';
import { loadStorage } from './storage-device.js';
import type { NotepadController, NotepadControllerDeps } from './notepad-controller.js';
import type { SoundboardControllerDeps } from './soundboard-controller.js';
import type { WatchPartyController, WatchPartyControllerDeps } from './watch-party-controller.js';
import type { WhiteboardController, WhiteboardControllerDeps } from './whiteboard-controller.js';

type SoundboardController = ReturnType<
  typeof import('./soundboard-controller.js').createSoundboardController
>;

const MAX_PENDING_LAZY_OPS = 256;
const SB_HOTKEYS_CACHE_KEY = 'lc_sb_hotkeys_cache';

interface QueuedOp<T> {
  epoch: number;
  run: (ctrl: T) => void;
}

function enqueueBounded<T>(queue: QueuedOp<T>[], epoch: number, run: (ctrl: T) => void): void {
  if (queue.length >= MAX_PENDING_LAZY_OPS) {
    queue.shift();
  }
  queue.push({ epoch, run });
}

function parseCachedSoundboardHotkeys(raw: string | null): string[] {
  try {
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 32);
  } catch {
    return [];
  }
}

function isEditableFocusTarget(target: EventTarget | null): boolean {
  const el = typeof HTMLElement !== 'undefined' && target instanceof HTMLElement ? target : null;
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

// -----------------------------------------------------------------------------
// 1. Lazy Watch Party Controller Proxy
// -----------------------------------------------------------------------------

export function createLazyWatchPartyController(deps: WatchPartyControllerDeps) {
  let real: WatchPartyController | null = null;
  let loadPromise: Promise<WatchPartyController | null> | null = null;
  let destroyed = false;
  let roomEpoch = 0;
  let pendingPanelTarget: boolean | null = null;
  const pendingOps: QueuedOp<WatchPartyController>[] = [];

  const onPreloadClick = (): void => {
    if (destroyed || real || !deps.state.joined) return;
    pendingPanelTarget = pendingPanelTarget === null ? true : !pendingPanelTarget;
    void ensureLoaded();
  };

  let clickAttached = true;
  deps.els.btnVcWatchParty.addEventListener('click', onPreloadClick);

  function detachPreloadClick(): void {
    if (!clickAttached) return;
    clickAttached = false;
    deps.els.btnVcWatchParty.removeEventListener('click', onPreloadClick);
  }

  function ensureLoaded(): Promise<WatchPartyController | null> {
    if (destroyed) return Promise.resolve(null);
    if (real) return Promise.resolve(real);
    if (loadPromise) return loadPromise;

    loadPromise = import('./watch-party-controller.js')
      .then((mod) => {
        if (destroyed || deps.isDestroyed()) {
          return null;
        }
        // Detach proxy click listener BEFORE real controller binds its own click handler (prevents double-toggle)
        detachPreloadClick();
        const ctrl = mod.createWatchPartyController(deps);
        if (destroyed || deps.isDestroyed()) {
          ctrl.destroy();
          return null;
        }
        real = ctrl;
        const activeEpoch = roomEpoch;
        const ops = pendingOps.splice(0, pendingOps.length);
        for (let i = 0; i < ops.length; i += 1) {
          const op = ops[i]!;
          if (op.epoch === activeEpoch && !destroyed) {
            op.run(ctrl);
          }
        }
        if (pendingPanelTarget !== null && !destroyed) {
          const target = pendingPanelTarget;
          pendingPanelTarget = null;
          ctrl.setPanelOpen(target);
        }
        return ctrl;
      })
      .catch(() => {
        loadPromise = null;
        pendingOps.length = 0;
        pendingPanelTarget = null;
        return null;
      });
    return loadPromise;
  }

  function isLoadInFlight(): boolean {
    return loadPromise !== null || pendingOps.length > 0;
  }

  function isWatchPartyPacket(msg: Record<string, unknown>): boolean {
    const type = typeof msg.type === 'string' ? msg.type : '';
    return type.startsWith('watch-party-') || type === 'wp-scrub-live';
  }

  return {
    isActive: (): boolean => (real ? real.isActive() : false),
    isOpen: (): boolean => (real ? real.isOpen() : pendingPanelTarget === true),
    isVideoController: (): boolean => (real ? real.isVideoController() : false),
    getLaunchedByPeerId: (): string | null => (real ? real.getLaunchedByPeerId() : null),
    setPanelOpen(open: boolean): void {
      if (real) {
        real.setPanelOpen(open);
        return;
      }
      if (open) {
        if (!deps.state.joined || destroyed) return;
        pendingPanelTarget = true;
        void ensureLoaded();
      } else {
        pendingPanelTarget = loadPromise ? false : null;
      }
    },
    togglePanel(): void {
      if (real) {
        real.togglePanel();
        return;
      }
      if (!deps.state.joined || destroyed) return;
      pendingPanelTarget = pendingPanelTarget === null ? true : !pendingPanelTarget;
      void ensureLoaded();
    },
    syncLocalAudioSettings(): void {
      if (real) {
        real.syncLocalAudioSettings();
        return;
      }
      if (isLoadInFlight()) {
        enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
          ctrl.syncLocalAudioSettings();
        });
      }
    },
    syncLiveStreamToRtc(): void {
      if (real) {
        real.syncLiveStreamToRtc();
        return;
      }
      if (isLoadInFlight()) {
        enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
          ctrl.syncLiveStreamToRtc();
        });
      }
    },
    handleP2PMessage(fromPeerId: string, msg: Record<string, unknown>): boolean {
      if (real) return real.handleP2PMessage(fromPeerId, msg);
      if (!isWatchPartyPacket(msg)) return false;
      // Ignore sync requests while 100% cold (we have no active Watch Party session to advertise),
      // but preserve FIFO causality while a lazy load or queued ops are in flight!
      if (msg.type === 'watch-party-sync-req') {
        if (isLoadInFlight()) {
          enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
            ctrl.handleP2PMessage(fromPeerId, msg);
          });
        }
        return true;
      }
      enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
        ctrl.handleP2PMessage(fromPeerId, msg);
      });
      void ensureLoaded();
      return true;
    },
    handleRemoteLiveStream(peerId: string, stream: MediaStream | null): void {
      if (real) {
        real.handleRemoteLiveStream(peerId, stream);
        return;
      }
      if (!stream) {
        if (isLoadInFlight()) {
          enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
            ctrl.handleRemoteLiveStream(peerId, null);
          });
        }
        return;
      }
      enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
        ctrl.handleRemoteLiveStream(peerId, stream);
      });
      void ensureLoaded();
    },
    handleStreamRequestedByPeer(peerId: string): void {
      real?.handleStreamRequestedByPeer(peerId);
    },
    handleFileTransferUpdate(fileId: string, st: FileTransferState): boolean {
      return real ? real.handleFileTransferUpdate(fileId, st) : false;
    },
    handleFilePreviewReady(fileId: string, blob: Blob, meta: TransferFileMeta): boolean {
      return real ? real.handleFilePreviewReady(fileId, blob, meta) : false;
    },
    handlePeerConnected(peerId: string): void {
      if (real) {
        real.handlePeerConnected(peerId);
        return;
      }
      if (isLoadInFlight()) {
        enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
          ctrl.handlePeerConnected(peerId);
        });
      }
    },
    handlePeerDisconnected(peerId: string): void {
      if (real) {
        real.handlePeerDisconnected(peerId);
        return;
      }
      if (isLoadInFlight()) {
        enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
          ctrl.handlePeerDisconnected(peerId);
        });
      }
    },
    handleOwnerChanged(): void {
      if (real) {
        real.handleOwnerChanged();
        return;
      }
      if (isLoadInFlight()) {
        enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
          ctrl.handleOwnerChanged();
        });
      }
    },
    refreshPermissionsUi(): void {
      if (real) {
        real.refreshPermissionsUi();
        return;
      }
      if (isLoadInFlight()) {
        enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
          ctrl.refreshPermissionsUi();
        });
      }
    },
    resetRoom(): void {
      roomEpoch += 1;
      pendingOps.length = 0;
      pendingPanelTarget = null;
      real?.resetRoom();
    },
    destroy(): void {
      destroyed = true;
      roomEpoch += 1;
      pendingOps.length = 0;
      pendingPanelTarget = null;
      detachPreloadClick();
      real?.destroy();
      real = null;
    },
  };
}

// -----------------------------------------------------------------------------
// 2. Lazy Whiteboard Controller Proxy
// -----------------------------------------------------------------------------

export function createLazyWhiteboardController(deps: WhiteboardControllerDeps) {
  let real: WhiteboardController | null = null;
  let loadPromise: Promise<WhiteboardController | null> | null = null;
  let destroyed = false;
  let roomEpoch = 0;
  let pendingPanelTarget: boolean | null = null;
  const pendingOps: QueuedOp<WhiteboardController>[] = [];

  const onPreloadClick = (): void => {
    if (destroyed || real || !deps.state.joined) return;
    pendingPanelTarget = pendingPanelTarget === null ? true : !pendingPanelTarget;
    void ensureLoaded();
  };

  let clickAttached = true;
  deps.els.btnVcWhiteboard.addEventListener('click', onPreloadClick);

  function detachPreloadClick(): void {
    if (!clickAttached) return;
    clickAttached = false;
    deps.els.btnVcWhiteboard.removeEventListener('click', onPreloadClick);
  }

  function ensureLoaded(): Promise<WhiteboardController | null> {
    if (destroyed) return Promise.resolve(null);
    if (real) return Promise.resolve(real);
    if (loadPromise) return loadPromise;

    loadPromise = import('./whiteboard-controller.js')
      .then((mod) => {
        if (destroyed || deps.isDestroyed()) return null;
        detachPreloadClick();
        const ctrl = mod.createWhiteboardController(deps);
        if (destroyed || deps.isDestroyed()) {
          ctrl.destroy();
          return null;
        }
        real = ctrl;
        const activeEpoch = roomEpoch;
        const ops = pendingOps.splice(0, pendingOps.length);
        for (let i = 0; i < ops.length; i += 1) {
          const op = ops[i]!;
          if (op.epoch === activeEpoch && !destroyed) {
            op.run(ctrl);
          }
        }
        if (pendingPanelTarget !== null && !destroyed) {
          const target = pendingPanelTarget;
          pendingPanelTarget = null;
          ctrl.setPanelOpen(target);
        }
        return ctrl;
      })
      .catch(() => {
        loadPromise = null;
        pendingOps.length = 0;
        pendingPanelTarget = null;
        return null;
      });
    return loadPromise;
  }

  function isLoadInFlight(): boolean {
    return loadPromise !== null || pendingOps.length > 0;
  }

  return {
    isOpen: (): boolean => (real ? real.isOpen() : pendingPanelTarget === true),
    setPanelOpen(open: boolean): void {
      if (real) {
        real.setPanelOpen(open);
        return;
      }
      if (open) {
        if (!deps.state.joined || destroyed) return;
        pendingPanelTarget = true;
        void ensureLoaded();
      } else {
        pendingPanelTarget = loadPromise ? false : null;
      }
    },
    togglePanel(): void {
      if (real) {
        real.togglePanel();
        return;
      }
      if (!deps.state.joined || destroyed) return;
      pendingPanelTarget = pendingPanelTarget === null ? true : !pendingPanelTarget;
      void ensureLoaded();
    },
    handleP2PMessage(fromPeerId: string, msg: Record<string, unknown>): boolean {
      if (real) return real.handleP2PMessage(fromPeerId, msg);
      const type = typeof msg.type === 'string' ? msg.type : '';
      if (!type.startsWith('wb-')) return false;
      // Unloaded board is empty -> no snapshot to serve on wb-sync-req when 100% cold
      if (type === 'wb-sync-req') {
        if (isLoadInFlight()) {
          enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
            ctrl.handleP2PMessage(fromPeerId, msg);
          });
        }
        return true;
      }
      enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
        ctrl.handleP2PMessage(fromPeerId, msg);
      });
      void ensureLoaded();
      return true;
    },
    handlePeerConnected(peerId: string): void {
      if (real) {
        real.handlePeerConnected(peerId);
        return;
      }
      if (isLoadInFlight()) {
        enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
          ctrl.handlePeerConnected(peerId);
        });
      }
    },
    handlePeerDisconnected(peerId: string): void {
      if (real) {
        real.handlePeerDisconnected(peerId);
        return;
      }
      if (isLoadInFlight()) {
        enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
          ctrl.handlePeerDisconnected(peerId);
        });
      }
    },
    resetRoom(): void {
      roomEpoch += 1;
      pendingOps.length = 0;
      pendingPanelTarget = null;
      real?.resetRoom();
    },
    destroy(): void {
      destroyed = true;
      roomEpoch += 1;
      pendingOps.length = 0;
      pendingPanelTarget = null;
      detachPreloadClick();
      real?.destroy();
      real = null;
    },
  };
}

// -----------------------------------------------------------------------------
// 3. Lazy Private Notepad Controller Proxy
// -----------------------------------------------------------------------------

export function createLazyNotepadController(deps: NotepadControllerDeps) {
  let real: NotepadController | null = null;
  let loadPromise: Promise<NotepadController | null> | null = null;
  let destroyed = false;
  let pendingPanelTarget: boolean | null = null;

  const onPreloadClick = (): void => {
    if (destroyed || real || !deps.state.joined) return;
    pendingPanelTarget = pendingPanelTarget === null ? true : !pendingPanelTarget;
    void ensureLoaded();
  };

  let clickAttached = true;
  deps.els.btnVcNotepad.addEventListener('click', onPreloadClick);

  function detachPreloadClick(): void {
    if (!clickAttached) return;
    clickAttached = false;
    deps.els.btnVcNotepad.removeEventListener('click', onPreloadClick);
  }

  function ensureLoaded(): Promise<NotepadController | null> {
    if (destroyed) return Promise.resolve(null);
    if (real) return Promise.resolve(real);
    if (loadPromise) return loadPromise;

    loadPromise = import('./notepad-controller.js')
      .then((mod) => {
        if (destroyed || deps.isDestroyed()) return null;
        detachPreloadClick();
        const ctrl = mod.createNotepadController(deps);
        if (destroyed || deps.isDestroyed()) {
          ctrl.destroy();
          return null;
        }
        real = ctrl;
        if (pendingPanelTarget !== null && !destroyed) {
          const target = pendingPanelTarget;
          pendingPanelTarget = null;
          ctrl.setPanelOpen(target);
        }
        return ctrl;
      })
      .catch(() => {
        loadPromise = null;
        pendingPanelTarget = null;
        return null;
      });
    return loadPromise;
  }

  return {
    isOpen: (): boolean => (real ? real.isOpen() : pendingPanelTarget === true),
    setPanelOpen(open: boolean): void {
      if (real) {
        real.setPanelOpen(open);
        return;
      }
      if (open) {
        if (!deps.state.joined || destroyed) return;
        pendingPanelTarget = true;
        void ensureLoaded();
      } else {
        pendingPanelTarget = loadPromise ? false : null;
      }
    },
    togglePanel(): void {
      if (real) {
        real.togglePanel();
        return;
      }
      if (!deps.state.joined || destroyed) return;
      pendingPanelTarget = pendingPanelTarget === null ? true : !pendingPanelTarget;
      void ensureLoaded();
    },
    handleP2PMessage(_fromPeerId: string, msg: Record<string, unknown>): boolean {
      // Strictly private notepad: silently consume & ignore any legacy P2P `note-*` packets without even loading the chunk.
      const type = typeof msg.type === 'string' ? msg.type : '';
      return type.startsWith('note-');
    },
    handlePeerConnected(_peerId: string): void {
      // Private notepad: never syncs with peers.
    },
    handlePeerDisconnected(_peerId: string): void {
      // Private notepad: no remote peer state.
    },
    resetRoom(): void {
      pendingPanelTarget = null;
      real?.resetRoom();
    },
    destroy(): void {
      destroyed = true;
      pendingPanelTarget = null;
      detachPreloadClick();
      real?.destroy();
      real = null;
    },
  };
}

// -----------------------------------------------------------------------------
// 4. Lazy Soundboard Controller Proxy
// -----------------------------------------------------------------------------

export function createLazySoundboardController(deps: SoundboardControllerDeps) {
  let real: SoundboardController | null = null;
  let loadPromise: Promise<SoundboardController | null> | null = null;
  let destroyed = false;
  let roomEpoch = 0;
  let stopSeq = 0;
  let pendingPanelTarget: boolean | null = null;
  let lastCachedHotkeysRaw: string | null | undefined = undefined;
  let cachedHotkeys: string[] = [];
  let cachedHotkeySet = new Set<string>();
  const pendingOps: QueuedOp<SoundboardController>[] = [];

  function refreshCachedHotkeys(): void {
    const raw = loadStorage(SB_HOTKEYS_CACHE_KEY);
    if (raw === lastCachedHotkeysRaw) return;
    lastCachedHotkeysRaw = raw;
    cachedHotkeys = parseCachedSoundboardHotkeys(raw);
    cachedHotkeySet = new Set(cachedHotkeys.map(normalizeHotkeyString).filter(Boolean));
  }
  refreshCachedHotkeys();

  const onPreloadClick = (): void => {
    if (destroyed || real || !deps.state.joined) return;
    pendingPanelTarget = pendingPanelTarget === null ? true : !pendingPanelTarget;
    void ensureLoaded();
  };

  let clickAttached = true;
  deps.els.btnVcSoundboard.addEventListener('click', onPreloadClick);

  function detachPreloadClick(): void {
    if (!clickAttached) return;
    clickAttached = false;
    deps.els.btnVcSoundboard.removeEventListener('click', onPreloadClick);
  }

  function ensureLoaded(): Promise<SoundboardController | null> {
    if (destroyed) return Promise.resolve(null);
    if (real) return Promise.resolve(real);
    if (loadPromise) return loadPromise;

    loadPromise = import('./soundboard-controller.js')
      .then((mod) => {
        if (destroyed || deps.isDestroyed()) return null;
        detachPreloadClick();
        const ctrl = mod.createSoundboardController(deps);
        if (destroyed || deps.isDestroyed()) {
          ctrl.destroy();
          return null;
        }
        real = ctrl;
        const activeEpoch = roomEpoch;
        const ops = pendingOps.splice(0, pendingOps.length);
        for (let i = 0; i < ops.length; i += 1) {
          const op = ops[i]!;
          if (op.epoch === activeEpoch && !destroyed) {
            op.run(ctrl);
          }
        }
        if (pendingPanelTarget !== null && !destroyed) {
          const target = pendingPanelTarget;
          pendingPanelTarget = null;
          ctrl.setPanelOpen(target);
        }
        return ctrl;
      })
      .catch(() => {
        loadPromise = null;
        pendingOps.length = 0;
        pendingPanelTarget = null;
        return null;
      });
    return loadPromise;
  }

  function isLoadInFlight(): boolean {
    return loadPromise !== null || pendingOps.length > 0;
  }

  function triggerHotkey(rawCombo: string): boolean {
    if (real) return real.triggerHotkey(rawCombo);
    if (destroyed || !deps.state.joined) return false;
    const epochAtTrigger = roomEpoch;
    const stopSeqAtTrigger = stopSeq;
    void ensureLoaded().then((ctrl) => {
      if (!ctrl || destroyed || epochAtTrigger !== roomEpoch || stopSeqAtTrigger !== stopSeq) return;
      void ctrl.ensureInitialized().then(() => {
        if (!destroyed && epochAtTrigger === roomEpoch && stopSeqAtTrigger === stopSeq) {
          ctrl.triggerHotkey(rawCombo);
        }
      });
    });
    return true;
  }

  return {
    togglePanel(): void {
      if (real) {
        real.togglePanel();
        return;
      }
      if (!deps.state.joined || destroyed) return;
      pendingPanelTarget = pendingPanelTarget === null ? true : !pendingPanelTarget;
      void ensureLoaded();
    },
    setPanelOpen(open: boolean): void {
      if (real) {
        real.setPanelOpen(open);
        return;
      }
      if (open) {
        if (!deps.state.joined || destroyed) return;
        pendingPanelTarget = true;
        void ensureLoaded();
      } else {
        pendingPanelTarget = loadPromise ? false : null;
      }
    },
    isPanelOpen: (): boolean => (real ? real.isPanelOpen() : pendingPanelTarget === true),
    isEditorOpen: (): boolean => (real ? real.isEditorOpen() : false),
    isListeningHotkey: (): boolean => (real ? real.isListeningHotkey() : false),
    closeEditor(): void {
      real?.closeEditor();
    },
    isBuiltinSoundHash: (hash: string): boolean => (real ? real.isBuiltinSoundHash(hash) : false),
    stopAllPlaybacks(opts?: { broadcastLocalStop?: boolean; onlyPeerId?: string }): void {
      if (!opts?.onlyPeerId || opts.onlyPeerId === deps.state.peerId) {
        stopSeq += 1;
      }
      if (real) {
        real.stopAllPlaybacks(opts);
        return;
      }
      if (isLoadInFlight()) {
        enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
          ctrl.stopAllPlaybacks(opts);
        });
      }
    },
    stopLocalBroadcastOnMute(): void {
      stopSeq += 1;
      if (real) {
        real.stopLocalBroadcastOnMute();
        return;
      }
      if (isLoadInFlight()) {
        enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
          ctrl.stopLocalBroadcastOnMute();
        });
      }
    },
    stopPeerPlaybacks(peerId: string): void {
      if (real) {
        real.stopPeerPlaybacks(peerId);
        return;
      }
      if (isLoadInFlight()) {
        enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
          ctrl.stopPeerPlaybacks(peerId);
        });
      }
    },
    syncActivePlaybackGains(): void {
      if (real) {
        real.syncActivePlaybackGains();
        return;
      }
      if (isLoadInFlight()) {
        enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
          ctrl.syncActivePlaybackGains();
        });
      }
    },
    handleP2PMessage(fromPeerId: string, msg: Record<string, unknown>): boolean {
      if (real) return real.handleP2PMessage(fromPeerId, msg);
      const type = typeof msg.type === 'string' ? msg.type : '';
      if (!type.startsWith('soundboard-')) return false;
      // Ignore stop/request packets while 100% cold (nothing playing or serving locally),
      // but preserve FIFO causality while a lazy load or queued ops are in flight!
      if (type === 'soundboard-stop' || type === 'soundboard-req') {
        if (isLoadInFlight()) {
          enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
            ctrl.handleP2PMessage(fromPeerId, msg);
          });
        }
        return true;
      }
      enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
        ctrl.handleP2PMessage(fromPeerId, msg);
      });
      void ensureLoaded();
      return true;
    },
    handlePeerDisconnected(peerId: string): void {
      if (real) {
        real.handlePeerDisconnected(peerId);
        return;
      }
      if (isLoadInFlight()) {
        enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
          ctrl.handlePeerDisconnected(peerId);
        });
      }
    },
    handleRoomReset(): void {
      roomEpoch += 1;
      stopSeq += 1;
      pendingOps.length = 0;
      pendingPanelTarget = null;
      real?.handleRoomReset();
    },
    handleRoomSoundboardChanged(sounds: readonly RoomSoundboardClipMeta[]): void {
      if (real) {
        real.handleRoomSoundboardChanged(sounds);
        return;
      }
      if (sounds.length === 0) {
        if (isLoadInFlight()) {
          const snapshot = sounds.slice();
          enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
            ctrl.handleRoomSoundboardChanged(snapshot);
          });
        }
        return;
      }
      const snapshot = sounds.slice();
      enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
        ctrl.handleRoomSoundboardChanged(snapshot);
      });
      void ensureLoaded();
    },
    refreshPermissionsUi(): void {
      if (real) {
        real.refreshPermissionsUi();
        return;
      }
      refreshCachedHotkeys();
      // If user has saved custom Soundboard hotkeys, warm the controller once joined in a room
      if (cachedHotkeySet.size > 0 && deps.state.joined && !destroyed) {
        enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
          ctrl.refreshPermissionsUi();
        });
        void ensureLoaded();
        return;
      }
      if (isLoadInFlight()) {
        enqueueBounded(pendingOps, roomEpoch, (ctrl) => {
          ctrl.refreshPermissionsUi();
        });
      }
    },
    handleKeydown(e: KeyboardEvent): boolean {
      if (real) return real.handleKeydown(e);
      if (destroyed || !deps.state.joined) return false;
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        pendingPanelTarget = pendingPanelTarget === null ? true : !pendingPanelTarget;
        void ensureLoaded();
        return true;
      }
      refreshCachedHotkeys();
      if (cachedHotkeySet.size > 0 && !isEditableFocusTarget(e.target)) {
        const combo = normalizeHotkeyEvent(e);
        if (combo && cachedHotkeySet.has(combo)) {
          e.preventDefault();
          return triggerHotkey(combo);
        }
      }
      return false;
    },
    getRegisteredHotkeys: (): string[] => {
      if (real) return real.getRegisteredHotkeys();
      refreshCachedHotkeys();
      return cachedHotkeys.slice();
    },
    triggerHotkey,
    destroy(): void {
      destroyed = true;
      roomEpoch += 1;
      stopSeq += 1;
      pendingOps.length = 0;
      pendingPanelTarget = null;
      detachPreloadClick();
      real?.destroy();
      real = null;
    },
  };
}
