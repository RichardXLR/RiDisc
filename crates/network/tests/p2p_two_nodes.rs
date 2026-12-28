// Real 2-Node Decentralized P2P Integration Test (Zero Central Server!)
// Spawns 2 independent ridisc-network nodes with distinct Ed25519 identities and ports,
// verifies libp2p PeerId == ridisc-core PeerId, connects them directly over QUIC/TCP,
// exchanges signed chat messages (Direct DM + Password-Room Gossipsub) and WebRTC SDP signaling!

use ridisc_core::identity::{derive_password_room, verify_signed_event, IdentityKeypair};
use ridisc_core::now_ms;
use ridisc_core::protocol::{EventKind, RelayConfig, SignedEventBody, PROTOCOL_VERSION};
use ridisc_core::security::validate_chat_message;
use ridisc_core::storage::Storage;
use ridisc_core::sync::{apply_signed_event, AppliedEvent};
use ridisc_network::{DirectRequest, GossipPayload, NetworkEvent, NodeConfig, P2PNode};
use serde_json::json;
use std::time::Duration;
use tokio::time::timeout;

#[tokio::test]
async fn dropping_the_last_handle_stops_the_swarm() {
    let cfg = NodeConfig {
        listen_addrs: vec![],
        bootstrap_addrs: vec![],
        enable_mdns: false,
        ..NodeConfig::default()
    };
    let (node, mut events) = P2PNode::spawn(&IdentityKeypair::generate(), cfg).unwrap();
    let other = node.clone();
    drop(node);
    other
        .get_diagnostics(None, None)
        .await
        .expect("remaining handle is live");
    drop(other);
    timeout(Duration::from_secs(3), async {
        while events.recv().await.is_some() {}
    })
    .await
    .expect("dropping the final handle must close the event channel");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reconnect_tries_alternate_addresses_for_the_registered_peer() {
    let cfg = NodeConfig {
        listen_addrs: vec!["/ip4/127.0.0.1/tcp/0".into()],
        bootstrap_addrs: vec![],
        enable_mdns: false,
        ..NodeConfig::default()
    };
    let (alice, mut alice_events) = P2PNode::spawn(&IdentityKeypair::generate(), cfg.clone()).unwrap();
    let (bob, mut bob_events) = P2PNode::spawn(&IdentityKeypair::generate(), cfg).unwrap();
    let addr = timeout(Duration::from_secs(5), async {
        loop {
            if let NetworkEvent::Listening { addr } = alice_events.recv().await.unwrap() {
                return addr;
            }
        }
    })
    .await
    .unwrap();

    // A persisted address can be unqualified and its first route can be unusable.
    let (transport, _) = addr.rsplit_once("/p2p/").unwrap();
    bob.register_known_peer(
        alice.local_peer_id().to_owned(),
        vec!["/memory/1".into(), transport.to_owned(), addr.clone()],
    )
    .await;
    bob.trigger_reconnect().await;
    timeout(Duration::from_secs(8), async {
        loop {
            if let NetworkEvent::PeerConnected { peer_id, .. } = bob_events.recv().await.unwrap() {
                assert_eq!(peer_id, alice.local_peer_id());
                break;
            }
        }
    })
    .await
    .expect("reconnect should reach the known peer on its usable route");
    bob.shutdown().await;
    alice.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn two_independent_p2p_nodes_exchange_chat_and_webrtc_sdp_without_server() {
    let kp_alice = IdentityKeypair::generate();
    let kp_bob = IdentityKeypair::generate();
    assert_ne!(kp_alice.peer_id(), kp_bob.peer_id());

    let pw_room = derive_password_room("sala-integracao-p2p-2026").unwrap();

    let cfg_alice = NodeConfig {
        listen_addrs: vec![
            "/ip4/127.0.0.1/udp/0/quic-v1".into(),
            "/ip4/127.0.0.1/tcp/0".into(),
        ],
        bootstrap_addrs: vec![],
        initial_topics: vec![pw_room.gossip_topic.clone()],
        enable_mdns: false, // deterministic direct dial in CI/test sandbox
        relay_config: RelayConfig::default(),
    };
    let cfg_bob = NodeConfig {
        listen_addrs: vec![
            "/ip4/127.0.0.1/udp/0/quic-v1".into(),
            "/ip4/127.0.0.1/tcp/0".into(),
        ],
        bootstrap_addrs: vec![],
        initial_topics: vec![pw_room.gossip_topic.clone()],
        enable_mdns: false,
        relay_config: RelayConfig::default(),
    };

    let (alice, mut alice_rx) = P2PNode::spawn(&kp_alice, cfg_alice).expect("spawn alice");
    let (bob, mut bob_rx) = P2PNode::spawn(&kp_bob, cfg_bob).expect("spawn bob");

    // Verify libp2p PeerId matches ridisc-core PeerId byte-for-byte
    assert_eq!(alice.local_peer_id(), kp_alice.peer_id());
    assert_eq!(bob.local_peer_id(), kp_bob.peer_id());

    // Wait for Alice to bind a listening address
    let alice_addr = timeout(Duration::from_secs(5), async {
        loop {
            if let Some(NetworkEvent::Listening { addr }) = alice_rx.recv().await {
                if addr.contains("/quic-v1/") || addr.contains("/tcp/") {
                    return addr;
                }
            }
        }
    })
    .await
    .expect("Alice failed to start listening");

    // Bob dials Alice directly (no central server!)
    bob.dial(alice_addr).await.expect("Bob dial Alice");

    // Wait for connection on both sides
    timeout(Duration::from_secs(10), async {
        let mut alice_connected = false;
        let mut bob_connected = false;
        while !(alice_connected && bob_connected) {
            tokio::select! {
                Some(ev) = alice_rx.recv(), if !alice_connected => {
                    if let NetworkEvent::PeerConnected { peer_id, .. } = ev {
                        if peer_id == kp_bob.peer_id() {
                            alice_connected = true;
                        }
                    }
                }
                Some(ev) = bob_rx.recv(), if !bob_connected => {
                    if let NetworkEvent::PeerConnected { peer_id, .. } = ev {
                        if peer_id == kp_alice.peer_id() {
                            bob_connected = true;
                        }
                    }
                }
            }
        }
    })
    .await
    .expect("Peers failed to establish direct P2P connection");

    // 1. Alice sends a WebRTC SDP Offer directly to Bob via /ridisc/direct/1.0.0
    alice
        .send_direct(
            kp_bob.peer_id().to_string(),
            DirectRequest::RtcSignal {
                community_id: Some(pw_room.room_id.clone()),
                data: json!({
                    "type": "description",
                    "description": {
                        "type": "offer",
                        "sdp": "v=0\r\no=- 12345 2 IN IP4 127.0.0.1\r\ns=RiDiscP2P\r\n"
                    }
                }),
            },
        )
        .await
        .expect("Alice send WebRTC offer");

    // Bob receives Alice's SDP Offer and replies with SDP Answer
    timeout(Duration::from_secs(8), async {
        loop {
            if let Some(NetworkEvent::RtcSignalReceived {
                from_peer_id,
                community_id,
                data,
                ..
            }) = bob_rx.recv().await
            {
                assert_eq!(from_peer_id, kp_alice.peer_id());
                assert_eq!(community_id.as_deref(), Some(pw_room.room_id.as_str()));
                assert_eq!(data["type"], "description");
                assert_eq!(data["description"]["type"], "offer");
                break;
            }
        }
    })
    .await
    .expect("Bob did not receive WebRTC SDP offer");

    bob.send_direct(
        kp_alice.peer_id().to_string(),
        DirectRequest::RtcSignal {
            community_id: Some(pw_room.room_id.clone()),
            data: json!({
                "type": "description",
                "description": {
                    "type": "answer",
                    "sdp": "v=0\r\no=- 67890 2 IN IP4 127.0.0.1\r\ns=RiDiscP2P\r\n"
                }
            }),
        },
    )
    .await
    .expect("Bob send WebRTC answer");

    timeout(Duration::from_secs(8), async {
        loop {
            if let Some(NetworkEvent::RtcSignalReceived {
                from_peer_id,
                data,
                ..
            }) = alice_rx.recv().await
            {
                assert_eq!(from_peer_id, kp_bob.peer_id());
                assert_eq!(data["description"]["type"], "answer");
                break;
            }
        }
    })
    .await
    .expect("Alice did not receive WebRTC SDP answer");

    // 2. Alice sends an Ed25519-signed chat message over Direct DM AND Gossipsub password-room topic
    let dm_event = kp_alice
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "evt_dm_p2p_01".into(),
            kind: EventKind::ChatMessage,
            community_id: None,
            channel_id: Some("dm".into()),
            author_peer_id: kp_alice.peer_id().into(),
            author_public_key_hex: kp_alice.public_key_hex().into(),
            ts: now_ms(),
            payload: json!({
                "id": "m_dm_01",
                "toPeerId": kp_bob.peer_id(),
                "name": "Alice",
                "color": "#5865f2",
                "avatar": null,
                "text": "DM criptografada sem servidor central!",
                "image": null,
                "audio": null,
                "file": null,
                "replyTo": null
            }),
        })
        .unwrap();

    alice
        .send_direct(
            kp_bob.peer_id().to_string(),
            DirectRequest::SignedEvent {
                event: dm_event.clone(),
            },
        )
        .await
        .expect("Alice send direct DM");

    // Allow gossipsub subscription propagation then publish to password room topic
    tokio::time::sleep(Duration::from_millis(350)).await;
    let room_event = kp_alice
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "evt_room_p2p_01".into(),
            kind: EventKind::ChatMessage,
            community_id: Some(pw_room.room_id.clone()),
            channel_id: Some("geral".into()),
            author_peer_id: kp_alice.peer_id().into(),
            author_public_key_hex: kp_alice.public_key_hex().into(),
            ts: now_ms(),
            payload: json!({
                "id": "m_room_01",
                "toPeerId": null,
                "name": "Alice",
                "color": "#5865f2",
                "avatar": null,
                "text": "Olá sala por senha P2P!",
                "image": null,
                "audio": null,
                "file": null,
                "replyTo": null
            }),
        })
        .unwrap();

    alice
        .publish_gossip(
            pw_room.gossip_topic.clone(),
            GossipPayload::Event {
                event: room_event.clone(),
            },
        )
        .await
        .expect("Alice publish password room gossip");

    // Bob must receive BOTH signed messages and cryptographically verify them
    timeout(Duration::from_secs(10), async {
        let mut got_dm = false;
        let mut got_room = false;
        while !(got_dm && got_room) {
            if let Some(NetworkEvent::SignedEventReceived { event, .. }) = bob_rx.recv().await {
                assert!(verify_signed_event(&event), "Ed25519 signature must verify");
                if event.event_id == "evt_dm_p2p_01" {
                    assert_eq!(event.payload["text"], "DM criptografada sem servidor central!");
                    got_dm = true;
                } else if event.event_id == "evt_room_p2p_01" {
                    assert_eq!(event.payload["text"], "Olá sala por senha P2P!");
                    got_room = true;
                }
            }
        }
    })
    .await
    .expect("Bob did not receive both DM and password-room signed events");

    // 3. Diagnostics verify direct P2P connection and Relay ON by default with optimal limits
    let diag = alice.get_diagnostics(None, None).await.expect("diagnostics");
    assert_eq!(diag.connected_peers_count, 1);
    assert_eq!(diag.direct_connections, 1);
    assert!(diag.relay_opt_in.enabled);
    assert_eq!(diag.relay_opt_in.max_circuits, 16);
    assert_eq!(diag.relay_opt_in.max_bandwidth_kbps, 4096);

    alice.shutdown().await;
    bob.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn late_joining_peer_in_password_room_receives_existing_peer_presence_immediately() {
    use ridisc_core::protocol::SignablePresencePayload;

    let kp_alice = IdentityKeypair::generate();
    let kp_bob = IdentityKeypair::generate();
    let pw_room = derive_password_room("sala-late-joiner-test-2026").unwrap();

    // Alice is ALREADY inside the password room before Bob enters
    let cfg_alice = NodeConfig {
        listen_addrs: vec![
            "/ip4/127.0.0.1/udp/0/quic-v1".into(),
            "/ip4/127.0.0.1/tcp/0".into(),
        ],
        bootstrap_addrs: vec![],
        initial_topics: vec![pw_room.gossip_topic.clone()],
        enable_mdns: false,
        relay_config: RelayConfig::default(),
    };
    // Bob starts in the Hub (NOT subscribed to the room topic yet)
    let cfg_bob = NodeConfig {
        listen_addrs: vec![
            "/ip4/127.0.0.1/udp/0/quic-v1".into(),
            "/ip4/127.0.0.1/tcp/0".into(),
        ],
        bootstrap_addrs: vec![],
        initial_topics: vec![],
        enable_mdns: false,
        relay_config: RelayConfig::default(),
    };

    let (alice, mut alice_rx) = P2PNode::spawn(&kp_alice, cfg_alice).expect("spawn alice");
    let (bob, mut bob_rx) = P2PNode::spawn(&kp_bob, cfg_bob).expect("spawn bob");

    let alice_payload = SignablePresencePayload {
        version: PROTOCOL_VERSION,
        peer_id: kp_alice.peer_id().to_string(),
        public_key_hex: kp_alice.public_key_hex().to_string(),
        name: "Alice".into(),
        color: "#5865f2".into(),
        avatar: None,
        community_id: Some(pw_room.room_id.clone()),
        voice_channel: Some("voz-principal".into()),
        muted: false,
        deafened: false,
        screen_sharing: false,
        mic_available: true,
        state_seq: 5,
        ts: now_ms(),
    };
    let alice_sig = kp_alice
        .sign_presence(&alice_payload)
        .expect("sign alice presence");

    alice
        .announce_room_presence(pw_room.gossip_topic.clone(), alice_payload, alice_sig)
        .await
        .expect("alice announce room presence");

    let alice_addr = timeout(Duration::from_secs(5), async {
        loop {
            if let Some(NetworkEvent::Listening { addr }) = alice_rx.recv().await {
                if addr.contains("/quic-v1/") || addr.contains("/tcp/") {
                    return addr;
                }
            }
        }
    })
    .await
    .expect("Alice failed to bind");

    bob.dial(alice_addr).await.expect("Bob dial Alice");

    timeout(Duration::from_secs(8), async {
        loop {
            if let Some(NetworkEvent::PeerConnected { peer_id, .. }) = bob_rx.recv().await {
                if peer_id == kp_alice.peer_id() {
                    break;
                }
            }
        }
    })
    .await
    .expect("Bob failed to connect to Alice");

    // Now Bob types the password and joins the room later
    bob.join_room_rendezvous(pw_room.gossip_topic.clone()).await;

    // Alice's gossipsub::Event::Subscribed handler MUST immediately push her room presence to Bob!
    timeout(Duration::from_secs(8), async {
        loop {
            if let Some(NetworkEvent::PresenceReceived { presence }) = bob_rx.recv().await {
                if presence.peer_id == kp_alice.peer_id()
                    && presence.community_id.as_deref() == Some(pw_room.room_id.as_str())
                {
                    assert_eq!(presence.name, "Alice");
                    assert_eq!(presence.voice_channel.as_deref(), Some("voz-principal"));
                    assert_eq!(presence.state_seq, 5);
                    break;
                }
            }
        }
    })
    .await
    .expect("Bob did not receive Alice's room presence after late join");

    alice.shutdown().await;
    bob.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dm_109_char_channel_id_typing_and_offline_send_direct_regression() {
    let kp_alice = IdentityKeypair::generate();
    let kp_bob = IdentityKeypair::generate();
    let kp_offline = IdentityKeypair::generate();

    let (first, second) = if kp_alice.peer_id() < kp_bob.peer_id() {
        (kp_alice.peer_id(), kp_bob.peer_id())
    } else {
        (kp_bob.peer_id(), kp_alice.peer_id())
    };
    let dm_channel_id = format!("dm_{first}__{second}");
    assert_eq!(dm_channel_id.len(), 109);

    let cfg = NodeConfig {
        listen_addrs: vec![
            "/ip4/127.0.0.1/udp/0/quic-v1".into(),
            "/ip4/127.0.0.1/tcp/0".into(),
        ],
        bootstrap_addrs: vec![],
        initial_topics: vec![],
        enable_mdns: false,
        relay_config: RelayConfig::default(),
    };

    let (alice, mut alice_rx) = P2PNode::spawn(&kp_alice, cfg.clone()).expect("spawn alice");
    let (bob, mut bob_rx) = P2PNode::spawn(&kp_bob, cfg).expect("spawn bob");

    // 1. Sending DirectRequest to a disconnected/offline peer MUST return Err immediately
    //    so commands.rs enqueues it in SQLite outbox!
    let offline_dm = kp_alice
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "evt_dm_offline_01".into(),
            kind: EventKind::ChatMessage,
            community_id: None,
            channel_id: Some(dm_channel_id.clone()),
            author_peer_id: kp_alice.peer_id().into(),
            author_public_key_hex: kp_alice.public_key_hex().into(),
            ts: now_ms(),
            payload: json!({
                "id": "m_dm_offline_01",
                "toPeerId": kp_offline.peer_id(),
                "name": "Alice",
                "color": "#5865f2",
                "avatar": null,
                "text": "Offline queued DM",
                "image": null,
                "audio": null,
                "file": null,
                "replyTo": null
            }),
        })
        .unwrap();
    let offline_err = alice
        .send_direct(
            kp_offline.peer_id().to_string(),
            DirectRequest::SignedEvent { event: offline_dm },
        )
        .await;
    assert!(
        offline_err.is_err(),
        "send_direct to disconnected peer must fail so outbox queues it"
    );

    // 2. Connect Alice & Bob directly
    let alice_addr = timeout(Duration::from_secs(5), async {
        loop {
            if let Some(NetworkEvent::Listening { addr }) = alice_rx.recv().await {
                if addr.contains("/quic-v1/") || addr.contains("/tcp/") {
                    return addr;
                }
            }
        }
    })
    .await
    .expect("Alice listen");

    bob.dial(alice_addr).await.expect("Bob dial Alice");

    timeout(Duration::from_secs(10), async {
        let mut alice_connected = false;
        let mut bob_connected = false;
        while !(alice_connected && bob_connected) {
            tokio::select! {
                Some(ev) = alice_rx.recv(), if !alice_connected => {
                    if let NetworkEvent::PeerConnected { peer_id, .. } = ev {
                        if peer_id == kp_bob.peer_id() {
                            alice_connected = true;
                        }
                    }
                }
                Some(ev) = bob_rx.recv(), if !bob_connected => {
                    if let NetworkEvent::PeerConnected { peer_id, .. } = ev {
                        if peer_id == kp_alice.peer_id() {
                            bob_connected = true;
                        }
                    }
                }
            }
        }
    })
    .await
    .expect("Connect Alice and Bob");

    // 3. Alice sends real 109-char dm_<PeerA>__<PeerB> SignedEvent + Typing over direct protocol
    let dm_event = kp_alice
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "evt_dm_109_p2p".into(),
            kind: EventKind::ChatMessage,
            community_id: None,
            channel_id: Some(dm_channel_id.clone()),
            author_peer_id: kp_alice.peer_id().into(),
            author_public_key_hex: kp_alice.public_key_hex().into(),
            ts: now_ms(),
            payload: json!({
                "id": "m_dm_109_p2p",
                "toPeerId": kp_bob.peer_id(),
                "name": "Alice",
                "color": "#5865f2",
                "avatar": null,
                "text": "DM real com channelId de 109 caracteres!",
                "image": null,
                "audio": null,
                "file": null,
                "replyTo": null
            }),
        })
        .unwrap();

    alice
        .send_direct(
            kp_bob.peer_id().to_string(),
            DirectRequest::SignedEvent {
                event: dm_event.clone(),
            },
        )
        .await
        .expect("Alice send 109-char DM");

    alice
        .send_direct(
            kp_bob.peer_id().to_string(),
            DirectRequest::Typing {
                channel_id: dm_channel_id.clone(),
                community_id: None,
                name: "Alice".into(),
                typing: true,
                ts: now_ms(),
            },
        )
        .await
        .expect("Alice send DM typing");

    // 4. Bob receives BOTH, validates with validate_chat_message + apply_signed_event,
    //    and confirms Typing preserved the full 109-char case-sensitive dm_ channel_id!
    let bob_storage = Storage::open_in_memory().unwrap();
    timeout(Duration::from_secs(10), async {
        let mut got_dm = false;
        let mut got_typing = false;
        while !(got_dm && got_typing) {
            match bob_rx.recv().await {
                Some(NetworkEvent::SignedEventReceived { event, .. })
                    if event.event_id == "evt_dm_109_p2p" =>
                {
                    assert!(verify_signed_event(&event));
                    assert_eq!(event.channel_id.as_deref(), Some(dm_channel_id.as_str()));
                    let applied = apply_signed_event(&bob_storage, &event, now_ms(), true)
                        .expect("apply_signed_event must accept 109-char DM channel_id");
                    match applied {
                        AppliedEvent::ChatMessage(msg) => {
                            validate_chat_message(&msg)
                                .expect("validate_chat_message must accept 109-char DM channel_id");
                            assert_eq!(msg.channel_id, dm_channel_id);
                            assert_eq!(msg.text, "DM real com channelId de 109 caracteres!");
                            got_dm = true;
                        }
                        other => panic!("Expected ChatMessage, got {:?}", other),
                    }
                }
                Some(NetworkEvent::TypingReceived {
                    peer_id,
                    channel_id,
                    typing,
                    ..
                }) => {
                    assert_eq!(peer_id, kp_alice.peer_id());
                    assert!(typing);
                    assert_eq!(
                        channel_id, dm_channel_id,
                        "DM Typing must NOT truncate or lowercase dm_ channel_id"
                    );
                    got_typing = true;
                }
                Some(_) => {}
                None => panic!("bob_rx closed unexpectedly"),
            }
        }
    })
    .await
    .expect("Bob must receive both 109-char DM message and untruncated DM typing");

    alice.shutdown().await;
    bob.shutdown().await;
}

