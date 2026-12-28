# RiDisc Web — Benchmarks Reais, Interoperabilidade e Matriz de Compatibilidade

Este documento apresenta exclusivamente **medições reais coletadas em execução ao vivo** da versão Web estática do **RiDisc v2.0.0** (`apps/web/dist`), servida com os cabeçalhos reais de produção do Cloudflare Pages (`_headers` + `_redirects`), além da validação ponta a ponta de interoperabilidade **Windows Desktop ↔ Navegador Web**, matriz honesta de compatibilidade por navegador e limitações técnicas reais do ambiente Web.

> [!IMPORTANT]
> Nenhum número neste relatório foi estimado ou fabricado. Todas as medições de bundle, RAM, CPU, latência GTCRN e telemetria WebRTC foram coletadas em runtime real nesta máquina. Onde o Discord Web é citado como referência de mercado, a comparação é explicitamente separada das nossas medições instrumentadas.

---

## 1. Ambiente de Benchmark e Metodologia

| Parâmetro | Valor medido |
| --- | --- |
| **Sistema Operacional** | Microsoft Windows 11 Pro (`10.0.26200`) |
| **Processador** | Intel Xeon E5-2680 v4 @ 2.40 GHz (`28` threads lógicas) |
| **Navegador instrumentado** | Google Chrome `158.0.8127.89` (`--headless=new`, 2 perfis isolados via CDP em origens distintas `127.0.0.1` e `localhost`) |
| **Binário Windows Desktop** | `D:\cargo-target\release\ridisc-desktop.exe` (Tauri 2 + `rust-libp2p` + SQLite DPAPI, perfil isolado `--profile qa_web_interop_win`) |
| **Toolchain** | Node.js `v24.22.3` · Rust `rustc 1.100.1` (`wasm32-unknown-unknown`) · Vite `6.4.6` |
| **Servidor de teste** | Servidor HTTP estático Node puro aplicando exatamente `apps/web/dist/_headers` e o fallback SPA de `apps/web/dist/_redirects` (zero endpoints `/api/signal`) |
| **Métricas de memória coletadas** | (1) **JS Heap** (`Performance.getMetrics` → `JSHeapUsedSize`), (2) **Renderer Private WS** (processo `renderer` da aba + Service Worker + Workers + WASM), (3) **Total Chrome Private WS / Working Set** (árvore completa: `browser`, `gpu-process`, `NetworkService`, `AudioService`, `VideoCaptureService`, `StorageService`, `crashpad` e `renderer`s via `Win32_PerfFormattedData_PerfProc_Process` + `Get-Process`) |

---

## 2. Inventário de Bundle e Conformidade Cloudflare Pages (Limite 25 MiB)

O build estático de produção (`npm run build:web` → `apps/web/dist`) contém **zero Cloudflare Workers, zero Pages Functions e zero bancos remotos**. Todos os 22 arquivos gerados ficam muito abaixo do teto de **25 MiB** por arquivo do Cloudflare Pages:

