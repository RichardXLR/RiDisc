// SQLite local storage (rusqlite bundled, WAL mode, foreign keys)
// Tables: local_identity, friends, communities, channels, community_roles,
//         moderation_log, messages, event_log, pending_outbox, peer_cache, app_settings.

use crate::identity::{protect_secret_bytes, unprotect_secret_bytes, IdentityKeypair};
use crate::protocol::{
    AppBehaviorConfig, ChannelKind, ChannelRecord, ChatMessage, CommunityMemberRecord,
    CommunitySummary, FriendRecord, FriendStatus, LocalProfile, MemberRole, ModerationAction,
    ModerationActionRecord, RelayConfig, SignedEvent, DEFAULT_TEXT_CHANNEL_ID, DEFAULT_VOICE_CHANNEL_ID,
};
use crate::security::{sanitize_display_name, sanitize_relay_config};
use crate::{now_ms, CoreError};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use zeroize::Zeroizing;

const MAX_MESSAGES_PER_CHANNEL: i64 = 5_000;
const MAX_EVENT_LOG_ENTRIES: i64 = 10_000;
const MAX_PEER_CACHE_ENTRIES: i64 = 512;
const PRUNE_STRIDE: u64 = 32;

#[derive(Debug, Clone)]
pub struct PendingOutboxItem {
    pub id: i64,
    pub target_peer_id: Option<String>,
    pub topic: Option<String>,
    pub payload_json: String,
    pub created_at: i64,
    pub attempts: i64,
}

#[derive(Debug, Clone)]
pub struct CachedPeerRecord {
    pub peer_id: String,
    pub addrs: Vec<String>,
    pub last_connected: i64,
    pub rtt_ms: Option<u32>,
}

pub(crate) struct CommunityAccess {
    pub owner_peer_id: String,
    pub is_password_room: bool,
    pub gossip_topic: String,
}

pub struct Storage {
    conn: Connection,
    msg_writes: AtomicU64,
    event_writes: AtomicU64,
    peer_cache_writes: AtomicU64,
}

