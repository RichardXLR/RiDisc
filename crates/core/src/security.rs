// Token-bucket per-peer rate limiting, packet/message size guards, and strict validators

use crate::canonical::verify_peer_id_matches_public_key;
use crate::protocol::{
    ChatMessage, InviteSignablePayload, RelayConfig, MAX_AVATAR_URL_LENGTH,
    MAX_CHANNEL_NAME_LENGTH, MAX_COMMUNITY_DESC_LENGTH, MAX_COMMUNITY_NAME_LENGTH,
    MAX_FILE_SIZE_BYTES, MAX_INVITE_ADDRS, MAX_MESSAGE_AUDIO_LENGTH, MAX_MESSAGE_IMAGE_LENGTH,
    MAX_MESSAGE_TEXT_LENGTH, MAX_MULTIADDR_LENGTH, MAX_NAME_LENGTH, PROTOCOL_VERSION,
};
use crate::CoreError;
use std::collections::HashMap;
use std::time::{Duration, Instant};

pub const MAX_GOSSIP_PACKET_BYTES: usize = 1_200_000; // supports 900KB audio + metadata safely
pub const MAX_DIRECT_PACKET_BYTES: usize = 1_048_576; // matches libp2p request-response JSON 1 MiB limit
pub const MAX_RTC_SIGNAL_BYTES: usize = 64 * 1024;
pub const MAX_CHANNEL_ID_LENGTH: usize = 64;
pub const MAX_DM_CHANNEL_ID_LENGTH: usize = 160;
pub const MAX_PEER_ID_LENGTH: usize = 128;
pub const MAX_MODERATION_REASON_LENGTH: usize = 256;
pub const MAX_FILE_ID_LENGTH: usize = 96;
pub const MAX_FILE_NAME_LENGTH: usize = 256;
pub const MAX_FILE_MIME_LENGTH: usize = 128;
pub const MAX_AUDIO_DURATION_SECS: f64 = 3_600.0;
pub const MAX_AUDIO_PEAKS: usize = 256;
pub const MAX_REACTION_EMOJI_BYTES: usize = 32;
pub const MAX_REACTIONS_PER_MESSAGE: usize = 32;
pub const MAX_REACTION_PEERS_PER_EMOJI: usize = 512;

// ---------------------------------------------------------------------------
// Token-Bucket Rate Limiter per PeerId
// ---------------------------------------------------------------------------
#[derive(Debug, Clone)]
struct Bucket {
    tokens: f64,
    last_refill: Instant,
}

#[derive(Debug)]
pub struct PeerRateLimiter {
    capacity: f64,
    refill_per_sec: f64,
    buckets: HashMap<String, Bucket>,
    max_entries: usize,
}

impl PeerRateLimiter {
    pub fn new(capacity: f64, refill_per_sec: f64) -> Self {
        Self {
            capacity: capacity.max(1.0),
            refill_per_sec: refill_per_sec.max(0.1),
            buckets: HashMap::new(),
            max_entries: 4096,
        }
    }

    pub fn allow(&mut self, peer_id: &str) -> bool {
        self.allow_cost(peer_id, 1.0, Instant::now())
    }

    pub fn allow_at(&mut self, peer_id: &str, cost: f64, now: Instant) -> bool {
        self.allow_cost(peer_id, cost, now)
    }

    fn allow_cost(&mut self, peer_id: &str, cost: f64, now: Instant) -> bool {
        // Fast path: avoid allocating `peer_id.to_string()` on every packet for known peers
        let bucket = if let Some(existing) = self.buckets.get_mut(peer_id) {
            existing
        } else {
            if self.buckets.len() >= self.max_entries {
                self.prune_idle(now, Duration::from_secs(300));
                if self.buckets.len() >= self.max_entries {
                    if let Some(oldest_key) = self
                        .buckets
                        .iter()
                        .min_by_key(|(_, b)| b.last_refill)
                        .map(|(k, _)| k.clone())
                    {
                        self.buckets.remove(&oldest_key);
                    }
                }
            }
            self.buckets
                .entry(peer_id.to_string())
                .or_insert_with(|| Bucket {
                    tokens: self.capacity,
                    last_refill: now,
                })
        };
        let elapsed = now.saturating_duration_since(bucket.last_refill).as_secs_f64();
        bucket.tokens = (bucket.tokens + elapsed * self.refill_per_sec).min(self.capacity);
        bucket.last_refill = now;

        if bucket.tokens >= cost {
            bucket.tokens -= cost;
            true
        } else {
            false
        }
    }

    pub fn prune_idle(&mut self, now: Instant, max_idle: Duration) {
        self.buckets
            .retain(|_, b| now.saturating_duration_since(b.last_refill) < max_idle);
    }
}