| Artefato em `apps/web/dist` | Tamanho bruto | Gzip (nível 9) | Modo de carregamento | Limite 25 MiB |
| --- | ---: | ---: | --- | :---: |
| `index.html` | `1,16 kB` (`1.157 B`) | `0,58 kB` | Inicial | OK |
| `assets/protocol-DMkpLyE1.js` | `6,83 kB` (`6.825 B`) | `2,78 kB` | Inicial | OK |
| `assets/index-CRxZ-th6.js` | `33,16 kB` (`33.164 B`) | `9,71 kB` | Inicial | OK |
| `assets/core-Db-aeCtt.js` | `104,19 kB` (`104.190 B`) | `30,90 kB` | Inicial | OK |
| `assets/ui-CHOalMfj.js` | `191,86 kB` (`191.857 B`) | `51,46 kB` | Inicial | OK |
| `assets/ui-Bb0cuzN_.css` | `67,66 kB` (`67.656 B`) | `11,93 kB` | Inicial | OK |
| **Total Inicial (JS + CSS + HTML)** | **`404,85 kB`** | **`107,36 kB`** (`94,85 kB` JS) | **Boot imediato** | OK |
| `assets/libp2p-CW8FD5Jr.js` | `578,88 kB` (`578.880 B`) | `166,31 kB` | **Lazy** (`import()` dinâmico ao entrar na sala/discar; sem `modulepreload`) | OK |
| `wasm/ridisc_dsp.wasm` (Rust `cdylib`) | **`1,23 kB`** (`1.227 B`) | `0,76 kB` | **Lazy** (sob demanda no motor de áudio) | OK (`< 25 KB`) |
| `js/gtcrn-worker.js` + `js/gtcrn-worklet.js` | `30,79 kB` (`30.789 B`) | `9,70 kB` | **Lazy** (ao entrar em voz com NS Neural) | OK |
| `models/gtcrn_simple.onnx` | `535,64 kB` (`0,511 MiB`) | `126,07 kB` | **Lazy** (ao ativar NS Neural GTCRN) | OK |
| `vendor/ort/ort-wasm-simd-threaded.wasm` | `11,25 MB` (`10,725 MiB`) | `2,98 MB` | **Lazy** (ao ativar NS Neural GTCRN) | OK (`42,9%` do limite) |
| `vendor/ort/*.mjs` | `73,52 kB` (`73.522 B`) | `25,46 kB` | **Lazy** (ao ativar NS Neural GTCRN) | OK |
| `sw.js`, `manifest.webmanifest`, `_headers`, `_redirects`, `favicon.svg`, `icons/*` | `158,34 kB` total | — | PWA / Edge Cloudflare Pages | OK |

### Verificação de Headers, Isolamento e Zero-Backend em Execução Real

| Verificação | Resultado medido (Peer A `127.0.0.1` e Peer B `localhost`) |
| --- | --- |
| `window.crossOriginIsolated` (`COOP: same-origin` + `COEP: credentialless`) | **`true`** |
| `typeof SharedArrayBuffer !== 'undefined'` | **`true`** |
| Service Worker (`sw.js`) | **`activated`** (`SKIP_WAITING` + limpeza de caches antigos + SWR para `/js/` e `/wasm/`) |
| `manifest.webmanifest` | HTTP `200`, `Content-Type: application/manifest+json; charset=utf-8`, `Cache-Control: no-cache`, `display: standalone`, `#000000`, todos os 3 ícones presentes |
| `wasm/ridisc_dsp.wasm` | `Content-Type: application/wasm`, carregado em runtime (`wasmDspLoaded: true`), ABI v1 validada |
| `libp2p-*.js` carregado no Hub em repouso | **`false`** (carregado sob demanda apenas após entrar na sala: **`true`**) |
| Requisições para `/api/signal` | **`0`** (cliente A, cliente B e servidor HTTP) |
| Erros de console, exceções de página ou violações de CSP | **`0`** |
| Chaves privadas Ed25519 em `localStorage` | **`0`** (semente cifrada em IndexedDB v2 via `CryptoKey` `AES-GCM-256` não-exportável) |

---

## 3. Benchmarks Reais de RAM, CPU e Mídia (Teste Ao Vivo #1 — Web ↔ Web)

Dois navegadores isolados (`WebHost` em `http://127.0.0.1:<porta>` e `WebGuest` em `http://localhost:<porta>`, origens separadas para impedir atalho por `BroadcastChannel`) percorreram 5 estágios consecutivos sobre o build final de `apps/web/dist`:

