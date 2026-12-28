use ridisc_core::protocol::{ChatFileMeta, ChatMessage};
use ridisc_core::storage::Storage;

fn message(id: &str, ts: i64) -> ChatMessage {
    ChatMessage {
        id: id.into(),
        channel_id: "geral".into(),
        community_id: Some("room".into()),
        peer_id: "alice".into(),
        to_peer_id: None,
        name: "João".into(),
        color: "#5865f2".into(),
        avatar: None,
        text: "Reunião de áudio".into(),
        image: None,
        audio: None,
        file: None,
        reply_to: None,
        reactions: Default::default(),
        ts,
        updated_at: None,
        deleted: None,
        signature_hex: None,
        verified: None,
        pending_sync: None,
    }
}

fn ids(rows: Vec<ChatMessage>) -> Vec<String> {
    rows.into_iter().map(|row| row.id).collect()
}

#[test]
fn file_search_combines_author_caption_and_name_and_tracks_removals() {
    let db = Storage::open_in_memory().unwrap();
    let mut row = message("attached", 10);
    row.text = "Aprovação".into();
    row.file = Some(ChatFileMeta {
        id: "attachment".into(),
        name: "Relatório-final.pdf".into(),
        size: 0,
        mime: "application/pdf".into(),
        owner_peer_id: "alice".into(),
    });
    db.upsert_message(&row).unwrap();
    let search = |q| ids(db.search_messages(q, Some("room"), None, None, None, 10).unwrap());
    assert_eq!(search("joao apro relatorio pdf"), ["attached"]);
    assert!(search("application").is_empty());
    row.updated_at = Some(12);
    row.file.as_mut().unwrap().name = "outro.txt".into();
    db.upsert_message(&row).unwrap();
    assert!(search("relatorio").is_empty());
    assert_eq!(search("outro"), ["attached"]);
    db.mark_message_deleted(&row.id, 14).unwrap();
    assert!(search("outro").is_empty());
    db.purge_all_ephemeral_rooms().unwrap();
}

#[test]
fn deletion_removes_content_and_survives_late_history_and_reactions() {
    let db = Storage::open_in_memory().unwrap();
    let mut row = message("deleted", 10);
    row.reactions.insert("🔥".into(), vec!["alice".into()]);
    db.upsert_message(&row).unwrap();
    db.mark_message_deleted(&row.id, 12).unwrap();
    db.upsert_message(&row).unwrap();
    db.update_message_reactions(&row.id, &row.reactions, 14).unwrap();
    row.id = "arrived-deleted".into();
    row.deleted = Some(true);
    db.upsert_message(&row).unwrap();
    for id in ["deleted", "arrived-deleted"] {
        let saved = db.get_message(id).unwrap().unwrap();
        assert_eq!(saved.deleted, Some(true));
        assert!(saved.text.is_empty());
        assert!(saved.reactions.is_empty());
    }
}

#[test]
fn stale_history_does_not_replace_newer_reactions() {
    let db = Storage::open_in_memory().unwrap();
    let mut row = message("reactions", 10);
    row.reactions.insert("🔥".into(), vec!["alice".into()]);
    row.updated_at = Some(15);
    db.upsert_message(&row).unwrap();
    row.reactions.clear();
    row.reactions.insert("🎉".into(), vec!["bob".into()]);
    row.updated_at = Some(11);
    row.text = "Versão anterior".into();
    db.upsert_message(&row).unwrap();
    let saved = db.get_message(&row.id).unwrap().unwrap();
    assert!(saved.reactions.contains_key("🔥"));
    assert_eq!(saved.updated_at, Some(15));
    assert_eq!(saved.text, "Reunião de áudio");
    assert_eq!(
        ids(db.search_messages("áudio", Some("room"), None, None, None, 5).unwrap()),
        ["reactions"]
    );
}

