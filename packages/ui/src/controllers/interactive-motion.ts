// RiDisc Liquid Glass v3 — Interactive Motion Controller
// Owned exclusively by @ux-motion
// Scope:
// 1. Sliding satin macOS Sequoia segmented tab indicators (#hub-mode-tabs, #call-bg-mode-group, #chat-bg-mode-group)
// 2. Incremental entrance choreography for newly added .voice-card & live chat appends (.msg-row.is-msg-new) + tactile .reaction-chip.is-pop
// Strict performance guarantees:
// - ZERO pointer rAF loops, zero cursor spotlight, zero 3D tilt, zero magnetic pull
// - Batched read-then-write for segmented indicators (zero layout thrashing)
// - Complete teardown in destroy()

export interface InteractiveMotionHandle {
  destroy(): void;
  syncSegmentedIndicators(): void;
}

interface SegMeasurement {
  group: HTMLElement;
  x: number;
  y: number;
  w: number;
  h: number;
  wasReady: boolean;
}

interface PendingReactionPop {
  msgId: string;
  emoji: string;
  expiresAt: number;
}

const SEG_GROUP_IDS = ['hub-mode-tabs', 'call-bg-mode-group', 'chat-bg-mode-group'] as const;
const REACTION_POP_WINDOW_MS = 500;

function attachTransientAnimCleanup(
  el: HTMLElement,
  className: string,
  delayVar?: string
): void {
  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    el.classList.remove(className);
    if (delayVar) el.style.removeProperty(delayVar);
  };
  el.addEventListener('animationend', cleanup, { once: true });
  el.addEventListener('animationcancel', cleanup, { once: true });
}