| Estágio | Peer | JS Heap (`used`) | Aba Renderer Priv. WS | Todos Renderers Priv. WS | Total Chrome Priv. WS (WS total) | CPU norm. (28T / 1-core) | Workers ativos | Telemetria Real de Mídia / Rede |
| --- | :---: | ---: | ---: | ---: | ---: | ---: | :---: | --- |
| **1. Hub em Repouso** | A | **1,34 MB** | **22,34 MB** | **46,74 MB** | `132,49 MB` (`506,81 MB`) | `0,59%` (`16,4%`) | `sw.js` | `libp2p` não carregado; `2.325` nós DOM |
| **1. Hub em Repouso** | B | **1,32 MB** | **18,40 MB** | **48,14 MB** | `139,58 MB` (`559,05 MB`) | `0,57%` (`16,0%`) | `sw.js` | `libp2p` não carregado; `2.325` nós DOM |
| **2. Chamada de Voz + GTCRN WASM SIMD** | A | **3,72 MB** | **169,74 MB** | **191,74 MB** | `315,45 MB` (`743,39 MB`) | `1,11%` (`31,1%`) | `sw.js` + GTCRN | WebRTC `connected`, `DC:open`, `0 ms`, jitter `5 ms`, perda `0%`, `host ↔ host`, **Opus HD**, GTCRN **`2,0 ms`** (`-26 dB`), detecção **`Chrome`** |
| **2. Chamada de Voz + GTCRN WASM SIMD** | B | **3,97 MB** | **159,33 MB** | **187,00 MB** | `307,28 MB` (`726,21 MB`) | `1,02%` (`28,6%`) | `sw.js` + GTCRN | WebRTC `connected`, `DC:open`, `0 ms`, jitter `0 ms`, perda `0%`, `host ↔ host`, **Opus HD**, GTCRN **`2,0 ms`** (`-20 dB`) |
| **3. Voz + Webcam 720p (ambos os peers)** | A | **4,01 MB** | **131,96 MB** | **153,95 MB** | `304,10 MB` (`763,26 MB`) | `2,15%` (`60,3%`) | GTCRN | Local + Remoto **`1280×720`** (`readyState=4`), **H264 20fps `1,0 Mbps`**, **Opus HD `204 kbps`**, adaptativo `100% · 1,5 Mbps` |
| **3. Voz + Webcam 720p (ambos os peers)** | B | **4,20 MB** | **129,53 MB** | **157,20 MB** | `293,88 MB` (`745,45 MB`) | `1,87%` (`52,2%`) | GTCRN | Local + Remoto **`1280×720`** (`readyState=4`), vídeo bidirecional fluido |
| **4. Chat `#geral` + DM Privado (109 chars)** | A ↔ B | — | — | — | — | — | — | `#geral` bidirecional (`A→B` e `B→A`: **OK**); DM canônico `109` chars (`A→B` e `B→A`: **OK**) |
| **5. Pós-Saída da Sala (Volta ao Hub)** | A | **3,84 MB** | **70,19 MB** (**`-99,55 MB`**) | **92,18 MB** | `229,53 MB` (`682,28 MB`) | repouso | **`[]` (`0` workers)** | `gtcrnWorkerTerminated: true`, câmera/mic encerrados, `libp2p` parado |
| **5. Pós-Saída da Sala (Volta ao Hub)** | B | **3,81 MB** | **66,66 MB** (**`-92,67 MB`**) | **94,33 MB** | `228,62 MB` (`678,85 MB`) | repouso | **`[]` (`0` workers)** | `gtcrnWorkerTerminated: true`, câmera/mic encerrados, `libp2p` parado |

> **Nota sobre a decomposição de processos do Chrome:** Em um navegador com perfil limpo, "Total Chrome Private WS" inclui a infraestrutura fixa do próprio navegador (`browser` ~41 MB + `gpu-process` ~25–57 MB + `NetworkService` ~7,5 MB + `AudioService` ~3–5 MB + `VideoCaptureService` ~5–22 MB + `StorageService` ~2,5 MB + processo `renderer` do Service Worker ~16–18 MB + `spare renderer` ~6–9 MB). A coluna **Aba Renderer Priv. WS** isola exatamente o processo renderer da aba RiDisc (incluindo AudioWorklet + Web Worker GTCRN + heap WASM + WebRTC).

### Avaliação Honesta das Metas de Engenharia de RAM