#[test]
fn dm_channel_scope_is_applied_before_the_history_and_search_limits() {
    let db = Storage::open_in_memory().unwrap();
    let channel = "dm_alice__bob";
    for (id, ts, ch) in [("right", 1, channel), ("other", 2, "dm_legacy")] {
        db.upsert_message(&ChatMessage {
            channel_id: ch.into(),
            community_id: None,
            to_peer_id: Some("bob".into()),
            ..message(id, ts)
        })
        .unwrap();
    }
    let page = db.list_messages("alice", channel, None, Some("bob"), None, 1).unwrap();
    assert_eq!(ids(page), ["right"]);
    let search = |ch| {
        ids(db.search_messages("áudio", None, ch, Some("alice"), Some("bob"), 1).unwrap())
    };
    assert_eq!(search(Some(channel)), ["right"]);
    assert_eq!(search(None), ["other"]);
}

#[test]
fn search_and_history_use_the_same_stable_order_and_isolate_conversations() {
    let db = Storage::open_in_memory().unwrap();
    for id in ["a", "c", "b", "deleted"] {
        db.upsert_message(&message(id, 10)).unwrap();
    }
    db.mark_message_deleted("deleted", 11).unwrap();
    db.upsert_message(&ChatMessage {
        channel_id: "games".into(),
        ..message("games", 20)
    })
    .unwrap();
    db.upsert_message(&ChatMessage {
        community_id: None,
        ..message("global", 30)
    })
    .unwrap();
    let search = |room, channel, limit| {
        ids(db
            .search_messages("JOA, reu-audi", room, channel, None, None, limit)
            .unwrap())
    };
    assert_eq!(search(Some("room"), Some("geral"), 2), ["c", "b"]);
    assert_eq!(search(Some("room"), None, 4), ["games", "c", "b", "a"]);
    assert_eq!(search(None, Some("geral"), 3), ["global"]);
    let page = db
        .list_messages("alice", "geral", Some("room"), None, None, 3)
        .unwrap();
    // The paginated history includes tombstones, search does not.
    assert_eq!(ids(page), ["b", "c", "deleted"]);
    let older = db
        .list_messages_before("alice", "geral", Some("room"), None, Some((10, "b")), 3)
        .unwrap();
    assert_eq!(ids(older), ["a"]);
    assert!(db
        .list_messages("alice", "geral", Some("room"), None, Some(10), 3)
        .unwrap()
        .is_empty());
}

#[test]
fn dm_cursor_preserves_both_directions_at_a_page_boundary() {
    let db = Storage::open_in_memory().unwrap();
    for (id, from, to) in [("c", "alice", "bob"), ("a", "bob", "alice"), ("b", "alice", "other")] {
        db.upsert_message(&ChatMessage {
            channel_id: "dm_alice__bob".into(),
            community_id: None,
            peer_id: from.into(),
            to_peer_id: Some(to.into()),
            ..message(id, 10)
        })
        .unwrap();
    }
    let older = db
        .list_messages_before("alice", "dm_alice__bob", None, Some("bob"), Some((10, "c")), 1)
        .unwrap();
    assert_eq!(ids(older), ["a"]);
}

#[test]
fn search_includes_both_dm_directions_without_overwriting_another_recipient() {
    let db = Storage::open_in_memory().unwrap();
    for (id, from, to, ts) in [
        ("out", "alice", "bob", 3),
        ("in", "bob", "alice", 4),
        ("unrelated", "alice", "other", 5),
    ] {
        db.upsert_message(&ChatMessage {
            channel_id: "dm_alice__bob".into(),
            community_id: None,
            peer_id: from.into(),
            to_peer_id: Some(to.into()),
            ..message(id, ts)
        })
        .unwrap();
    }
    db.upsert_message(&ChatMessage {
        channel_id: "dm_alice__bob".into(),
        community_id: None,
        to_peer_id: Some("other".into()),
        text: "wrong recipient".into(),
        ..message("out", 9)
    })
    .unwrap();

    let results = db
        .search_messages("áud", None, None, Some("alice"), Some("bob"), 10)
        .unwrap();
    assert_eq!(ids(results), ["in", "out"]);
}
