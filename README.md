# RiDisc

RiDisc is a peer-to-peer app for voice, video, screen sharing, chat, and file transfer. The Windows desktop build uses Tauri 2 and Rust. The web build is a static PWA. Media and chat go directly between people in the same room.

- **Web PWA (static, zero backend servers):** [https://ridisc.pages.dev](https://ridisc.pages.dev)
- **Windows Desktop App:** Native Rust + Tauri 2 application with GPU-accelerated Zero-Copy screen capture/encoding (AMD AMF, NVIDIA NVENC, Intel Quick Sync, and universal software/WebView2 fallback) and WASAPI application audio isolation.

## Key Features

- **100% Decentralized P2P Architecture:** Direct peer-to-peer audio, video, screen streaming, text chat, and file transfers (up to 4 GB) with zero mandatory central servers.
- **Zero-Bypass Room Entry Approval:** Password-protected private rooms with cryptographic Ed25519 + ephemeral ECDH P-256 admission grants. Joining peers remain in a waiting room until explicitly approved by the room owner.
- **High-Fidelity Voice & Neural Noise Suppression:** Opus HD audio up to 256 kbps paired with local **GTCRN** neural noise suppression (ONNX / WASM SIMD) and WASAPI loopback audio isolation on Windows.
- **Conversation search:** Use the magnifier or Ctrl/Cmd+F while focused in chat. Search by author or word prefixes, with or without accents. The newest 50 matches are shown. Select a loaded message to jump to it. Older matches display their full text.
- **Private drafts:** Text stays in memory per conversation until leaving the room. Switching conversations clears pending attachments and replies. History and drafts are discarded on exit.
- **Native Desktop Streaming Engine (v2.1.0):** Direct3D 11 / DXGI Desktop Duplication + Media Foundation hardware encoding (AMF, NVENC, QSV) + native Str0m WebRTC pipeline supporting 720p/1080p/1440p/4K at 30–60 FPS.
- **Cross-Platform Interop:** Seamless P2P calls and screen sharing across Windows Desktop, Web (Chrome/Edge/Firefox/Safari), Android, and iOS.
- **Privacy by Design:** Local-only Ed25519 cryptographic identity, local storage (SQLite on Desktop, IndexedDB on Web), encrypted identity backup portability (AES-256-GCM), and zero telemetry or analytics. See [PRIVACY.md](PRIVACY.md).

## Architecture

```text
apps/
  desktop/          # Tauri 2 + Rust native desktop app (Windows)
  web/              # 100% static Web PWA (Cloudflare Pages)
crates/
  core/             # Rust identity, crypto, SQLite storage, protocol validation
  network/          # Rust libp2p networking & decentralized discovery
packages/
  protocol/         # Shared TypeScript protocol schemas & room admission crypto
  platform/         # Platform abstraction bridge (Desktop IPC / Web)
  core/             # WebRTC mesh, audio engine, GTCRN, file transfer, rendezvous
  ui/               # Shared Liquid Glass UI & controllers
tests/              # Vitest automated security, protocol, and regression suites
```

## Building from Source

### Prerequisites

- **Node.js 20+** and `npm`
- **Rust stable toolchain** (`rustup`)
- On Windows Desktop builds: **Microsoft C++ Build Tools (MSVC)** and **WebView2 Runtime**

### Commands

```bash
# Install JavaScript/TypeScript dependencies
npm ci

# Typecheck all workspaces
npm run typecheck

# Run all TypeScript unit/integration/security tests
npm run test:ts

# Run all Rust workspace tests
cargo test --workspace

# Test the built PWA, WebRTC audio, ICE restart and binary transfers locally.
# Uses installed Chrome with synthetic media. Set RIDISC_BROWSER=msedge to use Edge.
npm run test:browser

# Build the static Web PWA
npm run build:web

# Build the Windows Desktop executable + NSIS installer
npm run tauri:build
```

## Code Signing Policy

Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

- Full signing governance, roles, and build provenance details: [CODE_SIGNING_POLICY.md](CODE_SIGNING_POLICY.md)
- Privacy policy: [PRIVACY.md](PRIVACY.md)
- Maintainer setup guide for GitHub Releases & SignPath: [docs/GITHUB_SIGNPATH_SETUP.md](docs/GITHUB_SIGNPATH_SETUP.md)

## License

RiDisc is open-source software licensed under the [MIT License](LICENSE).
