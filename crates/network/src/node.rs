// Asynchronous Tokio P2P Swarm Event Loop, Adaptive Exponential-Backoff Reconnect,
// Diagnostics Aggregation, and Cloneable NodeHandle.

use crate::behaviour::{
    build_behaviour, build_relay_server_config, is_valid_rendezvous_payload_b64,
    is_valid_rendezvous_topic, DirectRequest, DirectResponse, GossipPayload, RiDiscBehaviourEvent,
    DIRECT_PROTOCOL_NAME, GLOBAL_PRESENCE_TOPIC, IDENTIFY_PROTOCOL_NAME,
    MAX_SUBSCRIBED_RENDEZVOUS_TOPICS, RELAY_HOP_PROTOCOL_NAME,
};
use futures::StreamExt;
use libp2p::gossipsub::{self, IdentTopic};
use libp2p::kad;
use libp2p::multiaddr::Protocol;
use libp2p::swarm::behaviour::toggle::Toggle;
use libp2p::swarm::dial_opts::DialOpts;
use libp2p::swarm::{DialError, SwarmEvent};
use libp2p::{
    autonat, identify, identity, mdns, ping, relay, request_response, upnp, Multiaddr, PeerId,
    Swarm, SwarmBuilder,
};
use ridisc_core::identity::{verify_signed_presence, IdentityKeypair};
use ridisc_core::now_ms;
use ridisc_core::protocol::{
    ConnectionType, DiagnosticsSnapshot, LocalProfile, NatStatus, PeerConnectionDiagnostic,
    PeerPresence, PeerTransport, RelayConfig, SignablePresencePayload, SignedEvent,
};
use ridisc_core::security::{
    is_valid_avatar_url, is_valid_color, is_valid_dm_channel_id, sanitize_channel_name,
    sanitize_display_name, sanitize_relay_config, validate_packet_size, validate_rtc_signal_json,
    PeerRateLimiter, MAX_DIRECT_PACKET_BYTES, MAX_GOSSIP_PACKET_BYTES,
};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::str::FromStr;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot};

/// Public decentralized libp2p Amino DHT bootstrap nodes (global community infrastructure, zero RiDisc server).
/// Uses dual-stack `/dns/` so IPv6-capable ISPs (e.g. CGNAT fiber with global IPv6) connect natively over IPv6 or IPv4.
pub const DEFAULT_BOOTSTRAP_ADDRS: &[&str] = &[
    "/dns/chic-1.bootstrap.ipni.io/udp/4001/quic-v1/p2p/QmQCU2EcMqAqQPR2i9bChDtGNJchTbq5TbXJJ16u19uLTa",
    "/dns/chic-1.bootstrap.ipni.io/tcp/4001/p2p/QmQCU2EcMqAqQPR2i9bChDtGNJchTbq5TbXJJ16u19uLTa",
    "/dns/chic-1-b.bootstrap.ipni.io/udp/4011/quic-v1/p2p/QmNnooDu7bfjPFoTZYxMNLWUQJyrVwtbZg5gBMjTezGAJN",
    "/dns/chic-1-b.bootstrap.ipni.io/tcp/4011/p2p/QmNnooDu7bfjPFoTZYxMNLWUQJyrVwtbZg5gBMjTezGAJN",
    "/dns/lith-1.bootstrap.ipni.io/udp/4001/quic-v1/p2p/QmbLHAnMoJPWSCR5Zhtx6BHJX9KiKNN6tpvbUcqanj75Nb",
    "/dns/lith-1.bootstrap.ipni.io/tcp/4001/p2p/QmbLHAnMoJPWSCR5Zhtx6BHJX9KiKNN6tpvbUcqanj75Nb",
    "/dns/sing-1.bootstrap.ipni.io/udp/4001/quic-v1/p2p/QmcZf59bWwK5XFi76CZX8cbJ4BhTzzA3gU1ZjYZcYW3dwt",
    "/dns/sing-1.bootstrap.ipni.io/tcp/4001/p2p/QmcZf59bWwK5XFi76CZX8cbJ4BhTzzA3gU1ZjYZcYW3dwt",
];

pub const MAX_PRESENCE_DRIFT_MS: i64 = 5 * 60 * 1000;
const MAX_MDNS_PEERS: usize = 512;

pub fn is_presence_timestamp_fresh(payload_ts: i64, now: i64) -> bool {
    payload_ts > 0 && payload_ts.saturating_sub(now).abs() <= MAX_PRESENCE_DRIFT_MS
}

fn room_dht_key(topic: &str) -> kad::RecordKey {
    let mut h = Sha256::new();
    h.update(b"ridisc:dht-room:v1:");
    h.update(topic.as_bytes());
    kad::RecordKey::new(&h.finalize())
}

// ---------------------------------------------------------------------------
// Configuration & Public Events
// ---------------------------------------------------------------------------
#[derive(Debug, Clone)]
pub struct NodeConfig {
    pub listen_addrs: Vec<String>,
    pub bootstrap_addrs: Vec<String>,
    pub initial_topics: Vec<String>,
    pub enable_mdns: bool,
    pub relay_config: RelayConfig,
}

impl Default for NodeConfig {
    fn default() -> Self {
        Self {
            listen_addrs: vec![
                "/ip4/0.0.0.0/udp/0/quic-v1".to_string(),
                "/ip4/0.0.0.0/tcp/0".to_string(),
                "/ip6/::/udp/0/quic-v1".to_string(),
                "/ip6/::/tcp/0".to_string(),
            ],
            bootstrap_addrs: DEFAULT_BOOTSTRAP_ADDRS
                .iter()
                .map(|s| (*s).to_string())
                .collect(),
            initial_topics: Vec::new(),
            enable_mdns: true,
            relay_config: RelayConfig::default(),
        }
    }
}

#[derive(Debug, Clone)]
pub enum NetworkEvent {
    Listening {
        addr: String,
    },
    PeerConnected {
        peer_id: String,
        addrs: Vec<String>,
        direct: bool,
        transport: PeerTransport,
    },
    PeerDisconnected {
        peer_id: String,
        last_seen: i64,
    },
    PresenceReceived {
        presence: PeerPresence,
    },
    SignedEventReceived {
        from_peer_id: String,
        topic: Option<String>,
        event: SignedEvent<serde_json::Value>,
    },
    RtcSignalReceived {
        from_peer_id: String,
        community_id: Option<String>,
        data: serde_json::Value,
        ts: i64,
    },
    RendezvousPacketReceived {
        from_peer_id: String,
        topic: String,
        payload_b64: String,
    },
    TypingReceived {
        peer_id: String,
        name: String,
        channel_id: String,
        community_id: Option<String>,
        to_peer_id: Option<String>,
        typing: bool,
        ts: i64,
    },
    FriendRequestReceived {
        from_peer_id: String,
        profile: LocalProfile,
        addrs: Vec<String>,
    },
    FriendResponseReceived {
        from_peer_id: String,
        accept: bool,
        profile: LocalProfile,
    },
    SyncRequested {
        from_peer_id: String,
        community_id: Option<String>,
        since_ts: i64,
        room_proof: Option<String>,
    },
    NetworkStatusChanged {
        connected_peers: u32,
        nat_status: NatStatus,
        listen_addrs: Vec<String>,
    },
    Error {
        message: String,
    },
}

enum NodeCommand {
    Dial {
        multiaddr: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    Subscribe {
        topic: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    PublishGossip {
        topic: String,
        payload: GossipPayload,
        reply: oneshot::Sender<Result<(), String>>,
    },
    SendDirect {
        peer_id: String,
        request: DirectRequest,
        reply: oneshot::Sender<Result<(), String>>,
    },
    BroadcastPresence {
        payload: SignablePresencePayload,
        signature_hex: String,
    },
    AnnounceRoomPresence {
        topic: String,
        payload: SignablePresencePayload,
        signature_hex: String,
    },
    ClearRoomPresence,
    JoinRoomRendezvous {
        topic: String,
    },
    ProbeRoomTopic {
        topic: String,
    },
    UnsubscribeTopic {
        topic: String,
    },
    SubscribeRendezvous {
        topic: String,
    },
    UnsubscribeRendezvous {
        topic: String,
    },
    PublishRendezvous {
        topic: String,
        payload_b64: String,
        reply: oneshot::Sender<Result<u32, String>>,
    },
    SetRelayOptIn {
        config: RelayConfig,
        reply: oneshot::Sender<RelayConfig>,
    },
    RegisterKnownPeer {
        peer_id: String,
        addrs: Vec<String>,
    },
    TriggerReconnect,
    GetListenAddrs {
        reply: oneshot::Sender<Vec<String>>,
    },
    GetPeers {
        reply: oneshot::Sender<Vec<PeerPresence>>,
    },
    GetDiagnostics {
        process_ram_mb: Option<f64>,
        process_cpu_pct: Option<f32>,
        reply: oneshot::Sender<DiagnosticsSnapshot>,
    },
    Shutdown,
}

#[derive(Clone)]
pub struct NodeHandle {
    local_peer_id: String,
    cmd_tx: mpsc::Sender<NodeCommand>,
}

impl NodeHandle {
    pub fn local_peer_id(&self) -> &str {
        &self.local_peer_id
    }

    pub async fn dial(&self, multiaddr: String) -> Result<(), String> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(NodeCommand::Dial {
                multiaddr,
                reply: tx,
            })
            .await
            .map_err(|_| "P2P node channel closed".to_string())?;
        rx.await.map_err(|_| "P2P node dropped reply".to_string())?
    }

    pub async fn subscribe_topic(&self, topic: String) -> Result<(), String> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(NodeCommand::Subscribe { topic, reply: tx })
            .await
            .map_err(|_| "P2P node channel closed".to_string())?;
        rx.await.map_err(|_| "P2P node dropped reply".to_string())?
    }

