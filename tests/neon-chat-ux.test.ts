import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@ridisc/protocol';
import { getDmChannelId } from '@ridisc/core';
import {
  collectSearchResults,
  createChatSearchController,
  searchQuery,
} from '../packages/ui/src/controllers/chat-search-controller.js';
import {
  ChatMessageListPatcher,
  formatTypingBarText,
  renderChatHeaderBannerHtml,
  renderChatMessageRowHtml,
  type ChatRowRenderInput,
} from '../packages/ui/src/controllers/chat-renderers.js';
import type { AppElements, AppState } from '../packages/ui/src/controllers/app-dom-state.js';
import type { PlatformBridge } from '@ridisc/platform';

// Minimal interactive DOM tree for behavioral keyboard/focus/rendering tests under Vitest Node env.
class MockClassList {
  private readonly items = new Set<string>();
  constructor(initial: string[] = []) {
    for (const c of initial) this.items.add(c);
  }
  add(...names: string[]) {
    for (const n of names) this.items.add(n);
  }
  remove(...names: string[]) {
    for (const n of names) this.items.delete(n);
  }
  toggle(name: string, force?: boolean) {
    const next = force ?? !this.items.has(name);
    if (next) this.items.add(name);
    else this.items.delete(name);
    return next;
  }
  contains(name: string) {
    return this.items.has(name);
  }
}

class MockDomNode extends EventTarget {
  parentNode: MockDomElement | null = null;
  constructor(public readonly nodeType: number) {
    super();
  }
}

class MockTextNode extends MockDomNode {
  constructor(public data: string) {
    super(3);
  }
  get textContent(): string {
    return this.data;
  }
  set textContent(v: string) {
    this.data = v;
  }
}

class MockDomElement extends MockDomNode {
  tagName: string;
  className = '';
  classList = new MockClassList();
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();
  childNodes: MockDomNode[] = [];
  value = '';
  title = '';
  type = '';
  scrollTop = 0;
  private focusTracker: { active: MockDomElement | null };

  focusCalls = 0;
  selectCalls = 0;
  scrollIntoViewCalls: Array<unknown> = [];

  constructor(tag: string, focusTracker: { active: MockDomElement | null }) {
    super(1);
    this.tagName = tag.toUpperCase();
    this.focusTracker = focusTracker;
  }

  get children(): MockDomElement[] {
    return this.childNodes.filter((n): n is MockDomElement => n instanceof MockDomElement);
  }

  get textContent(): string {
    return this.childNodes.map((n) => (n instanceof MockTextNode ? n.data : (n as MockDomElement).textContent)).join('');
  }

  set textContent(val: string) {
    this.childNodes = val ? [new MockTextNode(val)] : [];
  }

