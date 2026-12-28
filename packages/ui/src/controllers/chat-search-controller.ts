import { formatFullTimestamp, getDmChannelId } from '@ridisc/core';
import type { PlatformBridge, SearchMessagesQuery } from '@ridisc/platform';
import { matchesMessageSearch, messageSearchTokens, type ChatMessage } from '@ridisc/protocol';
import type { AppElements, AppState } from './app-dom-state.js';
import { sanitizeSafeName } from './storage-device.js';

const RESULT_LIMIT = 50;
const EXCERPT_MAX_CHARS = 220;
const EXCERPT_LEAD_CHARS = 40;
const EXCERPT_TAIL_CHARS = 120;

function trimSurrogateEdge(value: string, index: number, direction: -1 | 1): number {
  let idx = Math.max(0, Math.min(value.length, index));
  if (idx <= 0 || idx >= value.length) return idx;
  const code = value.charCodeAt(idx);
  if (code >= 0xdc00 && code <= 0xdfff) {
    idx += direction;
  }
  return Math.max(0, Math.min(value.length, idx));
}

function appendClampedSlice(el: HTMLElement, text: string, budget: { remaining: number; clipped: boolean }): void {
  if (!text || budget.remaining <= 0) {
    if (text) budget.clipped = true;
    return;
  }
  if (text.length <= budget.remaining) {
    el.append(text);
    budget.remaining -= text.length;
    return;
  }
  const cut = trimSurrogateEdge(text, budget.remaining, -1);
  el.append(text.slice(0, cut).trimEnd());
  budget.remaining = 0;
  budget.clipped = true;
}

// Use the original text offsets so accents and emoji survive highlighting.
// When `excerpt` is true, always window around the first match and cap total rendered length
// so 2000-4000 char messages never blow up the search panel on desktop or mobile.
function appendMatches(el: HTMLElement, value: string, tokens: string[], excerpt = false): void {
  const source = excerpt ? value.replace(/\s+/g, ' ').trim() : value;
  if (!source) return;

  const budget = {
    remaining: excerpt ? EXCERPT_MAX_CHARS : Number.POSITIVE_INFINITY,
    clipped: false,
  };
  let cursor = 0;
  let marks = 0;
  for (const word of source.matchAll(/[\p{L}\p{N}\p{M}]+/gu)) {
    const normalized = word[0].normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    if (!tokens.some((token) => normalized.startsWith(token))) continue;
    const matchIndex = word.index ?? 0;
    if (excerpt && cursor === 0 && matchIndex > 48) {
      cursor = trimSurrogateEdge(source, matchIndex - EXCERPT_LEAD_CHARS, -1);
      el.append('…');
      budget.remaining = Math.max(0, budget.remaining - 1);
    }
    appendClampedSlice(el, source.slice(cursor, matchIndex), budget);
    if (budget.remaining <= 0) {
      cursor = source.length;
      break;
    }
    const mark = document.createElement('mark');
    mark.textContent = word[0];
    el.append(mark);
    budget.remaining = Math.max(0, budget.remaining - word[0].length);
    cursor = matchIndex + word[0].length;
    marks += 1;
    if (excerpt && marks >= 6) break;
  }

  if (cursor < source.length) {
    const tail = source.slice(cursor);
    if (excerpt && tail.length > EXCERPT_TAIL_CHARS && marks > 0) {
      const cap = Math.min(budget.remaining, EXCERPT_TAIL_CHARS);
      const cut = trimSurrogateEdge(tail, cap, -1);
      el.append(tail.slice(0, cut).trimEnd());
      budget.clipped = true;
    } else {
      appendClampedSlice(el, tail, budget);
    }
  }
  if (excerpt && budget.clipped) {
    el.append('…');
  }
}

type SearchScope = Pick<AppState, 'peerId' | 'activeDmPeerId' | 'activeTextChannel' | 'activeCommunityId'>;

