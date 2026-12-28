// RiDisc Liquid Glass v3 — Voice Grid Viewport Motion Governance Controller
// Owned exclusively by @ux-motion
// Zero decorative DOM injection (no orbit rings, no sheen beams), zero rAF loops,
// full IntersectionObserver + MutationObserver lifecycle pausing on #voice-grid
// (offscreen, hub visible, theater-active, hidden tab, perf-mode, reduced-motion),
// and complete observer cleanup on destroy().

export interface CreditsShowcaseHandle {
  destroy(): void;
}

function isRectVisibleInBounds(el: HTMLElement, win: Window): boolean {
  if (typeof el.getBoundingClientRect !== 'function') return true;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const vw = win.innerWidth || 0;
  const vh = win.innerHeight || 0;
  if (vw > 0 && vh > 0) {
    if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= vh || rect.left >= vw) {
      return false;
    }
  }
  return true;
}

export function initCreditsShowcase(rootEl: HTMLElement): CreditsShowcaseHandle {
  const doc = rootEl.ownerDocument;
  const win = doc.defaultView;
  const docEl = doc.documentElement;

  const voiceGrid = rootEl.querySelector<HTMLElement>('#voice-grid');
  const roomHub = rootEl.querySelector<HTMLElement>('#room-hub');

  let destroyed = false;
  let voiceGridIntersecting = false;

  const reducedMotionQuery: MediaQueryList | null =
    win && typeof win.matchMedia === 'function'
      ? win.matchMedia('(prefers-reduced-motion: reduce)')
      : null;

  const isGlobalMotionPaused = (): boolean => {
    if (reducedMotionQuery?.matches) return true;
    if (doc.visibilityState === 'hidden') return true;
    if (docEl.getAttribute('data-window-hidden') === '1') return true;
    if (docEl.getAttribute('data-perf-mode') === 'low') return true;
    if (doc.body?.classList.contains('perf-mode')) return true;
    if (doc.body?.classList.contains('is-tab-hidden')) return true;
    if (rootEl.classList.contains('is-tab-hidden')) return true;
    return false;
  };

  const isVoiceGridHidden = (): boolean =>
    Boolean(
      (roomHub && !roomHub.classList.contains('hidden')) ||
        doc.body?.classList.contains('theater-active')
    );

  const syncVoiceGrid = (): void => {
    if (destroyed || !voiceGrid) return;
    const active = !isGlobalMotionPaused() && !isVoiceGridHidden() && voiceGridIntersecting;
    const next = active ? '1' : '0';
    if (voiceGrid.getAttribute('data-motion-visible') !== next) {
      voiceGrid.setAttribute('data-motion-visible', next);
    }
  };

  const handleHubMutation = (): void => {
    if (destroyed || !voiceGrid) return;
    voiceGridIntersecting =
      !isVoiceGridHidden() && (win ? isRectVisibleInBounds(voiceGrid, win) : true);
    syncVoiceGrid();
  };

  if (voiceGrid) {
    voiceGridIntersecting =
      !isVoiceGridHidden() && (win ? isRectVisibleInBounds(voiceGrid, win) : true);
    syncVoiceGrid();
  }

  let intersectionObserver: IntersectionObserver | null = null;
  if (voiceGrid && typeof IntersectionObserver !== 'undefined') {
    intersectionObserver = new IntersectionObserver(
      (entries) => {
        if (destroyed) return;
        for (const entry of entries) {
          if (entry.target === voiceGrid) {
            voiceGridIntersecting = entry.isIntersecting && entry.intersectionRatio > 0;
            syncVoiceGrid();
          }
        }
      },
      { root: null, threshold: [0, 0.05] }
    );
    intersectionObserver.observe(voiceGrid);
  }

  const mutationObservers: MutationObserver[] = [];
  if (voiceGrid && typeof MutationObserver !== 'undefined') {
    if (roomHub) {
      const hubMo = new MutationObserver(handleHubMutation);
      hubMo.observe(roomHub, { attributes: true, attributeFilter: ['class', 'hidden'] });
      mutationObservers.push(hubMo);
    }

    const stateMo = new MutationObserver(syncVoiceGrid);
    stateMo.observe(docEl, {
      attributes: true,
      attributeFilter: ['data-window-hidden', 'data-perf-mode', 'class'],
    });
    if (doc.body) {
      stateMo.observe(doc.body, {
        attributes: true,
        attributeFilter: ['class'],
      });
    }
    if (rootEl !== docEl && rootEl !== doc.body) {
      stateMo.observe(rootEl, {
        attributes: true,
        attributeFilter: ['class'],
      });
    }
    mutationObservers.push(stateMo);
  }

  const onVisibilityChange = (): void => {
    syncVoiceGrid();
  };
  doc.addEventListener('visibilitychange', onVisibilityChange, { passive: true });

  const onReducedMotionChange = (): void => {
    syncVoiceGrid();
  };
  if (reducedMotionQuery) {
    if (typeof reducedMotionQuery.addEventListener === 'function') {
      reducedMotionQuery.addEventListener('change', onReducedMotionChange);
    } else if (typeof reducedMotionQuery.addListener === 'function') {
      reducedMotionQuery.addListener(onReducedMotionChange);
    }
  }

  return {
    destroy(): void {
      if (destroyed) return;
      destroyed = true;

      if (intersectionObserver) {
        intersectionObserver.disconnect();
        intersectionObserver = null;
      }

      for (const mo of mutationObservers) {
        mo.disconnect();
      }
      mutationObservers.length = 0;

      doc.removeEventListener('visibilitychange', onVisibilityChange);

      if (reducedMotionQuery) {
        if (typeof reducedMotionQuery.removeEventListener === 'function') {
          reducedMotionQuery.removeEventListener('change', onReducedMotionChange);
        } else if (typeof reducedMotionQuery.removeListener === 'function') {
          reducedMotionQuery.removeListener(onReducedMotionChange);
        }
      }

      if (voiceGrid) {
        voiceGrid.removeAttribute('data-motion-visible');
      }
    },
  };
}
