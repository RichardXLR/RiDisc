# RiDisc v2.0.0 — Benchmarks Reais (Windows x64)

Todas as medições abaixo foram executadas **nesta máquina real** contra o binário de produção compilado via `npm.cmd run tauri:build` (`[profile.release]`: `opt-level = "z"`, `lto = "thin"`, `codegen-units = 1`, `panic = "abort"`, `strip = true`), usando [`scripts/benchmark-windows.ps1`](../scripts/benchmark-windows.ps1). **Nenhum número foi estimado ou interpolado.**

---

## 1. Ambiente & Hardware Real

| Componente | Especificação medida |
|---|---|
| **SO** | Microsoft Windows 11 Pro `10.0.26200` (Build `26200`) |
| **CPU** | Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40 GHz (`14` núcleos / `28` threads lógicos) |
| **RAM** | `7,87 GiB` físicos (~8 GB) |
| **GPU** | AMD Radeon RX 580 Series (+ MuMuPlayer Virtual Display Adapter) |
| **WebView2 Runtime** | `157.0.4341.60` |
| **Rust / Cargo** | `rustc 1.100.1 (20ddd0171 2026-11-25)` / `cargo 1.100.1` |
| **Node.js** | `v24.22.3` |
| **Rede** | 1 máquina / 1 LAN local (`192.168.1.8`, IPv4 + IPv6) |

---

## 2. Artefatos de Build de Produção (`npm.cmd run tauri:build`)

Build final de produção (após remoção de Comunidades, Convites, Amigos e QR Code — **0 warnings**, `exit 0`):

| Artefato | Caminho | Tamanho (bytes) | Tamanho (MiB) | SHA-256 |
|---|---|---:|---:|---|
| **Executável Release** | `target/release/ridisc-desktop.exe` | `12.606.976` | **12,02 MiB** | `4D64416EDFAF1E0B8D8F74C8F3C593860937FEBF22DB2FBDCC74AC9BEE95232A` |
| **Instalador NSIS x64** | `target/release/bundle/nsis/RiDisc_2.0.0_x64-setup.exe` | `5.774.741` | **5,51 MiB** | `D7E87879EFC9F067A29BCC064B7E4A385EF7EFCD1753142161108B0F11C08A98` |
| **Frontend Desktop (`dist`)** | `apps/desktop/dist` (incl. modelo GTCRN ONNX + ORT WASM) | — | JS: `69,70 kB` gzip · CSS: `10,95 kB` gzip | — |
| **Frontend Web (`dist`)** | `apps/web/dist` (estático Vercel, 0 refs `@tauri-apps`) | — | JS: `68,48 kB` gzip · CSS: `10,95 kB` gzip | — |

> **Nota:** `ridisc-desktop.exe` já embute o runtime Tauri 2, pilha P2P `rust-libp2p` (QUIC + TCP/Noise/Yamux + mDNS + Kademlia + AutoNAT + DCUtR + Relay v2 + Gossipsub + Request-Response), SQLite bundled (`rusqlite`), criptografia Ed25519 + DPAPI e todos os assets da UI + supressão neural GTCRN (ONNX/ORT WASM SIMD). O WebView2 é compartilhado pelo Windows 11.

---

## 3. Benchmarks de Execução Real (`--profile qa1` e `--profile qa2` em paralelo)

Foram executadas **2 rodadas completas** com perfis limpos (`CleanProfiles = $true`) e pastas `WEBVIEW2_USER_DATA_FOLDER` isoladas por perfil:
- **Rodada 1 (Cold start):** primeira execução imediata após `tauri:build` (caches de disco e WebView2 frios).
- **Rodada 2 (Warm OS cache):** segunda execução com o executável e DLLs do WebView2 já em cache do sistema, mantendo diretórios de perfil recém-criados.

### 3.1 Resumo Comparativo (Árvore Completa = `ridisc-desktop.exe` + 6 filhos `msedgewebview2.exe`)

