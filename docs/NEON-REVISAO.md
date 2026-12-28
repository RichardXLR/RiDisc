# Revisão Neon — Experiência do Chat (Web e Desktop)

Frente: `packages/ui/src/controllers/chat-search-controller.ts`, `packages/ui/src/controllers/chat-renderers.ts`, `packages/ui/src/styles/chat-search.css` e `tests/neon-chat-ux.test.ts`.

## Conferência com Codex e Grok (sem conflitos)

- **`docs/CODEX-REVISAO.md` conferido**:
  - Atendido o aviso específico do Codex sobre `content-visibility: auto` em `.chat-search-result` (que fazia `innerText` vir vazio no Chrome logo após o primeiro resultado ficar visível). A propriedade foi removida de `.chat-search-result` (mantendo `contain: layout style`, já que a lista tem teto de `RESULT_LIMIT = 50` itens) e o smoke E2E real no Chrome (`node tests/browser/smoke.mjs`) passou 100%.
  - Confirmado que `chat-search-controller.ts` valida tanto `request !== revision` quanto `!current()` após cada `await bridge.searchMessages`, fechando a busca se a conversa mudou antes de `sync()`.
  - Mantida compatibilidade total com os testes existentes em `tests/chat-search-and-session.test.ts` (incluindo DOM simulado leve sem `HTMLElement` global nem `.contains()`).
- **`docs/GROK-REVISAO.md` conferido**:
  - Nenhum arquivo em comum com a frente do Grok (`file-transfer.ts`, `chat-files-controller.ts`, `tests/grok-*.test.ts`). Zero conflitos.
- **Guardrail `packages/ui/src/styles.css`**: intacto (SHA-256 `9121B7CDA02C6D09C730C19F95718134B820D89C97BECA0FE0ABA76CFABDFBAB`).

---

## Bugs reproduzidos (falharam em `tests/neon-chat-ux.test.ts` antes da correção e passaram depois)

1. **`content-visibility: auto` em `.chat-search-result` gerava `innerText` vazio no Chrome (aviso do Codex)**
   - *Sintoma*: no Chrome/WebView2, a primeira linha recém-inserida no painel de busca ficava visível, porém ainda sem layout calculado de subárvore, retornando `innerText === ''`.
   - *Correção*: removido `content-visibility: auto` e `contain-intrinsic-size` de `.chat-search-result` em `packages/ui/src/styles/chat-search.css`.

2. **Busca bloqueada em DM quando `activeCommunityId === null` ou `joined === false`**
   - *Sintoma*: `open()` e `current()` exigiam `state.joined && activeCommunityId`, bloqueando `Ctrl+F` e o botão de busca em conversas privadas abertas sem sala ativa.
   - *Correção*: criada a guarda `canSearchInState()` em `chat-search-controller.ts` (em DM exige `state.sideChatOpen && Boolean(state.peerId)`; em canal exige `state.sideChatOpen && state.joined && Boolean(state.activeCommunityId)`).

3. **Foco perdido ou saltando para a lupa ao abrir com `Ctrl+F` e fechar com `Esc` ou trocar conversa**
   - *Sintoma*:
     - Ao abrir com `Ctrl+F` a partir do compositor (`#chat-input`) e pressionar `Esc`, `close(true)` sempre forçava foco no botão `#btn-chat-search` (lupa) em vez de devolver o foco ao `#chat-input`.
     - Quando a conversa trocava via `sync()` com o foco ainda dentro do painel de busca, o painel recebia `.hidden` deixando o foco preso em um elemento oculto.
   - *Correção*: `open()` memoriza o elemento focável anterior dentro de `#chat-stage` (`returnFocusTo`) e `close(true)` o restaura com fallback para `toggle`. Quando `close(false)` fecha por troca de conversa enquanto `document.activeElement` estava dentro do painel de busca, devolve o foco ao `#chat-input` (sem roubar foco caso o usuário já tenha focado fora).

4. **Resultados atrasados e estado stale ao trocar conversa sem `sync()` prévio**
   - *Sintoma*:
     - Se a conversa mudasse (ex.: outra sala com o mesmo `channelId = 'geral'`) antes de `sync()` rodar, a resposta atrasada deixava `"Buscando…"` preso no `#chat-search-status` e o painel aberto com escopo vencido.
     - Se o usuário trocasse de conversa e pressionasse `Ctrl+F` antes de `sync()`, `open()` reutilizava `input.value` e resultados da conversa anterior.
   - *Correção*: ao detectar `!current()` em `open()`, `queueSearch()` ou na volta de `executeSearch()`, a busca é limpa/fechada imediatamente e nunca grava resultados nem mantém `"Buscando…"` da conversa antiga.