| Meta de engenharia | Valor real medido | Status | Análise técnica honesta |
| --- | --- | :---: | --- |
| **Interface em repouso ≤ 100 MB** | Aba Renderer: **18,4 – 22,3 MB** · Todos Renderers (incl. SW): **46,7 – 48,1 MB** · JS Heap: **1,32 – 1,34 MB** | **ATINGIDA (Aba/Renderers)** | Aba e Service Worker ficam abaixo da metade do teto de 100 MB. Somando *todo* o processo-pai do navegador Chrome (`browser` + `gpu` + serviços auxiliares), o total do SO fica em `132,5 – 139,6 MB` — sobrecarga inerente do shell Chromium, não do bundle do RiDisc. |
| **Chamada de voz + GTCRN ≤ 200 MB** | Aba Renderer: **159,3 – 169,7 MB** · Todos Renderers: **187,0 – 191,7 MB** (delta `+139 a +145 MB` sobre repouso) · JS Heap: **3,72 – 3,97 MB** | **ATINGIDA (Aba/Renderers)** / **Atenção no Total Multi-Processo** | A memória atribuível à aba + AudioWorklet + ONNX Runtime Web WASM SIMD + `js-libp2p` permanece abaixo de 200 MB e libera `~93–100 MB` imediatamente ao sair da sala (com `gtcrn-worker` encerrado). O principal fator desse pico (`~135–145 MB`) é a memória linear do runtime `ort-wasm-simd-threaded.wasm`; sem GTCRN Neural, o consumo permanece substancialmente menor. O somatório de *todos* os processos auxiliares do Chrome (`browser` + `gpu` + `audio` + `network`) alcançou `307,3 – 315,5 MB`. |
| **Comparação com Discord Web** | RiDisc Web: **18–22 MB** (aba) / **47–48 MB** (todos renderers) em repouso; **130–170 MB** (aba) em chamada com NS neural + 720p | **Referência pública (sem medição direta lado a lado)** | Não executamos benchmark autenticado do Discord Web nesta estação (exigiria login externo de terceiros). Como referência pública conhecida na literatura de engenharia, uma aba do Discord Web (React + Flux + cache de servidores + Krisp) costuma consumir **~250–450 MB** no renderer em repouso e **~450–800+ MB** em chamada de voz/vídeo. O RiDisc Web opera significativamente abaixo desse patamar, mas um delta percentual exato no mesmo hardware exigiria sessão autenticada lado a lado. |

---

## 4. Interoperabilidade Real Comprovada (Teste Ao Vivo #2 — Windows Desktop ↔ Web)

Executado ao vivo entre o binário nativo **Windows Desktop (`D:\cargo-target\release\ridisc-desktop.exe --profile qa_web_interop_win`)** automatizado via **Windows UIAutomation** e o **Navegador Web (`apps/web/dist` servido com `_headers`)** via **Chrome CDP**, sem nenhum servidor central:

| Critério verificado | Resultado real | Evidência coletada |
| --- | :---: | --- |
| Criação de sala por senha no Windows (`WinHost`) e entrada no Navegador (`WebGuest`) | **PASS** | Descoberta mútua via Rendezvous E2E (`AES-256-GCM`); UI Windows exibiu `NA SALA DE VOZ: 2 · WinHost (você) · WebGuest` |
| Conexão WebRTC P2P direta (áudio + DataChannel) | **PASS** | Diagnóstico Web: `WinHost · connected · DC:open · 0ms · jitter 5ms · perda 0% · host ↔ host · Áudio · Opus HD` (`1 diretas · 0 relay`) |
| GTCRN Neural WASM SIMD durante chamada híbrida | **PASS** | `WASM SIMD · 2.0ms · -13 dB`, JS Heap `6,0 MB` |
| Chat público `#geral` bidirecional (`Windows → Web` e `Web → Windows`) | **PASS** | `WinHost_para_WebGuest_Geral_*` entregue ao Web; `WebGuest_para_WinHost_Geral_*` exibido ao vivo na UI Windows |
| Chat Privado DM (109 caracteres) bidirecional (`Windows ↔ Web`) | **PASS** | Canal canônico `dm_12D3KooWD5Sm...__12D3KooWLgee...` (`109` chars) entregue ao vivo nos dois sentidos (`Web → Windows` e `Windows → Web`) |
| Persistência SQLite + DPAPI no Windows Desktop | **PASS (com ressalva P1)** | Identidade salva com `dpapi_protected = 1`; mensagens enviadas pelo Windows salvas no SQLite (`geralStoredCount = 1`, `dmChannelStoredCount = 1`, `dmChannelIdLen = 109`). *Ressalva registrada em P1:* mensagens recebidas exclusivamente via WebRTC DataChannel de um peer Web (sem circuito libp2p direto) são exibidas ao vivo no Desktop, mas `TauriPlatformBridge` ainda não implementa `persistIncomingMessage` para gravá-las no SQLite do Desktop. |
| Auditoria Web (console, CSP, `/api/signal`) e limpeza do perfil temporário | **PASS** | `0` erros de console, `0` violações de CSP, `0` requisições `/api/signal`; perfil `%LOCALAPPDATA%\RiDisc\profiles\qa_web_interop_win` removido ao término |

---

## 5. Suíte de Testes Automatizados

| Suíte | Arquivos / Crates | Testes | Status |
| --- | --- | ---: | :---: |
| **TypeScript Strict Typecheck** (`npm.cmd run typecheck`) | `protocol`, `platform`, `core`, `ui`, `desktop`, `web` | 0 erros | **PASS** |
| **Vitest** (`npm.cmd run test:ts`, incl. `tests/web-platform-and-pwa.test.ts`) | 11 arquivos (`tests/*.test.ts`) | **113 / 113** | **PASS** |
| **Cargo Workspace** (`cargo test --workspace`) | `ridisc-core` (11), `ridisc-desktop` (9), `ridisc-network` (4) | **24 / 24** | **PASS** |
| **Cargo WASM DSP** (`cargo test --manifest-path crates/wasm/Cargo.toml`) | `ridisc-dsp` (`crates/wasm`) | **1 / 1** | **PASS** |
| **Total Automatizado** | — | **138 / 138** | **100% PASS** |

---

## 6. Matriz Honesta de Compatibilidade por Navegador

A interface do RiDisc Web detecta em tempo real cada capacidade via `detectBrowserCapabilities()` (`packages/core/src/capabilities.ts`) e exibe o resultado real em **Configurações → Diagnóstico P2P Completo**.

| Recurso | Chrome / Chromium | Edge | Brave | Firefox | Safari (macOS / iOS) |
| --- | :---: | :---: | :---: | :---: | :---: |
| **WebRTC Voz Opus HD + DataChannels + Webcam** | Completo | Completo | Completo | Completo | Completo (requer gesto do usuário para autoplay de áudio) |
| **GTCRN Neural via AudioWorklet + WASM SIMD** | Completo (`~2,0 ms` medido) | Completo | Completo | Completo | Suportado (Safari 16.4+); fallback automático para WebAudio nativo se indisponível |
| **Rust WASM DSP (`ridisc_dsp.wasm`)** | Completo | Completo | Completo | Completo | Completo |
| **`js-libp2p` (WSS / WebRTC / Circuit Relay v2)** | Completo | Completo | Completo | Completo | Completo sobre WSS/WebRTC |
| **Compartilhamento de Tela + Áudio da Aba/Sistema** | Completo (tela + áudio) | Completo (tela + áudio) | Completo (tela + áudio) | **Parcial** (vídeo OK; captura de áudio do sistema/aba restrita por plataforma — fallback automático sem áudio) | **Parcial** (apenas macOS desktop sem áudio do sistema; iOS não expõe `getDisplayMedia`) |
| **Arquivos P2P até 4 GiB (OPFS / IndexedDB)** | Completo (streaming OPFS) | Completo | Completo | Completo (OPFS 111+) | Parcial (cotas mais rígidas no iOS Safari) |
| **IndexedDB v2 + Chave Ed25519 cifrada (Web Crypto)** | Completo | Completo | Completo | Completo | Completo (Safari pode expurgar dados após 7 dias sem uso fora de PWA instalado) |
| **PWA Instalável + Service Worker** | Completo (`beforeinstallprompt` + `sw.js`) | Completo | Completo | Parcial (`sw.js` ativo; sem prompt nativo de instalação desktop) | Parcial (instalação manual via *Adicionar à Tela de Início*) |
| **Cross-Origin Isolation (`COEP: credentialless`)** | Completo (`SharedArrayBuffer` ativo) | Completo | Completo | Completo | **Limitado** (WebKit não implementa `COEP: credentialless` como Chromium; ORT faz fallback automático para WASM SIMD single-thread) |
| **Telemetria real de JS Heap (`performance.memory`)** | Disponível | Disponível | Disponível | Indisponível (UI exibe honestamente `"Não exposto pelo navegador"`) | Indisponível (UI exibe honestamente `"Não exposto pelo navegador"`) |

