mod commands;
pub mod cursor_shader;
pub mod media_bridge;
pub mod native_encoder;
pub mod native_webrtc;
pub mod opus_audio;
pub mod screen_capture;
pub mod turn_client;
pub mod wgc_capture;
pub mod win_system;

use crate::media_bridge::NativeMediaBridge;
use crate::native_webrtc::NativeWebRtcManager;
use crate::screen_capture::NativeScreenManager;
use crate::win_system::{
    GameModeEvent, GlobalHotkeyEvent, SystemResumedEvent, WinSystemCallbacks, WinSystemController,
};
use ridisc_core::identity::{compute_room_sync_proof, IdentityKeypair};
use ridisc_core::logging::{default_data_dir, init_structured_logging};
use ridisc_core::now_ms;
use ridisc_core::protocol::{
    AppBehaviorConfig, LocalProfile, MessageDeletedEvent, MessageReactionEvent,
    NetworkStatusEvent, PeerOfflineEvent, RelayConfig, RendezvousPacketEvent, RtcSignalEvent,
    SignedEvent, TrayActionEvent, TypingEvent, UpdateVoiceStateInput,
};
use ridisc_core::security::{
    sanitize_display_name, validate_rtc_signal_json, MAX_DM_CHANNEL_ID_LENGTH,
};
use ridisc_core::storage::Storage;
use ridisc_core::sync::{apply_signed_event, list_authorized_sync_events, AppliedEvent};
use ridisc_network::{DirectRequest, NetworkEvent, NodeConfig, NodeHandle, P2PNode};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock as StdRwLock};
use std::time::{Duration, Instant, SystemTime};
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::{PermissionKind, PermissionResponse};
use tauri::{AppHandle, Emitter, Manager, WindowEvent};
use tokio::sync::{mpsc, RwLock};

pub struct IdentityState {
    pub keypair: IdentityKeypair,
    pub profile: LocalProfile,
    pub dpapi_protected: bool,
}

pub struct SysMetrics {
    sys: Option<System>,
    pid: Pid,
    last_sampled: Option<Instant>,
}

impl SysMetrics {
    fn new() -> Self {
        Self {
            sys: None,
            pid: Pid::from_u32(std::process::id()),
            last_sampled: None,
        }
    }

    fn sample(&mut self) -> (Option<f64>, Option<f32>) {
        let sys = self.sys.get_or_insert_with(System::new);
        sys.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[self.pid]),
            true,
            ProcessRefreshKind::new().with_memory().with_cpu(),
        );
        self.last_sampled = Some(Instant::now());
        if let Some(proc_info) = sys.process(self.pid) {
            let ram_mb = ((proc_info.memory() as f64) / (1024.0 * 1024.0) * 10.0).round() / 10.0;
            let cpu_pct = (proc_info.cpu_usage() * 10.0).round() / 10.0;
            (Some(ram_mb), Some(cpu_pct))
        } else {
            (None, None)
        }
    }

    fn release_if_idle(&mut self) {
        if let Some(last) = self.last_sampled {
            if last.elapsed() >= Duration::from_secs(60) {
                self.sys = None;
                self.last_sampled = None;
            }
        }
    }
}

#[derive(Default)]
struct NetworkSession {
    node_generation: u64,
    epoch: u64,
    active_room_id: Option<String>,
    room_probes: std::collections::HashMap<String, usize>,
}

impl NetworkSession {
    fn change_room(&mut self, room_id: Option<String>) {
        self.epoch += 1;
        self.active_room_id = room_id;
    }

    fn can_leave(&self, requested: Option<&str>) -> bool {
        !matches!((requested, self.active_room_id.as_deref()),
            (Some(leaving), Some(active)) if leaving != active)
    }

    fn accepts_chat(&self, room: Option<&str>, direct: bool) -> bool {
        match room {
            Some(id) if id.starts_with("pw_") => self.active_room_id.as_deref() == Some(id),
            None if direct => self.active_room_id.is_some(),
            _ => true,
        }
    }

    async fn for_replay(lock: &RwLock<Self>, epoch: u64) -> Option<tokio::sync::RwLockReadGuard<'_, Self>> {
        let current = lock.read().await;
        (current.epoch == epoch).then_some(current)
    }

    fn begin_probe(&mut self, topic: &str) {
        *self.room_probes.entry(topic.to_owned()).or_default() += 1;
    }

    fn finish_probe(&mut self, topic: &str) -> bool {
        let Some(count) = self.room_probes.get_mut(topic) else {
            return false;
        };
        *count -= 1;
        if *count == 0 {
            self.room_probes.remove(topic);
            return true;
        }
        false
    }

    fn replace_node(&mut self) {
        self.node_generation += 1;
        self.epoch += 1;
        self.room_probes.clear();
    }
}

pub struct AppState {
    pub storage: Mutex<Storage>,
    pub identity: RwLock<IdentityState>,
    pub node: RwLock<NodeHandle>,
    // Acquire before identity, voice_state, node or storage. Room and node transitions
    // take an exclusive guard, individual deliveries hold a shared guard.
    respawn_lock: RwLock<NetworkSession>,
    pub voice_state: RwLock<UpdateVoiceStateInput>,
    pub state_seq: AtomicU64,
    pub behavior: RwLock<AppBehaviorConfig>,
    pub blocked_peers: StdRwLock<HashSet<String>>,
    pub room_topics: StdRwLock<HashMap<String, String>>,
    pub sys_metrics: Mutex<SysMetrics>,
    pub screen_capture: Arc<NativeScreenManager>,
    pub capture_commands: commands::CaptureCommands,
    pub native_webrtc: NativeWebRtcManager,
    pub media_bridge: NativeMediaBridge,
    pub win_system: WinSystemController,
    pub data_dir: PathBuf,
    pub window_was_maximized: AtomicBool,
    pub base_window_title: String,
}

impl AppState {
    fn stop_screen_capture(&self) {
        self.capture_commands.invalidate();
        self.native_webrtc.stop_broadcast();
        self.screen_capture.stop();
    }

    pub fn is_capture_active(&self) -> bool {
        self.screen_capture.is_active()
    }

    /// Returns true ONLY when the legacy WebView2 WS/IPC capture bridge is active.
    /// Pure-Rust Native GPU Zero-Copy broadcasts (`native_webrtc.is_active()`) run 100% outside
    /// WebView2, so minimizing/hiding the window can safely drop WebView2 to LOW memory target!
    pub fn is_webview_capture_active(&self) -> bool {
        self.screen_capture.is_active() && !self.native_webrtc.is_active()
    }

    pub fn is_peer_blocked_cached(&self, peer_id: &str) -> bool {
        self.blocked_peers
            .read()
            .map(|set| set.contains(peer_id))
            .unwrap_or(false)
    }

    pub fn get_room_topic_cached(&self, community_id: &str) -> Option<String> {
        self.room_topics
            .read()
            .ok()
            .and_then(|map| map.get(community_id).cloned())
    }

    pub fn insert_room_topic_cached(&self, community_id: String, topic: String) {
        if let Ok(mut map) = self.room_topics.write() {
            map.insert(community_id, topic);
        }
    }

    pub fn clear_room_topics_cached(&self) {
        if let Ok(mut map) = self.room_topics.write() {
            map.clear();
        }
    }

