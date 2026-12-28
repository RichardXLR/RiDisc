# RiDisc P2P — Contratos de Fronteira & Mapa de Posse (Core Swarm)

> Documento congelado na Fase 1 pelo Diretor de Excelência Técnica.
> Todos os módulos TypeScript e Rust devem aderir estritamente a estes contratos.

## 1. Mapa de Posse Exclusiva de Arquivos

| Agente | Posse Exclusiva | Somente Leitura |
| :--- | :--- | :--- |
| **coordinator** *(Diretor)* | `docs/CONTRACTS.md`, `Cargo.toml`, `package.json`, `tsconfig.base.json`, `docs/ARCHITECTURE.md`, `docs/BENCHMARKS.md` | Todo o repositório |
| **fullstack-architect** | `packages/protocol/**`, `packages/platform/**`, `crates/core/**`, `crates/network/**`, `apps/desktop/src-tauri/**` | `docs/CONTRACTS.md`, `public/js/**` |
| **ui-ux-frontend** | `packages/core/**`, `packages/ui/**`, `apps/desktop/index.html`, `apps/desktop/vite.config.ts`, `apps/desktop/tsconfig.json`, `apps/desktop/package.json`, `apps/desktop/src/**`, `apps/web/**` | `docs/CONTRACTS.md`, `packages/protocol/**`, `packages/platform/**`, `public/**` |
| **debugging-qa** | `tests/**`, `scripts/benchmark-windows.ps1`, relatórios de auditoria P0/P1/P2 | Código de produção (edita somente com autorização explícita para fix cirúrgico) |

## 2. Regras Inegociáveis

1. **Zero importação de Tauri em código compartilhado**: `packages/protocol`, `packages/platform/src/interfaces.ts`, `packages/platform/src/web.ts`, `packages/core` e `packages/ui` **NUNCA** importam `@tauri-apps/*`. Somente `packages/platform/src/desktop.ts` e `apps/desktop` acessam Tauri IPC.
2. **TypeScript `strict: true`** em todos os pacotes TS (`noUncheckedIndexedAccess: true`, zero `any` implícito).
3. **Interoperabilidade criptográfica Rust ↔ TypeScript**:
   - Canonical JSON: chaves de objeto ordenadas lexicograficamente por código UTF-16/UTF-8 (ASCII), sem espaços insignificantes.
   - Vetores compartilhados em `packages/protocol/test-vectors/canonical-v1.json` verificados tanto por `cargo test` quanto por `npm test`.
4. **Preservação integral das funcionalidades do RiDisc**:
   - Tema padrão `OLED Puro` + 6 temas + cores livres + planos de fundo independentes (Chamada & Chats, 100% local) + acabamento **Apple Liquid Glass** + **Modo de Desempenho**.
   - Áudio Estúdio HD 256 kbps estéreo + **GTCRN Neural WASM SIMD** (carregamento sob demanda ao entrar em voz; processamento único reutilizado para todos os peers).
   - Transmissão de tela até **120fps por GPU** (H264 Baseline `4200`, 0 ms playout buffer, tela inteira Windows, áudio do sistema, prévia integrada no próprio card do participante, nunca abre automaticamente).
   - Chat `#geral` + **Chat Privado (DM)** + mensagens de áudio Opus + apagar próprias mensagens + envio de arquivos até **4 GB** por DataChannel binário + limite de nome de **16 caracteres**.
   - Novas capacidades descentralizadas: Identidade Ed25519 (DPAPI no Windows) + exportação/importação criptografada, **Salas por senha sem servidor central** (tópico/chave derivada HMAC-SHA256, com entrada direta automática por senha, `#geral`, voz e Chat Privado/DM), Sinalização WebRTC via libp2p, Relay voluntário opt-in com limites, Painel de Diagnóstico completo (PeerID, conexões diretas vs retransmitidas, AutoNAT/DHT/mDNS, latência/jitter/perda/bitrate, GTCRN, CPU/RAM reais, aviso de privacidade de IP P2P), Bandeja do Windows, Autostart opcional e Notificações nativas. *(Nota: os recursos "Comunidade", sistema de convites, lista de amigos/adicionar pessoas e QR Code foram removidos da UI e da superfície IPC a pedido do usuário; o fluxo volta a ser direto apenas colocando a senha da sala e entrando automaticamente.)*

## 3. Protocolo v1 (`PROTOCOL_VERSION = 1`)

### 3.1 Identidade & Perfil
```ts
export interface LocalProfile {
  peerId: string;
  publicKeyHex: string; // 64 hex chars (Ed25519 32 bytes)
  name: string;         // 1..16 chars
  color: string;        // #rrggbb
  avatar: string | null; // data:image/(webp|jpeg|png);base64,... <= 60KB
  updatedAt: number;
}

export interface LocalIdentityInfo {
  peerId: string;
  publicKeyHex: string;
  profile: LocalProfile;
  listenAddrs: string[];
  dpapiProtected: boolean;
}
```

### 3.2 Amigos & Bloqueio
```ts
export type FriendStatus = 'pending_in' | 'pending_out' | 'accepted' | 'blocked';

export interface FriendRecord {
  peerId: string;
  publicKeyHex: string;
  name: string;
  color: string;
  avatar: string | null;
  status: FriendStatus;
  knownAddrs: string[];
  online: boolean;
  lastSeen: number;
  updatedAt: number;
}
```

