use ridisc_core::canonical::{
    build_event_signing_bytes, build_invite_signing_bytes, canonical_stringify_value,
    derive_peer_id_from_public_key_hex,
};
use ridisc_core::identity::{
    compute_room_sync_proof, decrypt_identity_backup, derive_password_room,
    encrypt_identity_backup_with_iterations, protect_secret_bytes, unprotect_secret_bytes,
    verify_signed_event, verify_signed_invite, IdentityKeypair,
};
use ridisc_core::protocol::{
    ChannelKind, ChatAudioPayload, ChatFileMeta, ChatMessage, ChatReplyRef,
    EncryptedIdentityBackup, EventKind, FriendRecord, FriendStatus, InviteSignablePayload,
    MemberRole, ModerationAction, RelayConfig, SignedEvent, SignedEventBody,
    MAX_COMMUNITY_NAME_LENGTH, MAX_MESSAGE_AUDIO_LENGTH, MAX_MESSAGE_IMAGE_LENGTH, PROTOCOL_VERSION,
};
use ridisc_core::security::{
    is_valid_audio_data_url, is_valid_avatar_url, is_valid_image_data_url, validate_chat_message,
    validate_invite_payload, PeerRateLimiter, MAX_FILE_ID_LENGTH, MAX_FILE_MIME_LENGTH,
    MAX_FILE_NAME_LENGTH, MAX_REACTIONS_PER_MESSAGE,
};
use ridisc_core::storage::Storage;
use ridisc_core::sync::{
    apply_signed_event, list_authorized_sync_events, AppliedEvent, ChannelCreatePayload,
    ModeratePayload, RoleSetPayload,
};
use ridisc_core::{now_ms, CoreError};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::{Duration, Instant};

fn load_canonical_vectors() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/protocol/test-vectors/canonical-v1.json");
    let raw = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("Failed to read test vectors at {:?}: {}", path, e));
    serde_json::from_str(&raw).expect("Invalid JSON in canonical-v1.json")
}

#[test]
fn shared_canonical_v1_vectors_match_rust_byte_for_byte() {
    let v = load_canonical_vectors();

    // 1. Identity derivation (seed -> pubkey -> libp2p PeerId)
    let seed_hex = v["identity"]["seedHex"].as_str().unwrap();
    let expected_pub = v["identity"]["publicKeyHex"].as_str().unwrap();
    let expected_peer_id = v["identity"]["peerId"].as_str().unwrap();

    let kp = IdentityKeypair::from_seed_hex(seed_hex).unwrap();
    assert_eq!(kp.public_key_hex(), expected_pub);
    assert_eq!(kp.peer_id(), expected_peer_id);
    assert_eq!(
        derive_peer_id_from_public_key_hex(expected_pub).unwrap(),
        expected_peer_id
    );

    // 2. Canonical JSON serialization
    let canonical_out = canonical_stringify_value(&v["canonical"]["input"]).unwrap();
    assert_eq!(
        canonical_out,
        v["canonical"]["expectedJson"].as_str().unwrap()
    );
    assert_eq!(
        hex::encode(canonical_out.as_bytes()),
        v["canonical"]["expectedUtf8Hex"].as_str().unwrap()
    );

    // 3. Signed invite cross-language verification
    let invite_payload: InviteSignablePayload =
        serde_json::from_value(v["signedInvite"]["payload"].clone()).unwrap();
    let invite_signing_bytes = build_invite_signing_bytes(&invite_payload).unwrap();
    assert_eq!(
        String::from_utf8(invite_signing_bytes.clone()).unwrap(),
        v["signedInvite"]["signingBytesUtf8"].as_str().unwrap()
    );
    let rust_invite_sig = kp.sign_hex(&invite_signing_bytes);
    assert_eq!(
        rust_invite_sig,
        v["signedInvite"]["signatureHex"].as_str().unwrap()
    );

    let invite_code = v["signedInvite"]["inviteCode"].as_str().unwrap();
    let verified = verify_signed_invite(invite_code, invite_payload.issued_at + 1_000).unwrap();
    assert_eq!(verified.issuer_peer_id, expected_peer_id);
    assert_eq!(verified.community_id.as_deref(), Some("comm_demo_01"));

    // Expired invite must fail
    let expired_err = verify_signed_invite(invite_code, invite_payload.expires_at + 1);
    assert!(expired_err.is_err());

    // 4. Signed chat event cross-language verification
    let chat_body: SignedEventBody<Value> =
        serde_json::from_value(v["signedChatEvent"]["body"].clone()).unwrap();
    let chat_signing_bytes = build_event_signing_bytes(&chat_body).unwrap();
    assert_eq!(
        String::from_utf8(chat_signing_bytes.clone()).unwrap(),
        v["signedChatEvent"]["signingBytesUtf8"].as_str().unwrap()
    );
    let rust_chat_sig = kp.sign_hex(&chat_signing_bytes);
    assert_eq!(
        rust_chat_sig,
        v["signedChatEvent"]["signatureHex"].as_str().unwrap()
    );
    let signed_ev = kp.sign_event(chat_body).unwrap();
    assert!(verify_signed_event(&signed_ev));

    // 5. Decentralized Password Room HMAC-SHA256 derivation
    let pw = v["passwordRoom"]["password"].as_str().unwrap();
    let derived = derive_password_room(pw).unwrap();
    assert_eq!(derived.room_id, v["passwordRoom"]["roomId"].as_str().unwrap());
    assert_eq!(
        derived.gossip_topic,
        v["passwordRoom"]["gossipTopic"].as_str().unwrap()
    );
    assert_eq!(
        derived.room_key_hex,
        v["passwordRoom"]["roomKeyHex"].as_str().unwrap()
    );

    // 6. Cross-language encrypted identity backup (encrypted in JS Web Crypto, decrypted in Rust!)
    let backup: EncryptedIdentityBackup =
        serde_json::from_value(v["encryptedBackup"]["backup"].clone()).unwrap();
    let backup_pw = v["encryptedBackup"]["password"].as_str().unwrap();
    let (restored_kp, restored_profile) = decrypt_identity_backup(&backup, backup_pw).unwrap();
    assert_eq!(restored_kp.peer_id(), expected_peer_id);
    assert_eq!(restored_kp.seed_hex(), seed_hex);
    assert_eq!(restored_profile.name, "Alice");

    // Wrong password must fail
    assert!(decrypt_identity_backup(&backup, "wrong-password").is_err());

    // Rust -> Rust encrypt/decrypt roundtrip
    let re_encrypted =
        encrypt_identity_backup_with_iterations(&restored_kp, &restored_profile, "new-secret-99", 10_000)
            .unwrap();
    let (kp2, prof2) = decrypt_identity_backup(&re_encrypted, "new-secret-99").unwrap();
    assert_eq!(kp2.peer_id(), expected_peer_id);
    assert_eq!(prof2.name, "Alice");
}

#[test]
fn dpapi_secret_protection_roundtrip() {
    let secret = [0x42u8; 32];
    let (protected, dpapi_used) = protect_secret_bytes(&secret).unwrap();
    assert_ne!(protected.as_slice(), &secret);
    #[cfg(windows)]
    assert!(dpapi_used, "DPAPI must be active on Windows");

    let (unprotected, unprotect_dpapi) = unprotect_secret_bytes(&protected).unwrap();
    assert_eq!(unprotected.as_slice(), &secret);
    assert_eq!(dpapi_used, unprotect_dpapi);
}

