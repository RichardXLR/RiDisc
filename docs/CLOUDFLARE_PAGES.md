# Deploy do RiDisc Web no Cloudflare Pages (100% Estático)

O **RiDisc Web** (`apps/web`) foi arquitetado para rodar como um **site estático + PWA 100% client-side** no **Cloudflare Pages**, com **ZERO Cloudflare Workers**, **ZERO Pages Functions**, **ZERO bancos de dados** (D1/KV/R2) e **ZERO servidores próprios de sinalização ou mídia**.

Toda a comunicação ocorre diretamente entre navegadores e clientes Windows Desktop via:
- **WebRTC Mesh P2P** (áudio Opus HD 256 kbps, webcam, transmissão de tela 60fps e DataChannels binários para arquivos até 4 GiB);
- **Descoberta de Salas por Senha E2E Criptografada** (`AES-256-GCM` sobre tópicos `SHA-256` opacos em brokers públicos MQTT-over-WSS redundantes);
- **`js-libp2p` Lazy-Loaded** (Noise + Yamux + Identify `/ridisc/id/1.0.0` + `/ridisc/direct/1.0.0` via WSS, WebRTC e Circuit Relay v2, carregado sob demanda ao entrar numa sala e encerrado ao sair);
- **DSP Neural & WASM Local**: ONNX Runtime Web (`GTCRN`, descarregado automaticamente após 15s em repouso) + kernel DSP Rust → WebAssembly ultraleve (`public/wasm/ridisc_dsp.wasm`, ~1.2 KB).

---

## 1. Configuração do Projeto no Cloudflare Pages (via GitHub)

1. Acesse **Cloudflare Dashboard → Workers & Pages → Create → Pages → Connect to Git**.
2. Selecione o repositório do RiDisc e configure exatamente os parâmetros abaixo:

| Configuração | Valor |
| --- | --- |
| **Production branch** | `main` |
| **Framework preset** | `None` (ou `Vite`) |
| **Build command** | `npm ci && npm run build:web` |
| **Build output directory** | `apps/web/dist` |
| **Root directory** | `/` (raiz do monorepo) |
| **Environment variable** | `NODE_VERSION` = `20` (ou `22`) |

> [!IMPORTANT]
> Não configure `functions/`, `wrangler.toml`, D1, KV ou R2. O build em `apps/web/dist` é 100% estático e `createWebBridge({ signalEndpoint: null })` desativa completamente qualquer chamada `/api/signal`.

### Deploy manual / CLI (opcional)

```bash
npm ci
npm run build:web
npx wrangler pages deploy apps/web/dist --project-name ridisc
```

---

## 2. Limites do Cloudflare Pages e Inventário do Bundle

O Cloudflare Pages impõe o limite oficial de **25 MiB por arquivo individual**. O plugin Vite de `apps/web/vite.config.ts` valida automaticamente todos os artefatos de `apps/web/dist` durante o build e falha o CI se qualquer arquivo se aproximar ou exceder 25 MiB.

| Artefato em `apps/web/dist` | Tamanho aproximado | Carregamento | Limite 25 MiB |
| --- | ---: | --- | :---: |
| `index.html` | ~1.1 KB | Inicial | OK |
| `assets/protocol-*.js` | ~6.7 KB (~2.8 KB gzip) | Inicial | OK |
| `assets/index-*.js` | ~31.0 KB (~9.4 KB gzip) | Inicial | OK |
| `assets/core-*.js` | ~98.7 KB (~29.9 KB gzip) | Inicial | OK |
| `assets/ui-*.js` + `ui-*.css` | ~252.9 KB (~63.5 KB gzip) | Inicial | OK |
| `assets/libp2p-*.js` | ~565.3 KB (~166.6 KB gzip) | **Lazy (ao entrar na sala / discar)** | OK |
| `wasm/ridisc_dsp.wasm` | **~1.2 KB** | Lazy (sob demanda) | OK |
| `models/gtcrn_simple.onnx` | ~523.1 KB | Lazy (ao ativar NS Neural) | OK |
| `vendor/ort/ort-wasm-simd-threaded.wasm` | ~10.72 MiB | Lazy (ao ativar NS Neural) | OK (< 43% do limite) |
| `icons/*`, `sw.js`, `manifest.webmanifest`, `_headers`, `_redirects` | ~152 KB total | PWA / Edge | OK |

> [!NOTE]
> O bundle JavaScript inicial é de apenas **~93.6 KB gzip**. O chunk `libp2p-*.js` não possui `modulepreload` nem import estático no entrypoint e só é baixado quando o usuário entra em uma sala ou disca um multiaddr compatível com navegador (`/ws`, `/wss`, `/webrtc`, `/p2p-circuit`, `/webtransport`).

---

## 3. Headers de Segurança, Isolamento e MIME (`apps/web/public/_headers`)

O arquivo `apps/web/public/_headers` é copiado automaticamente para `apps/web/dist/_headers` e aplicado nativamente pela borda do Cloudflare Pages:

- **Content-Security-Policy (CSP)**:
  - `script-src 'self' 'wasm-unsafe-eval'` — permite compilação WebAssembly e WASM SIMD sem abrir `'unsafe-eval'` para JavaScript;
  - `worker-src 'self' blob:` — suporta Web Workers e AudioWorklets locais (`gtcrn-worker.js`, `gtcrn-worklet.js`, ORT);
  - `connect-src 'self' wss: https: data: blob:` — permite conexões WSS para brokers de rendezvous / libp2p e fetch de assets locais/blob;
  - `img-src 'self' data: blob:` e `media-src 'self' data: blob:` — avatares, imagens, notas de voz e capturas locais;
  - `object-src 'none'`, `frame-ancestors 'none'`, `base-uri 'self'`, `form-action 'self'`.
- **Cross-Origin Isolation (compatível com WSS)**:
  - `Cross-Origin-Opener-Policy: same-origin`
  - `Cross-Origin-Embedder-Policy: credentialless`
  - Habilita `SharedArrayBuffer` e telemetria avançada sem bloquear conexões WebSocket externas (`wss:`).
- **Hardening adicional**:
  - `X-Content-Type-Options: nosniff`
  - `X-Frame-Options: DENY`
  - `Referrer-Policy: strict-origin-when-cross-origin`
  - `Permissions-Policy: camera=(self), microphone=(self), display-capture=(self)`
- **MIME Types explícitos**:
  - `/*.wasm` → `application/wasm`
  - `/*.mjs` e `/*.js` → `application/javascript; charset=utf-8`
  - `/*.webmanifest` → `application/manifest+json; charset=utf-8`

---

## 4. Estratégia de Cache e Roteamento SPA (`_headers` + `_redirects`)

### Roteamento SPA (`apps/web/public/_redirects`)
```text
/* /index.html 200
```
Qualquer rota profunda (ex.: links de convite ou salas compartilhadas) retorna `/index.html` com status `200` sem interromper arquivos estáticos existentes (o Cloudflare Pages prioriza arquivos reais antes de aplicar `_redirects`).

### Política de Cache HTTP
- **Imutável (1 ano — `public, max-age=31536000, immutable`)**: `/assets/*`, `/vendor/ort/*`, `/models/*`, `/wasm/*`.
- **Ícones (24 horas — `public, max-age=86400`)**: `/icons/*`.
- **Sempre revalidado (`no-cache`)**: `/`, `/index.html`, `/sw.js`, `/manifest.webmanifest`.

---

## 5. Ciclo de Vida do PWA e Atualizações Controladas

- **Instalação**: `apps/web/src/main.ts` captura `beforeinstallprompt` e dispara o evento `ridisc:pwa-installable` no `window`, exibindo o botão nativo de instalação PWA nas Configurações quando disponível.
- **Service Worker (`apps/web/public/sw.js`, cache `ridisc-web-v2.0.0`)**:
  - **Cache-First** para assets estáticos imutáveis (`/assets/*`, `/vendor/ort/*`, `/models/*`, `/wasm/*`, `/icons/*`, `/favicon.svg`).
  - **Network-First com fallback offline** para navegações HTML (`/` → `/index.html`).
  - Limpeza automática de caches de versões antigas no evento `activate`.
- **Atualizações sem perda de chamada**:
  - Ao publicar um novo deploy no Cloudflare Pages, o novo Service Worker permanece em estado `waiting` (não derruba uma chamada WebRTC em andamento!).
  - O evento `ridisc:pwa-update` exibe um toast discreto com o botão **Atualizar**; ao clicar, a UI envia `{ type: 'SKIP_WAITING' }` ao Service Worker e recarrega a página de forma limpa.
  - Sempre que alterar assets estáticos fora de `/assets/*` (ex.: `wasm/` ou `models/`), incremente a constante `CACHE_NAME` em `apps/web/public/sw.js`.

---

## 6. Armazenamento Local e Proteção Criptográfica da Identidade

- **IndexedDB v2 (`ridisc_p2p_v2`)** com object stores dedicadas: `kv`, `messages` (índices `by_channel_ts` e `by_community`), `communities` e `known_peers`, com migração automática do formato v1.
- **Memória limitada**: apenas a janela recente paginada é carregada sob demanda (cache LRU de até 300 mensagens em RAM); o histórico completo permanece em disco no IndexedDB.
- **Chave Ed25519 protegida**: a semente privada (`seedHex`) é cifrada em repouso com uma `CryptoKey` `AES-GCM-256` **não-exportável (`extractable: false`)** armazenada via structured clone em `kv/idb_wrapping_key` — nenhuma chave privada é gravada em `localStorage`.

---

## 7. Checklist de Verificação Pós-Deploy

1. Confirmar HTTPS ativo e verificar no DevTools → Network que `/`, `/sw.js` e `/manifest.webmanifest` retornam `Cache-Control: no-cache` e `COOP/COEP` corretos.
2. Confirmar que `/wasm/ridisc_dsp.wasm` retorna `Content-Type: application/wasm` (~1.2 KB).
3. Abrir DevTools → Application → Manifest e Service Workers para confirmar PWA instalável e `sw.js` ativo.
4. Verificar que nenhuma requisição 404 para `/api/signal` é disparada.
5. Testar chamada de voz + webcam + tela 60fps entre dois navegadores e entre navegador ↔ RiDisc Windows Desktop na mesma sala por senha.