    pub fn sync_blocked_peers_cached(&self, blocked: HashSet<String>) {
        if let Ok(mut set) = self.blocked_peers.write() {
            *set = blocked;
        }
    }

    pub fn sync_room_topics_cached(&self, topics: HashMap<String, String>) {
        if let Ok(mut map) = self.room_topics.write() {
            *map = topics;
        }
    }

    pub fn sample_process_metrics(&self) -> (Option<f64>, Option<f32>) {
        self.sys_metrics
            .lock()
            .map(|mut m| m.sample())
            .unwrap_or((None, None))
    }
}

fn parse_profile_flag() -> Option<String> {
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--profile" {
            if let Some(val) = args.next() {
                if !val.trim().is_empty() {
                    return Some(val);
                }
            }
        } else if let Some(val) = arg.strip_prefix("--profile=") {
            if !val.trim().is_empty() {
                return Some(val.to_string());
            }
        }
    }
    std::env::var("RIDISC_PROFILE")
        .ok()
        .filter(|s| !s.trim().is_empty())
}

#[cfg(target_os = "windows")]
struct InstanceSlotGuard(windows::Win32::Foundation::HANDLE);

#[cfg(target_os = "windows")]
impl Drop for InstanceSlotGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

#[cfg(not(target_os = "windows"))]
struct InstanceSlotGuard;

/// Automatically isolates secondary desktop windows launched without `--profile`
/// so opening the app twice on the same Windows PC creates two independent P2P
/// identities (distinct Ed25519 PeerId, SQLite DB, and WebView2 data folder)
/// instead of colliding on the same PeerId and ignoring each other.
#[cfg(target_os = "windows")]
fn acquire_instance_slot_with_prefix(prefix: &str) -> (Option<String>, Option<InstanceSlotGuard>) {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS};
    use windows::Win32::System::Threading::CreateMutexW;

    for slot in 1..=16u32 {
        let name: Vec<u16> = format!("{prefix}_{slot}\0").encode_utf16().collect();
        unsafe {
            match CreateMutexW(None, false, PCWSTR(name.as_ptr())) {
                Ok(handle) => {
                    if GetLastError() == ERROR_ALREADY_EXISTS {
                        let _ = CloseHandle(handle);
                        continue;
                    }
                    let profile = if slot == 1 {
                        None
                    } else {
                        Some(format!("instancia-{slot}"))
                    };
                    return (profile, Some(InstanceSlotGuard(handle)));
                }
                Err(_) => break,
            }
        }
    }
    (None, None)
}

#[cfg(not(target_os = "windows"))]
fn acquire_instance_slot_with_prefix(_prefix: &str) -> (Option<String>, Option<InstanceSlotGuard>) {
    (None, None)
}

async fn respawn_p2p_node(
    app: AppHandle,
    state: Arc<AppState>,
    keypair: &IdentityKeypair,
    profile: &LocalProfile,
    session: &mut NetworkSession,
) -> Result<bool, String> {
    let (topics, relay_cfg, cached_peers, blocked_ids, room_topic_pairs) =
        commands::with_storage(&state, move |storage| {
            let topics = storage.list_all_community_topics().unwrap_or_default();
            let relay_cfg = storage.load_relay_config().unwrap_or_default();
            let cached = storage.list_peer_cache().unwrap_or_default();
            let blocked = storage.list_blocked_peer_ids().unwrap_or_default();
            let pairs = storage.list_community_id_topics().unwrap_or_default();
            Ok((topics, relay_cfg, cached, blocked, pairs))
        })
        .await?;
    state.sync_blocked_peers_cached(blocked_ids.into_iter().collect());
    state.sync_room_topics_cached(room_topic_pairs.into_iter().collect());

    let cfg = NodeConfig {
        initial_topics: topics,
        relay_config: relay_cfg,
        ..NodeConfig::default()
    };

    // Keep the old node usable until both initialization and persistence succeed.
    let (new_handle, evt_rx) = P2PNode::spawn(keypair, cfg).map_err(|e| e.to_string())?;
    let (old_node, protected) = {
        let mut id = state.identity.write().await;
        let mut node = state.node.write().await;
        let kp_db = keypair.clone();
        let prof_db = profile.clone();
        let protected = commands::with_storage(&state, move |storage| {
            storage
                .save_identity(&kp_db, &prof_db)
                .map_err(|e| e.to_string())
        })
        .await?;
        *id = IdentityState {
            keypair: keypair.clone(),
            profile: profile.clone(),
            dpapi_protected: protected,
        };
        session.replace_node();
        (std::mem::replace(&mut *node, new_handle.clone()), protected)
    };
    spawn_network_event_router(app, Arc::clone(&state), evt_rx, session.node_generation);
    old_node.shutdown().await;
    for cp in cached_peers {
        new_handle.register_known_peer(cp.peer_id, cp.addrs).await;
    }
    Ok(protected)
}

fn should_accept_incoming_signed_event(
    session: &NetworkSession,
    my_peer_id: &str,
    event: &SignedEvent<serde_json::Value>,
) -> bool {
    let is_dm = event.community_id.is_none();
    if !session.accepts_chat(event.community_id.as_deref(), is_dm) {
        return false;
    }
    if is_dm && event.kind == ridisc_core::protocol::EventKind::ChatMessage {
        let to_peer_id = event.payload.get("toPeerId").and_then(|v| v.as_str());
        if event.author_peer_id != my_peer_id && to_peer_id != Some(my_peer_id) {
            return false;
        }
    }
    true
}