#[test]
fn sqlite_crud_pagination_and_offline_outbox() {
    let storage = Storage::open_in_memory().unwrap();
    let (kp, profile, _) = storage.load_or_create_identity().unwrap();
    assert_eq!(kp.peer_id(), profile.peer_id);

    // Friends CRUD
    let friend = FriendRecord {
        peer_id: "12D3KooWFriendPeer000000000000000000000000000000001".into(),
        public_key_hex: "aa".repeat(32),
        handle: "bob_p2p".into(),
        name: "Bob".into(),
        note: String::new(),
        bio: String::new(),
        color: "#23a55a".into(),
        avatar: None,
        status: FriendStatus::Accepted,
        verified: true,
        known_addrs: vec!["/ip4/127.0.0.1/udp/4002/quic-v1".into()],
        online: false,
        last_seen: 1_700_000_000_000,
        updated_at: 1_700_000_000_000,
    };
    storage.upsert_friend(&friend).unwrap();
    let friends = storage.list_friends().unwrap();
    assert_eq!(friends.len(), 1);
    assert_eq!(friends[0].name, "Bob");

    // Messages + Pagination
    for i in 1..=15 {
        let msg = ChatMessage {
            id: format!("msg_{i:02}"),
            channel_id: "geral".into(),
            community_id: Some("comm_1".into()),
            peer_id: kp.peer_id().to_string(),
            to_peer_id: None,
            name: profile.name.clone(),
            color: profile.color.clone(),
            avatar: None,
            text: format!("Mensagem #{i}"),
            image: None,
            audio: None,
            file: None,
            reply_to: None,
            reactions: BTreeMap::new(),
            ts: 1_700_000_000_000 + i * 1_000,
            updated_at: None,
            deleted: None,
            signature_hex: None,
            verified: Some(true),
            pending_sync: Some(false),
        };
        storage.upsert_message(&msg).unwrap();
    }

    let page1 = storage
        .list_messages(kp.peer_id(), "geral", Some("comm_1"), None, None, 5)
        .unwrap();
    assert_eq!(page1.len(), 5);
    assert_eq!(page1[0].id, "msg_11");
    assert_eq!(page1[4].id, "msg_15");

    let page2 = storage
        .list_messages(kp.peer_id(), "geral", Some("comm_1"), None, Some(page1[0].ts), 5)
        .unwrap();
    assert_eq!(page2.len(), 5);
    assert_eq!(page2[0].id, "msg_06");
    assert_eq!(page2[4].id, "msg_10");

    // Outbox offline queue
    let outbox_id = storage
        .enqueue_outbox(Some(&friend.peer_id), None, "{\"hello\":true}")
        .unwrap();
    let queued = storage.list_outbox_for_peer(&friend.peer_id).unwrap();
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].id, outbox_id);
    storage.remove_outbox_item(outbox_id).unwrap();
    assert!(storage.list_outbox_for_peer(&friend.peer_id).unwrap().is_empty());

    // Relay default must be TRUE with optimal preset (16 circuits, 4096 kbps)
    let default_relay = storage.load_relay_config().unwrap();
    assert!(default_relay.enabled);
    assert_eq!(default_relay.max_circuits, 16);
    assert_eq!(default_relay.max_bandwidth_kbps, 4096);
    let updated_relay = storage
        .save_relay_config(RelayConfig {
            enabled: true,
            max_circuits: 999, // clamped to 64
            max_bandwidth_kbps: 10, // clamped to 64
        })
        .unwrap();
    assert!(updated_relay.enabled);
    assert_eq!(updated_relay.max_circuits, 64);
    assert_eq!(updated_relay.max_bandwidth_kbps, 64);
}

#[test]
fn crdt_rbac_and_anti_replay_enforcement() {
    let storage = Storage::open_in_memory().unwrap();
    let owner = IdentityKeypair::generate();
    let admin = IdentityKeypair::generate();
    let member = IdentityKeypair::generate();
    let now = now_ms();

    storage
        .upsert_community(
            "comm_rbac",
            "Comunidade Segura",
            "Teste RBAC",
            owner.peer_id(),
            owner.public_key_hex(),
            false,
            "/ridisc/community/v1/comm_rbac",
            now,
            now,
        )
        .unwrap();

    // Unauthorized member attempts to create a channel -> MUST FAIL
    let unauth_ch = member
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "evt_unauth_ch".into(),
            kind: EventKind::ChannelCreate,
            community_id: Some("comm_rbac".into()),
            channel_id: None,
            author_peer_id: member.peer_id().into(),
            author_public_key_hex: member.public_key_hex().into(),
            ts: now,
            payload: serde_json::to_value(ChannelCreatePayload {
                id: "hacked".into(),
                name: "hacked".into(),
                kind: ChannelKind::Text,
            })
            .unwrap(),
        })
        .unwrap();
    let res = apply_signed_event(&storage, &unauth_ch, now, true);
    assert!(matches!(res, Err(CoreError::Unauthorized(_))));

    // Owner promotes admin -> MUST SUCCEED
    let promote_admin = owner
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "evt_promote_admin".into(),
            kind: EventKind::RoleSet,
            community_id: Some("comm_rbac".into()),
            channel_id: None,
            author_peer_id: owner.peer_id().into(),
            author_public_key_hex: owner.public_key_hex().into(),
            ts: now + 10,
            payload: serde_json::to_value(RoleSetPayload {
                target_peer_id: admin.peer_id().into(),
                target_public_key_hex: admin.public_key_hex().into(),
                target_name: "AdminUser".into(),
                role: MemberRole::Admin,
            })
            .unwrap(),
        })
        .unwrap();
    assert!(matches!(
        apply_signed_event(&storage, &promote_admin, now + 10, true).unwrap(),
        AppliedEvent::RoleUpdated { .. }
    ));

    // Replaying exact same event_id -> Duplicate
    assert!(matches!(
        apply_signed_event(&storage, &promote_admin, now + 15, true).unwrap(),
        AppliedEvent::Duplicate
    ));

    // Admin creates a new voice channel -> MUST SUCCEED
    let admin_ch = admin
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "evt_admin_ch".into(),
            kind: EventKind::ChannelCreate,
            community_id: Some("comm_rbac".into()),
            channel_id: None,
            author_peer_id: admin.peer_id().into(),
            author_public_key_hex: admin.public_key_hex().into(),
            ts: now + 20,
            payload: serde_json::to_value(ChannelCreatePayload {
                id: "squad-1".into(),
                name: "squad-1".into(),
                kind: ChannelKind::Voice,
            })
            .unwrap(),
        })
        .unwrap();
    assert!(matches!(
        apply_signed_event(&storage, &admin_ch, now + 20, true).unwrap(),
        AppliedEvent::ChannelCreated(_)
    ));

    // Admin bans member -> MUST SUCCEED
    let ban_ev = admin
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "evt_ban_member".into(),
            kind: EventKind::MemberModerate,
            community_id: Some("comm_rbac".into()),
            channel_id: None,
            author_peer_id: admin.peer_id().into(),
            author_public_key_hex: admin.public_key_hex().into(),
            ts: now + 30,
            payload: serde_json::to_value(ModeratePayload {
                target_peer_id: member.peer_id().into(),
                action: ModerationAction::Ban,
                reason: "Spam".into(),
                expires_at: None,
            })
            .unwrap(),
        })
        .unwrap();
    assert!(matches!(
        apply_signed_event(&storage, &ban_ev, now + 30, true).unwrap(),
        AppliedEvent::MemberModerated(_)
    ));

    // Banned member tries to send message -> REJECTED
    let banned_msg = member
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "evt_banned_chat".into(),
            kind: EventKind::ChatMessage,
            community_id: Some("comm_rbac".into()),
            channel_id: Some("geral".into()),
            author_peer_id: member.peer_id().into(),
            author_public_key_hex: member.public_key_hex().into(),
            ts: now + 40,
            payload: json!({
                "id": "m_banned",
                "toPeerId": null,
                "name": "Spammer",
                "color": "#ed4245",
                "avatar": null,
                "text": "Should be blocked",
                "image": null,
                "audio": null,
                "file": null,
                "replyTo": null
            }),
        })
        .unwrap();
    assert!(matches!(
        apply_signed_event(&storage, &banned_msg, now + 40, true),
        Err(CoreError::Unauthorized(_))
    ));

    // Tampered signature -> REJECTED with Crypto error
    let mut tampered: SignedEvent<Value> = admin_ch.clone();
    tampered.event_id = "evt_tampered".into();
    assert!(matches!(
        apply_signed_event(&storage, &tampered, now + 50, true),
        Err(CoreError::Crypto(_))
    ));

    // Future clock drift (+10 min) -> REJECTED
    let future_ev = owner
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "evt_future".into(),
            kind: EventKind::ChannelCreate,
            community_id: Some("comm_rbac".into()),
            channel_id: None,
            author_peer_id: owner.peer_id().into(),
            author_public_key_hex: owner.public_key_hex().into(),
            ts: now + 10 * 60 * 1000,
            payload: serde_json::to_value(ChannelCreatePayload {
                id: "future".into(),
                name: "future".into(),
                kind: ChannelKind::Text,
            })
            .unwrap(),
        })
        .unwrap();
    assert!(matches!(
        apply_signed_event(&storage, &future_ev, now, true),
        Err(CoreError::Validation(_))
    ));
}