export function searchQuery(scope: SearchScope, query: string): SearchMessagesQuery {
  const { activeDmPeerId, activeTextChannel, activeCommunityId, peerId } = scope;
  return {
    query: query.trim(),
    channelId: activeDmPeerId ? getDmChannelId(peerId, activeDmPeerId) : activeTextChannel,
    communityId: activeDmPeerId ? null : activeCommunityId,
    dmPeerId: activeDmPeerId,
    limit: RESULT_LIMIT,
  };
}

// Include live messages that have not reached storage yet. Apply the conversation
// boundary again after the async read and never resurrect a local deletion.
export function collectSearchResults(
  state: SearchScope & Pick<AppState, 'messages' | 'deletedMsgIds'>,
  query: SearchMessagesQuery,
  stored: ChatMessage[]
): ChatMessage[] {
  const tokens = messageSearchTokens(query.query);
  if (!tokens.length) return [];
  const matches: ChatMessage[] = [];
  const add = (msg: ChatMessage): void => {
    if (msg.deleted || state.deletedMsgIds.has(msg.id) || msg.channelId !== query.channelId) return;
    if (!Number.isFinite(msg.ts) || msg.ts <= 0 || msg.ts > 8_640_000_000_000_000) return;
    if (query.dmPeerId) {
      const incoming = msg.peerId === query.dmPeerId && msg.toPeerId === state.peerId;
      const outgoing = msg.peerId === state.peerId && msg.toPeerId === query.dmPeerId;
      if (!incoming && !outgoing) return;
    } else if (msg.toPeerId || !query.communityId || msg.communityId !== query.communityId) return;
    if (matchesMessageSearch(msg, tokens)) matches.push(msg);
  };
  for (const msg of stored) if (!state.messages.has(msg.id)) add(msg);
  for (const msg of state.messages.values()) add(msg);
  return matches.sort((a, b) => b.ts - a.ts || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)).slice(0, RESULT_LIMIT);
}

