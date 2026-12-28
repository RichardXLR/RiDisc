export type DiscoverySource = 'bridge' | 'rendezvous';

/** Each discovery transport can go offline independently of the active call. */
export class RoomPeerReachability {
  private readonly sourcesByPeer = new Map<string, Set<DiscoverySource>>();

  seen(peerId: string, source: DiscoverySource): void {
    const sources = this.sourcesByPeer.get(peerId) ?? new Set<DiscoverySource>();
    sources.add(source);
    this.sourcesByPeer.set(peerId, sources);
  }

  lostSource(peerId: string, source: DiscoverySource, rtcConnected: boolean): boolean {
    const sources = this.sourcesByPeer.get(peerId) ?? new Set<DiscoverySource>();
    sources.delete(source);
    if (sources.size > 0) return false;
    if (rtcConnected) {
      this.sourcesByPeer.set(peerId, sources);
      return false;
    }
    this.forget(peerId);
    return true;
  }

  reliesOnRtc(peerId: string): boolean {
    return this.sourcesByPeer.get(peerId)?.size === 0;
  }

  forget(peerId: string): void {
    this.sourcesByPeer.delete(peerId);
  }

  clear(): void {
    this.sourcesByPeer.clear();
  }
}