| Métrica | Rodada 1 — `qa1` (cold) | Rodada 1 — `qa2` (cold) | Rodada 2 — `qa1` (warm) | Rodada 2 — `qa2` (warm) |
|---|---:|---:|---:|---:|
| **Tempo até janela visível** | `172 ms` | `132 ms` | **`63 ms`** | **`42 ms`** |
| **Processos na árvore (total / WebView2)** | `7` (`1 + 6`) | `7` (`1 + 6`) | `7` (`1 + 6`) | `7` (`1 + 6`) |
| **Private Working Set @ 30 s ocioso** | `131,79 MiB` | `141,02 MiB` | **`112,79 MiB`** | **`108,52 MiB`** |
| **Private Working Set @ 60 s ocioso** | `130,50 MiB` | `139,75 MiB` | **`108,98 MiB`** | **`104,87 MiB`** |
| **Working Set total @ 60 s (incl. DLLs compartilhadas)** | `404,62 MiB` | `423,80 MiB` | `386,32 MiB` | `371,19 MiB` |
| **CPU % médio ocioso (30 s → 60 s, escala Task Manager / 28T)** | `0,005%` | `0,016%` | **`0,007%`** | **`0,007%`** |
| **CPU % médio ocioso (equivalente 1 núcleo)** | `0,15%` | `0,45%` | `0,20%` | `0,20%` |
| **Δ tempo de CPU no intervalo (~31 s)** | `0,047 s / 31,2 s` | `0,141 s / 31,2 s` | `0,062 s / 31,7 s` | `0,062 s / 31,7 s` |

> **Estabilidade de memória:** Em todas as 4 instâncias medidas, o Private Working Set **caiu ligeiramente** entre `30 s` e `60 s` (`-1,27` a `-3,81 MiB`), sem sinais de vazamento de memória em repouso.

### 3.2 Decomposição por Processo da Árvore (Rodada 2 @ 60 s ocioso)

| Processo | `qa1` Private WS | `qa1` WS Total | `qa2` Private WS | `qa2` WS Total |
|---|---:|---:|---:|---:|
| **`ridisc-desktop.exe`** (Rust + Tauri + `rust-libp2p` + SQLite) | **`12,34 MiB`** | `49,67 MiB` | **`8,42 MiB`** | `34,93 MiB` |
| `msedgewebview2.exe` #1 (Browser) | `28,52 MiB` | `119,98 MiB` | `28,62 MiB` | `120,09 MiB` |
| `msedgewebview2.exe` #2 (Crashpad) | `1,79 MiB` | `11,99 MiB` | `1,79 MiB` | `12,04 MiB` |
| `msedgewebview2.exe` #3 (Renderer UI) | `36,84 MiB` | `77,14 MiB` | `36,58 MiB` | `76,86 MiB` |
| `msedgewebview2.exe` #4 (Network Service) | `6,54 MiB` | `39,53 MiB` | `6,48 MiB` | `39,23 MiB` |
| `msedgewebview2.exe` #5 (Storage/Audio Utility) | `2,63 MiB` | `18,85 MiB` | `2,64 MiB` | `18,87 MiB` |
| `msedgewebview2.exe` #6 (GPU Process) | `20,32 MiB` | `69,15 MiB` | `20,34 MiB` | `69,17 MiB` |
| **Total da árvore completa** | **`108,98 MiB`** | **`386,32 MiB`** | **`104,87 MiB`** | **`371,19 MiB`** |

O núcleo nativo Rust (`ridisc-desktop.exe`) consome apenas **8,42 – 12,34 MiB** de memória privada; ~89% a 92% da RAM da árvore provém dos subprocessos WebView2 do Windows.

---

## 4. Verificação Real de Descoberta mDNS, Conexão P2P Direta e DPAPI em Disco