#[tokio::test]
async fn two_offline_lan_nodes_exchange_encrypted_rendezvous_packets_with_topic_isolation_and_refcounting() {
    let kp_owner = IdentityKeypair::generate();
    let kp_guest = IdentityKeypair::generate();

    // Zero bootstrap addresses = 100% offline LAN-only libp2p environment
    let cfg = NodeConfig {
        listen_addrs: vec![
            "/ip4/127.0.0.1/udp/0/quic-v1".into(),
            "/ip4/127.0.0.1/tcp/0".into(),
        ],
        bootstrap_addrs: vec![],
        initial_topics: vec![],
        enable_mdns: false,
        relay_config: RelayConfig::default(),
    };

    let (owner, mut owner_rx) = P2PNode::spawn(&kp_owner, cfg.clone()).expect("spawn owner");
    let (guest, mut guest_rx) = P2PNode::spawn(&kp_guest, cfg).expect("spawn guest");

    let owner_addr = timeout(Duration::from_secs(5), async {
        loop {
            if let Some(NetworkEvent::Listening { addr }) = owner_rx.recv().await {
                if addr.contains("/quic-v1/") || addr.contains("/tcp/") {
                    return addr;
                }
            }
        }
    })
    .await
    .expect("owner listen");

    guest.dial(owner_addr).await.expect("guest dial owner");

    timeout(Duration::from_secs(10), async {
        let mut owner_ok = false;
        let mut guest_ok = false;
        while !(owner_ok && guest_ok) {
            tokio::select! {
                Some(ev) = owner_rx.recv(), if !owner_ok => {
                    if let NetworkEvent::PeerConnected { peer_id, .. } = ev {
                        if peer_id == kp_guest.peer_id() {
                            owner_ok = true;
                        }
                    }
                }
                Some(ev) = guest_rx.recv(), if !guest_ok => {
                    if let NetworkEvent::PeerConnected { peer_id, .. } = ev {
                        if peer_id == kp_owner.peer_id() {
                            guest_ok = true;
                        }
                    }
                }
            }
        }
    })
    .await
    .expect("connect owner and guest offline");

    // 1. Validation rejects arbitrary topics and oversized payloads
    assert!(owner.subscribe_rendezvous("invalid/topic/xyz".into()).await.is_err());
    assert!(guest
        .publish_rendezvous("ridisc/r2/abcdef0123456789abcdef0123456789".into(), "A".repeat(40_000))
        .await
        .is_err());

    let lobby_topic = "ridisc/r2/0123456789abcdef0123456789abcdef".to_string();
    let other_topic = "ridisc/r2/fedcba9876543210fedcba9876543210".to_string();
    let payload_1 = "ZW5jcnlwdGVkLXByb2JlLTE=".to_string();
    let payload_2 = "ZW5jcnlwdGVkLXByb2JlLTI=".to_string();
    let payload_other = "b3RoZXItdG9waWMtcGF5bG9hZA==".to_string();

    // 2. Owner subscribes twice (refcount = 2); Guest publishes -> Owner receives immediately!
    owner
        .subscribe_rendezvous(lobby_topic.clone())
        .await
        .expect("subscribe 1");
    owner
        .subscribe_rendezvous(lobby_topic.clone())
        .await
        .expect("subscribe 2");
    tokio::time::sleep(Duration::from_millis(60)).await;

    let sent = guest
        .publish_rendezvous(lobby_topic.clone(), payload_1.clone())
        .await
        .expect("publish 1");
    assert!(sent >= 1, "must push directly to connected LAN peer");

    timeout(Duration::from_secs(5), async {
        loop {
            if let Some(NetworkEvent::RendezvousPacketReceived {
                from_peer_id,
                topic,
                payload_b64,
            }) = owner_rx.recv().await
            {
                if from_peer_id == kp_guest.peer_id()
                    && topic == lobby_topic
                    && payload_b64 == payload_1
                {
                    break;
                }
            }
        }
    })
    .await
    .expect("owner must receive encrypted rendezvous packet over native libp2p");

    // 3. Unsubscribing once leaves refcount = 1 -> STILL receives packets on lobby_topic,
    //    while packets for unsubscribed `other_topic` MUST be silently dropped!
    owner
        .unsubscribe_rendezvous(lobby_topic.clone())
        .await
        .expect("unsubscribe 1");
    tokio::time::sleep(Duration::from_millis(40)).await;

    let _ = guest
        .publish_rendezvous(other_topic.clone(), payload_other)
        .await
        .expect("publish other");
    let _ = guest
        .publish_rendezvous(lobby_topic.clone(), payload_2.clone())
        .await
        .expect("publish 2");

    timeout(Duration::from_secs(5), async {
        loop {
            if let Some(NetworkEvent::RendezvousPacketReceived {
                from_peer_id,
                topic,
                payload_b64,
            }) = owner_rx.recv().await
            {
                assert_ne!(
                    topic, other_topic,
                    "unsubscribed topic must never leak to application events"
                );
                if from_peer_id == kp_guest.peer_id()
                    && topic == lobby_topic
                    && payload_b64 == payload_2
                {
                    break;
                }
            }
        }
    })
    .await
    .expect("refcounted topic must remain active until final unsubscribe");

    // 4. Final unsubscribe drops refcount to 0 -> subsequent packets are ignored cleanly
    owner
        .unsubscribe_rendezvous(lobby_topic.clone())
        .await
        .expect("unsubscribe 2");
    tokio::time::sleep(Duration::from_millis(50)).await;

    let _ = guest
        .publish_rendezvous(lobby_topic.clone(), "YWZ0ZXItdW5zdWI=".to_string())
        .await
        .expect("publish after unsub");

    let unexpected = timeout(Duration::from_millis(350), async {
        loop {
            if let Some(NetworkEvent::RendezvousPacketReceived { topic, payload_b64, .. }) =
                owner_rx.recv().await
            {
                if topic == lobby_topic && payload_b64 == "YWZ0ZXItdW5zdWI=" {
                    return true;
                }
            }
        }
    })
    .await;
    assert!(
        unexpected.is_err(),
        "must not emit RendezvousPacketReceived after final unsubscribe"
    );

    owner.shutdown().await;
    guest.shutdown().await;
}
