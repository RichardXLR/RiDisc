// IndexedDB v3 adds a chronological index for quota eviction to the v2 stores.
// with v1 -> v2 migration, quota/abort recovery, and automatic in-memory fallback
// for private browsing, restricted contexts, or headless test environments.

import type { ChatMessage, CommunitySummary } from '@ridisc/protocol';

export const IDB_SCHEMA_VERSION = 3;
const MAX_MEM_MESSAGES = 1500;
const IDB_OPEN_TIMEOUT_MS = 4000;
const QUOTA_EVICT_BATCH = 100;

export interface KnownPeerRecord {
  peerId: string;
  addrs: string[];
  lastSeen: number;
}

export interface QueryMessagesOptions {
  /** null selects all public channels of a community, or a DM identified by its peers. */
  channelId: string | null;
  communityId: string | null;
  dmPeerId: string | null;
  localPeerId: string;
  beforeTs: number | null;
  beforeId?: string | null;
  limit: number;
}

export interface LocalIdbV2StoreOptions {
  onError?: (msg: string) => void;
}

// IndexedDB uses the primary key as a tie-breaker in non-unique indexes.
function compareMessages(a: ChatMessage, b: ChatMessage): number {
  return a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function isQuotaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err ? String((err as { name?: unknown }).name ?? '') : '';
  const code = 'code' in err ? Number((err as { code?: unknown }).code) : 0;
  return (
    name === 'QuotaExceededError' ||
    name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    code === 22 ||
    code === 1014
  );
}

function isInvalidStateOrClosingError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err ? String((err as { name?: unknown }).name ?? '') : '';
  return name === 'InvalidStateError' || name === 'TransactionInactiveError';
}

function safeGetIndexedDb(): IDBFactory | null {
  try {
    if (typeof indexedDB === 'undefined') return null;
    return indexedDB;
  } catch {
    return null;
  }
}

export class LocalIdbV2Store {
  private readonly dbName: string;
  private readonly onError?: (msg: string) => void;
  private db: IDBDatabase | null = null;
  private quotaDegraded = false;
  private readonly memKv = new Map<string, unknown>();
  private readonly memCommunities = new Map<string, CommunitySummary>();
  private readonly memMessages = new Map<string, ChatMessage>();
  private readonly memKnownPeers = new Map<string, KnownPeerRecord>();
  private roomGeneration = 0;
  // A failed room purge must not expose prior-session data or disable identity storage.
  private roomsInMemoryOnly = false;
  private isolatedRooms = false;
  private releaseRoomLock?: () => void;
  private roomTxQueue: Promise<void> = Promise.resolve();
  private pendingMsgBatch = new Map<
    string,
    { msg: ChatMessage; generation: number; resolvers: Array<() => void> }
  >();
  private inflightMsgBatch = new Map<string, { msg: ChatMessage; generation: number }>();
  private msgBatchScheduled = false;
  private flushingMsgBatch = false;
  private pendingRoomPurges = 0;

  private drainPendingMsgBatchResolvers(): void {
    this.inflightMsgBatch.clear();
    if (this.pendingMsgBatch.size === 0) return;
    const entries = Array.from(this.pendingMsgBatch.values());
    this.pendingMsgBatch.clear();
    for (const entry of entries) {
      for (const resolve of entry.resolvers) resolve();
    }
  }