### 3.3 Comunidades, Canais, Cargos & Presença
```ts
export type MemberRole = 'owner' | 'admin' | 'moderator' | 'member';
export type ChannelKind = 'text' | 'voice';

export interface ChannelRecord {
  id: string;
  communityId: string;
  name: string;
  kind: ChannelKind;
  createdAt: number;
}

export interface CommunitySummary {
  id: string;
  name: string;
  description: string;
  ownerPeerId: string;
  ownerPublicKeyHex: string;
  myRole: MemberRole;
  isPasswordRoom: boolean;
  channels: ChannelRecord[];
  createdAt: number;
  updatedAt: number;
}

export interface PeerPresence {
  peerId: string;
  publicKeyHex?: string;
  name: string;
  color: string;
  avatar: string | null;
  communityId: string | null;
  voiceChannel: string | null;
  muted: boolean;
  deafened: boolean;
  screenSharing: boolean;
  micAvailable: boolean;
  online: boolean;
  connectionType: 'direct' | 'relayed' | 'lan' | 'unknown';
  rttMs: number | null;
  stateSeq: number;
  lastSeen: number;
}
```

### 3.4 Mensagens, Áudio, Arquivos & Convites
```ts
export interface ChatAudioPayload {
  dataUrl: string;
  duration: number;
  peaks: number[];
}

export interface ChatFileMeta {
  id: string;
  name: string;
  size: number;
  mime: string;
  ownerPeerId: string;
}

export interface ChatReplyRef {
  id: string;
  name: string;
  text: string;
}

export interface ChatMessage {
  id: string;
  channelId: string;
  communityId: string | null;
  peerId: string;
  toPeerId: string | null;
  name: string;
  color: string;
  avatar: string | null;
  text: string;
  image: string | null;
  audio: ChatAudioPayload | null;
  file: ChatFileMeta | null;
  replyTo: ChatReplyRef | null;
  reactions: Record<string, string[]>;
  ts: number;
  updatedAt?: number;
  deleted?: boolean;
  signatureHex?: string;
  verified?: boolean;
  pendingSync?: boolean;
}

export interface SignedInvite {
  version: 1;
  inviteCode: string;       // ridisc://invite/<base64url>
  issuerPeerId: string;
  issuerPublicKeyHex: string;
  issuerName: string;
  addrs: string[];
  communityId: string | null;
  communityName: string | null;
  issuedAt: number;
  expiresAt: number;
  signatureHex: string;
}
```

### 3.5 Diagnóstico, Relay P2P & Comportamento Windows
```ts
export interface RelayConfig {
  enabled: boolean;          // Ativo por padrão (true) com limites otimizados
  maxCircuits: number;       // padrão: 16
  maxBandwidthKbps: number;  // padrão: 4096
}

export interface AppBehaviorConfig {
  minimizeToTray: boolean;
  autostart: boolean;
  performanceMode: boolean;
}

export interface PeerConnectionDiagnostic {
  peerId: string;
  name: string;
  transport: 'quic' | 'tcp' | 'relayed' | 'webrtc' | 'unknown';
  direct: boolean;
  rttMs: number | null;
  addrs: string[];
}

export interface DiagnosticsSnapshot {
  platform: 'desktop' | 'web';
  localPeerId: string;
  listenAddrs: string[];
  externalAddrs: string[];
  natStatus: 'public' | 'private' | 'unknown';
  mdnsActive: boolean;
  dhtPeersCount: number;
  connectedPeersCount: number;
  directConnections: number;
  relayedConnections: number;
  relayOptIn: RelayConfig;
  alternateRoutesAvailable: boolean;
  processRamMb: number | null;
  processCpuPct: number | null;
  uptimeSecs: number;
  peers: PeerConnectionDiagnostic[];
  recentErrors: string[];
}
```

## 4. Comandos Tauri IPC (`apps/desktop/src-tauri/src/commands.rs` ↔ `packages/platform/src/desktop.ts`)

Todos os payloads usam `camelCase` via `#[serde(rename_all = "camelCase")]` (27 comandos ativos: 21 comandos core P2P + 6 comandos de captura nativa Windows DXGI/PrintWindow/GDI/WASAPI; `create_community`, `create_channel`, `set_member_role`, `moderate_member`, `get_friends`, `add_friend`, `respond_friend_request`, `set_user_blocked`, `join_by_invite` e `create_invite` foram removidos):
- `get_identity`
- `update_profile`
- `export_identity`
- `import_identity`
- `list_communities` *(retorna registros internos; a UI usa salas por senha `isPasswordRoom: true`)*
- `join_community_by_password`
- `list_messages`
- `send_chat_message`
- `delete_chat_message`
- `toggle_reaction`
- `send_typing`
- `send_rtc_signal`
- `update_voice_state`
- `get_peers`
- `dial_peer`
- `set_relay_opt_in`
- `get_app_behavior`
- `set_app_behavior`
- `get_diagnostics`
- `send_native_notification`
- `trigger_reconnect`
- `list_native_screens`
- `list_native_windows`
- `start_native_screen_capture`
- `read_native_screen_frame`
- `read_native_screen_audio`
- `stop_native_screen_capture`

Eventos push Tauri (`app.emit(...)`):
- `ridisc://peer-updated`
- `ridisc://peer-offline`
- `ridisc://message`
- `ridisc://message-deleted`
- `ridisc://message-reaction`
- `ridisc://typing`
- `ridisc://rtc-signal`
- `ridisc://friend-updated`
- `ridisc://community-updated`
- `ridisc://network-status`
- `ridisc://tray-action`