    pub async fn publish_gossip(&self, topic: String, payload: GossipPayload) -> Result<(), String> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(NodeCommand::PublishGossip {
                topic,
                payload,
                reply: tx,
            })
            .await
            .map_err(|_| "P2P node channel closed".to_string())?;
        rx.await.map_err(|_| "P2P node dropped reply".to_string())?
    }

    pub async fn send_direct(&self, peer_id: String, request: DirectRequest) -> Result<(), String> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(NodeCommand::SendDirect {
                peer_id,
                request,
                reply: tx,
            })
            .await
            .map_err(|_| "P2P node channel closed".to_string())?;
        rx.await.map_err(|_| "P2P node dropped reply".to_string())?
    }

    pub async fn broadcast_presence(
        &self,
        payload: SignablePresencePayload,
        signature_hex: String,
    ) -> Result<(), String> {
        self.cmd_tx
            .send(NodeCommand::BroadcastPresence {
                payload,
                signature_hex,
            })
            .await
            .map_err(|_| "P2P node channel closed".to_string())
    }

    pub async fn announce_room_presence(
        &self,
        topic: String,
        payload: SignablePresencePayload,
        signature_hex: String,
    ) -> Result<(), String> {
        self.cmd_tx
            .send(NodeCommand::AnnounceRoomPresence {
                topic,
                payload,
                signature_hex,
            })
            .await
            .map_err(|_| "P2P node channel closed".to_string())
    }

    pub async fn clear_room_presence(&self) {
        let _ = self.cmd_tx.send(NodeCommand::ClearRoomPresence).await;
    }

    pub async fn join_room_rendezvous(&self, topic: String) {
        let _ = self
            .cmd_tx
            .send(NodeCommand::JoinRoomRendezvous { topic })
            .await;
    }

    pub async fn probe_room_topic(&self, topic: String) {
        let _ = self
            .cmd_tx
            .send(NodeCommand::ProbeRoomTopic { topic })
            .await;
    }

    pub async fn unsubscribe_topic(&self, topic: String) {
        let _ = self
            .cmd_tx
            .send(NodeCommand::UnsubscribeTopic { topic })
            .await;
    }

    pub async fn subscribe_rendezvous(&self, topic: String) -> Result<(), String> {
        if !is_valid_rendezvous_topic(&topic) {
            return Err("Invalid rendezvous topic".to_string());
        }
        self.cmd_tx
            .send(NodeCommand::SubscribeRendezvous { topic })
            .await
            .map_err(|_| "P2P node channel closed".to_string())
    }

    pub async fn unsubscribe_rendezvous(&self, topic: String) -> Result<(), String> {
        if !is_valid_rendezvous_topic(&topic) {
            return Err("Invalid rendezvous topic".to_string());
        }
        self.cmd_tx
            .send(NodeCommand::UnsubscribeRendezvous { topic })
            .await
            .map_err(|_| "P2P node channel closed".to_string())
    }

    pub async fn publish_rendezvous(
        &self,
        topic: String,
        payload_b64: String,
    ) -> Result<u32, String> {
        if !is_valid_rendezvous_topic(&topic) {
            return Err("Invalid rendezvous topic".to_string());
        }
        if !is_valid_rendezvous_payload_b64(&payload_b64) {
            return Err("Invalid rendezvous payload".to_string());
        }
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(NodeCommand::PublishRendezvous {
                topic,
                payload_b64,
                reply: tx,
            })
            .await
            .map_err(|_| "P2P node channel closed".to_string())?;
        rx.await.map_err(|_| "P2P node dropped reply".to_string())?
    }

    pub async fn set_relay_opt_in(&self, config: RelayConfig) -> Result<RelayConfig, String> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(NodeCommand::SetRelayOptIn { config, reply: tx })
            .await
            .map_err(|_| "P2P node channel closed".to_string())?;
        rx.await.map_err(|_| "P2P node dropped reply".to_string())
    }

    pub async fn register_known_peer(&self, peer_id: String, addrs: Vec<String>) {
        let _ = self
            .cmd_tx
            .send(NodeCommand::RegisterKnownPeer { peer_id, addrs })
            .await;
    }

    pub async fn trigger_reconnect(&self) {
        let _ = self.cmd_tx.send(NodeCommand::TriggerReconnect).await;
    }

    pub async fn listen_addrs(&self) -> Vec<String> {
        let (tx, rx) = oneshot::channel();
        if self
            .cmd_tx
            .send(NodeCommand::GetListenAddrs { reply: tx })
            .await
            .is_err()
        {
            return Vec::new();
        }
        rx.await.unwrap_or_default()
    }

    pub async fn get_peers(&self) -> Vec<PeerPresence> {
        let (tx, rx) = oneshot::channel();
        if self
            .cmd_tx
            .send(NodeCommand::GetPeers { reply: tx })
            .await
            .is_err()
        {
            return Vec::new();
        }
        rx.await.unwrap_or_default()
    }

    pub async fn get_diagnostics(
        &self,
        process_ram_mb: Option<f64>,
        process_cpu_pct: Option<f32>,
    ) -> Result<DiagnosticsSnapshot, String> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(NodeCommand::GetDiagnostics {
                process_ram_mb,
                process_cpu_pct,
                reply: tx,
            })
            .await
            .map_err(|_| "P2P node channel closed".to_string())?;
        rx.await.map_err(|_| "P2P node dropped reply".to_string())
    }

    pub async fn shutdown(&self) {
        let _ = self.cmd_tx.send(NodeCommand::Shutdown).await;
    }
}

// ---------------------------------------------------------------------------
// Internal Peer State Tracking
// ---------------------------------------------------------------------------
#[derive(Debug, Clone)]
struct ConnectedPeerMeta {
    transport: PeerTransport,
    direct: bool,
    rtt_ms: Option<u32>,
    addrs: HashSet<String>,
}

#[derive(Debug, Clone)]
struct ReconnectEntry {
    addrs: Vec<Multiaddr>,
    attempts: u32,
    next_retry: Instant,
    last_rtt_ms: Option<u32>,
}

impl ReconnectEntry {
    fn remember_addr(&mut self, peer: PeerId, addr: Multiaddr) {
        if let Ok(addr) = addr.with_p2p(peer) {
            if self.addrs.len() < MAX_ADDRS_PER_PEER && !self.addrs.contains(&addr) {
                // Prioritize direct QUIC/LAN addresses ahead of relayed circuits (zero String allocations)
                let mut is_relayed = false;
                let mut is_quic = false;
                for proto in addr.iter() {
                    match proto {
                        Protocol::P2pCircuit => is_relayed = true,
                        Protocol::Quic | Protocol::QuicV1 => is_quic = true,
                        _ => {}
                    }
                }
                if !is_relayed && is_quic {
                    self.addrs.insert(0, addr);
                } else if !is_relayed {
                    let pos = self
                        .addrs
                        .iter()
                        .position(is_circuit_multiaddr)
                        .unwrap_or(self.addrs.len());
                    self.addrs.insert(pos, addr);
                } else {
                    self.addrs.push(addr);
                }
            }
        }
    }

    fn reconnect(
        &mut self,
        swarm: &mut Swarm<crate::behaviour::RiDiscBehaviour>,
        peer: PeerId,
        now: Instant,
    ) {
        if self.addrs.is_empty() {
            return;
        }
        let opts = DialOpts::peer_id(peer).addresses(self.addrs.clone()).build();
        if !matches!(swarm.dial(opts), Err(DialError::DialPeerConditionFalse(_))) {
            self.attempts += 1;
            self.next_retry = now + backoff_duration(self.attempts);
        }
    }
}

fn reconnect_entry<'a>(
    known: &'a mut HashMap<PeerId, ReconnectEntry>,
    connected: &HashMap<PeerId, ConnectedPeerMeta>,
    peer: PeerId,
) -> Option<&'a mut ReconnectEntry> {
    if known.len() >= MAX_KNOWN_PEERS && !known.contains_key(&peer) {
        let victim = known
            .iter()
            .filter(|(pid, _)| !connected.contains_key(*pid))
            .max_by_key(|(_, entry)| entry.attempts)
            .map(|(pid, _)| *pid)?;
        known.remove(&victim);
    }
    Some(known.entry(peer).or_insert_with(|| ReconnectEntry {
        addrs: Vec::new(),
        attempts: 0,
        next_retry: Instant::now(),
        last_rtt_ms: None,
    }))
}

pub struct P2PNode;

impl P2PNode {
    pub fn keypair_to_libp2p(kp: &IdentityKeypair) -> anyhow::Result<identity::Keypair> {
        let mut seed = kp.seed_bytes();
        let secret = identity::ed25519::SecretKey::try_from_bytes(&mut seed)
            .map_err(|e| anyhow::anyhow!("Invalid Ed25519 secret key: {e}"))?;
        let ed_kp = identity::ed25519::Keypair::from(secret);
        Ok(identity::Keypair::from(ed_kp))
    }

    pub fn spawn(
        identity_kp: &IdentityKeypair,
        config: NodeConfig,
    ) -> anyhow::Result<(NodeHandle, mpsc::Receiver<NetworkEvent>)> {
        let libp2p_kp = Self::keypair_to_libp2p(identity_kp)?;
        let local_peer_id = PeerId::from(libp2p_kp.public());
        debug_assert_eq!(local_peer_id.to_string(), identity_kp.peer_id());

        let relay_cfg = sanitize_relay_config(config.relay_config.clone());
        let enable_mdns = config.enable_mdns;
        let relay_cfg_for_build = relay_cfg.clone();

        let mut swarm = SwarmBuilder::with_existing_identity(libp2p_kp)
            .with_tokio()
            .with_tcp(
                libp2p::tcp::Config::default().nodelay(true),
                libp2p::noise::Config::new,
                libp2p::yamux::Config::default,
            )?
            .with_quic()
            .with_dns()?
            .with_relay_client(libp2p::noise::Config::new, libp2p::yamux::Config::default)?
            .with_behaviour(move |key, relay_client| {
                build_behaviour(key, relay_client, enable_mdns, &relay_cfg_for_build)
                    .map_err(|e| Box::<dyn std::error::Error + Send + Sync>::from(e.to_string()))
            })?
            .with_swarm_config(|cfg| cfg.with_idle_connection_timeout(Duration::from_secs(60)))
            .build();

        for addr_str in &config.listen_addrs {
            if let Ok(ma) = Multiaddr::from_str(addr_str) {
                if let Err(err) = swarm.listen_on(ma) {
                    tracing::warn!("Could not listen on {}: {}", addr_str, err);
                }
            }
        }

        for topic in &config.initial_topics {
            let _ = swarm
                .behaviour_mut()
                .gossipsub
                .subscribe(&IdentTopic::new(topic));
        }

        let mut bootstrap_peer_ids: HashSet<PeerId> = HashSet::new();
        let mut bootstrap_multiaddrs: Vec<Multiaddr> = Vec::new();
        for addr_str in &config.bootstrap_addrs {
            if let Ok(ma) = Multiaddr::from_str(addr_str) {
                if let Some(pid) = extract_peer_id(&ma) {
                    bootstrap_peer_ids.insert(pid);
                    swarm.behaviour_mut().kademlia.add_address(&pid, ma.clone());
                }
                bootstrap_multiaddrs.push(ma.clone());
                let _ = swarm.dial(ma);
            }
        }
        if !bootstrap_peer_ids.is_empty() {
            let _ = swarm.behaviour_mut().kademlia.bootstrap();
        }

        let (cmd_tx, cmd_rx) = mpsc::channel(256);
        let (evt_tx, evt_rx) = mpsc::channel(512);

        let handle = NodeHandle {
            local_peer_id: local_peer_id.to_string(),
            cmd_tx,
        };

        let initial_topics = config.initial_topics.clone();
        tokio::spawn(run_swarm_loop(
            swarm,
            local_peer_id,
            relay_cfg,
            initial_topics,
            bootstrap_peer_ids,
            bootstrap_multiaddrs,
            cmd_rx,
            evt_tx,
        ));

        Ok((handle, evt_rx))
    }
}

fn classify_multiaddr(addr: &Multiaddr) -> (PeerTransport, bool) {
    let mut is_relayed = false;
    let mut is_quic = false;
    let mut is_tcp = false;
    for proto in addr.iter() {
        match proto {
            Protocol::P2pCircuit => is_relayed = true,
            Protocol::Quic | Protocol::QuicV1 => is_quic = true,
            Protocol::Tcp(_) => is_tcp = true,
            _ => {}
        }
    }
    if is_relayed {
        (PeerTransport::Relayed, false)
    } else if is_quic {
        (PeerTransport::Quic, true)
    } else if is_tcp {
        (PeerTransport::Tcp, true)
    } else {
        (PeerTransport::Unknown, true)
    }
}

fn is_lan_multiaddr(addr: &Multiaddr) -> bool {
    for proto in addr.iter() {
        if let Protocol::Ip4(ip) = proto {
            return ip.is_private() || ip.is_loopback() || ip.is_link_local();
        }
        if let Protocol::Ip6(ip) = proto {
            let seg0 = ip.segments()[0];
            let is_link_local = (seg0 & 0xffc0) == 0xfe80;
            let is_ula = (seg0 & 0xfe00) == 0xfc00;
            return ip.is_loopback() || is_link_local || is_ula;
        }
    }
    false
}

