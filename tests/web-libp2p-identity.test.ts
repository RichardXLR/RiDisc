import { describe, expect, it, vi } from 'vitest';
import { createLibp2p } from 'libp2p';
import { webSockets } from '@libp2p/websockets';
import { identify } from '@libp2p/identify';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import { generateEd25519KeyPair, hexToBytes } from '@ridisc/protocol';
import { createWebLibp2pNode, DIRECT_PROTOCOL } from '../packages/platform/src/web-libp2p.js';

// Node runs the real libp2p identity and lifecycle with its WebSocket transport.
// This test does not need the browser WebRTC transport's native Node bindings.
vi.mock('@libp2p/webrtc', () => ({ webRTC: () => { throw new Error('unexpected WebRTC transport'); } }));

describe('browser libp2p identity', () => {
  it('uses the room profile PeerId both initially and after starting again', async () => {
    const profile = await generateEd25519KeyPair();
    for (let attempt = 0; attempt < 2; attempt++) {
      const node = await createWebLibp2pNode({ localPeerId: profile.peerId }, hexToBytes(profile.seedHex));
      try {
        expect(node.peerId).toBe(profile.peerId);
      } finally {
        await node.stop();
      }
    }
  });

  it('addresses two connected guests by their admitted IDs on separate local WebSocket streams', async () => {
    const host = await createLibp2p({
      addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] },
      transports: [webSockets()], connectionEncrypters: [noise()], streamMuxers: [yamux()],
      services: { identify: identify({ protocolPrefix: 'ridisc' }) },
    });
    const guests = [];
    const received = new Map<string, string[]>();
    try {
      for (let i = 0; i < 2; i++) {
        const id = await generateEd25519KeyPair();
        const messages: string[] = [];
        received.set(id.peerId, messages);
        const guest = await createWebLibp2pNode({
          localPeerId: id.peerId,
          onDirectMessage: (from, msg) => {
            if (msg.kind === 'rtc_signal') messages.push(from + '/' + msg.data.type);
          },
        }, hexToBytes(id.seedHex));
        guests.push(guest);
        const result = await guest.dialMultiaddr(host.getMultiaddrs()[0]!.toString());
        expect(result.ok, result.error).toBe(true);
      }
      await vi.waitFor(() => expect(host.getConnections()).toHaveLength(2));
      await Promise.all(host.getConnections().map(async connection => {
        const target = connection.remotePeer.toString();
        expect(received.has(target)).toBe(true);
        const stream = await host.dialProtocol(connection.remotePeer, DIRECT_PROTOCOL);
        stream.send(new TextEncoder().encode(JSON.stringify({
          kind: 'rtc_signal', community_id: 'room', data: { type: target },
        })));
        await stream.close();
        const response = [];
        for await (const chunk of stream) response.push(...chunk.subarray());
        expect(JSON.parse(new TextDecoder().decode(Uint8Array.from(response))).ok).toBe(true);
      }));
      for (const [peerId, messages] of received) {
        expect(messages).toEqual([host.peerId.toString() + '/' + peerId]);
      }
    } finally {
      await Promise.all(guests.map(guest => guest.stop()));
      await host.stop();
    }
  });
});