export function initInteractiveMotion(rootEl: HTMLElement): InteractiveMotionHandle {
  const doc = rootEl.ownerDocument || document;
  const win = doc.defaultView || window;
  const docEl = doc.documentElement;

  const reducedMotionMql =
    typeof win.matchMedia === 'function'
      ? win.matchMedia('(prefers-reduced-motion: reduce)')
      : null;

  let destroyed = false;

  function isMotionDisabled(): boolean {
    if (destroyed) return true;
    if (reducedMotionMql?.matches) return true;
    if (doc.hidden) return true;
    if (docEl.dataset.perfMode === 'low') return true;
    if (docEl.dataset.windowHidden === '1') return true;
    if (docEl.classList.contains('is-tab-hidden')) return true;
    if (doc.body?.classList.contains('perf-mode')) return true;
    return false;
  }

  const findById = (id: string): HTMLElement | null => {
    const inside = rootEl.querySelector<HTMLElement>(`#${id}`);
    if (inside) return inside;
    const fromDoc = doc.getElementById(id);
    if (fromDoc && (rootEl === doc.body || rootEl === docEl || rootEl.contains(fromDoc))) {
      return fromDoc;
    }
    return null;
  };

  // -------------------------------------------------------------------------
  // 1. Sliding Satin Segmented Tab Indicators (Batched Read-Then-Write)
  // -------------------------------------------------------------------------
  const segGroups: HTMLElement[] = [];
  for (const id of SEG_GROUP_IDS) {
    const el = findById(id);
    if (el) {
      segGroups.push(el);
    }
  }

  let segResizeRafId = 0;
  let segArmRafId = 0;

  function armSegmentedTransitionsNextFrame(groupsToArm: readonly HTMLElement[]): void {
    if (destroyed || groupsToArm.length === 0) return;
    if (segArmRafId) win.cancelAnimationFrame(segArmRafId);
    segArmRafId = win.requestAnimationFrame(() => {
      segArmRafId = 0;
      if (destroyed) return;
      for (const g of groupsToArm) {
        if (g.dataset.segIndicator === 'ready') {
          g.dataset.segAnimated = '1';
        }
      }
    });
  }

  function syncSegmentedIndicatorsInternal(instant: boolean): void {
    if (destroyed || segGroups.length === 0) return;

    // Phase 1: Batch READ all layout metrics (zero interleaved read/write)
    const measurements: SegMeasurement[] = [];
    for (const group of segGroups) {
      const activeBtn = group.querySelector<HTMLElement>('.seg-btn.active');
      if (!activeBtn) continue;
      const w = activeBtn.offsetWidth;
      const h = activeBtn.offsetHeight;
      if (w <= 0 || h <= 0) continue;
      measurements.push({
        group,
        x: activeBtn.offsetLeft,
        y: activeBtn.offsetTop,
        w,
        h,
        wasReady: group.dataset.segIndicator === 'ready',
      });
    }

    if (measurements.length === 0) return;

    // Phase 2: Batch WRITE CSS custom properties & readiness attributes
    const toArm: HTMLElement[] = [];
    for (const m of measurements) {
      const shouldSnap = instant || !m.wasReady || isMotionDisabled();
      if (shouldSnap) {
        delete m.group.dataset.segAnimated;
      }
      m.group.style.setProperty('--seg-x', `${m.x}px`);
      m.group.style.setProperty('--seg-y', `${m.y}px`);
      m.group.style.setProperty('--seg-w', `${m.w}px`);
      m.group.style.setProperty('--seg-h', `${m.h}px`);
      m.group.dataset.segIndicator = 'ready';
      if (shouldSnap && !isMotionDisabled()) {
        toArm.push(m.group);
      }
    }

    if (toArm.length > 0) {
      armSegmentedTransitionsNextFrame(toArm);
    }
  }

  function scheduleSegmentedSync(instant: boolean): void {
    if (destroyed) return;
    if (segResizeRafId) win.cancelAnimationFrame(segResizeRafId);
    segResizeRafId = win.requestAnimationFrame(() => {
      segResizeRafId = 0;
      syncSegmentedIndicatorsInternal(instant);
    });
  }

  const segObserver =
    typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => {
          syncSegmentedIndicatorsInternal(false);
        })
      : null;

  if (segObserver) {
    for (const group of segGroups) {
      segObserver.observe(group, {
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'aria-selected'],
      });
    }
  }

  // Re-measure instantly when #room-hub or #modal-settings opens (removes .hidden)
  const modalVisObserver =
    typeof MutationObserver !== 'undefined'
      ? new MutationObserver((mutations) => {
          for (const m of mutations) {
            const target = m.target;
            if (target instanceof HTMLElement && !target.classList.contains('hidden')) {
              scheduleSegmentedSync(true);
              break;
            }
          }
        })
      : null;

  if (modalVisObserver) {
    const roomHubEl = findById('room-hub');
    const modalSettingsEl = findById('modal-settings');
    if (roomHubEl) {
      modalVisObserver.observe(roomHubEl, { attributes: true, attributeFilter: ['class'] });
    }
    if (modalSettingsEl) {
      modalVisObserver.observe(modalSettingsEl, { attributes: true, attributeFilter: ['class'] });
    }
  }

  const segResizeObserver =
    typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
          scheduleSegmentedSync(true);
        })
      : null;

  if (segResizeObserver) {
    for (const group of segGroups) {
      segResizeObserver.observe(group);
    }
  }

  // Initial synchronous measure so visible tabs are ready on first paint
  syncSegmentedIndicatorsInternal(true);

  function onWindowResize(): void {
    scheduleSegmentedSync(true);
  }

  function onEnvironmentChange(): void {
    if (isMotionDisabled()) {
      for (const g of segGroups) {
        delete g.dataset.segAnimated;
      }
    } else {
      scheduleSegmentedSync(true);
    }
  }

  win.addEventListener('resize', onWindowResize, { passive: true });
  doc.addEventListener('visibilitychange', onEnvironmentChange);

  const onMqlChange = (): void => onEnvironmentChange();
  reducedMotionMql?.addEventListener('change', onMqlChange);

  const envObserver =
    typeof MutationObserver !== 'undefined'
      ? new MutationObserver(onEnvironmentChange)
      : null;

  if (envObserver) {
    envObserver.observe(docEl, {
      attributes: true,
      attributeFilter: ['data-perf-mode', 'data-window-hidden', 'class'],
    });
    if (doc.body) {
      envObserver.observe(doc.body, {
        attributes: true,
        attributeFilter: ['class'],
      });
    }
  }

  // -------------------------------------------------------------------------
  // 2. Incremental Entrances (.voice-card.is-entering & .msg-row.is-msg-new)
  //    + Tactile Spring Pop (.reaction-chip.is-pop)
  // -------------------------------------------------------------------------
  const voiceGridEl = findById('voice-grid');
  const knownVoicePeerIds = new Set<string>();

  if (voiceGridEl) {
    const initialCards = voiceGridEl.querySelectorAll<HTMLElement>('.voice-card[data-speaking-id]');
    for (let i = 0; i < initialCards.length; i += 1) {
      const pid = initialCards[i]?.getAttribute('data-speaking-id');
      if (pid) knownVoicePeerIds.add(pid);
    }
  }

  function cardEnterFallback(card: HTMLElement, idx: number): void {
    if (idx > 0) {
      card.style.setProperty('--enter-delay', `${Math.min(idx, 5) * 32}ms`);
    }
    card.classList.add('is-entering');
    attachTransientAnimCleanup(card, 'is-entering', '--enter-delay');
  }

  const voiceGridObserver =
    voiceGridEl && typeof MutationObserver !== 'undefined'
      ? new MutationObserver((mutations) => {
          if (destroyed) return;
          const cards = voiceGridEl.querySelectorAll<HTMLElement>('.voice-card');
          if (cards.length === 0) {
            knownVoicePeerIds.clear();
            return;
          }

          const allowAnim = !isMotionDisabled();
          const nextIds = new Set<string>();
          let newCardIndex = 0;

          for (let i = 0; i < cards.length; i += 1) {
            const card = cards[i]!;
            const pid = card.getAttribute('data-speaking-id');
            if (pid) {
              nextIds.add(pid);
              if (!knownVoicePeerIds.has(pid) && allowAnim) {
                if (newCardIndex > 0) {
                  card.style.setProperty('--enter-delay', `${Math.min(newCardIndex, 5) * 32}ms`);
                }
                card.classList.add('is-entering');
                attachTransientAnimCleanup(card, 'is-entering', '--enter-delay');
                newCardIndex += 1;
              }
            }
          }

          if (allowAnim) {
            for (const m of mutations) {
              for (let i = 0; i < m.addedNodes.length; i += 1) {
                const node = m.addedNodes[i];
                if (
                  node instanceof HTMLElement &&
                  node.classList.contains('voice-card') &&
                  !node.hasAttribute('data-speaking-id') &&
                  !node.classList.contains('is-entering')
                ) {
                  cardEnterFallback(node, newCardIndex);
                  newCardIndex += 1;
                }
              }
            }
          }

          knownVoicePeerIds.clear();
          for (const id of nextIds) knownVoicePeerIds.add(id);
        })
      : null;

  if (voiceGridObserver && voiceGridEl) {
    voiceGridObserver.observe(voiceGridEl, { childList: true });
  }

  // Chat incremental live appends + reaction chip tactile spring pop
  const chatMessagesEl = findById('chat-messages');
  let prevChatChildCount = chatMessagesEl ? chatMessagesEl.children.length : 0;
  let pendingReactionPop: PendingReactionPop | null = null;
  let reactionPopRafId = 0;

  function triggerReactionPop(chip: HTMLElement): void {
    if (isMotionDisabled()) return;
    if (chip.classList.contains('is-pop')) {
      chip.classList.remove('is-pop');
      if (reactionPopRafId) win.cancelAnimationFrame(reactionPopRafId);
      reactionPopRafId = win.requestAnimationFrame(() => {
        reactionPopRafId = 0;
        if (destroyed || !chip.isConnected || isMotionDisabled()) return;
        chip.classList.add('is-pop');
        attachTransientAnimCleanup(chip, 'is-pop');
      });
      return;
    }
    chip.classList.add('is-pop');
    attachTransientAnimCleanup(chip, 'is-pop');
  }

  function onRootClick(e: MouseEvent): void {
    if (destroyed || isMotionDisabled()) return;
    const rawTarget = e.target;
    const targetEl = rawTarget instanceof Element ? rawTarget : null;
    if (!targetEl) return;

    const reactTrigger = targetEl.closest<HTMLElement>('[data-react-msg][data-react-emoji]');
    if (!reactTrigger) return;

    const msgId = reactTrigger.dataset.reactMsg;
    const emoji = reactTrigger.dataset.reactEmoji;
    if (msgId && emoji) {
      pendingReactionPop = {
        msgId,
        emoji,
        expiresAt: win.performance.now() + REACTION_POP_WINDOW_MS,
      };
    }

    if (reactTrigger.classList.contains('reaction-chip')) {
      triggerReactionPop(reactTrigger);
    }
  }

  rootEl.addEventListener('click', onRootClick, { passive: true });

  const chatObserver =
    chatMessagesEl && typeof MutationObserver !== 'undefined'
      ? new MutationObserver((mutations) => {
          if (destroyed) return;
          let hasRemovals = false;
          let hasHeaderAdded = false;
          const addedRows: HTMLElement[] = [];

          for (const m of mutations) {
            if (m.removedNodes.length > 0) {
              hasRemovals = true;
            }
            for (let i = 0; i < m.addedNodes.length; i += 1) {
              const node = m.addedNodes[i];
              if (!(node instanceof HTMLElement)) continue;
              if (node.hasAttribute('data-chat-header')) {
                hasHeaderAdded = true;
              } else if (node.classList.contains('msg-row')) {
                addedRows.push(node);
              }
            }
          }

          const prevCount = prevChatChildCount;
          prevChatChildCount = chatMessagesEl.children.length;

          // Apply .is-msg-new ONLY on live incremental appends (never initial load / reload / channel switch)
          if (
            !hasRemovals &&
            !hasHeaderAdded &&
            prevCount > 0 &&
            addedRows.length > 0 &&
            addedRows.length <= 3 &&
            !isMotionDisabled()
          ) {
            for (let i = 0; i < addedRows.length; i += 1) {
              const row = addedRows[i]!;
              if (i > 0) {
                row.style.setProperty('--msg-delay', `${i * 28}ms`);
              }
              row.classList.add('is-msg-new');
              attachTransientAnimCleanup(row, 'is-msg-new', '--msg-delay');
            }
          }

          // Re-apply tactile pop onto newly patched .reaction-chip after ChatMessageListPatcher row replace
          if (pendingReactionPop && addedRows.length > 0) {
            const now = win.performance.now();
            if (now > pendingReactionPop.expiresAt) {
              pendingReactionPop = null;
            } else {
              const { msgId, emoji } = pendingReactionPop;
              for (const row of addedRows) {
                if (row.dataset.msgId !== msgId) continue;
                const chips = row.querySelectorAll<HTMLElement>('.reaction-chip');
                for (let j = 0; j < chips.length; j += 1) {
                  const chip = chips[j]!;
                  if (chip.dataset.reactMsg === msgId && chip.dataset.reactEmoji === emoji) {
                    triggerReactionPop(chip);
                    pendingReactionPop = null;
                    break;
                  }
                }
                if (!pendingReactionPop) break;
              }
            }
          }
        })
      : null;

  if (chatObserver && chatMessagesEl) {
    chatObserver.observe(chatMessagesEl, { childList: true });
  }

  // -------------------------------------------------------------------------
  // Public Handle & Complete Teardown
  // -------------------------------------------------------------------------
  return {
    syncSegmentedIndicators(): void {
      syncSegmentedIndicatorsInternal(false);
    },

    destroy(): void {
      if (destroyed) return;
      destroyed = true;

      if (segResizeRafId) {
        win.cancelAnimationFrame(segResizeRafId);
        segResizeRafId = 0;
      }
      if (segArmRafId) {
        win.cancelAnimationFrame(segArmRafId);
        segArmRafId = 0;
      }
      if (reactionPopRafId) {
        win.cancelAnimationFrame(reactionPopRafId);
        reactionPopRafId = 0;
      }

      segObserver?.disconnect();
      modalVisObserver?.disconnect();
      segResizeObserver?.disconnect();
      envObserver?.disconnect();
      voiceGridObserver?.disconnect();
      chatObserver?.disconnect();

      rootEl.removeEventListener('click', onRootClick);
      win.removeEventListener('resize', onWindowResize);
      doc.removeEventListener('visibilitychange', onEnvironmentChange);
      reducedMotionMql?.removeEventListener('change', onMqlChange);

      for (const group of segGroups) {
        delete group.dataset.segIndicator;
        delete group.dataset.segAnimated;
        group.style.removeProperty('--seg-x');
        group.style.removeProperty('--seg-y');
        group.style.removeProperty('--seg-w');
        group.style.removeProperty('--seg-h');
      }

      if (voiceGridEl) {
        const entering = voiceGridEl.querySelectorAll<HTMLElement>('.voice-card.is-entering');
        for (let i = 0; i < entering.length; i += 1) {
          entering[i]!.classList.remove('is-entering');
          entering[i]!.style.removeProperty('--enter-delay');
        }
      }

      if (chatMessagesEl) {
        const newMsgs = chatMessagesEl.querySelectorAll<HTMLElement>('.msg-row.is-msg-new');
        for (let i = 0; i < newMsgs.length; i += 1) {
          newMsgs[i]!.classList.remove('is-msg-new');
          newMsgs[i]!.style.removeProperty('--msg-delay');
        }
        const popping = chatMessagesEl.querySelectorAll<HTMLElement>('.reaction-chip.is-pop');
        for (let i = 0; i < popping.length; i += 1) {
          popping[i]!.classList.remove('is-pop');
        }
      }

      knownVoicePeerIds.clear();
      pendingReactionPop = null;
    },
  };
}
