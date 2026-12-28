// Composed rust-libp2p NetworkBehaviour for RiDisc:
// QUIC + TCP/Noise/Yamux + DNS + mDNS + Kademlia DHT + Identify + AutoNAT + DCUtR
// + Circuit Relay v2 Client + Opt-in Relay Server (disabled by default!) + Ping
// + Gossipsub + Request-Response (/ridisc/direct/1.0.0)

use libp2p::gossipsub;
use libp2p::identify;
use libp2p::kad;
use libp2p::mdns;
use libp2p::ping;
use libp2p::relay;
use libp2p::request_response;
use libp2p::swarm::behaviour::toggle::Toggle;
use libp2p::swarm::NetworkBehaviour;
use libp2p::upnp;
use libp2p::{autonat, dcutr, identity, PeerId, StreamProtocol};
use ridisc_core::protocol::{
    LocalProfile, RelayConfig, SignablePresencePayload, SignedEvent,
};
use ridisc_core::security::MAX_GOSSIP_PACKET_BYTES;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::time::Duration;

pub const DIRECT_PROTOCOL_NAME: &str = "/ridisc/direct/1.0.0";
// Standard global libp2p Amino DHT protocol so nodes join the public decentralized DHT
pub const KAD_PROTOCOL_NAME: &str = "/ipfs/kad/1.0.0";
pub const IDENTIFY_PROTOCOL_NAME: &str = "/ridisc/id/1.0.0";
pub const RELAY_HOP_PROTOCOL_NAME: &str = "/libp2p/circuit/relay/0.2.0/hop";
pub const GLOBAL_PRESENCE_TOPIC: &str = "/ridisc/presence/v1";
pub const MAX_RENDEZVOUS_TOPIC_BYTES: usize = 128;
pub const MAX_RENDEZVOUS_PAYLOAD_B64_BYTES: usize = 32 * 1024;
pub const MAX_SUBSCRIBED_RENDEZVOUS_TOPICS: usize = 16;

/// Validates an opaque HMAC-derived rendezvous topic (`ridisc/r2/<hex>` or `ridisc/r2s/<hex>`).
pub fn is_valid_rendezvous_topic(topic: &str) -> bool {
    let len = topic.len();
    if !(16..=MAX_RENDEZVOUS_TOPIC_BYTES).contains(&len) {
        return false;
    }
    if !(topic.starts_with("ridisc/r2/") || topic.starts_with("ridisc/r2s/")) {
        return false;
    }
    topic
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'/' || b == b'-' || b == b'_')
}

/// Validates a base64-encoded encrypted rendezvous packet payload within strict size limits.
pub fn is_valid_rendezvous_payload_b64(payload_b64: &str) -> bool {
    let len = payload_b64.len();
    if len == 0 || len > MAX_RENDEZVOUS_PAYLOAD_B64_BYTES {
        return false;
    }
    payload_b64
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=' || b == b'-' || b == b'_')
}

