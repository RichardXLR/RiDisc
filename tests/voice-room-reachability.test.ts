import { describe, expect, it } from 'vitest';
import { RoomPeerReachability } from '../packages/ui/src/controllers/room-peer-reachability.js';

describe('voice room with three participants', () => {
  it('keeps each remote peer reachable through its remaining discovery transport during negotiation', () => {
    const room = new RoomPeerReachability();
    room.seen('guest-a', 'rendezvous');
    room.seen('guest-a', 'bridge');
    room.seen('guest-b', 'bridge');

    expect(room.lostSource('guest-a', 'bridge', false)).toBe(false);
    expect(room.lostSource('guest-b', 'bridge', false)).toBe(true);
    expect(room.lostSource('guest-a', 'rendezvous', false)).toBe(true);
  });

  it('preserves connected media through discovery timeouts and returning presence', () => {
    const room = new RoomPeerReachability();
    room.seen('guest-a', 'bridge');
    room.seen('guest-b', 'rendezvous');
    expect(room.lostSource('guest-a', 'bridge', true)).toBe(false);
    expect(room.lostSource('guest-b', 'rendezvous', true)).toBe(false);
    expect(room.reliesOnRtc('guest-a')).toBe(true);
    expect(room.reliesOnRtc('guest-b')).toBe(true);

    room.seen('guest-a', 'rendezvous');
    expect(room.reliesOnRtc('guest-a')).toBe(false);
    expect(room.reliesOnRtc('guest-b')).toBe(true);
    room.forget('guest-b');
    expect(room.reliesOnRtc('guest-b')).toBe(false);
    expect(room.lostSource('guest-a', 'bridge', false)).toBe(false);
  });

  it('drops old transport state after an explicit departure or room switch', () => {
    const room = new RoomPeerReachability();
    for (const id of ['guest-a', 'guest-b']) {
      room.seen(id, 'bridge');
      room.seen(id, 'rendezvous');
    }
    room.forget('guest-a');
    expect(room.lostSource('guest-a', 'rendezvous', false)).toBe(true);
    expect(room.lostSource('guest-b', 'rendezvous', false)).toBe(false);
    room.clear();
    expect(room.lostSource('guest-b', 'rendezvous', false)).toBe(true);
  });
});
