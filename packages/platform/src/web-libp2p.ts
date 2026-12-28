// Lazy-loaded Browser js-libp2p Node (pure browser runtime, zero desktop-SDK imports)
// Loaded EXCLUSIVELY via dynamic `await import('./web-libp2p.js')` when joining a room
// or dialing a browser-compatible multiaddr, and stopped cleanly on room exit to keep idle RAM < 100 MB.
//
// Wire-compatible with Windows desktop `rust-libp2p`:
// - Security: Noise (@chainsafe/libp2p-noise)
// - Stream Muxer: Yamux (@chainsafe/libp2p-yamux)
// - Identify: protocolPrefix 'ridisc' (/ridisc/id/1.0.0), agentVersion 'ridisc-web/2.1.0'
// - Direct Protocol: /ridisc/direct/1.0.0 (JSON request/response with protoVer = 1)

import { createLibp2p, type Libp2p } from 'libp2p';
import { generateKeyPairFromSeed } from '@libp2p/crypto/keys';
import { webSockets } from '@libp2p/websockets';
import { webRTC } from '@libp2p/webrtc';
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2';
import { identify } from '@libp2p/identify';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import { multiaddr } from '@multiformats/multiaddr';
import {
  PROTOCOL_VERSION,
  type PeerTransport,
  type RtcSignalPayload,
} from '@ridisc/protocol';

export const DIRECT_PROTOCOL = '/ridisc/direct/1.0.0';
export const IDENTIFY_PROTOCOL_PREFIX = 'ridisc';
export const AGENT_VERSION = 'ridisc-web/2.1.0';
const MAX_DIRECT_FRAME_BYTES = 512 * 1024;
const DIAL_TIMEOUT_MS = 10_000;

const BROWSER_COMPATIBLE_SEGMENT_RE =
  /(?:^|\/)(?:ws|wss|webrtc|webrtc-direct|p2p-circuit|webtransport)(?:\/|$)/i;

export type WebLibp2pDirectMessage =
  | {
      kind: 'handshake';
      protoVer: number;
      peerId: string;
      agent?: string;
    }
  | {
      kind: 'rtc_signal';
      protoVer?: number;
      community_id?: string | null;
      data: RtcSignalPayload;
    }
  | {
      kind: 'typing';
      protoVer?: number;
      channel_id: string;
      community_id?: string | null;
      name: string;
      typing: boolean;
      ts: number;
    }
  | {
      kind: 'signed_event';
      protoVer?: number;
      event: Record<string, unknown>;
    }
  | {
      kind: 'presence_push';
      protoVer?: number;
      payload: Record<string, unknown>;
      signature_hex: string;
    };

export interface WebLibp2pPeerInfo {
  peerId: string;
  addrs: string[];
  direct: boolean;
  transport: PeerTransport;
}

export interface WebLibp2pDialResult {
  ok: boolean;
  peerId?: string;
  error?: string;
}

export interface WebLibp2pCallbacks {
  localPeerId: string;
  onPeerConnected?: (info: WebLibp2pPeerInfo) => void;
  onPeerDisconnected?: (peerId: string) => void;
  onDirectMessage?: (fromPeerId: string, msg: WebLibp2pDirectMessage) => void;
  onError?: (message: string) => void;
}

