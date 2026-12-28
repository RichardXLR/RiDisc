// All 27 Tauri 2 IPC commands matching docs/CONTRACTS.md and packages/platform/src/desktop.ts

use crate::native_encoder::HardwareEncoderProbe;
use crate::native_webrtc::{
    NativeAcceptAnswerInput, NativeAddIceCandidateInput, NativeAddPeerInput,
    NativeBroadcastSession, NativeBroadcastStartInput, NativeBroadcastStats, NativePeerOffer,
    NativeRemovePeerInput, NativeRequestKeyframeInput,
};
use crate::screen_capture::{
    NativeScreenSession, NativeScreenSource, NativeWindowSource, StartNativeScreenInput,
};
use crate::AppState;
use rand::RngCore;
use ridisc_core::canonical::verify_peer_id_matches_public_key;
use ridisc_core::identity::{
    decrypt_identity_backup, derive_password_room, encrypt_identity_backup, IdentityKeypair,
};
use ridisc_core::now_ms;
use ridisc_core::protocol::{
    AppBehaviorConfig, ChatMessage, ChatMessageEventPayload, CommunityMemberRecord,
    CommunitySummary, ConnectionType, DeleteChatMessageInput, DiagnosticsSnapshot,
    EncryptedIdentityBackup, EventKind, ListMessagesQuery, LocalIdentityInfo, LocalProfile,
    MemberRole, MessageDeletedEvent, MessageReactionEvent, NativeNotificationInput, PeerPresence,
    RelayConfig, SendChatMessageInput, SendRtcSignalInput, SendTypingInput,
    SignablePresencePayload, SignedEventBody, ToggleReactionInput, UpdateProfileInput,
    UpdateVoiceStateInput, PROTOCOL_VERSION,
};
use ridisc_core::security::{
    is_valid_avatar_url, is_valid_color, is_valid_multiaddr_str, is_valid_reaction_emoji,
    sanitize_community_name, sanitize_display_name, sanitize_relay_config, validate_chat_message,
    validate_rtc_signal_json, MAX_DM_CHANNEL_ID_LENGTH, MAX_REACTIONS_PER_MESSAGE,
};
use ridisc_core::storage::Storage;
use ridisc_core::sync::{ChatDeletePayload, ChatReactionPayload};
use ridisc_network::{DirectRequest, GossipPayload};
use std::collections::BTreeMap;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_notification::NotificationExt;

fn random_id(prefix: &str) -> String {
    let mut buf = [0u8; 6];
    rand::rngs::OsRng.fill_bytes(&mut buf);
    format!("{prefix}_{:x}_{}", now_ms(), hex::encode(buf))
}

/// Offloads blocking SQLite reads/writes onto Tokio's dedicated blocking thread pool
/// so async libp2p/signaling/IPC worker threads never stall under disk contention.
pub(crate) async fn with_storage<F, T>(state: &Arc<AppState>, f: F) -> Result<T, String>
where
    F: FnOnce(&Storage) -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    let st = Arc::clone(state);
    tokio::task::spawn_blocking(move || {
        let storage = st
            .storage
            .lock()
            .map_err(|_| "Storage lock poisoned".to_string())?;
        f(&storage)
    })
    .await
    .map_err(|e| format!("Falha interna de armazenamento: {e}"))?
}

pub async fn broadcast_local_presence(state: &Arc<AppState>) {
    let _session = state.respawn_lock.write().await;
    broadcast_local_presence_locked(state).await;
}

async fn broadcast_local_presence_locked(state: &Arc<AppState>) {
    // Allocate two monotonic sequence numbers so room-scoped presence ALWAYS strictly
    // outranks the redacted global presence (preventing out-of-order Gossipsub packets
    // from clearing a peer's active voiceChannel/communityId mid-call).
    let global_seq = state.state_seq.fetch_add(2, Ordering::SeqCst) + 1;
    let room_seq = global_seq + 1;
    let (kp, profile) = {
        let id = state.identity.read().await;
        (id.keypair.clone(), id.profile.clone())
    };
    let voice = state.voice_state.read().await.clone();
    let ts = now_ms();
    let node = state.node.read().await.clone();

    let is_pw_room = voice
        .community_id
        .as_deref()
        .map(|cid| cid.starts_with("pw_"))
        .unwrap_or(false);

    // 1. Global presence NEVER leaks secret password-room IDs (`pw_*`) or their voice channel
    let global_payload = SignablePresencePayload {
        version: PROTOCOL_VERSION,
        peer_id: profile.peer_id.clone(),
        public_key_hex: profile.public_key_hex.clone(),
        name: profile.name.clone(),
        color: profile.color.clone(),
        avatar: profile.avatar.clone(),
        community_id: if is_pw_room {
            None
        } else {
            voice.community_id.clone()
        },
        voice_channel: if is_pw_room {
            None
        } else {
            voice.voice_channel.clone()
        },
        muted: voice.muted,
        deafened: voice.deafened,
        screen_sharing: voice.screen_sharing,
        mic_available: voice.mic_available,
        state_seq: global_seq,
        ts,
    };
    if let Ok(sig) = kp.sign_presence(&global_payload) {
        let _ = node.broadcast_presence(global_payload, sig).await;
    }

    // 2. If active inside a password room (`pw_*`), publish full room presence ONLY on the
    //    room's secret HMAC-derived gossipsub topic so only password holders see room activity
    if is_pw_room {
        if let Some(ref cid) = voice.community_id {
            let room_topic = match state.get_room_topic_cached(cid) {
                Some(t) => Some(t),
                None => {
                    let cid_db = cid.clone();
                    let fetched =
                        with_storage(state, move |s| Ok(s.get_community_topic(&cid_db).ok().flatten()))
                            .await
                            .ok()
                            .flatten();
                    if let Some(ref t) = fetched {
                        state.insert_room_topic_cached(cid.clone(), t.clone());
                    }
                    fetched
                }
            };
            if let Some(topic) = room_topic {
                let room_payload = SignablePresencePayload {
                    version: PROTOCOL_VERSION,
                    peer_id: profile.peer_id,
                    public_key_hex: profile.public_key_hex,
                    name: profile.name,
                    color: profile.color,
                    avatar: profile.avatar,
                    community_id: voice.community_id,
                    voice_channel: voice.voice_channel,
                    muted: voice.muted,
                    deafened: voice.deafened,
                    screen_sharing: voice.screen_sharing,
                    mic_available: voice.mic_available,
                    state_seq: room_seq,
                    ts,
                };
                if let Ok(sig) = kp.sign_presence(&room_payload) {
                    let _ = node
                        .announce_room_presence(topic, room_payload, sig)
                        .await;
                }
            }
        }
    } else {
        node.clear_room_presence().await;
    }
}

// ---------------------------------------------------------------------------
// 1..4 Identity & Profile
// ---------------------------------------------------------------------------
#[tauri::command]
pub async fn get_identity(state: State<'_, Arc<AppState>>) -> Result<LocalIdentityInfo, String> {
    let node = state.node.read().await.clone();
    let listen_addrs = node.listen_addrs().await;
    let id = state.identity.read().await;
    Ok(LocalIdentityInfo {
        peer_id: id.keypair.peer_id().to_string(),
        public_key_hex: id.keypair.public_key_hex().to_string(),
        profile: id.profile.clone(),
        listen_addrs,
        dpapi_protected: id.dpapi_protected,
    })
}

#[tauri::command]
pub async fn update_profile(
    state: State<'_, Arc<AppState>>,
    input: UpdateProfileInput,
) -> Result<LocalProfile, String> {
    let updated = {
        let mut id = state.identity.write().await;
        let mut next_profile = id.profile.clone();
        let saved = with_storage(&state, move |storage| {
            persist_profile_update(storage, &mut next_profile, input)?;
            Ok(next_profile)
        })
        .await?;
        id.profile = saved.clone();
        saved
    };

    broadcast_local_presence(&state).await;
    Ok(updated)
}

fn persist_profile_update(
    storage: &Storage,
    current: &mut LocalProfile,
    input: UpdateProfileInput,
) -> Result<(), String> {
    let mut updated = current.clone();
    if let Some(name) = input.name {
        updated.name = sanitize_display_name(&name, &current.name);
    }
    if let Some(color) = input.color.filter(|color| is_valid_color(color)) {
        updated.color = color;
    }
    if let Some(avatar) = input.avatar {
        if avatar.as_deref().is_some_and(|url| !is_valid_avatar_url(url)) {
            return Err("Avatar inválido ou acima de 60 KB.".into());
        }
        updated.avatar = avatar;
    }
    updated.updated_at = now_ms();
    storage.update_profile(&updated).map_err(|e| e.to_string())?;
    *current = updated;
    Ok(())
}

const MAX_BACKUP_JSON_BYTES: usize = 256 * 1024;
const MAX_NOTIFICATION_TITLE_CHARS: usize = 120;
const MAX_NOTIFICATION_BODY_CHARS: usize = 300;

fn sanitize_notification_text(raw: &str, max_chars: usize) -> String {
    raw.chars()
        .filter(|c| !c.is_control() || *c == ' ')
        .take(max_chars)
        .collect::<String>()
        .trim()
        .to_string()
}