impl Storage {
    /// Start a non-nested SQLite write transaction. Dropping the guard rolls back.
    pub fn begin_write(&self) -> rusqlite::Result<Transaction<'_>> {
        Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)
    }

    pub fn open(path: &Path) -> Result<Self, CoreError> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)?;
        let storage = Self {
            conn,
            msg_writes: AtomicU64::new(0),
            event_writes: AtomicU64::new(0),
            peer_cache_writes: AtomicU64::new(0),
        };
        storage.configure_and_migrate()?;
        Ok(storage)
    }

    pub fn open_in_memory() -> Result<Self, CoreError> {
        let conn = Connection::open_in_memory()?;
        let storage = Self {
            conn,
            msg_writes: AtomicU64::new(0),
            event_writes: AtomicU64::new(0),
            peer_cache_writes: AtomicU64::new(0),
        };
        storage.configure_and_migrate()?;
        Ok(storage)
    }

    fn configure_and_migrate(&self) -> Result<(), CoreError> {
        self.conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA foreign_keys = ON;
            PRAGMA busy_timeout = 5000;
            PRAGMA temp_store = MEMORY;
            PRAGMA cache_size = -2000;
            PRAGMA mmap_size = 0;
            PRAGMA journal_size_limit = 4194304;
            PRAGMA wal_autocheckpoint = 256;

            CREATE TABLE IF NOT EXISTS local_identity (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                peer_id TEXT NOT NULL,
                public_key_hex TEXT NOT NULL,
                protected_seed BLOB NOT NULL,
                dpapi_protected INTEGER NOT NULL DEFAULT 0,
                name TEXT NOT NULL,
                color TEXT NOT NULL,
                avatar TEXT,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS friends (
                peer_id TEXT PRIMARY KEY,
                public_key_hex TEXT NOT NULL,
                name TEXT NOT NULL,
                color TEXT NOT NULL,
                avatar TEXT,
                status TEXT NOT NULL,
                known_addrs_json TEXT NOT NULL DEFAULT '[]',
                last_seen INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS communities (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                owner_peer_id TEXT NOT NULL,
                owner_public_key_hex TEXT NOT NULL,
                is_password_room INTEGER NOT NULL DEFAULT 0,
                gossip_topic TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS channels (
                id TEXT NOT NULL,
                community_id TEXT NOT NULL,
                name TEXT NOT NULL,
                kind TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                PRIMARY KEY (community_id, id),
                FOREIGN KEY (community_id) REFERENCES communities(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS community_roles (
                community_id TEXT NOT NULL,
                peer_id TEXT NOT NULL,
                public_key_hex TEXT NOT NULL DEFAULT '',
                name TEXT NOT NULL DEFAULT '',
                role TEXT NOT NULL,
                muted_until INTEGER,
                banned INTEGER NOT NULL DEFAULT 0,
                updated_at INTEGER NOT NULL,
                updated_event_id TEXT NOT NULL DEFAULT '',
                PRIMARY KEY (community_id, peer_id),
                FOREIGN KEY (community_id) REFERENCES communities(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS moderation_log (
                id TEXT PRIMARY KEY,
                community_id TEXT NOT NULL,
                actor_peer_id TEXT NOT NULL,
                target_peer_id TEXT NOT NULL,
                action TEXT NOT NULL,
                reason TEXT NOT NULL DEFAULT '',
                expires_at INTEGER,
                ts INTEGER NOT NULL,
                signature_hex TEXT NOT NULL,
                FOREIGN KEY (community_id) REFERENCES communities(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS messages (
                id TEXT PRIMARY KEY,
                channel_id TEXT NOT NULL,
                community_id TEXT,
                peer_id TEXT NOT NULL,
                to_peer_id TEXT,
                name TEXT NOT NULL,
                color TEXT NOT NULL,
                avatar TEXT,
                text TEXT NOT NULL DEFAULT '',
                image TEXT,
                audio_json TEXT,
                file_json TEXT,
                reply_to_json TEXT,
                reactions_json TEXT NOT NULL DEFAULT '{}',
                ts INTEGER NOT NULL,
                updated_at INTEGER,
                deleted INTEGER NOT NULL DEFAULT 0,
                signature_hex TEXT,
                verified INTEGER NOT NULL DEFAULT 0,
                pending_sync INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_messages_channel_ts
                ON messages(community_id, channel_id, ts);
            CREATE INDEX IF NOT EXISTS idx_messages_dm_ts
                ON messages(peer_id, to_peer_id, ts);
            CREATE INDEX IF NOT EXISTS idx_messages_dm_rev_ts
                ON messages(to_peer_id, peer_id, ts);
            CREATE INDEX IF NOT EXISTS idx_messages_dm_channel_ts
                ON messages(channel_id, ts) WHERE to_peer_id IS NOT NULL;

            CREATE TABLE IF NOT EXISTS event_log (
                event_id TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                community_id TEXT,
                channel_id TEXT,
                author_peer_id TEXT NOT NULL,
                ts INTEGER NOT NULL,
                raw_json TEXT NOT NULL,
                received_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_event_log_comm_ts
                ON event_log(community_id, ts);
            CREATE INDEX IF NOT EXISTS idx_event_log_dm_replay
                ON event_log(author_peer_id,
                    CASE WHEN json_valid(raw_json) THEN json_extract(raw_json, '$.payload.toPeerId') END,
                    ts, event_id)
                WHERE community_id IS NULL;

            CREATE TABLE IF NOT EXISTS pending_outbox (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                target_peer_id TEXT,
                topic TEXT,
                payload_json TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_pending_outbox_target
                ON pending_outbox(target_peer_id, id);
            CREATE INDEX IF NOT EXISTS idx_event_log_ts
                ON event_log(ts);

            CREATE TABLE IF NOT EXISTS peer_cache (
                peer_id TEXT PRIMARY KEY,
                addrs_json TEXT NOT NULL,
                last_connected INTEGER NOT NULL,
                rtt_ms INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_peer_cache_last_connected
                ON peer_cache(last_connected DESC);

            CREATE TABLE IF NOT EXISTS app_settings (
                key TEXT PRIMARY KEY,
                value_json TEXT NOT NULL
            );
            ",
        )?;
        // Idempotent migration for pre-v2.1.0 databases missing columns
        for stmt in [
            "ALTER TABLE community_roles ADD COLUMN updated_event_id TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE friends ADD COLUMN handle TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE friends ADD COLUMN note TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE friends ADD COLUMN bio TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE friends ADD COLUMN verified INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE peer_cache ADD COLUMN rtt_ms INTEGER",
        ] {
            if let Err(err) = self.conn.execute(stmt, []) {
                if !err.to_string().contains("duplicate column name") {
                    return Err(err.into());
                }
            }
        }
        let _ = self.conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_peer_cache_rtt ON peer_cache(COALESCE(rtt_ms, 999999) ASC, last_connected DESC)",
            [],
        );
        self.configure_message_search()
    }

    fn configure_message_search(&self) -> Result<(), CoreError> {
        // Use the same generated value for triggers and FTS5 external-content
        // rebuilds. Only index the display filename, never the raw metadata.
        const DROP_INDEX: &str = "
            DROP TRIGGER IF EXISTS messages_fts_ai;
            DROP TRIGGER IF EXISTS messages_fts_ad;
            DROP TRIGGER IF EXISTS messages_fts_au;
            DROP TABLE IF EXISTS messages_fts;";
        const CREATE_INDEX: &str = "
            CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
                text, name, file_name,
                content='messages', content_rowid='rowid',
                tokenize='unicode61 remove_diacritics 2'
            );
            CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
                INSERT INTO messages_fts(rowid, text, name, file_name)
                VALUES (new.rowid, new.text, new.name, new.file_name);
            END;
            CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
                INSERT INTO messages_fts(messages_fts, rowid, text, name, file_name)
                VALUES ('delete', old.rowid, old.text, old.name, old.file_name);
            END;
            CREATE TRIGGER IF NOT EXISTS messages_fts_au
            AFTER UPDATE OF text, name, file_json, deleted ON messages BEGIN
                INSERT INTO messages_fts(messages_fts, rowid, text, name, file_name)
                VALUES ('delete', old.rowid, old.text, old.name, old.file_name);
                INSERT INTO messages_fts(rowid, text, name, file_name)
                VALUES (new.rowid, new.text, new.name, new.file_name);
            END;";
        const REBUILD: &str = "
            INSERT INTO messages_fts(messages_fts) VALUES('rebuild');
            INSERT INTO messages_fts(messages_fts, rank) VALUES('integrity-check', 1);";

        let tx = self.begin_write()?;
        let has_filename: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_xinfo('messages') WHERE name = 'file_name')",
            [],
            |row| row.get(0),
        )?;
        if !has_filename {
            tx.execute_batch(DROP_INDEX)?;
            tx.execute_batch(
                "ALTER TABLE messages ADD COLUMN file_name TEXT GENERATED ALWAYS AS (
                    CASE WHEN deleted = 0 AND json_valid(file_json)
                         THEN json_extract(file_json, '$.name') END
                ) VIRTUAL;",
            )?;
        }
        // Old databases may still have a body in a soft-deleted row.
        tx.execute("UPDATE messages SET text = '' WHERE deleted != 0 AND text != ''", [])?;
        tx.execute_batch(CREATE_INDEX)?;
        // COUNT(*) on the FTS table itself reads the backing messages, so
        // compare the index's document count against the actual row count.
        let complete: bool = tx
            .query_row(
                "SELECT (SELECT COUNT(*) FROM messages_fts_docsize) = (SELECT COUNT(*) FROM messages)",
                [],
                |row| row.get(0),
            )
            .unwrap_or(false);
        if (!has_filename || !complete) && tx.execute_batch(REBUILD).is_err() {
            tx.execute_batch(DROP_INDEX)?;
            tx.execute_batch(CREATE_INDEX)?;
            tx.execute_batch(REBUILD)?;
        }
        tx.commit()?;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Local Identity
    // -----------------------------------------------------------------------
    pub fn load_or_create_identity(&self) -> Result<(IdentityKeypair, LocalProfile, bool), CoreError> {
        let existing: Option<(String, String, Vec<u8>, i64, String, String, Option<String>, i64)> =
            self.conn
                .query_row(
                    "SELECT peer_id, public_key_hex, protected_seed, dpapi_protected, name, color, avatar, updated_at
                     FROM local_identity WHERE id = 1",
                    [],
                    |r| {
                        Ok((
                            r.get(0)?,
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get(4)?,
                            r.get(5)?,
                            r.get(6)?,
                            r.get(7)?,
                        ))
                    },
                )
                .optional()?;

        if let Some((peer_id, pub_hex, blob, _dpapi_flag, name, color, avatar, updated_at)) =
            existing
        {
            let (plain_seed_raw, dpapi_used) = unprotect_secret_bytes(&blob)?;
            let plain_seed = Zeroizing::new(plain_seed_raw);
            if plain_seed.len() != 32 {
                return Err(CoreError::Crypto("Stored seed has invalid length".into()));
            }
            let mut seed_arr = Zeroizing::new([0u8; 32]);
            seed_arr.copy_from_slice(&plain_seed);
            let kp = IdentityKeypair::from_seed_bytes(*seed_arr);
            let profile = LocalProfile {
                peer_id,
                public_key_hex: pub_hex,
                name,
                color,
                avatar,
                updated_at,
            };
            return Ok((kp, profile, dpapi_used));
        }

        let kp = IdentityKeypair::generate();
        let now = now_ms();
        let palette = [
            "#5865f2", "#23a55a", "#eb459e", "#f0b232", "#00a8fc", "#ed4245", "#9b59b6", "#1abc9c",
        ];
        let seed_byte = kp.public_key_bytes()[0] as usize;
        let color = palette[seed_byte % palette.len()].to_string();
        let default_name = format!("Piloto{}", 10 + (seed_byte % 89));
        let profile = LocalProfile {
            peer_id: kp.peer_id().to_string(),
            public_key_hex: kp.public_key_hex().to_string(),
            name: default_name,
            color,
            avatar: None,
            updated_at: now,
        };
        let dpapi_used = self.save_identity(&kp, &profile)?;
        Ok((kp, profile, dpapi_used))
    }

    pub fn save_identity(
        &self,
        keypair: &IdentityKeypair,
        profile: &LocalProfile,
    ) -> Result<bool, CoreError> {
        let seed = Zeroizing::new(keypair.seed_bytes());
        let (protected, dpapi_used) = protect_secret_bytes(&*seed)?;
        self.conn.execute(
            "INSERT INTO local_identity (id, peer_id, public_key_hex, protected_seed, dpapi_protected, name, color, avatar, updated_at)
             VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(id) DO UPDATE SET
               peer_id = excluded.peer_id,
               public_key_hex = excluded.public_key_hex,
               protected_seed = excluded.protected_seed,
               dpapi_protected = excluded.dpapi_protected,
               name = excluded.name,
               color = excluded.color,
               avatar = excluded.avatar,
               updated_at = excluded.updated_at",
            params![
                keypair.peer_id(),
                keypair.public_key_hex(),
                protected,
                if dpapi_used { 1 } else { 0 },
                sanitize_display_name(&profile.name, "Usuario"),
                profile.color,
                profile.avatar,
                profile.updated_at
            ],
        )?;
        Ok(dpapi_used)
    }

    pub fn update_profile(&self, profile: &LocalProfile) -> Result<(), CoreError> {
        self.conn.execute(
            "UPDATE local_identity SET name = ?1, color = ?2, avatar = ?3, updated_at = ?4 WHERE id = 1",
            params![profile.name, profile.color, profile.avatar, profile.updated_at],
        )?;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Friends & Blocking
    // -----------------------------------------------------------------------
    pub fn upsert_friend(&self, friend: &FriendRecord) -> Result<(), CoreError> {
        let addrs_json = serde_json::to_string(&friend.known_addrs)?;
        self.conn.execute(
            "INSERT INTO friends (peer_id, public_key_hex, handle, name, note, bio, color, avatar, status, verified, known_addrs_json, last_seen, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(peer_id) DO UPDATE SET
               public_key_hex = CASE WHEN excluded.public_key_hex != '' THEN excluded.public_key_hex ELSE friends.public_key_hex END,
               handle = CASE WHEN excluded.handle != '' THEN excluded.handle ELSE friends.handle END,
               name = excluded.name,
               note = excluded.note,
               bio = CASE WHEN excluded.bio != '' THEN excluded.bio ELSE friends.bio END,
               color = excluded.color,
               avatar = excluded.avatar,
               status = excluded.status,
               verified = CASE WHEN excluded.verified != 0 THEN 1 ELSE friends.verified END,
               known_addrs_json = excluded.known_addrs_json,
               last_seen = excluded.last_seen,
               updated_at = excluded.updated_at",
            params![
                friend.peer_id,
                friend.public_key_hex,
                friend.handle,
                friend.name,
                friend.note,
                friend.bio,
                friend.color,
                friend.avatar,
                friend.status.as_str(),
                if friend.verified { 1i64 } else { 0i64 },
                addrs_json,
                friend.last_seen,
                friend.updated_at
            ],
        )?;
        Ok(())
    }

    pub fn get_friend(&self, peer_id: &str) -> Result<Option<FriendRecord>, CoreError> {
        self.conn
            .query_row(
                "SELECT peer_id, public_key_hex, handle, name, note, bio, color, avatar, status, verified, known_addrs_json, last_seen, updated_at
                 FROM friends WHERE peer_id = ?1",
                params![peer_id],
                |r| {
                    let status_str: String = r.get(8)?;
                    let verified_int: i64 = r.get(9)?;
                    let addrs_str: String = r.get(10)?;
                    let known_addrs: Vec<String> =
                        serde_json::from_str(&addrs_str).unwrap_or_default();
                    Ok(FriendRecord {
                        peer_id: r.get(0)?,
                        public_key_hex: r.get(1)?,
                        handle: r.get(2)?,
                        name: r.get(3)?,
                        note: r.get(4)?,
                        bio: r.get(5)?,
                        color: r.get(6)?,
                        avatar: r.get(7)?,
                        status: FriendStatus::from_str(&status_str),
                        verified: verified_int != 0,
                        known_addrs,
                        online: false,
                        last_seen: r.get(11)?,
                        updated_at: r.get(12)?,
                    })
                },
            )
            .optional()
            .map_err(Into::into)
    }

    pub fn delete_friend(&self, peer_id: &str) -> Result<(), CoreError> {
        self.conn
            .execute("DELETE FROM friends WHERE peer_id = ?1", params![peer_id])?;
        Ok(())
    }

    pub fn list_friends(&self) -> Result<Vec<FriendRecord>, CoreError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT peer_id, public_key_hex, handle, name, note, bio, color, avatar, status, verified, known_addrs_json, last_seen, updated_at
             FROM friends ORDER BY updated_at DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            let status_str: String = r.get(8)?;
            let verified_int: i64 = r.get(9)?;
            let addrs_str: String = r.get(10)?;
            let known_addrs: Vec<String> = serde_json::from_str(&addrs_str).unwrap_or_default();
            Ok(FriendRecord {
                peer_id: r.get(0)?,
                public_key_hex: r.get(1)?,
                handle: r.get(2)?,
                name: r.get(3)?,
                note: r.get(4)?,
                bio: r.get(5)?,
                color: r.get(6)?,
                avatar: r.get(7)?,
                status: FriendStatus::from_str(&status_str),
                verified: verified_int != 0,
                known_addrs,
                online: false,
                last_seen: r.get(11)?,
                updated_at: r.get(12)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn is_peer_blocked(&self, peer_id: &str) -> Result<bool, CoreError> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT status FROM friends WHERE peer_id = ?1")?;
        let status: Option<String> = stmt
            .query_row(params![peer_id], |r| r.get(0))
            .optional()?;
        Ok(status.as_deref() == Some("blocked"))
    }

    pub fn list_blocked_peer_ids(&self) -> Result<Vec<String>, CoreError> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT peer_id FROM friends WHERE status = 'blocked'")?;
        let rows = stmt
            .query_map([], |r| r.get(0))?
            .collect::<Result<Vec<String>, _>>()?;
        Ok(rows)
    }

    pub fn list_community_id_topics(&self) -> Result<Vec<(String, String)>, CoreError> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT id, gossip_topic FROM communities")?;
        let rows = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<Vec<(String, String)>, _>>()?;
        Ok(rows)
    }

    /// Best-effort checkpoints & truncates WAL and asks SQLite to release unused page-cache memory back to the OS.
    pub fn shrink_memory(&self) {
        let _ = self
            .conn
            .execute_batch("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA shrink_memory;");
    }

    // -----------------------------------------------------------------------
    // Communities, Channels, Roles & Moderation
    // -----------------------------------------------------------------------
    pub fn upsert_community(
        &self,
        id: &str,
        name: &str,
        description: &str,
        owner_peer_id: &str,
        owner_public_key_hex: &str,
        is_password_room: bool,
        gossip_topic: &str,
        created_at: i64,
        updated_at: i64,
    ) -> Result<(), CoreError> {
        let transaction = self.begin_write()?;
        self.conn.execute(
            "INSERT INTO communities (id, name, description, owner_peer_id, owner_public_key_hex, is_password_room, gossip_topic, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               description = excluded.description,
               owner_peer_id = CASE WHEN excluded.owner_peer_id != '' THEN excluded.owner_peer_id ELSE communities.owner_peer_id END,
               owner_public_key_hex = CASE WHEN excluded.owner_public_key_hex != '' THEN excluded.owner_public_key_hex ELSE communities.owner_public_key_hex END,
               updated_at = MAX(communities.updated_at, excluded.updated_at)",
            params![
                id,
                name,
                description,
                owner_peer_id,
                owner_public_key_hex,
                if is_password_room { 1 } else { 0 },
                gossip_topic,
                created_at,
                updated_at
            ],
        )?;

        // Ensure default channels always exist
        self.upsert_channel(&ChannelRecord {
            id: DEFAULT_TEXT_CHANNEL_ID.to_string(),
            community_id: id.to_string(),
            name: DEFAULT_TEXT_CHANNEL_ID.to_string(),
            kind: ChannelKind::Text,
            created_at,
        })?;
        self.upsert_channel(&ChannelRecord {
            id: DEFAULT_VOICE_CHANNEL_ID.to_string(),
            community_id: id.to_string(),
            name: "Chamada de Voz".to_string(),
            kind: ChannelKind::Voice,
            created_at,
        })?;
        transaction.commit()?;
        Ok(())
    }

    pub fn upsert_channel(&self, ch: &ChannelRecord) -> Result<(), CoreError> {
        let mut stmt = self.conn.prepare_cached(
            "INSERT INTO channels (id, community_id, name, kind, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(community_id, id) DO UPDATE SET
               name = excluded.name",
        )?;
        stmt.execute(params![
            ch.id,
            ch.community_id,
            ch.name,
            ch.kind.as_str(),
            ch.created_at
        ])?;
        Ok(())
    }

    pub fn upsert_member_role(
        &self,
        community_id: &str,
        member: &CommunityMemberRecord,
    ) -> Result<(), CoreError> {
        self.conn.execute(
            "INSERT INTO community_roles (community_id, peer_id, public_key_hex, name, role, muted_until, banned, updated_at, updated_event_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(community_id, peer_id) DO UPDATE SET
               public_key_hex = CASE WHEN excluded.public_key_hex != '' THEN excluded.public_key_hex ELSE community_roles.public_key_hex END,
               name = CASE WHEN excluded.name != '' THEN excluded.name ELSE community_roles.name END,
               role = excluded.role,
               muted_until = excluded.muted_until,
               banned = excluded.banned,
               updated_at = excluded.updated_at,
               updated_event_id = excluded.updated_event_id",
            params![
                community_id,
                member.peer_id,
                member.public_key_hex,
                member.name,
                member.role.as_str(),
                member.muted_until,
                if member.banned { 1 } else { 0 },
                member.updated_at,
                member.updated_event_id
            ],
        )?;
        Ok(())
    }

    pub fn get_member_role(
        &self,
        community_id: &str,
        peer_id: &str,
    ) -> Result<Option<CommunityMemberRecord>, CoreError> {
        self.conn
            .query_row(
                "SELECT peer_id, public_key_hex, name, role, muted_until, banned, updated_at, updated_event_id
                 FROM community_roles WHERE community_id = ?1 AND peer_id = ?2",
                params![community_id, peer_id],
                |r| {
                    let role_str: String = r.get(3)?;
                    let banned: i64 = r.get(5)?;
                    Ok(CommunityMemberRecord {
                        peer_id: r.get(0)?,
                        public_key_hex: r.get(1)?,
                        name: r.get(2)?,
                        role: MemberRole::from_str(&role_str),
                        muted_until: r.get(4)?,
                        banned: banned != 0,
                        updated_at: r.get(6)?,
                        updated_event_id: r.get(7)?,
                    })
                },
            )
            .optional()
            .map_err(Into::into)
    }

    pub fn insert_moderation_log(&self, rec: &ModerationActionRecord) -> Result<(), CoreError> {
        self.conn.execute(
            "INSERT OR IGNORE INTO moderation_log (id, community_id, actor_peer_id, target_peer_id, action, reason, expires_at, ts, signature_hex)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                rec.id,
                rec.community_id,
                rec.actor_peer_id,
                rec.target_peer_id,
                rec.action.as_str(),
                rec.reason,
                rec.expires_at,
                rec.ts,
                rec.signature_hex
            ],
        )?;
        Ok(())
    }

    pub fn list_moderation_log(
        &self,
        community_id: &str,
    ) -> Result<Vec<ModerationActionRecord>, CoreError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT id, community_id, actor_peer_id, target_peer_id, action, reason, expires_at, ts, signature_hex
             FROM moderation_log WHERE community_id = ?1 ORDER BY ts DESC LIMIT 100",
        )?;
        let rows = stmt.query_map(params![community_id], |r| {
            let act_str: String = r.get(4)?;
            Ok(ModerationActionRecord {
                id: r.get(0)?,
                community_id: r.get(1)?,
                actor_peer_id: r.get(2)?,
                target_peer_id: r.get(3)?,
                action: ModerationAction::from_str(&act_str).unwrap_or(ModerationAction::Mute),
                reason: r.get(5)?,
                expires_at: r.get(6)?,
                ts: r.get(7)?,
                signature_hex: r.get(8)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_community_topic(&self, community_id: &str) -> Result<Option<String>, CoreError> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT gossip_topic FROM communities WHERE id = ?1")?;
        stmt.query_row(params![community_id], |r| r.get(0))
            .optional()
            .map_err(Into::into)
    }

    pub(crate) fn community_access(&self, id: &str) -> Result<Option<CommunityAccess>, CoreError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT owner_peer_id, is_password_room, gossip_topic FROM communities WHERE id = ?1",
        )?;
        stmt.query_row([id], |row| {
            Ok(CommunityAccess {
                owner_peer_id: row.get(0)?,
                is_password_room: row.get(1)?,
                gossip_topic: row.get(2)?,
            })
        })
        .optional()
        .map_err(Into::into)
    }

    pub fn get_community(
        &self,
        community_id: &str,
        my_peer_id: &str,
    ) -> Result<Option<CommunitySummary>, CoreError> {
        let row: Option<(String, String, String, String, String, i64, i64, i64)> = self
            .conn
            .query_row(
                "SELECT id, name, description, owner_peer_id, owner_public_key_hex, is_password_room, created_at, updated_at
                 FROM communities WHERE id = ?1",
                params![community_id],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get(7)?,
                    ))
                },
            )
            .optional()?;

        let Some((id, name, description, owner_peer_id, owner_pub, is_pw, created_at, updated_at)) =
            row
        else {
            return Ok(None);
        };

        let channels = self.list_channels(&id)?;
        let members = self.list_community_members(&id)?;
        let my_role = if owner_peer_id == my_peer_id {
            MemberRole::Owner
        } else {
            members
                .iter()
                .find(|m| m.peer_id == my_peer_id)
                .map(|m| m.role)
                .unwrap_or(MemberRole::Member)
        };

        Ok(Some(CommunitySummary {
            id,
            name,
            description,
            owner_peer_id,
            owner_public_key_hex: owner_pub,
            my_role,
            is_password_room: is_pw != 0,
            channels,
            members: Some(members),
            created_at,
            updated_at,
        }))
    }

    pub fn list_communities(&self, my_peer_id: &str) -> Result<Vec<CommunitySummary>, CoreError> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT id FROM communities ORDER BY updated_at DESC")?;
        let ids: Vec<String> = stmt
            .query_map([], |r| r.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        let mut out = Vec::with_capacity(ids.len());
        for id in ids {
            if let Some(c) = self.get_community(&id, my_peer_id)? {
                out.push(c);
            }
        }
        Ok(out)
    }

    pub fn list_all_community_topics(&self) -> Result<Vec<String>, CoreError> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT gossip_topic FROM communities")?;
        let topics = stmt
            .query_map([], |r| r.get(0))?
            .collect::<Result<Vec<String>, _>>()?;
        Ok(topics)
    }

    /// Permanently removes a single ephemeral room and all of its messages, events,
    /// moderation logs, channels, and role records from local SQLite storage.
    pub fn purge_room_data(&self, community_id: &str) -> Result<(), CoreError> {
        let tx = self.begin_write()?;
        let topic: Option<String> = tx
            .query_row(
                "SELECT gossip_topic FROM communities WHERE id = ?1",
                params![community_id],
                |r| r.get(0),
            )
            .optional()?;
        tx.execute(
            "DELETE FROM messages WHERE community_id = ?1",
            params![community_id],
        )?;
        tx.execute(
            "DELETE FROM event_log WHERE community_id = ?1",
            params![community_id],
        )?;
        if let Some(t) = topic {
            tx.execute("DELETE FROM pending_outbox WHERE topic = ?1", params![t])?;
        }
        tx.execute(
            "DELETE FROM moderation_log WHERE community_id = ?1",
            params![community_id],
        )?;
        tx.execute(
            "DELETE FROM community_roles WHERE community_id = ?1",
            params![community_id],
        )?;
        tx.execute(
            "DELETE FROM channels WHERE community_id = ?1",
            params![community_id],
        )?;
        tx.execute("DELETE FROM communities WHERE id = ?1", params![community_id])?;
        tx.commit()?;
        let _ = self
            .conn
            .execute_batch("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA shrink_memory;");
        Ok(())
    }

    /// Permanently wipes ALL ephemeral room data, chat/DM messages, event logs, and
    /// pending outbox records while preserving local identity, friends, and app settings.
    pub fn purge_all_ephemeral_rooms(&self) -> Result<(), CoreError> {
        let tx = self.begin_write()?;
        tx.execute("DELETE FROM messages", [])?;
        tx.execute("DELETE FROM event_log", [])?;
        tx.execute("DELETE FROM pending_outbox", [])?;
        tx.execute("DELETE FROM moderation_log", [])?;
        tx.execute("DELETE FROM community_roles", [])?;
        tx.execute("DELETE FROM channels", [])?;
        tx.execute("DELETE FROM communities", [])?;
        tx.commit()?;
        let _ = self
            .conn
            .execute_batch("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA shrink_memory;");
        Ok(())
    }

    fn list_channels(&self, community_id: &str) -> Result<Vec<ChannelRecord>, CoreError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT id, community_id, name, kind, created_at FROM channels WHERE community_id = ?1 ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map(params![community_id], |r| {
            let kind_str: String = r.get(3)?;
            Ok(ChannelRecord {
                id: r.get(0)?,
                community_id: r.get(1)?,
                name: r.get(2)?,
                kind: ChannelKind::from_str(&kind_str),
                created_at: r.get(4)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    fn list_community_members(
        &self,
        community_id: &str,
    ) -> Result<Vec<CommunityMemberRecord>, CoreError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT peer_id, public_key_hex, name, role, muted_until, banned, updated_at, updated_event_id
             FROM community_roles WHERE community_id = ?1 ORDER BY updated_at ASC",
        )?;
        let rows = stmt.query_map(params![community_id], |r| {
            let role_str: String = r.get(3)?;
            let banned: i64 = r.get(5)?;
            Ok(CommunityMemberRecord {
                peer_id: r.get(0)?,
                public_key_hex: r.get(1)?,
                name: r.get(2)?,
                role: MemberRole::from_str(&role_str),
                muted_until: r.get(4)?,
                banned: banned != 0,
                updated_at: r.get(6)?,
                updated_event_id: r.get(7)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    // -----------------------------------------------------------------------
    // Messages & Paginated History
    // -----------------------------------------------------------------------
    pub fn upsert_message(&self, msg: &ChatMessage) -> Result<(), CoreError> {
        // Normalize a deletion even when it is the first version seen on this device.
        let mut tombstone;
        let msg = if msg.deleted.unwrap_or(false) {
            tombstone = msg.clone();
            tombstone.text.clear();
            tombstone.image = None;
            tombstone.audio = None;
            tombstone.file = None;
            tombstone.reply_to = None;
            tombstone.reactions.clear();
            &tombstone
        } else {
            msg
        };
        let audio_json = msg
            .audio
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let file_json = msg.file.as_ref().map(serde_json::to_string).transpose()?;
        let reply_json = msg
            .reply_to
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let reactions_owned: String;
        let reactions_json: &str = if msg.reactions.is_empty() {
            "{}"
        } else {
            reactions_owned = serde_json::to_string(&msg.reactions)?;
            &reactions_owned
        };

        let mut stmt = self.conn.prepare_cached(
            "INSERT INTO messages (
                id, channel_id, community_id, peer_id, to_peer_id, name, color, avatar,
                text, image, audio_json, file_json, reply_to_json, reactions_json,
                ts, updated_at, deleted, signature_hex, verified, pending_sync
            ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20)
            ON CONFLICT(id) DO UPDATE SET
                text = excluded.text,
                image = excluded.image,
                audio_json = excluded.audio_json,
                file_json = excluded.file_json,
                reply_to_json = CASE WHEN excluded.deleted != 0 THEN NULL ELSE messages.reply_to_json END,
                reactions_json = CASE
                    WHEN excluded.deleted != 0 THEN '{}'
                    WHEN excluded.reactions_json = '{}' AND messages.reactions_json != '{}' THEN messages.reactions_json
                    ELSE excluded.reactions_json
                END,
                updated_at = CASE WHEN messages.updated_at > COALESCE(excluded.updated_at, 0)
                    THEN messages.updated_at ELSE COALESCE(excluded.updated_at, messages.updated_at) END,
                deleted = MAX(messages.deleted, excluded.deleted),
                pending_sync = excluded.pending_sync
            WHERE messages.peer_id = excluded.peer_id
              AND messages.deleted = 0
              AND (excluded.deleted != 0 OR messages.updated_at IS NULL
                   OR excluded.updated_at >= messages.updated_at)
              AND messages.community_id IS excluded.community_id
              AND messages.to_peer_id IS excluded.to_peer_id
              AND messages.channel_id = excluded.channel_id",
        )?;
        stmt.execute(params![
            msg.id,
            msg.channel_id,
            msg.community_id,
            msg.peer_id,
            msg.to_peer_id,
            msg.name,
            msg.color,
            msg.avatar,
            msg.text,
            msg.image,
            audio_json,
            file_json,
            reply_json,
            reactions_json,
            msg.ts,
            msg.updated_at,
            if msg.deleted.unwrap_or(false) { 1 } else { 0 },
            msg.signature_hex,
            if msg.verified.unwrap_or(false) { 1 } else { 0 },
            if msg.pending_sync.unwrap_or(false) { 1 } else { 0 },
        ])?;

        // Amortize channel pruning (every PRUNE_STRIDE writes) to avoid scanning on every single message
        let n = self.msg_writes.fetch_add(1, Ordering::Relaxed) + 1;
        if n % PRUNE_STRIDE == 0 {
            self.prune_channel_messages(
                msg.community_id.as_deref(),
                &msg.channel_id,
                msg.to_peer_id.is_some(),
            )?;
        }
        Ok(())
    }

    fn prune_channel_messages(
        &self,
        community_id: Option<&str>,
        channel_id: &str,
        is_dm: bool,
    ) -> Result<(), CoreError> {
        if is_dm {
            let mut stmt = self.conn.prepare_cached(
                "DELETE FROM messages WHERE id IN (
                    SELECT id FROM messages
                    WHERE channel_id = ?1 AND to_peer_id IS NOT NULL
                    ORDER BY ts DESC, id DESC
                    LIMIT -1 OFFSET ?2
                )",
            )?;
            stmt.execute(params![channel_id, MAX_MESSAGES_PER_CHANNEL])?;
        } else {
            let mut stmt = self.conn.prepare_cached(
                "DELETE FROM messages WHERE id IN (
                    SELECT id FROM messages
                    WHERE community_id IS ?1 AND channel_id = ?2 AND to_peer_id IS NULL
                    ORDER BY ts DESC, id DESC
                    LIMIT -1 OFFSET ?3
                )",
            )?;
            stmt.execute(params![community_id, channel_id, MAX_MESSAGES_PER_CHANNEL])?;
        }
        Ok(())
    }

    pub fn get_message(&self, id: &str) -> Result<Option<ChatMessage>, CoreError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT id, channel_id, community_id, peer_id, to_peer_id, name, color, avatar,
                    text, image, audio_json, file_json, reply_to_json, reactions_json,
                    ts, updated_at, deleted, signature_hex, verified, pending_sync
             FROM messages WHERE id = ?1",
        )?;
        stmt.query_row(params![id], Self::row_to_message)
            .optional()
            .map_err(Into::into)
    }

    pub fn list_messages(
        &self,
        my_peer_id: &str,
        channel_id: &str,
        community_id: Option<&str>,
        dm_peer_id: Option<&str>,
        before_ts: Option<i64>,
        limit: u32,
    ) -> Result<Vec<ChatMessage>, CoreError> {
        self.list_messages_before(
            my_peer_id,
            channel_id,
            community_id,
            dm_peer_id,
            before_ts.map(|ts| (ts, "")),
            limit,
        )
    }

    /// Cursor uses the same ordering as the result. An empty id excludes the whole millisecond.
    pub fn list_messages_before(
        &self,
        my_peer_id: &str,
        channel_id: &str,
        community_id: Option<&str>,
        dm_peer_id: Option<&str>,
        cursor: Option<(i64, &str)>,
        limit: u32,
    ) -> Result<Vec<ChatMessage>, CoreError> {
        let cap = limit.clamp(1, 500) as i64;
        let (before, before_id) = cursor.unwrap_or((i64::MAX, ""));
        let mut out = Vec::with_capacity(cap.min(128) as usize);

        if let Some(other) = dm_peer_id {
            let mut stmt = self.conn.prepare_cached(
                "SELECT id, channel_id, community_id, peer_id, to_peer_id, name, color, avatar,
                        text, image, audio_json, file_json, reply_to_json, reactions_json,
                        ts, updated_at, deleted, signature_hex, verified, pending_sync
                 FROM messages
                 WHERE ((peer_id = ?1 AND to_peer_id = ?2) OR (peer_id = ?2 AND to_peer_id = ?1))
                   AND channel_id = ?6
                   AND (ts, id) < (?3, ?5)
                 ORDER BY ts DESC, id DESC LIMIT ?4",
            )?;
            let rows = stmt.query_map(
                params![my_peer_id, other, before, cap, before_id, channel_id],
                Self::row_to_message,
            )?;
            for row in rows {
                out.push(row?);
            }
        } else {
            // `community_id IS ?2` is NULL-safe AND allows SQLite to use `idx_messages_channel_ts`!
            let mut stmt = self.conn.prepare_cached(
                "SELECT id, channel_id, community_id, peer_id, to_peer_id, name, color, avatar,
                        text, image, audio_json, file_json, reply_to_json, reactions_json,
                        ts, updated_at, deleted, signature_hex, verified, pending_sync
                 FROM messages
                 WHERE community_id IS ?2
                   AND channel_id = ?1
                   AND to_peer_id IS NULL
                   AND (ts, id) < (?3, ?5)
                 ORDER BY ts DESC, id DESC LIMIT ?4",
            )?;
            let rows = stmt.query_map(
                params![channel_id, community_id, before, cap, before_id],
                Self::row_to_message,
            )?;
            for row in rows {
                out.push(row?);
            }
        }

        out.reverse(); // ascending chronological order
        Ok(out)
    }

    pub fn mark_message_deleted(&self, id: &str, ts: i64) -> Result<(), CoreError> {
        let mut stmt = self.conn.prepare_cached(
            "UPDATE messages SET deleted = 1, text = '', image = NULL, audio_json = NULL,
             file_json = NULL, reply_to_json = NULL, reactions_json = '{}', updated_at = ?2 WHERE id = ?1",
        )?;
        stmt.execute(params![id, ts])?;
        Ok(())
    }

    pub fn update_message_reactions(
        &self,
        id: &str,
        reactions: &BTreeMap<String, Vec<String>>,
        ts: i64,
    ) -> Result<(), CoreError> {
        let json_owned: String;
        let json: &str = if reactions.is_empty() {
            "{}"
        } else {
            json_owned = serde_json::to_string(reactions)?;
            &json_owned
        };
        let mut stmt = self.conn.prepare_cached(
            "UPDATE messages SET reactions_json = ?2, updated_at = MAX(COALESCE(updated_at, 0), ?3)
             WHERE id = ?1 AND deleted = 0",
        )?;
        stmt.execute(params![id, json, ts])?;
        Ok(())
    }

    /// Instant full-text search over persisted messages using SQLite FTS5 (`unicode61 remove_diacritics 2`).
    /// Matches word prefixes in the text, author and attachment name within one conversation or room.
    pub fn search_messages(
        &self,
        raw_query: &str,
        community_id: Option<&str>,
        channel_id: Option<&str>,
        local_peer_id: Option<&str>,
        dm_peer_id: Option<&str>,
        limit: u32,
    ) -> Result<Vec<ChatMessage>, CoreError> {
        let fts_query = build_safe_fts5_query(raw_query);
        if fts_query.is_empty() {
            return Ok(Vec::new());
        }
        let lim = limit.clamp(1, 100) as i64;
        let mut out = Vec::new();

        if let Some(partner_pid) = dm_peer_id {
            let Some(local_pid) = local_peer_id else { return Ok(out) };
            let mut stmt = self.conn.prepare_cached(
                "SELECT m.id, m.channel_id, m.community_id, m.peer_id, m.to_peer_id, m.name, m.color, m.avatar,
                        m.text, m.image, m.audio_json, m.file_json, m.reply_to_json, m.reactions_json,
                        m.ts, m.updated_at, m.deleted, m.signature_hex, m.verified, m.pending_sync
                 FROM messages_fts f
                 JOIN messages m ON m.rowid = f.rowid
                 WHERE messages_fts MATCH ?1
                   AND m.deleted = 0
                   AND ((m.peer_id = ?2 AND m.to_peer_id = ?3) OR (m.peer_id = ?3 AND m.to_peer_id = ?2))
                   AND (?5 IS NULL OR m.channel_id = ?5)
                 ORDER BY m.ts DESC, m.id DESC
                 LIMIT ?4",
            )?;
            let rows = stmt.query_map(
                params![fts_query, local_pid, partner_pid, lim, channel_id],
                Self::row_to_message,
            )?;
            for r in rows {
                out.push(r?);
            }
        } else {
            // Match the web default when no scope is provided. A room alone includes all its channels.
            let channel = channel_id.or_else(|| community_id.is_none().then_some(DEFAULT_TEXT_CHANNEL_ID));
            let mut stmt = self.conn.prepare_cached(
                "SELECT m.id, m.channel_id, m.community_id, m.peer_id, m.to_peer_id, m.name, m.color, m.avatar,
                        m.text, m.image, m.audio_json, m.file_json, m.reply_to_json, m.reactions_json,
                        m.ts, m.updated_at, m.deleted, m.signature_hex, m.verified, m.pending_sync
                 FROM messages_fts f
                 JOIN messages m ON m.rowid = f.rowid
                 WHERE messages_fts MATCH ?1
                   AND m.deleted = 0
                   AND m.community_id IS ?2
                   AND (?3 IS NULL OR m.channel_id = ?3)
                   AND m.to_peer_id IS NULL
                 ORDER BY m.ts DESC, m.id DESC
                 LIMIT ?4",
            )?;
            let rows = stmt.query_map(params![fts_query, community_id, channel, lim], Self::row_to_message)?;
            for r in rows {
                out.push(r?);
            }
        }

        Ok(out)
    }

    fn row_to_message(r: &rusqlite::Row<'_>) -> rusqlite::Result<ChatMessage> {
        use rusqlite::types::ValueRef;
        let audio = match r.get_ref(10)? {
            ValueRef::Text(b) => serde_json::from_slice(b).ok(),
            _ => None,
        };
        let file = match r.get_ref(11)? {
            ValueRef::Text(b) => serde_json::from_slice(b).ok(),
            _ => None,
        };
        let reply_to = match r.get_ref(12)? {
            ValueRef::Text(b) => serde_json::from_slice(b).ok(),
            _ => None,
        };
        let reactions = match r.get_ref(13)? {
            ValueRef::Text(b) if b.is_empty() || b == b"{}" => BTreeMap::new(),
            ValueRef::Text(b) => serde_json::from_slice(b).unwrap_or_default(),
            _ => BTreeMap::new(),
        };
        let deleted: i64 = r.get(16)?;
        let verified: i64 = r.get(18)?;
        let pending: i64 = r.get(19)?;

        Ok(ChatMessage {
            id: r.get(0)?,
            channel_id: r.get(1)?,
            community_id: r.get(2)?,
            peer_id: r.get(3)?,
            to_peer_id: r.get(4)?,
            name: r.get(5)?,
            color: r.get(6)?,
            avatar: r.get(7)?,
            text: r.get(8)?,
            image: r.get(9)?,
            audio,
            file,
            reply_to,
            reactions,
            ts: r.get(14)?,
            updated_at: r.get(15)?,
            deleted: if deleted != 0 { Some(true) } else { None },
            signature_hex: r.get(17)?,
            verified: Some(verified != 0),
            pending_sync: if pending != 0 { Some(true) } else { None },
        })
    }

    // -----------------------------------------------------------------------
    // Event Log (Deduplication + Sync Replay)
    // -----------------------------------------------------------------------
    pub fn has_event(&self, event_id: &str) -> Result<bool, CoreError> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT 1 FROM event_log WHERE event_id = ?1")?;
        let found: Option<i64> = stmt.query_row(params![event_id], |r| r.get(0)).optional()?;
        Ok(found.is_some())
    }

    pub fn record_signed_event(&self, event: &SignedEvent) -> Result<String, CoreError> {
        let raw = serde_json::to_string(event)?;
        self.insert_event_log(
            &event.event_id,
            event.kind.as_str(),
            event.community_id.as_deref(),
            event.channel_id.as_deref(),
            &event.author_peer_id,
            event.ts,
            &raw,
        )?;
        Ok(raw)
    }

    pub fn insert_event_log(
        &self,
        event_id: &str,
        kind: &str,
        community_id: Option<&str>,
        channel_id: Option<&str>,
        author_peer_id: &str,
        ts: i64,
        raw_json: &str,
    ) -> Result<bool, CoreError> {
        let inserted = {
            let mut stmt = self.conn.prepare_cached(
                "INSERT OR IGNORE INTO event_log (event_id, kind, community_id, channel_id, author_peer_id, ts, raw_json, received_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )?;
            stmt.execute(params![
                event_id,
                kind,
                community_id,
                channel_id,
                author_peer_id,
                ts,
                raw_json,
                now_ms()
            ])?
        };
        if inserted > 0 {
            let n = self.event_writes.fetch_add(1, Ordering::Relaxed) + 1;
            if n % PRUNE_STRIDE == 0 {
                let total: i64 = self
                    .conn
                    .prepare_cached("SELECT COUNT(*) FROM event_log")
                    .and_then(|mut s| s.query_row([], |r| r.get(0)))
                    .unwrap_or(0);
                if total > MAX_EVENT_LOG_ENTRIES + 250 {
                    if let Ok(mut del) = self.conn.prepare_cached(
                        "DELETE FROM event_log WHERE event_id IN (
                            SELECT event_id FROM event_log ORDER BY ts DESC, event_id DESC LIMIT -1 OFFSET ?1
                        )",
                    ) {
                        let _ = del.execute(params![MAX_EVENT_LOG_ENTRIES]);
                    }
                }
            }
        }
        Ok(inserted > 0)
    }

    pub fn list_events_since(
        &self,
        community_id: Option<&str>,
        since_ts: i64,
        limit: u32,
    ) -> Result<Vec<String>, CoreError> {
        // `community_id IS ?1` is NULL-safe AND uses `idx_event_log_comm_ts` directly!
        let mut stmt = self.conn.prepare_cached(
            "SELECT raw_json FROM event_log
             WHERE community_id IS ?1 AND ts >= ?2
             ORDER BY ts ASC, event_id ASC LIMIT ?3",
        )?;
        let cap = limit.clamp(1, 500) as i64;
        let rows = stmt.query_map(params![community_id, since_ts, cap], |r| r.get(0))?;
        let mut out = Vec::with_capacity(cap.min(128) as usize);
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub(crate) fn list_dm_events_since(
        &self,
        local: &str,
        remote: &str,
        since_ts: i64,
        limit: u32,
    ) -> Result<Vec<String>, CoreError> {
        // Both directions seek the pair index, then SQLite merges them in replay order.
        let mut stmt = self.conn.prepare_cached(
            "WITH dm AS NOT MATERIALIZED (
                SELECT raw_json, ts, event_id, author_peer_id,
                       CASE WHEN json_valid(raw_json) THEN json_extract(raw_json, '$.payload.toPeerId') END AS recipient
                FROM event_log WHERE community_id IS NULL AND ts >= ?3
             )
             SELECT raw_json, ts, event_id FROM dm WHERE author_peer_id = ?1 AND recipient = ?2
             UNION ALL
             SELECT raw_json, ts, event_id FROM dm WHERE author_peer_id = ?2 AND recipient = ?1 AND ?1 != ?2
             ORDER BY ts, event_id LIMIT ?4",
        )?;
        let rows = stmt.query_map(params![local, remote, since_ts, limit], |row| row.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn explain_query_plan(&self, sql: &str) -> Result<Vec<String>, CoreError> {
        let explain = format!("EXPLAIN QUERY PLAN {sql}");
        let mut stmt = self.conn.prepare(&explain)?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(3))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    // -----------------------------------------------------------------------
    // Pending Outbox (Offline Delivery Queue)
    // -----------------------------------------------------------------------
    pub fn enqueue_outbox(
        &self,
        target_peer_id: Option<&str>,
        topic: Option<&str>,
        payload_json: &str,
    ) -> Result<i64, CoreError> {
        let mut stmt = self.conn.prepare_cached(
            "INSERT INTO pending_outbox (target_peer_id, topic, payload_json, created_at, attempts)
             VALUES (?1, ?2, ?3, ?4, 0)",
        )?;
        stmt.execute(params![target_peer_id, topic, payload_json, now_ms()])?;
        Ok(self.conn.last_insert_rowid())
    }

    pub fn list_outbox_for_peer(&self, peer_id: &str) -> Result<Vec<PendingOutboxItem>, CoreError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT id, target_peer_id, topic, payload_json, created_at, attempts
             FROM pending_outbox WHERE target_peer_id = ?1 ORDER BY id ASC LIMIT 100",
        )?;
        let rows = stmt.query_map(params![peer_id], |r| {
            Ok(PendingOutboxItem {
                id: r.get(0)?,
                target_peer_id: r.get(1)?,
                topic: r.get(2)?,
                payload_json: r.get(3)?,
                created_at: r.get(4)?,
                attempts: r.get(5)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn list_all_outbox(&self, limit: u32) -> Result<Vec<PendingOutboxItem>, CoreError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT id, target_peer_id, topic, payload_json, created_at, attempts
             FROM pending_outbox ORDER BY id ASC LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit.clamp(1, 200) as i64], |r| {
            Ok(PendingOutboxItem {
                id: r.get(0)?,
                target_peer_id: r.get(1)?,
                topic: r.get(2)?,
                payload_json: r.get(3)?,
                created_at: r.get(4)?,
                attempts: r.get(5)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn remove_outbox_item(&self, id: i64) -> Result<(), CoreError> {
        let mut stmt = self
            .conn
            .prepare_cached("DELETE FROM pending_outbox WHERE id = ?1")?;
        stmt.execute(params![id])?;
        Ok(())
    }

    pub fn increment_outbox_attempt(&self, id: i64) -> Result<(), CoreError> {
        let mut stmt = self
            .conn
            .prepare_cached("UPDATE pending_outbox SET attempts = attempts + 1 WHERE id = ?1")?;
        stmt.execute(params![id])?;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Peer Cache (Persistent Known Multiaddrs Ranked by RTT for Fast Reconnect)
    // -----------------------------------------------------------------------
    pub fn upsert_peer_cache(&self, peer_id: &str, addrs: &[String]) -> Result<(), CoreError> {
        self.upsert_peer_cache_with_rtt(peer_id, addrs, None)
    }

    pub fn upsert_peer_cache_with_rtt(
        &self,
        peer_id: &str,
        addrs: &[String],
        rtt_ms: Option<u32>,
    ) -> Result<(), CoreError> {
        let json = serde_json::to_string(addrs)?;
        let rtt_i64 = rtt_ms.map(|v| v as i64);
        {
            let mut stmt = self.conn.prepare_cached(
                "INSERT INTO peer_cache (peer_id, addrs_json, last_connected, rtt_ms)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(peer_id) DO UPDATE SET
                   addrs_json = excluded.addrs_json,
                   last_connected = excluded.last_connected,
                   rtt_ms = COALESCE(excluded.rtt_ms, peer_cache.rtt_ms)",
            )?;
            stmt.execute(params![peer_id, json, now_ms(), rtt_i64])?;
        }
        let n = self.peer_cache_writes.fetch_add(1, Ordering::Relaxed) + 1;
        if n % PRUNE_STRIDE == 0 {
            let mut del = self.conn.prepare_cached(
                "DELETE FROM peer_cache WHERE peer_id IN (
                    SELECT peer_id FROM peer_cache ORDER BY COALESCE(rtt_ms, 999999) ASC, last_connected DESC LIMIT -1 OFFSET ?1
                )",
            )?;
            del.execute(params![MAX_PEER_CACHE_ENTRIES])?;
        }
        Ok(())
    }

    pub fn update_peer_cache_rtt(&self, peer_id: &str, rtt_ms: u32) -> Result<(), CoreError> {
        let mut stmt = self.conn.prepare_cached(
            "UPDATE peer_cache SET rtt_ms = ?2, last_connected = ?3 WHERE peer_id = ?1",
        )?;
        stmt.execute(params![peer_id, rtt_ms as i64, now_ms()])?;
        Ok(())
    }

    pub fn list_peer_cache(&self) -> Result<Vec<CachedPeerRecord>, CoreError> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT peer_id, addrs_json, last_connected, rtt_ms
             FROM peer_cache
             ORDER BY COALESCE(rtt_ms, 999999) ASC, last_connected DESC
             LIMIT 128",
        )?;
        let rows = stmt.query_map([], |r| {
            let addrs = match r.get_ref(1)? {
                rusqlite::types::ValueRef::Text(b) => {
                    serde_json::from_slice(b).unwrap_or_default()
                }
                _ => Vec::new(),
            };
            let rtt: Option<i64> = r.get(3)?;
            Ok(CachedPeerRecord {
                peer_id: r.get(0)?,
                addrs,
                last_connected: r.get(2)?,
                rtt_ms: rtt.and_then(|v| u32::try_from(v).ok()),
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    // -----------------------------------------------------------------------
    // App Settings (Relay Opt-In, Behavior Config)
    // -----------------------------------------------------------------------
    pub fn get_setting<T: serde::de::DeserializeOwned>(&self, key: &str) -> Result<Option<T>, CoreError> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT value_json FROM app_settings WHERE key = ?1")?;
        let raw: Option<String> = stmt.query_row(params![key], |r| r.get(0)).optional()?;
        match raw {
            Some(s) => Ok(Some(serde_json::from_str(&s)?)),
            None => Ok(None),
        }
    }

    pub fn set_setting<T: serde::Serialize>(&self, key: &str, value: &T) -> Result<(), CoreError> {
        let json = serde_json::to_string(value)?;
        let mut stmt = self.conn.prepare_cached(
            "INSERT INTO app_settings (key, value_json) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
        )?;
        stmt.execute(params![key, json])?;
        Ok(())
    }

    pub fn load_relay_config(&self) -> Result<RelayConfig, CoreError> {
        Ok(sanitize_relay_config(
            self.get_setting("relay_config")?.unwrap_or_default(),
        ))
    }

    pub fn save_relay_config(&self, cfg: RelayConfig) -> Result<RelayConfig, CoreError> {
        let clean = sanitize_relay_config(cfg);
        self.set_setting("relay_config", &clean)?;
        Ok(clean)
    }

    pub fn load_app_behavior(&self) -> Result<AppBehaviorConfig, CoreError> {
        Ok(self.get_setting("app_behavior")?.unwrap_or_default())
    }

    pub fn save_app_behavior(&self, cfg: AppBehaviorConfig) -> Result<AppBehaviorConfig, CoreError> {
        self.set_setting("app_behavior", &cfg)?;
        Ok(cfg)
    }
}

/// Converts raw user input into a safe FTS5 prefix-AND query (`"tok1"* "tok2"*`),
/// neutralizing FTS5 operators (`OR`, `NOT`, `NEAR`, quotes, wildcards) against injection.
pub fn build_safe_fts5_query(raw: &str) -> String {
    let mut terms = Vec::new();
    // Split at punctuation like the unicode61 tokenizer, preserving decomposed accents.
    let is_accent = |c: char| ('\u{0300}'..='\u{036f}').contains(&c);
    for token in raw.split(|c: char| !c.is_alphanumeric() && !is_accent(c)) {
        let clean: String = token
            .chars()
            .filter(|c| !is_accent(*c))
            .take(40)
            .collect();
        if !clean.is_empty() {
            terms.push(format!("\"{clean}\"*"));
            if terms.len() == 8 {
                break;
            }
        }
    }
    terms.join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{EventKind, SignedEventBody, PROTOCOL_VERSION};
    use crate::sync::{apply_signed_event, AppliedEvent};
    use serde_json::json;

    #[test]
    fn event_log_write_failure_rolls_back_message_and_allows_retry() {
        let storage = Storage::open_in_memory().unwrap();
        let author = IdentityKeypair::generate();
        let ts = now_ms();
        let event = author.sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "event_retry".into(),
            kind: EventKind::ChatMessage,
            community_id: None,
            channel_id: Some("geral".into()),
            author_peer_id: author.peer_id().into(),
            author_public_key_hex: author.public_key_hex().into(),
            ts,
            payload: json!({"id": "msg_retry", "name": "Alice", "color": "#5865f2", "text": "hello"}),
        }).unwrap();
        storage.conn.execute_batch(
            "CREATE TEMP TRIGGER fail_log BEFORE INSERT ON event_log
             BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END;",
        ).unwrap();

        assert!(apply_signed_event(&storage, &event, ts, true).is_err());
        assert!(storage.get_message("msg_retry").unwrap().is_none());
        assert!(!storage.has_event("event_retry").unwrap());
        storage.conn.execute_batch("DROP TRIGGER fail_log").unwrap();
        assert!(matches!(apply_signed_event(&storage, &event, ts, true).unwrap(), AppliedEvent::ChatMessage(_)));
        assert!(storage.has_event("event_retry").unwrap());
        assert!(matches!(apply_signed_event(&storage, &event, ts, true).unwrap(), AppliedEvent::Duplicate));
    }

    #[test]
    fn existing_dm_history_is_indexed_in_both_directions_and_in_replay_order() {
        let storage = Storage::open_in_memory().unwrap();
        storage.conn.execute_batch("DROP INDEX idx_event_log_dm_replay").unwrap();
        for (id, from, to, ts) in [
            ("c", "bob", "alice", 4),
            ("a", "alice", "bob", 3),
            ("b", "bob", "alice", 3),
            ("self", "bob", "bob", 5),
        ] {
            let raw = json!({"id": id, "payload": {"toPeerId": to}}).to_string();
            storage.insert_event_log(id, "chat_message", None, None, from, ts, &raw).unwrap();
        }
        storage.insert_event_log("malformed", "unknown", None, None, "alice", 0, "{").unwrap();
        storage.configure_and_migrate().unwrap();

        let ids = |local, remote, since, limit| {
            storage.list_dm_events_since(local, remote, since, limit).unwrap().iter()
                .map(|raw| serde_json::from_str::<serde_json::Value>(raw).unwrap()["id"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        };
        assert_eq!(ids("alice", "bob", 3, 2), ["a", "b"]);
        assert_eq!(ids("bob", "alice", 4, 2), ["c"]);
        assert_eq!(ids("bob", "bob", 0, 2), ["self"]);
    }

    #[test]
    fn fts5_search_matches_diacritics_respects_deletes_and_peer_cache_ranks_by_rtt() {
        let storage = Storage::open_in_memory().unwrap();
        let mk = |id: &str, text: &str, ts: i64| ChatMessage {
            id: id.into(),
            channel_id: "geral".into(),
            community_id: Some("comm-1".into()),
            peer_id: "peer-a".into(),
            to_peer_id: None,
            name: "Richard".into(),
            color: "#5865f2".into(),
            avatar: None,
            text: text.into(),
            image: None,
            audio: None,
            file: None,
            reply_to: None,
            reactions: BTreeMap::new(),
            ts,
            updated_at: None,
            deleted: None,
            signature_hex: None,
            verified: Some(true),
            pending_sync: None,
        };
        storage.upsert_message(&mk("m1", "Transmissão de áudio em 4K 120fps", 1000)).unwrap();
        storage.upsert_message(&mk("m2", "Outro texto aleatório", 2000)).unwrap();

        // Diacritic-insensitive prefix match ("audio" matches "áudio", "transm" matches "Transmissão")
        let hits = storage
            .search_messages("audio transm", Some("comm-1"), Some("geral"), None, None, 20)
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "m1");

        // Deleting m1 immediately removes it from FTS5 search results
        storage.mark_message_deleted("m1", 3000).unwrap();
        let after_del = storage
            .search_messages("audio", Some("comm-1"), Some("geral"), None, None, 20)
            .unwrap();
        assert!(after_del.is_empty());

        // Safe FTS5 query sanitizer neutralizes operators & quotes
        assert_eq!(build_safe_fts5_query("hello \"OR\" NOT *"), "\"hello\"* \"OR\"* \"NOT\"*");

        // RTT-ranked peer_cache puts fastest peers first
        storage.upsert_peer_cache_with_rtt("slow-peer", &["/ip4/1.1.1.1/udp/4001/quic-v1".into()], Some(140)).unwrap();
        storage.upsert_peer_cache_with_rtt("fast-lan", &["/ip4/192.168.1.5/udp/4001/quic-v1".into()], Some(2)).unwrap();
        storage.upsert_peer_cache("unknown-rtt", &["/ip4/8.8.8.8/tcp/4001".into()]).unwrap();
        let cached = storage.list_peer_cache().unwrap();
        assert_eq!(cached[0].peer_id, "fast-lan");
        assert_eq!(cached[0].rtt_ms, Some(2));
        assert_eq!(cached[1].peer_id, "slow-peer");
        assert_eq!(cached[2].peer_id, "unknown-rtt");
        assert_eq!(cached[2].rtt_ms, None);
    }

    #[test]
    fn migrates_existing_messages_to_filename_search_without_indexing_other_metadata() {
        let db = Storage::open_in_memory().unwrap();
        db.conn.execute_batch(
            "DROP TRIGGER messages_fts_ai;
             DROP TRIGGER messages_fts_ad;
             DROP TRIGGER messages_fts_au;
             DROP TABLE messages_fts;
             ALTER TABLE messages DROP COLUMN file_name;
             CREATE VIRTUAL TABLE messages_fts USING fts5(text, name, content='messages');
             INSERT INTO messages(id, channel_id, peer_id, name, color, text, file_json, ts)
             VALUES ('saved', 'geral', 'alice', 'Ana', '#111111', 'Viagem',
                     '{\"name\":\"Orçamento.xlsx\",\"mime\":\"planilha\"}', 2),
                    ('partial', 'geral', 'alice', 'Ana', '#111111', 'Outra', '{incomplete', 3);
             INSERT INTO messages_fts(messages_fts) VALUES('rebuild');",
        ).unwrap();
        for _ in 0..2 {
            db.configure_and_migrate().unwrap();
            let search = |q| db.search_messages(q, None, None, None, None, 10).unwrap();
            assert_eq!(search("ana viagem orca")[0].id, "saved");
            assert_eq!(search("outra")[0].id, "partial");
            assert!(search("planilha").is_empty());
        }
        db.purge_all_ephemeral_rooms().unwrap();
    }

    #[test]
    fn rs_09_fts5_soft_delete_update_hard_delete_and_remigrate_without_corruption() {
        let storage = Storage::open_in_memory().unwrap();
        let mk = |id: &str, text: &str, ts: i64, deleted: Option<bool>| ChatMessage {
            id: id.into(),
            channel_id: "geral".into(),
            community_id: Some("comm-fts".into()),
            peer_id: "peer-x".into(),
            to_peer_id: None,
            name: "Tester".into(),
            color: "#5865f2".into(),
            avatar: None,
            text: text.into(),
            image: None,
            audio: None,
            file: None,
            reply_to: None,
            reactions: BTreeMap::new(),
            ts,
            updated_at: None,
            deleted,
            signature_hex: None,
            verified: Some(true),
            pending_sync: None,
        };

        // 1. Insert active message and pre-deleted tombstone message
        storage.upsert_message(&mk("a1", "Palavra secreta alfa", 1000, None)).unwrap();
        storage.upsert_message(&mk("d1", "Palavra deletada beta", 1100, Some(true))).unwrap();
        assert_eq!(
            storage.search_messages("alfa", Some("comm-fts"), Some("geral"), None, None, 10).unwrap().len(),
            1
        );
        assert!(
            storage.search_messages("beta", Some("comm-fts"), Some("geral"), None, None, 10).unwrap().is_empty(),
            "soft-deleted insert must index empty text in FTS5"
        );

        // 2. Soft-delete a1, then update metadata, then hard-delete BOTH rows
        //    (previously triggered SQLITE_CORRUPT_VTAB when trigger deleted old.text instead of '')
        storage.mark_message_deleted("a1", 2000).unwrap();
        storage.conn.execute("UPDATE messages SET updated_at = 2500 WHERE id = 'a1'", []).unwrap();
        storage.conn.execute("DELETE FROM messages WHERE id IN ('a1', 'd1')", []).unwrap();

        // 3. Re-run migration & FTS5 integrity check — must succeed cleanly with zero corruption!
        storage.configure_and_migrate().unwrap();
        storage
            .conn
            .execute("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')", [])
            .expect("FTS5 integrity-check must pass after soft-delete + update + hard-delete");

        // 4. Verify docsize table exists and new inserts remain searchable
        let docsize_count: i64 = storage
            .conn
            .query_row("SELECT COUNT(*) FROM messages_fts_docsize", [], |r| r.get(0))
            .unwrap();
        assert_eq!(docsize_count, 0);
        storage.upsert_message(&mk("a2", "Nova mensagem gama", 3000, None)).unwrap();
        let hits = storage
            .search_messages("gama", Some("comm-fts"), Some("geral"), None, None, 10)
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "a2");

        // 5. H7: Legacy row with deleted=1 AND non-empty text + broken FTS5 table self-heals on configure_and_migrate()
        storage.conn.execute("DROP TRIGGER IF EXISTS messages_fts_ai", []).unwrap();
        storage.conn.execute("DROP TRIGGER IF EXISTS messages_fts_ad", []).unwrap();
        storage.conn.execute("DROP TRIGGER IF EXISTS messages_fts_au", []).unwrap();
        storage.conn.execute("DROP TABLE IF EXISTS messages_fts", []).unwrap();
        storage.conn.execute(
            "INSERT INTO messages(id, channel_id, community_id, peer_id, name, color, text, reactions_json, ts, deleted, verified, pending_sync)
             VALUES('legacy_del', 'geral', 'comm-fts', 'peer-x', 'Tester', '#5865f2', 'texto fantasma', '{}', 4000, 1, 1, 0)",
            [],
        ).unwrap();
        storage.conn.execute("DELETE FROM app_settings WHERE key = 'fts5_v2_rebuilt'", []).unwrap();
        storage.configure_and_migrate().unwrap();
        let ghost_hits = storage
            .search_messages("fantasma", Some("comm-fts"), Some("geral"), None, None, 10)
            .unwrap();
        assert!(ghost_hits.is_empty(), "legacy deleted row text must be cleared before FTS5 rebuild");
        storage.conn.execute("DELETE FROM messages WHERE id = 'legacy_del'", []).unwrap();
        storage
            .conn
            .execute("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')", [])
            .expect("FTS5 integrity-check must pass after deleting healed legacy tombstone");
    }
}