5. **Navegação por teclado incompleta na busca (`Enter` durante debounce, `Home`/`End`, itens arquivados inacessíveis)**
   - *Sintoma*:
     - Pressionar `Enter` em `#chat-search-input` antes dos 180 ms do debounce não fazia nada (porque ainda não havia `<button>` na lista).
     - Resultados vindos apenas do histórico armazenado (fora da janela em RAM) eram `<div>` sem `tabindex`, invisíveis para `ArrowDown`/`ArrowUp` e sem explicação ao usuário.
     - Teclas `Home` e `End` não funcionavam na lista de resultados.
   - *Correção*:
     - `Enter` durante o debounce cancela a espera e executa a busca imediatamente (`immediate: true, jumpToFirst: true`).
     - Resultados do histórico anterior recebem `tabindex="0"`, `role="note"`, selo discreto (`Histórico anterior · carregue mensagens acima para abrir no chat`) e feedback no status ao pressionar `Enter`/`Espaço` sem fechar o painel.
     - `ArrowUp`, `ArrowDown`, `Home` e `End` navegam por todos os itens `[data-result-id]` (retornando ao input no `ArrowUp` do primeiro item).

6. **Textos longos em resultados arquivados, nomes de autor sem sanitização e busca por anexo local**
   - *Sintoma*:
     - `appendMatches(..., excerpt = canJump)` só recortava trechos quando a mensagem estava em RAM; mensagens arquivadas de 2.000–4.000 caracteres despejavam o texto inteiro no painel de busca.
     - Nomes com caracteres de controle/espaços apareciam crus em `<strong>` nos resultados.
     - Mensagens com apenas arquivo anexado (sem `text`) não eram encontradas na busca local em RAM pelo nome do arquivo.
   - *Correção*:
     - Recorte seguro (surrogate-safe) com orçamento de caracteres (`EXCERPT_MAX_CHARS = 220`, reticências no início e no fim) aplicado a todos os resultados + `line-clamp` em `.chat-search-text`.
     - Autor dos resultados sanitizado com `sanitizeSafeName(msg.name, 'Participante')`.
     - `collectSearchResults` inclui `msg.file.name` na correspondência de mensagens em memória, preservando isolamento estrito de sala/canal/DM.

7. **Estado vazio da busca sem corpo visual claro**
   - *Sintoma*: quando 0 resultados eram encontrados (ou quando o usuário digitava só pontuação como `---`), apenas `#chat-search-status` mudava enquanto `#chat-search-results` ficava totalmente vazio.
   - *Correção*: renderização de `.chat-search-empty` com mensagem clara em português tanto para ausência de resultados quanto para consulta sem letras/números; ao apagar o termo, limpa totalmente status e lista.

8. **Textos longos no chat (`replyTo`, títulos de canal/DM, barra de digitação e telas pequenas)**
   - *Sintoma*:
     - `msg.replyTo.text` em `chat-renderers.ts` era inserido inteiro sem truncamento nem normalização de quebras de linha, e sem `min-width: 0` / `text-overflow: ellipsis`, estourando a linha em sidechats estreitos e celulares (`360–390 px`).
     - `getCachedMsgCoreSig` em `chat-renderers.ts` não verificava `hit.replyToRef === msg.replyTo`, podendo manter cache antigo caso `replyTo` fosse alterado mantendo o mesmo `updatedAt`.
     - `formatTypingBarText` ignorava o 3º+ participante e aceitava nomes vazios/só espaços (gerando `"   e  estão digitando..."`).
     - Em janelas desktop muito baixas (`<= 540 px`, ex.: janela compacta ou teclado virtual mobile), o painel de busca podia sufocar a lista de mensagens ou ter alvo de toque reduzido.
   - *Correção*:
     - `chat-renderers.ts`: truncamento surrogate-safe de `replyTo.text` (máx. 140 chars, espaços/quebras normalizados), sanitização de `replyTo.name`, classes `.msg-reply-arrow` / `.msg-reply-author` / `.msg-reply-text`, classe `.channel-welcome-title`, validação de `replyToRef` no `WeakMap` de assinatura e `formatTypingBarText` filtrando nomes vazios e exibindo `A, B e +N estão digitando...`.
     - `chat-search.css`: proteção contra overflow em `.channel-welcome-title`, `.msg-head`, `.msg-author`, `.msg-time`, `.msg-reply-ref`, `.msg-reply-author`, `.msg-reply-text`, `.msg-body .msg-link`, `.msg-body .msg-code`, `.reply-banner > span`, `.typing-bar`, `.sidechat-header`, mais breakpoints responsivos `@media (max-width: 768px)` e `@media (max-height: 540px)`.