export function createChatSearchController(
  state: AppState,
  els: AppElements,
  bridge: PlatformBridge,
  showMessage: (id: string) => HTMLElement | null
) {
  const { chatSearch: panel, chatSearchInput: input, chatSearchResults: results,
    chatSearchStatus: status, btnChatSearch: toggle, chatInput } = els;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let revision = 0;
  let scope: SearchScope | null = null;
  let returnFocusTo: HTMLElement | null = null;
  let highlight: HTMLElement | null = null;
  let highlightTimer: ReturnType<typeof setTimeout> | undefined;

  function canSearchInState(): boolean {
    if (!state.sideChatOpen) return false;
    if (state.activeDmPeerId) return Boolean(state.peerId);
    return Boolean(state.joined && state.activeCommunityId);
  }

  function clearHighlight(): void {
    clearTimeout(highlightTimer);
    highlight?.classList.remove('chat-search-hit');
    highlight = null;
  }

  function resetResults(): void {
    clearTimeout(timer);
    timer = undefined;
    revision++;
    results.replaceChildren();
    status.textContent = '';
  }

  function containsNode(parent: HTMLElement | null | undefined, node: unknown): boolean {
    return Boolean(parent && node && typeof parent.contains === 'function' && parent.contains(node as Node));
  }

  function isFocusableEl(node: unknown): node is HTMLElement {
    return Boolean(node && typeof node === 'object' && typeof (node as HTMLElement).focus === 'function');
  }

  function activeEl(): HTMLElement | null {
    return typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
  }

  function restoreFocusTarget(preferPrevious: boolean): void {
    const prev = returnFocusTo;
    returnFocusTo = null;
    const canRestorePrev =
      preferPrevious &&
      isFocusableEl(prev) &&
      prev !== input &&
      !containsNode(panel, prev) &&
      (typeof els.chatStage?.contains !== 'function' || containsNode(els.chatStage, prev));
    const target = canRestorePrev ? prev : toggle;
    if (isFocusableEl(target)) {
      target.focus();
    }
  }

  function close(restoreFocus = false): void {
    if (!scope) return;
    const focusWasInsidePanel = containsNode(panel, activeEl());
    scope = null;
    resetResults();
    input.value = '';
    panel.classList.add('hidden');
    toggle.setAttribute('aria-expanded', 'false');
    if (restoreFocus) {
      restoreFocusTarget(true);
    } else {
      returnFocusTo = null;
      if (focusWasInsidePanel && state.sideChatOpen && isFocusableEl(chatInput)) {
        chatInput.focus();
      }
    }
  }

  function current(): boolean {
    return Boolean(
      scope &&
        canSearchInState() &&
        scope.activeCommunityId === state.activeCommunityId &&
        scope.activeDmPeerId === state.activeDmPeerId &&
        scope.activeTextChannel === state.activeTextChannel &&
        scope.peerId === state.peerId
    );
  }

  function open(explicitReturnTarget?: HTMLElement | null): void {
    const { activeCommunityId, activeDmPeerId, activeTextChannel, peerId } = state;
    if (!canSearchInState()) return;
    if (scope && !current()) {
      resetResults();
      input.value = '';
    }
    if (!scope) {
      const currentActive = explicitReturnTarget ?? activeEl();
      const canSaveTarget =
        isFocusableEl(currentActive) &&
        !containsNode(panel, currentActive) &&
        (typeof els.chatStage?.contains !== 'function' || containsNode(els.chatStage, currentActive));
      returnFocusTo = canSaveTarget ? currentActive : toggle;
    }
    scope = { activeCommunityId, activeDmPeerId, activeTextChannel, peerId };
    panel.classList.remove('hidden');
    toggle.setAttribute('aria-expanded', 'true');
    input.focus();
    input.select();
  }

  function renderEmptyState(message: string): void {
    const empty = document.createElement('div');
    empty.className = 'chat-search-empty';
    empty.textContent = message;
    results.replaceChildren(empty);
  }

  function renderResult(msg: ChatMessage, tokens: string[]): HTMLElement {
    const canJump = state.messages.has(msg.id);
    const row = document.createElement(canJump ? 'button' : 'div');
    row.className = canJump ? 'chat-search-result' : 'chat-search-result is-archived';
    row.dataset.resultId = msg.id;
    const author = document.createElement('strong');
    const safeAuthor = sanitizeSafeName(msg.name, 'Participante');
    appendMatches(author, safeAuthor, tokens);
    const time = document.createElement('span');
    time.className = 'chat-search-time';
    time.textContent = formatFullTimestamp(msg.ts);
    const body = document.createElement('span');
    body.className = 'chat-search-text';
    const text = msg.file?.name
      ? [msg.file.name, msg.text].filter(Boolean).join(' · ')
      : msg.text || (msg.audio ? 'Mensagem de áudio' : 'Imagem');
    appendMatches(body, text, tokens, true);
    row.append(author, time, body);
    if (row instanceof HTMLButtonElement) {
      row.type = 'button';
      row.title = 'Ir para a mensagem';
    } else {
      row.setAttribute('tabindex', '0');
      row.setAttribute('role', 'note');
      const archivedHint = document.createElement('span');
      archivedHint.className = 'chat-search-archived-tag';
      archivedHint.textContent = 'Histórico anterior · carregue mensagens acima para abrir no chat';
      row.append(archivedHint);
    }
    return row;
  }

  async function executeSearch(
    request: number,
    query: SearchMessagesQuery,
    tokens: string[],
    jumpToFirst = false
  ): Promise<void> {
    let stored: ChatMessage[] = [];
    let limited = !bridge.searchMessages;
    try {
      stored = (await bridge.searchMessages?.(query)) ?? [];
    } catch {
      limited = true;
    }
    if (request !== revision || !current()) {
      if (scope && !current()) close(false);
      return;
    }
    const hits = collectSearchResults(state, query, stored);
    const count = hits.length;
    const label =
      count === 0
        ? 'Nenhuma mensagem encontrada'
        : count === 1
          ? '1 resultado'
          : count === RESULT_LIMIT
            ? RESULT_LIMIT + ' mais recentes'
            : count + ' resultados';
    status.textContent = label + (limited ? ' · Só mensagens carregadas' : '');
    if (count === 0) {
      renderEmptyState('Nenhuma mensagem encontrada nesta conversa.');
    } else {
      results.replaceChildren(...hits.map((msg) => renderResult(msg, tokens)));
    }
    results.scrollTop = 0;
    if (jumpToFirst) {
      const first = results.querySelector<HTMLButtonElement>('button[data-result-id]');
      if (first) jump(first);
    }
  }

  function queueSearch({ immediate = false, jumpToFirst = false } = {}): void {
    resetResults();
    if (!current()) {
      if (scope) close(false);
      return;
    }
    const query = searchQuery(state, input.value);
    if (!query.query) return;
    const tokens = messageSearchTokens(query.query);
    if (!tokens.length) {
      status.textContent = 'Digite uma palavra ou um nome';
      renderEmptyState('Use letras ou números para buscar nesta conversa.');
      return;
    }
    const request = revision;
    status.textContent = 'Buscando…';
    if (immediate) {
      void executeSearch(request, query, tokens, jumpToFirst);
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      void executeSearch(request, query, tokens, false);
    }, 180);
  }

  function jump(row: HTMLElement): void {
    if (!current() || !row.dataset.resultId) return;
    const message = showMessage(row.dataset.resultId);
    if (!message) {
      queueSearch({ immediate: true });
      return;
    }
    close(true);
    clearHighlight();
    message.scrollIntoView({ block: 'center' });
    message.classList.add('chat-search-hit');
    highlight = message;
    highlightTimer = setTimeout(clearHighlight, 2200);
  }

  function getFocusableResultItems(): HTMLElement[] {
    return Array.from(results.querySelectorAll<HTMLElement>('[data-result-id]'));
  }

  toggle.addEventListener('click', () => (scope ? close(true) : open(toggle)));
  els.btnChatSearchClose.addEventListener('click', () => close(true));
  input.addEventListener('input', () => queueSearch());
  results.addEventListener('click', (event) => {
    const target = (event.target as Element).closest<HTMLElement>('button[data-result-id]');
    if (target) jump(target);
  });
  els.chatStage.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
      if (!canSearchInState()) return;
      event.preventDefault();
      open(isFocusableEl(event.target) ? event.target : activeEl());
    } else if (scope && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (
      containsNode(results, event.target) &&
      (event.key === 'Enter' || event.key === ' ')
    ) {
      const targetItem = (event.target as Element).closest<HTMLElement>('[data-result-id]');
      if (!targetItem || targetItem instanceof HTMLButtonElement) return;
      event.preventDefault();
      status.textContent = 'Mensagem do histórico anterior · carregue mensagens anteriores no chat para abrir';
    } else if (
      containsNode(results, event.target) &&
      ['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)
    ) {
      const items = getFocusableResultItems();
      if (items.length === 0) return;
      event.preventDefault();
      if (event.key === 'Home') {
        items[0]?.focus();
        return;
      }
      if (event.key === 'End') {
        items[items.length - 1]?.focus();
        return;
      }
      const targetItem = (event.target as Element).closest<HTMLElement>('[data-result-id]');
      const currentIdx = targetItem ? items.indexOf(targetItem) : -1;
      const next = currentIdx + (event.key === 'ArrowUp' ? -1 : 1);
      if (next < 0) input.focus();
      else items[Math.min(items.length - 1, next)]?.focus();
    } else if (event.target === input && event.key === 'ArrowDown') {
      const first = getFocusableResultItems()[0];
      if (!first) return;
      event.preventDefault();
      first.focus();
    } else if (event.target === input && event.key === 'Enter') {
      if (timer !== undefined) {
        event.preventDefault();
        queueSearch({ immediate: true, jumpToFirst: true });
        return;
      }
      const first = results.querySelector<HTMLButtonElement>('button[data-result-id]');
      if (!first) return;
      event.preventDefault();
      jump(first);
    }
  });

  function sync(): void {
    if (!scope) return;
    if (!current()) close(false);
    else if (
      Array.from(results.children).some((row) => {
        const id = (row as HTMLElement).dataset?.resultId;
        return Boolean(id && state.deletedMsgIds.has(id));
      })
    ) {
      queueSearch({ immediate: true });
    }
  }

  function reset(): void {
    clearHighlight();
    close(false);
  }

  return { sync, reset };
}