fn spawn_network_event_router(
    app: AppHandle,
    state: Arc<AppState>,
    mut evt_rx: mpsc::Receiver<NetworkEvent>,
    node_generation: u64,
) {
    tokio::spawn(async move {
        while let Some(ev) = evt_rx.recv().await {
            let session = state.respawn_lock.read().await;
            // A stopped swarm can still have events buffered in its receiver.
            if session.node_generation != node_generation {
                break;
            }
            match ev {
                NetworkEvent::PeerConnected {
                    peer_id, addrs, ..
                } => {
                    let my_pid = state.identity.read().await.profile.peer_id.clone();
                    let active_comm_id = state.voice_state.read().await.community_id.clone();
                    // Cache peer addrs + flush pending offline outbox + sync ONLY the active room
                    // (never blast SyncRequests for every historical room in SQLite on every connect).
                    let (outbox_items, room_sync_targets, is_blocked) = {
                        let peer_id_db = peer_id.clone();
                        let addrs_db = addrs.clone();
                        let active_comm_db = active_comm_id.clone();
                        let Ok(res) = commands::with_storage(&state, move |storage| {
                            let blocked = storage.is_peer_blocked(&peer_id_db).unwrap_or(false);
                            let _ = storage.upsert_peer_cache(&peer_id_db, &addrs_db);
                            let items = if blocked {
                                Vec::new()
                            } else {
                                storage.list_outbox_for_peer(&peer_id_db).unwrap_or_default()
                            };
                            let targets: Vec<(String, Option<String>)> = if blocked {
                                Vec::new()
                            } else if let Some(active_id) = active_comm_db.as_ref() {
                                let topic = storage.get_community_topic(active_id).ok().flatten();
                                vec![(active_id.clone(), topic)]
                            } else {
                                Vec::new()
                            };
                            Ok((items, targets, blocked))
                        })
                        .await
                        else {
                            continue;
                        };
                        res
                    };

                    if is_blocked {
                        continue;
                    }

                    let node = state.node.read().await.clone();
                    for item in outbox_items {
                        if let Ok(signed_ev) =
                            serde_json::from_str::<SignedEvent<serde_json::Value>>(&item.payload_json)
                        {
                            if node
                                .send_direct(
                                    peer_id.clone(),
                                    DirectRequest::SignedEvent { event: signed_ev },
                                )
                                .await
                                .is_ok()
                            {
                                let item_id = item.id;
                                let _ = commands::with_storage(&state, move |storage| {
                                    let _ = storage.remove_outbox_item(item_id);
                                    Ok(())
                                })
                                .await;
                            }
                        }
                    }

                    // Request missed DM events strictly for this peer pair + authenticated room events
                    let since_ts = now_ms().saturating_sub(24 * 60 * 60 * 1000);
                    let _ = node
                        .send_direct(
                            peer_id.clone(),
                            DirectRequest::SyncRequest {
                                community_id: None,
                                since_ts,
                                room_proof: None,
                            },
                        )
                        .await;
                    for (comm_id, topic_opt) in room_sync_targets {
                        let room_proof = topic_opt.as_deref().and_then(|t| {
                            compute_room_sync_proof(t, &my_pid, &peer_id).ok()
                        });
                        let _ = node
                            .send_direct(
                                peer_id.clone(),
                                DirectRequest::SyncRequest {
                                    community_id: Some(comm_id),
                                    since_ts,
                                    room_proof,
                                },
                            )
                            .await;
                    }
                }

                NetworkEvent::PeerDisconnected { peer_id, last_seen } => {
                    let _ = app.emit(
                        "ridisc://peer-offline",
                        &PeerOfflineEvent { peer_id, last_seen },
                    );
                }

                NetworkEvent::PresenceReceived { presence } => {
                    if !state.is_peer_blocked_cached(&presence.peer_id) {
                        let rtt_db = presence.rtt_ms;
                        let peer_id_db = if rtt_db.is_some() {
                            Some(presence.peer_id.clone())
                        } else {
                            None
                        };
                        let _ = app.emit("ridisc://peer-updated", &presence);
                        if let (Some(pid), Some(rtt)) = (peer_id_db, rtt_db) {
                            let st = Arc::clone(&state);
                            tokio::spawn(async move {
                                let _ = commands::with_storage(&st, move |s| {
                                    let _ = s.update_peer_cache_rtt(&pid, rtt);
                                    Ok(())
                                })
                                .await;
                            });
                        }
                    }
                }

                NetworkEvent::SignedEventReceived { event, .. } => {
                    let my_peer_id = state.identity.read().await.profile.peer_id.clone();
                    if !should_accept_incoming_signed_event(&session, &my_peer_id, &event) {
                        continue;
                    }
                    let Ok(applied_with_comm) = commands::with_storage(&state, move |storage| {
                        let res = apply_signed_event(storage, &event, now_ms(), true);
                        let comm_update = match &res {
                            Ok(AppliedEvent::ChannelCreated(ch)) => {
                                storage.get_community(&ch.community_id, &my_peer_id).ok().flatten()
                            }
                            Ok(AppliedEvent::RoleUpdated { community_id, .. }) => {
                                storage.get_community(community_id, &my_peer_id).ok().flatten()
                            }
                            Ok(AppliedEvent::MemberModerated(rec)) => {
                                storage.get_community(&rec.community_id, &my_peer_id).ok().flatten()
                            }
                            _ => None,
                        };
                        Ok((res, comm_update))
                    })
                    .await
                    else {
                        continue;
                    };
                    let (applied, comm_update) = applied_with_comm;

                    match applied {
                        Ok(AppliedEvent::ChatMessage(msg)) => {
                            let _ = app.emit("ridisc://message", &msg);
                        }
                        Ok(AppliedEvent::ChatDeleted {
                            id,
                            channel_id,
                            community_id,
                            to_peer_id,
                            deleted_by,
                            ts,
                        }) => {
                            let _ = app.emit(
                                "ridisc://message-deleted",
                                &MessageDeletedEvent {
                                    id,
                                    channel_id,
                                    community_id,
                                    to_peer_id,
                                    deleted_by,
                                    ts,
                                },
                            );
                        }
                        Ok(AppliedEvent::ChatReaction {
                            id,
                            channel_id,
                            community_id,
                            to_peer_id,
                            emoji,
                            peer_id,
                            reactions,
                            ts,
                        }) => {
                            let _ = app.emit(
                                "ridisc://message-reaction",
                                &MessageReactionEvent {
                                    id,
                                    channel_id,
                                    community_id,
                                    to_peer_id,
                                    emoji,
                                    peer_id,
                                    reactions,
                                    ts,
                                },
                            );
                        }
                        Ok(AppliedEvent::ChannelCreated(_))
                        | Ok(AppliedEvent::RoleUpdated { .. })
                        | Ok(AppliedEvent::MemberModerated(_)) => {
                            if let Some(comm) = comm_update {
                                let _ = app.emit("ridisc://community-updated", &comm);
                            }
                        }
                        Ok(AppliedEvent::Duplicate) | Ok(AppliedEvent::RecordedOnly) => {}
                        Err(err) => {
                            tracing::warn!("Rejected incoming signed event: {err}");
                        }
                    }
                }

                NetworkEvent::RtcSignalReceived {
                    from_peer_id,
                    community_id,
                    data,
                    ts,
                } => {
                    if let Err(err) = validate_rtc_signal_json(&data) {
                        tracing::warn!(
                            peer_id = %from_peer_id,
                            "Dropped malformed incoming RTC signal: {err}"
                        );
                        continue;
                    }
                    if !state.is_peer_blocked_cached(&from_peer_id) {
                        let _ = app.emit(
                            "ridisc://rtc-signal",
                            &RtcSignalEvent {
                                from_peer_id,
                                community_id,
                                data,
                                ts,
                            },
                        );
                    }
                }

                NetworkEvent::RendezvousPacketReceived {
                    from_peer_id,
                    topic,
                    payload_b64,
                } => {
                    if !state.is_peer_blocked_cached(&from_peer_id) {
                        let _ = app.emit(
                            "ridisc://rendezvous-packet",
                            &RendezvousPacketEvent {
                                from_peer_id,
                                topic,
                                payload_b64,
                            },
                        );
                    }
                }

                NetworkEvent::TypingReceived {
                    peer_id,
                    name,
                    channel_id,
                    community_id,
                    to_peer_id,
                    typing,
                    ts,
                } => {
                    if channel_id.trim().is_empty() || channel_id.len() > MAX_DM_CHANNEL_ID_LENGTH {
                        continue;
                    }
                    if !state.is_peer_blocked_cached(&peer_id) {
                        let safe_name = sanitize_display_name(&name, "Participante");
                        let _ = app.emit(
                            "ridisc://typing",
                            &TypingEvent {
                                peer_id,
                                name: safe_name,
                                channel_id,
                                community_id,
                                to_peer_id,
                                typing,
                                ts,
                            },
                        );
                    }
                }

                NetworkEvent::FriendRequestReceived { .. }
                | NetworkEvent::FriendResponseReceived { .. } => {}

                NetworkEvent::SyncRequested {
                    from_peer_id,
                    community_id,
                    since_ts,
                    room_proof,
                } => {
                    let my_peer_id = state.identity.read().await.profile.peer_id.clone();
                    let from_db = from_peer_id.clone();
                    let events: Vec<SignedEvent<serde_json::Value>> = {
                        match commands::with_storage(&state, move |storage| {
                            list_authorized_sync_events(
                                storage,
                                &my_peer_id,
                                &from_db,
                                community_id.as_deref(),
                                since_ts,
                                room_proof.as_deref(),
                                50,
                            )
                            .map_err(|e| e.to_string())
                        })
                        .await
                        {
                            Ok(list) => list,
                            Err(err) => {
                                tracing::warn!(
                                    peer_id = %from_peer_id,
                                    "Denied unauthorized SyncRequest: {err}"
                                );
                                continue;
                            }
                        }
                    };
                    if !events.is_empty() {
                        let node = state.node.read().await.clone();
                        let target_peer = from_peer_id.clone();
                        let epoch = session.epoch;
                        let replay_state = Arc::clone(&state);
                        // Pace historical event replay in a background task so the main P2P event
                        // router never stalls and never trips the remote peer's direct rate-limiter.
                        tokio::spawn(async move {
                            for (idx, ev) in events.into_iter().enumerate() {
                                if idx > 0 {
                                    tokio::time::sleep(Duration::from_millis(65)).await;
                                }
                                let Some(_guard) = NetworkSession::for_replay(
                                    &replay_state.respawn_lock, epoch,
                                ).await else {
                                    break;
                                };
                                if node
                                    .send_direct(
                                        target_peer.clone(),
                                        DirectRequest::SignedEvent { event: ev },
                                    )
                                    .await
                                    .is_err()
                                {
                                    break;
                                }
                            }
                        });
                    }
                }

                NetworkEvent::NetworkStatusChanged {
                    connected_peers,
                    nat_status,
                    listen_addrs,
                } => {
                    let _ = app.emit(
                        "ridisc://network-status",
                        &NetworkStatusEvent {
                            status: "online".to_string(),
                            connected_peers,
                            nat_status,
                            listen_addrs,
                            ts: now_ms(),
                        },
                    );
                }

                NetworkEvent::Listening { .. } => {}
                NetworkEvent::Error { message } => {
                    tracing::warn!("P2P network error: {message}");
                }
            }
        }
    });
}

