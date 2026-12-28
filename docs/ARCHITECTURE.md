# RiDisc v2.0.0 — Arquitetura Descentralizada P2P (Windows Desktop & Preparação Web)

> Documentação arquitetural oficial da plataforma **RiDisc** — comunicação em tempo real totalmente descentralizada (voz HD + supressão neural GTCRN, compartilhamento de tela 120 fps por GPU, chat, mensagens de áudio, Chat Privado/DM e envio de arquivos de até 4 GiB), construída como aplicativo desktop nativo para Windows 10/11 (**Tauri 2 + Rust + `rust-libp2p` + SQLite + WebView2**) e preparada desde o núcleo para compilação web estática (Vercel / HTTPS) sem depender de servidores centrais obrigatórios.

---

## 1. Visão Geral & Princípios Arquiteturais

Cada instalação do RiDisc no Windows opera como um **nó autônomo** de uma rede peer-to-peer:

- **Zero dependência de servidor central obrigatório:** não há backend central de autenticação, banco central de mensagens, servidor de sinalização obrigatório ou hospedagem tradicional necessária para a versão Windows.
- **Stack nativa leve (sem Electron / Chromium empacotado / Node.js ou Python em produção):**
  - **Rust (`crates/core`, `crates/network`, `apps/desktop/src-tauri`):** identidade Ed25519, proteção Windows DPAPI, rede P2P `rust-libp2p`, persistência SQLite WAL, sincronização assinada, rate limiting, ciclo de vida Windows (bandeja, autostart, notificações, retomada após suspensão) e telemetria real de CPU/RAM.
  - **TypeScript `strict` (`packages/protocol`, `packages/platform`, `packages/core`, `packages/ui`):** protocolo versionado v1, adaptadores de plataforma desacoplados, motor WebRTC multimídia (`RTCMesh`), motor de áudio (`AudioEngine`), transferência binária de arquivos até 4 GiB (`FileTransferManager`), tema/Liquid Glass e interface compartilhada.
  - **WASM sob demanda:** inferência neural **GTCRN** (`onnxruntime-web` SIMD + `AudioWorklet` + `gtcrn_simple.onnx`) carregada de forma preguiçosa (*lazy*) exclusivamente ao entrar em canal de voz, com processamento único do microfone reutilizado para todos os peers.
- **Nota de escopo — Fluxo Direto por Senha (Remoção de Comunidade, Convites, Amigos e QR Code):** a pedido do usuário, foram removidos da interface e da superfície IPC: **Comunidades** (criação/canais/cargos/moderação), **sistema de convites**, **sistema de adicionar pessoas/amigos** (`#nav-sidebar`) e **QR Code** (`packages/core/src/qr.ts`). O aplicativo preserva o fluxo clássico e direto do RiDisc: basta informar a **senha da sala** (`Entrar na Sala` ou `Criar Sala` com nome opcional) para entrar automaticamente na sala P2P e na chamada de voz, com **Chat Privado (DM)** acessível pelo painel de membros ("dois bonecos"). Os 10 comandos IPC sem uso foram removidos da ponte (`PlatformBridge` e `commands.rs`), restando **21 comandos IPC** ativos e **10 push events**. Internamente, o schema SQLite e a sincronização de salas por senha preservam os tipos `CommunitySummary` (`isPasswordRoom: true`), `ChannelRecord`, `list_communities` e `join_community_by_password`.

---

## 2. Organização do Monorepo & Isolamento Desktop ↔ Web

