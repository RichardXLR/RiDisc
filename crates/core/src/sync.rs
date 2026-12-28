// Signed Event Log Ingestion, Deterministic CRDT (LWW + timestamp/id tie-break),
// Cryptographic RBAC Verification, and Anti-Replay Protection.

use crate::canonical::verify_peer_id_matches_public_key;
use crate::identity::{verify_room_sync_proof, verify_signed_event};
use crate::protocol::{
    ChannelKind, ChannelRecord, ChatMessage, ChatMessageEventPayload, CommunityMemberRecord,
    EventKind, MemberRole, ModerationAction, ModerationActionRecord, SignedEvent,
};
use crate::security::{
    is_valid_community_channel_id, is_valid_peer_id, is_valid_reaction_emoji,
    sanitize_channel_name, sanitize_display_name, sanitize_moderation_reason,
    validate_chat_message, MAX_REACTIONS_PER_MESSAGE,
};
use crate::storage::Storage;
use crate::CoreError;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Reject live events whose timestamp is too far in the future (+5 minutes)
pub const MAX_FUTURE_DRIFT_MS: i64 = 5 * 60 * 1000;
/// Reject live events older than 30 days on live gossip (historical sync passes enforce_age=false)
pub const MAX_LIVE_REPLAY_AGE_MS: i64 = 30 * 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Deterministic LWW-CRDT Comparison (ts, event_id)
// ---------------------------------------------------------------------------
pub fn lww_wins(
    incoming_ts: i64,
    incoming_id: &str,
    existing_ts: i64,
    existing_id: &str,
) -> bool {
    (incoming_ts, incoming_id) > (existing_ts, existing_id)
}

// ---------------------------------------------------------------------------
// Deterministic RBAC Policy (100% aligned with packages/protocol/src/validation.ts)
// ---------------------------------------------------------------------------
pub fn can_create_channel(role: MemberRole) -> bool {
    matches!(role, MemberRole::Owner | MemberRole::Admin)
}

pub fn can_assign_role(
    actor_role: MemberRole,
    target_current_role: MemberRole,
    desired_role: MemberRole,
) -> bool {
    if desired_role == MemberRole::Owner {
        return false;
    }
    match actor_role {
        MemberRole::Owner => target_current_role != MemberRole::Owner,
        MemberRole::Admin => {
            target_current_role.rank() < MemberRole::Admin.rank()
                && desired_role.rank() < MemberRole::Admin.rank()
        }
        _ => false,
    }
}