const PRESENCE_REFRESH_INTERVAL: Duration = Duration::from_secs(120);

/// Returns `true` when periodic presence re-signing/rebroadcast must run so
/// `last_local_presence` and `active_room_presence` never drift past
/// `ridisc_network::node::MAX_PRESENCE_DRIFT_MS` (5 minutes), or when the wall
/// clock jumps backwards (e.g. NTP adjustment).
fn should_refresh_periodic_presence(
    elapsed_since_last_refresh: Duration,
    wall_clock_jumped_backwards: bool,
) -> bool {
    wall_clock_jumped_backwards || elapsed_since_last_refresh >= PRESENCE_REFRESH_INTERVAL
}

/// Detects Windows sleep/hibernate resume AND local IPv4/IPv6 network interface changes
/// (e.g. Wi-Fi <-> Ethernet switch, router reboot, VPN toggle) and triggers instant P2P + ICE recovery.
/// Also periodically refreshes signed local/room presence every 120s (well below the 5-minute
/// `MAX_PRESENCE_DRIFT_MS` freshness window) and on backwards NTP clock jumps.
fn spawn_resume_watchdog(app_handle: AppHandle, state: Arc<AppState>) {
    tokio::spawn(async move {
        let mut last_wall = SystemTime::now();
        let mut last_presence_refresh = Instant::now();
        let mut last_idle_trim = Instant::now();
        let mut last_iface_fingerprint = current_network_interface_fingerprint();
        let mut ticker = tokio::time::interval(Duration::from_secs(3));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            ticker.tick().await;
            let now_wall = SystemTime::now();
            let wall_delta = now_wall.duration_since(last_wall);
            let wall_clock_jumped_backwards = wall_delta.is_err();
            let sleep_jump_secs = wall_delta
                .ok()
                .filter(|d| *d > Duration::from_secs(20))
                .map(|d| d.as_secs());
            last_wall = now_wall;

            let cur_fingerprint = current_network_interface_fingerprint();
            let iface_changed = !cur_fingerprint.is_empty() && cur_fingerprint != last_iface_fingerprint;
            last_iface_fingerprint = cur_fingerprint;

            if sleep_jump_secs.is_some() || iface_changed {
                tracing::info!(
                    sleep_jump_secs = ?sleep_jump_secs,
                    iface_changed,
                    "System resume or network interface change detected; triggering fast P2P + ICE recovery"
                );
                let node = state.node.read().await.clone();
                node.trigger_reconnect().await;
                commands::broadcast_local_presence(&state).await;
                last_presence_refresh = Instant::now();
                let (connected_peers, nat_status) = match node.get_diagnostics(None, None).await {
                    Ok(diag) => (diag.connected_peers_count, diag.nat_status),
                    Err(_) => (0, ridisc_core::protocol::NatStatus::Unknown),
                };
                let listen_addrs = node.listen_addrs().await;
                let _ = app_handle.emit(
                    "ridisc://network-status",
                    &NetworkStatusEvent {
                        status: "network-changed".to_string(),
                        connected_peers,
                        nat_status,
                        listen_addrs,
                        ts: now_ms(),
                    },
                );
            } else if should_refresh_periodic_presence(
                last_presence_refresh.elapsed(),
                wall_clock_jumped_backwards,
            ) {
                tracing::debug!(
                    wall_clock_jumped_backwards,
                    "Refreshing signed local/room presence to keep timestamp within freshness window"
                );
                commands::broadcast_local_presence(&state).await;
                last_presence_refresh = Instant::now();
            }

            // Periodic 60s idle memory trim (release lazy sysinfo, SQLite page cache, and unused OS pages)
            if last_idle_trim.elapsed() >= Duration::from_secs(60) {
                last_idle_trim = Instant::now();
                if let Ok(mut m) = state.sys_metrics.lock() {
                    m.release_if_idle();
                }
                if !state.is_capture_active() {
                    let idle_outside_room = state
                        .voice_state
                        .try_read()
                        .map(|v| v.community_id.is_none() && v.voice_channel.is_none())
                        .unwrap_or(false);
                    if idle_outside_room {
                        let st = Arc::clone(&state);
                        let _ = tokio::task::spawn_blocking(move || {
                            if let Ok(storage) = st.storage.lock() {
                                storage.shrink_memory();
                            }
                            trim_process_working_set();
                        })
                        .await;
                    }
                }
            }
        }
    });
}

fn current_network_interface_fingerprint() -> Vec<std::net::IpAddr> {
    let mut addrs: Vec<std::net::IpAddr> = crate::native_webrtc::discover_local_ipv4_addrs()
        .into_iter()
        .map(std::net::IpAddr::V4)
        .chain(
            crate::native_webrtc::discover_local_ipv6_addrs()
                .into_iter()
                .map(std::net::IpAddr::V6),
        )
        .collect();
    addrs.sort();
    addrs.dedup();
    addrs
}

