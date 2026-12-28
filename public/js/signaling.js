// Adaptive Vercel Serverless Signaling Client + Password Room Helpers for RiDisc
// Minimizes serverless invocations while keeping WebRTC handshakes fast (< 0.8s).

export async function createRoomWithPassword(password, roomName = '') {
  try {
    const res = await fetch('/api/signal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'create-room',
        password: String(password ?? ''),
        roomName: String(roomName ?? ''),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok && data.roomId && data.roomToken) {
      return {
        ok: true,
        roomId: data.roomId,
        roomName: data.roomName || 'Sala RiDisc',
        roomToken: data.roomToken,
      };
    }
    return {
      ok: false,
      code: data.code || null,
      error: data.error || 'Não foi possível criar a sala.',
    };
  } catch {
    return {
      ok: false,
      error: 'Erro de conexão com o servidor. Tente novamente.',
    };
  }
}

export async function joinRoomWithPassword(password) {
  try {
    const res = await fetch('/api/signal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'join-room',
        password: String(password ?? ''),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok && data.roomId && data.roomToken) {
      return {
        ok: true,
        roomId: data.roomId,
        roomName: data.roomName || 'Sala RiDisc',
        roomToken: data.roomToken,
      };
    }
    return {
      ok: false,
      code: data.code || null,
      error: data.error || 'Nenhuma sala encontrada com essa senha.',
    };
  } catch {
    return {
      ok: false,
      error: 'Erro de conexão com o servidor. Tente novamente.',
    };
  }
}

export class SignalingClient {
  constructor({
    room,
    roomName = 'Sala RiDisc',
    peerId,
    roomToken = '',
    getProfile,
    onPeers,
    onSignals,
    onMessages,
    onMeta,
    onStatus,
    onUnauthorized,
  }) {
    this.room = room;
    this.roomName = roomName || 'Sala RiDisc';
    this.peerId = peerId;
    this.roomToken = roomToken || '';
    this.getProfile = getProfile;
    this.onPeers = onPeers;
    this.onSignals = onSignals;
    this.onMessages = onMessages;
    this.onMeta = onMeta;
    this.onStatus = onStatus;
    this.onUnauthorized = onUnauthorized;

    this.sinceTs = 0;
    this.running = false;
    this.timer = null;
    this.inFlight = false;
    this.pendingPoll = false;
    this.boostUntil = 0;
    this.p2pConnectedCount = 0;
    this.consecutiveErrors = 0;
    this.serverMode = 'memory';
    this.serverRegion = 'local';
    this.lastRttMs = 0;

    this._onUnload = () => this.sendLeaveBeacon();
    this._onVisibility = () => {
      if (!document.hidden && this.running) {
        this.boost(3000);
        this.pollNow();
      }
    };
  }

  buildHeaders() {
    const headers = { 'Content-Type': 'application/json' };
    if (this.roomToken) headers['x-ridisc-token'] = this.roomToken;
    return headers;
  }

  handleUnauthorized() {
    if (!this.running) return;
    this.stop(false);
    this.onUnauthorized?.();
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.boost(6000);
    window.addEventListener('pagehide', this._onUnload);
    window.addEventListener('beforeunload', this._onUnload);
    document.addEventListener('visibilitychange', this._onVisibility);
    this.syncNow('join');
  }

  stop(sendBeacon = true) {
    this.running = false;
    clearTimeout(this.timer);
    this.timer = null;
    window.removeEventListener('pagehide', this._onUnload);
    window.removeEventListener('beforeunload', this._onUnload);
    document.removeEventListener('visibilitychange', this._onVisibility);
    if (sendBeacon) this.sendLeaveBeacon();
  }

  setP2PCount(count) {
    this.p2pConnectedCount = count;
  }

  boost(durationMs = 5000) {
    const now = Date.now();
    const wasBoosted = now < this.boostUntil;
    this.boostUntil = Math.max(this.boostUntil, now + durationMs);
    if (!wasBoosted && this.running && !this.inFlight && this.timer) {
      this.scheduleNext();
    }
  }

  computeNextInterval() {
    if (this.consecutiveErrors > 0) {
      return Math.min(10000, 1500 * Math.pow(1.6, this.consecutiveErrors));
    }
    if (Date.now() < this.boostUntil) return 260;
    if (document.hidden && !this.getProfile().voiceChannel) return 8000;
    if (this.p2pConnectedCount > 0) return 4800;
    return 2400;
  }