#[test]
fn peer_rate_limiter_enforces_burst_and_refill() {
    let mut limiter = PeerRateLimiter::new(3.0, 1.0);
    let t0 = Instant::now();
    assert!(limiter.allow_at("peerA", 1.0, t0));
    assert!(limiter.allow_at("peerA", 1.0, t0));
    assert!(limiter.allow_at("peerA", 1.0, t0));
    assert!(!limiter.allow_at("peerA", 1.0, t0)); // burst exhausted

    // Independent peer unaffected
    assert!(limiter.allow_at("peerB", 1.0, t0));

    // After 1.1s, 1 token refilled
    let t1 = t0 + Duration::from_millis(1100);
    assert!(limiter.allow_at("peerA", 1.0, t1));
    assert!(!limiter.allow_at("peerA", 1.0, t1));

    // Flood of 5000 distinct peer IDs stays bounded and does not panic/OOM
    for i in 0..5000 {
        assert!(limiter.allow_at(&format!("flood_peer_{i}"), 1.0, t1));
    }
}

#[test]
fn sync_request_isolates_dms_and_enforces_password_room_proof_and_blocks() {
    let storage = Storage::open_in_memory().unwrap();
    let alice = IdentityKeypair::generate();
    let bob = IdentityKeypair::generate();
    let charlie = IdentityKeypair::generate();
    let eve = IdentityKeypair::generate();
    let now = now_ms();

    // Seed password room on Alice's storage
    let pw = derive_password_room("senha-ultra-secreta-2026").unwrap();
    storage
        .upsert_community(
            &pw.room_id,
            "Sala Secreta",
            "",
            alice.peer_id(),
            alice.public_key_hex(),
            true,
            &pw.gossip_topic,
            now,
            now,
        )
        .unwrap();

    // 1. Record DM Alice -> Bob
    let dm_bob = alice
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "evt_dm_bob".into(),
            kind: EventKind::ChatMessage,
            community_id: None,
            channel_id: Some("dm".into()),
            author_peer_id: alice.peer_id().into(),
            author_public_key_hex: alice.public_key_hex().into(),
            ts: now + 10,
            payload: json!({
                "id": "m_dm_bob",
                "toPeerId": bob.peer_id(),
                "name": "Alice",
                "color": "#5865f2",
                "avatar": null,
                "text": "Segredo para Bob",
                "image": null,
                "audio": null,
                "file": null,
                "replyTo": null
            }),
        })
        .unwrap();
    apply_signed_event(&storage, &dm_bob, now + 10, true).unwrap();

    // 2. Record DM Alice -> Charlie (must NEVER be returned to Bob or Eve!)
    let dm_charlie = alice
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "evt_dm_charlie".into(),
            kind: EventKind::ChatMessage,
            community_id: None,
            channel_id: Some("dm".into()),
            author_peer_id: alice.peer_id().into(),
            author_public_key_hex: alice.public_key_hex().into(),
            ts: now + 20,
            payload: json!({
                "id": "m_dm_charlie",
                "toPeerId": charlie.peer_id(),
                "name": "Alice",
                "color": "#5865f2",
                "avatar": null,
                "text": "Segredo privado para Charlie",
                "image": null,
                "audio": null,
                "file": null,
                "replyTo": null
            }),
        })
        .unwrap();
    apply_signed_event(&storage, &dm_charlie, now + 20, true).unwrap();

    // 3. Record password-room message
    let room_msg = alice
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "evt_pw_room_msg".into(),
            kind: EventKind::ChatMessage,
            community_id: Some(pw.room_id.clone()),
            channel_id: Some("geral".into()),
            author_peer_id: alice.peer_id().into(),
            author_public_key_hex: alice.public_key_hex().into(),
            ts: now + 30,
            payload: json!({
                "id": "m_pw_room",
                "toPeerId": null,
                "name": "Alice",
                "color": "#5865f2",
                "avatar": null,
                "text": "Mensagem interna da sala por senha",
                "image": null,
                "audio": null,
                "file": null,
                "replyTo": null
            }),
        })
        .unwrap();
    apply_signed_event(&storage, &room_msg, now + 30, true).unwrap();

    // Earlier traffic for other conversations must not consume Bob's page.
    let unrelated = serde_json::to_string(&dm_charlie).unwrap();
    for i in 0..501 {
        storage.insert_event_log(
            &format!("prior_{i}"), dm_charlie.kind.as_str(), None, Some("dm"),
            alice.peer_id(), now - 1, &unrelated,
        ).unwrap();
    }

    // Bob syncs DMs: MUST only receive evt_dm_bob, NEVER evt_dm_charlie
    let bob_dms =
        list_authorized_sync_events(&storage, alice.peer_id(), bob.peer_id(), None, 0, None, 200)
            .unwrap();
    assert_eq!(bob_dms.len(), 1);
    assert_eq!(bob_dms[0].event_id, "evt_dm_bob");

    // Eve (unknown peer) syncs DMs: MUST receive 0 events
    let eve_dms =
        list_authorized_sync_events(&storage, alice.peer_id(), eve.peer_id(), None, 0, None, 200)
            .unwrap();
    assert!(eve_dms.is_empty());

    // Eve tries to sync password room without proof -> MUST FAIL
    assert!(matches!(
        list_authorized_sync_events(
            &storage,
            alice.peer_id(),
            eve.peer_id(),
            Some(&pw.room_id),
            0,
            None,
            200
        ),
        Err(CoreError::Unauthorized(_))
    ));

    // Eve tries with forged proof -> MUST FAIL
    assert!(matches!(
        list_authorized_sync_events(
            &storage,
            alice.peer_id(),
            eve.peer_id(),
            Some(&pw.room_id),
            0,
            Some("deadbeef"),
            200
        ),
        Err(CoreError::Unauthorized(_))
    ));

    // Bob computes valid HMAC proof from the shared password's gossip_topic -> MUST SUCCEED
    let valid_proof = compute_room_sync_proof(&pw.gossip_topic, bob.peer_id(), alice.peer_id()).unwrap();
    let room_events = list_authorized_sync_events(
        &storage,
        alice.peer_id(),
        bob.peer_id(),
        Some(&pw.room_id),
        0,
        Some(&valid_proof),
        200,
    )
    .unwrap();
    assert_eq!(room_events.len(), 1);
    assert_eq!(room_events[0].event_id, "evt_pw_room_msg");

    // Block Bob -> subsequent sync MUST FAIL unconditionally
    storage
        .upsert_friend(&FriendRecord {
            peer_id: bob.peer_id().into(),
            public_key_hex: bob.public_key_hex().into(),
            handle: String::new(),
            name: "Bob".into(),
            note: String::new(),
            bio: String::new(),
            color: "#ed4245".into(),
            avatar: None,
            status: FriendStatus::Blocked,
            verified: false,
            known_addrs: vec![],
            online: false,
            last_seen: now,
            updated_at: now,
        })
        .unwrap();
    assert!(matches!(
        list_authorized_sync_events(&storage, alice.peer_id(), bob.peer_id(), None, 0, None, 200),
        Err(CoreError::Unauthorized(_))
    ));
    assert!(matches!(
        list_authorized_sync_events(
            &storage,
            alice.peer_id(),
            bob.peer_id(),
            Some(&pw.room_id),
            0,
            Some(&valid_proof),
            200
        ),
        Err(CoreError::Unauthorized(_))
    ));
}