fn setup_system_tray(app: &tauri::App) -> tauri::Result<()> {
    let show_item = MenuItem::with_id(app, "show", "Mostrar / Ocultar", true, None::<&str>)?;
    let mute_item = MenuItem::with_id(app, "mute", "Mutar / Desmutar", true, None::<&str>)?;
    let deafen_item = MenuItem::with_id(app, "deafen", "Ensurdecer", true, None::<&str>)?;
    let reconnect_item =
        MenuItem::with_id(app, "reconnect", "Reconectar rede P2P", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "Sair do RiDisc", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[&show_item, &mute_item, &deafen_item, &reconnect_item, &quit_item],
    )?;

    let mut builder = TrayIconBuilder::new()
        .menu(&menu)
        .tooltip("RiDisc — P2P Descentralizado")
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => {
                if let Some(win) = app.get_webview_window("main") {
                    if win.is_visible().unwrap_or(false) {
                        let _ = win.hide();
                        let capture_active = app
                            .try_state::<Arc<AppState>>()
                            .map(|st| st.is_capture_active())
                            .unwrap_or(false);
                        if !capture_active {
                            set_webview_memory_target(&win, true);
                            trim_process_working_set();
                        }
                        let _ = app.emit(
                            "ridisc://tray-action",
                            &TrayActionEvent {
                                action: "hide_window".to_string(),
                            },
                        );
                    } else {
                        set_webview_memory_target(&win, false);
                        let _ = win.show();
                        let _ = win.set_focus();
                        let _ = app.emit(
                            "ridisc://tray-action",
                            &TrayActionEvent {
                                action: "show_window".to_string(),
                            },
                        );
                    }
                }
            }
            "mute" => {
                let _ = app.emit(
                    "ridisc://tray-action",
                    &TrayActionEvent {
                        action: "toggle_mute".to_string(),
                    },
                );
            }
            "deafen" => {
                let _ = app.emit(
                    "ridisc://tray-action",
                    &TrayActionEvent {
                        action: "toggle_deafen".to_string(),
                    },
                );
            }
            "reconnect" => {
                let _ = app.emit(
                    "ridisc://tray-action",
                    &TrayActionEvent {
                        action: "reconnect".to_string(),
                    },
                );
                if let Some(state) = app.try_state::<Arc<AppState>>() {
                    let st = Arc::clone(&state);
                    tauri::async_runtime::spawn(async move {
                        let node = st.node.read().await.clone();
                        node.trigger_reconnect().await;
                    });
                }
            }
            "quit" => {
                if let Some(st) = app.try_state::<Arc<AppState>>() {
                    st.stop_screen_capture();
                    st.media_bridge.shutdown();
                    st.win_system.shutdown();
                    if let Ok(storage) = st.storage.lock() {
                        let _ = storage.purge_all_ephemeral_rooms();
                    }
                    st.clear_room_topics_cached();
                }
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                if let Some(win) = app.get_webview_window("main") {
                    if win.is_visible().unwrap_or(false) {
                        let _ = win.hide();
                        let capture_active = app
                            .try_state::<Arc<AppState>>()
                            .map(|st| st.is_capture_active())
                            .unwrap_or(false);
                        if !capture_active {
                            set_webview_memory_target(&win, true);
                            trim_process_working_set();
                        }
                        let _ = app.emit(
                            "ridisc://tray-action",
                            &TrayActionEvent {
                                action: "hide_window".to_string(),
                            },
                        );
                    } else {
                        set_webview_memory_target(&win, false);
                        let _ = win.show();
                        let _ = win.set_focus();
                        let _ = app.emit(
                            "ridisc://tray-action",
                            &TrayActionEvent {
                                action: "show_window".to_string(),
                            },
                        );
                    }
                }
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

#[cfg(target_os = "windows")]
static CACHED_WEBVIEW_PID: AtomicU32 = AtomicU32::new(0);

#[cfg(target_os = "windows")]
fn is_process_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    const STILL_ACTIVE: u32 = 259;
    unsafe {
        match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
            Ok(handle) => {
                let mut exit_code: u32 = 0;
                let alive = GetExitCodeProcess(handle, &mut exit_code).is_ok()
                    && exit_code == STILL_ACTIVE;
                let _ = CloseHandle(handle);
                alive
            }
            Err(_) => false,
        }
    }
}

#[cfg(target_os = "windows")]
pub fn capture_webview_browser_pid_async(app: &AppHandle, screen_capture: &Arc<NativeScreenManager>) {
    if let Some(win) = app.get_webview_window("main") {
        let sc = Arc::clone(screen_capture);
        let _ = win.with_webview(move |wv| {
            let mut browser_pid: u32 = 0;
            unsafe {
                if let Ok(core) = wv.controller().CoreWebView2() {
                    let _ = core.BrowserProcessId(&mut browser_pid);
                }
            }
            if browser_pid != 0 {
                CACHED_WEBVIEW_PID.store(browser_pid, Ordering::Release);
                sc.set_webview_browser_pid(browser_pid);
                tracing::info!(
                    webview_browser_pid = browser_pid,
                    self_pid = std::process::id(),
                    "Captured WebView2 BrowserProcessId for zero-echo WASAPI process-tree exclusion"
                );
            }
        });
    }
}

#[cfg(not(target_os = "windows"))]
pub fn capture_webview_browser_pid_async(_app: &AppHandle, _screen_capture: &Arc<NativeScreenManager>) {}

#[cfg(target_os = "windows")]
pub fn refresh_webview_browser_pid_sync(app: &AppHandle, screen_capture: &Arc<NativeScreenManager>) {
    // Fast path: reuse live cached WebView2 BrowserProcessId without stalling up to 150ms on UI thread
    let cached = CACHED_WEBVIEW_PID.load(Ordering::Acquire);
    if cached != 0 && is_process_pid_alive(cached) {
        screen_capture.set_webview_browser_pid(cached);
        return;
    }
    if let Some(win) = app.get_webview_window("main") {
        let sc = Arc::clone(screen_capture);
        let (tx, rx) = std::sync::mpsc::channel::<u32>();
        if win
            .with_webview(move |wv| {
                let mut browser_pid: u32 = 0;
                unsafe {
                    if let Ok(core) = wv.controller().CoreWebView2() {
                        let _ = core.BrowserProcessId(&mut browser_pid);
                    }
                }
                if browser_pid != 0 {
                    CACHED_WEBVIEW_PID.store(browser_pid, Ordering::Release);
                    sc.set_webview_browser_pid(browser_pid);
                }
                let _ = tx.send(browser_pid);
            })
            .is_ok()
        {
            let _ = rx.recv_timeout(Duration::from_millis(150));
        }
    }
}

#[cfg(not(target_os = "windows"))]
pub fn refresh_webview_browser_pid_sync(_app: &AppHandle, _screen_capture: &Arc<NativeScreenManager>) {}

#[cfg(target_os = "windows")]
static WEBVIEW_LOW_MEMORY: AtomicBool = AtomicBool::new(false);

