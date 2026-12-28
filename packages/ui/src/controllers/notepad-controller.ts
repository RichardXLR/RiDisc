// Private Local Notepad Controller
// Strictly private per-user notes inside the room — never transmitted, synced, or shared over P2P.
// Supports local title, live stats, smart checklist/bullet continuation, Tab indentation,
// quick formatting snippets, copy & 1-click .txt export. Cleared cleanly when leaving the room.

import type { RTCMesh } from '@ridisc/core';
import type { AppElements, AppState, ToastFn } from './app-dom-state.js';

const DEFAULT_NOTEPAD_TITLE = 'Minhas Notas';
const MAX_NOTEPAD_TITLE_CHARS = 80;
const MAX_NOTEPAD_CHARS = 60_000;

export interface NotepadControllerDeps {
  state: AppState;
  els: AppElements;
  toast: ToastFn;
  isDestroyed: () => boolean;
  getRtc: () => RTCMesh | null;
  onVisibilityChanged?: (open: boolean) => void;
}

export function createNotepadController(deps: NotepadControllerDeps) {
  const { state, els, toast } = deps;

  let panelOpen = false;
  let title = DEFAULT_NOTEPAD_TITLE;
  let content = '';
  const cleanups: Array<() => void> = [];

  function isOpen(): boolean {
    return panelOpen;
  }

  function renderStats(): void {
    const lines = content ? content.split('\n').length : 0;
    const trimmed = content.trim();
    const words = trimmed ? trimmed.split(/\s+/).length : 0;
    const chars = content.length;
    els.notepadStats.textContent =
      words > 0
        ? `${words} ${words === 1 ? 'palavra' : 'palavras'} · ${lines} ${lines === 1 ? 'linha' : 'linhas'} · ${chars} car.`
        : `${lines} ${lines === 1 ? 'linha' : 'linhas'} · ${chars} caracteres`;
  }

  function syncDomFromLocal(): void {
    if (els.notepadTitle.value !== title) {
      els.notepadTitle.value = title;
    }
    if (els.notepadTextarea.value !== content) {
      els.notepadTextarea.value = content;
    }
    els.notepadEditorsBar.classList.add('hidden');
    if (els.notepadEditorsBar.childElementCount > 0 || els.notepadEditorsBar.innerHTML !== '') {
      els.notepadEditorsBar.innerHTML = '';
    }
    if (els.notepadCaretsLayer && els.notepadCaretsLayer.childElementCount > 0) {
      els.notepadCaretsLayer.innerHTML = '';
    }
    els.vcNotepadDot.classList.add('hidden');
    renderStats();
  }

  function insertSnippetAtCaret(snippet: string): void {
    const ta = els.notepadTextarea;
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? ta.value.length;
    const before = ta.value.slice(0, start);
    const needsNewline =
      before.length > 0 &&
      !before.endsWith('\n') &&
      snippet.startsWith('\n') === false &&
      (snippet.startsWith('- [ ]') || snippet.startsWith('• ') || snippet.startsWith('---'));
    const prefix = needsNewline ? '\n' : '';
    const nextVal = before + prefix + snippet + ta.value.slice(end);
    ta.value = nextVal.slice(0, MAX_NOTEPAD_CHARS);
    const caret = Math.min(ta.value.length, start + prefix.length + snippet.length);
    ta.focus();
    try {
      ta.setSelectionRange(caret, caret);
    } catch {
      // ignore
    }
    handleLocalBodyInput();
  }

  function handleLocalBodyInput(): void {
    if (!state.joined) return;
    const raw = els.notepadTextarea.value;
    const normalized = raw.length > MAX_NOTEPAD_CHARS ? raw.slice(0, MAX_NOTEPAD_CHARS) : raw;
    content = normalized;
    if (els.notepadTextarea.value !== content) {
      els.notepadTextarea.value = content;
    }
    renderStats();
  }

  function handleLocalTitleInput(): void {
    if (!state.joined) return;
    const raw = els.notepadTitle.value.replace(/[\r\n]+/g, ' ');
    title = raw.length > MAX_NOTEPAD_TITLE_CHARS ? raw.slice(0, MAX_NOTEPAD_TITLE_CHARS) : raw;
    if (els.notepadTitle.value !== title) {
      els.notepadTitle.value = title;
    }
  }

  // Strictly private: consume and ignore any legacy P2P `note-*` messages without leaking or overwriting local notes.
  function handleP2PMessage(_fromPeerId: string, msg: Record<string, unknown>): boolean {
    const type = typeof msg.type === 'string' ? msg.type : '';
    return type.startsWith('note-');
  }

  function handlePeerConnected(_peerId: string): void {
    // Private notepad: never syncs with peers.
  }

  function handlePeerDisconnected(_peerId: string): void {
    // Private notepad: no remote peer state to clean up.
  }

  function setPanelOpen(open: boolean): void {
    const prev = panelOpen;
    const next = Boolean(open && state.joined);
    panelOpen = next;
    els.notepadPanel.classList.toggle('hidden', !next);
    els.btnVcNotepad.classList.toggle('active', next);
    els.btnVcNotepad.setAttribute('aria-expanded', String(next));
    if (next) {
      syncDomFromLocal();
    }
    if (next !== prev) {
      deps.onVisibilityChanged?.(next);
    }
  }

  function togglePanel(): void {
    setPanelOpen(!panelOpen);
  }

  function resetRoom(): void {
    title = DEFAULT_NOTEPAD_TITLE;
    content = '';
    els.notepadPanel.classList.remove('is-syncing');
    syncDomFromLocal();
    setPanelOpen(false);
  }

  function bindEvents(): void {
    const on = <K extends keyof HTMLElementEventMap>(
      el: HTMLElement,
      type: K,
      fn: (ev: HTMLElementEventMap[K]) => void
    ): void => {
      el.addEventListener(type, fn);
      cleanups.push(() => el.removeEventListener(type, fn));
    };

    on(els.btnVcNotepad, 'click', () => togglePanel());
    on(els.btnNotepadClose, 'click', () => setPanelOpen(false));
    on(els.notepadTitle, 'input', () => handleLocalTitleInput());
    on(els.notepadTextarea, 'input', () => handleLocalBodyInput());

    // Smart checklist/bullet continuation on Enter & 2-space Tab indent
    on(els.notepadTextarea, 'keydown', (e) => {
      if (e.isComposing || e.defaultPrevented) return;
      if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        const ta = els.notepadTextarea;
        const start = ta.selectionStart ?? ta.value.length;
        const end = ta.selectionEnd ?? start;
        ta.value = `${ta.value.slice(0, start)}  ${ta.value.slice(end)}`;
        try {
          ta.setSelectionRange(start + 2, start + 2);
        } catch {
          // ignore
        }
        handleLocalBodyInput();
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const ta = els.notepadTextarea;
        const start = ta.selectionStart ?? ta.value.length;
        const end = ta.selectionEnd ?? start;
        if (start !== end) return;
        const lineStart = ta.value.lastIndexOf('\n', start - 1) + 1;
        const currentLine = ta.value.slice(lineStart, start);
        const match = /^([ \t]*)(- \[[ xX]\] |• |- )(.*)$/.exec(currentLine);
        if (!match) return;
        e.preventDefault();
        e.stopPropagation();
        const indent = match[1] ?? '';
        const marker = match[2] ?? '';
        const body = match[3] ?? '';
        if (body.trim().length === 0) {
          ta.value = ta.value.slice(0, lineStart) + ta.value.slice(end);
          try {
            ta.setSelectionRange(lineStart, lineStart);
          } catch {
            // ignore
          }
        } else {
          const nextMarker = marker.startsWith('- [') ? '- [ ] ' : marker;
          const insert = `\n${indent}${nextMarker}`;
          ta.value = ta.value.slice(0, start) + insert + ta.value.slice(end);
          const nextPos = start + insert.length;
          try {
            ta.setSelectionRange(nextPos, nextPos);
          } catch {
            // ignore
          }
        }
        handleLocalBodyInput();
      }
    });

    on(els.btnNotepadChecklist, 'click', () => insertSnippetAtCaret('- [ ] '));
    on(els.btnNotepadBullet, 'click', () => insertSnippetAtCaret('• '));
    on(els.btnNotepadTime, 'click', () => {
      const d = new Date();
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      insertSnippetAtCaret(`[${hh}:${mm}] `);
    });

    on(els.btnNotepadCopy, 'click', () => {
      const effectiveTitle = title.trim() || DEFAULT_NOTEPAD_TITLE;
      const full = `${effectiveTitle}\n${'='.repeat(Math.min(40, effectiveTitle.length))}\n\n${content}`;
      void navigator.clipboard
        ?.writeText(full)
        .then(() => toast('Notas copiadas', 'ok', 1800))
        .catch(() => toast('Não foi possível copiar.', 'warn'));
    });

    on(els.btnNotepadExport, 'click', () => {
      const effectiveTitle = title.trim() || DEFAULT_NOTEPAD_TITLE;
      const safeFile =
        effectiveTitle
          .replace(/[^a-zA-Z0-9À-ÿ _-]+/g, '')
          .trim()
          .slice(0, 48) || 'minhas-notas';
      const blob = new Blob([`${effectiveTitle}\n\n${content}`], {
        type: 'text/plain;charset=utf-8',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${safeFile}.txt`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast('Arquivo salvo', 'ok', 2000);
    });

    on(els.btnNotepadClear, 'click', () => {
      if (!content) return;
      els.notepadTextarea.value = '';
      handleLocalBodyInput();
      toast('Notas limpas', 'info', 1800);
    });
  }

  bindEvents();
  syncDomFromLocal();

  function destroy(): void {
    resetRoom();
    for (const fn of cleanups) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
    cleanups.length = 0;
  }

  return {
    isOpen,
    setPanelOpen,
    togglePanel,
    handleP2PMessage,
    handlePeerConnected,
    handlePeerDisconnected,
    resetRoom,
    destroy,
  };
}

export type NotepadController = ReturnType<typeof createNotepadController>;