  private enqueueRoomTx<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.roomTxQueue.then(fn, fn);
    this.roomTxQueue = run.then(
      () => {},
      () => {}
    );
    return run;
  }

  constructor(dbName: string, options: LocalIdbV2StoreOptions = {}) {
    this.dbName = dbName;
    this.onError = options.onError;
  }

  isPersistent(): boolean {
    return this.db !== null;
  }

  /** Only one tab may read or wipe the shared ephemeral stores for this profile. */
  async claimRoomStorage(): Promise<void> {
    if (!this.db || this.releaseRoomLock) return;
    // Without a cross-tab lock we cannot safely clear shared history on exit.
    // Keep the persistent profile and preferences, but isolate ephemeral data.
    if (typeof navigator === 'undefined' || !navigator.locks) {
      this.isolatedRooms = this.roomsInMemoryOnly = true;
      return;
    }
    const locks = navigator.locks;
    const acquired = await new Promise<boolean>((resolve) => {
      void locks.request('ridisc-rooms:' + this.dbName, { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(false);
          return;
        }
        return new Promise<void>((release) => {
          this.releaseRoomLock = release;
          resolve(true);
        });
      }).catch(() => resolve(false));
    });
    this.isolatedRooms = !acquired;
    this.roomsInMemoryOnly = !acquired;
  }

  hasQuotaError(): boolean {
    return this.quotaDegraded;
  }

  private reportError(context: string, err: unknown): void {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err ?? 'erro desconhecido');
    this.onError?.(`IndexedDB (${context}): ${detail}`);
  }

  private handleStorageFailure(context: string, err: unknown): boolean {
    if (isQuotaError(err)) {
      this.quotaDegraded = true;
      this.reportError(`${context} [quota]`, err);
      return true;
    }
    if (isInvalidStateOrClosingError(err)) {
      this.db = null;
      this.reportError(`${context} [fallback RAM]`, err);
      return false;
    }
    if (err) {
      this.reportError(context, err);
    }
    return false;
  }

  private storeMemMessage(msg: ChatMessage): void {
    this.memMessages.set(msg.id, msg);
    if (this.memMessages.size > MAX_MEM_MESSAGES) {
      // A history sync can arrive after live messages and in any order.
      let oldest = msg;
      for (const candidate of this.memMessages.values()) {
        if (compareMessages(candidate, oldest) < 0) oldest = candidate;
      }
      this.memMessages.delete(oldest.id);
    }
  }

  async open(): Promise<void> {
    const idb = safeGetIndexedDb();
    if (!idb) return;
    try {
      this.db = await new Promise<IDBDatabase | null>((resolve, reject) => {
        let settled = false;
        const finish = (db: IDBDatabase | null, err?: unknown): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err !== undefined) reject(err);
          else resolve(db);
        };

        const timer = setTimeout(() => {
          this.reportError('open', new Error('Tempo esgotado abrindo IndexedDB; operando em memória'));
          finish(null);
        }, IDB_OPEN_TIMEOUT_MS);

        const req = idb.open(this.dbName, IDB_SCHEMA_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('kv')) {
            db.createObjectStore('kv');
          }
          if (!db.objectStoreNames.contains('messages')) {
            const msgStore = db.createObjectStore('messages', { keyPath: 'id' });
            msgStore.createIndex('by_channel_ts', ['channelId', 'ts'], { unique: false });
            msgStore.createIndex('by_community', 'communityId', { unique: false });
            msgStore.createIndex('by_ts', 'ts', { unique: false });
          } else {
            const msgStore = req.transaction?.objectStore('messages');
            if (msgStore && !msgStore.indexNames.contains('by_ts')) {
              msgStore.createIndex('by_ts', 'ts', { unique: false });
            }
            if (msgStore && !msgStore.indexNames.contains('by_channel_ts')) {
              msgStore.createIndex('by_channel_ts', ['channelId', 'ts'], { unique: false });
            }
            if (msgStore && !msgStore.indexNames.contains('by_community')) {
              msgStore.createIndex('by_community', 'communityId', { unique: false });
            }
          }
          if (!db.objectStoreNames.contains('communities')) {
            db.createObjectStore('communities', { keyPath: 'id' });
          }
          if (!db.objectStoreNames.contains('known_peers')) {
            db.createObjectStore('known_peers', { keyPath: 'peerId' });
          }
        };
        req.onblocked = () => {
          this.reportError('open', new Error('Upgrade de IndexedDB bloqueado por outra aba; operando em memória'));
          finish(null);
        };
        req.onsuccess = () => {
          const opened = req.result;
          if (settled) {
            try {
              opened.close();
            } catch {
              // ignore
            }
            return;
          }
          opened.onversionchange = () => {
            try {
              opened.close();
            } catch {
              // ignore
            }
            if (this.db === opened) this.db = null;
          };
          opened.onclose = () => {
            if (this.db === opened) this.db = null;
          };
          finish(opened);
        };
        req.onerror = () => finish(null, req.error ?? new Error('IndexedDB open failed'));
      });

      if (this.db) {
        await this.migrateLegacyV1KvIfNeeded();
      }
    } catch (err) {
      this.reportError('open', err);
      this.db = null;
    }
  }

  private async migrateLegacyV1KvIfNeeded(): Promise<void> {
    if (!this.db) return;
    const migrated = await this.get<boolean>('migrated_v2');
    if (migrated) return;

    const legacyCommunities = await this.get<CommunitySummary[]>('communities');
    if (Array.isArray(legacyCommunities) && legacyCommunities.length > 0) {
      await this.runWriteTx(['communities', 'kv'], 'migrate-communities', (tx) => {
        const cStore = tx.objectStore('communities');
        for (const c of legacyCommunities) {
          if (c && typeof c.id === 'string') cStore.put(c);
        }
        tx.objectStore('kv').delete('communities');
      });
    }

    const legacyMessages = await this.get<ChatMessage[]>('messages');
    if (Array.isArray(legacyMessages) && legacyMessages.length > 0) {
      await this.runWriteTx(['messages', 'kv'], 'migrate-messages', (tx) => {
        const mStore = tx.objectStore('messages');
        for (const m of legacyMessages) {
          if (m && typeof m.id === 'string') mStore.put(m);
        }
        tx.objectStore('kv').delete('messages');
      });
    }

    await this.set('migrated_v2', true);
  }

  private runWriteTx(
    stores: string | string[],
    context: string,
    op: (tx: IDBTransaction) => void
  ): Promise<{ ok: boolean; quota: boolean }> {
    const db = this.db;
    if (!db) return Promise.resolve({ ok: false, quota: false });

    return new Promise<{ ok: boolean; quota: boolean }>((resolve) => {
      let settled = false;
      const done = (ok: boolean, quota = false): void => {
        if (settled) return;
        settled = true;
        resolve({ ok, quota });
      };

      try {
        const tx = db.transaction(stores, 'readwrite');
        try {
          op(tx);
        } catch (err) {
          // A synchronous exception in a later put must roll back earlier writes too.
          try { tx.abort(); } catch { /* already inactive */ }
          throw err;
        }
        tx.oncomplete = () => done(true, false);
        tx.onerror = () => {
          const quota = this.handleStorageFailure(context, tx.error);
          done(false, quota);
        };
        tx.onabort = () => {
          const quota = this.handleStorageFailure(`${context}:abort`, tx.error);
          done(false, quota);
        };
      } catch (err) {
        const quota = this.handleStorageFailure(context, err);
        done(false, quota);
      }
    });
  }

  private async evictOldestMessages(maxToRemove = QUOTA_EVICT_BATCH): Promise<number> {
    const db = this.db;
    if (!db) return 0;

    return new Promise<number>((resolve) => {
      let removed = 0;
      let settled = false;
      const done = (count: number): void => {
        if (settled) return;
        settled = true;
        resolve(count);
      };

      try {
        const tx = db.transaction('messages', 'readwrite');
        const store = tx.objectStore('messages');
        // Message ids are random. Walking the primary key could discard a brand new message.
        const req = store.index('by_ts').openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor || removed >= maxToRemove) return;
          cursor.delete();
          removed += 1;
          cursor.continue();
        };
        tx.oncomplete = () => done(removed);
        tx.onerror = () => done(0);
        tx.onabort = () => done(0);
      } catch {
        done(removed);
      }
    });
  }

  async getRaw<T>(key: string, strict = false): Promise<T | null> {
    if (!this.db) {
      return (this.memKv.get(key) as T | undefined) ?? null;
    }
    return new Promise<T | null>((resolve, reject) => {
      try {
        const tx = this.db!.transaction('kv', 'readonly');
        const req = tx.objectStore('kv').get(key);
        req.onsuccess = () => {
          const val = (req.result as T | undefined) ?? null;
          if (val !== null) {
            resolve(val);
            return;
          }
          resolve((this.memKv.get(key) as T | undefined) ?? null);
        };
        req.onerror = () => {
          if (strict) reject(req.error ?? new Error('Falha ao ler o perfil local.'));
          else resolve((this.memKv.get(key) as T | undefined) ?? null);
        };
      } catch (err) {
        this.handleStorageFailure('kv:get', err);
        if (strict) return reject(err);
        resolve((this.memKv.get(key) as T | undefined) ?? null);
      }
    });
  }

  async setRaw<T>(key: string, value: T): Promise<void> {
    this.memKv.set(key, value);
    if (!this.db) return;
    await this.runWriteTx('kv', 'kv:put', (tx) => {
      tx.objectStore('kv').put(value, key);
    });
  }

  async get<T>(key: string, strict = false): Promise<T | null> {
    const raw = await this.getRaw<unknown>(key, strict);
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw) as T;
      } catch (error) {
        if (strict) throw error;
        return null;
      }
    }
    return raw as T;
  }

  async set<T>(key: string, value: T): Promise<void> {
    const serialized = JSON.stringify(value);
    await this.setRaw(key, serialized);
  }

  // A failed write must never leave a profile encrypted with a different key.
  async putProtectedIdentity(keyName: string, key: CryptoKey, record: object, expectedPeerId?: string): Promise<boolean> {
    const serialized = JSON.stringify(record);
    if (this.db) {
      let conflict = false;
      const result = await this.runWriteTx('kv', 'identity:put', (tx) => {
        const kv = tx.objectStore('kv');
        const write = (): void => {
          kv.put(key, keyName);
          kv.put(serialized, 'identity');
        };
        if (!expectedPeerId) return write();
        // Read and compare in the same transaction as both writes. An older tab
        // must not undo a backup restored in a different tab.
        const read = kv.get('identity');
        read.onsuccess = () => {
          try {
            const current = typeof read.result === 'string' ? JSON.parse(read.result) : read.result;
            if (read.result !== undefined && current?.peerId !== expectedPeerId) {
              conflict = true;
              return;
            }
            write();
          } catch {
            tx.abort();
          }
        };
      });
      if (!result.ok || conflict) return false;
    }
    this.memKv.set(keyName, key);
    this.memKv.set('identity', serialized);
    return this.db !== null;
  }

  // Communities store
  async listCommunities(): Promise<CommunitySummary[]> {
    const generation = this.roomGeneration;
    while (this.pendingRoomPurges > 0 && generation === this.roomGeneration) {
      await this.roomTxQueue;
    }
    if (generation !== this.roomGeneration) return [];
    if (!this.db || this.roomsInMemoryOnly) {
      return Array.from(this.memCommunities.values());
    }
    return new Promise<CommunitySummary[]>((resolve) => {
      try {
        const tx = this.db!.transaction('communities', 'readonly');
        const req = tx.objectStore('communities').getAll();
        req.onsuccess = () => {
          if (generation !== this.roomGeneration) return resolve([]);
          const rows = Array.isArray(req.result) ? (req.result as CommunitySummary[]) : [];
          resolve(rows.length > 0 ? rows : Array.from(this.memCommunities.values()));
        };
        req.onerror = () => resolve(Array.from(this.memCommunities.values()));
      } catch (err) {
        this.handleStorageFailure('communities:list', err);
        resolve(Array.from(this.memCommunities.values()));
      }
    });
  }

  async putCommunity(community: CommunitySummary): Promise<void> {
    const snapshot = { ...community };
    const generation = this.roomGeneration;
    return this.enqueueRoomTx(async () => {
      if (generation !== this.roomGeneration) return;
      this.memCommunities.set(snapshot.id, snapshot);
      if (!this.db || this.roomsInMemoryOnly) return;
      await this.runWriteTx('communities', 'communities:put', (tx) => {
        tx.objectStore('communities').put(snapshot);
      });
    });
  }

  /**
   * Permanently clears all ephemeral room metadata and chat/DM messages from both
   * IndexedDB and in-memory fallback maps while preserving local cryptographic identity.
   */
  async clearAllEphemeralRooms(): Promise<void> {
    const generation = ++this.roomGeneration;
    this.drainPendingMsgBatchResolvers();
    this.memCommunities.clear();
    this.memMessages.clear();
    this.pendingRoomPurges += 1;
    return this.enqueueRoomTx(async () => {
      try {
        if (!this.db || this.isolatedRooms) return;
        this.roomsInMemoryOnly = true;
        const result = await this.runWriteTx(['communities', 'messages'], 'rooms:purge-all', (tx) => {
          tx.objectStore('communities').clear();
          tx.objectStore('messages').clear();
        });
        if (generation === this.roomGeneration) this.roomsInMemoryOnly = !result.ok;
      } finally {
        this.pendingRoomPurges = Math.max(0, this.pendingRoomPurges - 1);
      }
    });
  }

  // Messages store (single-record reads/writes + indexed pagination via `by_channel_ts`)
  async getMessage(id: string): Promise<ChatMessage | null> {
    const generation = this.roomGeneration;
    const batched = this.pendingMsgBatch.get(id);
    if (batched && batched.generation === generation) return batched.msg;
    const inflight = this.inflightMsgBatch.get(id);
    if (inflight && inflight.generation === generation) return inflight.msg;
    // A failed update (including a deletion) supersedes the older persisted row.
    const pending = this.memMessages.get(id);
    if (pending) return pending;
    while (this.pendingRoomPurges > 0 && generation === this.roomGeneration) {
      await this.roomTxQueue;
    }
    if (generation !== this.roomGeneration) return null;
    const batchedAfter = this.pendingMsgBatch.get(id);
    if (batchedAfter && batchedAfter.generation === generation) return batchedAfter.msg;
    const inflightAfter = this.inflightMsgBatch.get(id);
    if (inflightAfter && inflightAfter.generation === generation) return inflightAfter.msg;
    const pendingAfter = this.memMessages.get(id);
    if (pendingAfter || !this.db || this.roomsInMemoryOnly) return pendingAfter ?? null;
    return new Promise<ChatMessage | null>((resolve) => {
      try {
        const tx = this.db!.transaction('messages', 'readonly');
        const req = tx.objectStore('messages').get(id);
        req.onsuccess = () => {
          if (generation !== this.roomGeneration) return resolve(null);
          const p = this.pendingMsgBatch.get(id);
          if (p && p.generation === generation) return resolve(p.msg);
          const f = this.inflightMsgBatch.get(id);
          if (f && f.generation === generation) return resolve(f.msg);
          resolve(this.memMessages.get(id) ?? (req.result as ChatMessage | undefined) ?? null);
        };
        req.onerror = () => resolve(null);
      } catch (err) {
        this.handleStorageFailure('messages:get', err);
        resolve(this.memMessages.get(id) ?? null);
      }
    });
  }

  async putMessage(msg: ChatMessage): Promise<void> {
    if (!this.db || (this.roomsInMemoryOnly && (this.pendingRoomPurges === 0 || this.isolatedRooms))) {
      this.storeMemMessage(msg);
      return;
    }

    const generation = this.roomGeneration;
    return new Promise<void>((resolve) => {
      const existing = this.pendingMsgBatch.get(msg.id);
      if (existing) {
        existing.msg = msg;
        existing.generation = generation;
        existing.resolvers.push(resolve);
      } else {
        this.pendingMsgBatch.set(msg.id, { msg, generation, resolvers: [resolve] });
      }
      if (!this.msgBatchScheduled && !this.flushingMsgBatch) {
        this.msgBatchScheduled = true;
        queueMicrotask(() => {
          void this.flushPendingMessageBatch();
        });
      }
    });
  }

  private async flushPendingMessageBatch(): Promise<void> {
    this.msgBatchScheduled = false;
    if (this.flushingMsgBatch) return;
    this.flushingMsgBatch = true;
    try {
      while (this.pendingMsgBatch.size > 0) {
        const entries = Array.from(this.pendingMsgBatch.values());
        this.pendingMsgBatch.clear();

        const currentGen = this.roomGeneration;
        const live = entries.filter((entry) => entry.generation === currentGen);
        for (const entry of live) {
          this.inflightMsgBatch.set(entry.msg.id, {
            msg: entry.msg,
            generation: entry.generation,
          });
        }

        try {
          if (live.length === 0) continue;

          // Serialize message writes through roomTxQueue so a fast leave->rejoin cannot commit
          // new-room messages ahead of an in-flight `rooms:purge-all` (`messages.clear()`).
          await this.enqueueRoomTx(async () => {
            if (currentGen !== this.roomGeneration) return;
            if (!this.db || this.roomsInMemoryOnly) {
              for (const entry of live) {
                if (!this.pendingMsgBatch.has(entry.msg.id)) {
                  this.storeMemMessage(entry.msg);
                }
              }
              return;
            }

            const res = await this.runWriteTx('messages', 'messages:put', (tx) => {
              const store = tx.objectStore('messages');
              for (const entry of live) {
                store.put(entry.msg);
              }
            });

            if (currentGen !== this.roomGeneration) return;
            if (res.ok) {
              for (const entry of live) {
                if (!this.pendingMsgBatch.has(entry.msg.id)) {
                  this.memMessages.delete(entry.msg.id);
                }
              }
              return;
            }

            if (res.quota && this.db) {
              const evicted = await this.evictOldestMessages(QUOTA_EVICT_BATCH);
              if (currentGen !== this.roomGeneration) return;
              if (evicted > 0) {
                const retry = await this.runWriteTx('messages', 'messages:put-retry', (tx) => {
                  const store = tx.objectStore('messages');
                  for (const entry of live) {
                    store.put(entry.msg);
                  }
                });
                if (currentGen !== this.roomGeneration) return;
                if (retry.ok) {
                  this.quotaDegraded = false;
                  for (const entry of live) {
                    if (!this.pendingMsgBatch.has(entry.msg.id)) {
                      this.memMessages.delete(entry.msg.id);
                    }
                  }
                  return;
                }
              }
            }
            // Graceful RAM fallback so the active session never loses messages on quota/private mode failure
            for (const entry of live) {
              if (!this.pendingMsgBatch.has(entry.msg.id)) {
                this.storeMemMessage(entry.msg);
              }
            }
          });
        } finally {
          for (const entry of live) {
            if (this.inflightMsgBatch.get(entry.msg.id)?.msg === entry.msg) {
              this.inflightMsgBatch.delete(entry.msg.id);
            }
          }
          for (const entry of entries) {
            for (const resolve of entry.resolvers) resolve();
          }
        }
      }
    } finally {
      this.flushingMsgBatch = false;
      if (this.pendingMsgBatch.size > 0 && !this.msgBatchScheduled) {
        this.msgBatchScheduled = true;
        queueMicrotask(() => {
          void this.flushPendingMessageBatch();
        });
      }
    }
  }

  /** Apply a search predicate before limiting the page, even for very old matches. */
  async queryMessages(
    opts: QueryMessagesOptions,
    filter?: (msg: ChatMessage) => boolean
  ): Promise<ChatMessage[]> {
    const generation = this.roomGeneration;
    while (this.pendingRoomPurges > 0 && generation === this.roomGeneration) {
      await this.roomTxQueue;
    }
    if (generation !== this.roomGeneration) return [];
    const limit = Math.max(1, Math.min(500, Math.trunc(opts.limit) || 1));
    const { channelId, communityId, dmPeerId, localPeerId, beforeTs, beforeId } = opts;
    const matches = (msg: ChatMessage): boolean => {
      if (channelId !== null && msg.channelId !== channelId) return false;
      if (beforeTs !== null && (msg.ts > beforeTs ||
        (msg.ts === beforeTs && (!beforeId || msg.id >= beforeId)))) return false;
      const inConversation = dmPeerId
        ? (msg.peerId === localPeerId && msg.toPeerId === dmPeerId) ||
          (msg.peerId === dmPeerId && msg.toPeerId === localPeerId)
        : msg.toPeerId === null && (msg.communityId ?? null) === communityId;
      return inConversation && (!filter || filter(msg));
    };

    let rows: ChatMessage[] = [];
    const trimPage = (): void => {
      rows.sort(compareMessages);
      if (rows.length > limit) rows.splice(0, rows.length - limit);
    };
    // Scans without an ordered index must also stay bounded when messages contain media.
    const collect = (msg: ChatMessage): void => {
      if (!matches(msg)) return;
      rows.push(msg);
      if (rows.length >= limit * 2) trimPage();
    };

    const db = this.db;
    if (db && !this.roomsInMemoryOnly) {
      const onDiskOnly = (msg: ChatMessage): boolean =>
        !this.memMessages.has(msg.id) && !this.pendingMsgBatch.has(msg.id) && !this.inflightMsgBatch.has(msg.id);
      await new Promise<void>((resolve) => {
        try {
          const store = db.transaction('messages', 'readonly').objectStore('messages');
          const ordered = channelId !== null && typeof IDBKeyRange !== 'undefined';
          let req: IDBRequest<IDBCursorWithValue | null>;
          if (ordered) {
            const range = IDBKeyRange.bound(
              [channelId], [channelId, beforeTs ?? Number.MAX_SAFE_INTEGER], false, beforeTs !== null && !beforeId
            );
            req = store.index('by_channel_ts').openCursor(range, 'prev');
          } else if (communityId && !dmPeerId) {
            req = store.index('by_community').openCursor(communityId);
          } else {
            // DMs without a canonical channel id must be selected by both participants.
            req = store.openCursor();
          }
          req.onsuccess = () => {
            const cursor = req.result;
            if (!cursor || generation !== this.roomGeneration) return resolve();
            const msg = cursor.value as ChatMessage;
            // Shadow disk rows even when the newer RAM value no longer matches the query.
            if (onDiskOnly(msg)) collect(msg);
            if (ordered && rows.length === limit) {
              // A later cursor step may observe a write for an earlier row.
              // Keep scanning if the shadowed row would leave a hole in this page.
              rows = rows.filter(onDiskOnly);
              if (rows.length === limit) return resolve();
            }
            cursor.continue();
          };
          req.onerror = () => {
            this.handleStorageFailure('messages:query', req.error);
            resolve();
          };
        } catch (err) {
          this.handleStorageFailure('messages:query', err);
          resolve();
        }
      });
      rows = rows.filter(onDiskOnly);
    }

    if (generation !== this.roomGeneration) return [];
    for (const msg of this.memMessages.values()) {
      if (!this.pendingMsgBatch.has(msg.id) && !this.inflightMsgBatch.has(msg.id)) collect(msg);
    }
    for (const [id, entry] of this.inflightMsgBatch) {
      if (entry.generation === generation && !this.pendingMsgBatch.has(id)) collect(entry.msg);
    }
    for (const entry of this.pendingMsgBatch.values()) {
      if (entry.generation === generation) collect(entry.msg);
    }
    trimPage();
    return rows;
  }

  // Known peers store
  async putKnownPeer(record: KnownPeerRecord): Promise<void> {
    this.memKnownPeers.set(record.peerId, record);
    if (!this.db) return;
    await this.runWriteTx('known_peers', 'known_peers:put', (tx) => {
      tx.objectStore('known_peers').put(record);
    });
  }

  async listKnownPeers(): Promise<KnownPeerRecord[]> {
    if (!this.db) {
      return Array.from(this.memKnownPeers.values());
    }
    return new Promise<KnownPeerRecord[]>((resolve) => {
      try {
        const tx = this.db!.transaction('known_peers', 'readonly');
        const req = tx.objectStore('known_peers').getAll();
        req.onsuccess = () => {
          const rows = Array.isArray(req.result) ? (req.result as KnownPeerRecord[]) : [];
          resolve(rows.length > 0 ? rows : Array.from(this.memKnownPeers.values()));
        };
        req.onerror = () => resolve(Array.from(this.memKnownPeers.values()));
      } catch (err) {
        this.handleStorageFailure('known_peers:list', err);
        resolve(Array.from(this.memKnownPeers.values()));
      }
    });
  }

  close(): void {
    this.drainPendingMsgBatchResolvers();
    this.releaseRoomLock?.();
    this.releaseRoomLock = undefined;
    try {
      this.db?.close();
    } catch {
      // ignore
    }
    this.db = null;
  }
}