/// Switches WebView2's Chromium memory target level between LOW (when hidden to tray)
/// and NORMAL (when visible/active), releasing idle V8/Skia caches without affecting audio/WebRTC.
#[cfg(target_os = "windows")]
pub fn set_webview_memory_target(window: &tauri::WebviewWindow, low: bool) {
    let prev = WEBVIEW_LOW_MEMORY.swap(low, std::sync::atomic::Ordering::AcqRel);
    if prev == low {
        return;
    }
    if window
        .with_webview(move |wv| {
            use webview2_com::Microsoft::Web::WebView2::Win32::{
                ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
            };
            use windows_core::Interface;

            let level = if low {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
            } else {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
            };
            unsafe {
                if let Ok(core) = wv.controller().CoreWebView2() {
                    if let Ok(core19) = core.cast::<ICoreWebView2_19>() {
                        let _ = core19.SetMemoryUsageTargetLevel(level);
                    }
                }
            }
        })
        .is_err()
    {
        WEBVIEW_LOW_MEMORY.store(prev, std::sync::atomic::Ordering::Release);
    }
}

#[cfg(not(target_os = "windows"))]
pub fn set_webview_memory_target(_window: &tauri::WebviewWindow, _low: bool) {}

/// Compacts the Win32 process heap and asks Windows to trim unused pages from the native Rust
/// process working set (e.g., after leaving a room, stopping screen capture, minimizing, or hiding to tray).
#[cfg(target_os = "windows")]
pub fn trim_process_working_set() {
    use windows::Win32::System::Threading::{GetCurrentProcess, SetProcessWorkingSetSize};
    #[link(name = "kernel32")]
    extern "system" {
        fn GetProcessHeap() -> *mut std::ffi::c_void;
        fn HeapCompact(h_heap: *mut std::ffi::c_void, dw_flags: u32) -> usize;
    }
    unsafe {
        let heap = GetProcessHeap();
        if !heap.is_null() {
            let _ = HeapCompact(heap, 0);
        }
        let _ = SetProcessWorkingSetSize(GetCurrentProcess(), usize::MAX, usize::MAX);
    }
}

