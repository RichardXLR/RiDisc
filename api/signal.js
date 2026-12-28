// Vercel Serverless Function — RiDisc Unified Signaling, Room Password Auth, Presence & Chat Buffer
// Runs 100% on Vercel with zero external dependencies.
// Automatically uses Vercel KV / Upstash Redis REST API if configured in Vercel Storage,
// or falls back to warm in-memory state (ideal with Vercel Fluid Compute + single region).
import crypto from 'node:crypto';

const PEER_TTL_MS = 22_000;
const SIGNAL_TTL_MS = 35_000;
const ROOM_IDLE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours idle expiration
const MAX_MESSAGES = 80;
const MAX_SIGNALS_PER_PEER = 120;
const MAX_ROOMS = 300;
const MAX_TEXT_LEN = 2000;
const MAX_AVATAR_LEN = 60_000;
const MAX_AUDIO_DATA_LEN = 2_200_000;

const ROOM_SECRET =
  process.env.RIDISC_SECRET ||
  process.env.LITECORD_AUTH_SECRET ||
  'ridisc-room-password-secret-v1';

const REDIS_URL =
  process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
const REDIS_TOKEN =
  process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
const USE_REDIS = Boolean(REDIS_URL && REDIS_TOKEN);

// ---------------------------------------------------------------------------
// Room Password Derivation & Room Token Signing (timing-safe)
// ---------------------------------------------------------------------------
function normalizeRoomPassword(raw) {
  if (typeof raw !== 'string') return '';
  return raw.normalize('NFC').trim().slice(0, 80);
}

function deriveRoomId(password) {
  return crypto
    .createHmac('sha256', ROOM_SECRET)
    .update(`ridisc:room-id:v1:${password}`)
    .digest('hex')
    .slice(0, 24);
}

function signRoomToken(roomId) {
  return crypto
    .createHmac('sha256', ROOM_SECRET)
    .update(`ridisc:room-token:v1:${roomId}`)
    .digest('hex');
}

function isValidRoomToken(roomId, token) {
  if (!roomId || typeof token !== 'string' || !token) return false;
  const expected = Buffer.from(signRoomToken(roomId), 'utf8');
  const candidate = Buffer.from(token.trim(), 'utf8');
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

function extractToken(req, body, query) {
  if (typeof body?.roomToken === 'string' && body.roomToken) return body.roomToken;
  if (typeof body?.accessToken === 'string' && body.accessToken) return body.accessToken;
  const headerTok = req?.headers?.['x-ridisc-token'] || req?.headers?.['x-lc-token'];
  const headerVal = Array.isArray(headerTok) ? headerTok[0] : headerTok;
  if (typeof headerVal === 'string' && headerVal) return headerVal;
  if (typeof query?.token === 'string' && query.token) return query.token;
  return '';
}

// ---------------------------------------------------------------------------
// Sanitization helpers
// ---------------------------------------------------------------------------
function cleanId(val, fallback = '', maxLen = 48) {
  if (typeof val !== 'string') return fallback;
  const cleaned = val
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, maxLen);
  return cleaned || fallback;
}

// Peer IDs and message IDs are opaque and case sensitive. Truncation can merge two participants.
function transportId(value, fallback = '') {
  const id = typeof value === 'string' ? value.trim() : '';
  return /^[a-zA-Z0-9_-]{1,128}$/.test(id) ? id : fallback;
}

function cleanName(val) {
  if (typeof val !== 'string') return 'Visitante';
  const cleaned = val.trim().replace(/[\r\n\t]+/g, ' ').slice(0, 16);
  return cleaned || 'Visitante';
}

function cleanRoomName(val) {
  if (typeof val !== 'string') return 'Sala RiDisc';
  const cleaned = val.trim().replace(/[\r\n\t]+/g, ' ').slice(0, 36);
  return cleaned || 'Sala RiDisc';
}