---

## Arquivos alterados

- `packages/ui/src/controllers/chat-search-controller.ts`
- `packages/ui/src/controllers/chat-renderers.ts`
- `packages/ui/src/styles/chat-search.css`
- `tests/neon-chat-ux.test.ts` (novo — 21 testes de comportamento)
- `docs/NEON-REVISAO.md` (este registro)

---

## Testes executados

1. Antes das correções:
   - `npx vitest run tests/neon-chat-ux.test.ts` → **15 falhas** na 1ª bateria + **4 falhas** na 2ª bateria (reproduzindo todos os cenários antes das alterações).
2. Depois das correções:
   - `npm run typecheck` → **OK (0 erros)**
   - `npx vitest run tests/neon-chat-ux.test.ts tests/chat-search-and-session.test.ts tests/history-search.test.ts tests/architecture-and-p1-regressions.test.ts tests/perf-marathon-r2-regressions.test.ts tests/ui-surface.test.ts tests/audit-no-tauri.test.ts` → **7 arquivos, 85/85 testes passando**
   - `npm run build:web` → **OK**
   - `node tests/browser/smoke.mjs` → **7/7 verificações E2E em Chrome headless (desktop 1360×826 e mobile 390×844) passando, 0 erros**
   - `npx vitest run tests/audit-no-tauri.test.ts` (pós-build) → **8/8 passando**

---

## Pendências fora da minha área (para o Codex)

Não alterei `app-controller.ts`, `packages/protocol`, `packages/platform` nem `crates/core`. Pontos exatos para o Codex avaliar se desejar integrar:

1. **Pular para resultados arquivados (fora da janela em RAM) — `packages/ui/src/app-controller.ts` linhas 420–426**
   - *Comportamento atual*: o callback `showMessage(id)` só procura `id` em `getSortedMessages(...)` (mensagens já em `state.messages`). Mensagens mais antigas devolvidas por `bridge.searchMessages()` aparecem corretamente na busca como "Histórico anterior", mas não conseguem ser carregadas sob demanda ao clicar.
   - *Reprodução*: gerar > `MAX_MESSAGES_IN_RAM` mensagens ou reabrir uma sala com histórico antigo paginado, buscar um termo que só existe em mensagem anterior à janela carregada e tentar abrir o resultado.
   - *Sugestão*: se `showMessage` aceitar carregamento assíncrono (ou buscar a página ao redor do `ts` do resultado via `bridge.listMessages`) e o controlador mantiver a janela atualizada, poderemos tornar os itens arquivados clicáveis também.

2. **Atalho `Ctrl+F` quando o foco está fora de `#chat-stage` — `packages/ui/src/app-controller.ts` linhas 2973–3060 (`onGlobalKeydown`)**
   - *Comportamento atual*: o listener `keydown` da busca está em `els.chatStage` (o que evita sequestrar `Ctrl+F` quando o chat lateral está fechado ou um modal está aberto). Porém, se o usuário estiver com o chat aberto e o foco no palco de voz ou na lista de membros, `Ctrl+F` abre a busca nativa do navegador/WebView2 em vez da busca do chat.
   - *Reprodução*: entrar em uma sala com o chat aberto, clicar em um card de voz, pressionar `Ctrl+F`.
   - *Sugestão*: opcionalmente encaminhar `Ctrl+F` / `Cmd+F` em `onGlobalKeydown` para abrir a busca do chat quando `state.sideChatOpen` estiver ativo e nenhum modal/lightbox estiver aberto.

3. **Indexação do nome de arquivo anexado na busca persistida (Web e Desktop)**
   - *Pontos exatos*: `packages/protocol/src/message-search.ts` (`matchesMessageSearch` / `buildIndexedTerms`) e `crates/core/src/storage.rs` (`messages_fts` / `search_messages`).
   - *Comportamento atual*: na busca em RAM (`chat-search-controller.ts`), agora já é possível encontrar mensagens sem texto pelo `msg.file.name`. Porém, no IndexedDB (`WebPlatformBridge.searchMessages`) e no SQLite FTS5 (`storage.rs`), apenas `name` e `text` são indexados; após recarregar a página ou sair da janela em RAM, a busca pelo nome do arquivo só acha se o arquivo também estiver citado no texto.
   - *Reprodução*: enviar um PDF sem digitar texto no compositor, buscar pelo nome do PDF depois que a mensagem só estiver em disco/IndexedDB.