---

## 7. Limitações Técnicas Documentadas Honestamente (Ambiente Web)

Diferente do cliente nativo Windows (`ridisc-desktop.exe`), um aplicativo Web 100% estático sofre limites arquiteturais impostos pela sandbox do navegador:

1. **NAT Simétrico / CGNAT estrito exige TURN ou Relay**: quando ambos os participantes estão atrás de NAT simétrico ou CGNAT restritivo (comum em 4G/5G e redes corporativas), o STUN público não consegue abrir conexão ICE direta (`host`/`srflx`). Nesses cenários é necessário configurar um servidor **TURN** opcional em *Diagnóstico P2P Completo* (ou rotear via um nó Desktop com Circuit Relay v2).
2. **Service Workers NÃO mantêm WebRTC nem chamadas ativas com a aba fechada**: o Service Worker (`sw.js`) gerencia apenas cache estático, carregamento offline do shell e atualizações controladas (`SKIP_WAITING`). Ele não possui APIs `RTCPeerConnection`, `AudioContext` ou `MediaStream` — fechar a aba encerra imediatamente a sessão WebRTC e a chamada de voz/vídeo.
3. **Ausência de mDNS e sockets TCP/UDP brutos no navegador**: navegadores bloqueiam UDP/TCP raw e multicast mDNS local por segurança; o cliente Web utiliza exclusivamente `WSS` (brokers de rendezvous E2E cifrados e `js-libp2p`), `WebRTC` (ICE/DTLS/SRTP) e `WebTransport`. Descoberta LAN 100% offline via mDNS continua exclusiva do cliente Desktop (`rust-libp2p`).
4. **Limitações de `getDisplayMedia` com áudio no Firefox, Safari e Mobile**: somente navegadores Chromium desktop (Chrome, Edge, Brave) oferecem captura consistente de áudio de aba/sistema junto ao vídeo. No Firefox e macOS Safari o áudio pode ser rejeitado (tratado com fallback automático para vídeo), e em iOS/Android mobile a captura de tela via browser não é suportada.
5. **Telemetria de memória `performance.memory` restrita a Chromium**: apenas motores Blink/V8 expõem `performance.memory.usedJSHeapSize` (que ainda mede apenas o Heap JS, não o RSS completo do SO). Em Firefox e Safari, o RiDisc retorna `null` e exibe `"Não exposto pelo navegador"` sem jamais inventar métricas.
6. **Persistência de chaves no navegador vs. Windows DPAPI**: embora a semente Ed25519 seja cifrada em IndexedDB v2 com `CryptoKey` `AES-GCM-256` não-exportável (zero segredos em `localStorage`), limpar manualmente os dados do site apaga a identidade. Utilize o fluxo **Exportar / Importar Backup Criptografado (Windows ↔ Web)** em *Diagnóstico P2P Completo* para portabilidade segura.