#[cfg(not(target_os = "windows"))]
pub fn trim_process_working_set() {}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let explicit_profile = parse_profile_flag();
    let (auto_profile, _instance_slot_guard) = if explicit_profile.is_some() {
        (None, None)
    } else {
        acquire_instance_slot_with_prefix("Local\\RiDisc_Instance_Slot")
    };
    let profile_name = explicit_profile.or(auto_profile);
    let data_dir = default_data_dir(profile_name.as_deref());
    // Isolate WebView2 user data folder per secondary/explicit profile so multi-instance
    // sessions never collide on localStorage / IndexedDB / WebView2 cache or PeerId.
    if profile_name.is_some() && std::env::var_os("WEBVIEW2_USER_DATA_FOLDER").is_none() {
        let wv2_dir = data_dir.join("webview2");
        let _ = std::fs::create_dir_all(&wv2_dir);
        std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &wv2_dir);
    }
    let _ = init_structured_logging(&data_dir);

    let db_path = data_dir.join("ridisc.sqlite");
    let storage = Storage::open(&db_path).expect("Failed to open RiDisc SQLite database");
    // Ephemeral rooms guarantee: wipe any leftover room/message data from previous sessions or crashes
    let _ = storage.purge_all_ephemeral_rooms();
    let (keypair, profile, dpapi_protected) = storage
        .load_or_create_identity()
        .expect("Failed to initialize Ed25519 identity");
    tracing::info!(
        peer_id = %keypair.peer_id(),
        profile = ?profile_name,
        "RiDisc desktop P2P node initialized"
    );
    let behavior = storage.load_app_behavior().unwrap_or_default();
    // Ensure Circuit Relay v2 is enabled by default with optimal settings (including upgrades from earlier builds)
    let mut relay_cfg = storage.load_relay_config().unwrap_or_default();
    if storage
        .get_setting::<bool>("relay_v2_auto_enabled")
        .ok()
        .flatten()
        != Some(true)
    {
        relay_cfg = RelayConfig::default();
        let _ = storage.save_relay_config(relay_cfg.clone());
        let _ = storage.set_setting("relay_v2_auto_enabled", &true);
    }
    let topics = storage.list_all_community_topics().unwrap_or_default();
    let cached_peers = storage.list_peer_cache().unwrap_or_default();

    let node_cfg = NodeConfig {
        initial_topics: topics,
        relay_config: relay_cfg,
        ..NodeConfig::default()
    };

    // Spawn P2P node inside Tauri's Tokio runtime inside setup()
    let profile_flag_for_title = profile_name.clone();

    tauri::Builder::default()
        .on_permission_request(|_, kind| match kind {
            PermissionKind::Microphone
            | PermissionKind::Camera
            | PermissionKind::Autoplay
            | PermissionKind::ClipboardRead
            | PermissionKind::Notifications => PermissionResponse::Allow,
            _ => PermissionResponse::Default,
        })
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .setup(move |app| {
            let (node_handle, evt_rx) = tauri::async_runtime::block_on(async {
                let (h, rx) = P2PNode::spawn(&keypair, node_cfg)
                    .expect("Failed to start libp2p P2PNode");
                for cp in cached_peers {
                    h.register_known_peer(cp.peer_id, cp.addrs).await;
                }
                (h, rx)
            });

            let main_hwnd: isize = {
                #[cfg(target_os = "windows")]
                {
                    app.get_webview_window("main")
                        .and_then(|w| w.hwnd().ok())
                        .map(|h| h.0 as isize)
                        .unwrap_or(0)
                }
                #[cfg(not(target_os = "windows"))]
                {
                    0
                }
            };
            let app_for_hk = app.handle().clone();
            let app_for_gm = app.handle().clone();
            let app_for_pwr = app.handle().clone();
            let win_system = WinSystemController::start(
                main_hwnd,
                vec![
                    "Alt+M".to_string(),
                    "Alt+D".to_string(),
                    "Alt+V".to_string(),
                    "Alt+B".to_string(),
                ],
                WinSystemCallbacks {
                    on_hotkey: Arc::new(move |hotkey| {
                        let _ = app_for_hk.emit(
                            "ridisc://global-hotkey",
                            &GlobalHotkeyEvent { hotkey },
                        );
                    }),
                    on_game_mode: Arc::new(move |active| {
                        let _ = app_for_gm.emit(
                            "ridisc://game-mode",
                            &GameModeEvent { active },
                        );
                    }),
                    on_system_resumed: Arc::new(move || {
                        let app_h = app_for_pwr.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Some(st) = app_h.try_state::<Arc<AppState>>() {
                                let node = st.node.read().await.clone();
                                node.trigger_reconnect().await;
                                commands::broadcast_local_presence(&st).await;
                            }
                            let _ = app_h.emit(
                                "ridisc://system-resumed",
                                &SystemResumedEvent { ts: now_ms() },
                            );
                        });
                    }),
                },
            );

            let initial_blocked_peers: HashSet<String> = storage
                .list_blocked_peer_ids()
                .unwrap_or_default()
                .into_iter()
                .collect();
            let initial_room_topics: HashMap<String, String> = storage
                .list_community_id_topics()
                .unwrap_or_default()
                .into_iter()
                .collect();

            let state = Arc::new(AppState {
                storage: Mutex::new(storage),
                identity: RwLock::new(IdentityState {
                    keypair,
                    profile,
                    dpapi_protected,
                }),
                node: RwLock::new(node_handle),
                respawn_lock: RwLock::new(NetworkSession::default()),
                voice_state: RwLock::new(UpdateVoiceStateInput {
                    community_id: None,
                    voice_channel: None,
                    muted: false,
                    deafened: false,
                    screen_sharing: false,
                    mic_available: true,
                }),
                // Epoch-scaled monotonic initial sequence (~1.8e14, safely < JS MAX_SAFE_INTEGER)
                // so app restarts ALWAYS outrank previous session presence sequences.
                state_seq: AtomicU64::new((now_ms().max(1) as u64).saturating_mul(100)),
                behavior: RwLock::new(behavior),
                blocked_peers: StdRwLock::new(initial_blocked_peers),
                room_topics: StdRwLock::new(initial_room_topics),
                sys_metrics: Mutex::new(SysMetrics::new()),
                screen_capture: Arc::new(NativeScreenManager::new()),
                capture_commands: commands::CaptureCommands::default(),
                native_webrtc: NativeWebRtcManager::new(),
                media_bridge: NativeMediaBridge::start()
                    .map_err(|e| std::io::Error::other(e))?,
                win_system,
                data_dir,
                window_was_maximized: AtomicBool::new(false),
                base_window_title: match profile_flag_for_title {
                    Some(ref prof) => format!("RiDisc — {prof}"),
                    None => "RiDisc".to_string(),
                },
            });

            app.manage(Arc::clone(&state));

            let app_handle = app.handle().clone();
            let state_for_events = Arc::clone(&state);
            let state_for_watchdog = Arc::clone(&state);
            let state_for_init_presence = Arc::clone(&state);
            let app_handle_for_watchdog = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                spawn_network_event_router(app_handle, state_for_events, evt_rx, 0);
                spawn_resume_watchdog(app_handle_for_watchdog, state_for_watchdog);
                commands::broadcast_local_presence(&state_for_init_presence).await;
            });

            if let Some(ref prof) = profile_flag_for_title {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.set_title(&format!("RiDisc — {prof}"));
                }
            }

            capture_webview_browser_pid_async(app.handle(), &state.screen_capture);

            if let Err(err) = setup_system_tray(app) {
                tracing::warn!("System tray initialization skipped: {err}");
            }

            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                let (minimize, capture_active) = window
                    .app_handle()
                    .try_state::<Arc<AppState>>()
                    .map(|st| {
                        (
                            st.behavior
                                .try_read()
                                .ok()
                                .map(|b| b.minimize_to_tray)
                                .unwrap_or(false),
                            st.is_webview_capture_active(),
                        )
                    })
                    .unwrap_or((false, false));
                if minimize {
                    api.prevent_close();
                    let _ = window.hide();
                    if !capture_active {
                        if let Some(wv_win) = window.app_handle().get_webview_window(window.label()) {
                            set_webview_memory_target(&wv_win, true);
                        }
                        trim_process_working_set();
                    }
                    let _ = window.app_handle().emit(
                        "ridisc://tray-action",
                        &TrayActionEvent {
                            action: "hide_window".to_string(),
                        },
                    );
                }
            }
            WindowEvent::Resized(size) => {
                if size.width == 0 && size.height == 0 {
                    // Window minimized to taskbar: reclaim idle WebView2 RAM whenever WebView2 itself
                    // is not pumping legacy capture (pure-Rust native zero-copy keeps running at full speed!).
                    let capture_active = window
                        .app_handle()
                        .try_state::<Arc<AppState>>()
                        .map(|st| st.is_webview_capture_active())
                        .unwrap_or(false);
                    if !capture_active {
                        if let Some(wv_win) = window.app_handle().get_webview_window(window.label()) {
                            set_webview_memory_target(&wv_win, true);
                        }
                        trim_process_working_set();
                    }
                } else if let Some(wv_win) = window.app_handle().get_webview_window(window.label()) {
                    set_webview_memory_target(&wv_win, false);
                }
            }
            WindowEvent::Focused(true) => {
                if let Some(wv_win) = window.app_handle().get_webview_window(window.label()) {
                    set_webview_memory_target(&wv_win, false);
                }
            }
            WindowEvent::Destroyed => {
                if let Some(st) = window.app_handle().try_state::<Arc<AppState>>() {
                    st.win_system.shutdown();
                    st.stop_screen_capture();
                    st.media_bridge.shutdown();
                    if let Ok(storage) = st.storage.lock() {
                        let _ = storage.purge_all_ephemeral_rooms();
                    }
                    st.clear_room_topics_cached();
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_identity,
            commands::update_profile,
            commands::export_identity,
            commands::import_identity,
            commands::sign_room_auth_payload,
            commands::list_communities,
            commands::probe_room_by_password,
            commands::join_community_by_password,
            commands::leave_and_purge_room,
            commands::list_messages,
            commands::search_messages,
            commands::sync_global_hotkeys,
            commands::send_chat_message,
            commands::delete_chat_message,
            commands::toggle_reaction,
            commands::persist_incoming_message,
            commands::persist_incoming_delete,
            commands::persist_incoming_reaction,
            commands::send_typing,
            commands::send_rtc_signal,
            commands::subscribe_rendezvous_topic,
            commands::unsubscribe_rendezvous_topic,
            commands::publish_rendezvous_packet,
            commands::update_voice_state,
            commands::get_peers,
            commands::dial_peer,
            commands::set_relay_opt_in,
            commands::get_app_behavior,
            commands::set_app_behavior,
            commands::get_diagnostics,
            commands::send_native_notification,
            commands::trigger_reconnect,
            commands::list_native_screens,
            commands::list_native_windows,
            commands::start_native_screen_capture,
            commands::read_native_screen_frame,
            commands::read_native_screen_audio,
            commands::stop_native_screen_capture,
            commands::probe_native_hw_encoders,
            commands::native_rtc_start_broadcast,
            commands::native_rtc_add_peer,
            commands::native_rtc_accept_answer,
            commands::native_rtc_add_ice_candidate,
            commands::native_rtc_remove_peer,
            commands::native_rtc_request_keyframe,
            commands::native_rtc_get_stats,
            commands::native_rtc_stop_broadcast,
            commands::get_native_media_server_info,
            commands::stage_native_media_chunk,
            commands::get_native_video_thumb,
            commands::decode_native_image_png,
            commands::get_native_video_meta,
            commands::get_native_video_audio_wav,
            commands::start_native_video_playback,
            commands::read_native_video_frames,
            commands::stop_native_video_playback,
            commands::open_native_media_external,
            commands::set_window_fullscreen,
        ])
        .run(tauri::generate_context!())
        .expect("error while running RiDisc desktop application");
}

#[cfg(all(test, target_os = "windows"))]
mod instance_slot_tests {
    use super::*;

    #[test]
    fn secondary_instance_gets_isolated_profile_and_releases_on_drop() {
        let prefix = format!("Local\\RiDisc_TestSlot_{}", std::process::id());
        let (p1, g1) = acquire_instance_slot_with_prefix(&prefix);
        assert_eq!(p1, None);
        assert!(g1.is_some());

        let (p2, g2) = acquire_instance_slot_with_prefix(&prefix);
        assert_eq!(p2.as_deref(), Some("instancia-2"));
        assert!(g2.is_some());

        let (p3, g3) = acquire_instance_slot_with_prefix(&prefix);
        assert_eq!(p3.as_deref(), Some("instancia-3"));
        assert!(g3.is_some());

        drop(g1);
        let (p1_reused, g1_reused) = acquire_instance_slot_with_prefix(&prefix);
        assert_eq!(p1_reused, None);
        assert!(g1_reused.is_some());

        drop(g2);
        drop(g3);
        drop(g1_reused);
    }
}