export interface WebLibp2pHandle {
  readonly peerId: string;
  isStarted(): boolean;
  getListenAddrs(): string[];
  getConnectedPeers(): WebLibp2pPeerInfo[];
  dialMultiaddr(addr: string, signal?: AbortSignal): Promise<WebLibp2pDialResult>;
  sendDirect(peerIdOrAddr: string, msg: WebLibp2pDirectMessage, signal?: AbortSignal): Promise<boolean>;
  stop(): Promise<void>;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const EMPTY_BYTES = new Uint8Array(0);
const INVALID_PAYLOAD_ACK = textEncoder.encode(
  JSON.stringify({
    kind: 'ack',
    ok: false,
    error: 'invalid payload',
    protoVer: PROTOCOL_VERSION,
  })
);

/**
 * Returns true ONLY for multiaddrs reachable from a browser sandbox
 * (/ws, /wss, /webrtc, /webrtc-direct, /p2p-circuit, /webtransport).
 * Prevents browsers from ever attempting raw TCP or raw UDP/QUIC dials.
 */
export function isBrowserDialableMultiaddr(addr: string): boolean {
  if (typeof addr !== 'string') return false;
  const trimmed = addr.trim();
  if (!trimmed.startsWith('/') || trimmed.length < 4 || /\s/.test(trimmed)) {
    return false;
  }
  return BROWSER_COMPATIBLE_SEGMENT_RE.test(trimmed);
}

export function classifyMultiaddrTransport(addr: string): PeerTransport {
  const lower = addr.toLowerCase();
  if (lower.includes('/p2p-circuit')) return 'relayed';
  if (lower.includes('/webrtc')) return 'webrtc';
  if (lower.includes('/webtransport') || lower.includes('/quic')) return 'quic';
  if (lower.includes('/ws') || lower.includes('/wss') || lower.includes('/tcp/')) return 'tcp';
  return 'unknown';
}

function concatUint8Arrays(chunks: readonly Uint8Array[], totalLength: number): Uint8Array {
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export type ReadableLibp2pStream = AsyncIterable<Uint8Array | { subarray(): Uint8Array }> & {
  abort?: (err: Error) => void;
};

export async function readStreamBytes(
  stream: ReadableLibp2pStream,
  maxBytes: number,
  signal?: AbortSignal
): Promise<Uint8Array | null> {
  const abortStream = (err: Error): void => {
    try {
      stream.abort?.(err);
    } catch {
      // ignore
    }
  };

  if (signal?.aborted) {
    const err =
      signal.reason instanceof Error
        ? signal.reason
        : new Error(String(signal.reason ?? 'libp2p stream read aborted'));
    abortStream(err);
    throw err;
  }

  let onAbort: (() => void) | null = null;
  const abortPromise = signal
    ? new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          const err =
            signal.reason instanceof Error
              ? signal.reason
              : new Error(String(signal.reason ?? 'libp2p stream read timed out'));
          abortStream(err);
          reject(err);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      })
    : null;

  const iterator = stream[Symbol.asyncIterator]();
  let first: Uint8Array | null = null;
  let chunks: Uint8Array[] | null = null;
  let total = 0;
  try {
    while (true) {
      const nextPromise = iterator.next();
      if (abortPromise) {
        void nextPromise.catch(() => {});
      }
      const result = abortPromise
        ? await Promise.race([nextPromise, abortPromise])
        : await nextPromise;
      if (result.done) break;
      const raw = result.value;
      const chunk = raw instanceof Uint8Array ? raw : raw.subarray();
      total += chunk.byteLength;
      if (total > maxBytes) {
        abortStream(new Error(`libp2p direct frame exceeded ${maxBytes} bytes`));
        return null;
      }
      if (first === null) {
        first = chunk;
      } else {
        if (chunks === null) chunks = [first];
        chunks.push(chunk);
      }
    }
    if (first === null) return EMPTY_BYTES;
    if (chunks === null) return first;
    return concatUint8Arrays(chunks, total);
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
    if (signal?.aborted && typeof iterator.return === 'function') {
      void Promise.resolve(iterator.return()).catch(() => {});
    }
  }
}