// ---------------------------------------------------------------------------
// Sanitizers & Strict Input Validators
// ---------------------------------------------------------------------------
pub fn sanitize_display_name(raw: &str, fallback: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(MAX_NAME_LENGTH)
        .collect();
    if cleaned.is_empty() {
        fallback.chars().take(MAX_NAME_LENGTH).collect()
    } else {
        cleaned
    }
}

pub fn sanitize_community_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(MAX_COMMUNITY_NAME_LENGTH)
        .collect();
    if cleaned.is_empty() {
        "Comunidade RiDisc".to_string()
    } else {
        cleaned
    }
}

pub fn sanitize_community_desc(raw: &str) -> String {
    raw.chars()
        .filter(|c| !c.is_control() || *c == '\n')
        .collect::<String>()
        .trim()
        .chars()
        .take(MAX_COMMUNITY_DESC_LENGTH)
        .collect()
}

pub fn sanitize_channel_name(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.trim().to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            out.push(ch);
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= MAX_CHANNEL_NAME_LENGTH {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "canal".to_string()
    } else {
        trimmed
    }
}

pub fn is_valid_color(color: &str) -> bool {
    let bytes = color.as_bytes();
    bytes.len() == 7
        && bytes[0] == b'#'
        && bytes[1..].iter().all(|b| b.is_ascii_hexdigit())
}

fn is_valid_base64_payload(payload: &str) -> bool {
    if payload.is_empty() {
        return false;
    }
    let bytes = payload.as_bytes();
    let mut pad_count = 0usize;
    let mut i = bytes.len();
    while i > 0 && bytes[i - 1] == b'=' {
        pad_count += 1;
        i -= 1;
        if pad_count > 2 {
            return false;
        }
    }
    if i == 0 {
        return false;
    }
    bytes[..i]
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'+' || *b == b'/')
}

pub fn is_valid_image_data_url(val: &str, max_len: usize) -> bool {
    if val.len() > max_len {
        return false;
    }
    let Some(rest) = val
        .strip_prefix("data:image/webp;base64,")
        .or_else(|| val.strip_prefix("data:image/jpeg;base64,"))
        .or_else(|| val.strip_prefix("data:image/png;base64,"))
        .or_else(|| val.strip_prefix("data:image/gif;base64,"))
    else {
        return false;
    };
    is_valid_base64_payload(rest)
}

pub fn is_valid_avatar_url(val: &str) -> bool {
    if val.len() > MAX_AVATAR_URL_LENGTH {
        return false;
    }
    let Some(rest) = val
        .strip_prefix("data:image/webp;base64,")
        .or_else(|| val.strip_prefix("data:image/jpeg;base64,"))
        .or_else(|| val.strip_prefix("data:image/png;base64,"))
    else {
        return false;
    };
    is_valid_base64_payload(rest)
}

fn is_valid_mime_param(param: &str) -> bool {
    let trimmed = param.trim_start_matches(' ');
    let Some((key, val)) = trimmed.split_once('=') else {
        return false;
    };
    if key.is_empty()
        || key.len() > 32
        || !key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return false;
    }
    if let Some(inner) = val.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
        !inner.is_empty()
            && inner.len() <= 64
            && inner
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b',' | b'_' | b' ' | b'+' | b'-'))
    } else {
        !val.is_empty()
            && val.len() <= 64
            && val
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'+' | b'-'))
    }
}

pub fn is_valid_audio_data_url(val: &str, max_len: usize) -> bool {
    if val.is_empty() || val.len() > max_len {
        return false;
    }
    let Some((header, payload)) = val.split_once(',') else {
        return false;
    };
    if header.is_empty() || header.len() >= 512 {
        return false;
    }
    let lower = header.to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix("data:audio/") else {
        return false;
    };
    let Some(media_and_params) = rest.strip_suffix(";base64") else {
        return false;
    };
    let mut parts = media_and_params.split(';');
    let Some(subtype) = parts.next() else {
        return false;
    };
    if !matches!(
        subtype,
        "webm" | "ogg" | "mp4" | "mpeg" | "wav" | "aac" | "x-m4a" | "opus" | "flac"
    ) {
        return false;
    }
    let mut param_count = 0usize;
    for param in parts {
        param_count += 1;
        if param_count > 4 || !is_valid_mime_param(param) {
            return false;
        }
    }
    is_valid_base64_payload(payload)
}

pub fn is_valid_multiaddr_str(addr: &str) -> bool {
    addr.starts_with('/')
        && addr.len() >= 4
        && addr.len() <= MAX_MULTIADDR_LENGTH
        && !addr.chars().any(char::is_whitespace)
}

pub fn sanitize_relay_config(cfg: RelayConfig) -> RelayConfig {
    RelayConfig {
        enabled: cfg.enabled,
        max_circuits: cfg.max_circuits.clamp(1, 64),
        max_bandwidth_kbps: cfg.max_bandwidth_kbps.clamp(64, 51_200),
    }
}