#[test]
fn validate_chat_message_rejects_malformed_fields() {
    let base = ChatMessage {
        id: "m_1".into(),
        channel_id: "geral".into(),
        community_id: None,
        peer_id: "12D3KooWTest".into(),
        to_peer_id: None,
        name: "Alice".into(),
        color: "#5865f2".into(),
        avatar: None,
        text: "ok".into(),
        image: None,
        audio: None,
        file: None,
        reply_to: None,
        reactions: BTreeMap::new(),
        ts: 1_700_000_000_000,
        updated_at: None,
        deleted: None,
        signature_hex: None,
        verified: Some(true),
        pending_sync: Some(false),
    };
    assert!(validate_chat_message(&base).is_ok());

    let mut bad_color = base.clone();
    bad_color.color = "javascript:alert(1)".into();
    assert!(validate_chat_message(&bad_color).is_err());

    let mut bad_name = base.clone();
    bad_name.name = "12345678901234567".into(); // 17 chars > 16
    assert!(validate_chat_message(&bad_name).is_err());

    let mut bad_svg = base.clone();
    bad_svg.image = Some("data:image/svg+xml;base64,PHN2Zz4=".into());
    assert!(validate_chat_message(&bad_svg).is_err());

    let mut bad_audio = base.clone();
    bad_audio.audio = Some(ChatAudioPayload {
        data_url: "data:audio/webm;base64,AAAA".into(),
        duration: -1.0,
        peaks: vec![0.5],
    });
    assert!(validate_chat_message(&bad_audio).is_err());

    // Valid voice note with percentage peaks (12..100 as emitted by frontend recorder)
    let mut ok_audio = base.clone();
    ok_audio.text = String::new();
    ok_audio.audio = Some(ChatAudioPayload {
        data_url: "data:audio/webm;codecs=opus;base64,GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibQ==".into(),
        duration: 4.2,
        peaks: vec![12.0, 45.0, 88.0, 100.0, 24.0],
    });
    assert!(validate_chat_message(&ok_audio).is_ok());

    // Valid 4 GiB file metadata passes, 4 GiB + 1 is rejected
    let mut ok_file_4g = base.clone();
    ok_file_4g.file = Some(ridisc_core::protocol::ChatFileMeta {
        id: "f_4g".into(),
        name: "archive.iso".into(),
        size: ridisc_core::protocol::MAX_FILE_SIZE_BYTES,
        mime: "application/octet-stream".into(),
        owner_peer_id: "12D3KooWTest".into(),
    });
    assert!(validate_chat_message(&ok_file_4g).is_ok());

    let mut bad_file_over_4g = ok_file_4g.clone();
    bad_file_over_4g.file.as_mut().unwrap().size = ridisc_core::protocol::MAX_FILE_SIZE_BYTES + 1;
    assert!(validate_chat_message(&bad_file_over_4g).is_err());
}

#[test]
fn dm_channel_id_109_chars_passes_validation_and_apply_signed_event() {
    let storage = Storage::open_in_memory().unwrap();
    let alice = IdentityKeypair::generate();
    let bob = IdentityKeypair::generate();
    let now = now_ms();

    let (first, second) = if alice.peer_id() < bob.peer_id() {
        (alice.peer_id(), bob.peer_id())
    } else {
        (bob.peer_id(), alice.peer_id())
    };
    let dm_channel_id = format!("dm_{first}__{second}");
    assert_eq!(
        dm_channel_id.len(),
        109,
        "Standard Ed25519 PeerId pair DM channel id must be 109 chars"
    );

    let dm_msg = ChatMessage {
        id: "m_dm_real_109".into(),
        channel_id: dm_channel_id.clone(),
        community_id: None,
        peer_id: alice.peer_id().into(),
        to_peer_id: Some(bob.peer_id().into()),
        name: "Alice".into(),
        color: "#5865f2".into(),
        avatar: None,
        text: "Mensagem privada direta real".into(),
        image: None,
        audio: None,
        file: None,
        reply_to: None,
        reactions: BTreeMap::new(),
        ts: now,
        updated_at: None,
        deleted: None,
        signature_hex: None,
        verified: Some(true),
        pending_sync: Some(false),
    };
    assert!(validate_chat_message(&dm_msg).is_ok());

    // Normal channel > 64 chars must still be rejected
    let mut bad_normal_channel = dm_msg.clone();
    bad_normal_channel.channel_id = "c".repeat(65);
    assert!(validate_chat_message(&bad_normal_channel).is_err());

    // DM channel > 160 chars or with invalid chars must be rejected
    let mut bad_dm_long = dm_msg.clone();
    bad_dm_long.channel_id = format!("dm_{}", "a".repeat(158));
    assert!(validate_chat_message(&bad_dm_long).is_err());

    let mut bad_dm_chars = dm_msg.clone();
    bad_dm_chars.channel_id = format!("dm_{first} {second}");
    assert!(validate_chat_message(&bad_dm_chars).is_err());

    // Full signed event roundtrip through apply_signed_event
    let signed_dm = alice
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "evt_dm_real_109".into(),
            kind: EventKind::ChatMessage,
            community_id: None,
            channel_id: Some(dm_channel_id.clone()),
            author_peer_id: alice.peer_id().into(),
            author_public_key_hex: alice.public_key_hex().into(),
            ts: now,
            payload: json!({
                "id": "m_dm_real_109",
                "toPeerId": bob.peer_id(),
                "name": "Alice",
                "color": "#5865f2",
                "avatar": null,
                "text": "DM criptografada com channelId real de 109 chars!",
                "image": null,
                "audio": null,
                "file": null,
                "replyTo": null
            }),
        })
        .unwrap();

    let applied = apply_signed_event(&storage, &signed_dm, now, true).unwrap();
    match applied {
        AppliedEvent::ChatMessage(saved) => {
            assert_eq!(saved.channel_id, dm_channel_id);
            assert_eq!(saved.to_peer_id.as_deref(), Some(bob.peer_id()));
            assert_eq!(
                saved.text,
                "DM criptografada com channelId real de 109 chars!"
            );
        }
        other => panic!("Expected AppliedEvent::ChatMessage, got {:?}", other),
    }

    let persisted = storage
        .list_messages(bob.peer_id(), &dm_channel_id, None, Some(alice.peer_id()), None, 50)
        .unwrap();
    assert_eq!(persisted.len(), 1);
    assert_eq!(persisted[0].id, "m_dm_real_109");
}