  scheduleNext() {
    if (!this.running) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.syncNow('sync'), this.computeNextInterval());
  }

  pollNow() {
    if (!this.running) return;
    if (this.inFlight) {
      this.pendingPoll = true;
      return;
    }
    clearTimeout(this.timer);
    this.syncNow('sync');
  }

  async syncNow(action = 'sync') {
    if (!this.running) return;
    if (this.inFlight) {
      this.pendingPoll = true;
      return;
    }
    this.inFlight = true;
    this.pendingPoll = false;
    const t0 = performance.now();

    try {
      const profile = this.getProfile();
      const res = await fetch('/api/signal', {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify({
          ...profile,
          action,
          room: this.room,
          roomName: this.roomName,
          peerId: this.peerId,
          roomToken: this.roomToken,
          since: this.sinceTs,
        }),
      });

      if (res.status === 401) {
        this.handleUnauthorized();
        return;
      }

      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      this.lastRttMs = Math.round(performance.now() - t0);
      this.consecutiveErrors = 0;

      if (data.mode) this.serverMode = data.mode;
      if (data.region) this.serverRegion = data.region;
      if (data.roomName) this.roomName = data.roomName;

      this.onMeta?.({
        mode: this.serverMode,
        region: this.serverRegion,
        rttMs: this.lastRttMs,
        roomName: this.roomName,
      });
      this.onStatus?.('online');

      if (Array.isArray(data.peers)) {
        this.onPeers?.(data.peers);
      }
      if (Array.isArray(data.signals) && data.signals.length > 0) {
        this.boost(4500);
        this.onSignals?.(data.signals);
      }
      if (Array.isArray(data.messages) && data.messages.length > 0) {
        let maxTs = this.sinceTs;
        for (const m of data.messages) {
          if (m.ts > maxTs) maxTs = m.ts;
          if (m.updatedAt && m.updatedAt > maxTs) maxTs = m.updatedAt;
        }
        this.sinceTs = maxTs;
        this.onMessages?.(data.messages);
      }
    } catch {
      this.consecutiveErrors += 1;
      this.onStatus?.('reconnecting');
    } finally {
      this.inFlight = false;
      if (this.pendingPoll && this.running) {
        this.pendingPoll = false;
        this.syncNow('sync');
      } else {
        this.scheduleNext();
      }
    }
  }

  async sendSignal(to, data) {
    this.boost(5500);
    try {
      const res = await fetch('/api/signal', {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify({
          action: 'signal',
          room: this.room,
          peerId: this.peerId,
          roomToken: this.roomToken,
          to,
          data,
        }),
      });
      if (res.status === 401) {
        this.handleUnauthorized();
        return;
      }
      if (!res.ok) return;
      const json = await res.json();
      if (Array.isArray(json.signals) && json.signals.length > 0) {
        this.onSignals?.(json.signals);
      }
    } catch {
      // Will retry via WebRTC ICE/renegotiation
    }
  }

  async sendChat(msg) {
    try {
      const res = await fetch('/api/signal', {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify({
          ...msg,
          action: 'chat',
          room: this.room,
          peerId: this.peerId,
          roomToken: this.roomToken,
        }),
      });
      if (res.status === 401) {
        this.handleUnauthorized();
      }
    } catch {
      // P2P DataChannel already delivers directly when peers are connected
    }
  }

  async sendDelete(msgId) {
    try {
      const res = await fetch('/api/signal', {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify({
          action: 'delete',
          room: this.room,
          peerId: this.peerId,
          roomToken: this.roomToken,
          msgId,
        }),
      });
      if (res.status === 401) {
        this.handleUnauthorized();
      }
    } catch {
      // P2P DataChannel already delivers directly when peers are connected
    }
  }

  async sendReaction(msgId, emoji) {
    try {
      const res = await fetch('/api/signal', {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify({
          action: 'react',
          room: this.room,
          peerId: this.peerId,
          roomToken: this.roomToken,
          msgId,
          emoji,
        }),
      });
      if (res.status === 401) {
        this.handleUnauthorized();
      }
    } catch {
      // P2P DataChannel delivers directly when connected
    }
  }

  sendLeaveBeacon() {
    if (!this.room || !this.roomToken) return;
    const payload = JSON.stringify({
      action: 'leave',
      room: this.room,
      peerId: this.peerId,
      roomToken: this.roomToken,
    });
    try {
      if (navigator.sendBeacon) {
        const blob = new Blob([payload], { type: 'application/json' });
        navigator.sendBeacon('/api/signal', blob);
      } else {
        fetch('/api/signal', {
          method: 'POST',
          headers: this.buildHeaders(),
          body: payload,
          keepalive: true,
        }).catch(() => {});
      }
    } catch {
      // ignore
    }
  }
}