pub fn validate_packet_size(bytes: &[u8], max_bytes: usize) -> Result<(), CoreError> {
    if bytes.is_empty() {
        return Err(CoreError::Validation("Empty network packet".into()));
    }
    if bytes.len() > max_bytes {
        return Err(CoreError::Validation(format!(
            "Packet exceeds limit ({} > {} bytes)",
            bytes.len(),
            max_bytes
        )));
    }
    Ok(())
}

pub fn validate_invite_payload(payload: &InviteSignablePayload) -> Result<(), CoreError> {
    if payload.version != PROTOCOL_VERSION {
        return Err(CoreError::Validation("Unsupported invite version".into()));
    }
    if !verify_peer_id_matches_public_key(&payload.issuer_peer_id, &payload.issuer_public_key_hex) {
        return Err(CoreError::Validation(
            "Invite issuerPeerId does not match issuerPublicKeyHex".into(),
        ));
    }
    if payload.issuer_name.trim().is_empty() || payload.issuer_name.chars().count() > MAX_NAME_LENGTH
    {
        return Err(CoreError::Validation("Invalid invite issuerName".into()));
    }
    if payload.addrs.len() > MAX_INVITE_ADDRS {
        return Err(CoreError::Validation("Too many multiaddrs in invite".into()));
    }
    for addr in &payload.addrs {
        if !is_valid_multiaddr_str(addr) {
            return Err(CoreError::Validation(format!(
                "Invalid multiaddr in invite: {addr}"
            )));
        }
    }
    if let Some(ref cid) = payload.community_id {
        if cid.len() > 80 {
            return Err(CoreError::Validation("Invalid invite communityId".into()));
        }
    }
    if let Some(ref cname) = payload.community_name {
        if cname.chars().count() > MAX_COMMUNITY_NAME_LENGTH {
            return Err(CoreError::Validation("Invalid invite communityName".into()));
        }
    }
    if payload.expires_at <= payload.issued_at {
        return Err(CoreError::Validation(
            "Invite expiresAt must be greater than issuedAt".into(),
        ));
    }
    Ok(())
}

pub fn is_valid_dm_channel_id(raw: &str) -> bool {
    let Some(rest) = raw.strip_prefix("dm_") else {
        return false;
    };
    if raw.len() > MAX_DM_CHANNEL_ID_LENGTH {
        return false;
    }
    if !raw
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return false;
    }
    let mut parts = rest.split("__");
    let Some(a) = parts.next() else {
        return false;
    };
    let Some(b) = parts.next() else {
        return false;
    };
    parts.next().is_none() && a.len() >= 4 && b.len() >= 4
}

pub fn is_valid_reaction_emoji(raw: &str) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty()
        && trimmed.len() <= MAX_REACTION_EMOJI_BYTES
        && !trimmed.chars().any(char::is_control)
        && !matches!(
            trimmed,
            "__proto__"
                | "constructor"
                | "prototype"
                | "toString"
                | "valueOf"
                | "hasOwnProperty"
                | "isPrototypeOf"
                | "propertyIsEnumerable"
                | "toLocaleString"
        )
}

pub fn is_valid_peer_id(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed.len() >= 4
        && raw.len() == trimmed.len()
        && raw.len() <= MAX_PEER_ID_LENGTH
        && !raw.chars().any(|c| c.is_control() || c.is_whitespace())
}

pub fn is_valid_community_channel_id(raw: &str) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty()
        && raw.len() == trimmed.len()
        && raw.len() <= MAX_CHANNEL_ID_LENGTH
        && !raw.starts_with("dm_")
        && !raw.chars().any(|c| c.is_control() || c.is_whitespace())
}

pub fn sanitize_moderation_reason(raw: &str) -> String {
    raw.chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(MAX_MODERATION_REASON_LENGTH)
        .collect()
}