#[test]
fn deleted_message_cannot_be_resurrected_and_reactions_validate_emoji_limits() {
    let storage = Storage::open_in_memory().unwrap();
    let alice = IdentityKeypair::generate();
    let bob = IdentityKeypair::generate();
    let now = now_ms();

    let (first, second) = if alice.peer_id() < bob.peer_id() {
        (alice.peer_id(), bob.peer_id())
    } else {
        (bob.peer_id(), alice.peer_id())
    };
    let dm_ch = format!("dm_{first}__{second}");

    let msg = ChatMessage {
        id: "m_no_resurrect".into(),
        channel_id: dm_ch.clone(),
        community_id: None,
        peer_id: alice.peer_id().into(),
        to_peer_id: Some(bob.peer_id().into()),
        name: "Alice".into(),
        color: "#5865f2".into(),
        avatar: None,
        text: "Original".into(),
        image: None,
        audio: None,
        file: None,
        reply_to: None,
        reactions: BTreeMap::new(),
        ts: now,
        updated_at: None,
        deleted: None,
        signature_hex: None,
        verified: Some(true),
        pending_sync: Some(false),
    };
    storage.upsert_message(&msg).unwrap();

    // Valid reaction succeeds; invalid oversized/empty emoji must fail
    let bad_react = bob
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "evt_bad_emoji".into(),
            kind: EventKind::ChatReaction,
            community_id: None,
            channel_id: Some(dm_ch.clone()),
            author_peer_id: bob.peer_id().into(),
            author_public_key_hex: bob.public_key_hex().into(),
            ts: now + 5,
            payload: json!({
                "id": "m_no_resurrect",
                "emoji": "X".repeat(64),
                "toPeerId": alice.peer_id(),
            }),
        })
        .unwrap();
    assert!(apply_signed_event(&storage, &bad_react, now + 5, true).is_err());

    let good_react = bob
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "evt_good_emoji".into(),
            kind: EventKind::ChatReaction,
            community_id: None,
            channel_id: Some(dm_ch.clone()),
            author_peer_id: bob.peer_id().into(),
            author_public_key_hex: bob.public_key_hex().into(),
            ts: now + 10,
            payload: json!({
                "id": "m_no_resurrect",
                "emoji": "🔥",
                "toPeerId": alice.peer_id(),
            }),
        })
        .unwrap();
    assert!(matches!(
        apply_signed_event(&storage, &good_react, now + 10, true).unwrap(),
        AppliedEvent::ChatReaction { .. }
    ));

    // Re-upserting the original message with empty reactions must NOT wipe existing reactions!
    storage.upsert_message(&msg).unwrap();
    let after_resync = storage.get_message("m_no_resurrect").unwrap().unwrap();
    assert!(after_resync.reactions.contains_key("🔥"));

    // Mark deleted, then attempt to re-upsert original message: MUST stay deleted!
    storage.mark_message_deleted("m_no_resurrect", now + 20).unwrap();
    storage.upsert_message(&msg).unwrap();
    let after_del = storage.get_message("m_no_resurrect").unwrap().unwrap();
    assert_eq!(after_del.deleted, Some(true));
    assert!(after_del.text.is_empty());

    // Malformed bare dm_ channel IDs must be rejected
    let mut bad_dm = msg.clone();
    bad_dm.channel_id = "dm_onlyone".into();
    assert!(validate_chat_message(&bad_dm).is_err());
}

#[test]
fn identity_backup_rejects_excessive_pbkdf2_iterations_and_sanitizes_profile() {
    let kp = IdentityKeypair::generate();
    let dirty_profile = ridisc_core::protocol::LocalProfile {
        peer_id: kp.peer_id().into(),
        public_key_hex: kp.public_key_hex().into(),
        name: "Alice".into(),
        color: "red;position:fixed".into(),
        avatar: Some("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=".into()),
        updated_at: now_ms(),
    };

    // Excessive iteration count (> 2_000_000) must be rejected immediately (anti-DoS)
    assert!(
        ridisc_core::identity::encrypt_identity_backup_with_iterations(
            &kp,
            &dirty_profile,
            "secret123",
            5_000_000
        )
        .is_err()
    );

    let mut backup = ridisc_core::identity::encrypt_identity_backup_with_iterations(
        &kp,
        &dirty_profile,
        "secret123",
        10_000,
    )
    .unwrap();

    // Tampered iterations > 2_000_000 must fail fast without CPU burn
    let mut dos_backup = backup.clone();
    dos_backup.iterations = u32::MAX;
    assert!(decrypt_identity_backup(&dos_backup, "secret123").is_err());

    // Valid decrypt must sanitize invalid color and SVG avatar
    backup.iterations = 10_000;
    let (_restored_kp, restored_profile) = decrypt_identity_backup(&backup, "secret123").unwrap();
    assert_eq!(restored_profile.color, "#5865f2");
    assert_eq!(restored_profile.avatar, None);
}

#[test]
fn sqlite_hot_queries_use_indexes_without_full_table_scans() {
    let storage = Storage::open_in_memory().unwrap();

    // 1. Room channel history query must use `idx_messages_channel_ts`
    let ch_plan = storage
        .explain_query_plan(
            "SELECT id FROM messages WHERE community_id IS 'c_1' AND channel_id = 'geral' AND to_peer_id IS NULL AND ts < 999999 ORDER BY ts DESC LIMIT 50",
        )
        .unwrap()
        .join(" | ");
    assert!(
        ch_plan.contains("idx_messages_channel_ts"),
        "expected idx_messages_channel_ts, got: {ch_plan}"
    );
    assert!(!ch_plan.contains("SCAN messages"), "unexpected full scan: {ch_plan}");

    // 2. Global channel query (`community_id IS NULL`) must ALSO use `idx_messages_channel_ts`
    let global_plan = storage
        .explain_query_plan(
            "SELECT id FROM messages WHERE community_id IS NULL AND channel_id = 'geral' AND to_peer_id IS NULL AND ts < 999999 ORDER BY ts DESC LIMIT 50",
        )
        .unwrap()
        .join(" | ");
    assert!(
        global_plan.contains("idx_messages_channel_ts"),
        "expected idx_messages_channel_ts for NULL community_id, got: {global_plan}"
    );

    // 3. DM history query must use both forward and reverse DM indexes (zero full scan)
    let dm_plan = storage
        .explain_query_plan(
            "SELECT id FROM messages WHERE ((peer_id = 'a' AND to_peer_id = 'b') OR (peer_id = 'b' AND to_peer_id = 'a')) AND ts < 999999 ORDER BY ts DESC LIMIT 50",
        )
        .unwrap()
        .join(" | ");
    assert!(
        dm_plan.contains("idx_messages_dm_ts") || dm_plan.contains("idx_messages_dm_rev_ts"),
        "expected DM index usage, got: {dm_plan}"
    );
    assert!(!dm_plan.contains("SCAN messages"), "unexpected full scan on DM: {dm_plan}");

    // 4. Sync event_log replay query must use `idx_event_log_comm_ts`
    let ev_plan = storage
        .explain_query_plan(
            "SELECT raw_json FROM event_log WHERE community_id IS 'c_1' AND ts >= 100 ORDER BY ts ASC, event_id ASC LIMIT 100",
        )
        .unwrap()
        .join(" | ");
    assert!(
        ev_plan.contains("idx_event_log_comm_ts"),
        "expected idx_event_log_comm_ts, got: {ev_plan}"
    );
    assert!(!ev_plan.contains("SCAN event_log"), "unexpected full scan on event_log: {ev_plan}");
}