```text
litecord/
├── Cargo.toml                       # Workspace Rust (release opt-level="z", thin LTO, strip)
├── package.json                     # Workspaces npm + scripts de build/typecheck/test
├── tsconfig.base.json               # TypeScript strict + noUncheckedIndexedAccess
├── vitest.config.ts                 # Suíte de testes TS + auditorias automatizadas
├── packages/
│   ├── protocol/                    # Protocolo v1, Canonical JSON, Ed25519, HMAC salas, convites
│   │   └── test-vectors/canonical-v1.json  # Vetores determinísticos compartilhados Rust ↔ TS
│   ├── platform/                    # Interface PlatformBridge (21 métodos + 10 push events)
│   │   └── src/{interfaces.ts, desktop.ts, web.ts}
│   ├── core/                        # AudioEngine (Opus+GTCRN), RTCMesh (120fps), FileTransfer (4GB), Theme
│   └── ui/                          # Design system Apple Liquid Glass + OLED Puro + Controller compartilhado
├── crates/
│   ├── core/                        # Protocolo Rust, Ed25519 + DPAPI, SQLite WAL, Sync CRDT/RBAC, Security, Logs
│   └── network/                     # Pilha rust-libp2p 0.54 (QUIC/TCP, mDNS, Kademlia, AutoNAT, DCUtR, Relay, Gossipsub, Direct)
├── apps/
│   ├── desktop/                     # Shell Tauri 2 + WebView2 (NSIS x64, tray, autostart, --profile)
│   └── web/                         # Entrypoint estático independente de Tauri (pronto para Vercel HTTPS)
├── tests/                           # 68 testes Vitest (vetores, limites, protocolo, zero-Tauri, UI limpa, CSP)
├── scripts/benchmark-windows.ps1    # Benchmark reproduzível de 2 instâncias reais no Windows
└── docs/
    ├── CONTRACTS.md                 # Contratos congelados de fronteira, tipos e 27 comandos IPC
    ├── ARCHITECTURE.md              # Este documento
    └── BENCHMARKS.md                # Medições reais de RAM, CPU, startup, mDNS e pendências
```

### Regra de Ouro de Portabilidade
- **Zero vazamento de `@tauri-apps/*`:** `packages/protocol`, `packages/platform/src/interfaces.ts`, `packages/platform/src/web.ts`, `packages/core`, `packages/ui`, `apps/web/src` e o bundle compilado `apps/web/dist` possuem **0 referências** a APIs Tauri (auditado automaticamente em `tests/audit-no-tauri.test.ts`).
- O único ponto que importa `@tauri-apps/api/core` e `@tauri-apps/api/event` é [`packages/platform/src/desktop.ts`](../packages/platform/src/desktop.ts), injetado apenas pelo entrypoint [`apps/desktop/src/main.ts`](../apps/desktop/src/main.ts).

---

## 3. Pilha de Rede P2P Descentralizada (`crates/network`)

Construída sobre **`rust-libp2p` 0.54** rodando em runtime assíncrono Tokio dedicado dentro do processo Rust:

```mermaid
flowchart TB
  subgraph UI["Frontend Compartilhado (WebView2 / Browser)"]
    AppUI["packages/ui + RTCMesh + AudioEngine (GTCRN)"]
    Bridge["PlatformBridge (desktop.ts / web.ts)"]
  end

  subgraph Rust["Núcleo Nativo Windows (Tauri 2 + Rust)"]
    IPC["21 Comandos IPC + 10 Push Events"]
    Core["ridisc-core (Ed25519 + DPAPI + SQLite WAL + Sync + RateLimit)"]
    Net["ridisc-network (rust-libp2p 0.54)"]
  end

  subgraph Protocols["Comportamento Composto libp2p"]
    Trans["QUIC v1 + TCP (Noise + Yamux) + DNS"]
    Disc["mDNS (LAN) + Kademlia DHT + Peer Cache"]
    NAT["Identify + AutoNAT + DCUtR + Relay v2 Client"]
    OptRelay["Relay v2 Server (OPT-IN, off por padrão)"]
    Msg["Gossipsub + Request-Response (/ridisc/direct/1.0.0) + Ping"]
  end

  AppUI --> Bridge --> IPC
  IPC --> Core
  IPC --> Net
  Net --> Protocols
  AppUI <-->|"Mídia P2P direta (Voz Opus / Tela 120fps / Arquivos 4GB)"| WebRTC["WebRTC PeerConnection"]
  Msg -.->|"Sinalização SDP / ICE descentralizada"| WebRTC
```