pub fn can_moderate_member(
    actor_role: MemberRole,
    target_role: MemberRole,
    action: ModerationAction,
) -> bool {
    if target_role == MemberRole::Owner {
        return false;
    }
    if actor_role.rank() <= target_role.rank() {
        return false;
    }
    match action {
        ModerationAction::Ban | ModerationAction::Unban => {
            actor_role.rank() >= MemberRole::Admin.rank()
        }
        ModerationAction::Kick | ModerationAction::Mute | ModerationAction::Unmute => {
            actor_role.rank() >= MemberRole::Moderator.rank()
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelCreatePayload {
    pub id: String,
    pub name: String,
    pub kind: ChannelKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleSetPayload {
    pub target_peer_id: String,
    pub target_public_key_hex: String,
    pub target_name: String,
    pub role: MemberRole,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModeratePayload {
    pub target_peer_id: String,
    pub action: ModerationAction,
    pub reason: String,
    pub expires_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatDeletePayload {
    pub id: String,
    pub to_peer_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatReactionPayload {
    pub id: String,
    pub emoji: String,
    pub to_peer_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active: Option<bool>,
}

#[derive(Debug, Clone)]
pub enum AppliedEvent {
    Duplicate,
    ChatMessage(ChatMessage),
    ChatDeleted {
        id: String,
        channel_id: String,
        community_id: Option<String>,
        to_peer_id: Option<String>,
        deleted_by: String,
        ts: i64,
    },
    ChatReaction {
        id: String,
        channel_id: String,
        community_id: Option<String>,
        to_peer_id: Option<String>,
        emoji: String,
        peer_id: String,
        reactions: BTreeMap<String, Vec<String>>,
        ts: i64,
    },
    ChannelCreated(ChannelRecord),
    RoleUpdated {
        community_id: String,
        member: CommunityMemberRecord,
    },
    MemberModerated(ModerationActionRecord),
    RecordedOnly,
}

/// Validates Ed25519 signature, anti-replay bounds, deduplication, and RBAC,
/// then applies the event deterministically into SQLite storage.
pub fn apply_signed_event(
    storage: &Storage,
    event: &SignedEvent<serde_json::Value>,
    now_timestamp_ms: i64,
    enforce_live_age: bool,
) -> Result<AppliedEvent, CoreError> {
    // 1. Cryptographic Ed25519 + PeerId↔PublicKey check
    if !verify_signed_event(event) {
        return Err(CoreError::Crypto(
            "Invalid Ed25519 signature or authorPeerId mismatch".into(),
        ));
    }

    // 2. Anti-replay timestamp window
    if event.ts > now_timestamp_ms.saturating_add(MAX_FUTURE_DRIFT_MS) {
        return Err(CoreError::Validation(
            "Event timestamp exceeds allowed future clock drift".into(),
        ));
    }
    if enforce_live_age && event.ts < now_timestamp_ms.saturating_sub(MAX_LIVE_REPLAY_AGE_MS) {
        return Err(CoreError::Validation(
            "Event timestamp outside anti-replay acceptance window".into(),
        ));
    }

    // Reserve the writer before checking the log so concurrent deliveries cannot both apply.
    let transaction = storage.begin_write()?;
    if storage.has_event(&event.event_id)? {
        return Ok(AppliedEvent::Duplicate);
    }

    // 4. Ignore events from locally blocked peers
    if storage.is_peer_blocked(&event.author_peer_id)? {
        return Err(CoreError::Unauthorized("Sender is blocked locally".into()));
    }

    let outcome = apply_event_payload(storage, event, now_timestamp_ms)?;
    storage.record_signed_event(event)?;
    transaction.commit()?;
    Ok(outcome)
}

fn apply_event_payload(
    storage: &Storage,
    event: &SignedEvent<serde_json::Value>,
    now_timestamp_ms: i64,
) -> Result<AppliedEvent, CoreError> {
    Ok(match event.kind {
        EventKind::ChatMessage => {
            let payload: ChatMessageEventPayload = serde_json::from_value(event.payload.clone())?;
            let channel_id = event
                .channel_id
                .clone()
                .unwrap_or_else(|| "geral".to_string());

            // Check community existence and whether author is banned or actively muted in this community
            if let Some(ref comm_id) = event.community_id {
                if storage.community_access(comm_id)?.is_none() {
                    return Err(CoreError::Unauthorized(
                        "Community not found or purged".into(),
                    ));
                }
                if let Some(member) = storage.get_member_role(comm_id, &event.author_peer_id)? {
                    if member.banned {
                        return Err(CoreError::Unauthorized(
                            "Author is banned in this community".into(),
                        ));
                    }
                    if let Some(until) = member.muted_until {
                        if until > now_timestamp_ms {
                            return Err(CoreError::Unauthorized(
                                "Author is muted in this community".into(),
                            ));
                        }
                    }
                }
            }

            let msg = ChatMessage {
                id: payload.id,
                channel_id,
                community_id: event.community_id.clone(),
                peer_id: event.author_peer_id.clone(),
                to_peer_id: payload.to_peer_id,
                name: sanitize_display_name(&payload.name, "Usuario"),
                color: payload.color,
                avatar: payload.avatar,
                text: payload.text,
                image: payload.image,
                audio: payload.audio,
                file: payload.file,
                reply_to: payload.reply_to,
                reactions: BTreeMap::new(),
                ts: event.ts,
                updated_at: None,
                deleted: None,
                signature_hex: Some(event.signature_hex.clone()),
                verified: Some(true),
                pending_sync: Some(false),
            };
            validate_chat_message(&msg)?;
            // BUG-15: Prevent message forgery/overwrite via ID collision and never resurrect
            // already-recorded or deleted messages.
            if let Some(existing) = storage.get_message(&msg.id)? {
                if existing.peer_id != event.author_peer_id
                    || existing.community_id != msg.community_id
                    || existing.channel_id != msg.channel_id
                {
                    return Err(CoreError::Unauthorized(
                        "Cannot overwrite message owned by another peer or scope".into(),
                    ));
                }
                AppliedEvent::RecordedOnly
            } else {
                storage.upsert_message(&msg)?;
                AppliedEvent::ChatMessage(msg)
            }
        }

        EventKind::ChatDelete => {
            let payload: ChatDeletePayload = serde_json::from_value(event.payload.clone())?;
            let existing = storage
                .get_message(&payload.id)?
                .ok_or_else(|| CoreError::NotFound("Message not found for deletion".into()))?;

            // Strictly enforce community/DM boundary so an attacker cannot delete messages
            // in another community or private DMs by supplying a communityId they moderate.
            if existing.community_id != event.community_id {
                return Err(CoreError::Unauthorized(
                    "Cannot delete message across community/DM boundary".into(),
                ));
            }

            // Only original author or non-banned moderator+ of the message's own community can delete.
            // In DMs (existing.community_id == None), ONLY the original author can delete.
            let allowed = if existing.peer_id == event.author_peer_id {
                true
            } else if let Some(ref comm_id) = existing.community_id {
                if is_member_banned(storage, comm_id, &event.author_peer_id)? {
                    false
                } else {
                    let actor_role = resolve_effective_role(storage, comm_id, &event.author_peer_id)?;
                    actor_role.rank() >= MemberRole::Moderator.rank()
                }
            } else {
                false
            };

            if !allowed {
                return Err(CoreError::Unauthorized(
                    "Not authorized to delete this message".into(),
                ));
            }
            storage.mark_message_deleted(&payload.id, event.ts)?;
            AppliedEvent::ChatDeleted {
                id: payload.id,
                channel_id: existing.channel_id,
                community_id: existing.community_id,
                to_peer_id: payload.to_peer_id.or(existing.to_peer_id),
                deleted_by: event.author_peer_id.clone(),
                ts: event.ts,
            }
        }

        EventKind::ChatReaction => {
            let payload: ChatReactionPayload = serde_json::from_value(event.payload.clone())?;
            let emoji = payload.emoji.trim().to_string();
            if !is_valid_reaction_emoji(&emoji) {
                return Err(CoreError::Validation("Invalid reaction emoji".into()));
            }
            let mut existing = storage
                .get_message(&payload.id)?
                .ok_or_else(|| CoreError::NotFound("Message not found for reaction".into()))?;
            if existing.community_id != event.community_id {
                return Err(CoreError::Unauthorized(
                    "Cannot react to message across community/DM boundary".into(),
                ));
            }
            if let Some(ref comm_id) = existing.community_id {
                if let Some(member) = storage.get_member_role(comm_id, &event.author_peer_id)? {
                    if member.banned {
                        return Err(CoreError::Unauthorized(
                            "Author is banned in this community".into(),
                        ));
                    }
                    if let Some(until) = member.muted_until {
                        if until > now_timestamp_ms {
                            return Err(CoreError::Unauthorized(
                                "Author is muted in this community".into(),
                            ));
                        }
                    }
                }
            } else if existing.peer_id != event.author_peer_id
                && existing.to_peer_id.as_deref() != Some(&event.author_peer_id)
            {
                return Err(CoreError::Unauthorized(
                    "Not a participant in this direct message".into(),
                ));
            }
            if existing.deleted.unwrap_or(false) {
                return Ok(AppliedEvent::RecordedOnly);
            }
            let has_author = existing
                .reactions
                .get(&emoji)
                .map(|peers| peers.iter().any(|p| p == &event.author_peer_id))
                .unwrap_or(false);
            let desired_active = payload.active.unwrap_or(!has_author);
            let adding_new_emoji = desired_active && !existing.reactions.contains_key(&emoji);
            if adding_new_emoji && existing.reactions.len() >= MAX_REACTIONS_PER_MESSAGE {
                return Err(CoreError::Validation(
                    "Maximum distinct reactions per message reached".into(),
                ));
            }
            if desired_active {
                let entry = existing.reactions.entry(emoji.clone()).or_default();
                if !entry.iter().any(|p| p == &event.author_peer_id) {
                    entry.push(event.author_peer_id.clone());
                    entry.sort();
                }
            } else if let Some(entry) = existing.reactions.get_mut(&emoji) {
                if let Some(pos) = entry.iter().position(|p| p == &event.author_peer_id) {
                    entry.remove(pos);
                }
                if entry.is_empty() {
                    existing.reactions.remove(&emoji);
                }
            }
            storage.update_message_reactions(&existing.id, &existing.reactions, event.ts)?;
            AppliedEvent::ChatReaction {
                id: existing.id,
                channel_id: existing.channel_id,
                community_id: existing.community_id,
                to_peer_id: payload.to_peer_id.or(existing.to_peer_id),
                emoji,
                peer_id: event.author_peer_id.clone(),
                reactions: existing.reactions,
                ts: event.ts,
            }
        }

        EventKind::ChannelCreate => {
            let comm_id = event
                .community_id
                .as_ref()
                .ok_or_else(|| CoreError::Validation("channel_create requires communityId".into()))?;
            if is_member_banned(storage, comm_id, &event.author_peer_id)? {
                return Err(CoreError::Unauthorized(
                    "RBAC rejected channel_create: actor is banned in this community".into(),
                ));
            }
            let actor_role = resolve_effective_role(storage, comm_id, &event.author_peer_id)?;
            if !can_create_channel(actor_role) {
                return Err(CoreError::Unauthorized(
                    "RBAC rejected channel_create: requires owner or admin".into(),
                ));
            }
            let payload: ChannelCreatePayload = serde_json::from_value(event.payload.clone())?;
            if !is_valid_community_channel_id(&payload.id) {
                return Err(CoreError::Validation(
                    "Invalid channel id in channel_create".into(),
                ));
            }
            let ch = ChannelRecord {
                id: payload.id,
                community_id: comm_id.clone(),
                name: sanitize_channel_name(&payload.name),
                kind: payload.kind,
                created_at: event.ts,
            };
            storage.upsert_channel(&ch)?;
            AppliedEvent::ChannelCreated(ch)
        }

        EventKind::RoleSet => {
            let comm_id = event
                .community_id
                .as_ref()
                .ok_or_else(|| CoreError::Validation("role_set requires communityId".into()))?;
            let payload: RoleSetPayload = serde_json::from_value(event.payload.clone())?;
            if !is_valid_peer_id(&payload.target_peer_id) {
                return Err(CoreError::Validation(
                    "Invalid targetPeerId in role_set".into(),
                ));
            }
            let incoming_pub_hex = payload.target_public_key_hex.trim();
            if !incoming_pub_hex.is_empty()
                && !verify_peer_id_matches_public_key(&payload.target_peer_id, incoming_pub_hex)
            {
                return Err(CoreError::Crypto(
                    "targetPeerId does not match targetPublicKeyHex".into(),
                ));
            }

            if is_member_banned(storage, comm_id, &event.author_peer_id)? {
                return Err(CoreError::Unauthorized(
                    "RBAC rejected role_set: actor is banned in this community".into(),
                ));
            }
            let actor_role = resolve_effective_role(storage, comm_id, &event.author_peer_id)?;
            let target_existing = storage.get_member_role(comm_id, &payload.target_peer_id)?;
            let target_current_role = resolve_effective_role(storage, comm_id, &payload.target_peer_id)?;

            if !can_assign_role(actor_role, target_current_role, payload.role) {
                return Err(CoreError::Unauthorized(format!(
                    "RBAC rejected role_set: {:?} cannot change {:?} to {:?}",
                    actor_role, target_current_role, payload.role
                )));
            }

            // Deterministic CRDT LWW check against previous update (ts, event_id)
            if let Some(ref prev) = target_existing {
                if !lww_wins(event.ts, &event.event_id, prev.updated_at, &prev.updated_event_id) {
                    return Ok(AppliedEvent::RecordedOnly);
                }
            }

            let resolved_pub_hex = if !incoming_pub_hex.is_empty() {
                incoming_pub_hex.to_lowercase()
            } else {
                target_existing
                    .as_ref()
                    .map(|m| m.public_key_hex.clone())
                    .unwrap_or_default()
            };

            let updated = CommunityMemberRecord {
                peer_id: payload.target_peer_id,
                public_key_hex: resolved_pub_hex,
                name: sanitize_display_name(&payload.target_name, "Membro"),
                role: payload.role,
                muted_until: target_existing.as_ref().and_then(|m| m.muted_until),
                banned: target_existing.as_ref().map(|m| m.banned).unwrap_or(false),
                updated_at: event.ts,
                updated_event_id: event.event_id.clone(),
            };
            storage.upsert_member_role(comm_id, &updated)?;
            AppliedEvent::RoleUpdated {
                community_id: comm_id.clone(),
                member: updated,
            }
        }

        EventKind::MemberModerate => {
            let comm_id = event
                .community_id
                .as_ref()
                .ok_or_else(|| CoreError::Validation("member_moderate requires communityId".into()))?;
            let payload: ModeratePayload = serde_json::from_value(event.payload.clone())?;
            if !is_valid_peer_id(&payload.target_peer_id) {
                return Err(CoreError::Validation(
                    "Invalid targetPeerId in member_moderate".into(),
                ));
            }
            let clean_reason = sanitize_moderation_reason(&payload.reason);
            if is_member_banned(storage, comm_id, &event.author_peer_id)? {
                return Err(CoreError::Unauthorized(
                    "RBAC rejected member_moderate: actor is banned in this community".into(),
                ));
            }
            let actor_role = resolve_effective_role(storage, comm_id, &event.author_peer_id)?;
            let target_role = resolve_effective_role(storage, comm_id, &payload.target_peer_id)?;

            if !can_moderate_member(actor_role, target_role, payload.action) {
                return Err(CoreError::Unauthorized(format!(
                    "RBAC rejected member_moderate: {:?} cannot {:?} {:?}",
                    actor_role, payload.action, target_role
                )));
            }

            let existing_member = storage.get_member_role(comm_id, &payload.target_peer_id)?;
            let should_apply_state = match existing_member.as_ref() {
                None => true,
                Some(prev) => {
                    lww_wins(event.ts, &event.event_id, prev.updated_at, &prev.updated_event_id)
                }
            };

            if should_apply_state {
                let mut member = existing_member.unwrap_or(CommunityMemberRecord {
                    peer_id: payload.target_peer_id.clone(),
                    public_key_hex: String::new(),
                    name: payload.target_peer_id.chars().take(12).collect(),
                    role: target_role,
                    muted_until: None,
                    banned: false,
                    updated_at: event.ts,
                    updated_event_id: String::new(),
                });
                match payload.action {
                    ModerationAction::Ban => member.banned = true,
                    ModerationAction::Unban => member.banned = false,
                    ModerationAction::Mute => {
                        member.muted_until = Some(payload.expires_at.unwrap_or(event.ts.saturating_add(600_000)));
                    }
                    ModerationAction::Unmute => member.muted_until = None,
                    ModerationAction::Kick => {}
                }
                member.updated_at = event.ts;
                member.updated_event_id = event.event_id.clone();
                storage.upsert_member_role(comm_id, &member)?;
            }

            let rec = ModerationActionRecord {
                id: event.event_id.clone(),
                community_id: comm_id.clone(),
                actor_peer_id: event.author_peer_id.clone(),
                target_peer_id: payload.target_peer_id,
                action: payload.action,
                reason: clean_reason,
                expires_at: payload.expires_at,
                ts: event.ts,
                signature_hex: event.signature_hex.clone(),
            };
            storage.insert_moderation_log(&rec)?;
            AppliedEvent::MemberModerated(rec)
        }

        _ => AppliedEvent::RecordedOnly,
    })
}

fn is_member_banned(
    storage: &Storage,
    community_id: &str,
    peer_id: &str,
) -> Result<bool, CoreError> {
    if let Some(comm) = storage.community_access(community_id)? {
        if comm.owner_peer_id == peer_id {
            return Ok(false);
        }
    }
    Ok(storage
        .get_member_role(community_id, peer_id)?
        .map(|m| m.banned)
        .unwrap_or(false))
}

pub fn resolve_effective_role(
    storage: &Storage,
    community_id: &str,
    peer_id: &str,
) -> Result<MemberRole, CoreError> {
    if let Some(comm) = storage.community_access(community_id)? {
        if comm.owner_peer_id == peer_id {
            return Ok(MemberRole::Owner);
        }
    }
    Ok(storage
        .get_member_role(community_id, peer_id)?
        .map(|m| m.role)
        .unwrap_or(MemberRole::Member))
}

/// Strictly authorizes and filters historical events returned in response to a
/// peer's `SyncRequest`:
/// - Blocked peers are unconditionally refused.
/// - For DM sync (`community_id == None`), only events strictly between
///   `local_peer_id` and `requester_peer_id` are returned (never third-party DMs).
/// - For password rooms (`is_password_room` or `pw_*`), a valid HMAC-SHA256
///   `room_proof` derived from the room's secret gossip topic is mandatory.
/// - Banned members or non-members of private communities are refused.
pub fn list_authorized_sync_events(
    storage: &Storage,
    local_peer_id: &str,
    requester_peer_id: &str,
    community_id: Option<&str>,
    since_ts: i64,
    room_proof: Option<&str>,
    limit: u32,
) -> Result<Vec<SignedEvent<serde_json::Value>>, CoreError> {
    if storage.is_peer_blocked(requester_peer_id)? {
        return Err(CoreError::Unauthorized(
            "SyncRequest rejected: requester is blocked".into(),
        ));
    }

    let cap = limit.clamp(1, 200);

    match community_id {
        None => {
            let raw_events = storage.list_dm_events_since(local_peer_id, requester_peer_id, since_ts, cap)?;
            let mut allowed = Vec::new();
            for raw in raw_events {
                let Ok(ev) = serde_json::from_str::<SignedEvent<serde_json::Value>>(&raw) else {
                    continue;
                };
                if ev.community_id.is_some() {
                    continue;
                }
                let to_peer = ev.payload.get("toPeerId").and_then(|v| v.as_str());
                let is_between_pair = (ev.author_peer_id == local_peer_id
                    && to_peer == Some(requester_peer_id))
                    || (ev.author_peer_id == requester_peer_id
                        && to_peer == Some(local_peer_id));
                if is_between_pair {
                    allowed.push(ev);
                }
            }
            Ok(allowed)
        }
        Some(cid) => {
            let Some(comm) = storage.community_access(cid)? else {
                return Ok(Vec::new());
            };

            let member = storage.get_member_role(cid, requester_peer_id)?;
            if member.as_ref().map(|m| m.banned).unwrap_or(false) {
                return Err(CoreError::Unauthorized(
                    "SyncRequest rejected: requester is banned in this room".into(),
                ));
            }

            if comm.is_password_room || cid.starts_with("pw_") {
                let Some(proof) = room_proof else {
                    return Err(CoreError::Unauthorized(
                        "SyncRequest rejected: missing room sync proof".into(),
                    ));
                };
                if !verify_room_sync_proof(&comm.gossip_topic, requester_peer_id, local_peer_id, proof) {
                    return Err(CoreError::Unauthorized(
                        "SyncRequest rejected: invalid room sync proof".into(),
                    ));
                }
            } else if comm.owner_peer_id != requester_peer_id && member.is_none() {
                return Err(CoreError::Unauthorized(
                    "SyncRequest rejected: requester is not a member".into(),
                ));
            }

            let raw_events = storage.list_events_since(Some(cid), since_ts, cap)?;
            let events = raw_events
                .into_iter()
                .filter_map(|raw| serde_json::from_str::<SignedEvent<serde_json::Value>>(&raw).ok())
                .collect();
            Ok(events)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::IdentityKeypair;
    use crate::protocol::{SignedEventBody, PROTOCOL_VERSION};

    fn make_signed_event(
        kp: &IdentityKeypair,
        event_id: &str,
        kind: EventKind,
        community_id: Option<&str>,
        channel_id: Option<&str>,
        ts: i64,
        payload: serde_json::Value,
    ) -> SignedEvent<serde_json::Value> {
        kp.sign_event(SignedEventBody {
            version: PROTOCOL_VERSION,
            event_id: event_id.to_string(),
            kind,
            community_id: community_id.map(str::to_string),
            channel_id: channel_id.map(str::to_string),
            author_peer_id: kp.peer_id().to_string(),
            author_public_key_hex: kp.public_key_hex().to_string(),
            ts,
            payload,
        })
        .expect("sign_event")
    }

    #[test]
    fn bug08_blocks_cross_community_and_dm_deletes_and_unauthorized_reactions() {
        let storage = Storage::open_in_memory().expect("in-memory storage");
        let victim = IdentityKeypair::generate();
        let recipient = IdentityKeypair::generate();
        let attacker = IdentityKeypair::generate();
        let now = 1_750_000_000_000i64;

        storage
            .upsert_community(
                "comm_victim",
                "Victim Room",
                "",
                victim.peer_id(),
                victim.public_key_hex(),
                false,
                "topic-victim",
                now,
                now,
            )
            .unwrap();
        storage
            .upsert_community(
                "comm_attacker",
                "Attacker Room",
                "",
                attacker.peer_id(),
                attacker.public_key_hex(),
                false,
                "topic-attacker",
                now,
                now,
            )
            .unwrap();

        // Victim posts a message in comm_victim
        let msg_ev = make_signed_event(
            &victim,
            "ev_msg_1",
            EventKind::ChatMessage,
            Some("comm_victim"),
            Some("geral"),
            now,
            serde_json::json!({
                "id": "msg_comm_1",
                "name": "Victim",
                "color": "#5865f2",
                "text": "hello victim room"
            }),
        );
        apply_signed_event(&storage, &msg_ev, now, true).expect("insert comm msg");

        // Attacker (owner of comm_attacker) tries to delete msg_comm_1 claiming comm_attacker -> MUST FAIL!
        let cross_del = make_signed_event(
            &attacker,
            "ev_del_cross",
            EventKind::ChatDelete,
            Some("comm_attacker"),
            Some("geral"),
            now + 100,
            serde_json::json!({ "id": "msg_comm_1" }),
        );
        assert!(matches!(
            apply_signed_event(&storage, &cross_del, now + 100, true),
            Err(CoreError::Unauthorized(_))
        ));
        assert!(
            !storage
                .get_message("msg_comm_1")
                .unwrap()
                .unwrap()
                .deleted
                .unwrap_or(false)
        );

        // Victim sends a private DM to recipient
        let dm_channel = format!("dm_{}__{}", victim.peer_id(), recipient.peer_id());
        let dm_ev = make_signed_event(
            &victim,
            "ev_dm_1",
            EventKind::ChatMessage,
            None,
            Some(&dm_channel),
            now,
            serde_json::json!({
                "id": "msg_dm_1",
                "toPeerId": recipient.peer_id(),
                "name": "Victim",
                "color": "#5865f2",
                "text": "secret dm"
            }),
        );
        apply_signed_event(&storage, &dm_ev, now, true).expect("insert dm");

        // Attacker tries to delete DM by supplying comm_attacker -> MUST FAIL!
        let dm_cross_del = make_signed_event(
            &attacker,
            "ev_del_dm_cross",
            EventKind::ChatDelete,
            Some("comm_attacker"),
            None,
            now + 100,
            serde_json::json!({ "id": "msg_dm_1" }),
        );
        assert!(matches!(
            apply_signed_event(&storage, &dm_cross_del, now + 100, true),
            Err(CoreError::Unauthorized(_))
        ));

        // Attacker tries to react to private DM (not a participant) -> MUST FAIL!
        let dm_react_unauth = make_signed_event(
            &attacker,
            "ev_react_dm_unauth",
            EventKind::ChatReaction,
            None,
            Some(&dm_channel),
            now + 100,
            serde_json::json!({ "id": "msg_dm_1", "emoji": "🔥" }),
        );
        assert!(matches!(
            apply_signed_event(&storage, &dm_react_unauth, now + 100, true),
            Err(CoreError::Unauthorized(_))
        ));

        // Attacker tries cross-community reaction -> MUST FAIL!
        let comm_react_cross = make_signed_event(
            &attacker,
            "ev_react_cross",
            EventKind::ChatReaction,
            Some("comm_attacker"),
            Some("geral"),
            now + 100,
            serde_json::json!({ "id": "msg_comm_1", "emoji": "🔥" }),
        );
        assert!(matches!(
            apply_signed_event(&storage, &comm_react_cross, now + 100, true),
            Err(CoreError::Unauthorized(_))
        ));

        // Recipient CAN react to their own DM
        let dm_react_ok = make_signed_event(
            &recipient,
            "ev_react_dm_ok",
            EventKind::ChatReaction,
            None,
            Some(&dm_channel),
            now + 150,
            serde_json::json!({ "id": "msg_dm_1", "emoji": "👍" }),
        );
        assert!(apply_signed_event(&storage, &dm_react_ok, now + 150, true).is_ok());

        // Banned member in comm_victim cannot react or delete others' messages
        storage
            .upsert_member_role(
                "comm_victim",
                &CommunityMemberRecord {
                    peer_id: attacker.peer_id().to_string(),
                    public_key_hex: attacker.public_key_hex().to_string(),
                    name: "Attacker".into(),
                    role: MemberRole::Moderator,
                    muted_until: None,
                    banned: true,
                    updated_at: now,
                    updated_event_id: "seed_ban".into(),
                },
            )
            .unwrap();
        let banned_react = make_signed_event(
            &attacker,
            "ev_react_banned",
            EventKind::ChatReaction,
            Some("comm_victim"),
            Some("geral"),
            now + 200,
            serde_json::json!({ "id": "msg_comm_1", "emoji": "😂" }),
        );
        assert!(matches!(
            apply_signed_event(&storage, &banned_react, now + 200, true),
            Err(CoreError::Unauthorized(_))
        ));
        let banned_del = make_signed_event(
            &attacker,
            "ev_del_banned",
            EventKind::ChatDelete,
            Some("comm_victim"),
            Some("geral"),
            now + 210,
            serde_json::json!({ "id": "msg_comm_1" }),
        );
        assert!(matches!(
            apply_signed_event(&storage, &banned_del, now + 210, true),
            Err(CoreError::Unauthorized(_))
        ));
    }

    #[test]
    fn bug01_validates_crdt_channel_id_role_pubkey_binding_reason_and_deterministic_lww() {
        let storage = Storage::open_in_memory().expect("in-memory storage");
        let owner = IdentityKeypair::generate();
        let member = IdentityKeypair::generate();
        let other = IdentityKeypair::generate();
        let now = 1_750_000_000_000i64;

        storage
            .upsert_community(
                "comm_1",
                "Room 1",
                "",
                owner.peer_id(),
                owner.public_key_hex(),
                false,
                "topic-1",
                now,
                now,
            )
            .unwrap();

        // 1. ChannelCreate rejects empty, dm_ prefix, whitespace/control, >64 chars
        for (idx, bad_id) in ["", "dm_abc__def", "bad id", "bad\nid", &"a".repeat(65)]
            .iter()
            .enumerate()
        {
            let ev = make_signed_event(
                &owner,
                &format!("ev_bad_ch_{idx}"),
                EventKind::ChannelCreate,
                Some("comm_1"),
                None,
                now + idx as i64,
                serde_json::json!({ "id": bad_id, "name": "test", "kind": "text" }),
            );
            assert!(
                matches!(
                    apply_signed_event(&storage, &ev, now + idx as i64, true),
                    Err(CoreError::Validation(_))
                ),
                "expected validation error for channel id {bad_id:?}"
            );
        }

        // 2. RoleSet rejects mismatched targetPeerId / targetPublicKeyHex
        let bad_role_crypto = make_signed_event(
            &owner,
            "ev_role_bad_pub",
            EventKind::RoleSet,
            Some("comm_1"),
            None,
            now + 10,
            serde_json::json!({
                "targetPeerId": member.peer_id(),
                "targetPublicKeyHex": other.public_key_hex(),
                "targetName": "Member",
                "role": "moderator"
            }),
        );
        assert!(matches!(
            apply_signed_event(&storage, &bad_role_crypto, now + 10, true),
            Err(CoreError::Crypto(_))
        ));

        // 3. RoleSet valid with matching pubkey -> then empty pubkey preserves existing in RAM & DB
        let role_ok = make_signed_event(
            &owner,
            "ev_role_a",
            EventKind::RoleSet,
            Some("comm_1"),
            None,
            now + 20,
            serde_json::json!({
                "targetPeerId": member.peer_id(),
                "targetPublicKeyHex": member.public_key_hex(),
                "targetName": "Member",
                "role": "moderator"
            }),
        );
        apply_signed_event(&storage, &role_ok, now + 20, true).expect("role_ok");

        // Equal timestamp tie-break: "ev_role_z" > "ev_role_a" wins; "ev_role_0" < "ev_role_z" loses!
        let role_tie_win = make_signed_event(
            &owner,
            "ev_role_z",
            EventKind::RoleSet,
            Some("comm_1"),
            None,
            now + 20,
            serde_json::json!({
                "targetPeerId": member.peer_id(),
                "targetPublicKeyHex": "",
                "targetName": "Member",
                "role": "admin"
            }),
        );
        match apply_signed_event(&storage, &role_tie_win, now + 20, true).expect("role_tie_win") {
            AppliedEvent::RoleUpdated { member: rec, .. } => {
                assert_eq!(rec.role, MemberRole::Admin);
                assert_eq!(
                    rec.public_key_hex,
                    member.public_key_hex(),
                    "empty incoming pubkey must preserve existing pubkey in RAM"
                );
                assert_eq!(rec.updated_event_id, "ev_role_z");
            }
            other_ev => panic!("expected RoleUpdated, got {other_ev:?}"),
        }

        let role_tie_lose = make_signed_event(
            &owner,
            "ev_role_b",
            EventKind::RoleSet,
            Some("comm_1"),
            None,
            now + 20,
            serde_json::json!({
                "targetPeerId": member.peer_id(),
                "targetPublicKeyHex": "",
                "targetName": "Member",
                "role": "member"
            }),
        );
        assert!(matches!(
            apply_signed_event(&storage, &role_tie_lose, now + 20, true).expect("role_tie_lose"),
            AppliedEvent::RecordedOnly
        ));
        assert_eq!(
            storage
                .get_member_role("comm_1", member.peer_id())
                .unwrap()
                .unwrap()
                .role,
            MemberRole::Admin
        );

        // 4. MemberModerate sanitizes huge/control reason and uses deterministic LWW (ts, event_id)
        let huge_reason = format!("bad\x00\n{}", "x".repeat(600));
        let mod_ban = make_signed_event(
            &owner,
            "ev_mod_z",
            EventKind::MemberModerate,
            Some("comm_1"),
            None,
            now + 50,
            serde_json::json!({
                "targetPeerId": other.peer_id(),
                "action": "ban",
                "reason": huge_reason
            }),
        );
        match apply_signed_event(&storage, &mod_ban, now + 50, true).expect("mod_ban") {
            AppliedEvent::MemberModerated(rec) => {
                assert_eq!(rec.reason.chars().count(), 256);
                assert!(!rec.reason.chars().any(char::is_control));
            }
            other_ev => panic!("expected MemberModerated, got {other_ev:?}"),
        }

        // Same timestamp, lexicographically smaller event_id ("ev_mod_a" < "ev_mod_z") must NOT unban!
        let mod_unban_lose = make_signed_event(
            &owner,
            "ev_mod_a",
            EventKind::MemberModerate,
            Some("comm_1"),
            None,
            now + 50,
            serde_json::json!({
                "targetPeerId": other.peer_id(),
                "action": "unban",
                "reason": "stale tie"
            }),
        );
        apply_signed_event(&storage, &mod_unban_lose, now + 50, true).expect("mod_unban_lose");
        assert!(
            storage
                .get_member_role("comm_1", other.peer_id())
                .unwrap()
                .unwrap()
                .banned,
            "lower event_id on equal ts must lose LWW tie-break"
        );
    }

    #[test]
    fn bug15_blocks_cross_author_message_id_overwrite_and_deleted_resurrection() {
        let storage = Storage::open_in_memory().expect("in-memory storage");
        let victim = IdentityKeypair::generate();
        let attacker = IdentityKeypair::generate();
        let now = 1_750_000_000_000i64;

        storage
            .upsert_community(
                "comm_1",
                "Room 1",
                "",
                victim.peer_id(),
                victim.public_key_hex(),
                false,
                "topic-1",
                now,
                now,
            )
            .unwrap();

        // 1. Victim posts an authentic message
        let orig_ev = make_signed_event(
            &victim,
            "ev_orig",
            EventKind::ChatMessage,
            Some("comm_1"),
            Some("geral"),
            now,
            serde_json::json!({
                "id": "msg_shared_id",
                "name": "Victim",
                "color": "#5865f2",
                "text": "authentic message"
            }),
        );
        apply_signed_event(&storage, &orig_ev, now, true).expect("insert orig");

        // 2. Attacker tries to forge/overwrite victim's message by reusing the same msg id -> MUST FAIL!
        let spoof_ev = make_signed_event(
            &attacker,
            "ev_spoof",
            EventKind::ChatMessage,
            Some("comm_1"),
            Some("geral"),
            now + 50,
            serde_json::json!({
                "id": "msg_shared_id",
                "name": "Attacker",
                "color": "#ff0000",
                "text": "forged payload"
            }),
        );
        assert!(matches!(
            apply_signed_event(&storage, &spoof_ev, now + 50, true),
            Err(CoreError::Unauthorized(_))
        ));
        let persisted = storage.get_message("msg_shared_id").unwrap().unwrap();
        assert_eq!(persisted.peer_id, victim.peer_id());
        assert_eq!(persisted.text, "authentic message");

        // 3. Defense-in-depth at SQL layer: direct upsert with mismatched peer_id must NOT overwrite!
        let mut forged_msg = persisted.clone();
        forged_msg.peer_id = attacker.peer_id().to_string();
        forged_msg.text = "sql forged".into();
        storage.upsert_message(&forged_msg).unwrap();
        let after_sql = storage.get_message("msg_shared_id").unwrap().unwrap();
        assert_eq!(after_sql.peer_id, victim.peer_id());
        assert_eq!(after_sql.text, "authentic message");

        // 4. Cross-channel overwrite even by same author is rejected
        let cross_ch_ev = make_signed_event(
            &victim,
            "ev_cross_ch",
            EventKind::ChatMessage,
            Some("comm_1"),
            Some("outro"),
            now + 60,
            serde_json::json!({
                "id": "msg_shared_id",
                "name": "Victim",
                "color": "#5865f2",
                "text": "moved channel"
            }),
        );
        assert!(matches!(
            apply_signed_event(&storage, &cross_ch_ev, now + 60, true),
            Err(CoreError::Unauthorized(_))
        ));

        // 5. Victim deletes message; replaying ChatMessage with same msg id must NOT resurrect or emit ChatMessage
        let del_ev = make_signed_event(
            &victim,
            "ev_del_orig",
            EventKind::ChatDelete,
            Some("comm_1"),
            Some("geral"),
            now + 100,
            serde_json::json!({ "id": "msg_shared_id" }),
        );
        apply_signed_event(&storage, &del_ev, now + 100, true).expect("delete orig");

        let replay_ev = make_signed_event(
            &victim,
            "ev_replay_new_eid",
            EventKind::ChatMessage,
            Some("comm_1"),
            Some("geral"),
            now + 120,
            serde_json::json!({
                "id": "msg_shared_id",
                "name": "Victim",
                "color": "#5865f2",
                "text": "resurrected?"
            }),
        );
        let outcome = apply_signed_event(&storage, &replay_ev, now + 120, true).expect("replay recorded");
        assert!(matches!(outcome, AppliedEvent::RecordedOnly));
        let after_del = storage.get_message("msg_shared_id").unwrap().unwrap();
        assert_eq!(after_del.deleted, Some(true));
        assert!(after_del.text.is_empty());
    }

    #[test]
    fn bug16_blocks_banned_admin_and_moderator_from_rbac_actions() {
        let storage = Storage::open_in_memory().expect("in-memory storage");
        let owner = IdentityKeypair::generate();
        let admin = IdentityKeypair::generate();
        let moderator = IdentityKeypair::generate();
        let member = IdentityKeypair::generate();
        let now = 1_750_000_000_000i64;

        storage
            .upsert_community(
                "comm_rbac",
                "RBAC Room",
                "",
                owner.peer_id(),
                owner.public_key_hex(),
                false,
                "topic-rbac",
                now,
                now,
            )
            .unwrap();

        // Owner promotes admin -> Admin and moderator -> Moderator
        for (eid, target, role) in [
            ("ev_prom_admin", &admin, "admin"),
            ("ev_prom_mod", &moderator, "moderator"),
        ] {
            let ev = make_signed_event(
                &owner,
                eid,
                EventKind::RoleSet,
                Some("comm_rbac"),
                None,
                now + 10,
                serde_json::json!({
                    "targetPeerId": target.peer_id(),
                    "targetPublicKeyHex": target.public_key_hex(),
                    "targetName": role,
                    "role": role
                }),
            );
            apply_signed_event(&storage, &ev, now + 10, true).expect("promote");
        }

        // Owner bans admin (admin.role stays Admin in DB, banned = true)
        let ban_admin = make_signed_event(
            &owner,
            "ev_ban_admin",
            EventKind::MemberModerate,
            Some("comm_rbac"),
            None,
            now + 20,
            serde_json::json!({
                "targetPeerId": admin.peer_id(),
                "action": "ban",
                "reason": "compromised"
            }),
        );
        apply_signed_event(&storage, &ban_admin, now + 20, true).expect("ban admin");

        // Banned admin MUST be rejected on ChannelCreate, RoleSet, and MemberModerate
        let ch_ev = make_signed_event(
            &admin,
            "ev_banned_ch",
            EventKind::ChannelCreate,
            Some("comm_rbac"),
            None,
            now + 30,
            serde_json::json!({ "id": "rogue", "name": "Rogue", "kind": "text" }),
        );
        assert!(matches!(
            apply_signed_event(&storage, &ch_ev, now + 30, true),
            Err(CoreError::Unauthorized(_))
        ));

        let role_ev = make_signed_event(
            &admin,
            "ev_banned_role",
            EventKind::RoleSet,
            Some("comm_rbac"),
            None,
            now + 31,
            serde_json::json!({
                "targetPeerId": member.peer_id(),
                "targetPublicKeyHex": member.public_key_hex(),
                "targetName": "Puppet",
                "role": "moderator"
            }),
        );
        assert!(matches!(
            apply_signed_event(&storage, &role_ev, now + 31, true),
            Err(CoreError::Unauthorized(_))
        ));

        let mod_ev = make_signed_event(
            &admin,
            "ev_banned_mod",
            EventKind::MemberModerate,
            Some("comm_rbac"),
            None,
            now + 32,
            serde_json::json!({
                "targetPeerId": member.peer_id(),
                "action": "mute",
                "reason": "abuse"
            }),
        );
        assert!(matches!(
            apply_signed_event(&storage, &mod_ev, now + 32, true),
            Err(CoreError::Unauthorized(_))
        ));

        // Hierarchy check: Moderator still CANNOT unban a banned Admin (target role remains Admin)
        let mod_unban_admin = make_signed_event(
            &moderator,
            "ev_mod_unban_admin",
            EventKind::MemberModerate,
            Some("comm_rbac"),
            None,
            now + 40,
            serde_json::json!({
                "targetPeerId": admin.peer_id(),
                "action": "unban",
                "reason": "unauthorized"
            }),
        );
        assert!(matches!(
            apply_signed_event(&storage, &mod_unban_admin, now + 40, true),
            Err(CoreError::Unauthorized(_))
        ));
    }
}
