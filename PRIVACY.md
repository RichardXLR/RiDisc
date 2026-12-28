# Privacy Policy — RiDisc

**Effective Date:** 2026-04-01

RiDisc is an open-source, decentralized peer-to-peer (P2P) communication application. Protecting user privacy is a core architectural principle of the project.

## 1. Zero Telemetry and Zero Central Data Collection

- RiDisc **does not** include analytics, telemetry, crash-reporting trackers, advertising SDKs, or user tracking of any kind.
- RiDisc **does not** operate central servers that store your messages, voice calls, video streams, screen shares, files, or account profiles.
- Your cryptographic identity (Ed25519 key pair), preferences, and local chat history are stored strictly on your own device (local SQLite database on Windows Desktop; local IndexedDB/storage in the Web PWA).

## 2. Peer-to-Peer Network Connections

When you explicitly create or join a room:

- **Direct P2P Media & Data:** Voice, webcam video, screen sharing, chat messages, and file transfers flow directly between participants in the same room via encrypted WebRTC / libp2p connections.
- **IP Address Visibility:** As with any direct peer-to-peer WebRTC connection, establishing direct connectivity exchanges network transport candidates (IP addresses and ports) with peers participating in the same room. Users who wish to hide their direct IP address may configure their own optional TURN relay server inside Diagnostics settings.
- **Room Entry Approval:** Joining a password-protected room sends only the requested display name, optional avatar, and public peer identity to the room owner for explicit admission approval before room access is granted.

## 3. Device Permissions

RiDisc accesses hardware devices strictly on user action:

- **Microphone:** Accessed only when joining a voice call or explicitly running the microphone test.
- **Camera:** Accessed only when you click the camera button.
- **Screen / Window Capture & Application Audio:** Accessed only when you explicitly start a screen share.

## 4. Third-Party Links and Updates

- Clicking external links (such as social links or repository pages) opens them in your default browser under that website's own privacy policy.
- Official Windows Desktop releases are downloaded directly from GitHub Releases. The Web PWA is served statically via Cloudflare Pages (`ridisc.pages.dev`).

## 5. Contact

For privacy questions or security concerns, please open an issue or security advisory on the official RiDisc GitHub repository.