### 3.1 Transportes & Descoberta Automática
- **Transportes nativos:** **QUIC v1** (UDP criptografado e multiplexado nativamente com menor latência de handshake) e **TCP + Noise (criptografia autenticada por chave Ed25519) + Yamux** (fallback para redes onde UDP seja bloqueado) com resolução DNS.
- **Descoberta em LAN (zero configuração):** **mDNS** descobre automaticamente outras instâncias do RiDisc na mesma rede local e inicia conexão direta imediata (comprovado em benchmark real: descoberta mútua + conexões diretas TCP em ~7 ms e QUIC v1 em ~13–20 ms).
- **Descoberta em WAN & Reconexão:** **Kademlia DHT** + **cache persistente de peers e multiaddrs conhecidos** em SQLite (`peer_cache`) + lista de amigos e convites assinados contendo multiaddrs de alcance. Reconexão automática com backoff exponencial ao perder enlace ou retornar de suspensão/hibernação/troca de rede no Windows.

### 3.2 Travessia de NAT & Relay Voluntário (Opt-in)
- **Identify + AutoNAT:** determina se o nó está publicamente acessível (`public`), atrás de NAT (`private`) ou indefinido (`unknown`), informando o painel de Diagnóstico.
- **DCUtR (Direct Connection Upgrade through Relay):** executa *hole punching* coordenado para promover conexões retransmitidas em conexões diretas sempre que a topologia de NAT permitir.
- **Circuit Relay v2 Client:** permite alcançar peers atrás de NAT restritivo usando nós retransmissores voluntários quando a conexão direta falha.
- **Circuit Relay v2 Server (OPT-IN):** controlado via `Toggle::from(None)` — **desligado por padrão (`enabled = false`)**. Quando o usuário habilita voluntariamente em *Configurações*, aplica limites rígidos configuráveis de circuitos simultâneos (`maxCircuits`) e largura de banda (`maxBandwidthKbps`) para nunca degradar a rede ou a máquina do voluntário.

### 3.3 Salas por Senha sem Servidor Central & Sinalização WebRTC
- **Salas por Senha (`derivePasswordRoom` / HMAC-SHA256):**
  - Qualquer grupo que combine a mesma senha deriva deterministicamente, de forma local e sem servidor, o `communityId` (`pw_<hash>`) e o tópico Gossipsub secreto (`/ridisc/pw/<hmac>`).
  - A presença global (`/ridisc/presence/v1` e `PresencePush`) **nunca vaza** o `communityId` nem o `voiceChannel` de uma sala por senha; a presença completa da sala circula exclusivamente no tópico HMAC secreto da sala.
  - A sincronização de histórico da sala (`SyncRequest`) exige uma prova criptográfica **`room_proof`** (HMAC-SHA256 em tempo constante derivada do tópico secreto e vinculada ao par `(requester, responder)`), impedindo que um peer sem a senha extraia mensagens.
- **Mensageria Direta & Sinalização WebRTC (`/ridisc/direct/1.0.0`):**
  - Protocolo `request-response` autenticado por Noise entre pares para: **Chat Privado (DM)**, sincronização offline (`SyncRequest` / `SyncResponse`) e **sinalização WebRTC (SDP Offer, SDP Answer, ICE Candidates)** sem depender de nenhum servidor HTTP/WebSocket central.