#[test]
fn validate_chat_message_strict_parity_audio_gif_file_reactions_and_xss() {
    // 1. Strict audio data URL validation (matches packages/protocol/src/validation.ts)
    let valid_audio = [
        "data:audio/webm;base64,AAAA",
        "data:audio/webm;codecs=opus;base64,GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibQ==",
        "data:audio/ogg; codecs=opus;base64,T2dnUwAC",
        "data:audio/mp4;codecs=\"mp4a.40.2\";base64,AAAA",
        "data:audio/mpeg;base64,SUQz",
        "data:audio/wav;base64,UklGRg==",
        "data:audio/aac;base64,AAAA",
        "data:audio/x-m4a;base64,AAAA",
        "data:audio/opus;base64,AAAA",
        "data:audio/flac;base64,ZkxhQw==",
        "DATA:AUDIO/WEBM;CODECS=OPUS;BASE64,AAAA",
    ];
    for u in valid_audio {
        assert!(is_valid_audio_data_url(u, MAX_MESSAGE_AUDIO_LENGTH), "expected valid: {u}");
    }

    let invalid_audio = [
        "",
        "data:audio/webm,notbase64",
        "data:audio/webm,<script>alert(1)</script>",
        "data:audio/svg+xml;base64,PHN2Zz4=",
        "data:audio/html;base64,PGh0bWw+",
        "data:text/html;base64,PHNjcmlwdD4=",
        "data:audio/webm;base64,",
        "data:audio/webm;base64,====",
        "data:audio/webm;base64,AAA===",
        "data:audio/webm;base64,AA!@",
        "data:audio/webm;base64,AA=A",
        "data:audio/webm;codecs=\"<script>\";base64,AAAA",
        "data:audio/webm;a=1;b=2;c=3;d=4;e=5;base64,AAAA",
        "javascript:alert(1)",
    ];
    for u in invalid_audio {
        assert!(!is_valid_audio_data_url(u, MAX_MESSAGE_AUDIO_LENGTH), "expected invalid: {u}");
    }

    // 2. Unified image policy: GIF allowed in message images, rejected in avatars; SVG always rejected
    let gif = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
    let svg = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";
    assert!(is_valid_image_data_url(gif, MAX_MESSAGE_IMAGE_LENGTH));
    assert!(!is_valid_avatar_url(gif));
    assert!(!is_valid_image_data_url(svg, MAX_MESSAGE_IMAGE_LENGTH));
    assert!(!is_valid_avatar_url(svg));
    assert!(!is_valid_image_data_url("data:image/png;base64,====", MAX_MESSAGE_IMAGE_LENGTH));

    let base = ChatMessage {
        id: "m_parity_1".into(),
        channel_id: "geral".into(),
        community_id: None,
        peer_id: "12D3KooWTestPeer00001".into(),
        to_peer_id: None,
        name: "Alice".into(),
        color: "#5865f2".into(),
        avatar: None,
        text: "hello".into(),
        image: Some(gif.into()),
        audio: None,
        file: None,
        reply_to: None,
        reactions: BTreeMap::new(),
        ts: 1_760_000_000_000,
        updated_at: None,
        deleted: None,
        signature_hex: None,
        verified: Some(true),
        pending_sync: Some(false),
    };
    assert!(validate_chat_message(&base).is_ok());

    // Whitespace-only or control-char name rejected
    let mut m = base.clone();
    m.name = "   ".into();
    assert!(validate_chat_message(&m).is_err());
    m.name = "Al\0ice".into();
    assert!(validate_chat_message(&m).is_err());

    // CSS injection in color rejected
    let mut m = base.clone();
    m.color = "#000000;position:fixed".into();
    assert!(validate_chat_message(&m).is_err());

    // Invalid audio duration (> 3600) and out-of-range peaks rejected
    let mut m = base.clone();
    m.audio = Some(ChatAudioPayload {
        data_url: "data:audio/webm;base64,AAAA".into(),
        duration: 3600.5,
        peaks: vec![10.0],
    });
    assert!(validate_chat_message(&m).is_err());
    m.audio.as_mut().unwrap().duration = 10.0;
    m.audio.as_mut().unwrap().peaks = vec![101.0];
    assert!(validate_chat_message(&m).is_err());
    m.audio.as_mut().unwrap().peaks = vec![f64::NAN];
    assert!(validate_chat_message(&m).is_err());

    // File bounds (id 1..=96, name 1..=256 non-blank, mime <= 128)
    let good_file = ChatFileMeta {
        id: "f_ok_1".into(),
        name: "doc.pdf".into(),
        size: 1024,
        mime: "application/pdf".into(),
        owner_peer_id: "12D3KooWTestPeer00001".into(),
    };
    let mut m = base.clone();
    m.file = Some(good_file.clone());
    assert!(validate_chat_message(&m).is_ok());

    m.file = Some(ChatFileMeta { id: "   ".into(), ..good_file.clone() });
    assert!(validate_chat_message(&m).is_err());
    m.file = Some(ChatFileMeta { id: "x".repeat(MAX_FILE_ID_LENGTH + 1), ..good_file.clone() });
    assert!(validate_chat_message(&m).is_err());
    m.file = Some(ChatFileMeta { name: "   ".into(), ..good_file.clone() });
    assert!(validate_chat_message(&m).is_err());
    m.file = Some(ChatFileMeta { name: "a".repeat(MAX_FILE_NAME_LENGTH + 1), ..good_file.clone() });
    assert!(validate_chat_message(&m).is_err());
    m.file = Some(ChatFileMeta { mime: "m".repeat(MAX_FILE_MIME_LENGTH + 1), ..good_file.clone() });
    assert!(validate_chat_message(&m).is_err());

    // Reactions cap (32 ok, 33 rejected)
    let mut m = base.clone();
    for i in 0..MAX_REACTIONS_PER_MESSAGE {
        m.reactions.insert(format!("e{i}"), vec!["12D3KooWTestPeer00001".into()]);
    }
    assert!(validate_chat_message(&m).is_ok());
    m.reactions.insert("e32".into(), vec!["12D3KooWTestPeer00001".into()]);
    assert!(validate_chat_message(&m).is_err());

    // ReplyTo validation + timestamp > 0
    let mut m = base.clone();
    m.reply_to = Some(ChatReplyRef { id: "  ".into(), name: "Bob".into(), text: "hi".into() });
    assert!(validate_chat_message(&m).is_err());
    let mut m = base.clone();
    m.ts = 0;
    assert!(validate_chat_message(&m).is_err());
}