pub fn validate_chat_message(msg: &ChatMessage) -> Result<(), CoreError> {
    if msg.id.trim().is_empty() || msg.id.len() > 96 || msg.id.chars().any(char::is_control) {
        return Err(CoreError::Validation("Invalid message id".into()));
    }
    let channel_valid = if msg.channel_id.starts_with("dm_") {
        is_valid_dm_channel_id(&msg.channel_id)
    } else {
        !msg.channel_id.trim().is_empty()
            && msg.channel_id.len() <= MAX_CHANNEL_ID_LENGTH
            && !msg.channel_id.chars().any(char::is_control)
    };
    if !channel_valid {
        return Err(CoreError::Validation("Invalid channel id".into()));
    }
    if let Some(ref cid) = msg.community_id {
        if cid.trim().is_empty() || cid.len() > 80 || cid.chars().any(char::is_control) {
            return Err(CoreError::Validation("Invalid community id".into()));
        }
    }
    if msg.peer_id.trim().len() < 4
        || msg.peer_id.len() > 128
        || msg.peer_id.chars().any(char::is_control)
    {
        return Err(CoreError::Validation("Invalid sender peerId".into()));
    }
    if let Some(ref to_pid) = msg.to_peer_id {
        if to_pid.trim().len() < 4 || to_pid.len() > 128 || to_pid.chars().any(char::is_control) {
            return Err(CoreError::Validation("Invalid recipient peerId".into()));
        }
    }
    if msg.name.trim().is_empty()
        || msg.name.chars().count() > MAX_NAME_LENGTH
        || msg.name.chars().any(char::is_control)
    {
        return Err(CoreError::Validation("Invalid sender display name".into()));
    }
    if !is_valid_color(&msg.color) {
        return Err(CoreError::Validation("Invalid sender color".into()));
    }
    if msg.text.chars().count() > MAX_MESSAGE_TEXT_LENGTH {
        return Err(CoreError::Validation("Message text exceeds 4000 chars".into()));
    }
    if let Some(ref avatar) = msg.avatar {
        if !is_valid_avatar_url(avatar) {
            return Err(CoreError::Validation("Invalid avatar URL".into()));
        }
    }
    if let Some(ref img) = msg.image {
        if !is_valid_image_data_url(img, MAX_MESSAGE_IMAGE_LENGTH) {
            return Err(CoreError::Validation("Invalid image payload".into()));
        }
    }
    if let Some(ref audio) = msg.audio {
        if !is_valid_audio_data_url(&audio.data_url, MAX_MESSAGE_AUDIO_LENGTH)
            || !audio.duration.is_finite()
            || audio.duration < 0.0
            || audio.duration > MAX_AUDIO_DURATION_SECS
            || audio.peaks.len() > MAX_AUDIO_PEAKS
            || !audio
                .peaks
                .iter()
                .all(|p| p.is_finite() && *p >= 0.0 && *p <= 100.0)
        {
            return Err(CoreError::Validation("Invalid audio payload".into()));
        }
    }
    if let Some(ref file) = msg.file {
        if file.id.trim().is_empty()
            || file.id.len() > MAX_FILE_ID_LENGTH
            || file.id.chars().any(char::is_control)
            || file.name.trim().is_empty()
            || file.name.chars().count() > MAX_FILE_NAME_LENGTH
            || file.name.chars().any(char::is_control)
            || file.mime.len() > MAX_FILE_MIME_LENGTH
            || file.mime.chars().any(char::is_control)
            || file.owner_peer_id.trim().len() < 4
            || file.owner_peer_id.len() > 128
            || file.owner_peer_id.chars().any(char::is_control)
            || file.size > MAX_FILE_SIZE_BYTES
        {
            return Err(CoreError::Validation("Invalid file metadata".into()));
        }
    }
    if let Some(ref reply) = msg.reply_to {
        if reply.id.trim().is_empty()
            || reply.id.len() > 96
            || reply.name.chars().count() > 64
            || reply.text.chars().count() > MAX_MESSAGE_TEXT_LENGTH
        {
            return Err(CoreError::Validation("Invalid reply reference".into()));
        }
    }
    if msg.ts <= 0 {
        return Err(CoreError::Validation("Invalid message timestamp".into()));
    }
    if msg.reactions.len() > MAX_REACTIONS_PER_MESSAGE {
        return Err(CoreError::Validation("Too many reactions on message".into()));
    }
    for (emoji, peers) in &msg.reactions {
        if !is_valid_reaction_emoji(emoji) {
            return Err(CoreError::Validation("Invalid reaction emoji key".into()));
        }
        if peers.len() > MAX_REACTION_PEERS_PER_EMOJI {
            return Err(CoreError::Validation("Too many reaction peers".into()));
        }
        for pid in peers {
            if pid.trim().is_empty() || pid.len() > 128 || pid.chars().any(char::is_control) {
                return Err(CoreError::Validation("Invalid reaction peerId".into()));
            }
        }
    }
    Ok(())
}

pub fn validate_rtc_signal_json(val: &serde_json::Value) -> Result<(), CoreError> {
    let serialized = serde_json::to_vec(val)?;
    validate_packet_size(&serialized, MAX_RTC_SIGNAL_BYTES)?;
    let obj = val
        .as_object()
        .ok_or_else(|| CoreError::Validation("RTC signal data must be a JSON object".into()))?;
    let sig_type = obj
        .get("type")
        .and_then(|v| v.as_str())
        .ok_or_else(|| CoreError::Validation("RTC signal missing string 'type'".into()))?;
    if sig_type.is_empty() || sig_type.len() > 64 {
        return Err(CoreError::Validation("Invalid RTC signal type".into()));
    }
    Ok(())
}