fn is_circuit_multiaddr(addr: &Multiaddr) -> bool {
    addr.iter().any(|proto| matches!(proto, Protocol::P2pCircuit))
}

fn extract_peer_id(addr: &Multiaddr) -> Option<PeerId> {
    match addr.iter().last() {
        Some(Protocol::P2p(pid)) => Some(pid),
        _ => None,
    }
}

fn backoff_duration(attempts: u32) -> Duration {
    let exp = attempts.min(6);
    Duration::from_secs(1u64 << exp) // 1s, 2s, 4s, 8s, 16s, 32s, 64s
}

const MAX_EXTERNAL_ADDRS: usize = 64;
const MAX_DHT_PEERS_TRACKED: usize = 512;
const MAX_KNOWN_PEERS: usize = 256;
const MAX_ADDRS_PER_PEER: usize = 16;
const MAX_RECONNECT_ATTEMPTS: u32 = 12;
const MAX_PEER_PRESENCES: usize = 256;

fn insert_bounded_presence(
    peer_presences: &mut HashMap<String, PeerPresence>,
    presence: PeerPresence,
) {
    if !peer_presences.contains_key(&presence.peer_id)
        && peer_presences.len() >= MAX_PEER_PRESENCES
    {
        // Evict oldest offline peer first, otherwise oldest entry overall
        let victim = peer_presences
            .iter()
            .filter(|(_, p)| !p.online)
            .min_by_key(|(_, p)| p.last_seen)
            .or_else(|| peer_presences.iter().min_by_key(|(_, p)| p.last_seen))
            .map(|(k, _)| k.clone());
        if let Some(key) = victim {
            peer_presences.remove(&key);
        }
    }
    peer_presences.insert(presence.peer_id.clone(), presence);
}

fn accept_presence_update(
    prev: Option<&PeerPresence>,
    incoming: &PeerPresence,
    incoming_ts: i64,
) -> bool {
    let Some(prev) = prev else {
        return true;
    };
    // If peer previously went offline and now returned with a newer wall-clock timestamp,
    // accept even a restarted lower state_seq (prevents post-restart presence deadlock).
    if !prev.online && incoming_ts > prev.last_seen + 1_000 {
        return true;
    }
    if incoming.state_seq < prev.state_seq {
        return false;
    }
    if incoming.state_seq == prev.state_seq
        && prev.community_id.is_some()
        && incoming.community_id.is_none()
    {
        return false;
    }
    true
}

fn non_bootstrap_count(
    connected_peers: &HashMap<PeerId, ConnectedPeerMeta>,
    bootstrap_peer_ids: &HashSet<PeerId>,
) -> u32 {
    connected_peers
        .keys()
        .filter(|p| !bootstrap_peer_ids.contains(p))
        .count() as u32
}

fn insert_bounded_addr(set: &mut HashSet<String>, addr: String) {
    if set.contains(&addr) {
        return;
    }
    if set.len() >= MAX_EXTERNAL_ADDRS {
        if let Some(victim) = set.iter().next().cloned() {
            set.remove(&victim);
        }
    }
    set.insert(addr);
}

const MAX_TRACKED_ROOM_TOPICS: usize = 64;
const MAX_PEERS_PER_ROOM_TOPIC: usize = 256;
const MAX_TRACKED_TOPIC_LEN: usize = 128;
const MAX_PROVIDER_DIALS_PER_TICK: usize = 6;
const MAX_PROVIDER_BACKOFF_ENTRIES: usize = 256;

fn seed_initial_subscribed_topics(initial_topics: &[String]) -> HashSet<String> {
    let mut set = HashSet::new();
    set.insert(GLOBAL_PRESENCE_TOPIC.to_string());
    for topic in initial_topics {
        if set.len() >= MAX_TRACKED_ROOM_TOPICS {
            break;
        }
        if !topic.is_empty() && topic.len() <= MAX_TRACKED_TOPIC_LEN {
            set.insert(topic.clone());
        }
    }
    set
}

fn should_redial_bootstraps(
    connected_peers: &HashMap<PeerId, ConnectedPeerMeta>,
    bootstrap_peer_ids: &HashSet<PeerId>,
    bootstrap_multiaddrs: &[Multiaddr],
) -> bool {
    if bootstrap_multiaddrs.is_empty() {
        return false;
    }
    if bootstrap_peer_ids.is_empty() {
        return connected_peers.is_empty();
    }
    !connected_peers
        .keys()
        .any(|pid| bootstrap_peer_ids.contains(pid))
}

#[derive(Default)]
struct ProviderDialTracker {
    entries: HashMap<PeerId, (u32, Instant)>,
}

impl ProviderDialTracker {
    fn backoff_for(attempts: u32) -> Duration {
        let exp = attempts.saturating_sub(1).min(5);
        Duration::from_secs(5u64 << exp) // 5s, 10s, 20s, 40s, 80s, 160s
    }

    fn should_dial(&self, peer_id: &PeerId, now: Instant) -> bool {
        match self.entries.get(peer_id) {
            Some((_, next_allowed)) => now >= *next_allowed,
            None => true,
        }
    }

    fn record_dial(&mut self, peer_id: PeerId, now: Instant) {
        if !self.entries.contains_key(&peer_id) && self.entries.len() >= MAX_PROVIDER_BACKOFF_ENTRIES
        {
            if let Some(victim) = self
                .entries
                .iter()
                .min_by_key(|(_, (_, next_at))| *next_at)
                .map(|(k, _)| *k)
            {
                self.entries.remove(&victim);
            }
        }
        let entry = self.entries.entry(peer_id).or_insert((0, now));
        entry.0 = entry.0.saturating_add(1);
        entry.1 = now + Self::backoff_for(entry.0);
    }

    fn reset(&mut self, peer_id: &PeerId) {
        self.entries.remove(peer_id);
    }

    fn clear(&mut self) {
        self.entries.clear();
    }
}

/// BUG-RS-15: Only record remote Gossipsub topic subscriptions for topics this node is
/// locally subscribed to, bounded by hard topic/peer caps to prevent OOM DoS from topic floods.
fn record_room_topic_subscriber(
    room_topic_peers: &mut HashMap<String, HashSet<PeerId>>,
    local_subscribed_topics: &HashSet<String>,
    topic: &str,
    peer_id: PeerId,
) -> bool {
    if topic.len() > MAX_TRACKED_TOPIC_LEN || !local_subscribed_topics.contains(topic) {
        return false;
    }
    if let Some(subs) = room_topic_peers.get_mut(topic) {
        if subs.len() >= MAX_PEERS_PER_ROOM_TOPIC && !subs.contains(&peer_id) {
            return false;
        }
        return subs.insert(peer_id);
    }
    if room_topic_peers.len() >= MAX_TRACKED_ROOM_TOPICS {
        return false;
    }
    let mut set = HashSet::new();
    set.insert(peer_id);
    room_topic_peers.insert(topic.to_string(), set);
    true
}