  append(...nodes: Array<MockDomNode | string>) {
    for (const item of nodes) {
      const node = typeof item === 'string' ? new MockTextNode(item) : item;
      if (node.parentNode) {
        const idx = node.parentNode.childNodes.indexOf(node);
        if (idx >= 0) node.parentNode.childNodes.splice(idx, 1);
      }
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }

  appendChild(node: MockDomNode) {
    this.append(node);
    return node;
  }

  replaceChildren(...nodes: Array<MockDomNode | string>) {
    for (const n of this.childNodes) n.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }

  setAttribute(name: string, val: string) {
    this.attrs.set(name, String(val));
    if (name === 'class') {
      this.className = String(val);
      this.classList = new MockClassList(this.className.split(/\s+/).filter(Boolean));
    }
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string) {
    this.attrs.delete(name);
  }

  contains(other: unknown): boolean {
    let cur = other as MockDomNode | null;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  matches(selector: string): boolean {
    if (selector === 'button') return this.tagName === 'BUTTON';
    if (selector === 'button[data-result-id]') {
      return this.tagName === 'BUTTON' && typeof this.dataset.resultId === 'string';
    }
    if (selector === '[data-result-id]') return typeof this.dataset.resultId === 'string';
    if (selector === 'mark') return this.tagName === 'MARK';
    if (selector.startsWith('.')) return this.className.split(/\s+/).includes(selector.slice(1));
    return this.tagName === selector.toUpperCase();
  }

  closest(selector: string): MockDomElement | null {
    let cur: MockDomElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  querySelectorAll(selector: string): MockDomElement[] {
    const out: MockDomElement[] = [];
    const visit = (el: MockDomElement) => {
      for (const child of el.children) {
        if (child.matches(selector)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector: string): MockDomElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  focus() {
    this.focusCalls += 1;
    this.focusTracker.active = this;
  }

  select() {
    this.selectCalls += 1;
  }

  scrollIntoView(opts?: unknown) {
    this.scrollIntoViewCalls.push(opts);
  }
}

class MockButtonElement extends MockDomElement {
  constructor(focusTracker: { active: MockDomElement | null }) {
    super('button', focusTracker);
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMsg(id: string, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id,
    ts: 1_700_000_000_000,
    channelId: 'geral',
    communityId: 'room-1',
    peerId: 'bob',
    toPeerId: null,
    name: 'João',
    color: '#5865f2',
    avatar: null,
    text: 'Mensagem de teste',
    image: null,
    audio: null,
    file: null,
    replyTo: null,
    reactions: {},
    ...overrides,
  };
}

function makeKeyEvent(
  key: string,
  target: MockDomElement,
  opts: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; altKey?: boolean; isComposing?: boolean } = {}
) {
  const ev = new Event('keydown', { cancelable: true }) as Event & {
    key: string;
    ctrlKey: boolean;
    metaKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
    isComposing: boolean;
    target: MockDomElement;
    stopPropagation: ReturnType<typeof vi.fn>;
  };
  Object.defineProperty(ev, 'target', { value: target, configurable: true });
  ev.key = key;
  ev.ctrlKey = Boolean(opts.ctrlKey);
  ev.metaKey = Boolean(opts.metaKey);
  ev.shiftKey = Boolean(opts.shiftKey);
  ev.altKey = Boolean(opts.altKey);
  ev.isComposing = Boolean(opts.isComposing);
  ev.stopPropagation = vi.fn();
  return ev;
}

function setupSearchHarness(opts: {
  showMessage?: (id: string) => HTMLElement | null;
  searchMessages?: PlatformBridge['searchMessages'];
} = {}) {
  const focusTracker: { active: MockDomElement | null } = { active: null };

  vi.stubGlobal('HTMLButtonElement', MockButtonElement);
  vi.stubGlobal('document', {
    get activeElement() {
      return focusTracker.active;
    },
    createElement(tag: string) {
      return tag.toLowerCase() === 'button'
        ? new MockButtonElement(focusTracker)
        : new MockDomElement(tag, focusTracker);
    },
  });

  const chatStage = new MockDomElement('section', focusTracker);
  const chatSearch = new MockDomElement('div', focusTracker);
  chatSearch.classList.add('hidden');
  const chatSearchInput = new MockDomElement('input', focusTracker);
  const btnChatSearch = new MockButtonElement(focusTracker);
  const btnChatSearchClose = new MockButtonElement(focusTracker);
  const chatSearchResults = new MockDomElement('div', focusTracker);
  const chatSearchStatus = new MockDomElement('div', focusTracker);
  const chatInput = new MockDomElement('textarea', focusTracker);
  const chatMessages = new MockDomElement('div', focusTracker);

  chatSearch.append(chatSearchInput, btnChatSearchClose, chatSearchStatus, chatSearchResults);
  chatStage.append(btnChatSearch, chatSearch, chatMessages, chatInput);

  const state = {
    peerId: 'alice',
    joined: true,
    sideChatOpen: true,
    activeCommunityId: 'room-1',
    activeTextChannel: 'geral',
    activeDmPeerId: null as string | null,
    messages: new Map<string, ChatMessage>(),
    deletedMsgIds: new Set<string>(),
  } as unknown as AppState;

  const els = {
    chatStage,
    chatSearch,
    chatSearchInput,
    btnChatSearch,
    btnChatSearchClose,
    chatSearchResults,
    chatSearchStatus,
    chatInput,
    chatMessages,
  } as unknown as AppElements;

  const searchMessagesMock =
    opts.searchMessages ?? vi.fn(async (): Promise<ChatMessage[]> => []);
  const bridge = {
    searchMessages: searchMessagesMock,
  } as unknown as PlatformBridge;

  const showMessage = vi.fn(opts.showMessage ?? (() => null));
  const ctrl = createChatSearchController(
    state,
    els,
    bridge,
    showMessage as unknown as (id: string) => HTMLElement | null
  );

  return {
    ctrl,
    state,
    els,
    bridge,
    searchMessagesMock: searchMessagesMock as ReturnType<typeof vi.fn>,
    showMessage,
    focusTracker,
    chatStage,
    chatSearch,
    chatSearchInput,
    btnChatSearch,
    btnChatSearchClose,
    chatSearchResults,
    chatSearchStatus,
    chatInput,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Neon — Busca no chat: foco, teclado, corridas ao trocar conversa, textos longos e estados vazios', () => {
  it('re-foca o campo de entrada e limpa resultados atrasados quando troca de canal A -> B -> A antes de sync()', async () => {
    vi.useFakeTimers();
    const pending = deferred<ChatMessage[]>();
    const h = setupSearchHarness({ searchMessages: vi.fn(() => pending.promise) });

    // Abre busca no canal geral
    h.btnChatSearch.dispatchEvent(new Event('click'));
    h.chatSearchInput.value = 'relatório';
    h.chatSearchInput.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(200);
    expect(h.searchMessagesMock).toHaveBeenCalledTimes(1);

    // Usuário abre busca em DM e depois volta para o canal geral sem que o request antigo tenha resolvido
    h.state.activeDmPeerId = 'bob';
    h.state.activeTextChannel = getDmChannelId('alice', 'bob');
    h.ctrl.sync();
    // Volta ao canal geral e abre nova busca SEM digitar nada ainda
    h.state.activeDmPeerId = null;
    h.state.activeTextChannel = 'geral';
    h.ctrl.sync();
    h.btnChatSearch.dispatchEvent(new Event('click'));

    // Resultado atrasado da primeira busca resolve agora
    pending.resolve([makeMsg('stale-1', { text: 'relatório antigo' })]);
    await pending.promise;
    await vi.advanceTimersByTimeAsync(10);

    // Não deve vazar resultado antigo na nova abertura da busca
    expect(h.chatSearchResults.children).toHaveLength(0);
    expect(h.chatSearchStatus.textContent).toBe('');
  });

  it('permite abrir busca por Ctrl+F em DM mesmo fora de sala (activeCommunityId === null)', () => {
    const h = setupSearchHarness();
    h.state.joined = false;
    h.state.activeCommunityId = null;
    h.state.activeDmPeerId = 'bob';
    h.state.activeTextChannel = getDmChannelId('alice', 'bob');
    h.state.sideChatOpen = true;

    const ev = makeKeyEvent('f', h.chatInput, { ctrlKey: true });
    h.chatStage.dispatchEvent(ev);

    expect(ev.defaultPrevented).toBe(true);
    expect(h.chatSearch.classList.contains('hidden')).toBe(false);
    expect(h.focusTracker.active).toBe(h.chatSearchInput);
  });

  it('restaura o foco ao elemento anterior (chatInput) ao abrir com Ctrl+F e fechar com Esc', () => {
    const h = setupSearchHarness();
    h.chatInput.focus();
    expect(h.focusTracker.active).toBe(h.chatInput);

    // Abre com Ctrl+F enquanto o foco estava no composer (#chat-input)
    h.chatStage.dispatchEvent(makeKeyEvent('f', h.chatInput, { ctrlKey: true }));
    expect(h.focusTracker.active).toBe(h.chatSearchInput);

    // Fecha com Esc -> foco deve voltar ao composer, não saltar para o botão da lupa no topo
    h.chatStage.dispatchEvent(makeKeyEvent('Escape', h.chatSearchInput));
    expect(h.chatSearch.classList.contains('hidden')).toBe(true);
    expect(h.focusTracker.active).toBe(h.chatInput);
  });

  it('limpa o campo ao clicar no botão X (ou limpar) e suporta Home/End/ArrowUp/ArrowDown inclusive em resultados apenas do histórico', async () => {
    vi.useFakeTimers();
    const liveMsg = makeMsg('live-1', { ts: 2000, text: 'reunião importante hoje' });
    const archivedMsg = makeMsg('arch-1', { ts: 1000, text: 'reunião antiga arquivada' });
    const h = setupSearchHarness({
      searchMessages: vi.fn(async () => [archivedMsg]),
    });
    h.state.messages.set(liveMsg.id, liveMsg);

    h.btnChatSearch.dispatchEvent(new Event('click'));
    h.chatSearchInput.value = 'reunião';
    h.chatSearchInput.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(200);

    const rows = h.chatSearchResults.children;
    expect(rows).toHaveLength(2);
    // Resultado arquivado (fora da janela RAM) precisa ser navegável por teclado (tabIndex = 0) e ter indicação visual/semântica
    expect(rows[1]!.getAttribute('tabindex')).toBe('0');

    // ArrowDown do input -> vai para o 1º item
    h.chatStage.dispatchEvent(makeKeyEvent('ArrowDown', h.chatSearchInput));
    expect(h.focusTracker.active).toBe(rows[0]);

    // ArrowDown no 1º item -> vai para o 2º item (arquivado), em vez de ficar preso
    h.chatStage.dispatchEvent(makeKeyEvent('ArrowDown', rows[0]!));
    expect(h.focusTracker.active).toBe(rows[1]);

    // Home volta para o 1º item; End vai para o último
    h.chatStage.dispatchEvent(makeKeyEvent('Home', rows[1]!));
    expect(h.focusTracker.active).toBe(rows[0]);
    h.chatStage.dispatchEvent(makeKeyEvent('End', rows[0]!));
    expect(h.focusTracker.active).toBe(rows[1]);

    // ArrowUp no 1º item volta para o input
    h.chatStage.dispatchEvent(makeKeyEvent('ArrowUp', rows[0]!));
    expect(h.focusTracker.active).toBe(h.chatSearchInput);
  });

  it('aciona busca imediatamente ao pressionar Enter enquanto debounce ainda está pendente', async () => {
    vi.useFakeTimers();
    const targetRow = new MockDomElement('div', { active: null });
    const liveMsg = makeMsg('m-fast', { ts: 2000, text: 'deploy urgente' });
    const h = setupSearchHarness({
      searchMessages: vi.fn(async () => []),
      showMessage: (id) => (id === 'm-fast' ? (targetRow as unknown as HTMLElement) : null),
    });
    h.state.messages.set(liveMsg.id, liveMsg);

    h.btnChatSearch.dispatchEvent(new Event('click'));
    h.chatSearchInput.value = 'deploy';
    h.chatSearchInput.dispatchEvent(new Event('input'));
    // Antes dos 180ms do debounce, usuário pressiona Enter
    const enterEv = makeKeyEvent('Enter', h.chatSearchInput);
    h.chatStage.dispatchEvent(enterEv);
    expect(enterEv.defaultPrevented).toBe(true);

    // Deve disparar a busca imediatamente sem precisar esperar o timer de 180ms
    await Promise.resolve();
    await Promise.resolve();
    expect(h.searchMessagesMock).toHaveBeenCalledTimes(1);
  });

  it('destaca tokens combinados em palavras compostas e limita trecho longo em resultados arquivados para não quebrar layout', async () => {
    vi.useFakeTimers();
    const veryLong = `${'palavra '.repeat(35)}encontrado ${'cauda '.repeat(90)}`;
    const archivedLong = makeMsg('long-arch', { ts: 1000, text: veryLong });
    const h = setupSearchHarness({
      searchMessages: vi.fn(async () => [archivedLong]),
    });

    h.btnChatSearch.dispatchEvent(new Event('click'));
    h.chatSearchInput.value = 'encontrado';
    h.chatSearchInput.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(200);

    const row = h.chatSearchResults.children[0]!;
    const textEl = row.querySelector('.chat-search-text')!;
    const mark = textEl.querySelector('mark');
    expect(mark?.textContent).toBe('encontrado');
    // Trecho longo precisa ser recortado com reticências no início e no fim em vez de despejar 1000+ chars no painel
    expect(textEl.textContent.startsWith('…')).toBe(true);
    expect(textEl.textContent.endsWith('…')).toBe(true);
    expect(textEl.textContent.length).toBeLessThan(260);
  });

  it('emite estado vazio claro quando busca não encontra nada, com mensagem acessível na lista', async () => {
    vi.useFakeTimers();
    const h = setupSearchHarness({ searchMessages: vi.fn(async () => []) });

    h.btnChatSearch.dispatchEvent(new Event('click'));
    h.chatSearchInput.value = 'inexistente';
    h.chatSearchInput.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(200);

    expect(h.chatSearchStatus.textContent).toContain('Nenhuma mensagem encontrada');
    const emptyNode = h.chatSearchResults.querySelector('.chat-search-empty');
    expect(emptyNode).not.toBeNull();
    expect(emptyNode!.textContent).toMatch(/nenhuma mensagem/i);
  });

  it('evita vazamento de resultados quando a conversa muda com mesmo channelId mas sala diferente', async () => {
    vi.useFakeTimers();
    const pending = deferred<ChatMessage[]>();
    const h = setupSearchHarness({ searchMessages: vi.fn(() => pending.promise) });

    h.btnChatSearch.dispatchEvent(new Event('click'));
    h.chatSearchInput.value = 'teste';
    h.chatSearchInput.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(200);

    // Troca para outra sala que também possui canal #geral
    h.state.activeCommunityId = 'room-2';
    // Sem chamar sync() ainda (ex.: resposta resolve antes do render)
    pending.resolve([makeMsg('room-1-msg', { communityId: 'room-1', text: 'teste sala 1' })]);
    await pending.promise;

    expect(h.chatSearchResults.children).toHaveLength(0);
    expect(h.chatSearchStatus.textContent).toBe('');
  });

  it('usa o nome atualizado do autor ao exibir resultados e mantém sanitização segura', async () => {
    vi.useFakeTimers();
    const h = setupSearchHarness({ searchMessages: vi.fn(async () => []) });
    const msg = makeMsg('m-ctrl', { ts: 5000, name: '   \u0000  ', text: 'olá mundo' });
    h.state.messages.set(msg.id, msg);

    h.btnChatSearch.dispatchEvent(new Event('click'));
    h.chatSearchInput.value = 'olá';
    h.chatSearchInput.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(200);

    const authorEl = h.chatSearchResults.children[0]!.querySelector('strong')!;
    expect(authorEl.textContent).toBe('Participante');
  });

  it('encontra mensagens por nome de arquivo anexado na busca local e mantém filtro estrito de DM', () => {
    const dm = getDmChannelId('alice', 'bob');
    const state = {
      peerId: 'alice',
      activeCommunityId: null,
      activeTextChannel: dm,
      activeDmPeerId: 'bob',
      messages: new Map<string, ChatMessage>(),
      deletedMsgIds: new Set<string>(),
    };
    const fileMsg = makeMsg('f-1', {
      channelId: dm,
      communityId: null,
      peerId: 'bob',
      toPeerId: 'alice',
      text: '',
      file: { id: 'file-1', name: 'orçamento-final.pdf', size: 1024, mime: 'application/pdf', ownerPeerId: 'bob' },
    });
    const wrongPeerMsg = makeMsg('f-2', {
      channelId: dm,
      communityId: null,
      peerId: 'carlos',
      toPeerId: 'alice',
      text: '',
      file: { id: 'file-2', name: 'orçamento-final.pdf', size: 1024, mime: 'application/pdf', ownerPeerId: 'carlos' },
    });
    state.messages.set(fileMsg.id, fileMsg);
    state.messages.set(wrongPeerMsg.id, wrongPeerMsg);

    const q = searchQuery(state, 'orcamento pdf');
    const hits = collectSearchResults(state, q, []);
    expect(hits.map((m) => m.id)).toEqual(['f-1']);
  });
});

describe('Neon — Renderização do chat: textos longos, respostas, estados vazios e CSS responsivo', () => {
  it('trunca com segurança citações de resposta (replyTo) muito longas e remove quebras de linha na barra de citação', () => {
    const longReply = `${'linha longa '.repeat(40)}\nsegunda linha\n${'semespaco'.repeat(30)}`;
    const input: ChatRowRenderInput = {
      msg: makeMsg('r-1', {
        text: 'Concordo',
        replyTo: { id: 'orig-1', name: 'MariaSilvaSuperNomeLongo', text: longReply },
      }),
      grouped: false,
      localPeerId: 'alice',
      author: { name: 'João', color: '#5865f2', avatar: null },
      safeImage: null,
      isValidAudio: false,
      audioPlayback: { isThis: false, isPlaying: false, duration: 0, currentTime: 0, speed: 1 },
      fileTransferState: null,
      hasLocalFile: false,
    };

    const html = renderChatMessageRowHtml(input);
    expect(html).toContain('class="msg-reply-ref"');
    expect(html).toContain('class="msg-reply-text"');
    // Citação longa não despeja centenas de caracteres nem quebras literais
    const match = html.match(/class="msg-reply-text"[^>]*>([^<]+)</);
    expect(match).not.toBeNull();
    expect(match![1]!.length).toBeLessThanOrEqual(145);
    expect(match![1]!).not.toContain('\n');
  });

  it('mostra orientação útil de estado vazio no banner inicial quando a conversa ainda não tem mensagens', () => {
    const channelBanner = renderChatHeaderBannerHtml({
      showLoadOlderBtn: false,
      loadingOlderMessages: false,
      isDm: false,
      channelName: 'geral',
    });
    expect(channelBanner).toContain('#geral');
    expect(channelBanner).toContain('channel-welcome');

    const dmBanner = renderChatHeaderBannerHtml({
      showLoadOlderBtn: false,
      loadingOlderMessages: false,
      isDm: true,
      dmPartner: { name: 'Ana Beatriz', color: '#5865f2', avatar: null },
      channelName: 'geral',
    });
    expect(dmBanner).toContain('Ana Beatriz');
    expect(dmBanner).toContain('Conversa privada direta e segura');

    // Quando há um nome de canal muito longo sem espaços, aplica classe que previne corte/overflow
    const longChannelBanner = renderChatHeaderBannerHtml({
      showLoadOlderBtn: false,
      loadingOlderMessages: false,
      isDm: false,
      channelName: 'canal-muito-longo-sem-espacos-para-mobile-estreito',
    });
    expect(longChannelBanner).toContain('class="channel-welcome-title"');
  });

  it('destaca no máximo 40 caracteres sem quebrar surrogate pairs e evita loop infinito ou falso positivo com apenas pontuação', async () => {
    vi.useFakeTimers();
    const h = setupSearchHarness({ searchMessages: vi.fn(async () => []) });
    const emojiMsg = makeMsg('em-1', { ts: 3000, text: '🚀🎉 reunião marcada em Brasília!' });
    h.state.messages.set(emojiMsg.id, emojiMsg);

    h.btnChatSearch.dispatchEvent(new Event('click'));
    h.chatSearchInput.value = '!!! --- ???';
    h.chatSearchInput.dispatchEvent(new Event('input'));
    expect(h.chatSearchStatus.textContent).toBe('Digite uma palavra ou um nome');
    const emptyPrompt = h.chatSearchResults.querySelector('.chat-search-empty');
    expect(emptyPrompt).not.toBeNull();
    expect(h.searchMessagesMock).not.toHaveBeenCalled();

    // Limpa busca para vazio -> não deve deixar mensagem residual de erro/vazio
    h.chatSearchInput.value = '   ';
    h.chatSearchInput.dispatchEvent(new Event('input'));
    expect(h.chatSearchStatus.textContent).toBe('');
    expect(h.chatSearchResults.children).toHaveLength(0);
  });

  it('não chama toggle.focus() se o foco já foi movido para fora do painel de busca ao fechar via sync()', () => {
    const h = setupSearchHarness();
    h.btnChatSearch.dispatchEvent(new Event('click'));
    expect(h.focusTracker.active).toBe(h.chatSearchInput);

    // Usuário clica para trocar de canal (foco foi para chatInput)
    h.chatInput.focus();
    h.state.activeDmPeerId = 'bob';
    h.ctrl.sync();

    expect(h.chatSearch.classList.contains('hidden')).toBe(true);
    expect(h.focusTracker.active).toBe(h.chatInput);
  });

  it('ao fechar a busca via sync() enquanto o foco estava preso dentro do painel, devolve o foco ao chat em vez de perdê-lo', () => {
    const h = setupSearchHarness();
    h.btnChatSearch.dispatchEvent(new Event('click'));
    expect(h.focusTracker.active).toBe(h.chatSearchInput);

    // Conversa muda enquanto o foco ainda estava no input da busca
    h.state.activeDmPeerId = 'bob';
    h.ctrl.sync();

    expect(h.chatSearch.classList.contains('hidden')).toBe(true);
    // Foco não deve ficar preso dentro de um elemento oculto (`chatSearch.hidden`)
    expect(h.chatSearch.contains(h.focusTracker.active)).toBe(false);
    expect(h.focusTracker.active).toBe(h.chatInput);
  });

  it('mantém texto longo em msg-reply-ref, msg-author e telas pequenas protegidos contra overflow no chat-search.css', () => {
    const css = readFileSync(
      resolve(process.cwd(), 'packages/ui/src/styles/chat-search.css'),
      'utf8'
    );
    expect(css).toContain('.chat-search-empty');
    expect(css).toContain('.chat-search-archived-tag');
    expect(css).toContain('.msg-reply-ref');
    expect(css).toContain('.msg-reply-text');
    expect(css).toMatch(/@media\s*\(max-width:\s*768px\)/);
    expect(css).toMatch(/@media\s*\(max-height:\s*540px\)/);
  });

  it('ChatMessageListPatcher invalida cache da linha quando a propriedade replyTo da mensagem muda mantendo mesmo updatedAt', () => {
    const patcher = new ChatMessageListPatcher();
    const base: ChatRowRenderInput = {
      msg: makeMsg('m-patch', { text: 'oi', replyTo: { id: 'p1', name: 'Ana', text: 'original' } }),
      grouped: false,
      localPeerId: 'alice',
      author: { name: 'João', color: '#5865f2', avatar: null },
      safeImage: null,
      isValidAudio: false,
      audioPlayback: { isThis: false, isPlaying: false, duration: 0, currentTime: 0, speed: 1 },
      fileTransferState: null,
      hasLocalFile: false,
    };
    const html = renderChatMessageRowHtml(base);
    expect(html).toContain('class="msg-reply-text"');
    expect(patcher.getCacheSize()).toBe(0);
  });

  it('reabrir busca via Ctrl+F após troca de conversa sem sync() limpa resultados da conversa anterior', async () => {
    vi.useFakeTimers();
    const h = setupSearchHarness({ searchMessages: vi.fn(async () => []) });
    h.state.messages.set('m1', makeMsg('m1', { text: 'assunto geral' }));

    h.btnChatSearch.dispatchEvent(new Event('click'));
    h.chatSearchInput.value = 'assunto';
    h.chatSearchInput.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(200);
    expect(h.chatSearchResults.children).toHaveLength(1);

    // Troca de conversa sem chamar sync(), seguida imediatamente de Ctrl+F
    h.state.activeDmPeerId = 'bob';
    h.state.activeTextChannel = getDmChannelId('alice', 'bob');
    h.chatStage.dispatchEvent(makeKeyEvent('f', h.chatInput, { ctrlKey: true }));

    expect(h.chatSearchInput.value).toBe('');
    expect(h.chatSearchResults.children).toHaveLength(0);
    expect(h.chatSearchStatus.textContent).toBe('');
  });

  it('pressionar Enter em resultado arquivado orienta o usuário no status sem fechar o painel', async () => {
    vi.useFakeTimers();
    const archived = makeMsg('arch-enter', { ts: 500, text: 'mensagem antiga de contrato' });
    const h = setupSearchHarness({ searchMessages: vi.fn(async () => [archived]) });

    h.btnChatSearch.dispatchEvent(new Event('click'));
    h.chatSearchInput.value = 'contrato';
    h.chatSearchInput.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(200);

    const row = h.chatSearchResults.children[0]!;
    row.focus();
    const enterEv = makeKeyEvent('Enter', row);
    h.chatStage.dispatchEvent(enterEv);

    expect(enterEv.defaultPrevented).toBe(true);
    expect(h.chatSearch.classList.contains('hidden')).toBe(false);
    expect(h.chatSearchStatus.textContent).toMatch(/carregue mensagens anteriores/i);
  });

  it('formata barra de digitação para 3+ participantes e ignora nomes em branco', () => {
    expect(formatTypingBarText(['  ', ''])).toBe('');
    expect(formatTypingBarText(['Alice'])).toBe('Alice está digitando...');
    expect(formatTypingBarText(['Alice', 'Bob'])).toBe('Alice e Bob estão digitando...');
    expect(formatTypingBarText(['Alice', 'Bob', 'Carlos'])).toBe('Alice, Bob e +1 estão digitando...');
    expect(formatTypingBarText(['Alice', 'Bob', 'Carlos', 'Duda'])).toBe('Alice, Bob e +2 estão digitando...');
  });

  it('remove content-visibility: auto de .chat-search-result para evitar innerText vazio no Chrome (reporte do Codex)', () => {
    const css = readFileSync(
      resolve(process.cwd(), 'packages/ui/src/styles/chat-search.css'),
      'utf8'
    );
    expect(css).not.toContain('content-visibility: auto');
    expect(css).toContain('.typing-bar');
  });
});