- **Preservação Integral do Motor Multimídia (`packages/core`):**
  - **Voz Estúdio HD:** Opus 256 kbps estéreo + **GTCRN Neural** (ONNX WASM SIMD + AudioWorklet) carregado sob demanda + limiter remoto 4.5x.
  - **Compartilhamento de Tela 120 fps GPU:** priorização explícita de **H.264 Baseline `4200`** (#1 acima de `42e0` para forçar aceleração D3D11/GPU no Windows), `14 Mbps`, `maintain-resolution`, `playoutDelayHint = 0`, `jitterBufferTarget = 0`, captura de tela inteira Windows + áudio do sistema, prévia ao vivo integrada no próprio card do participante (nunca abre o theater automaticamente).
  - **Arquivos até 4 GiB:** DataChannel binário dedicado (`litecord-file`) com controle de backpressure e progresso.

---

## 4. Identidade, Armazenamento Local & Modelo de Ameaças

### 4.1 Identidade Criptográfica & Proteção de Chaves
- **Ed25519 persistente:** gerada localmente no primeiro início; a chave pública deriva o `PeerId` libp2p (`12D3KooW...`) com paridade verificada byte-a-byte entre Rust e TypeScript via [`packages/protocol/test-vectors/canonical-v1.json`](../packages/protocol/test-vectors/canonical-v1.json).
- **Windows DPAPI (`crates/core/src/identity.rs`):** a seed privada de 32 bytes é cifrada no disco usando `CryptProtectData` com cabeçalho mágico `RDP1` (`0x52445031`) e entropia específica da aplicação, vinculada ao usuário atual do Windows (`dpapi_protected = 1`).
- **Backup Portável Criptografado:** exportação/importação de identidade em JSON protegido por senha do usuário via **PBKDF2-HMAC-SHA256 + AES-256-GCM**, 100% interoperável entre desktop Rust e adaptador Web Crypto.

### 4.2 Armazenamento Local (`crates/core/src/storage.rs`)
- **SQLite embutido (`rusqlite` bundled)** em modo **WAL** com `foreign_keys = ON`, armazenado em `%LOCALAPPDATA%\RiDisc\` (ou `%LOCALAPPDATA%\RiDisc\profiles\<nome>\` quando iniciado com `--profile <nome>` ou `RIDISC_PROFILE`, isolando também `WEBVIEW2_USER_DATA_FOLDER`).
- Tabelas para identidade protegida, perfil local, amigos/bloqueios, salas/canais, histórico de mensagens com paginação, **outbox offline** (reentrega automática quando o destinatário reconectar), `event_log` assinado (anti-replay + ordenação determinística LWW) e `peer_cache` (multiaddrs conhecidos para reconexão autônoma).

### 4.3 Modelo de Ameaças & Controles Implementados

| Ameaça / Vetor | Mitigação Implementada |
|---|---|
| **Falsificação de identidade / spoofing de autor** | Transporte autenticado via Noise (Ed25519) + verificação de correspondência `PeerId ↔ publicKeyHex` + assinaturas Ed25519 em eventos, convites e mensagens. `Presence` e `Typing` forçam `peer_id == src_peer`. |
| **Vazamento de DMs de terceiros ou histórico de sala por senha via `SyncRequest`** | `list_authorized_sync_events` recusa peers bloqueados; para `community_id: None` retorna estritamente DMs em que o solicitante é autor ou destinatário; para salas `pw_*` exige `room_proof` HMAC-SHA256 válido vinculado ao par. |
| **Vazamento de participação em sala privada na presença global** | `broadcast_local_presence` omite `community_id`/`voice_channel` de salas `pw_*` no tópico global `/ridisc/presence/v1`. |
| **Replay de eventos antigos ou payloads malformados / DoS** | `event_log` com deduplicação por `event_id` + checagem de assinatura; validadores estritos na entrada (`FriendRequest`/`Response`, `RtcSignal`, `Presence`, `Typing`, `validate_chat_message`: nome ≤ 16 chars, cor `#rrggbb`, imagem `webp|jpeg|png`, duração/picos de áudio finitos, pacote direto ≤ 1 MiB); `PeerRateLimiter` token-bucket por `PeerId` com hard cap de memória e eviction do mais antigo. |
| **Roubo de chave privada em disco ou exposição em logs** | Chave privada cifrada via Windows DPAPI (`RDP1`); `Debug` redige segredos (`[REDACTED]`); logs estruturados rotativos (`ridisc.jsonl`) registram apenas eventos operacionais (ex.: `peer_id`, transporte), nunca chaves, senhas ou texto de mensagens. |
| **Escalonamento de privilégio na WebView** | `withGlobalTauri: false`, `capabilities/default.json` com princípio de menor privilégio, CSP endurecida (`object-src 'none'; base-uri 'none'; frame-ancestors 'none'`). |
| **Exposição de endereço IP em rede P2P** | Aviso explícito e visível ao usuário nas telas de *Configurações* e *Diagnóstico* informando que conexões P2P diretas expõem o IP aos participantes conectados (e que o modo relay oculta o IP direto quando utilizado). |

---

## 5. Integração Desktop Windows (`apps/desktop/src-tauri`)

- **Tauri 2 + WebView2 compartilhado do Windows 10/11:** instalador NSIS x64 de **5,51 MiB** e executável nativo de **12,02 MiB** (núcleo Rust consumindo **8,4 – 12,3 MiB** de memória privada em repouso; árvore completa com 6 subprocessos WebView2 em **105 – 109 MiB** warm).
- **Ciclo de vida & UX nativo:** ícone na bandeja do sistema (*System Tray*) com menu rápido, minimização opcional em segundo plano, inicialização automática com o Windows opcional (*autostart*), notificações nativas, detecção de retorno de suspensão/alteração de rede com reconexão automática e suporte nativo a múltiplas instâncias isoladas via `--profile <nome>`.
- **21 comandos IPC + 10 push events:** documentados em [`docs/CONTRACTS.md`](./CONTRACTS.md).

---

## 6. Preparação para Versão Web (Vercel / Hospedagem Estática) & Lacunas Honestas

O pacote [`apps/web`](../apps/web) já compila de forma 100% independente (`npm.cmd run build:web` → `68,48 kB` JS gzip + `10,95 kB` CSS gzip + assets GTCRN/ORT) com **zero importações de `@tauri-apps/*`**, usando [`packages/platform/src/web.ts`](../packages/platform/src/web.ts) (Web Crypto Ed25519 + IndexedDB + `BroadcastChannel` + fallback opcional `/api/signal`), pronto para publicação estática em HTTPS na Vercel.

### O que ainda falta para paridade completa da versão Web com o Desktop
1. **Restrições inerentes aos navegadores:** browsers não podem abrir sockets TCP/UDP arbitrários, não anunciam nem descobrem peers via mDNS nativo e não atuam como servidores de relay permanentes.
2. **Infraestrutura de bootstrap / relay acessível via navegador:** hospedar os arquivos estáticos na Vercel não resolve conectividade P2P entre abas em redes distintas. Uma versão web em produção exigirá nós de bootstrap/sinalização ou Circuit Relay v2 expostos em **WSS (WebSocket seguro) / WebTransport / WebRTC** (ou integração completa com `js-libp2p` conectando-se a relays comunitários acessíveis por TLS) para interoperar diretamente com nós desktop `rust-libp2p`.
3. **Armazenamento de chave privada no navegador:** diferentemente do DPAPI no Windows, o navegador depende de IndexedDB + Web Crypto `CryptoKey` não-exportável (ou backup criptografado portátil já compatível via PBKDF2 + AES-256-GCM).

---

## 7. Limitações Técnicas Honestas & Pendências de Campo

1. **NAT Simétrico / CGNAT restritivo:** quando ambos os participantes estão atrás de NAT simétrico/CGNAT sem porta mapeada, *hole punching* (DCUtR) pode falhar e a conexão dependerá de pelo menos um nó com **Relay Voluntário** habilitado e acessível publicamente.
2. **Visibilidade de IP em P2P direto:** conexões diretas QUIC/TCP/WebRTC revelam o endereço IP público entre os participantes conectados (explicitamente comunicado na UI).
3. **Memória do WebView2:** embora o núcleo Rust consuma apenas ~8–12 MiB privados, o WebView2 do Windows adiciona ~95–100 MiB privados distribuídos em 6 processos (Browser, Renderer, GPU, Network, Utility, Crashpad).
4. **Pendências registradas em [`docs/BENCHMARKS.md`](./BENCHMARKS.md):** comparação direta com Discord Desktop (não instalado nesta máquina), testes WAN entre ISPs/CGNAT/4G, múltiplas máquinas físicas, benchmarks sob carga ativa de voz GTCRN + tela 120 fps e execução interativa do instalador/desinstalador NSIS em máquina limpa.
5. **Melhorias não-bloqueantes (P2 registradas pelo QA):** `zeroize` nos buffers temporários de seed Ed25519 em RAM e restrição mais estrita de `connect-src` na CSP do desktop caso nenhum endpoint HTTPS/WS externo seja necessário.