Sem qualquer servidor central ou endereço bootstrap configurado, as duas instâncias (`qa1` e `qa2`) se descobriram automaticamente na LAN via **mDNS** e estabeleceram conexões diretas **TCP** e **QUIC v1**:

### 4.1 Evidência nos Logs JSONL (`%LOCALAPPDATA%\RiDisc\profiles\{qa1,qa2}\logs\ridisc.jsonl`)

- **`qa1`** (PeerId `12D3KooWJWXkp6d2xP1uiysoQVqzYjnvfgprTUC6trXu34nainaM`):
  - `08:36:39.043296Z` — `INFO ridisc_network::node`: `"mDNS discovered local peer"` → `peer_id = 12D3KooWCLcCGVVdQM6MP2twyuDdxvULQffVYbBjjtzRScgfZzEN` (`qa2`)
  - `08:36:39.050528Z` (+7,2 ms) — `INFO ridisc_network::node`: `"Peer connection established"`, `transport = "Tcp"`, `direct = true`
  - `08:36:39.063414Z` (+20,1 ms) — `INFO ridisc_network::node`: `"Peer connection established"`, `transport = "Quic"`, `direct = true`
- **`qa2`** (PeerId `12D3KooWCLcCGVVdQM6MP2twyuDdxvULQffVYbBjjtzRScgfZzEN`):
  - `08:36:39.043572Z` — `INFO ridisc_network::node`: `"mDNS discovered local peer"` → `peer_id = 12D3KooWJWXkp6d2xP1uiysoQVqzYjnvfgprTUC6trXu34nainaM` (`qa1`)
  - `08:36:39.051398Z` (+7,8 ms) — `INFO ridisc_network::node`: `"Peer connection established"`, `transport = "Tcp"`, `direct = true`
  - `08:36:39.056458Z` (+12,9 ms) — `INFO ridisc_network::node`: `"Peer connection established"`, `transport = "Quic"`, `direct = true`
- **Auditoria de logs:** `0` linhas de erro (`ERROR`), `0` ocorrências de chave privada, seed, blob DPAPI ou texto de mensagem nos arquivos `ridisc.jsonl`.

### 4.2 Evidência no SQLite em Disco (`local_identity` + `peer_cache`)

| Perfil | `peer_id` local | `dpapi_protected` | Cabeçalho / tamanho `protected_seed` | Peer remoto salvo em `peer_cache` |
|---|---|---:|---|---|
| `qa1` | `12D3KooWJWXkp6d2xP1uiysoQVqzYjnvfgprTUC6trXu34nainaM` | `1` (ativo) | `0x52445031` (`"RDP1"`), `266 bytes` | `qa2` (`12D3KooWCLcCGVV...`, 13 multiaddrs IPv4/IPv6 TCP + QUIC v1) |
| `qa2` | `12D3KooWCLcCGVVdQM6MP2twyuDdxvULQffVYbBjjtzRScgfZzEN` | `1` (ativo) | `0x52445031` (`"RDP1"`), `266 bytes` | `qa1` (`12D3KooWJWXkp6d...`, 12 multiaddrs IPv4/IPv6 TCP + QUIC v1) |

---

## 5. Suíte Automatizada de Qualidade & Segurança

| Verificação | Comando | Resultado |
|---|---|---|
| TypeScript Strict (6 pacotes/apps) | `npm.cmd run typecheck` | **exit 0** |
| Build Web Estático (Vercel) | `npm.cmd run build:web` | **exit 0** (0 refs `@tauri-apps` em `src` e `dist`) |
| Build UI Desktop | `npm.cmd run build:desktop:ui` | **exit 0** |
| Testes TS (Vitest) | `npm.cmd run test:ts` | **exit 0** — `5/5` arquivos, **`68/68` testes OK** (vetores `canonical-v1.json`, anti-DoS, auditoria zero `@tauri-apps`, remoção de Comunidade/Convite/Amigos/QR/10 IPCs, cross-check DOM, capabilities & CSP) |
| Testes Rust (Workspace) | `cargo test --workspace --no-fail-fast` | **exit 0**, **0 warnings** — `ridisc-core` `7/7` OK (incl. DPAPI real no Windows, isolamento de DMs/salas no `SyncRequest`, RBAC/CRDT/anti-replay, rate limiter) + `ridisc-network` `1/1` OK (2 nós reais libp2p trocando SDP WebRTC, DM assinada e Gossipsub de sala por senha sem servidor central) |