#[test]
fn validate_invite_payload_enforces_community_length_bounds_and_zeroize_storage_roundtrip() {
    let kp = IdentityKeypair::generate();
    let kp_cloned = kp.clone();
    assert_eq!(kp.peer_id(), kp_cloned.peer_id());

    let mut payload = InviteSignablePayload {
        version: PROTOCOL_VERSION,
        issuer_peer_id: kp.peer_id().into(),
        issuer_public_key_hex: kp.public_key_hex().into(),
        issuer_name: "Alice".into(),
        addrs: vec!["/ip4/127.0.0.1/tcp/4001".into()],
        community_id: Some("c".repeat(81)),
        community_name: Some("Ok".into()),
        issued_at: 1000,
        expires_at: 2000,
    };
    assert!(validate_invite_payload(&payload).is_err());
    payload.community_id = Some("comm_ok".into());
    payload.community_name = Some("n".repeat(MAX_COMMUNITY_NAME_LENGTH + 1));
    assert!(validate_invite_payload(&payload).is_err());
    payload.community_name = Some("Sala Ok".into());
    assert!(validate_invite_payload(&payload).is_ok());

    // Storage save + reload with Zeroizing seed hygiene
    let storage = Storage::open_in_memory().unwrap();
    let prof = ridisc_core::protocol::LocalProfile {
        peer_id: kp.peer_id().into(),
        public_key_hex: kp.public_key_hex().into(),
        name: "PilotoZero".into(),
        color: "#23a55a".into(),
        avatar: None,
        updated_at: now_ms(),
    };
    storage.save_identity(&kp, &prof).unwrap();
    let (reloaded, reloaded_prof, _) = storage.load_or_create_identity().unwrap();
    assert_eq!(reloaded.peer_id(), kp.peer_id());
    assert_eq!(reloaded.public_key_hex(), kp.public_key_hex());
    assert_eq!(reloaded_prof.name, "PilotoZero");
}

#[test]
fn ephemeral_room_purge_wipes_all_room_and_message_data_while_preserving_identity_and_settings() {
    let storage = Storage::open_in_memory().unwrap();
    let (kp, prof, _) = storage.load_or_create_identity().unwrap();
    storage.set_setting("custom_pref", &true).unwrap();

    let pw = derive_password_room("ephemeral-room-2026").unwrap();
    let now = now_ms();
    storage
        .upsert_community(
            &pw.room_id,
            "Sala Efêmera",
            "Desc",
            kp.peer_id(),
            kp.public_key_hex(),
            true,
            &pw.gossip_topic,
            now,
            now,
        )
        .unwrap();
    let msg = ChatMessage {
        id: "m_ephemeral_1".into(),
        channel_id: "geral".into(),
        community_id: Some(pw.room_id.clone()),
        peer_id: kp.peer_id().into(),
        to_peer_id: None,
        name: prof.name.clone(),
        color: prof.color.clone(),
        avatar: None,
        text: "Mensagem que não pode ficar salva".into(),
        image: None,
        audio: None,
        file: None,
        reply_to: None,
        reactions: Default::default(),
        ts: now,
        updated_at: None,
        deleted: None,
        signature_hex: None,
        verified: Some(true),
        pending_sync: Some(false),
    };
    storage.upsert_message(&msg).unwrap();
    storage
        .enqueue_outbox(None, Some(&pw.gossip_topic), "{\"test\":1}")
        .unwrap();

    assert_eq!(storage.list_communities(kp.peer_id()).unwrap().len(), 1);
    assert_eq!(
        storage
            .list_messages(kp.peer_id(), "geral", Some(&pw.room_id), None, None, 50)
            .unwrap()
            .len(),
        1
    );

    storage.purge_all_ephemeral_rooms().unwrap();

    assert!(storage.list_communities(kp.peer_id()).unwrap().is_empty());
    assert!(storage.list_all_community_topics().unwrap().is_empty());
    assert!(storage
        .list_messages(kp.peer_id(), "geral", Some(&pw.room_id), None, None, 50)
        .unwrap()
        .is_empty());

    // Local identity and app settings MUST remain 100% preserved
    let (reloaded_kp, _, _) = storage.load_or_create_identity().unwrap();
    assert_eq!(reloaded_kp.peer_id(), kp.peer_id());
    assert_eq!(
        storage.get_setting::<bool>("custom_pref").unwrap(),
        Some(true)
    );
}

#[test]
fn bughunt_sec1_and_rs1_reaction_emoji_guard_and_idempotent_active_sync() {
    use ridisc_core::security::is_valid_reaction_emoji;
    use ridisc_core::sync::{apply_signed_event, AppliedEvent, ChatReactionPayload};

    for reserved in [
        "__proto__",
        "constructor",
        "prototype",
        "toString",
        "valueOf",
        "hasOwnProperty",
    ] {
        assert!(!is_valid_reaction_emoji(reserved), "should reject {reserved}");
    }
    assert!(is_valid_reaction_emoji("👍"));
    assert!(is_valid_reaction_emoji("🔥"));

    let storage = Storage::open_in_memory().unwrap();
    let kp = IdentityKeypair::generate();
    let now = ridisc_core::now_ms();
    let pw = derive_password_room("react_idem_room").unwrap();
    storage
        .upsert_community(
            &pw.room_id,
            "Sala",
            "",
            kp.peer_id(),
            kp.public_key_hex(),
            true,
            &pw.gossip_topic,
            now,
            now,
        )
        .unwrap();

    // Simulate WebRTC DataChannel already persisting author's 👍 reaction BEFORE libp2p Gossipsub arrives
    let mut initial_reactions = std::collections::BTreeMap::new();
    initial_reactions.insert("👍".to_string(), vec![kp.peer_id().to_string()]);
    let msg = ChatMessage {
        id: "m_react_idem".into(),
        channel_id: "geral".into(),
        community_id: Some(pw.room_id.clone()),
        peer_id: kp.peer_id().into(),
        to_peer_id: None,
        name: "Alice".into(),
        color: "#5865f2".into(),
        avatar: None,
        text: "oi".into(),
        image: None,
        audio: None,
        file: None,
        reply_to: None,
        reactions: initial_reactions,
        ts: now,
        updated_at: Some(now),
        deleted: None,
        signature_hex: None,
        verified: Some(true),
        pending_sync: Some(false),
    };
    storage.upsert_message(&msg).unwrap();

    // Signed ChatReaction with active: Some(true) MUST remain idempotent (NOT toggle off!)
    let ev_add = kp
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "evt_react_add_1".into(),
            kind: EventKind::ChatReaction,
            community_id: Some(pw.room_id.clone()),
            channel_id: Some("geral".into()),
            author_peer_id: kp.peer_id().into(),
            author_public_key_hex: kp.public_key_hex().into(),
            ts: now + 10,
            payload: serde_json::to_value(ChatReactionPayload {
                id: "m_react_idem".into(),
                emoji: "👍".into(),
                to_peer_id: None,
                active: Some(true),
            })
            .unwrap(),
        })
        .unwrap();

    let applied = apply_signed_event(&storage, &ev_add, now + 20, true).unwrap();
    match applied {
        AppliedEvent::ChatReaction { reactions, .. } => {
            assert_eq!(
                reactions.get("👍").map(Vec::as_slice),
                Some(&[kp.peer_id().to_string()][..])
            );
        }
        other => panic!("unexpected applied event: {other:?}"),
    }

    // Signed ChatReaction with active: Some(false) idempotently removes the reaction
    let ev_remove = kp
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "evt_react_rem_1".into(),
            kind: EventKind::ChatReaction,
            community_id: Some(pw.room_id.clone()),
            channel_id: Some("geral".into()),
            author_peer_id: kp.peer_id().into(),
            author_public_key_hex: kp.public_key_hex().into(),
            ts: now + 30,
            payload: serde_json::to_value(ChatReactionPayload {
                id: "m_react_idem".into(),
                emoji: "👍".into(),
                to_peer_id: None,
                active: Some(false),
            })
            .unwrap(),
        })
        .unwrap();

    let removed = apply_signed_event(&storage, &ev_remove, now + 40, true).unwrap();
    match removed {
        AppliedEvent::ChatReaction { reactions, .. } => {
            assert!(!reactions.contains_key("👍"));
        }
        other => panic!("unexpected applied event: {other:?}"),
    }
}