#[allow(clippy::too_many_arguments)]
async fn run_swarm_loop(
    mut swarm: Swarm<crate::behaviour::RiDiscBehaviour>,
    local_peer_id: PeerId,
    mut relay_cfg: RelayConfig,
    initial_topics: Vec<String>,
    bootstrap_peer_ids: HashSet<PeerId>,
    bootstrap_multiaddrs: Vec<Multiaddr>,
    mut cmd_rx: mpsc::Receiver<NodeCommand>,
    evt_tx: mpsc::Sender<NetworkEvent>,
) {
    let started_at = Instant::now();
    let local_peer_id_str = local_peer_id.to_string();
    let mut listen_addrs: Vec<String> = Vec::new();
    let mut external_addrs: HashSet<String> = HashSet::new();
    let mut nat_status = NatStatus::Unknown;
    let mut connected_peers: HashMap<PeerId, ConnectedPeerMeta> = HashMap::new();
    let mut peer_presences: HashMap<String, PeerPresence> = HashMap::new();
    let mut known_peers: HashMap<PeerId, ReconnectEntry> = HashMap::new();
    let mut dht_peers: HashSet<PeerId> = HashSet::new();
    let mut mdns_peers: HashSet<PeerId> = HashSet::new();
    let mut ridisc_peers: HashSet<PeerId> = HashSet::new();
    let mut room_topic_peers: HashMap<String, HashSet<PeerId>> = HashMap::new();
    let mut local_subscribed_topics: HashSet<String> =
        seed_initial_subscribed_topics(&initial_topics);
    let mut rendezvous_topics: HashMap<String, usize> = HashMap::new();
    let mut active_dht_topics: HashMap<String, kad::RecordKey> = HashMap::new();
    let mut reserved_relays: HashSet<PeerId> = HashSet::new();
    let mut relay_listener_to_peer: HashMap<libp2p::core::transport::ListenerId, PeerId> =
        HashMap::new();
    let mut provider_dial_tracker = ProviderDialTracker::default();
    let mut recent_errors: VecDeque<String> = VecDeque::with_capacity(40);
    let mut rate_limiter = PeerRateLimiter::new(160.0, 60.0);
    let mut rtc_rate_limiter = PeerRateLimiter::new(160.0, 60.0);
    let mut last_local_presence: Option<(SignablePresencePayload, String)> = None;
    let mut active_room_presence: Option<(String, SignablePresencePayload, String)> = None;
    let mut tick_counter: u64 = 0;

    let mut reconnect_tick = tokio::time::interval(Duration::from_secs(5));
    reconnect_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    let push_error = |errors: &mut VecDeque<String>, msg: String| {
        if errors.len() >= 30 {
            errors.pop_front();
        }
        errors.push_back(msg);
    };

    loop {
        tokio::select! {
            cmd = cmd_rx.recv() => {
                let Some(cmd) = cmd else { break };
                match cmd {
                    NodeCommand::Shutdown => break,

                    NodeCommand::Dial { multiaddr, reply } => {
                        match Multiaddr::from_str(&multiaddr) {
                            Ok(ma) => {
                                if let Some(pid) = extract_peer_id(&ma) {
                                    swarm.behaviour_mut().kademlia.add_address(&pid, ma.clone());
                                    if let Some(entry) = reconnect_entry(&mut known_peers, &connected_peers, pid) {
                                        entry.remember_addr(pid, ma.clone());
                                    }
                                }
                                let res = swarm.dial(ma).map_err(|e| format!("Dial error: {e}"));
                                let _ = reply.send(res);
                            }
                            Err(e) => {
                                let _ = reply.send(Err(format!("Invalid multiaddr: {e}")));
                            }
                        }
                    }

                    NodeCommand::Subscribe { topic, reply } => {
                        let res = swarm
                            .behaviour_mut()
                            .gossipsub
                            .subscribe(&IdentTopic::new(&topic))
                            .map(|_| ())
                            .map_err(|e| format!("Subscribe error: {e}"));
                        if res.is_ok() && local_subscribed_topics.len() < MAX_TRACKED_ROOM_TOPICS {
                            local_subscribed_topics.insert(topic);
                        }
                        let _ = reply.send(res);
                    }

                    NodeCommand::PublishGossip { topic, payload, reply } => {
                        match serde_json::to_vec(&payload) {
                            Ok(bytes) => {
                                if let Err(e) = validate_packet_size(&bytes, MAX_GOSSIP_PACKET_BYTES) {
                                    let _ = reply.send(Err(e.to_string()));
                                } else {
                                    let res = swarm
                                        .behaviour_mut()
                                        .gossipsub
                                        .publish(IdentTopic::new(&topic), bytes)
                                        .map(|_| ())
                                        .or_else(|e| {
                                            // InsufficientPeers is normal when alone in a room
                                            if matches!(e, gossipsub::PublishError::InsufficientPeers) {
                                                Ok(())
                                            } else {
                                                Err(format!("Gossip publish error: {e}"))
                                            }
                                        });
                                    let _ = reply.send(res);
                                }
                            }
                            Err(e) => {
                                let _ = reply.send(Err(e.to_string()));
                            }
                        }
                    }

                    NodeCommand::SendDirect { peer_id, request, reply } => {
                        // Validate PeerId and active connection BEFORE serializing JSON to avoid wasted CPU
                        let pid = match PeerId::from_str(&peer_id) {
                            Ok(pid) => pid,
                            Err(e) => {
                                let _ = reply.send(Err(format!("Invalid PeerId: {e}")));
                                continue;
                            }
                        };
                        if !connected_peers.contains_key(&pid) {
                            let _ = reply.send(Err("Peer not currently connected".to_string()));
                            continue;
                        }
                        // Zero-allocation packet size guard (avoids allocating up to 2 MiB Vec before codec serializes)
                        struct BoundedByteCounter {
                            count: usize,
                            limit: usize,
                        }
                        impl std::io::Write for BoundedByteCounter {
                            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                                self.count = self.count.saturating_add(buf.len());
                                if self.count > self.limit {
                                    return Err(std::io::Error::new(
                                        std::io::ErrorKind::WriteZero,
                                        "packet exceeds maximum allowed size",
                                    ));
                                }
                                Ok(buf.len())
                            }
                            fn flush(&mut self) -> std::io::Result<()> {
                                Ok(())
                            }
                        }
                        let mut counter = BoundedByteCounter {
                            count: 0,
                            limit: MAX_DIRECT_PACKET_BYTES,
                        };
                        if let Err(e) = serde_json::to_writer(&mut counter, &request) {
                            let msg = if counter.count > MAX_DIRECT_PACKET_BYTES {
                                format!(
                                    "Packet size {} exceeds maximum {} bytes",
                                    counter.count, MAX_DIRECT_PACKET_BYTES
                                )
                            } else {
                                e.to_string()
                            };
                            let _ = reply.send(Err(msg));
                            continue;
                        }
                        swarm.behaviour_mut().direct.send_request(&pid, request);
                        let _ = reply.send(Ok(()));
                    }

                    NodeCommand::BroadcastPresence { payload, signature_hex } => {
                        last_local_presence = Some((payload.clone(), signature_hex.clone()));
                        let gossip_msg = GossipPayload::Presence {
                            payload: payload.clone(),
                            signature_hex: signature_hex.clone(),
                        };
                        if let Ok(bytes) = serde_json::to_vec(&gossip_msg) {
                            let _ = swarm
                                .behaviour_mut()
                                .gossipsub
                                .publish(IdentTopic::new(GLOBAL_PRESENCE_TOPIC), bytes);
                        }
                        // Also push directly to connected non-bootstrap RiDisc peers without intermediate Vec alloc
                        for pid in connected_peers.keys() {
                            if !bootstrap_peer_ids.contains(pid) {
                                swarm.behaviour_mut().direct.send_request(
                                    pid,
                                    DirectRequest::PresencePush {
                                        payload: payload.clone(),
                                        signature_hex: signature_hex.clone(),
                                    },
                                );
                            }
                        }
                    }

                    NodeCommand::AnnounceRoomPresence { topic, payload, signature_hex } => {
                        let _ = swarm
                            .behaviour_mut()
                            .gossipsub
                            .subscribe(&IdentTopic::new(&topic));
                        if local_subscribed_topics.len() < MAX_TRACKED_ROOM_TOPICS {
                            local_subscribed_topics.insert(topic.clone());
                        }
                        active_room_presence = Some((topic.clone(), payload.clone(), signature_hex.clone()));
                        if !active_dht_topics.contains_key(&topic) {
                            let key = room_dht_key(&topic);
                            let _ = swarm.behaviour_mut().kademlia.start_providing(key.clone());
                            swarm.behaviour_mut().kademlia.get_providers(key.clone());
                            active_dht_topics.insert(topic.clone(), key);
                        }
                        let gossip_msg = GossipPayload::Presence {
                            payload: payload.clone(),
                            signature_hex: signature_hex.clone(),
                        };
                        if let Ok(bytes) = serde_json::to_vec(&gossip_msg) {
                            let _ = swarm
                                .behaviour_mut()
                                .gossipsub
                                .publish(IdentTopic::new(&topic), bytes);
                        }
                        // Also push directly to peers already subscribed to this room topic
                        if let Some(subs) = room_topic_peers.get(&topic) {
                            for pid in subs.iter().copied() {
                                if connected_peers.contains_key(&pid) {
                                    swarm.behaviour_mut().direct.send_request(
                                        &pid,
                                        DirectRequest::PresencePush {
                                            payload: payload.clone(),
                                            signature_hex: signature_hex.clone(),
                                        },
                                    );
                                }
                            }
                        }
                    }

                    NodeCommand::ClearRoomPresence => {
                        active_room_presence = None;
                    }

                    NodeCommand::JoinRoomRendezvous { topic } => {
                        let _ = swarm
                            .behaviour_mut()
                            .gossipsub
                            .subscribe(&IdentTopic::new(&topic));
                        if local_subscribed_topics.len() < MAX_TRACKED_ROOM_TOPICS {
                            local_subscribed_topics.insert(topic.clone());
                        }
                        let key = active_dht_topics
                            .entry(topic)
                            .or_insert_with_key(|t| room_dht_key(t))
                            .clone();
                        let _ = swarm.behaviour_mut().kademlia.start_providing(key.clone());
                        swarm.behaviour_mut().kademlia.get_providers(key);
                    }

                    NodeCommand::ProbeRoomTopic { topic } => {
                        let ident = IdentTopic::new(topic.clone());
                        let _ = swarm.behaviour_mut().gossipsub.subscribe(&ident);
                        if local_subscribed_topics.len() < MAX_TRACKED_ROOM_TOPICS {
                            local_subscribed_topics.insert(topic.clone());
                        }
                        let key = room_dht_key(&topic);
                        swarm.behaviour_mut().kademlia.get_providers(key);
                    }

                    NodeCommand::UnsubscribeTopic { topic } => {
                        let ident = IdentTopic::new(topic.clone());
                        let _ = swarm.behaviour_mut().gossipsub.unsubscribe(&ident);
                        local_subscribed_topics.remove(&topic);
                        if let Some(key) = active_dht_topics.remove(&topic) {
                            swarm.behaviour_mut().kademlia.stop_providing(&key);
                        }
                        if active_room_presence.as_ref().is_some_and(|(active, ..)| active == &topic) {
                            active_room_presence = None;
                        }
                        room_topic_peers.remove(&topic);
                    }

                    NodeCommand::SubscribeRendezvous { topic } => {
                        if !is_valid_rendezvous_topic(&topic) {
                            continue;
                        }
                        if let Some(count) = rendezvous_topics.get_mut(&topic) {
                            *count = count.saturating_add(1);
                        } else if rendezvous_topics.len() < MAX_SUBSCRIBED_RENDEZVOUS_TOPICS {
                            rendezvous_topics.insert(topic.clone(), 1);
                            if local_subscribed_topics.len() < MAX_TRACKED_ROOM_TOPICS {
                                local_subscribed_topics.insert(topic.clone());
                            }
                            let _ = swarm
                                .behaviour_mut()
                                .gossipsub
                                .subscribe(&IdentTopic::new(&topic));
                        }
                    }

                    NodeCommand::UnsubscribeRendezvous { topic } => {
                        let mut should_unsub = false;
                        if let Some(count) = rendezvous_topics.get_mut(&topic) {
                            if *count <= 1 {
                                should_unsub = true;
                            } else {
                                *count -= 1;
                            }
                        }
                        if should_unsub {
                            rendezvous_topics.remove(&topic);
                            local_subscribed_topics.remove(&topic);
                            room_topic_peers.remove(&topic);
                            let _ = swarm
                                .behaviour_mut()
                                .gossipsub
                                .unsubscribe(&IdentTopic::new(&topic));
                        }
                    }

                    NodeCommand::PublishRendezvous { topic, payload_b64, reply } => {
                        if !is_valid_rendezvous_topic(&topic) || !is_valid_rendezvous_payload_b64(&payload_b64) {
                            let _ = reply.send(Err("Invalid rendezvous packet".to_string()));
                            continue;
                        }
                        // 1. Instant direct push to connected non-bootstrap peers (mDNS LAN peers first, cap 64)
                        let mut targets: Vec<PeerId> = Vec::new();
                        for pid in mdns_peers.iter() {
                            if targets.len() >= 64 {
                                break;
                            }
                            if connected_peers.contains_key(pid) && !bootstrap_peer_ids.contains(pid) {
                                targets.push(*pid);
                            }
                        }
                        for pid in connected_peers.keys() {
                            if targets.len() >= 64 {
                                break;
                            }
                            if !bootstrap_peer_ids.contains(pid) && !mdns_peers.contains(pid) {
                                targets.push(*pid);
                            }
                        }
                        let mut sent: u32 = 0;
                        for pid in targets {
                            swarm.behaviour_mut().direct.send_request(
                                &pid,
                                DirectRequest::RendezvousPacket {
                                    topic: topic.clone(),
                                    payload_b64: payload_b64.clone(),
                                },
                            );
                            sent = sent.saturating_add(1);
                        }
                        // 2. Also broadcast via Gossipsub for multi-hop LAN/mesh peers
                        let gossip_msg = GossipPayload::RendezvousPacket {
                            topic: topic.clone(),
                            payload_b64,
                        };
                        if let Ok(bytes) = serde_json::to_vec(&gossip_msg) {
                            if validate_packet_size(&bytes, MAX_GOSSIP_PACKET_BYTES).is_ok() {
                                let forwarded = swarm
                                    .behaviour_mut()
                                    .gossipsub
                                    .publish(IdentTopic::new(&topic), bytes);
                                // Indirect peers can be the only available route to a guest.
                                if forwarded.is_ok() {
                                    sent = sent.max(1);
                                }
                            }
                        }
                        let _ = reply.send(Ok(sent));
                    }

                    NodeCommand::SetRelayOptIn { config, reply } => {
                        relay_cfg = sanitize_relay_config(config);
                        swarm.behaviour_mut().relay_server = if relay_cfg.enabled {
                            Toggle::from(Some(relay::Behaviour::new(
                                local_peer_id,
                                build_relay_server_config(&relay_cfg),
                            )))
                        } else {
                            Toggle::from(None)
                        };
                        tracing::info!(enabled = relay_cfg.enabled, max_circuits = relay_cfg.max_circuits, "Updated voluntary relay opt-in");
                        let _ = reply.send(relay_cfg.clone());
                    }

                    NodeCommand::RegisterKnownPeer { peer_id, addrs } => {
                        if let Ok(pid) = PeerId::from_str(&peer_id) {
                            for a in addrs {
                                if let Some(ma) = a.parse::<Multiaddr>().ok().and_then(|a| a.with_p2p(pid).ok()) {
                                    swarm.behaviour_mut().kademlia.add_address(&pid, ma.clone());
                                    if let Some(entry) = reconnect_entry(&mut known_peers, &connected_peers, pid) {
                                        entry.remember_addr(pid, ma);
                                    }
                                }
                            }
                        }
                    }

                    NodeCommand::TriggerReconnect => {
                        let now = Instant::now();
                        provider_dial_tracker.clear();
                        // Dial lowest-RTT known peers first for fastest post-sleep / Wi-Fi-switch recovery
                        let mut ordered_peers: Vec<(PeerId, u32)> = known_peers
                            .iter()
                            .filter(|(pid, _)| !connected_peers.contains_key(pid))
                            .map(|(pid, entry)| (*pid, entry.last_rtt_ms.unwrap_or(u32::MAX)))
                            .collect();
                        ordered_peers.sort_by_key(|(_, rtt)| *rtt);
                        for (pid, _) in ordered_peers {
                            if let Some(entry) = known_peers.get_mut(&pid) {
                                entry.attempts = 0;
                                entry.next_retry = now;
                                entry.reconnect(&mut swarm, pid, now);
                            }
                        }
                        // Re-dial Amino DHT bootstrap nodes so nodes recovering from offline/switch rejoin global DHT
                        let connected_bootstraps = connected_peers
                            .keys()
                            .filter(|pid| bootstrap_peer_ids.contains(pid))
                            .count();
                        if connected_bootstraps < 2 {
                            for ma in &bootstrap_multiaddrs {
                                let _ = swarm.dial(ma.clone());
                            }
                        }
                        let _ = swarm.behaviour_mut().kademlia.bootstrap();
                        for key in active_dht_topics.values() {
                            let _ = swarm.behaviour_mut().kademlia.start_providing(key.clone());
                            swarm.behaviour_mut().kademlia.get_providers(key.clone());
                        }
                        let _ = evt_tx.try_send(NetworkEvent::NetworkStatusChanged {
                            connected_peers: non_bootstrap_count(&connected_peers, &bootstrap_peer_ids),
                            nat_status,
                            listen_addrs: listen_addrs.clone(),
                        });
                    }

                    NodeCommand::GetListenAddrs { reply } => {
                        let _ = reply.send(listen_addrs.clone());
                    }

                    NodeCommand::GetPeers { reply } => {
                        let list: Vec<PeerPresence> = peer_presences.values().cloned().collect();
                        let _ = reply.send(list);
                    }

                    NodeCommand::GetDiagnostics { process_ram_mb, process_cpu_pct, reply } => {
                        let non_bootstrap_peers: Vec<(&PeerId, &ConnectedPeerMeta)> = connected_peers
                            .iter()
                            .filter(|(pid, _)| !bootstrap_peer_ids.contains(pid))
                            .collect();
                        let mut peer_diags = Vec::with_capacity(non_bootstrap_peers.len());
                        let mut direct_count = 0u32;
                        let mut relayed_count = 0u32;
                        for (pid, meta) in non_bootstrap_peers {
                            let pid_str = pid.to_string();
                            if meta.direct {
                                direct_count += 1;
                            } else {
                                relayed_count += 1;
                            }
                            let name = peer_presences
                                .get(&pid_str)
                                .map(|p| p.name.clone())
                                .unwrap_or_else(|| pid_str.chars().take(12).collect());
                            peer_diags.push(PeerConnectionDiagnostic {
                                peer_id: pid_str,
                                name,
                                transport: meta.transport,
                                direct: meta.direct,
                                rtt_ms: meta.rtt_ms,
                                addrs: meta.addrs.iter().cloned().collect(),
                            });
                        }

                        let snap = DiagnosticsSnapshot {
                            platform: "desktop".to_string(),
                            local_peer_id: local_peer_id_str.clone(),
                            listen_addrs: listen_addrs.clone(),
                            external_addrs: external_addrs.iter().cloned().collect(),
                            nat_status,
                            mdns_active: swarm.behaviour().mdns.is_enabled(),
                            dht_peers_count: dht_peers.len() as u32,
                            connected_peers_count: peer_diags.len() as u32,
                            direct_connections: direct_count,
                            relayed_connections: relayed_count,
                            relay_opt_in: relay_cfg.clone(),
                            alternate_routes_available: relayed_count > 0
                                || dht_peers.len() > 0
                                || !reserved_relays.is_empty()
                                || relay_cfg.enabled,
                            process_ram_mb,
                            process_cpu_pct,
                            uptime_secs: started_at.elapsed().as_secs(),
                            peers: peer_diags,
                            recent_errors: recent_errors.iter().cloned().collect(),
                        };
                        let _ = reply.send(snap);
                    }
                }
            }

            _ = reconnect_tick.tick() => {
                tick_counter = tick_counter.wrapping_add(1);
                let now = Instant::now();
                for (pid, entry) in known_peers.iter_mut() {
                    if !connected_peers.contains_key(pid)
                        && entry.attempts < MAX_RECONNECT_ATTEMPTS
                        && now >= entry.next_retry
                    {
                        entry.reconnect(&mut swarm, *pid, now);
                    }
                }
                // Periodic room presence heartbeat (every 10s) via direct PresencePush to connected
                // room subscribers (eliminates duplicate Gossipsub publish warnings)
                if tick_counter % 2 == 0 {
                    if let Some((ref topic, ref payload, ref sig)) = active_room_presence {
                        if let Some(subs) = room_topic_peers.get(topic) {
                            for pid in subs.iter().copied() {
                                if connected_peers.contains_key(&pid)
                                    && !bootstrap_peer_ids.contains(&pid)
                                {
                                    swarm.behaviour_mut().direct.send_request(
                                        &pid,
                                        DirectRequest::PresencePush {
                                            payload: payload.clone(),
                                            signature_hex: sig.clone(),
                                        },
                                    );
                                }
                            }
                        }
                    }
                }
                // Periodic DHT provider refresh (every 15s) using cached RecordKeys (zero repeated SHA-256)
                if tick_counter % 3 == 0 && !active_dht_topics.is_empty() {
                    for key in active_dht_topics.values() {
                        swarm.behaviour_mut().kademlia.get_providers(key.clone());
                        if tick_counter % 36 == 0 {
                            let _ = swarm.behaviour_mut().kademlia.start_providing(key.clone());
                        }
                    }
                }
                // Periodically prune idle peer rate-limiter buckets (every 60s) to bound HashMap RAM
                if tick_counter % 12 == 0 {
                    let max_idle = Duration::from_secs(300);
                    rate_limiter.prune_idle(now, max_idle);
                    rtc_rate_limiter.prune_idle(now, max_idle);
                }
                // Automatic DHT recovery every 30s if app booted offline (even with LAN mDNS peers
                // already connected) and internet became available later
                if tick_counter % 6 == 0
                    && should_redial_bootstraps(
                        &connected_peers,
                        &bootstrap_peer_ids,
                        &bootstrap_multiaddrs,
                    )
                {
                    for ma in &bootstrap_multiaddrs {
                        let _ = swarm.dial(ma.clone());
                    }
                    let _ = swarm.behaviour_mut().kademlia.bootstrap();
                }
            }

            event = swarm.select_next_some() => {
                match event {
                    SwarmEvent::NewListenAddr { address, .. } => {
                        let full = format!("{}/p2p/{}", address, local_peer_id_str);
                        if !listen_addrs.contains(&full) {
                            listen_addrs.push(full.clone());
                        }
                        let _ = evt_tx.try_send(NetworkEvent::Listening { addr: full });
                    }

                    SwarmEvent::ExpiredListenAddr { address, .. } => {
                        let full = format!("{}/p2p/{}", address, local_peer_id_str);
                        let raw_str = address.to_string();
                        let prev_listen = listen_addrs.len();
                        let prev_ext = external_addrs.len();
                        listen_addrs.retain(|a| a != &full);
                        external_addrs.retain(|a| a != &raw_str && a != &full);
                        if listen_addrs.len() != prev_listen || external_addrs.len() != prev_ext {
                            let _ = evt_tx.try_send(NetworkEvent::NetworkStatusChanged {
                                connected_peers: non_bootstrap_count(&connected_peers, &bootstrap_peer_ids),
                                nat_status,
                                listen_addrs: listen_addrs.clone(),
                            });
                        }
                    }

                    SwarmEvent::ListenerClosed { listener_id, .. }
                    | SwarmEvent::ListenerError { listener_id, .. } => {
                        if let Some(relay_pid) = relay_listener_to_peer.remove(&listener_id) {
                            reserved_relays.remove(&relay_pid);
                            tracing::info!(
                                relay = %relay_pid,
                                "Released Circuit Relay v2 listening slot after listener close/error"
                            );
                        }
                    }

                    SwarmEvent::ExternalAddrConfirmed { address } => {
                        insert_bounded_addr(&mut external_addrs, address.to_string());
                    }

                    SwarmEvent::ConnectionEstablished { peer_id, endpoint, .. } => {
                        let was_already_connected = connected_peers.contains_key(&peer_id);
                        let remote_addr = endpoint.get_remote_address().clone();
                        let (transport, direct) = classify_multiaddr(&remote_addr);
                        let is_lan = is_lan_multiaddr(&remote_addr);
                        let meta = connected_peers.entry(peer_id).or_insert_with(|| ConnectedPeerMeta {
                            transport,
                            direct,
                            rtt_ms: None,
                            addrs: HashSet::new(),
                        });
                        meta.addrs.insert(remote_addr.to_string());
                        if direct {
                            meta.direct = true;
                            meta.transport = transport;
                        }

                        // Reset reconnect backoff & add to DHT/gossipsub
                        provider_dial_tracker.reset(&peer_id);
                        swarm.behaviour_mut().kademlia.add_address(&peer_id, remote_addr.clone());
                        if dht_peers.len() < MAX_DHT_PEERS_TRACKED {
                            dht_peers.insert(peer_id);
                        }
                        let is_bootstrap = bootstrap_peer_ids.contains(&peer_id);
                        if !is_bootstrap {
                            swarm.behaviour_mut().gossipsub.add_explicit_peer(&peer_id);
                        }
                        if let Some(entry) = known_peers.get_mut(&peer_id) {
                            entry.attempts = 0;
                            // An inbound connection can originate from an ephemeral source port.
                            if endpoint.is_dialer() {
                                entry.remember_addr(peer_id, remote_addr.clone());
                            }
                        }

                        // Immediately share our latest signed presence on first active connection to non-bootstrap peer
                        if !is_bootstrap && !was_already_connected {
                            if let Some((ref payload, ref sig)) = last_local_presence {
                                swarm.behaviour_mut().direct.send_request(
                                    &peer_id,
                                    DirectRequest::PresencePush {
                                        payload: payload.clone(),
                                        signature_hex: sig.clone(),
                                    },
                                );
                            }
                        }

                        let pid_str = peer_id.to_string();
                        tracing::info!(
                            peer_id = %pid_str,
                            transport = ?meta.transport,
                            direct = meta.direct,
                            bootstrap = is_bootstrap,
                            first_connection = !was_already_connected,
                            "Peer connection established"
                        );
                        if let Some(p) = peer_presences.get_mut(&pid_str) {
                            p.online = true;
                            p.connection_type = if !direct {
                                ConnectionType::Relayed
                            } else if is_lan {
                                ConnectionType::Lan
                            } else {
                                ConnectionType::Direct
                            };
                        }

                        if !is_bootstrap && !was_already_connected {
                            let _ = evt_tx.try_send(NetworkEvent::PeerConnected {
                                peer_id: pid_str,
                                addrs: meta.addrs.iter().cloned().collect(),
                                direct: meta.direct,
                                transport: meta.transport,
                            });
                        }
                        if !was_already_connected {
                            let _ = evt_tx.try_send(NetworkEvent::NetworkStatusChanged {
                                connected_peers: non_bootstrap_count(&connected_peers, &bootstrap_peer_ids),
                                nat_status,
                                listen_addrs: listen_addrs.clone(),
                            });
                        }
                    }

                    SwarmEvent::ConnectionClosed { peer_id, num_established, .. } => {
                        if num_established == 0 {
                            connected_peers.remove(&peer_id);
                            reserved_relays.remove(&peer_id);
                            relay_listener_to_peer.retain(|_, pid| *pid != peer_id);
                            ridisc_peers.remove(&peer_id);
                            mdns_peers.remove(&peer_id);
                            for subs in room_topic_peers.values_mut() {
                                subs.remove(&peer_id);
                            }
                            room_topic_peers.retain(|_, set| !set.is_empty());
                            swarm.behaviour_mut().gossipsub.remove_explicit_peer(&peer_id);
                            let is_bootstrap = bootstrap_peer_ids.contains(&peer_id);
                            let pid_str = peer_id.to_string();
                            let ts = now_ms();
                            if let Some(p) = peer_presences.get_mut(&pid_str) {
                                p.online = false;
                                p.last_seen = ts;
                            }
                            if !is_bootstrap {
                                let _ = evt_tx.try_send(NetworkEvent::PeerDisconnected {
                                    peer_id: pid_str,
                                    last_seen: ts,
                                });
                            }
                            let _ = evt_tx.try_send(NetworkEvent::NetworkStatusChanged {
                                connected_peers: non_bootstrap_count(&connected_peers, &bootstrap_peer_ids),
                                nat_status,
                                listen_addrs: listen_addrs.clone(),
                            });
                        }
                    }

                    SwarmEvent::OutgoingConnectionError { peer_id, error, .. } => {
                        // Avoid polluting diagnostics with normal dial failures to unrelated public DHT nodes
                        let is_tracked_peer = peer_id
                            .map(|pid| known_peers.contains_key(&pid) || ridisc_peers.contains(&pid))
                            .unwrap_or(false);
                        if is_tracked_peer {
                            let msg = format!("Dial error ({:?}): {}", peer_id, error);
                            push_error(&mut recent_errors, msg.clone());
                            let _ = evt_tx.try_send(NetworkEvent::Error { message: msg });
                        } else {
                            tracing::debug!(?peer_id, %error, "Transient outbound dial error");
                        }
                    }

                    SwarmEvent::Behaviour(RiDiscBehaviourEvent::Mdns(mdns::Event::Discovered(list))) => {
                        let mut grouped: HashMap<PeerId, Vec<Multiaddr>> = HashMap::new();
                        for (pid, addr) in list {
                            if pid == local_peer_id {
                                continue;
                            }
                            grouped.entry(pid).or_default().push(addr);
                        }
                        for (pid, addrs) in grouped {
                            tracing::info!(peer_id = %pid, addr_count = addrs.len(), "mDNS discovered local peer");
                            if mdns_peers.len() < MAX_MDNS_PEERS {
                                mdns_peers.insert(pid);
                            }
                            for addr in &addrs {
                                swarm.behaviour_mut().kademlia.add_address(&pid, addr.clone());
                                if let Some(entry) = reconnect_entry(&mut known_peers, &connected_peers, pid) {
                                    entry.remember_addr(pid, addr.clone());
                                }
                            }
                            if dht_peers.len() < MAX_DHT_PEERS_TRACKED {
                                dht_peers.insert(pid);
                            }
                            if !connected_peers.contains_key(&pid) {
                                let _ = swarm.dial(DialOpts::peer_id(pid).addresses(addrs).build());
                            }
                        }
                    }

                    SwarmEvent::Behaviour(RiDiscBehaviourEvent::Mdns(mdns::Event::Expired(_))) => {}

                    SwarmEvent::Behaviour(RiDiscBehaviourEvent::Upnp(
                        upnp::Event::NewExternalAddr(addr),
                    )) => {
                        tracing::info!(addr = %addr, "UPnP mapped external address");
                        insert_bounded_addr(&mut external_addrs, addr.to_string());
                        swarm.add_external_address(addr);
                    }

                    SwarmEvent::Behaviour(RiDiscBehaviourEvent::Kademlia(
                        kad::Event::OutboundQueryProgressed { result, .. },
                    )) => match result {
                        kad::QueryResult::Bootstrap(Ok(_)) => {
                            for key in active_dht_topics.values() {
                                let _ = swarm.behaviour_mut().kademlia.start_providing(key.clone());
                                swarm.behaviour_mut().kademlia.get_providers(key.clone());
                            }
                        }
                        kad::QueryResult::GetProviders(Ok(
                            kad::GetProvidersOk::FoundProviders { providers, .. },
                        )) => {
                            let now = Instant::now();
                            let mut dialed = 0usize;
                            for pid in providers {
                                if dialed >= MAX_PROVIDER_DIALS_PER_TICK {
                                    break;
                                }
                                if pid == local_peer_id
                                    || connected_peers.contains_key(&pid)
                                    || !provider_dial_tracker.should_dial(&pid, now)
                                {
                                    continue;
                                }
                                provider_dial_tracker.record_dial(pid, now);
                                dialed += 1;
                                tracing::info!(peer_id = %pid, "DHT found room provider peer; dialing");
                                swarm.behaviour_mut().kademlia.get_closest_peers(pid);
                                let _ = swarm.dial(pid);
                            }
                        }
                        _ => {}
                    },

                    SwarmEvent::Behaviour(RiDiscBehaviourEvent::Identify(identify::Event::Received {
                        peer_id,
                        info,
                        ..
                    })) => {
                        if dht_peers.len() < MAX_DHT_PEERS_TRACKED {
                            dht_peers.insert(peer_id);
                        }
                        let is_ridisc = info.protocol_version == IDENTIFY_PROTOCOL_NAME
                            || info.protocols.iter().any(|p| p.as_ref() == DIRECT_PROTOCOL_NAME);
                        if is_ridisc {
                            ridisc_peers.insert(peer_id);
                            swarm.behaviour_mut().gossipsub.add_explicit_peer(&peer_id);
                        }
                        let is_local_mdns_peer = mdns_peers.contains(&peer_id);
                        let mut relay_candidate_addr: Option<Multiaddr> = None;
                        for addr in info.listen_addrs {
                            if is_circuit_multiaddr(&addr) {
                                continue;
                            }
                            swarm.behaviour_mut().kademlia.add_address(&peer_id, addr.clone());
                            if let Some(entry) = known_peers.get_mut(&peer_id) {
                                entry.remember_addr(peer_id, addr.clone());
                            }
                            if let Some(meta) = connected_peers.get_mut(&peer_id) {
                                if meta.addrs.len() < MAX_ADDRS_PER_PEER {
                                    meta.addrs.insert(addr.to_string());
                                }
                            }
                            if !is_lan_multiaddr(&addr) && extract_peer_id(&addr).is_none() {
                                let is_ip4 = matches!(addr.iter().next(), Some(Protocol::Ip4(_)));
                                let replace = match &relay_candidate_addr {
                                    None => true,
                                    Some(prev) => {
                                        let prev_is_ip4 =
                                            matches!(prev.iter().next(), Some(Protocol::Ip4(_)));
                                        (is_ip4 && !prev_is_ip4)
                                            || (is_ip4 == prev_is_ip4
                                                && addr.to_string().len() < prev.to_string().len())
                                    }
                                };
                                if replace {
                                    relay_candidate_addr = Some(addr);
                                }
                            }
                        }
                        insert_bounded_addr(&mut external_addrs, info.observed_addr.to_string());

                        // Automatically reserve Circuit Relay v2 slots on remote (non-mDNS) relay-capable peers for NAT traversal
                        let supports_relay_hop = info
                            .protocols
                            .iter()
                            .any(|p| p.as_ref() == RELAY_HOP_PROTOCOL_NAME);
                        if supports_relay_hop
                            && !is_local_mdns_peer
                            && reserved_relays.len() < 2
                            && !reserved_relays.contains(&peer_id)
                        {
                            if let Some(base_addr) = relay_candidate_addr {
                                let circuit_addr = base_addr
                                    .with(Protocol::P2p(peer_id))
                                    .with(Protocol::P2pCircuit);
                                // Keep listen multiaddr compact so mDNS TXT record (< 255 bytes with local peerId) never overflows
                                if circuit_addr.to_string().len() <= 170 {
                                    if let Ok(listener_id) = swarm.listen_on(circuit_addr.clone()) {
                                        reserved_relays.insert(peer_id);
                                        relay_listener_to_peer.insert(listener_id, peer_id);
                                        tracing::info!(
                                            relay = %peer_id,
                                            addr = %circuit_addr,
                                            "Reserved Circuit Relay v2 listening slot"
                                        );
                                    }
                                }
                            }
                        }
                    }

                    SwarmEvent::Behaviour(RiDiscBehaviourEvent::Autonat(autonat::Event::StatusChanged {
                        new,
                        ..
                    })) => {
                        nat_status = match new {
                            autonat::NatStatus::Public(addr) => {
                                insert_bounded_addr(&mut external_addrs, addr.to_string());
                                NatStatus::Public
                            }
                            autonat::NatStatus::Private => NatStatus::Private,
                            autonat::NatStatus::Unknown => NatStatus::Unknown,
                        };
                        let _ = evt_tx.try_send(NetworkEvent::NetworkStatusChanged {
                            connected_peers: non_bootstrap_count(&connected_peers, &bootstrap_peer_ids),
                            nat_status,
                            listen_addrs: listen_addrs.clone(),
                        });
                    }

                    SwarmEvent::Behaviour(RiDiscBehaviourEvent::Ping(ping::Event {
                        peer,
                        result: Ok(rtt),
                        ..
                    })) => {
                        let ms = rtt.as_millis().min(u32::MAX as u128) as u32;
                        if let Some(meta) = connected_peers.get_mut(&peer) {
                            meta.rtt_ms = Some(ms);
                        }
                        if let Some(entry) = known_peers.get_mut(&peer) {
                            entry.last_rtt_ms = Some(ms);
                        }
                        if let Some(p) = peer_presences.get_mut(&peer.to_string()) {
                            p.rtt_ms = Some(ms);
                        }
                    }

                    SwarmEvent::Behaviour(RiDiscBehaviourEvent::Gossipsub(gossipsub::Event::Subscribed {
                        peer_id,
                        topic,
                    })) => {
                        let topic_ref = topic.as_str();
                        record_room_topic_subscriber(
                            &mut room_topic_peers,
                            &local_subscribed_topics,
                            topic_ref,
                            peer_id,
                        );
                        // Instant room-presence handshake when a remote peer joins our secret room topic
                        if let Some((ref my_topic, ref payload, ref sig)) = active_room_presence {
                            if my_topic.as_str() == topic_ref {
                                swarm.behaviour_mut().direct.send_request(
                                    &peer_id,
                                    DirectRequest::PresencePush {
                                        payload: payload.clone(),
                                        signature_hex: sig.clone(),
                                    },
                                );
                            }
                        }
                    }

                    SwarmEvent::Behaviour(RiDiscBehaviourEvent::Gossipsub(gossipsub::Event::Unsubscribed {
                        peer_id,
                        topic,
                    })) => {
                        if let Some(subs) = room_topic_peers.get_mut(topic.as_str()) {
                            subs.remove(&peer_id);
                        }
                        room_topic_peers.retain(|_, set| !set.is_empty());
                    }

                    SwarmEvent::Behaviour(RiDiscBehaviourEvent::Gossipsub(gossipsub::Event::Message {
                        propagation_source,
                        message,
                        ..
                    })) => {
                        let src_peer_id = message.source.unwrap_or(propagation_source);
                        let src_peer = src_peer_id.to_string();
                        if !rate_limiter.allow(&src_peer) {
                            tracing::warn!(peer_id = %src_peer, "Rate limited incoming gossipsub message");
                            push_error(&mut recent_errors, format!("Rate limited gossip from {src_peer}"));
                            continue;
                        }
                        if validate_packet_size(&message.data, MAX_GOSSIP_PACKET_BYTES).is_err() {
                            continue;
                        }
                        if let Ok(gossip) = serde_json::from_slice::<GossipPayload>(&message.data) {
                            match gossip {
                                GossipPayload::Presence { payload, signature_hex } => {
                                    let now = now_ms();
                                    if payload.peer_id == src_peer
                                        && is_presence_timestamp_fresh(payload.ts, now)
                                        && verify_signed_presence(&payload, &signature_hex)
                                    {
                                        // Reuse already-parsed `src_peer_id` directly (avoids base58 re-parse)
                                        let peer_meta = connected_peers.get(&src_peer_id);
                                        let conn_type = match peer_meta {
                                            Some(m) if !m.direct => ConnectionType::Relayed,
                                            Some(_) => ConnectionType::Direct,
                                            None => ConnectionType::Unknown,
                                        };
                                        let safe_name =
                                            sanitize_display_name(&payload.name, "Usuario");
                                        let safe_color = if is_valid_color(&payload.color) {
                                            payload.color
                                        } else {
                                            "#5865f2".to_string()
                                        };
                                        let safe_avatar =
                                            payload.avatar.filter(|a| is_valid_avatar_url(a));
                                        let presence = PeerPresence {
                                            peer_id: payload.peer_id,
                                            public_key_hex: Some(payload.public_key_hex),
                                            name: safe_name,
                                            color: safe_color,
                                            avatar: safe_avatar,
                                            community_id: payload.community_id,
                                            voice_channel: payload.voice_channel,
                                            muted: payload.muted,
                                            deafened: payload.deafened,
                                            screen_sharing: payload.screen_sharing,
                                            mic_available: payload.mic_available,
                                            online: true,
                                            connection_type: conn_type,
                                            rtt_ms: peer_meta.and_then(|m| m.rtt_ms),
                                            state_seq: payload.state_seq,
                                            last_seen: now_ms(),
                                        };
                                        let accept = accept_presence_update(
                                            peer_presences.get(&presence.peer_id),
                                            &presence,
                                            payload.ts,
                                        );
                                        if accept {
                                            insert_bounded_presence(&mut peer_presences, presence.clone());
                                            let _ = evt_tx.try_send(NetworkEvent::PresenceReceived { presence });
                                        }
                                    }
                                }
                                GossipPayload::Event { event } => {
                                    let _ = evt_tx.try_send(NetworkEvent::SignedEventReceived {
                                        from_peer_id: src_peer,
                                        topic: Some(message.topic.to_string()),
                                        event,
                                    });
                                }
                                GossipPayload::Typing { peer_id, name, channel_id, community_id, typing, ts } => {
                                    if peer_id == src_peer {
                                        let _ = evt_tx.try_send(NetworkEvent::TypingReceived {
                                            peer_id: src_peer,
                                            name: sanitize_display_name(&name, "Usuario"),
                                            channel_id: sanitize_channel_name(&channel_id),
                                            community_id,
                                            to_peer_id: None,
                                            typing,
                                            ts,
                                        });
                                    }
                                }
                                GossipPayload::RendezvousPacket { topic, payload_b64 } => {
                                    if is_valid_rendezvous_topic(&topic)
                                        && is_valid_rendezvous_payload_b64(&payload_b64)
                                        && rendezvous_topics.contains_key(&topic)
                                    {
                                        let _ = evt_tx.try_send(NetworkEvent::RendezvousPacketReceived {
                                            from_peer_id: src_peer,
                                            topic,
                                            payload_b64,
                                        });
                                    }
                                }
                            }
                        }
                    }

                    SwarmEvent::Behaviour(RiDiscBehaviourEvent::Direct(
                        request_response::Event::Message { peer, message }
                    )) => {
                        let from_str = peer.to_string();
                        // Rate-limit ONLY incoming requests, NEVER Ack responses to our own outgoing requests
                        if matches!(&message, request_response::Message::Request { .. }) {
                            let is_rtc_signal = matches!(
                                &message,
                                request_response::Message::Request {
                                    request: DirectRequest::RtcSignal { .. }
                                        | DirectRequest::RendezvousPacket { .. },
                                    ..
                                }
                            );
                            let allowed = if is_rtc_signal {
                                rtc_rate_limiter.allow_at(&from_str, 0.25, Instant::now())
                            } else {
                                rate_limiter.allow(&from_str)
                            };
                            if !allowed {
                                tracing::warn!(
                                    peer_id = %from_str,
                                    is_rtc_signal,
                                    "Rate limited incoming direct message"
                                );
                                push_error(&mut recent_errors, format!("Rate limited direct msg from {from_str}"));
                                if let request_response::Message::Request { channel, .. } = message {
                                    let _ = swarm.behaviour_mut().direct.send_response(
                                        channel,
                                        DirectResponse::Ack {
                                            ok: false,
                                            error: Some("rate_limited".into()),
                                        },
                                    );
                                }
                                continue;
                            }
                        }
                        match message {
                            request_response::Message::Request { request, channel, .. } => {
                                match request {
                                    DirectRequest::SignedEvent { event } => {
                                        let _ = evt_tx.try_send(NetworkEvent::SignedEventReceived {
                                            from_peer_id: from_str,
                                            topic: None,
                                            event,
                                        });
                                        let _ = swarm.behaviour_mut().direct.send_response(
                                            channel,
                                            DirectResponse::Ack { ok: true, error: None },
                                        );
                                    }
                                    DirectRequest::RtcSignal { community_id, data } => {
                                        if validate_rtc_signal_json(&data).is_ok() {
                                            let _ = evt_tx.try_send(NetworkEvent::RtcSignalReceived {
                                                from_peer_id: from_str,
                                                community_id,
                                                data,
                                                ts: now_ms(),
                                            });
                                            let _ = swarm.behaviour_mut().direct.send_response(
                                                channel,
                                                DirectResponse::Ack { ok: true, error: None },
                                            );
                                        } else {
                                            let _ = swarm.behaviour_mut().direct.send_response(
                                                channel,
                                                DirectResponse::Ack {
                                                    ok: false,
                                                    error: Some("invalid_rtc_signal".into()),
                                                },
                                            );
                                        }
                                    }
                                    DirectRequest::FriendRequest { profile, addrs } => {
                                        let _ = evt_tx.try_send(NetworkEvent::FriendRequestReceived {
                                            from_peer_id: from_str,
                                            profile,
                                            addrs,
                                        });
                                        let _ = swarm.behaviour_mut().direct.send_response(
                                            channel,
                                            DirectResponse::Ack { ok: true, error: None },
                                        );
                                    }
                                    DirectRequest::FriendResponse { accept, profile } => {
                                        let _ = evt_tx.try_send(NetworkEvent::FriendResponseReceived {
                                            from_peer_id: from_str,
                                            accept,
                                            profile,
                                        });
                                        let _ = swarm.behaviour_mut().direct.send_response(
                                            channel,
                                            DirectResponse::Ack { ok: true, error: None },
                                        );
                                    }
                                    DirectRequest::Typing { channel_id, community_id, name, typing, ts } => {
                                        let safe_channel_id = if channel_id.starts_with("dm_") {
                                            if is_valid_dm_channel_id(&channel_id) {
                                                channel_id
                                            } else {
                                                let _ = swarm.behaviour_mut().direct.send_response(
                                                    channel,
                                                    DirectResponse::Ack {
                                                        ok: false,
                                                        error: Some("invalid_dm_channel_id".into()),
                                                    },
                                                );
                                                continue;
                                            }
                                        } else {
                                            sanitize_channel_name(&channel_id)
                                        };
                                        let _ = evt_tx.try_send(NetworkEvent::TypingReceived {
                                            peer_id: from_str,
                                            name: sanitize_display_name(&name, "Usuario"),
                                            channel_id: safe_channel_id,
                                            community_id,
                                            to_peer_id: Some(local_peer_id_str.clone()),
                                            typing,
                                            ts,
                                        });
                                        let _ = swarm.behaviour_mut().direct.send_response(
                                            channel,
                                            DirectResponse::Ack { ok: true, error: None },
                                        );
                                    }
                                    DirectRequest::PresencePush { payload, signature_hex } => {
                                        let now = now_ms();
                                        if payload.peer_id == from_str
                                            && is_presence_timestamp_fresh(payload.ts, now)
                                            && verify_signed_presence(&payload, &signature_hex)
                                        {
                                            let peer_meta = connected_peers.get(&peer);
                                            let conn_type = match peer_meta {
                                                Some(m) if !m.direct => ConnectionType::Relayed,
                                                Some(_) => ConnectionType::Direct,
                                                None => ConnectionType::Unknown,
                                            };
                                            let safe_name =
                                                sanitize_display_name(&payload.name, "Usuario");
                                            let safe_color = if is_valid_color(&payload.color) {
                                                payload.color
                                            } else {
                                                "#5865f2".to_string()
                                            };
                                            let safe_avatar =
                                                payload.avatar.filter(|a| is_valid_avatar_url(a));
                                            let presence = PeerPresence {
                                                peer_id: payload.peer_id,
                                                public_key_hex: Some(payload.public_key_hex),
                                                name: safe_name,
                                                color: safe_color,
                                                avatar: safe_avatar,
                                                community_id: payload.community_id,
                                                voice_channel: payload.voice_channel,
                                                muted: payload.muted,
                                                deafened: payload.deafened,
                                                screen_sharing: payload.screen_sharing,
                                                mic_available: payload.mic_available,
                                                online: true,
                                                connection_type: conn_type,
                                                rtt_ms: peer_meta.and_then(|m| m.rtt_ms),
                                                state_seq: payload.state_seq,
                                                last_seen: now_ms(),
                                            };
                                            let accept = accept_presence_update(
                                                peer_presences.get(&presence.peer_id),
                                                &presence,
                                                payload.ts,
                                            );
                                            if accept {
                                                insert_bounded_presence(&mut peer_presences, presence.clone());
                                                let _ = evt_tx.try_send(NetworkEvent::PresenceReceived { presence });
                                            }
                                        }
                                        let _ = swarm.behaviour_mut().direct.send_response(
                                            channel,
                                            DirectResponse::Ack { ok: true, error: None },
                                        );
                                    }
                                    DirectRequest::SyncRequest { community_id, since_ts, room_proof } => {
                                        let _ = evt_tx.try_send(NetworkEvent::SyncRequested {
                                            from_peer_id: from_str,
                                            community_id,
                                            since_ts,
                                            room_proof,
                                        });
                                        let _ = swarm.behaviour_mut().direct.send_response(
                                            channel,
                                            DirectResponse::Ack { ok: true, error: None },
                                        );
                                    }
                                    DirectRequest::RendezvousPacket { topic, payload_b64 } => {
                                        if is_valid_rendezvous_topic(&topic)
                                            && is_valid_rendezvous_payload_b64(&payload_b64)
                                        {
                                            if rendezvous_topics.contains_key(&topic) {
                                                let _ = evt_tx.try_send(NetworkEvent::RendezvousPacketReceived {
                                                    from_peer_id: from_str,
                                                    topic,
                                                    payload_b64,
                                                });
                                            }
                                            let _ = swarm.behaviour_mut().direct.send_response(
                                                channel,
                                                DirectResponse::Ack { ok: true, error: None },
                                            );
                                        } else {
                                            let _ = swarm.behaviour_mut().direct.send_response(
                                                channel,
                                                DirectResponse::Ack {
                                                    ok: false,
                                                    error: Some("invalid_rendezvous_packet".into()),
                                                },
                                            );
                                        }
                                    }
                                }
                            }
                            request_response::Message::Response { response, .. } => {
                                if let DirectResponse::SyncEvents { events } = response {
                                    for ev in events {
                                        let _ = evt_tx.try_send(NetworkEvent::SignedEventReceived {
                                            from_peer_id: from_str.clone(),
                                            topic: None,
                                            event: ev,
                                        });
                                    }
                                }
                            }
                        }
                    }

                    SwarmEvent::Behaviour(RiDiscBehaviourEvent::Direct(
                        request_response::Event::OutboundFailure { peer, request_id, error, .. }
                    )) => {
                        let msg = format!("Direct outbound failure to {peer} ({request_id:?}): {error}");
                        tracing::warn!(peer_id = %peer, ?request_id, %error, "Direct outbound request failed");
                        push_error(&mut recent_errors, msg);
                    }

                    SwarmEvent::Behaviour(RiDiscBehaviourEvent::Direct(
                        request_response::Event::InboundFailure { peer, request_id, error, .. }
                    )) => {
                        let msg = format!("Direct inbound failure from {peer} ({request_id:?}): {error}");
                        tracing::warn!(peer_id = %peer, ?request_id, %error, "Direct inbound request failed");
                        push_error(&mut recent_errors, msg);
                    }

                    _ => {}
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reconnect_addresses_preserve_the_destination_and_deduplicate_routes() {
        let relay = PeerId::random();
        let dest = PeerId::random();
        let base: Multiaddr = "/ip4/127.0.0.1/tcp/8000".parse().unwrap();
        let relay_addr = base.clone().with(Protocol::P2p(relay));
        let circuit = relay_addr.clone().with(Protocol::P2pCircuit);
        let full_circuit = circuit.clone().with(Protocol::P2p(dest));
        assert_eq!(extract_peer_id(&relay_addr), Some(relay));
        assert_eq!(extract_peer_id(&circuit), None);
        assert_eq!(extract_peer_id(&full_circuit), Some(dest));

        let mut known = HashMap::new();
        let connected = HashMap::new();
        let entry = reconnect_entry(&mut known, &connected, dest).unwrap();
        entry.remember_addr(dest, circuit);
        entry.remember_addr(dest, full_circuit.clone());
        entry.remember_addr(dest, relay_addr);
        assert_eq!(entry.addrs, vec![full_circuit]);
        for port in 1..50 {
            entry.remember_addr(dest, format!("/ip4/127.0.0.1/tcp/{port}").parse().unwrap());
        }
        assert_eq!(entry.addrs.len(), MAX_ADDRS_PER_PEER);
    }

    #[test]
    fn a_full_reconnect_cache_only_evicts_disconnected_peers() {
        let mut known = HashMap::new();
        let mut connected = HashMap::new();
        for _ in 0..MAX_KNOWN_PEERS {
            let pid = PeerId::random();
            reconnect_entry(&mut known, &connected, pid).unwrap();
            connected.insert(pid, ConnectedPeerMeta {
                transport: PeerTransport::Tcp,
                direct: true,
                rtt_ms: None,
                addrs: HashSet::new(),
            });
        }
        let new_peer = PeerId::random();
        assert!(reconnect_entry(&mut known, &connected, new_peer).is_none());
        let oldest = *connected.keys().next().unwrap();
        connected.remove(&oldest);
        assert!(reconnect_entry(&mut known, &connected, new_peer).is_some());
        assert!(!known.contains_key(&oldest));
        assert_eq!(known.len(), MAX_KNOWN_PEERS);
    }

    fn mk_presence(seq: u64, online: bool, comm: Option<&str>, last_seen: i64) -> PeerPresence {
        PeerPresence {
            peer_id: "12D3KooWTestPeer".into(),
            public_key_hex: None,
            name: "Alice".into(),
            color: "#5865f2".into(),
            avatar: None,
            community_id: comm.map(ToString::to_string),
            voice_channel: comm.map(|_| "voz-principal".to_string()),
            muted: false,
            deafened: false,
            screen_sharing: false,
            mic_available: true,
            online,
            connection_type: ConnectionType::Direct,
            rtt_ms: Some(1),
            state_seq: seq,
            last_seen,
        }
    }

    #[test]
    fn accept_presence_update_handles_restart_without_deadlock_and_blocks_stale_packets() {
        let online_prev = mk_presence(40, true, Some("pw_room1"), 10_000);
        // Stale online packet with lower seq MUST be rejected
        let stale = mk_presence(10, true, Some("pw_room1"), 15_000);
        assert!(!accept_presence_update(Some(&online_prev), &stale, 15_000));

        // Redacted global presence at equal seq MUST NOT overwrite room membership
        let redacted = mk_presence(40, true, None, 15_000);
        assert!(!accept_presence_update(Some(&online_prev), &redacted, 15_000));

        // After peer went offline and restarted app (seq reset to 2, newer timestamp > +1000ms),
        // update MUST be accepted so peer never gets stuck invisible!
        let offline_prev = mk_presence(40, false, Some("pw_room1"), 10_000);
        let restarted = mk_presence(2, true, Some("pw_room1"), 12_500);
        assert!(accept_presence_update(Some(&offline_prev), &restarted, 12_500));
    }

    #[test]
    fn bug14_presence_timestamp_drift_guard_rejects_stale_and_future_packets() {
        let now = 1_750_000_000_000i64;
        assert!(is_presence_timestamp_fresh(now, now));
        assert!(is_presence_timestamp_fresh(now - MAX_PRESENCE_DRIFT_MS, now));
        assert!(is_presence_timestamp_fresh(now + MAX_PRESENCE_DRIFT_MS, now));
        assert!(!is_presence_timestamp_fresh(now - MAX_PRESENCE_DRIFT_MS - 1, now));
        assert!(!is_presence_timestamp_fresh(now + MAX_PRESENCE_DRIFT_MS + 1, now));
        assert!(!is_presence_timestamp_fresh(0, now));
        assert!(!is_presence_timestamp_fresh(-1000, now));
    }

    #[test]
    fn bug_r2_17_non_bootstrap_count_excludes_dht_bootstrap_peers() {
        let mut connected = HashMap::new();
        let mut bootstrap = HashSet::new();
        let boot1 = PeerId::random();
        let boot2 = PeerId::random();
        let app_peer = PeerId::random();
        bootstrap.insert(boot1);
        bootstrap.insert(boot2);
        for pid in [boot1, boot2, app_peer] {
            connected.insert(
                pid,
                ConnectedPeerMeta {
                    transport: PeerTransport::Tcp,
                    direct: true,
                    rtt_ms: None,
                    addrs: HashSet::new(),
                },
            );
        }
        assert_eq!(connected.len(), 3);
        assert_eq!(non_bootstrap_count(&connected, &bootstrap), 1);
    }

    #[test]
    fn bug_rs_15_room_topic_peers_ignores_unsubscribed_topics_and_enforces_caps() {
        let mut room_topic_peers: HashMap<String, HashSet<PeerId>> = HashMap::new();
        let mut local_topics: HashSet<String> = HashSet::new();
        local_topics.insert("ridisc/room/subscribed".to_string());

        let peer = PeerId::random();
        // Unsubscribed arbitrary topic flood MUST be rejected (0 entries added)
        for i in 0..500 {
            assert!(!record_room_topic_subscriber(
                &mut room_topic_peers,
                &local_topics,
                &format!("ridisc/evil/flood/{i}"),
                peer,
            ));
        }
        assert!(room_topic_peers.is_empty());

        // Subscribed topic accepts up to MAX_PEERS_PER_ROOM_TOPIC unique peers and ignores excess
        for _ in 0..(MAX_PEERS_PER_ROOM_TOPIC + 40) {
            record_room_topic_subscriber(
                &mut room_topic_peers,
                &local_topics,
                "ridisc/room/subscribed",
                PeerId::random(),
            );
        }
        assert_eq!(
            room_topic_peers["ridisc/room/subscribed"].len(),
            MAX_PEERS_PER_ROOM_TOPIC
        );
    }

    #[test]
    fn rs_10_and_upgrade_5_initial_topics_bootstrap_redial_and_provider_backoff() {
        // 1. RS-10: seed_initial_subscribed_topics seeds GLOBAL_PRESENCE_TOPIC + initial_topics immediately
        let seeded = seed_initial_subscribed_topics(&[
            "ridisc/room/boot-room-1".to_string(),
            "".to_string(),
            "x".repeat(MAX_TRACKED_TOPIC_LEN + 10),
        ]);
        assert!(seeded.contains(GLOBAL_PRESENCE_TOPIC));
        assert!(seeded.contains("ridisc/room/boot-room-1"));
        assert_eq!(seeded.len(), 2);

        let mut room_topic_peers: HashMap<String, HashSet<PeerId>> = HashMap::new();
        assert!(record_room_topic_subscriber(
            &mut room_topic_peers,
            &seeded,
            "ridisc/room/boot-room-1",
            PeerId::random(),
        ));

        // 2. RS-10: should_redial_bootstraps returns true when LAN mDNS peers are connected but 0 bootstraps are connected
        let boot_peer = PeerId::random();
        let lan_peer = PeerId::random();
        let mut bootstrap_ids = HashSet::new();
        bootstrap_ids.insert(boot_peer);
        let boot_addrs: Vec<Multiaddr> = vec!["/ip4/1.2.3.4/tcp/4001".parse().unwrap()];

        let mut connected = HashMap::new();
        connected.insert(
            lan_peer,
            ConnectedPeerMeta {
                transport: PeerTransport::Quic,
                direct: true,
                rtt_ms: Some(1),
                addrs: HashSet::new(),
            },
        );
        assert!(
            should_redial_bootstraps(&connected, &bootstrap_ids, &boot_addrs),
            "LAN peers alone must not prevent DHT bootstrap redial"
        );

        connected.insert(
            boot_peer,
            ConnectedPeerMeta {
                transport: PeerTransport::Tcp,
                direct: true,
                rtt_ms: Some(40),
                addrs: HashSet::new(),
            },
        );
        assert!(!should_redial_bootstraps(&connected, &bootstrap_ids, &boot_addrs));
        assert!(!should_redial_bootstraps(&HashMap::new(), &bootstrap_ids, &[]));

        // 3. Upgrade 5: ProviderDialTracker exponential backoff 5s -> 10s -> 20s -> 40s -> 80s -> 160s cap + reset
        let mut tracker = ProviderDialTracker::default();
        let p = PeerId::random();
        let t0 = Instant::now();
        assert!(tracker.should_dial(&p, t0));
        tracker.record_dial(p, t0); // attempt 1 -> 5s
        assert!(!tracker.should_dial(&p, t0 + Duration::from_secs(4)));
        assert!(tracker.should_dial(&p, t0 + Duration::from_secs(5)));

        let t1 = t0 + Duration::from_secs(5);
        tracker.record_dial(p, t1); // attempt 2 -> 10s
        assert!(!tracker.should_dial(&p, t1 + Duration::from_secs(9)));
        assert!(tracker.should_dial(&p, t1 + Duration::from_secs(10)));

        assert_eq!(ProviderDialTracker::backoff_for(6), Duration::from_secs(160));
        assert_eq!(ProviderDialTracker::backoff_for(20), Duration::from_secs(160));

        tracker.reset(&p);
        assert!(tracker.should_dial(&p, t1));
        tracker.record_dial(p, t1);
        tracker.clear();
        assert!(tracker.should_dial(&p, t1));
    }
}