function cleanColor(val) {
  if (typeof val === 'string' && /^#[0-9a-fA-F]{6}$/.test(val)) return val;
  return '#5865f2';
}

function cleanAvatar(val) {
  if (
    typeof val === 'string' &&
    val.length <= MAX_AVATAR_LEN &&
    /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(val)
  ) {
    return val;
  }
  return null;
}

function cleanChatAudio(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const dataUrl = typeof raw.dataUrl === 'string' ? raw.dataUrl : '';
  if (
    !dataUrl ||
    dataUrl.length > MAX_AUDIO_DATA_LEN ||
    !/^data:audio\/(webm|ogg|mp4|mpeg|wav)(?:;[a-z0-9.=+_-]+)*;base64,[A-Za-z0-9+/=]+$/i.test(
      dataUrl
    )
  ) {
    return null;
  }
  const duration = Math.max(0.2, Math.min(300, Number(raw.duration) || 1));
  const peaks = Array.isArray(raw.peaks)
    ? raw.peaks
        .slice(0, 48)
        .map((v) => Math.max(6, Math.min(100, Math.round(Number(v) || 12))))
    : [];
  return {
    dataUrl,
    duration: Number(duration.toFixed(1)),
    peaks,
  };
}

function cleanChannel(val) {
  if (val === null || val === undefined || val === '') return null;
  return cleanId(String(val), null, 64);
}

function isMessageVisibleTo(m, viewerPeerId) {
  if (!m) return false;
  const isPrivate =
    Boolean(m.toPeerId) || (typeof m.channel === 'string' && m.channel.startsWith('dm_'));
  if (!isPrivate) return true;
  if (!viewerPeerId) return false;
  return m.peerId === viewerPeerId || m.toPeerId === viewerPeerId;
}

function updateReaction(msg, emoji, peerId, active) {
  msg.reactions ??= {};
  const actors = new Set(msg.reactions[emoji] ?? []);
  const add = typeof active === 'boolean' ? active : !actors.has(peerId);
  if (add && !actors.size && Object.keys(msg.reactions).length >= 32) return;
  if (add) actors.add(peerId);
  else actors.delete(peerId);
  if (actors.size) msg.reactions[emoji] = [...actors].sort();
  else delete msg.reactions[emoji];
  msg.updatedAt = Date.now();
}

function parseBody(req) {
  if (!req.body) return {};
  if (typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  return {};
}

// ---------------------------------------------------------------------------
// In-Memory Store (Zero-config Vercel Fluid Compute mode)
// ---------------------------------------------------------------------------
if (!globalThis.__ridiscStore) {
  globalThis.__ridiscStore = {
    rooms: new Map(),
    bootedAt: Date.now(),
  };
}

function getOrCreateMemRoom(roomId, roomName = null) {
  const store = globalThis.__ridiscStore;
  let room = store.rooms.get(roomId);
  if (!room) {
    if (store.rooms.size >= MAX_ROOMS) {
      let oldestKey = null;
      let oldestTs = Infinity;
      for (const [k, r] of store.rooms) {
        if (r.updatedAt < oldestTs) {
          oldestTs = r.updatedAt;
          oldestKey = k;
        }
      }
      if (oldestKey) store.rooms.delete(oldestKey);
    }
    room = {
      roomName: cleanRoomName(roomName),
      createdAt: Date.now(),
      peers: new Map(),
      signals: new Map(),
      messages: [],
      updatedAt: Date.now(),
    };
    store.rooms.set(roomId, room);
  } else if (roomName) {
    room.roomName = cleanRoomName(roomName);
  }
  room.updatedAt = Date.now();
  return room;
}

function pruneMemRoom(room, now) {
  for (const [pid, peer] of room.peers) {
    if (now - peer.lastSeen > PEER_TTL_MS) {
      room.peers.delete(pid);
      room.signals.delete(pid);
    }
  }
  for (const [pid, queue] of room.signals) {
    const fresh = queue.filter((s) => now - s.ts <= SIGNAL_TTL_MS);
    if (fresh.length === 0) room.signals.delete(pid);
    else room.signals.set(pid, fresh);
  }
}

const memAdapter = {
  async getRoomMeta(roomId) {
    const now = Date.now();
    const room = globalThis.__ridiscStore.rooms.get(roomId);
    if (!room) return null;
    pruneMemRoom(room, now);
    if (room.peers.size === 0 && now - room.updatedAt > ROOM_IDLE_TTL_MS) {
      globalThis.__ridiscStore.rooms.delete(roomId);
      return null;
    }
    return {
      roomId,
      roomName: room.roomName || 'Sala RiDisc',
      createdAt: room.createdAt,
      peerCount: room.peers.size,
    };
  },

  async createRoom(roomId, roomName) {
    const room = getOrCreateMemRoom(roomId, roomName);
    room.roomName = cleanRoomName(roomName);
    room.createdAt = Date.now();
    room.updatedAt = Date.now();
    return {
      roomId,
      roomName: room.roomName,
      createdAt: room.createdAt,
    };
  },

  async upsertPeer(roomId, peer, roomName = null) {
    const now = Date.now();
    const room = getOrCreateMemRoom(roomId, roomName);
    const existing = room.peers.get(peer.peerId);
    const prevSeq = Number(existing?.stateSeq) || 0;
    const nextSeq = Number(peer.stateSeq) || 0;
    if (existing && nextSeq > 0 && nextSeq < prevSeq) {
      room.peers.set(peer.peerId, { ...existing, lastSeen: now });
    } else {
      const avatar = peer.avatar !== undefined ? peer.avatar : existing?.avatar || null;
      room.peers.set(peer.peerId, { ...peer, avatar, lastSeen: now });
    }
    pruneMemRoom(room, now);
    return room.roomName;
  },

  async removePeer(roomId, peerId) {
    const room = globalThis.__ridiscStore.rooms.get(roomId);
    if (!room) return;
    room.peers.delete(peerId);
    room.signals.delete(peerId);
  },

  async pushSignal(roomId, toPeerId, signalObj) {
    const room = getOrCreateMemRoom(roomId);
    let q = room.signals.get(toPeerId);
    if (!q) {
      q = [];
      room.signals.set(toPeerId, q);
    }
    q.push(signalObj);
    if (q.length > MAX_SIGNALS_PER_PEER) {
      q.splice(0, q.length - MAX_SIGNALS_PER_PEER);
    }
  },

  async drainSignals(roomId, peerId) {
    const now = Date.now();
    const room = getOrCreateMemRoom(roomId);
    const q = room.signals.get(peerId) || [];
    room.signals.delete(peerId);
    return q.filter((s) => now - s.ts <= SIGNAL_TTL_MS);
  },

  async listPeers(roomId) {
    const now = Date.now();
    const room = getOrCreateMemRoom(roomId);
    pruneMemRoom(room, now);
    return Array.from(room.peers.values());
  },

  async addMessage(roomId, msg) {
    const room = getOrCreateMemRoom(roomId);
    if (room.messages.some((m) => m.id === msg.id)) return;
    room.messages.push(msg);
    if (room.messages.length > MAX_MESSAGES) {
      room.messages.splice(0, room.messages.length - MAX_MESSAGES);
    }
  },

  async deleteMessage(roomId, msgId, peerId) {
    const room = getOrCreateMemRoom(roomId);
    const idx = room.messages.findIndex((m) => m.id === msgId);
    if (idx < 0) return { ok: true, notFound: true };
    const msg = room.messages[idx];
    if (msg.peerId !== peerId) return { ok: false, forbidden: true };
    const updatedAt = Date.now();
    room.messages[idx] = {
      id: msg.id,
      channel: msg.channel,
      peerId: msg.peerId,
      toPeerId: msg.toPeerId || null,
      deleted: true,
      ts: msg.ts,
      updatedAt,
    };
    return { ok: true, updatedAt };
  },

  async toggleReaction(roomId, msgId, emoji, peerId, active) {
    const room = getOrCreateMemRoom(roomId);
    const msg = room.messages.find((m) => m.id === msgId);
    if (!msg || msg.deleted || !isMessageVisibleTo(msg, peerId)) return null;
    updateReaction(msg, emoji, peerId, active);
    return msg;
  },

  async listMessages(roomId, sinceTs = 0, viewerPeerId = '') {
    const room = getOrCreateMemRoom(roomId);
    const visible = room.messages.filter((m) => isMessageVisibleTo(m, viewerPeerId));
    if (!sinceTs) return visible.filter((m) => !m.deleted);
    return visible.filter(
      (m) => (m.receivedAt ?? m.ts) > sinceTs || m.updatedAt > sinceTs
    );
  },

  async stats() {
    return {
      rooms: globalThis.__ridiscStore.rooms.size,
      uptimeMs: Date.now() - globalThis.__ridiscStore.bootedAt,
    };
  },
};

// ---------------------------------------------------------------------------
// Optional Upstash Redis / Vercel KV REST Adapter (Zero external npm packages)
// ---------------------------------------------------------------------------
async function redisPipeline(commands) {
  const res = await fetch(`${REDIS_URL.replace(/\/$/, '')}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${REDIS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(commands),
  });
  if (!res.ok) {
    throw new Error(`Redis REST error: ${res.status}`);
  }
  const data = await res.json();
  return data.map((item) => item.result);
}

const kMeta = (r) => `rd:r:${r}:meta`;
const kPeers = (r) => `rd:r:${r}:peers`;
const kSig = (r, p) => `rd:r:${r}:sig:${p}`;
const kMsgs = (r) => `rd:r:${r}:msgs`;

const redisAdapter = {
  async getRoomMeta(roomId) {
    const [rawMeta] = await redisPipeline([['GET', kMeta(roomId)]]);
    if (typeof rawMeta !== 'string') return null;
    try {
      const meta = JSON.parse(rawMeta);
      const peers = await this.listPeers(roomId);
      return {
        roomId,
        roomName: meta.roomName || 'Sala RiDisc',
        createdAt: meta.createdAt || Date.now(),
        peerCount: peers.length,
      };
    } catch {
      return null;
    }
  },

  async createRoom(roomId, roomName) {
    const meta = {
      roomId,
      roomName: cleanRoomName(roomName),
      createdAt: Date.now(),
    };
    await redisPipeline([
      ['SET', kMeta(roomId), JSON.stringify(meta), 'EX', String(Math.round(ROOM_IDLE_TTL_MS / 1000))],
    ]);
    return meta;
  },

  async upsertPeer(roomId, peer, roomName = null) {
    const now = Date.now();
    const nextSeq = Number(peer.stateSeq) || 0;
    const cmds = [['HGET', kPeers(roomId), peer.peerId], ['GET', kMeta(roomId)]];
    const [existingRaw, metaRaw] = await redisPipeline(cmds);

    let existing = null;
    if (typeof existingRaw === 'string') {
      try {
        existing = JSON.parse(existingRaw);
      } catch {
        existing = null;
      }
    }
    let meta = null;
    if (typeof metaRaw === 'string') {
      try {
        meta = JSON.parse(metaRaw);
      } catch {
        meta = null;
      }
    }
    const effectiveRoomName = meta?.roomName || cleanRoomName(roomName);
    const prevSeq = Number(existing?.stateSeq) || 0;
    let toStore;
    if (existing && nextSeq > 0 && nextSeq < prevSeq) {
      toStore = { ...existing, lastSeen: now };
    } else {
      const avatar = peer.avatar !== undefined ? peer.avatar : existing?.avatar || null;
      toStore = { ...peer, avatar, lastSeen: now };
    }
    const writeCmds = [
      ['HSET', kPeers(roomId), peer.peerId, JSON.stringify(toStore)],
      ['EXPIRE', kPeers(roomId), '3600'],
    ];
    if (!meta) {
      writeCmds.push([
        'SET',
        kMeta(roomId),
        JSON.stringify({ roomId, roomName: effectiveRoomName, createdAt: now }),
        'EX',
        String(Math.round(ROOM_IDLE_TTL_MS / 1000)),
      ]);
    } else {
      writeCmds.push(['EXPIRE', kMeta(roomId), String(Math.round(ROOM_IDLE_TTL_MS / 1000))]);
    }
    await redisPipeline(writeCmds);
    return effectiveRoomName;
  },

  async removePeer(roomId, peerId) {
    await redisPipeline([
      ['HDEL', kPeers(roomId), peerId],
      ['DEL', kSig(roomId, peerId)],
    ]);
  },

  async pushSignal(roomId, toPeerId, signalObj) {
    const key = kSig(roomId, toPeerId);
    await redisPipeline([
      ['RPUSH', key, JSON.stringify(signalObj)],
      ['LTRIM', key, String(-MAX_SIGNALS_PER_PEER), '-1'],
      ['EXPIRE', key, '60'],
    ]);
  },

  async drainSignals(roomId, peerId) {
    const key = kSig(roomId, peerId);
    const [rawList] = await redisPipeline([
      ['LRANGE', key, '0', '-1'],
      ['DEL', key],
    ]);
    const now = Date.now();
    if (!Array.isArray(rawList)) return [];
    const parsed = [];
    for (const item of rawList) {
      try {
        const obj = JSON.parse(item);
        if (now - obj.ts <= SIGNAL_TTL_MS) parsed.push(obj);
      } catch {
        // ignore malformed item
      }
    }
    return parsed;
  },

  async listPeers(roomId) {
    const [raw] = await redisPipeline([['HGETALL', kPeers(roomId)]]);
    if (!Array.isArray(raw) && (!raw || typeof raw !== 'object')) return [];
    const now = Date.now();
    const entries = Array.isArray(raw)
      ? (() => {
          const pairs = [];
          for (let i = 0; i < raw.length; i += 2) pairs.push([raw[i], raw[i + 1]]);
          return pairs;
        })()
      : Object.entries(raw);

    const active = [];
    const staleIds = [];
    for (const [pid, val] of entries) {
      try {
        const peer = JSON.parse(val);
        if (now - peer.lastSeen <= PEER_TTL_MS) {
          active.push(peer);
        } else {
          staleIds.push(pid);
        }
      } catch {
        staleIds.push(pid);
      }
    }
    if (staleIds.length > 0) {
      await redisPipeline([['HDEL', kPeers(roomId), ...staleIds]]);
    }
    return active;
  },

  async addMessage(roomId, msg) {
    const key = kMsgs(roomId);
    await redisPipeline([
      ['RPUSH', key, JSON.stringify(msg)],
      ['LTRIM', key, String(-MAX_MESSAGES), '-1'],
      ['EXPIRE', key, '86400'],
    ]);
  },

  async deleteMessage(roomId, msgId, peerId) {
    const key = kMsgs(roomId);
    const [raw] = await redisPipeline([['LRANGE', key, '0', '-1']]);
    if (!Array.isArray(raw)) return { ok: true, notFound: true };
    for (let i = raw.length - 1; i >= 0; i--) {
      try {
        const msg = JSON.parse(raw[i]);
        if (msg.id === msgId) {
          if (msg.peerId !== peerId) return { ok: false, forbidden: true };
          const updatedAt = Date.now();
          const tombstone = {
            id: msg.id,
            channel: msg.channel,
            peerId: msg.peerId,
            toPeerId: msg.toPeerId || null,
            deleted: true,
            ts: msg.ts,
            updatedAt,
          };
          await redisPipeline([['LSET', key, String(i), JSON.stringify(tombstone)]]);
          return { ok: true, updatedAt };
        }
      } catch {
        // skip
      }
    }
    return { ok: true, notFound: true };
  },

  async toggleReaction(roomId, msgId, emoji, peerId, active) {
    const key = kMsgs(roomId);
    const [raw] = await redisPipeline([['LRANGE', key, '0', '-1']]);
    if (!Array.isArray(raw)) return null;
    for (let i = raw.length - 1; i >= 0; i--) {
      try {
        const msg = JSON.parse(raw[i]);
        if (msg.id === msgId) {
          if (msg.deleted || !isMessageVisibleTo(msg, peerId)) return null;
          updateReaction(msg, emoji, peerId, active);
          await redisPipeline([['LSET', key, String(i), JSON.stringify(msg)]]);
          return msg;
        }
      } catch {
        // skip
      }
    }
    return null;
  },

  async listMessages(roomId, sinceTs = 0, viewerPeerId = '') {
    const [raw] = await redisPipeline([['LRANGE', kMsgs(roomId), '0', '-1']]);
    if (!Array.isArray(raw)) return [];
    const out = [];
    const seen = new Set();
    for (const item of raw) {
      try {
        const m = JSON.parse(item);
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        if (!isMessageVisibleTo(m, viewerPeerId)) continue;
        if (!sinceTs) {
          if (!m.deleted) out.push(m);
        } else if ((m.receivedAt ?? m.ts) > sinceTs || m.updatedAt > sinceTs) {
          out.push(m);
        }
      } catch {
        // skip
      }
    }
    return out;
  },

  async stats() {
    return { rooms: null, uptimeMs: null };
  },
};

const store = USE_REDIS ? redisAdapter : memAdapter;

// ---------------------------------------------------------------------------
// Main HTTP Handler (Vercel Serverless compatible)
// ---------------------------------------------------------------------------
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  try {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const query = Object.fromEntries(urlObj.searchParams.entries());
    const body = req.method === 'POST' ? parseBody(req) : {};
    const action = body.action || query.action || 'poll';

    if (action === 'health') {
      const stats = await store.stats();
      res.status(200).json({
        ok: true,
        app: 'RiDisc',
        mode: USE_REDIS ? 'redis' : 'memory',
        region: process.env.VERCEL_REGION || 'local',
        serverTime: Date.now(),
        ...stats,
      });
      return;
    }

    // CREATE ROOM WITH PASSWORD
    if (action === 'create-room') {
      if (req.method !== 'POST') {
        res.status(405).json({ ok: false, error: 'Método não permitido' });
        return;
      }
      const password = normalizeRoomPassword(body.password);
      if (password.length < 2) {
        res.status(400).json({
          ok: false,
          error: 'Crie uma senha com pelo menos 2 caracteres.',
        });
        return;
      }
      const roomId = deriveRoomId(password);
      const existing = await store.getRoomMeta(roomId);
      if (existing && existing.peerCount > 0) {
        res.status(409).json({
          ok: false,
          code: 'ROOM_EXISTS',
          error:
            'Já existe uma sala ativa com essa senha. Escolha outra senha ou use a aba "Entrar na Sala".',
        });
        return;
      }
      const created = await store.createRoom(roomId, body.roomName);
      res.status(200).json({
        ok: true,
        roomId: created.roomId,
        roomName: created.roomName,
        roomToken: signRoomToken(created.roomId),
      });
      return;
    }

    // JOIN EXISTING ROOM USING PASSWORD
    if (action === 'join-room') {
      if (req.method !== 'POST') {
        res.status(405).json({ ok: false, error: 'Método não permitido' });
        return;
      }
      const password = normalizeRoomPassword(body.password);
      if (!password) {
        res.status(400).json({
          ok: false,
          error: 'Digite a senha da sala para entrar.',
        });
        return;
      }
      const roomId = deriveRoomId(password);
      const meta = await store.getRoomMeta(roomId);
      if (!meta) {
        res.status(404).json({
          ok: false,
          code: 'ROOM_NOT_FOUND',
          error: 'Nenhuma sala encontrada com essa senha. Confira a senha ou crie uma nova sala.',
        });
        return;
      }
      res.status(200).json({
        ok: true,
        roomId: meta.roomId,
        roomName: meta.roomName,
        roomToken: signRoomToken(meta.roomId),
      });
      return;
    }

    // All room-scoped actions require a valid roomId + signed roomToken
    const roomId = cleanId(body.room || query.room, '', 48);
    const roomToken = extractToken(req, body, query);
    if (!roomId || !isValidRoomToken(roomId, roomToken)) {
      res.status(401).json({
        ok: false,
        code: 'ROOM_AUTH_REQUIRED',
        error: 'Sessão da sala inválida. Entre novamente usando a senha da sala.',
      });
      return;
    }

    const peerId = transportId(body.peerId || query.peerId);
    if (!peerId) {
      res.status(400).json({ ok: false, error: 'peerId obrigatório' });
      return;
    }

    // LEAVE
    if (action === 'leave') {
      await store.removePeer(roomId, peerId);
      res.status(200).json({ ok: true });
      return;
    }

    // SEND WEBRTC SIGNAL
    if (action === 'signal') {
      const to = transportId(body.to);
      if (!to || !body.data) {
        res.status(400).json({ ok: false, error: 'Destinatário e payload obrigatórios' });
        return;
      }
      await store.pushSignal(roomId, to, {
        from: peerId,
        to,
        data: body.data,
        ts: Date.now(),
      });
      const signals = await store.drainSignals(roomId, peerId);
      res.status(200).json({ ok: true, signals, serverTime: Date.now() });
      return;
    }

    // CHAT MESSAGE (text, image, 4 GB file metadata, or voice audio message)
    if (action === 'chat') {
      const text = typeof body.text === 'string' ? body.text.trim().slice(0, MAX_TEXT_LEN) : '';
      const image =
        typeof body.image === 'string' &&
        /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(body.image) &&
        body.image.length <= 140_000
          ? body.image
          : null;

      const audioMsg = cleanChatAudio(body.audio);

      const rawFile = body.file && typeof body.file === 'object' ? body.file : null;
      const fileSize = rawFile ? Math.floor(Number(rawFile.size) || 0) : 0;
      const file =
        rawFile &&
        transportId(rawFile.id) &&
        fileSize > 0 &&
        fileSize <= 4 * 1024 * 1024 * 1024
          ? {
              id: transportId(rawFile.id),
              name:
                String(rawFile.name || 'arquivo')
                  .replace(/[\r\n\t]+/g, ' ')
                  .trim()
                  .slice(0, 180) || 'arquivo',
              size: fileSize,
              mime: String(rawFile.mime || 'application/octet-stream').slice(0, 120),
              ownerPeerId: transportId(rawFile.ownerPeerId, peerId),
            }
          : null;

      if (!text && !image && !file && !audioMsg) {
        res.status(400).json({ ok: false, error: 'Mensagem vazia' });
        return;
      }

      const rawChannel = transportId(body.channel || body.channelId, 'geral');
      const toPeerId = transportId(body.toPeerId) || null;
      if (body.toPeerId && !toPeerId) {
        res.status(400).json({ ok: false, error: 'Destinatário privado inválido' });
        return;
      }
      let channel = rawChannel;
      if (toPeerId) {
        if (toPeerId === peerId) {
          res.status(400).json({ ok: false, error: 'Destinatário privado inválido' });
          return;
        }
        channel = `dm_${[peerId, toPeerId].sort().join('__')}`;
      } else if (rawChannel.startsWith('dm_')) {
        res.status(400).json({ ok: false, error: 'toPeerId obrigatório em chat privado' });
        return;
      }

      const msg = {
        id: transportId(body.id, `m_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`),
        channel,
        peerId,
        toPeerId,
        name: cleanName(body.name),
        color: cleanColor(body.color),
        avatar: cleanAvatar(body.avatar),
        text,
        image,
        audio: audioMsg,
        file,
        replyTo:
          body.replyTo && typeof body.replyTo === 'object'
            ? {
                id: transportId(body.replyTo.id),
                name: cleanName(body.replyTo.name),
                text: String(body.replyTo.text || '').slice(0, 120),
              }
            : null,
        reactions: {},
        ts: Number(body.ts) || Date.now(),
        receivedAt: Date.now(),
      };

      await store.addMessage(roomId, msg);
      res.status(200).json({ ok: true, message: msg, serverTime: Date.now() });
      return;
    }

    // DELETE OWN CHAT MESSAGE
    if (action === 'delete') {
      const msgId = transportId(body.msgId);
      if (!msgId) {
        res.status(400).json({ ok: false, error: 'msgId obrigatório' });
        return;
      }
      const result = await store.deleteMessage(roomId, msgId, peerId);
      if (result.forbidden) {
        res.status(403).json({ ok: false, error: 'Você só pode apagar suas próprias mensagens.' });
        return;
      }
      res.status(200).json({ ok: true, msgId, updatedAt: result.updatedAt || Date.now() });
      return;
    }

    // REACTION
    if (action === 'react') {
      const msgId = transportId(body.msgId);
      const emoji = typeof body.emoji === 'string' && body.emoji.length <= 32 ? body.emoji.trim() : '';
      if (!msgId || !emoji || emoji in Object.prototype || Buffer.byteLength(emoji) > 32 ||
          /[\u0000-\u001f\u007f-\u009f]/.test(emoji)) {
        res.status(400).json({ ok: false, error: 'msgId e emoji obrigatórios' });
        return;
      }
      const updated = await store.toggleReaction(roomId, msgId, emoji, peerId, body.active);
      res.status(200).json({ ok: true, message: updated, serverTime: Date.now() });
      return;
    }

    // JOIN / HEARTBEAT / SYNC / POLL
    const since = Number(body.since ?? query.since ?? 0) || 0;
    const includeProfile = action === 'join' || action === 'sync' || body.name;
    let roomName = null;

    if (includeProfile) {
      const hasAvatar = Object.prototype.hasOwnProperty.call(body, 'avatar');
      roomName = await store.upsertPeer(
        roomId,
        {
          peerId,
          name: cleanName(body.name || query.name),
          color: cleanColor(body.color || query.color),
          avatar: hasAvatar ? cleanAvatar(body.avatar) : undefined,
          voiceChannel: cleanChannel(body.voiceChannel ?? query.voiceChannel),
          muted: Boolean(body.muted),
          deafened: Boolean(body.deafened),
          screenSharing: Boolean(body.screenSharing),
          cameraOn: Boolean(body.cameraOn),
          micAvailable: body.micAvailable !== false,
          stateSeq: Number(body.stateSeq) || 0,
        },
        typeof body.roomName === 'string' && body.roomName ? body.roomName : null
      );
    }

    const syncStartedAt = Date.now();
    const [peers, signals, messages] = await Promise.all([
      store.listPeers(roomId),
      store.drainSignals(roomId, peerId),
      store.listMessages(roomId, since, peerId),
    ]);

    res.status(200).json({
      ok: true,
      mode: USE_REDIS ? 'redis' : 'memory',
      region: process.env.VERCEL_REGION || 'local',
      serverTime: Date.now(),
      syncStartedAt,
      roomName: roomName || undefined,
      peers,
      signals,
      messages,
    });
  } catch (err) {
    console.error('[ridisc/signal] error:', err);
    res.status(500).json({ ok: false, error: 'Erro interno na sinalização' });
  }
}