#[test]
fn bug_013_apply_signed_event_rejects_chat_message_for_purged_or_unknown_community() {
    use ridisc_core::sync::apply_signed_event;

    let storage = Storage::open_in_memory().unwrap();
    let sender = IdentityKeypair::generate();
    let now = now_ms();
    let pw = derive_password_room("ephemeral_purged_room_bug013").unwrap();

    // Create, then purge the ephemeral room
    storage
        .upsert_community(
            &pw.room_id,
            "Sala Purgada",
            "Desc",
            sender.peer_id(),
            sender.public_key_hex(),
            true,
            &pw.gossip_topic,
            now,
            now,
        )
        .unwrap();
    storage.purge_all_ephemeral_rooms().unwrap();
    assert!(storage.get_community(&pw.room_id, sender.peer_id()).unwrap().is_none());

    let replay_ev = sender
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "evt_replay_purged_013".into(),
            kind: EventKind::ChatMessage,
            community_id: Some(pw.room_id.clone()),
            channel_id: Some("geral".into()),
            author_peer_id: sender.peer_id().into(),
            author_public_key_hex: sender.public_key_hex().into(),
            ts: now + 50,
            payload: json!({
                "id": "m_purged_replay_013",
                "name": "Sender",
                "color": "#5865f2",
                "text": "Replay after purge must not resurrect SQLite"
            }),
        })
        .unwrap();

    let err = apply_signed_event(&storage, &replay_ev, now + 60, true)
        .expect_err("ChatMessage for purged/nonexistent community MUST be rejected");
    assert!(
        err.to_string().contains("Community not found or purged"),
        "unexpected error: {err}"
    );
    assert!(storage.get_message("m_purged_replay_013").unwrap().is_none());
}

#[test]
fn bug_014_upsert_community_persists_owner_transfer_and_updates_rbac() {
    use ridisc_core::sync::{
        apply_signed_event, resolve_effective_role, AppliedEvent, ChannelCreatePayload,
        ChatDeletePayload,
    };

    let storage = Storage::open_in_memory().unwrap();
    let old_owner = IdentityKeypair::generate();
    let new_owner = IdentityKeypair::generate();
    let guest = IdentityKeypair::generate();
    let now = now_ms();
    let pw = derive_password_room("owner_transfer_core_bug014").unwrap();

    storage
        .upsert_community(
            &pw.room_id,
            "Sala RBAC",
            "Desc",
            old_owner.peer_id(),
            old_owner.public_key_hex(),
            true,
            &pw.gossip_topic,
            now,
            now,
        )
        .unwrap();
    assert_eq!(
        resolve_effective_role(&storage, &pw.room_id, old_owner.peer_id()).unwrap(),
        MemberRole::Owner
    );
    assert_eq!(
        resolve_effective_role(&storage, &pw.room_id, new_owner.peer_id()).unwrap(),
        MemberRole::Member
    );

    // Seed a guest message to test owner ChatDelete authorization after transfer
    let guest_msg_ev = guest
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "evt_guest_msg_014".into(),
            kind: EventKind::ChatMessage,
            community_id: Some(pw.room_id.clone()),
            channel_id: Some("geral".into()),
            author_peer_id: guest.peer_id().into(),
            author_public_key_hex: guest.public_key_hex().into(),
            ts: now + 10,
            payload: json!({
                "id": "m_guest_014",
                "name": "Guest",
                "color": "#23a55a",
                "text": "msg to moderate"
            }),
        })
        .unwrap();
    apply_signed_event(&storage, &guest_msg_ev, now + 10, true).unwrap();

    // Update community with empty owner fields MUST preserve existing owner
    storage
        .upsert_community(
            &pw.room_id,
            "Sala RBAC Renamed",
            "Desc",
            "",
            "",
            true,
            &pw.gossip_topic,
            now,
            now + 20,
        )
        .unwrap();
    assert_eq!(
        storage
            .get_community(&pw.room_id, old_owner.peer_id())
            .unwrap()
            .unwrap()
            .owner_peer_id,
        old_owner.peer_id()
    );

    // Upsert with new non-empty owner MUST persist the new owner in SQLite!
    storage
        .upsert_community(
            &pw.room_id,
            "Sala RBAC Renamed",
            "Desc",
            new_owner.peer_id(),
            new_owner.public_key_hex(),
            true,
            &pw.gossip_topic,
            now,
            now + 30,
        )
        .unwrap();

    let access = storage
        .get_community(&pw.room_id, new_owner.peer_id())
        .unwrap()
        .unwrap();
    assert_eq!(access.owner_peer_id, new_owner.peer_id());
    assert_eq!(access.owner_public_key_hex, new_owner.public_key_hex());
    assert_eq!(
        resolve_effective_role(&storage, &pw.room_id, new_owner.peer_id()).unwrap(),
        MemberRole::Owner
    );
    assert_eq!(
        resolve_effective_role(&storage, &pw.room_id, old_owner.peer_id()).unwrap(),
        MemberRole::Member
    );

    // Old owner can NO LONGER create channels or delete guest's messages
    let old_ch = old_owner
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "evt_old_ch_014".into(),
            kind: EventKind::ChannelCreate,
            community_id: Some(pw.room_id.clone()),
            channel_id: Some("vip".into()),
            author_peer_id: old_owner.peer_id().into(),
            author_public_key_hex: old_owner.public_key_hex().into(),
            ts: now + 40,
            payload: serde_json::to_value(ChannelCreatePayload {
                id: "vip".into(),
                name: "VIP".into(),
                kind: ChannelKind::Text,
            })
            .unwrap(),
        })
        .unwrap();
    assert!(apply_signed_event(&storage, &old_ch, now + 40, true).is_err());

    let old_del = old_owner
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "evt_old_del_014".into(),
            kind: EventKind::ChatDelete,
            community_id: Some(pw.room_id.clone()),
            channel_id: Some("geral".into()),
            author_peer_id: old_owner.peer_id().into(),
            author_public_key_hex: old_owner.public_key_hex().into(),
            ts: now + 45,
            payload: serde_json::to_value(ChatDeletePayload {
                id: "m_guest_014".into(),
                to_peer_id: None,
            })
            .unwrap(),
        })
        .unwrap();
    assert!(apply_signed_event(&storage, &old_del, now + 45, true).is_err());

    // New owner CAN create channels AND delete guest's messages!
    let new_ch = new_owner
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "evt_new_ch_014".into(),
            kind: EventKind::ChannelCreate,
            community_id: Some(pw.room_id.clone()),
            channel_id: Some("vip".into()),
            author_peer_id: new_owner.peer_id().into(),
            author_public_key_hex: new_owner.public_key_hex().into(),
            ts: now + 50,
            payload: serde_json::to_value(ChannelCreatePayload {
                id: "vip".into(),
                name: "VIP".into(),
                kind: ChannelKind::Text,
            })
            .unwrap(),
        })
        .unwrap();
    assert!(matches!(
        apply_signed_event(&storage, &new_ch, now + 50, true).unwrap(),
        AppliedEvent::ChannelCreated(_)
    ));

    let new_del = new_owner
        .sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: "evt_new_del_014".into(),
            kind: EventKind::ChatDelete,
            community_id: Some(pw.room_id.clone()),
            channel_id: Some("geral".into()),
            author_peer_id: new_owner.peer_id().into(),
            author_public_key_hex: new_owner.public_key_hex().into(),
            ts: now + 55,
            payload: serde_json::to_value(ChatDeletePayload {
                id: "m_guest_014".into(),
                to_peer_id: None,
            })
            .unwrap(),
        })
        .unwrap();
    assert!(matches!(
        apply_signed_event(&storage, &new_del, now + 55, true).unwrap(),
        AppliedEvent::ChatDeleted { .. }
    ));
}