// ---------------------------------------------------------------------------
// Wire Payloads for Gossipsub & Request-Response
// ---------------------------------------------------------------------------
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum GossipPayload {
    Presence {
        payload: SignablePresencePayload,
        signature_hex: String,
    },
    Event {
        event: SignedEvent<serde_json::Value>,
    },
    Typing {
        peer_id: String,
        name: String,
        channel_id: String,
        community_id: Option<String>,
        typing: bool,
        ts: i64,
    },
    /// Opaque AES-256-GCM encrypted room control/lobby/session rendezvous packet for native LAN/libp2p transport.
    RendezvousPacket {
        topic: String,
        payload_b64: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DirectRequest {
    SignedEvent {
        event: SignedEvent<serde_json::Value>,
    },
    RtcSignal {
        community_id: Option<String>,
        data: serde_json::Value,
    },
    FriendRequest {
        profile: LocalProfile,
        addrs: Vec<String>,
    },
    FriendResponse {
        accept: bool,
        profile: LocalProfile,
    },
    Typing {
        channel_id: String,
        community_id: Option<String>,
        name: String,
        typing: bool,
        ts: i64,
    },
    PresencePush {
        payload: SignablePresencePayload,
        signature_hex: String,
    },
    SyncRequest {
        community_id: Option<String>,
        since_ts: i64,
        #[serde(default)]
        room_proof: Option<String>,
    },
    /// Instant direct-pushed opaque AES-256-GCM rendezvous packet (probe, knock, approval, grant, owner handoff).
    RendezvousPacket {
        topic: String,
        payload_b64: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DirectResponse {
    Ack { ok: bool, error: Option<String> },
    SyncEvents { events: Vec<SignedEvent<serde_json::Value>> },
}

// ---------------------------------------------------------------------------
// Composed NetworkBehaviour
// ---------------------------------------------------------------------------
#[derive(NetworkBehaviour)]
pub struct RiDiscBehaviour {
    pub mdns: Toggle<mdns::tokio::Behaviour>,
    pub upnp: Toggle<upnp::tokio::Behaviour>,
    pub kademlia: kad::Behaviour<kad::store::MemoryStore>,
    pub identify: identify::Behaviour,
    pub autonat: autonat::Behaviour,
    pub dcutr: dcutr::Behaviour,
    pub relay_client: relay::client::Behaviour,
    pub relay_server: Toggle<relay::Behaviour>,
    pub ping: ping::Behaviour,
    pub gossipsub: gossipsub::Behaviour,
    pub direct: request_response::json::Behaviour<DirectRequest, DirectResponse>,
}

pub fn build_relay_server_config(cfg: &RelayConfig) -> relay::Config {
    let max_circuits = (cfg.max_circuits as usize).clamp(1, 64);
    let max_bytes = ((cfg.max_bandwidth_kbps as u64).clamp(64, 51_200) * 1024 / 8) * 120;
    relay::Config {
        max_reservations: max_circuits,
        max_reservations_per_peer: 2,
        reservation_duration: Duration::from_secs(3600),
        max_circuits,
        max_circuits_per_peer: 2,
        max_circuit_duration: Duration::from_secs(120),
        max_circuit_bytes: max_bytes,
        ..relay::Config::default()
    }
}

pub fn build_behaviour(
    key: &identity::Keypair,
    relay_client: relay::client::Behaviour,
    enable_mdns: bool,
    relay_cfg: &RelayConfig,
) -> anyhow::Result<RiDiscBehaviour> {
    let peer_id = PeerId::from(key.public());

    let mdns_behaviour = if enable_mdns {
        match mdns::tokio::Behaviour::new(mdns::Config::default(), peer_id) {
            Ok(b) => Toggle::from(Some(b)),
            Err(err) => {
                tracing::warn!("mDNS unavailable on this interface, continuing without mDNS: {err}");
                Toggle::from(None)
            }
        }
    } else {
        Toggle::from(None)
    };

    let upnp_behaviour = if enable_mdns {
        Toggle::from(Some(upnp::tokio::Behaviour::default()))
    } else {
        Toggle::from(None)
    };

    let mut kad_cfg = kad::Config::new(StreamProtocol::new(KAD_PROTOCOL_NAME));
    kad_cfg.set_query_timeout(Duration::from_secs(30));
    // Bound Kademlia in-memory record store (default allows 1024 * 65 KiB = ~66 MiB of public Amino DHT records!)
    let kad_store = kad::store::MemoryStore::with_config(
        peer_id,
        kad::store::MemoryStoreConfig {
            max_records: 128,
            max_value_bytes: 4096,
            max_provided_keys: 32,
            max_providers_per_key: 16,
        },
    );
    let mut kademlia = kad::Behaviour::with_config(peer_id, kad_store, kad_cfg);
    kademlia.set_mode(Some(kad::Mode::Server));

    let identify = identify::Behaviour::new(
        identify::Config::new(IDENTIFY_PROTOCOL_NAME.to_string(), key.public())
            .with_agent_version(format!("ridisc/{}", env!("CARGO_PKG_VERSION")))
            .with_push_listen_addr_updates(true),
    );

    let autonat = autonat::Behaviour::new(
        peer_id,
        autonat::Config {
            only_global_ips: false,
            throttle_server_period: Duration::from_secs(30),
            ..Default::default()
        },
    );

    let dcutr = dcutr::Behaviour::new(peer_id);

    let relay_server = if relay_cfg.enabled {
        Toggle::from(Some(relay::Behaviour::new(
            peer_id,
            build_relay_server_config(relay_cfg),
        )))
    } else {
        Toggle::from(None)
    };

    let ping = ping::Behaviour::new(ping::Config::new().with_interval(Duration::from_secs(15)));

    let gossipsub_cfg = gossipsub::ConfigBuilder::default()
        .heartbeat_interval(Duration::from_secs(1))
        .duplicate_cache_time(Duration::from_secs(30))
        .history_length(3)
        .history_gossip(2)
        .validation_mode(gossipsub::ValidationMode::Strict)
        .max_transmit_size(MAX_GOSSIP_PACKET_BYTES)
        .flood_publish(true)
        .mesh_n_low(1)
        .mesh_n(3)
        .mesh_n_high(8)
        .mesh_outbound_min(0)
        .message_id_fn(|msg: &gossipsub::Message| {
            let mut hasher = Sha256::new();
            if let Some(src) = &msg.source {
                hasher.update(src.to_bytes());
            }
            hasher.update(msg.topic.as_str().as_bytes());
            hasher.update(&msg.data);
            // Use raw 32-byte digest directly (50% less gossipsub cache RAM & zero hex encoding)
            gossipsub::MessageId::from(hasher.finalize().as_slice())
        })
        .build()
        .map_err(|e| anyhow::anyhow!("gossipsub config error: {e}"))?;

    let mut gossipsub = gossipsub::Behaviour::new(
        gossipsub::MessageAuthenticity::Signed(key.clone()),
        gossipsub_cfg,
    )
    .map_err(|e| anyhow::anyhow!("gossipsub init error: {e}"))?;

    let global_topic = gossipsub::IdentTopic::new(GLOBAL_PRESENCE_TOPIC);
    let _ = gossipsub.subscribe(&global_topic);

    let direct = request_response::json::Behaviour::new(
        [(
            StreamProtocol::new(DIRECT_PROTOCOL_NAME),
            request_response::ProtocolSupport::Full,
        )],
        request_response::Config::default().with_request_timeout(Duration::from_secs(15)),
    );

    Ok(RiDiscBehaviour {
        mdns: mdns_behaviour,
        upnp: upnp_behaviour,
        kademlia,
        identify,
        autonat,
        dcutr,
        relay_client,
        relay_server,
        ping,
        gossipsub,
        direct,
    })
}