function createTimeoutSignal(ms: number, parent?: AbortSignal): { signal: AbortSignal; clear: () => void } {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('libp2p operation timed out')), ms);
  const onParentAbort = (): void => {
    ctrl.abort(parent?.reason);
  };
  if (parent) {
    if (parent.aborted) {
      ctrl.abort(parent.reason);
    } else {
      parent.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  return {
    signal: ctrl.signal,
    clear: () => {
      clearTimeout(timer);
      parent?.removeEventListener('abort', onParentAbort);
    },
  };
}

export async function createWebLibp2pNode(
  callbacks: WebLibp2pCallbacks,
  identitySeed: Uint8Array
): Promise<WebLibp2pHandle> {
  const hasWebRtc = typeof RTCPeerConnection === 'function';
  const privateKey = await generateKeyPairFromSeed('Ed25519', identitySeed)
    .finally(() => identitySeed.fill(0));
  if (privateKey.publicKey.toString() !== callbacks.localPeerId) {
    throw new Error('A identidade de transporte não corresponde ao perfil local.');
  }

  const node: Libp2p = await createLibp2p({
    privateKey,
    start: false,
    nodeInfo: {
      name: 'ridisc-web',
      version: '2.1.0',
      userAgent: AGENT_VERSION,
    },
    addresses: {
      listen: hasWebRtc ? ['/p2p-circuit', '/webrtc'] : [],
    },
    transports: [
      webSockets(),
      ...(hasWebRtc ? [webRTC()] : []),
      circuitRelayTransport(),
    ],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    connectionManager: {
      maxConnections: 48,
    },
    services: {
      identify: identify({
        protocolPrefix: IDENTIFY_PROTOCOL_PREFIX,
      }),
    },
  });

  const buildPeerSnapshot = (): WebLibp2pPeerInfo[] => {
    const byPeer = new Map<string, WebLibp2pPeerInfo>();
    for (const conn of node.getConnections()) {
      const pid = conn.remotePeer.toString();
      const addrStr = conn.remoteAddr.toString();
      const transport = classifyMultiaddrTransport(addrStr);
      const direct = transport !== 'relayed';
      const existing = byPeer.get(pid);
      if (!existing) {
        byPeer.set(pid, {
          peerId: pid,
          addrs: [addrStr],
          direct,
          transport,
        });
      } else {
        if (!existing.addrs.includes(addrStr)) {
          existing.addrs.push(addrStr);
        }
        if (direct && !existing.direct) {
          existing.direct = true;
          existing.transport = transport;
        }
      }
    }
    return Array.from(byPeer.values());
  };

  const okAckBytes = textEncoder.encode(
    JSON.stringify({
      kind: 'ack',
      ok: true,
      error: null,
      protoVer: PROTOCOL_VERSION,
      peerId: callbacks.localPeerId,
    })
  );
  const connectedPeerMap = new Map<string, import('@libp2p/interface').PeerId>();

  // Register /ridisc/direct/1.0.0 protocol handler (handshake + version negotiation + direct signals)
  await node.handle(
    DIRECT_PROTOCOL,
    async (stream, connection) => {
      const remotePeerId = connection.remotePeer.toString();
      const timeout = createTimeoutSignal(DIAL_TIMEOUT_MS);
      try {
        const bytes = await readStreamBytes(stream, MAX_DIRECT_FRAME_BYTES, timeout.signal);
        if (!bytes || bytes.byteLength === 0) {
          await stream.close({ signal: timeout.signal });
          return;
        }

        const parsed: unknown = JSON.parse(textDecoder.decode(bytes));
        if (!parsed || typeof parsed !== 'object') {
          stream.send(INVALID_PAYLOAD_ACK);
          await stream.close({ signal: timeout.signal });
          return;
        }

        const msg = parsed as WebLibp2pDirectMessage & { protoVer?: number };
        if (typeof msg.protoVer === 'number' && msg.protoVer > PROTOCOL_VERSION) {
          stream.send(
            textEncoder.encode(
              JSON.stringify({
                kind: 'ack',
                ok: false,
                error: `unsupported protocol version ${msg.protoVer}`,
                protoVer: PROTOCOL_VERSION,
              })
            )
          );
          await stream.close({ signal: timeout.signal });
          return;
        }

        if (typeof msg.kind === 'string') {
          callbacks.onDirectMessage?.(remotePeerId, msg);
        }

        stream.send(okAckBytes);
        await stream.close({ signal: timeout.signal });
      } catch (err) {
        try {
          stream.abort(err instanceof Error ? err : new Error(String(err)));
        } catch {
          // ignore
        }
      } finally {
        timeout.clear();
      }
    },
    {
      maxInboundStreams: 32,
      maxOutboundStreams: 32,
      runOnLimitedConnection: true,
    }
  );

  const onPeerConnect = (ev: CustomEvent<import('@libp2p/interface').PeerId>): void => {
    const pid = ev.detail.toString();
    connectedPeerMap.set(pid, ev.detail);
    const conns = node.getConnections(ev.detail);
    const addrs = conns.map((c) => c.remoteAddr.toString());
    const transport = addrs[0] ? classifyMultiaddrTransport(addrs[0]) : 'unknown';
    callbacks.onPeerConnected?.({
      peerId: pid,
      addrs,
      direct: transport !== 'relayed',
      transport,
    });
  };

  const onPeerDisconnect = (ev: CustomEvent<import('@libp2p/interface').PeerId>): void => {
    const pid = ev.detail.toString();
    connectedPeerMap.delete(pid);
    callbacks.onPeerDisconnected?.(pid);
  };

  node.addEventListener('peer:connect', onPeerConnect);
  node.addEventListener('peer:disconnect', onPeerDisconnect);

  await node.start();

  const sendDirectInternal = async (
    target: ReturnType<typeof multiaddr> | import('@libp2p/interface').PeerId,
    msg: WebLibp2pDirectMessage,
    signal?: AbortSignal
  ): Promise<boolean> => {
    if (node.status !== 'started') return false;
    const timeout = createTimeoutSignal(DIAL_TIMEOUT_MS, signal);
    let stream: Awaited<ReturnType<typeof node.dialProtocol>> | null = null;
    try {
      stream = await node.dialProtocol(target, DIRECT_PROTOCOL, {
        signal: timeout.signal,
        runOnLimitedConnection: true,
      });
      const wirePayload = {
        protoVer: PROTOCOL_VERSION,
        ...msg,
      };
      stream.send(textEncoder.encode(JSON.stringify(wirePayload)));
      await stream.close({ signal: timeout.signal });
      // Drain ack response best-effort with bounded timeout; abort stalled streams to prevent hangs/leaks
      const ackTimeout = createTimeoutSignal(Math.min(2500, DIAL_TIMEOUT_MS), timeout.signal);
      try {
        await readStreamBytes(stream, 64 * 1024, ackTimeout.signal);
      } catch (ackErr) {
        try {
          stream.abort(ackErr instanceof Error ? ackErr : new Error(String(ackErr)));
        } catch {
          // ignore
        }
        if (signal?.aborted) return false;
      } finally {
        ackTimeout.clear();
      }
      return true;
    } catch (err) {
      if (stream) {
        try {
          stream.abort(err instanceof Error ? err : new Error(String(err)));
        } catch {
          // ignore
        }
      }
      return false;
    } finally {
      timeout.clear();
    }
  };

  return {
    peerId: node.peerId.toString(),
    isStarted(): boolean {
      return node.status === 'started';
    },
    getListenAddrs(): string[] {
      if (node.status !== 'started') return [];
      return node.getMultiaddrs().map((ma) => ma.toString());
    },
    getConnectedPeers(): WebLibp2pPeerInfo[] {
      if (node.status !== 'started') return [];
      return buildPeerSnapshot();
    },
    async dialMultiaddr(addr: string, signal?: AbortSignal): Promise<WebLibp2pDialResult> {
      const trimmed = addr.trim();
      if (!isBrowserDialableMultiaddr(trimmed)) {
        const errMsg =
          'Endereço não suportado pelo navegador (TCP/UDP raw bloqueado; requer /ws, /wss, /webrtc, /p2p-circuit ou /webtransport).';
        callbacks.onError?.(errMsg);
        return { ok: false, error: errMsg };
      }

      if (node.status !== 'started') {
        return { ok: false, error: 'Nó js-libp2p não está ativo.' };
      }

      let ma: ReturnType<typeof multiaddr>;
      try {
        ma = multiaddr(trimmed);
      } catch (err) {
        const errMsg = `Multiaddr inválido: ${err instanceof Error ? err.message : String(err)}`;
        callbacks.onError?.(errMsg);
        return { ok: false, error: errMsg };
      }

      const timeout = createTimeoutSignal(DIAL_TIMEOUT_MS, signal);
      try {
        const conn = await node.dial(ma, { signal: timeout.signal });
        const remotePeerId = conn.remotePeer.toString();

        // Best-effort protocol version handshake on /ridisc/direct/1.0.0
        void sendDirectInternal(
          conn.remotePeer,
          {
            kind: 'handshake',
            protoVer: PROTOCOL_VERSION,
            peerId: callbacks.localPeerId,
            agent: AGENT_VERSION,
          },
          signal
        );

        return { ok: true, peerId: remotePeerId };
      } catch (err) {
        const errMsg = `Falha ao conectar via js-libp2p (${trimmed}): ${
          err instanceof Error ? err.message : String(err)
        }`;
        callbacks.onError?.(errMsg);
        return { ok: false, error: errMsg };
      } finally {
        timeout.clear();
      }
    },
    async sendDirect(
      peerIdOrAddr: string,
      msg: WebLibp2pDirectMessage,
      signal?: AbortSignal
    ): Promise<boolean> {
      if (node.status !== 'started') return false;
      if (peerIdOrAddr.startsWith('/')) {
        if (!isBrowserDialableMultiaddr(peerIdOrAddr)) return false;
        try {
          return await sendDirectInternal(multiaddr(peerIdOrAddr), msg, signal);
        } catch {
          return false;
        }
      }
      const cachedPeer = connectedPeerMap.get(peerIdOrAddr);
      if (cachedPeer) {
        return sendDirectInternal(cachedPeer, msg, signal);
      }
      const existing = node.getConnections().find((c) => c.remotePeer.toString() === peerIdOrAddr);
      if (!existing) return false;
      connectedPeerMap.set(peerIdOrAddr, existing.remotePeer);
      return sendDirectInternal(existing.remotePeer, msg, signal);
    },
    async stop(): Promise<void> {
      connectedPeerMap.clear();
      node.removeEventListener('peer:connect', onPeerConnect);
      node.removeEventListener('peer:disconnect', onPeerDisconnect);
      if (node.status === 'stopped') return;
      try {
        await node.unhandle(DIRECT_PROTOCOL);
      } catch {
        // ignore
      }
      try {
        await node.stop();
      } catch {
        // ignore
      }
    },
  };
}