#[tauri::command]
pub async fn export_identity(
    state: State<'_, Arc<AppState>>,
    password: String,
) -> Result<String, String> {
    let (kp, profile) = {
        let id = state.identity.read().await;
        (id.keypair.clone(), id.profile.clone())
    };
    let backup = tokio::task::spawn_blocking(move || encrypt_identity_backup(&kp, &profile, &password))
        .await
        .map_err(|e| format!("Falha interna ao exportar identidade: {e}"))?
        .map_err(|e| e.to_string())?;
    serde_json::to_string_pretty(&backup).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn import_identity(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    backup_json: String,
    password: String,
) -> Result<LocalIdentityInfo, String> {
    if backup_json.len() > MAX_BACKUP_JSON_BYTES {
        return Err("Arquivo de backup excede o tamanho máximo permitido (256 KB).".into());
    }
    let backup: EncryptedIdentityBackup =
        serde_json::from_str(&backup_json).map_err(|_| "JSON de backup inválido.".to_string())?;
    let (kp, mut profile) =
        tokio::task::spawn_blocking(move || decrypt_identity_backup(&backup, &password))
            .await
            .map_err(|e| format!("Falha interna ao importar identidade: {e}"))?
            .map_err(|e| e.to_string())?;
    profile.peer_id = kp.peer_id().to_string();
    profile.public_key_hex = kp.public_key_hex().to_string();
    profile.name = sanitize_display_name(&profile.name, "Usuario");

    // Keep concurrent restores in order from the persisted identity through the node restart.
    let mut session = state.respawn_lock.write().await;
    let dpapi_protected =
        crate::respawn_p2p_node(app, Arc::clone(&state), &kp, &profile, &mut session).await?;
    broadcast_local_presence_locked(&state).await;
    let node = state.node.read().await.clone();
    let listen_addrs = node.listen_addrs().await;

    Ok(LocalIdentityInfo {
        peer_id: kp.peer_id().to_string(),
        public_key_hex: kp.public_key_hex().to_string(),
        profile,
        listen_addrs,
        dpapi_protected,
    })
}

// ---------------------------------------------------------------------------
// 5..6 Password Rooms
// ---------------------------------------------------------------------------
#[tauri::command]
pub async fn list_communities(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<CommunitySummary>, String> {
    let my_peer_id = state.identity.read().await.profile.peer_id.clone();
    with_storage(&state, move |storage| {
        storage
            .list_communities(&my_peer_id)
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn probe_room_by_password(
    state: State<'_, Arc<AppState>>,
    password: String,
    timeout_ms: Option<u64>,
) -> Result<bool, String> {
    let derived = derive_password_room(&password).map_err(|e| e.to_string())?;
    let mut session = state.respawn_lock.write().await;
    let node = state.node.read().await.clone();

    // Fast path: already know an online LAN peer active in this room
    let existing = node.get_peers().await;
    if existing
        .iter()
        .any(|p| p.online && p.community_id.as_deref() == Some(derived.room_id.as_str()))
    {
        return Ok(true);
    }

    // Subscribe briefly without advertising ourselves as provider; any active peer in this room
    // immediately pushes its signed room presence via gossipsub::Event::Subscribed!
    let generation = session.node_generation;
    session.begin_probe(&derived.gossip_topic);
    node.probe_room_topic(derived.gossip_topic.clone()).await;
    drop(session);

    let max_wait = timeout_ms.unwrap_or(2000).clamp(300, 5000);
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(max_wait);
    let mut found = false;
    while tokio::time::Instant::now() < deadline {
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        let peers = node.get_peers().await;
        if peers
            .iter()
            .any(|p| p.online && p.community_id.as_deref() == Some(derived.room_id.as_str()))
        {
            found = true;
            break;
        }
    }

    let mut session = state.respawn_lock.write().await;
    if session.node_generation != generation {
        return Ok(false);
    }
    if !session.finish_probe(&derived.gossip_topic) {
        return Ok(found);
    }
    // Joining stores the room before the UI sets voice_state. An unrelated join
    // must not keep this temporary subscription alive.
    let room_id_db = derived.room_id.clone();
    let stored_topic = with_storage(&state, move |storage| {
        storage
            .get_community_topic(&room_id_db)
            .map_err(|e| e.to_string())
    })
    .await?;
    let already_in_room = stored_topic.as_deref() == Some(derived.gossip_topic.as_str());
    if !already_in_room {
        node.unsubscribe_topic(derived.gossip_topic).await;
    }
    Ok(found)
}

pub const DOMAIN_ROOM_AUTH_V1: &[u8] = b"ridisc:room-auth:v1:";
pub const MAX_ROOM_AUTH_PAYLOAD_BYTES: usize = 16_384;

pub(crate) fn sign_room_auth_payload_with_keypair(
    kp: &IdentityKeypair,
    payload: &str,
) -> Result<String, String> {
    if payload.is_empty() || payload.len() > MAX_ROOM_AUTH_PAYLOAD_BYTES {
        return Err("Payload inválido para assinatura de autenticação da sala.".into());
    }
    let mut msg = Vec::with_capacity(DOMAIN_ROOM_AUTH_V1.len() + payload.len());
    msg.extend_from_slice(DOMAIN_ROOM_AUTH_V1);
    msg.extend_from_slice(payload.as_bytes());
    Ok(kp.sign_hex(&msg))
}

#[tauri::command]
pub async fn sign_room_auth_payload(
    state: State<'_, Arc<AppState>>,
    payload: String,
) -> Result<String, String> {
    let kp = state.identity.read().await.keypair.clone();
    sign_room_auth_payload_with_keypair(&kp, &payload)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn join_password_room_in_storage(
    storage: &ridisc_core::storage::Storage,
    my_profile: &LocalProfile,
    room_id: &str,
    gossip_topic: &str,
    room_name: Option<&str>,
    owner_peer_id: Option<&str>,
    owner_public_key_hex: Option<&str>,
    is_owner: Option<bool>,
    now: i64,
) -> Result<CommunitySummary, String> {
    let verified_remote_owner: Option<(String, String)> =
        match (owner_peer_id, owner_public_key_hex) {
            (Some(opid), Some(opub)) => {
                let opid_t = opid.trim();
                let opub_t = opub.trim().to_ascii_lowercase();
                if opid_t.is_empty() || !verify_peer_id_matches_public_key(opid_t, &opub_t) {
                    return Err("Identidade do proprietário da sala inválida.".into());
                }
                if is_owner == Some(true) && opid_t != my_profile.peer_id {
                    return Err("Conflito de propriedade da sala.".into());
                }
                Some((opid_t.to_string(), opub_t))
            }
            (None, None) => None,
            _ => {
                return Err("Identidade do proprietário da sala incompleta.".into());
            }
        };

    let explicit_owner: Option<(String, String)> = if let Some(pair) = verified_remote_owner {
        Some(pair)
    } else if is_owner == Some(true) {
        Some((
            my_profile.peer_id.clone(),
            my_profile.public_key_hex.to_ascii_lowercase(),
        ))
    } else {
        None
    };

    let existing = storage
        .get_community(room_id, &my_profile.peer_id)
        .map_err(|e| e.to_string())?;
    let display_name = sanitize_community_name(
        room_name
            .filter(|s| !s.trim().is_empty())
            .or_else(|| existing.as_ref().map(|c| c.name.as_str()))
            .unwrap_or("Sala por Senha"),
    );

    let (insert_owner_pid, insert_owner_pub) = match explicit_owner.as_ref() {
        Some((pid, pub_hex)) => (pid.as_str(), pub_hex.as_str()),
        None => (
            existing
                .as_ref()
                .map(|c| c.owner_peer_id.as_str())
                .unwrap_or(&my_profile.peer_id),
            existing
                .as_ref()
                .map(|c| c.owner_public_key_hex.as_str())
                .unwrap_or(&my_profile.public_key_hex),
        ),
    };

    storage
        .upsert_community(
            room_id,
            &display_name,
            "Sala descentralizada derivada por senha (HMAC-SHA256)",
            insert_owner_pid,
            insert_owner_pub,
            true,
            gossip_topic,
            existing.as_ref().map(|c| c.created_at).unwrap_or(now),
            now,
        )
        .map_err(|e| e.to_string())?;

    upsert_password_room_local_member_preserving_role(storage, room_id, my_profile, now)?;

    if let Some((ref verified_pid, _)) = explicit_owner {
        if verified_pid != &my_profile.peer_id {
            if let Some(mut local_member) = storage
                .get_member_role(room_id, &my_profile.peer_id)
                .map_err(|e| e.to_string())?
            {
                if local_member.role == MemberRole::Owner {
                    local_member.role = MemberRole::Member;
                    local_member.updated_at = now;
                    storage
                        .upsert_member_role(room_id, &local_member)
                        .map_err(|e| e.to_string())?;
                }
            }
        }
        if let Some(ref prev_comm) = existing {
            if prev_comm.owner_peer_id != *verified_pid
                && prev_comm.owner_peer_id != my_profile.peer_id
            {
                if let Some(mut prev_owner_member) = storage
                    .get_member_role(room_id, &prev_comm.owner_peer_id)
                    .map_err(|e| e.to_string())?
                {
                    if prev_owner_member.role == MemberRole::Owner {
                        prev_owner_member.role = MemberRole::Member;
                        prev_owner_member.updated_at = now;
                        storage
                            .upsert_member_role(room_id, &prev_owner_member)
                            .map_err(|e| e.to_string())?;
                    }
                }
            }
        }
    }

    let mut summary = storage
        .get_community(room_id, &my_profile.peer_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Falha ao abrir sala por senha.".to_string())?;

    if let Some((verified_pid, verified_pub)) = explicit_owner {
        summary.owner_peer_id = verified_pid.clone();
        summary.owner_public_key_hex = verified_pub;
        if verified_pid == my_profile.peer_id {
            summary.my_role = MemberRole::Owner;
        } else if summary.my_role == MemberRole::Owner {
            summary.my_role = MemberRole::Member;
        }
    }

    Ok(summary)
}

#[tauri::command]
pub async fn join_community_by_password(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    password: String,
    room_name: Option<String>,
    owner_peer_id: Option<String>,
    owner_public_key_hex: Option<String>,
    is_owner: Option<bool>,
) -> Result<CommunitySummary, String> {
    let derived = derive_password_room(&password).map_err(|e| e.to_string())?;
    let mut session = state.respawn_lock.write().await;
    let my_profile = state.identity.read().await.profile.clone();
    let now = now_ms();

    let summary = {
        let room_id = derived.room_id.clone();
        let gossip_topic = derived.gossip_topic.clone();
        with_storage(&state, move |storage| {
            join_password_room_in_storage(
                storage,
                &my_profile,
                &room_id,
                &gossip_topic,
                room_name.as_deref(),
                owner_peer_id.as_deref(),
                owner_public_key_hex.as_deref(),
                is_owner,
                now,
            )
        })
        .await?
    };

    state.insert_room_topic_cached(derived.room_id.clone(), derived.gossip_topic.clone());
    session.change_room(Some(derived.room_id));
    let node = state.node.read().await.clone();
    let _ = node.subscribe_topic(derived.gossip_topic.clone()).await;
    node.join_room_rendezvous(derived.gossip_topic).await;
    let _ = app.emit("ridisc://community-updated", &summary);
    Ok(summary)
}

#[tauri::command]
pub async fn subscribe_rendezvous_topic(
    state: State<'_, Arc<AppState>>,
    topic: String,
) -> Result<(), String> {
    let node = state.node.read().await.clone();
    node.subscribe_rendezvous(topic).await
}

#[tauri::command]
pub async fn unsubscribe_rendezvous_topic(
    state: State<'_, Arc<AppState>>,
    topic: String,
) -> Result<(), String> {
    let node = state.node.read().await.clone();
    node.unsubscribe_rendezvous(topic).await
}

#[tauri::command]
pub async fn publish_rendezvous_packet(
    state: State<'_, Arc<AppState>>,
    topic: String,
    payload_b64: String,
) -> Result<u32, String> {
    let node = state.node.read().await.clone();
    node.publish_rendezvous(topic, payload_b64).await
}

#[tauri::command]
pub async fn leave_and_purge_room(
    state: State<'_, Arc<AppState>>,
    community_id: Option<String>,
) -> Result<(), String> {
    // Keep the guard across spawn_blocking: a fast rejoin otherwise races the
    // queued purge and can lose its newly created room and media.
    let mut session = state.respawn_lock.write().await;
    if !session.can_leave(community_id.as_deref()) {
        return Ok(());
    }
    let topics: Vec<String> = with_storage(&state, move |storage| {
        let t = storage.list_all_community_topics().map_err(|e| e.to_string())?;
        storage
            .purge_all_ephemeral_rooms()
            .map_err(|e| e.to_string())?;
        Ok(t)
    })
    .await?;
    session.change_room(None);
    state.clear_room_topics_cached();
    state.media_bridge.clear_staged_media();
    crate::trim_process_working_set();

    {
        let mut vs = state.voice_state.write().await;
        vs.community_id = None;
        vs.voice_channel = None;
        vs.screen_sharing = false;
    }
    broadcast_local_presence_locked(&state).await;

    let node = state.node.read().await.clone();
    for topic in topics {
        node.unsubscribe_topic(topic).await;
    }

    Ok(())
}

// ---------------------------------------------------------------------------
// 7..11 Messaging & Typing
// ---------------------------------------------------------------------------
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchMessagesInput {
    pub query: String,
    #[serde(default)]
    pub channel_id: Option<String>,
    #[serde(default)]
    pub community_id: Option<String>,
    #[serde(default)]
    pub dm_peer_id: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[tauri::command]
pub async fn list_messages(
    state: State<'_, Arc<AppState>>,
    query: ListMessagesQuery,
) -> Result<Vec<ChatMessage>, String> {
    let my_peer_id = state.identity.read().await.profile.peer_id.clone();
    with_storage(&state, move |storage| {
        storage
            .list_messages_before(
                &my_peer_id,
                &query.channel_id,
                query.community_id.as_deref(),
                query.dm_peer_id.as_deref(),
                query.before_ts.map(|ts| (ts, query.before_id.as_deref().unwrap_or(""))),
                query.limit.unwrap_or(100),
            )
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn search_messages(
    state: State<'_, Arc<AppState>>,
    input: SearchMessagesInput,
) -> Result<Vec<ChatMessage>, String> {
    let my_peer_id = state.identity.read().await.profile.peer_id.clone();
    with_storage(&state, move |storage| {
        storage
            .search_messages(
                &input.query,
                input.community_id.as_deref(),
                input.channel_id.as_deref(),
                Some(&my_peer_id),
                input.dm_peer_id.as_deref(),
                input.limit.unwrap_or(50).min(100) as u32,
            )
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn sync_global_hotkeys(
    state: State<'_, Arc<AppState>>,
    hotkeys: Vec<String>,
) -> Result<usize, String> {
    Ok(state.win_system.sync_hotkeys(hotkeys))
}

enum MessageDelivery {
    Direct { peer_id: String, outbox_id: i64 },
    Gossip(String),
}

fn record_outgoing_event(
    storage: &Storage,
    event: &ridisc_core::protocol::SignedEvent,
    dm_target: Option<&str>,
    topic: Option<String>,
) -> Result<Option<MessageDelivery>, String> {
    let raw = storage.record_signed_event(event).map_err(|e| e.to_string())?;
    if let Some(peer_id) = dm_target {
        let outbox_id = storage.enqueue_outbox(Some(peer_id), None, &raw).map_err(|e| e.to_string())?;
        return Ok(Some(MessageDelivery::Direct { peer_id: peer_id.to_owned(), outbox_id }));
    }
    Ok(topic.map(MessageDelivery::Gossip))
}

async fn dispatch_outgoing_event(
    state: &Arc<AppState>,
    event: ridisc_core::protocol::SignedEvent,
    delivery: Option<MessageDelivery>,
) {
    let node = state.node.read().await.clone();
    match delivery {
        Some(MessageDelivery::Direct { peer_id, outbox_id }) => {
            if node.send_direct(peer_id, DirectRequest::SignedEvent { event }).await.is_ok() {
                let _ = with_storage(state, move |storage| {
                    let _ = storage.remove_outbox_item(outbox_id);
                    Ok(())
                })
                .await;
            }
        }
        Some(MessageDelivery::Gossip(topic)) => {
            let _ = node.publish_gossip(topic, GossipPayload::Event { event }).await;
        }
        None => {}
    }
}

#[tauri::command]
pub async fn send_chat_message(
    state: State<'_, Arc<AppState>>,
    input: SendChatMessageInput,
) -> Result<ChatMessage, String> {
    // A purge must wait for an in-flight spawn_blocking write and its network delivery.
    let session = state.respawn_lock.read().await;
    if !session.accepts_chat(input.community_id.as_deref(), input.to_peer_id.is_some()) {
        return Err("A sala da mensagem já foi encerrada.".into());
    }
    let (kp, profile) = {
        let id = state.identity.read().await;
        (id.keypair.clone(), id.profile.clone())
    };
    let now = now_ms();
    let msg_id = input.id.unwrap_or_else(|| random_id("m"));
    let text = input.text.unwrap_or_default();

    let msg = ChatMessage {
        id: msg_id.clone(),
        channel_id: input.channel_id.clone(),
        community_id: input.community_id.clone(),
        peer_id: profile.peer_id.clone(),
        to_peer_id: input.to_peer_id.clone(),
        name: profile.name.clone(),
        color: profile.color.clone(),
        avatar: profile.avatar.clone(),
        text: text.clone(),
        image: input.image.clone(),
        audio: input.audio.clone(),
        file: input.file.clone(),
        reply_to: input.reply_to.clone(),
        reactions: BTreeMap::new(),
        ts: now,
        updated_at: None,
        deleted: None,
        signature_hex: None,
        verified: Some(true),
        pending_sync: Some(false),
    };
    validate_chat_message(&msg).map_err(|e| e.to_string())?;

    let ev_payload = ChatMessageEventPayload {
        id: msg_id.clone(),
        to_peer_id: input.to_peer_id.clone(),
        name: profile.name,
        color: profile.color,
        avatar: profile.avatar,
        text,
        image: input.image,
        audio: input.audio,
        file: input.file,
        reply_to: input.reply_to,
    };

    let signed = kp
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: msg_id.clone(),
            kind: EventKind::ChatMessage,
            community_id: input.community_id.clone(),
            channel_id: Some(input.channel_id.clone()),
            author_peer_id: profile.peer_id,
            author_public_key_hex: profile.public_key_hex,
            ts: now,
            payload: serde_json::to_value(&ev_payload).map_err(|e| e.to_string())?,
        })
        .map_err(|e| e.to_string())?;

    let mut msg = msg;
    msg.signature_hex = Some(signed.signature_hex.clone());

    let (msg, delivery_opt) = {
        let signed_for_db = signed.clone();
        let community_id_db = input.community_id.clone();
        let to_peer_id_db = input.to_peer_id.clone();
        with_storage(&state, move |storage| {
            let tx = storage.begin_write().map_err(|e| e.to_string())?;
            if storage
                .has_event(&signed_for_db.event_id)
                .map_err(|e| e.to_string())?
            {
                if let Some(saved) = storage.get_message(&msg.id).map_err(|e| e.to_string())? {
                    if saved.peer_id == msg.peer_id
                        && saved.channel_id == msg.channel_id
                        && saved.community_id == msg.community_id
                        && saved.to_peer_id == msg.to_peer_id
                    {
                        return Ok((saved, None));
                    }
                }
                return Err("Identificador de mensagem já utilizado.".into());
            }
            storage.upsert_message(&msg).map_err(|e| e.to_string())?;
            let topic = if let Some(ref cid) = community_id_db {
                storage
                    .get_community_topic(cid)
                    .map_err(|e| e.to_string())?
            } else {
                None
            };
            let delivery = record_outgoing_event(
                storage,
                &signed_for_db,
                to_peer_id_db.as_deref(),
                topic,
            )?;
            tx.commit().map_err(|e| e.to_string())?;
            Ok((msg, Some(delivery)))
        })
        .await?
    };
    if let Some(delivery) = delivery_opt {
        dispatch_outgoing_event(&state, signed, delivery).await;
    }

    Ok(msg)
}

#[tauri::command]
pub async fn delete_chat_message(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    input: DeleteChatMessageInput,
) -> Result<(), String> {
    let session = state.respawn_lock.read().await;
    if !session.accepts_chat(input.community_id.as_deref(), input.to_peer_id.is_some()) {
        return Ok(());
    }
    if input.id.trim().is_empty()
        || input.id.len() > 96
        || input.channel_id.trim().is_empty()
        || input.channel_id.len() > MAX_DM_CHANNEL_ID_LENGTH
    {
        return Err("Identificador de mensagem ou canal inválido.".into());
    }
    let (kp, profile) = {
        let id = state.identity.read().await;
        (id.keypair.clone(), id.profile.clone())
    };
    let now = now_ms();

    let (signed, delivery, resolved_dm_target) = {
        let input_db = input.clone();
        let kp_db = kp.clone();
        let profile_db = profile.clone();
        with_storage(&state, move |storage| {
            let tx = storage.begin_write().map_err(|e| e.to_string())?;
            let existing = storage.get_message(&input_db.id).map_err(|e| e.to_string())?;
            if let Some(ref existing) = existing {
                if existing.peer_id != profile_db.peer_id {
                    return Err("Você só pode apagar suas próprias mensagens.".into());
                }
            }
            storage
                .mark_message_deleted(&input_db.id, now)
                .map_err(|e| e.to_string())?;
            let topic = if let Some(ref cid) = input_db.community_id {
                storage.get_community_topic(cid).map_err(|e| e.to_string())?
            } else {
                None
            };
            let dm_target = existing
                .as_ref()
                .and_then(|m| m.to_peer_id.as_deref())
                .or(input_db.to_peer_id.as_deref())
                .filter(|tp| *tp != profile_db.peer_id)
                .map(ToString::to_string);
            let signed = kp_db
                .sign_event(SignedEventBody {
                    version: PROTOCOL_VERSION,
                    event_id: random_id("evt_del"),
                    kind: EventKind::ChatDelete,
                    community_id: input_db.community_id.clone(),
                    channel_id: Some(input_db.channel_id.clone()),
                    author_peer_id: profile_db.peer_id.clone(),
                    author_public_key_hex: profile_db.public_key_hex,
                    ts: now,
                    payload: serde_json::to_value(ChatDeletePayload {
                        id: input_db.id.clone(),
                        to_peer_id: dm_target.clone(),
                    })
                    .map_err(|e| e.to_string())?,
                })
                .map_err(|e| e.to_string())?;
            let delivery = record_outgoing_event(storage, &signed, dm_target.as_deref(), topic)?;
            tx.commit().map_err(|e| e.to_string())?;
            Ok((signed, delivery, dm_target))
        })
        .await?
    };
    dispatch_outgoing_event(&state, signed, delivery).await;

    let _ = app.emit(
        "ridisc://message-deleted",
        &MessageDeletedEvent {
            id: input.id,
            channel_id: input.channel_id,
            community_id: input.community_id,
            to_peer_id: resolved_dm_target,
            deleted_by: profile.peer_id,
            ts: now,
        },
    );
    Ok(())
}

#[tauri::command]
pub async fn toggle_reaction(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    input: ToggleReactionInput,
) -> Result<Option<ChatMessage>, String> {
    let session = state.respawn_lock.read().await;
    if !session.accepts_chat(input.community_id.as_deref(), input.to_peer_id.is_some()) {
        return Ok(None);
    }
    let emoji = input.emoji.trim().to_string();
    if !is_valid_reaction_emoji(&emoji) {
        return Err("Emoji de reação inválido.".into());
    }
    let (kp, profile) = {
        let id = state.identity.read().await;
        (id.keypair.clone(), id.profile.clone())
    };
    let now = now_ms();

    let outcome = {
        let input_db = input.clone();
        let emoji_db = emoji.clone();
        let kp_db = kp.clone();
        let profile_db = profile.clone();
        with_storage(&state, move |storage| {
            let tx = storage.begin_write().map_err(|e| e.to_string())?;
            let Some(mut msg) = storage.get_message(&input_db.id).map_err(|e| e.to_string())? else {
                return Ok(None);
            };
            if msg.deleted.unwrap_or(false) {
                return Ok(None);
            }
            let has_self = msg
                .reactions
                .get(&emoji_db)
                .map(|peers| peers.iter().any(|p| p == &profile_db.peer_id))
                .unwrap_or(false);
            let desired_active = input_db.active.unwrap_or(!has_self);
            let adding_new_emoji = desired_active && !msg.reactions.contains_key(&emoji_db);
            if adding_new_emoji && msg.reactions.len() >= MAX_REACTIONS_PER_MESSAGE {
                return Err("Limite máximo de reações diferentes por mensagem atingido.".into());
            }
            if desired_active {
                let entry = msg.reactions.entry(emoji_db.clone()).or_default();
                if !entry.iter().any(|p| p == &profile_db.peer_id) {
                    entry.push(profile_db.peer_id.clone());
                    entry.sort();
                }
            } else if let Some(entry) = msg.reactions.get_mut(&emoji_db) {
                if let Some(pos) = entry.iter().position(|p| p == &profile_db.peer_id) {
                    entry.remove(pos);
                }
                if entry.is_empty() {
                    msg.reactions.remove(&emoji_db);
                }
            }
            msg.updated_at = Some(now);
            storage
                .update_message_reactions(&msg.id, &msg.reactions, now)
                .map_err(|e| e.to_string())?;
            let topic = if let Some(ref cid) = msg.community_id {
                storage.get_community_topic(cid).map_err(|e| e.to_string())?
            } else {
                None
            };
            // Critical DM fix: if reacting to a DM received from another peer, `msg.to_peer_id`
            // is US (`profile_db.peer_id`), so the target MUST be `msg.peer_id` (the other participant)!
            let dm_target = if let Some(ref to_peer) = msg.to_peer_id {
                if to_peer == &profile_db.peer_id {
                    Some(msg.peer_id.clone()).filter(|p| p != &profile_db.peer_id)
                } else {
                    Some(to_peer.clone())
                }
            } else {
                input_db
                    .to_peer_id
                    .clone()
                    .filter(|tp| tp != &profile_db.peer_id)
            };
            let signed = kp_db
                .sign_event(SignedEventBody {
                    version: PROTOCOL_VERSION,
                    event_id: random_id("evt_react"),
                    kind: EventKind::ChatReaction,
                    community_id: msg.community_id.clone(),
                    channel_id: Some(msg.channel_id.clone()),
                    author_peer_id: profile_db.peer_id.clone(),
                    author_public_key_hex: profile_db.public_key_hex,
                    ts: now,
                    payload: serde_json::to_value(ChatReactionPayload {
                        id: msg.id.clone(),
                        emoji: emoji_db,
                        to_peer_id: dm_target.clone(),
                        active: Some(desired_active),
                    })
                    .map_err(|e| e.to_string())?,
                })
                .map_err(|e| e.to_string())?;
            let delivery = record_outgoing_event(storage, &signed, dm_target.as_deref(), topic)?;
            tx.commit().map_err(|e| e.to_string())?;
            Ok(Some((msg, signed, delivery, dm_target)))
        })
        .await?
    };
    let Some((updated_msg, signed, delivery, resolved_dm_target)) = outcome else {
        return Ok(None);
    };
    dispatch_outgoing_event(&state, signed, delivery).await;

    let _ = app.emit(
        "ridisc://message-reaction",
        &MessageReactionEvent {
            id: updated_msg.id.clone(),
            channel_id: updated_msg.channel_id.clone(),
            community_id: updated_msg.community_id.clone(),
            to_peer_id: resolved_dm_target,
            emoji,
            peer_id: profile.peer_id,
            reactions: updated_msg.reactions.clone(),
            ts: now,
        },
    );

    Ok(Some(updated_msg))
}

#[tauri::command]
pub async fn persist_incoming_message(
    state: State<'_, Arc<AppState>>,
    mut msg: ChatMessage,
) -> Result<(), String> {
    let session = state.respawn_lock.read().await;
    if !session.accepts_chat(msg.community_id.as_deref(), msg.to_peer_id.is_some()) {
        return Ok(());
    }
    if msg.id.trim().is_empty() || msg.peer_id.trim().is_empty() {
        return Ok(());
    }
    if state.is_peer_blocked_cached(&msg.peer_id) {
        return Ok(());
    }
    msg.name = sanitize_display_name(&msg.name, "Participante");
    if !is_valid_color(&msg.color) {
        msg.color = "#5865f2".to_string();
    }
    if let Some(ref av) = msg.avatar {
        if !is_valid_avatar_url(av) {
            msg.avatar = None;
        }
    }
    msg.pending_sync = Some(false);
    validate_chat_message(&msg).map_err(|e| e.to_string())?;

    with_storage(&state, move |storage| {
        if storage.is_peer_blocked(&msg.peer_id).unwrap_or(false) {
            return Ok(());
        }
        if let Some(existing) = storage.get_message(&msg.id).map_err(|e| e.to_string())? {
            if existing.deleted.unwrap_or(false) {
                return Ok(());
            }
            // Preserve author ownership — never allow overwriting an existing message with a different author
            if existing.peer_id != msg.peer_id {
                return Ok(());
            }
        }
        storage.upsert_message(&msg).map_err(|e| e.to_string())?;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn persist_incoming_delete(
    state: State<'_, Arc<AppState>>,
    id: String,
    deleted_by: String,
    ts: i64,
) -> Result<(), String> {
    let _session = state.respawn_lock.read().await;
    if id.trim().is_empty() || deleted_by.trim().is_empty() {
        return Ok(());
    }
    with_storage(&state, move |storage| {
        if let Some(existing) = storage.get_message(&id).map_err(|e| e.to_string())? {
            if existing.peer_id != deleted_by {
                return Ok(());
            }
            storage
                .mark_message_deleted(&id, if ts > 0 { ts } else { now_ms() })
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn persist_incoming_reaction(
    state: State<'_, Arc<AppState>>,
    id: String,
    reactions: BTreeMap<String, Vec<String>>,
    ts: i64,
) -> Result<(), String> {
    let _session = state.respawn_lock.read().await;
    if id.trim().is_empty() {
        return Ok(());
    }
    let mut clean: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (emoji, peers) in reactions {
        if clean.len() >= MAX_REACTIONS_PER_MESSAGE {
            break;
        }
        let trimmed = emoji.trim().to_string();
        if !is_valid_reaction_emoji(&trimmed) {
            continue;
        }
        let mut valid_peers: Vec<String> = peers
            .into_iter()
            .filter(|p| !p.trim().is_empty() && p.len() <= 128)
            .take(512)
            .collect();
        valid_peers.sort();
        valid_peers.dedup();
        if !valid_peers.is_empty() {
            clean.insert(trimmed, valid_peers);
        }
    }
    with_storage(&state, move |storage| {
        if let Some(existing) = storage.get_message(&id).map_err(|e| e.to_string())? {
            if !existing.deleted.unwrap_or(false) {
                storage
                    .update_message_reactions(&id, &clean, if ts > 0 { ts } else { now_ms() })
                    .map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn send_typing(
    state: State<'_, Arc<AppState>>,
    input: SendTypingInput,
) -> Result<(), String> {
    let session = state.respawn_lock.read().await;
    if !session.accepts_chat(input.community_id.as_deref(), input.to_peer_id.is_some()) {
        return Ok(());
    }
    if input.channel_id.trim().is_empty() || input.channel_id.len() > MAX_DM_CHANNEL_ID_LENGTH {
        return Err("Canal inválido para indicador de digitação.".into());
    }
    let profile = state.identity.read().await.profile.clone();
    let now = now_ms();
    let node = state.node.read().await.clone();

    if let Some(to_peer) = input.to_peer_id {
        let _ = node
            .send_direct(
                to_peer,
                DirectRequest::Typing {
                    channel_id: input.channel_id,
                    community_id: input.community_id,
                    name: profile.name,
                    typing: input.typing,
                    ts: now,
                },
            )
            .await;
    } else if let Some(ref cid) = input.community_id {
        let topic = match state.get_room_topic_cached(cid) {
            Some(t) => Some(t),
            None => {
                let cid_db = cid.clone();
                let fetched = with_storage(&state, move |storage| {
                    storage
                        .get_community_topic(&cid_db)
                        .map_err(|e| e.to_string())
                })
                .await?;
                if let Some(ref t) = fetched {
                    state.insert_room_topic_cached(cid.clone(), t.clone());
                }
                fetched
            }
        };
        if let Some(t) = topic {
            let _ = node
                .publish_gossip(
                    t,
                    GossipPayload::Typing {
                        peer_id: profile.peer_id,
                        name: profile.name,
                        channel_id: input.channel_id,
                        community_id: Some(cid.clone()),
                        typing: input.typing,
                        ts: now,
                    },
                )
                .await;
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 22..25 Real-Time WebRTC Signaling, Presence & Peer Networking
// ---------------------------------------------------------------------------
#[tauri::command]
pub async fn send_rtc_signal(
    state: State<'_, Arc<AppState>>,
    input: SendRtcSignalInput,
) -> Result<(), String> {
    validate_rtc_signal_json(&input.data).map_err(|e| e.to_string())?;
    let node = state.node.read().await.clone();
    node.send_direct(
        input.to_peer_id,
        DirectRequest::RtcSignal {
            community_id: input.community_id,
            data: input.data,
        },
    )
    .await
}

#[tauri::command]
pub async fn update_voice_state(
    state: State<'_, Arc<AppState>>,
    input: UpdateVoiceStateInput,
) -> Result<PeerPresence, String> {
    let session = state.respawn_lock.write().await;
    if let Some(cid) = input.community_id.as_deref().filter(|id| id.starts_with("pw_")) {
        if session.active_room_id.as_deref() != Some(cid) {
            return Err("A sala de voz já foi encerrada.".into());
        }
    }
    {
        let mut vs = state.voice_state.write().await;
        *vs = input.clone();
    }
    broadcast_local_presence_locked(&state).await;
    let profile = state.identity.read().await.profile.clone();
    let seq = state.state_seq.load(Ordering::SeqCst);
    Ok(PeerPresence {
        peer_id: profile.peer_id,
        public_key_hex: Some(profile.public_key_hex),
        name: profile.name,
        color: profile.color,
        avatar: profile.avatar,
        community_id: input.community_id,
        voice_channel: input.voice_channel,
        muted: input.muted,
        deafened: input.deafened,
        screen_sharing: input.screen_sharing,
        mic_available: input.mic_available,
        online: true,
        connection_type: ConnectionType::Direct,
        rtt_ms: Some(0),
        state_seq: seq,
        last_seen: now_ms(),
    })
}

#[tauri::command]
pub async fn get_peers(
    state: State<'_, Arc<AppState>>,
    community_id: Option<String>,
) -> Result<Vec<PeerPresence>, String> {
    let node = state.node.read().await.clone();
    let all = node.get_peers().await;
    match community_id {
        None => Ok(all),
        Some(cid) => {
            let is_pw = cid.starts_with("pw_");
            Ok(all
                .into_iter()
                .filter(|p| {
                    p.community_id.as_deref() == Some(cid.as_str())
                        || (!is_pw && p.community_id.is_none())
                })
                .collect())
        }
    }
}

#[tauri::command]
pub async fn dial_peer(
    state: State<'_, Arc<AppState>>,
    multiaddr: String,
) -> Result<(), String> {
    let trimmed = multiaddr.trim();
    if !is_valid_multiaddr_str(trimmed) {
        return Err("Endereço multiaddr inválido.".into());
    }
    let node = state.node.read().await.clone();
    node.dial(trimmed.to_string()).await
}

// ---------------------------------------------------------------------------
// 26..31 Voluntary Relay, Behavior, Diagnostics, Notifications & Reconnect
// ---------------------------------------------------------------------------
#[tauri::command]
pub async fn set_relay_opt_in(
    state: State<'_, Arc<AppState>>,
    config: RelayConfig,
) -> Result<RelayConfig, String> {
    let clean = sanitize_relay_config(config);
    {
        let clean_db = clean.clone();
        with_storage(&state, move |storage| {
            storage.save_relay_config(clean_db).map_err(|e| e.to_string())
        })
        .await?;
    }
    let node = state.node.read().await.clone();
    node.set_relay_opt_in(clean).await
}

#[tauri::command]
pub async fn get_app_behavior(
    state: State<'_, Arc<AppState>>,
) -> Result<AppBehaviorConfig, String> {
    Ok(state.behavior.read().await.clone())
}

#[tauri::command]
pub async fn set_app_behavior(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    config: AppBehaviorConfig,
) -> Result<AppBehaviorConfig, String> {
    {
        let cfg_db = config.clone();
        with_storage(&state, move |storage| {
            storage.save_app_behavior(cfg_db).map_err(|e| e.to_string())
        })
        .await?;
    }
    {
        let mut b = state.behavior.write().await;
        *b = config.clone();
    }

    // Sync Windows autostart registry entry cleanly (best-effort)
    let autolaunch = app.autolaunch();
    if config.autostart {
        let _ = autolaunch.enable();
    } else {
        let _ = autolaunch.disable();
    }

    Ok(config)
}

#[tauri::command]
pub async fn get_diagnostics(
    state: State<'_, Arc<AppState>>,
) -> Result<DiagnosticsSnapshot, String> {
    let (ram_mb, cpu_pct) = state.sample_process_metrics();
    let node = state.node.read().await.clone();
    node.get_diagnostics(ram_mb, cpu_pct).await
}

#[tauri::command]
pub async fn send_native_notification(
    app: AppHandle,
    input: NativeNotificationInput,
) -> Result<(), String> {
    let title = sanitize_notification_text(&input.title, MAX_NOTIFICATION_TITLE_CHARS);
    let body = sanitize_notification_text(&input.body, MAX_NOTIFICATION_BODY_CHARS);
    if title.is_empty() && body.is_empty() {
        return Ok(());
    }
    let _ = app
        .notification()
        .builder()
        .title(&title)
        .body(&body)
        .show();
    Ok(())
}

#[tauri::command]
pub async fn trigger_reconnect(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    let node = state.node.read().await.clone();
    node.trigger_reconnect().await;
    broadcast_local_presence(&state).await;
    Ok(())
}

// ---------------------------------------------------------------------------
// Native Windows Screen & Window Capture (DXGI / PrintWindow / GDI + WASAPI)
// ---------------------------------------------------------------------------
#[tauri::command]
pub async fn list_native_screens(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<NativeScreenSource>, String> {
    Ok(state.screen_capture.list_screens())
}

#[tauri::command]
pub async fn list_native_windows(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<NativeWindowSource>, String> {
    Ok(state.screen_capture.list_windows())
}

// Capture and broadcast commands run on different blocking workers. Number them
// before dispatch so a delayed worker cannot restart capture after Stop, or
// tear down the stream selected by a newer command.
#[derive(Default)]
pub struct CaptureCommands {
    revision: std::sync::atomic::AtomicU64,
    gate: std::sync::Mutex<()>,
}

impl CaptureCommands {
    pub fn invalidate(&self) -> u64 {
        self.revision.fetch_add(1, Ordering::SeqCst).wrapping_add(1)
    }

    fn run<T>(
        &self,
        revision: u64,
        stop: impl Fn(),
        start: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let _guard = self.gate.lock().unwrap_or_else(|e| e.into_inner());
        let current = || revision == self.revision.load(Ordering::SeqCst);
        if !current() {
            return Err("O compartilhamento foi substituído.".into());
        }
        stop();
        let result = start();
        if !current() {
            stop();
            return Err("O compartilhamento foi cancelado.".into());
        }
        result
    }
}

fn stop_capture(st: &AppState) {
    st.native_webrtc.stop_broadcast();
    st.screen_capture.stop();
}

async fn stop_capture_on_worker(st: Arc<AppState>) -> Result<(), String> {
    let revision = st.capture_commands.invalidate();
    tokio::task::spawn_blocking(move || {
        // A superseded stop is already handled by the newer command.
        if st
            .capture_commands
            .run(revision, || stop_capture(&st), || Ok(()))
            .is_ok()
        {
            crate::trim_process_working_set();
        }
    })
    .await
    .map_err(|e| format!("Falha ao encerrar o compartilhamento: {e}"))
}

#[tauri::command]
pub async fn start_native_screen_capture(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    input: StartNativeScreenInput,
) -> Result<NativeScreenSession, String> {
    let st = Arc::clone(&state);
    let revision = st.capture_commands.invalidate();
    tokio::task::spawn_blocking(move || {
        crate::refresh_webview_browser_pid_sync(&app, &st.screen_capture);
        st.capture_commands.run(revision, || stop_capture(&st), || st.screen_capture.start(input))
    })
    .await
    .map_err(|e| format!("Falha interna ao iniciar captura nativa: {e}"))?
}

#[tauri::command]
pub async fn read_native_screen_frame(
    state: State<'_, Arc<AppState>>,
    last_seq: u32,
) -> Result<tauri::ipc::Response, String> {
    Ok(tauri::ipc::Response::new(
        state.screen_capture.read_frame_packet(last_seq),
    ))
}

#[tauri::command]
pub async fn read_native_screen_audio(
    state: State<'_, Arc<AppState>>,
) -> Result<tauri::ipc::Response, String> {
    Ok(tauri::ipc::Response::new(
        state.screen_capture.read_audio_pcm_bytes(),
    ))
}

#[tauri::command]
pub async fn stop_native_screen_capture(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    stop_capture_on_worker(Arc::clone(&state)).await
}

// ---------------------------------------------------------------------------
// Native Zero-Copy Hardware Encoder & Rust WebRTC (`str0m` UDP) Commands
// ---------------------------------------------------------------------------
#[tauri::command]
pub async fn probe_native_hw_encoders() -> Result<HardwareEncoderProbe, String> {
    tokio::task::spawn_blocking(crate::native_encoder::probe_hardware_encoders)
        .await
        .map_err(|e| format!("Falha interna ao detectar encoders de hardware: {e}"))
}

#[tauri::command]
pub async fn native_rtc_start_broadcast(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    input: NativeBroadcastStartInput,
) -> Result<NativeBroadcastSession, String> {
    let st = Arc::clone(&state);
    let revision = st.capture_commands.invalidate();
    let app_for_wv = app.clone();
    let on_source_closed: Arc<dyn Fn(String) + Send + Sync> = Arc::new(move |session_id| {
        let _ = app.emit(
            "ridisc:native-broadcast-ended",
            serde_json::json!({
                "sessionId": session_id,
                "reason": "source_closed",
            }),
        );
    });
    tokio::task::spawn_blocking(move || {
        crate::refresh_webview_browser_pid_sync(&app_for_wv, &st.screen_capture);
        st.capture_commands.run(revision, || stop_capture(&st), || {
            st.native_webrtc
                .start_broadcast(&st.screen_capture, input, Some(on_source_closed))
        })
    })
    .await
    .map_err(|e| format!("Falha interna ao iniciar transmissão nativa: {e}"))?
}

#[tauri::command]
pub async fn native_rtc_add_peer(
    state: State<'_, Arc<AppState>>,
    input: NativeAddPeerInput,
) -> Result<NativePeerOffer, String> {
    let st = Arc::clone(&state);
    tokio::task::spawn_blocking(move || st.native_webrtc.add_peer(input))
        .await
        .map_err(|e| format!("Falha interna ao adicionar peer WebRTC nativo: {e}"))?
}

#[tauri::command]
pub async fn native_rtc_accept_answer(
    state: State<'_, Arc<AppState>>,
    input: NativeAcceptAnswerInput,
) -> Result<(), String> {
    let st = Arc::clone(&state);
    tokio::task::spawn_blocking(move || st.native_webrtc.accept_answer(input))
        .await
        .map_err(|e| format!("Falha interna ao aplicar SDP Answer nativo: {e}"))?
}

#[tauri::command]
pub async fn native_rtc_add_ice_candidate(
    state: State<'_, Arc<AppState>>,
    input: NativeAddIceCandidateInput,
) -> Result<(), String> {
    let st = Arc::clone(&state);
    tokio::task::spawn_blocking(move || st.native_webrtc.add_ice_candidate(input))
        .await
        .map_err(|e| format!("Falha interna ao aplicar candidato ICE nativo: {e}"))?
}

#[tauri::command]
pub async fn native_rtc_remove_peer(
    state: State<'_, Arc<AppState>>,
    input: NativeRemovePeerInput,
) -> Result<(), String> {
    let st = Arc::clone(&state);
    let _ = tokio::task::spawn_blocking(move || {
        st.native_webrtc
            .remove_peer(&input.peer_id, input.session_id.as_deref())
    })
    .await;
    Ok(())
}

#[tauri::command]
pub async fn native_rtc_request_keyframe(
    state: State<'_, Arc<AppState>>,
    input: Option<NativeRequestKeyframeInput>,
) -> Result<(), String> {
    let peer_id = input.and_then(|i| i.peer_id);
    state.native_webrtc.request_keyframe(peer_id.as_deref());
    Ok(())
}

#[tauri::command]
pub async fn native_rtc_get_stats(
    state: State<'_, Arc<AppState>>,
) -> Result<NativeBroadcastStats, String> {
    Ok(state.native_webrtc.get_stats())
}

#[tauri::command]
pub async fn native_rtc_stop_broadcast(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    stop_capture_on_worker(Arc::clone(&state)).await
}

// ---------------------------------------------------------------------------
// Native Windows Media Bridge (Pure Tauri IPC + HTTP 206 + MF + WIC)
// ---------------------------------------------------------------------------
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StageNativeMediaChunkInput {
    pub media_id: String,
    pub name: String,
    pub mime: String,
    pub append: bool,
    pub finalize: bool,
    pub data_b64: String,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartNativeVideoPlaybackInput {
    pub media_id: String,
    pub start_sec: f64,
    pub max_width: u32,
}

#[tauri::command]
pub async fn get_native_media_server_info(
    state: State<'_, Arc<AppState>>,
) -> Result<crate::media_bridge::NativeMediaServerInfo, String> {
    Ok(state.media_bridge.info())
}

#[tauri::command]
pub async fn stage_native_media_chunk(
    state: State<'_, Arc<AppState>>,
    input: StageNativeMediaChunkInput,
) -> Result<u64, String> {
    let st = Arc::clone(&state);
    tokio::task::spawn_blocking(move || {
        let bytes = crate::media_bridge::base64_decode(&input.data_b64)?;
        st.media_bridge.stage_chunk(
            &input.media_id,
            &input.name,
            &input.mime,
            input.append,
            input.finalize,
            &bytes,
        )
    })
    .await
    .map_err(|e| format!("Falha interna ao preparar mídia nativa: {e}"))?
}

#[tauri::command]
pub async fn get_native_video_thumb(
    state: State<'_, Arc<AppState>>,
    media_id: String,
) -> Result<tauri::ipc::Response, String> {
    let st = Arc::clone(&state);
    let bytes = tokio::task::spawn_blocking(move || st.media_bridge.get_thumb_jpeg_bytes(&media_id))
        .await
        .map_err(|e| format!("Falha interna ao gerar miniatura do vídeo: {e}"))??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn decode_native_image_png(
    state: State<'_, Arc<AppState>>,
    media_id: String,
) -> Result<tauri::ipc::Response, String> {
    let st = Arc::clone(&state);
    let bytes =
        tokio::task::spawn_blocking(move || st.media_bridge.get_decoded_image_png_bytes(&media_id))
            .await
            .map_err(|e| format!("Falha interna ao decodificar imagem nativa: {e}"))??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn get_native_video_meta(
    state: State<'_, Arc<AppState>>,
    media_id: String,
) -> Result<crate::media_bridge::NativeVideoMeta, String> {
    let st = Arc::clone(&state);
    tokio::task::spawn_blocking(move || st.media_bridge.get_video_meta(&media_id))
        .await
        .map_err(|e| format!("Falha interna ao ler metadados do vídeo: {e}"))?
}

#[tauri::command]
pub async fn get_native_video_audio_wav(
    state: State<'_, Arc<AppState>>,
    media_id: String,
) -> Result<tauri::ipc::Response, String> {
    let st = Arc::clone(&state);
    let bytes =
        tokio::task::spawn_blocking(move || st.media_bridge.get_video_audio_wav_bytes(&media_id))
            .await
            .map_err(|e| format!("Falha interna ao extrair áudio do vídeo: {e}"))??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn start_native_video_playback(
    state: State<'_, Arc<AppState>>,
    input: StartNativeVideoPlaybackInput,
) -> Result<u32, String> {
    let st = Arc::clone(&state);
    tokio::task::spawn_blocking(move || {
        st.media_bridge
            .start_video_playback(&input.media_id, input.start_sec, input.max_width)
    })
    .await
    .map_err(|e| format!("Falha interna ao iniciar player nativo de vídeo: {e}"))?
}

#[tauri::command]
pub async fn read_native_video_frames(
    state: State<'_, Arc<AppState>>,
    session_id: u32,
) -> Result<tauri::ipc::Response, String> {
    let st = Arc::clone(&state);
    let bytes = tokio::task::spawn_blocking(move || st.media_bridge.read_video_frames(session_id))
        .await
        .map_err(|e| format!("Falha interna ao ler quadros de vídeo: {e}"))??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn stop_native_video_playback(
    state: State<'_, Arc<AppState>>,
    session_id: u32,
) -> Result<(), String> {
    if state.media_bridge.stop_video_playback(session_id) && !state.is_capture_active() {
        crate::trim_process_working_set();
    }
    Ok(())
}

#[tauri::command]
pub async fn open_native_media_external(
    state: State<'_, Arc<AppState>>,
    media_id: String,
) -> Result<(), String> {
    let st = Arc::clone(&state);
    tokio::task::spawn_blocking(move || st.media_bridge.open_external(&media_id))
        .await
        .map_err(|e| format!("Falha interna ao abrir mídia no player do sistema: {e}"))?
}

#[tauri::command]
pub async fn set_window_fullscreen(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    fullscreen: bool,
) -> Result<bool, String> {
    let Some(win) = app.get_webview_window("main") else {
        return Err("Janela principal indisponível.".into());
    };

    if fullscreen {
        let already_fs = win.is_fullscreen().unwrap_or(false);
        if !already_fs {
            let maximized = win.is_maximized().unwrap_or(false);
            state.window_was_maximized.store(maximized, Ordering::SeqCst);
            if maximized {
                // On Windows, transitioning WS_MAXIMIZE directly into borderless fullscreen can leave
                // WebView2 viewport bounds offset/deformed; unmaximize cleanly first.
                let _ = win.unmaximize();
            }
            let _ = win.set_title(&format!("{} — Tela Cheia", state.base_window_title));
            win.set_fullscreen(true).map_err(|e| e.to_string())?;
        }
        return Ok(true);
    }

    let _ = win.set_title(&state.base_window_title);
    if win.is_fullscreen().unwrap_or(false) {
        win.set_fullscreen(false).map_err(|e| e.to_string())?;
    }
    if state.window_was_maximized.swap(false, Ordering::SeqCst) {
        let _ = win.maximize();
    }
    Ok(false)
}

/// BUG-24: Preserves existing role/mute/ban/LWW metadata when rejoining a password room,
/// inserting default `MemberRole::Member` only when the local peer has no record yet.
pub(crate) fn upsert_password_room_local_member_preserving_role(
    storage: &ridisc_core::storage::Storage,
    room_id: &str,
    my_profile: &LocalProfile,
    now: i64,
) -> Result<(), String> {
    let existing_member = storage
        .get_member_role(room_id, &my_profile.peer_id)
        .map_err(|e| e.to_string())?;
    let record = match existing_member {
        Some(mut prev) => {
            prev.name = my_profile.name.clone();
            if prev.public_key_hex.is_empty() {
                prev.public_key_hex = my_profile.public_key_hex.clone();
            }
            prev
        }
        None => CommunityMemberRecord {
            peer_id: my_profile.peer_id.clone(),
            public_key_hex: my_profile.public_key_hex.clone(),
            name: my_profile.name.clone(),
            role: MemberRole::Member,
            muted_until: None,
            banned: false,
            updated_at: now,
            updated_event_id: String::new(),
        },
    };
    storage
        .upsert_member_role(room_id, &record)
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deep_share_late_start_and_stop_workers_cannot_replace_current_stream() {
        let order = CaptureCommands::default();
        let old_start = order.invalidate();
        let old_stop = order.invalidate();
        let new_start = order.invalidate();
        let active = std::cell::Cell::new(false);
        let stop = || active.set(false);
        order.run(new_start, stop, || Ok(active.set(true))).unwrap();
        assert!(order.run(old_stop, stop, || Ok(())).is_err());
        assert!(order.run::<()>(old_start, stop, || panic!("stale capture started")).is_err());
        assert!(active.get());
    }

    #[test]
    fn deep_share_cancellation_during_encoder_start_cleans_up_before_return() {
        let order = CaptureCommands::default();
        let active = std::cell::Cell::new(false);
        let result = order.run(order.invalidate(), || active.set(false), || {
            order.invalidate();
            active.set(true);
            Ok(())
        });
        assert!(result.is_err());
        assert!(!active.get());
    }

    #[test]
    fn desktop_backend_rejected_profile_update_preserves_current_and_stored_profile() {
        let storage = Storage::open_in_memory().unwrap();
        let (_, original, _) = storage.load_or_create_identity().unwrap();
        let mut current = original.clone();
        let mut input = UpdateProfileInput {
            name: Some("  Perfil atualizado  ".into()),
            color: Some("#123456".into()),
            avatar: Some(Some("imagem inválida".into())),
        };
        assert!(persist_profile_update(&storage, &mut current, input.clone()).is_err());
        assert_eq!(current, original);
        assert_eq!(storage.load_or_create_identity().unwrap().1, original);

        input.avatar = None;
        persist_profile_update(&storage, &mut current, input).unwrap();
        assert_eq!(current.name, "Perfil atualizad"); // Display names are limited to 16 characters.
        assert_eq!(current.color, "#123456");
        assert_eq!(storage.load_or_create_identity().unwrap().1, current);
    }

    #[test]
    fn bug24_rejoining_password_room_preserves_existing_role_mute_and_ban() {
        let storage = ridisc_core::storage::Storage::open_in_memory().expect("in-memory storage");
        let now = 1_750_000_000_000i64;
        let profile = LocalProfile {
            peer_id: "12D3KooWTestLocalPeer".into(),
            public_key_hex: "aa".repeat(32),
            name: "Richard".into(),
            color: "#5865f2".into(),
            avatar: None,
            updated_at: now,
        };
        storage
            .upsert_community(
                "pw_room_1",
                "Sala",
                "desc",
                &profile.peer_id,
                &profile.public_key_hex,
                true,
                "topic_pw_1",
                now,
                now,
            )
            .unwrap();

        // First join creates Member default
        upsert_password_room_local_member_preserving_role(&storage, "pw_room_1", &profile, now)
            .expect("first join");
        let m1 = storage
            .get_member_role("pw_room_1", &profile.peer_id)
            .unwrap()
            .unwrap();
        assert_eq!(m1.role, MemberRole::Member);

        // Promote to Admin + set moderation metadata
        storage
            .upsert_member_role(
                "pw_room_1",
                &CommunityMemberRecord {
                    peer_id: profile.peer_id.clone(),
                    public_key_hex: profile.public_key_hex.clone(),
                    name: "Richard".into(),
                    role: MemberRole::Admin,
                    muted_until: Some(now + 60_000),
                    banned: true,
                    updated_at: now + 50,
                    updated_event_id: "ev_role_admin".into(),
                },
            )
            .unwrap();

        // Rejoin with updated display name must preserve role, mute, ban, updated_at, updated_event_id!
        let mut renamed = profile.clone();
        renamed.name = "Richard Novo".into();
        upsert_password_room_local_member_preserving_role(
            &storage,
            "pw_room_1",
            &renamed,
            now + 500,
        )
        .expect("rejoin");

        let m2 = storage
            .get_member_role("pw_room_1", &profile.peer_id)
            .unwrap()
            .unwrap();
        assert_eq!(m2.role, MemberRole::Admin);
        assert_eq!(m2.muted_until, Some(now + 60_000));
        assert!(m2.banned);
        assert_eq!(m2.updated_at, now + 50);
        assert_eq!(m2.updated_event_id, "ev_role_admin");
        assert_eq!(m2.name, "Richard Novo");
    }

    #[test]
    fn sign_room_auth_payload_enforces_domain_separation_and_bounds() {
        use ridisc_core::identity::verify_ed25519_signature;

        let kp = IdentityKeypair::generate();
        let payload = r#"{"roomId":"pw_test","type":"room-join-request"}"#;

        let sig = sign_room_auth_payload_with_keypair(&kp, payload).expect("valid payload signs");
        let mut expected_bytes = Vec::new();
        expected_bytes.extend_from_slice(DOMAIN_ROOM_AUTH_V1);
        expected_bytes.extend_from_slice(payload.as_bytes());
        assert!(verify_ed25519_signature(
            kp.public_key_hex(),
            &expected_bytes,
            &sig
        ));

        // Domain separation: raw payload and event-domain payload must NEVER validate under this signature
        assert!(!verify_ed25519_signature(
            kp.public_key_hex(),
            payload.as_bytes(),
            &sig
        ));
        let mut forged_event = Vec::from(&b"ridisc:event:v1\n"[..]);
        forged_event.extend_from_slice(payload.as_bytes());
        assert!(!verify_ed25519_signature(
            kp.public_key_hex(),
            &forged_event,
            &sig
        ));

        // Bounds enforcement: empty and > 16 KiB payloads are rejected
        assert!(sign_room_auth_payload_with_keypair(&kp, "").is_err());
        let oversized = "x".repeat(MAX_ROOM_AUTH_PAYLOAD_BYTES + 1);
        assert!(sign_room_auth_payload_with_keypair(&kp, &oversized).is_err());
    }

    #[test]
    fn join_password_room_guest_does_not_become_owner_and_owner_is_verified() {
        let storage = ridisc_core::storage::Storage::open_in_memory().expect("in-memory storage");
        let now = 1_750_000_000_000i64;
        let owner_kp = IdentityKeypair::generate();
        let guest_kp = IdentityKeypair::generate();

        let owner_profile = LocalProfile {
            peer_id: owner_kp.peer_id().to_string(),
            public_key_hex: owner_kp.public_key_hex().to_string(),
            name: "Owner".into(),
            color: "#5865f2".into(),
            avatar: None,
            updated_at: now,
        };
        let guest_profile = LocalProfile {
            peer_id: guest_kp.peer_id().to_string(),
            public_key_hex: guest_kp.public_key_hex().to_string(),
            name: "Guest".into(),
            color: "#23a55a".into(),
            avatar: None,
            updated_at: now,
        };

        // Forged owner_peer_id <-> owner_public_key_hex pair must be rejected
        assert!(join_password_room_in_storage(
            &storage,
            &guest_profile,
            "pw_forged",
            "topic_forged",
            Some("Sala Forjada"),
            Some(owner_kp.peer_id()),
            Some(guest_kp.public_key_hex()),
            Some(false),
            now,
        )
        .is_err());

        // Incomplete owner metadata (peer_id without pubkey) must be rejected
        assert!(join_password_room_in_storage(
            &storage,
            &guest_profile,
            "pw_incomplete",
            "topic_incomplete",
            Some("Sala Incompleta"),
            Some(owner_kp.peer_id()),
            None,
            Some(false),
            now,
        )
        .is_err());

        // Guest joining room owned by owner_kp gets Member role and stores verified remote owner
        let guest_summary = join_password_room_in_storage(
            &storage,
            &guest_profile,
            "pw_room_guest",
            "topic_guest",
            Some("Sala do Owner"),
            Some(owner_kp.peer_id()),
            Some(owner_kp.public_key_hex()),
            Some(false),
            now,
        )
        .expect("guest join with verified owner");
        assert_eq!(guest_summary.owner_peer_id, owner_kp.peer_id());
        assert_eq!(guest_summary.owner_public_key_hex, owner_kp.public_key_hex());
        assert_eq!(guest_summary.my_role, MemberRole::Member);

        // Creator opening room with is_owner=true gets Owner role and local owner_peer_id
        let owner_summary = join_password_room_in_storage(
            &storage,
            &owner_profile,
            "pw_room_creator",
            "topic_creator",
            Some("Minha Sala"),
            None,
            None,
            Some(true),
            now,
        )
        .expect("creator open room");
        assert_eq!(owner_summary.owner_peer_id, owner_kp.peer_id());
        assert_eq!(owner_summary.owner_public_key_hex, owner_kp.public_key_hex());
        assert_eq!(owner_summary.my_role, MemberRole::Owner);
    }

    #[test]
    fn bug_014_rejoin_with_new_explicit_owner_updates_sqlite_rbac_and_demotes_prior_owner() {
        use ridisc_core::protocol::{
            ChannelKind, CommunityMemberRecord, EventKind, SignedEventBody, PROTOCOL_VERSION,
        };
        use ridisc_core::sync::{
            apply_signed_event, resolve_effective_role, AppliedEvent, ChannelCreatePayload,
        };

        let storage = Storage::open_in_memory().unwrap();
        let now = now_ms();
        let old_owner_kp = IdentityKeypair::generate();
        let new_owner_kp = IdentityKeypair::generate();

        let old_owner_profile = LocalProfile {
            peer_id: old_owner_kp.peer_id().to_string(),
            public_key_hex: old_owner_kp.public_key_hex().to_string(),
            name: "OldOwner".into(),
            color: "#5865f2".into(),
            avatar: None,
            updated_at: now,
        };

        let room_id = "pw_owner_transfer";
        let topic = "topic_owner_transfer";

        // 1. Old owner initially creates/joins the room as Owner (including Owner role row in SQLite)
        let first = join_password_room_in_storage(
            &storage,
            &old_owner_profile,
            room_id,
            topic,
            Some("Sala Transfer"),
            None,
            None,
            Some(true),
            now,
        )
        .expect("initial join as owner");
        assert_eq!(first.owner_peer_id, old_owner_kp.peer_id());
        assert_eq!(first.my_role, MemberRole::Owner);

        // Seed an explicit Owner row in community_roles for the local peer to test sibling demotion!
        storage
            .upsert_member_role(
                room_id,
                &CommunityMemberRecord {
                    peer_id: old_owner_kp.peer_id().to_string(),
                    public_key_hex: old_owner_kp.public_key_hex().to_string(),
                    name: "OldOwner".into(),
                    role: MemberRole::Owner,
                    muted_until: None,
                    banned: false,
                    updated_at: now,
                    updated_event_id: String::new(),
                },
            )
            .unwrap();
        assert_eq!(
            resolve_effective_role(&storage, room_id, old_owner_kp.peer_id()).unwrap(),
            MemberRole::Owner
        );

        // 2. Local peer re-joins the same room with explicit_owner = new_owner_kp
        let transferred = join_password_room_in_storage(
            &storage,
            &old_owner_profile,
            room_id,
            topic,
            Some("Sala Transfer"),
            Some(new_owner_kp.peer_id()),
            Some(new_owner_kp.public_key_hex()),
            Some(false),
            now + 50,
        )
        .expect("rejoin with new verified owner");
        assert_eq!(transferred.owner_peer_id, new_owner_kp.peer_id());
        assert_eq!(
            transferred.owner_public_key_hex,
            new_owner_kp.public_key_hex()
        );
        assert_eq!(transferred.my_role, MemberRole::Member);

        // SQLite communities & community_roles MUST reflect the transfer (zero split-brain!)
        let reloaded = storage
            .get_community(room_id, old_owner_kp.peer_id())
            .unwrap()
            .expect("community persists");
        assert_eq!(reloaded.owner_peer_id, new_owner_kp.peer_id());
        assert_eq!(reloaded.owner_public_key_hex, new_owner_kp.public_key_hex());
        assert_eq!(reloaded.my_role, MemberRole::Member);
        assert_eq!(
            resolve_effective_role(&storage, room_id, new_owner_kp.peer_id()).unwrap(),
            MemberRole::Owner
        );
        assert_eq!(
            resolve_effective_role(&storage, room_id, old_owner_kp.peer_id()).unwrap(),
            MemberRole::Member
        );

        // 3. Old owner attempting ChannelCreate MUST be rejected; new owner MUST succeed!
        let old_owner_create = old_owner_kp
            .sign_event(SignedEventBody {
                version: PROTOCOL_VERSION,
                event_id: "evt_ch_old_owner".into(),
                kind: EventKind::ChannelCreate,
                community_id: Some(room_id.into()),
                channel_id: Some("anuncios".into()),
                author_peer_id: old_owner_kp.peer_id().into(),
                author_public_key_hex: old_owner_kp.public_key_hex().into(),
                ts: now + 100,
                payload: serde_json::to_value(ChannelCreatePayload {
                    id: "anuncios".into(),
                    name: "Anuncios".into(),
                    kind: ChannelKind::Text,
                })
                .unwrap(),
            })
            .unwrap();
        assert!(
            apply_signed_event(&storage, &old_owner_create, now + 100, true).is_err(),
            "prior owner must be rejected after ownership transfer"
        );

        let new_owner_create = new_owner_kp
            .sign_event(SignedEventBody {
                version: PROTOCOL_VERSION,
                event_id: "evt_ch_new_owner".into(),
                kind: EventKind::ChannelCreate,
                community_id: Some(room_id.into()),
                channel_id: Some("anuncios".into()),
                author_peer_id: new_owner_kp.peer_id().into(),
                author_public_key_hex: new_owner_kp.public_key_hex().into(),
                ts: now + 110,
                payload: serde_json::to_value(ChannelCreatePayload {
                    id: "anuncios".into(),
                    name: "Anuncios".into(),
                    kind: ChannelKind::Text,
                })
                .unwrap(),
            })
            .unwrap();
        assert!(matches!(
            apply_signed_event(&storage, &new_owner_create, now + 110, true).unwrap(),
            AppliedEvent::ChannelCreated(_)
        ));
    }
}