---

## 6. Metodologia & Reprodução

Comando utilizado:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\benchmark-windows.ps1
```

Detalhes de medição no script [`scripts/benchmark-windows.ps1`](../scripts/benchmark-windows.ps1):
1. **Isolamento:** limpa `%LOCALAPPDATA%\RiDisc\profiles\{qa1,qa2}` e inicia `ridisc-desktop.exe --profile qa1` e `--profile qa2` em paralelo com `WEBVIEW2_USER_DATA_FOLDER` segregado por perfil, garantindo duas árvores independentes de processos `msedgewebview2.exe`.
2. **Tempo até janela:** `System.Diagnostics.Stopwatch` iniciado imediatamente antes de `Process.Start`, com polling a cada `25 ms` até `MainWindowHandle != 0 && user32::IsWindowVisible(hWnd) == true`.
3. **Private Working Set da árvore completa:** busca em largura (BFS) em `Win32_Process` (`ProcessId` / `ParentProcessId`) a partir do PID raiz de cada instância para localizar todos os descendentes em qualquer profundidade, somando `WorkingSetPrivate` de `Win32_PerfFormattedData_PerfProc_Process` (equivalente exato à coluna *Memória / conjunto de trabalho privado ativo* do Gerenciador de Tarefas do Windows).
4. **CPU % médio ocioso:** diferença `Δ(Σ TotalProcessorTime)` acumulada de toda a árvore entre `t = 30 s` e `t = 60 s`, dividida por `Δt_wall * 28` (escala Task Manager) e também reportada como `ΔCPU / Δt_wall` (equivalente a 1 núcleo).
5. **Limpeza garantida:** bloco `finally` encerra todas as árvores de processos (`qa1` e `qa2`) sem afetar outros aplicativos do usuário.

---

## 7. Pendente (Validações Não Executáveis Neste Ambiente)

Os cenários abaixo **não foram testados** nesta máquina e permanecem pendentes para uma próxima fase em ambiente multi-rede/multi-dispositivo:

1. **Comparação direta lado a lado com o Discord Desktop:** o cliente Discord **não está instalado** nesta máquina; não foram usados números de memória/CPU de terceiros para evitar comparações desonestas em hardwares diferentes.
2. **Testes WAN entre ISPs distintos, CGNAT e redes móveis 4G/5G:** apenas 1 máquina e 1 LAN estão disponíveis neste ambiente; restam validar em campo a travessia NAT via AutoNAT + DCUtR (hole punching) e o fallback por **Relay Voluntário** (`Circuit Relay v2`) entre peers atrás de NAT simétrico/CGNAT.
3. **Testes entre múltiplas máquinas físicas:** descoberta mDNS em LAN com placas de rede físicas separadas e firewalls Windows Defender em perfis *Público* vs *Privado*.
4. **Benchmarks sob carga ativa de mídia:** consumo de RAM/CPU/GPU e latência real ponta a ponta durante chamada de voz Opus 256 kbps + supressão neural **GTCRN ONNX/WASM SIMD** ativa, compartilhamento de tela **120 fps** (H.264 14 Mbps) e transferência de arquivos grandes (até 4 GiB) via DataChannel.
5. **Teste de instalação/desinstalação real do instalador NSIS:** o pacote `RiDisc_2.0.0_x64-setup.exe` foi gerado e validado por hash/tamanho, mas a execução interativa do instalador/desinstalador em máquina limpa fica pendente para não alterar o perfil de usuário desta estação.