#[cfg(test)]
mod network_session_tests {
    use super::*;

    #[test]
    fn late_room_and_direct_writes_do_not_repopulate_a_closed_session() {
        let mut session = NetworkSession::default();
        session.change_room(Some("pw_current".into()));
        assert!(session.accepts_chat(Some("pw_current"), false));
        assert!(session.accepts_chat(None, true));
        assert!(!session.accepts_chat(Some("pw_other"), false));
        session.change_room(None);
        assert!(!session.accepts_chat(Some("pw_current"), false));
        assert!(!session.accepts_chat(None, true));
    }

    #[tokio::test]
    async fn replay_is_invalidated_after_leave_and_rejoin_even_with_the_same_room_id() {
        let lock = RwLock::new(NetworkSession::default());
        lock.write().await.change_room(Some("pw_a".into()));
        let epoch = lock.read().await.epoch;
        let dispatch = NetworkSession::for_replay(&lock, epoch).await.unwrap();
        assert!(lock.try_write().is_err(), "a delivery is still in progress");
        drop(dispatch);
        let mut session = lock.write().await;
        session.change_room(None);
        session.change_room(Some("pw_a".into()));
        assert!(!session.can_leave(Some("pw_b")));
        assert!(session.can_leave(Some("pw_a")));
        assert!(session.can_leave(None));
        drop(session);
        assert!(NetworkSession::for_replay(&lock, epoch).await.is_none());
    }

    #[tokio::test]
    async fn replacement_node_invalidates_replays_and_pending_probes() {
        let lock = RwLock::new(NetworkSession::default());
        let mut session = lock.write().await;
        let generation = session.node_generation;
        let epoch = session.epoch;
        session.begin_probe("topic-a");
        session.replace_node();
        assert_ne!(generation, session.node_generation);
        assert!(!session.finish_probe("topic-a"));
        drop(session);
        assert!(NetworkSession::for_replay(&lock, epoch).await.is_none());
    }

    #[test]
    fn only_last_probe_releases_each_topic() {
        let mut session = NetworkSession::default();
        session.begin_probe("a");
        session.begin_probe("b");
        session.begin_probe("a");
        assert!(!session.finish_probe("a"));
        assert!(session.finish_probe("b"));
        assert!(session.finish_probe("a"));
        assert!(session.room_probes.is_empty());
    }

    #[test]
    fn bug_013_signed_event_filter_blocks_purged_room_replays_and_third_party_dms() {
        use ridisc_core::identity::IdentityKeypair;
        use ridisc_core::protocol::{EventKind, SignedEventBody, PROTOCOL_VERSION};

        let alice = IdentityKeypair::generate();
        let bob = IdentityKeypair::generate();
        let carol = IdentityKeypair::generate();
        let now = now_ms();

        let mk_chat = |signer: &IdentityKeypair,
                       event_id: &str,
                       community_id: Option<&str>,
                       channel_id: &str,
                       to_peer_id: Option<&str>| {
            signer
                .sign_event(SignedEventBody {
                    version: PROTOCOL_VERSION,
                    event_id: event_id.into(),
                    kind: EventKind::ChatMessage,
                    community_id: community_id.map(str::to_string),
                    channel_id: Some(channel_id.into()),
                    author_peer_id: signer.peer_id().into(),
                    author_public_key_hex: signer.public_key_hex().into(),
                    ts: now,
                    payload: serde_json::json!({
                        "id": format!("m_{event_id}"),
                        "toPeerId": to_peer_id,
                        "name": "Peer",
                        "color": "#5865f2",
                        "text": "hello"
                    }),
                })
                .expect("sign chat event")
        };

        let active_room_ev = mk_chat(&bob, "ev_active", Some("pw_active"), "geral", None);
        let other_room_ev = mk_chat(&bob, "ev_other", Some("pw_other"), "geral", None);
        let dm_for_alice = mk_chat(&bob, "ev_dm_in", None, "dm_a_b", Some(alice.peer_id()));
        let dm_from_alice = mk_chat(&alice, "ev_dm_out", None, "dm_a_b", Some(bob.peer_id()));
        let dm_third_party = mk_chat(&bob, "ev_dm_3p", None, "dm_b_c", Some(carol.peer_id()));
        let dm_missing_to = mk_chat(&bob, "ev_dm_no_to", None, "geral", None);

        let mut session = NetworkSession::default();
        session.change_room(Some("pw_active".into()));

        // Active room & DMs involving local peer (alice) are accepted
        assert!(should_accept_incoming_signed_event(
            &session,
            alice.peer_id(),
            &active_room_ev
        ));
        assert!(should_accept_incoming_signed_event(
            &session,
            alice.peer_id(),
            &dm_for_alice
        ));
        assert!(should_accept_incoming_signed_event(
            &session,
            alice.peer_id(),
            &dm_from_alice
        ));

        // Different password room & third-party/unaddressed DMs are rejected
        assert!(!should_accept_incoming_signed_event(
            &session,
            alice.peer_id(),
            &other_room_ev
        ));
        assert!(!should_accept_incoming_signed_event(
            &session,
            alice.peer_id(),
            &dm_third_party
        ));
        assert!(!should_accept_incoming_signed_event(
            &session,
            alice.peer_id(),
            &dm_missing_to
        ));

        // After leave_and_purge_room (active_room_id = None), ALL replays and DMs are rejected
        session.change_room(None);
        assert!(!should_accept_incoming_signed_event(
            &session,
            alice.peer_id(),
            &active_room_ev
        ));
        assert!(!should_accept_incoming_signed_event(
            &session,
            alice.peer_id(),
            &dm_for_alice
        ));
        assert!(!should_accept_incoming_signed_event(
            &session,
            alice.peer_id(),
            &dm_from_alice
        ));
    }
}

#[cfg(test)]
mod presence_refresh_tests {
    use super::*;

    #[test]
    fn bug_r2_06_periodic_presence_refresh_stays_well_within_drift_window() {
        let interval_ms = PRESENCE_REFRESH_INTERVAL.as_millis() as i64;
        assert!(
            interval_ms < ridisc_network::node::MAX_PRESENCE_DRIFT_MS / 2,
            "refresh interval ({interval_ms}ms) must be < half of MAX_PRESENCE_DRIFT_MS ({}ms)",
            ridisc_network::node::MAX_PRESENCE_DRIFT_MS
        );
        assert!(!should_refresh_periodic_presence(
            Duration::from_secs(0),
            false
        ));
        assert!(!should_refresh_periodic_presence(
            Duration::from_secs(119),
            false
        ));
        assert!(should_refresh_periodic_presence(
            Duration::from_secs(120),
            false
        ));
        assert!(should_refresh_periodic_presence(
            Duration::from_secs(300),
            false
        ));
        // Backwards NTP clock jump must trigger immediate refresh
        assert!(should_refresh_periodic_presence(
            Duration::from_secs(3),
            true
        ));

        let now = 1_765_150_000_000i64;
        assert!(ridisc_network::node::is_presence_timestamp_fresh(
            now - interval_ms,
            now
        ));
    }
}
