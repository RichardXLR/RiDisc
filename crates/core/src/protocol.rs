use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const PROTOCOL_VERSION: u8 = 1;
pub const MAX_NAME_LENGTH: usize = 16;
pub const MAX_AVATAR_URL_LENGTH: usize = 60_000;
pub const MAX_MESSAGE_TEXT_LENGTH: usize = 4_000;
pub const MAX_MESSAGE_IMAGE_LENGTH: usize = 140_000;
pub const MAX_MESSAGE_AUDIO_LENGTH: usize = 900_000;
pub const MAX_FILE_SIZE_BYTES: u64 = 4 * 1024 * 1024 * 1024;
pub const MAX_CHANNEL_NAME_LENGTH: usize = 32;
pub const MAX_COMMUNITY_NAME_LENGTH: usize = 48;
pub const MAX_COMMUNITY_DESC_LENGTH: usize = 280;
pub const MAX_INVITE_ADDRS: usize = 16;
pub const MAX_MULTIADDR_LENGTH: usize = 256;
pub const DEFAULT_INVITE_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;

pub const DEFAULT_TEXT_CHANNEL_ID: &str = "geral";
pub const DEFAULT_VOICE_CHANNEL_ID: &str = "voz-principal";

pub const INVITE_URI_PREFIX: &str = "ridisc://invite/";
pub const DOMAIN_INVITE_V1: &str = "ridisc:invite:v1\n";
pub const DOMAIN_EVENT_V1: &str = "ridisc:event:v1\n";
pub const DOMAIN_PRESENCE_V1: &str = "ridisc:presence:v1\n";
pub const DOMAIN_IDENTITY_BACKUP_V1: &str = "ridisc:identity-backup:v1";

// ---------------------------------------------------------------------------
// 3.1 Identity & Profile
// ---------------------------------------------------------------------------
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalProfile {
    pub peer_id: String,
    pub public_key_hex: String,
    pub name: String,
    pub color: String,
    pub avatar: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalIdentityInfo {
    pub peer_id: String,
    pub public_key_hex: String,
    pub profile: LocalProfile,
    pub listen_addrs: Vec<String>,
    pub dpapi_protected: bool,
}

// ---------------------------------------------------------------------------
// 3.2 Friends & Blocking
// ---------------------------------------------------------------------------
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FriendStatus {
    PendingIn,
    PendingOut,
    Accepted,
    Blocked,
}

impl FriendStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            FriendStatus::PendingIn => "pending_in",
            FriendStatus::PendingOut => "pending_out",
            FriendStatus::Accepted => "accepted",
            FriendStatus::Blocked => "blocked",
        }
    }

    pub fn from_str(s: &str) -> Self {
        match s {
            "pending_in" => FriendStatus::PendingIn,
            "pending_out" => FriendStatus::PendingOut,
            "accepted" => FriendStatus::Accepted,
            "blocked" => FriendStatus::Blocked,
            _ => FriendStatus::PendingOut,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FriendRecord {
    pub peer_id: String,
    pub public_key_hex: String,
    #[serde(default)]
    pub handle: String,
    pub name: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub bio: String,
    pub color: String,
    pub avatar: Option<String>,
    pub status: FriendStatus,
    #[serde(default)]
    pub verified: bool,
    pub known_addrs: Vec<String>,
    pub online: bool,
    pub last_seen: i64,
    pub updated_at: i64,
}

// ---------------------------------------------------------------------------
// 3.3 Communities, Channels, Roles & Presence
// ---------------------------------------------------------------------------
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MemberRole {
    Owner,
    Admin,
    Moderator,
    Member,
}

impl MemberRole {
    pub fn rank(&self) -> u8 {
        match self {
            MemberRole::Member => 1,
            MemberRole::Moderator => 2,
            MemberRole::Admin => 3,
            MemberRole::Owner => 4,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            MemberRole::Owner => "owner",
            MemberRole::Admin => "admin",
            MemberRole::Moderator => "moderator",
            MemberRole::Member => "member",
        }
    }

    pub fn from_str(s: &str) -> Self {
        match s {
            "owner" => MemberRole::Owner,
            "admin" => MemberRole::Admin,
            "moderator" => MemberRole::Moderator,
            _ => MemberRole::Member,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ChannelKind {
    Text,
    Voice,
}

impl ChannelKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            ChannelKind::Text => "text",
            ChannelKind::Voice => "voice",
        }
    }

    pub fn from_str(s: &str) -> Self {
        match s {
            "voice" => ChannelKind::Voice,
            _ => ChannelKind::Text,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ConnectionType {
    Direct,
    Relayed,
    Lan,
    Unknown,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ModerationAction {
    Kick,
    Ban,
    Unban,
    Mute,
    Unmute,
}

impl ModerationAction {
    pub fn as_str(&self) -> &'static str {
        match self {
            ModerationAction::Kick => "kick",
            ModerationAction::Ban => "ban",
            ModerationAction::Unban => "unban",
            ModerationAction::Mute => "mute",
            ModerationAction::Unmute => "unmute",
        }
    }

    pub fn from_str(s: &str) -> Option<Self> {
        match s {
            "kick" => Some(ModerationAction::Kick),
            "ban" => Some(ModerationAction::Ban),
            "unban" => Some(ModerationAction::Unban),
            "mute" => Some(ModerationAction::Mute),
            "unmute" => Some(ModerationAction::Unmute),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChannelRecord {
    pub id: String,
    pub community_id: String,
    pub name: String,
    pub kind: ChannelKind,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommunityMemberRecord {
    pub peer_id: String,
    pub public_key_hex: String,
    pub name: String,
    pub role: MemberRole,
    pub muted_until: Option<i64>,
    pub banned: bool,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub updated_event_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommunitySummary {
    pub id: String,
    pub name: String,
    pub description: String,
    pub owner_peer_id: String,
    pub owner_public_key_hex: String,
    pub my_role: MemberRole,
    pub is_password_room: bool,
    pub channels: Vec<ChannelRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub members: Option<Vec<CommunityMemberRecord>>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModerationActionRecord {
    pub id: String,
    pub community_id: String,
    pub actor_peer_id: String,
    pub target_peer_id: String,
    pub action: ModerationAction,
    pub reason: String,
    pub expires_at: Option<i64>,
    pub ts: i64,
    pub signature_hex: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PeerPresence {
    pub peer_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub public_key_hex: Option<String>,
    pub name: String,
    pub color: String,
    pub avatar: Option<String>,
    pub community_id: Option<String>,
    pub voice_channel: Option<String>,
    pub muted: bool,
    pub deafened: bool,
    pub screen_sharing: bool,
    pub mic_available: bool,
    pub online: bool,
    pub connection_type: ConnectionType,
    pub rtt_ms: Option<u32>,
    pub state_seq: u64,
    pub last_seen: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SignablePresencePayload {
    pub version: u8,
    pub peer_id: String,
    pub public_key_hex: String,
    pub name: String,
    pub color: String,
    pub avatar: Option<String>,
    pub community_id: Option<String>,
    pub voice_channel: Option<String>,
    pub muted: bool,
    pub deafened: bool,
    pub screen_sharing: bool,
    pub mic_available: bool,
    pub state_seq: u64,
    pub ts: i64,
}

// ---------------------------------------------------------------------------
// 3.4 Messages, Audio, Files & Invites
// ---------------------------------------------------------------------------
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChatAudioPayload {
    pub data_url: String,
    pub duration: f64,
    pub peaks: Vec<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChatFileMeta {
    pub id: String,
    pub name: String,
    pub size: u64,
    pub mime: String,
    pub owner_peer_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChatReplyRef {
    pub id: String,
    pub name: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub id: String,
    pub channel_id: String,
    pub community_id: Option<String>,
    pub peer_id: String,
    pub to_peer_id: Option<String>,
    pub name: String,
    pub color: String,
    pub avatar: Option<String>,
    pub text: String,
    pub image: Option<String>,
    pub audio: Option<ChatAudioPayload>,
    pub file: Option<ChatFileMeta>,
    pub reply_to: Option<ChatReplyRef>,
    pub reactions: BTreeMap<String, Vec<String>>,
    pub ts: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deleted: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature_hex: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verified: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_sync: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InviteSignablePayload {
    pub version: u8,
    pub issuer_peer_id: String,
    pub issuer_public_key_hex: String,
    pub issuer_name: String,
    pub addrs: Vec<String>,
    pub community_id: Option<String>,
    pub community_name: Option<String>,
    pub issued_at: i64,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SignedInvite {
    pub version: u8,
    pub invite_code: String,
    pub issuer_peer_id: String,
    pub issuer_public_key_hex: String,
    pub issuer_name: String,
    pub addrs: Vec<String>,
    pub community_id: Option<String>,
    pub community_name: Option<String>,
    pub issued_at: i64,
    pub expires_at: i64,
    pub signature_hex: String,
}

// ---------------------------------------------------------------------------
// Signed Events & Encrypted Identity Backup
// ---------------------------------------------------------------------------
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum EventKind {
    ChatMessage,
    ChatDelete,
    ChatReaction,
    ProfileUpdate,
    CommunityCreate,
    CommunityUpdate,
    ChannelCreate,
    RoleSet,
    MemberModerate,
    FriendRequest,
    FriendResponse,
}

impl EventKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            EventKind::ChatMessage => "chat_message",
            EventKind::ChatDelete => "chat_delete",
            EventKind::ChatReaction => "chat_reaction",
            EventKind::ProfileUpdate => "profile_update",
            EventKind::CommunityCreate => "community_create",
            EventKind::CommunityUpdate => "community_update",
            EventKind::ChannelCreate => "channel_create",
            EventKind::RoleSet => "role_set",
            EventKind::MemberModerate => "member_moderate",
            EventKind::FriendRequest => "friend_request",
            EventKind::FriendResponse => "friend_response",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SignedEventBody<T> {
    pub version: u8,
    pub event_id: String,
    pub kind: EventKind,
    pub community_id: Option<String>,
    pub channel_id: Option<String>,
    pub author_peer_id: String,
    pub author_public_key_hex: String,
    pub ts: i64,
    pub payload: T,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SignedEvent<T = serde_json::Value> {
    pub version: u8,
    pub event_id: String,
    pub kind: EventKind,
    pub community_id: Option<String>,
    pub channel_id: Option<String>,
    pub author_peer_id: String,
    pub author_public_key_hex: String,
    pub ts: i64,
    pub payload: T,
    pub signature_hex: String,
}

impl<T: Clone> SignedEvent<T> {
    pub fn body(&self) -> SignedEventBody<T> {
        SignedEventBody {
            version: self.version,
            event_id: self.event_id.clone(),
            kind: self.kind,
            community_id: self.community_id.clone(),
            channel_id: self.channel_id.clone(),
            author_peer_id: self.author_peer_id.clone(),
            author_public_key_hex: self.author_public_key_hex.clone(),
            ts: self.ts,
            payload: self.payload.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessageEventPayload {
    pub id: String,
    pub to_peer_id: Option<String>,
    pub name: String,
    pub color: String,
    pub avatar: Option<String>,
    pub text: String,
    pub image: Option<String>,
    pub audio: Option<ChatAudioPayload>,
    pub file: Option<ChatFileMeta>,
    pub reply_to: Option<ChatReplyRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IdentityBackupPlaintext {
    pub version: u8,
    pub secret_key_hex: String,
    pub public_key_hex: String,
    pub peer_id: String,
    pub profile: LocalProfile,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedIdentityBackup {
    pub version: u8,
    pub kdf: String,
    pub iterations: u32,
    pub cipher: String,
    pub salt_hex: String,
    pub nonce_hex: String,
    pub ciphertext_hex: String,
    pub peer_id: String,
    pub public_key_hex: String,
    pub created_at: i64,
}

// ---------------------------------------------------------------------------
// 3.5 Diagnostics, Voluntary Relay & Desktop Behavior
// ---------------------------------------------------------------------------
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RelayConfig {
    pub enabled: bool,
    pub max_circuits: u32,
    pub max_bandwidth_kbps: u32,
}

impl Default for RelayConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            max_circuits: 16,
            max_bandwidth_kbps: 4096,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppBehaviorConfig {
    pub minimize_to_tray: bool,
    pub autostart: bool,
    pub performance_mode: bool,
}

impl Default for AppBehaviorConfig {
    fn default() -> Self {
        Self {
            minimize_to_tray: true,
            autostart: false,
            performance_mode: false,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PeerTransport {
    Quic,
    Tcp,
    Relayed,
    Webrtc,
    Unknown,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum NatStatus {
    Public,
    Private,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PeerConnectionDiagnostic {
    pub peer_id: String,
    pub name: String,
    pub transport: PeerTransport,
    pub direct: bool,
    pub rtt_ms: Option<u32>,
    pub addrs: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsSnapshot {
    pub platform: String,
    pub local_peer_id: String,
    pub listen_addrs: Vec<String>,
    pub external_addrs: Vec<String>,
    pub nat_status: NatStatus,
    pub mdns_active: bool,
    pub dht_peers_count: u32,
    pub connected_peers_count: u32,
    pub direct_connections: u32,
    pub relayed_connections: u32,
    pub relay_opt_in: RelayConfig,
    pub alternate_routes_available: bool,
    pub process_ram_mb: Option<f64>,
    pub process_cpu_pct: Option<f32>,
    pub uptime_secs: u64,
    pub peers: Vec<PeerConnectionDiagnostic>,
    pub recent_errors: Vec<String>,
}

// ---------------------------------------------------------------------------
// Push Event Payloads (Tauri IPC -> Frontend)
// ---------------------------------------------------------------------------
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PeerOfflineEvent {
    pub peer_id: String,
    pub last_seen: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MessageDeletedEvent {
    pub id: String,
    pub channel_id: String,
    pub community_id: Option<String>,
    pub to_peer_id: Option<String>,
    pub deleted_by: String,
    pub ts: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MessageReactionEvent {
    pub id: String,
    pub channel_id: String,
    pub community_id: Option<String>,
    pub to_peer_id: Option<String>,
    pub emoji: String,
    pub peer_id: String,
    pub reactions: BTreeMap<String, Vec<String>>,
    pub ts: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TypingEvent {
    pub peer_id: String,
    pub name: String,
    pub channel_id: String,
    pub community_id: Option<String>,
    pub to_peer_id: Option<String>,
    pub typing: bool,
    pub ts: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RtcSignalEvent {
    pub from_peer_id: String,
    pub community_id: Option<String>,
    pub data: serde_json::Value,
    pub ts: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RendezvousPacketEvent {
    pub from_peer_id: String,
    pub topic: String,
    pub payload_b64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NetworkStatusEvent {
    pub status: String,
    pub connected_peers: u32,
    pub nat_status: NatStatus,
    pub listen_addrs: Vec<String>,
    pub ts: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TrayActionEvent {
    pub action: String,
}

// ---------------------------------------------------------------------------
// Tauri IPC Command Inputs / Composite Results
// ---------------------------------------------------------------------------
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProfileInput {
    pub name: Option<String>,
    pub color: Option<String>,
    #[serde(default)]
    pub avatar: Option<Option<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddFriendInput {
    pub invite_code: Option<String>,
    pub peer_id: Option<String>,
    pub public_key_hex: Option<String>,
    pub name: Option<String>,
    pub addrs: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateCommunityInput {
    pub name: String,
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinInviteResult {
    pub invite: SignedInvite,
    pub friend: Option<FriendRecord>,
    pub community: Option<CommunitySummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateInviteInput {
    pub community_id: Option<String>,
    pub ttl_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateChannelInput {
    pub community_id: String,
    pub name: String,
    pub kind: ChannelKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetMemberRoleInput {
    pub community_id: String,
    pub target_peer_id: String,
    pub role: MemberRole,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerateMemberInput {
    pub community_id: String,
    pub target_peer_id: String,
    pub action: ModerationAction,
    pub reason: Option<String>,
    pub duration_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListMessagesQuery {
    pub channel_id: String,
    pub community_id: Option<String>,
    pub dm_peer_id: Option<String>,
    pub before_ts: Option<i64>,
    pub before_id: Option<String>,
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendChatMessageInput {
    pub id: Option<String>,
    pub channel_id: String,
    pub community_id: Option<String>,
    pub to_peer_id: Option<String>,
    pub text: Option<String>,
    pub image: Option<String>,
    pub audio: Option<ChatAudioPayload>,
    pub file: Option<ChatFileMeta>,
    pub reply_to: Option<ChatReplyRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteChatMessageInput {
    pub id: String,
    pub channel_id: String,
    pub community_id: Option<String>,
    pub to_peer_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToggleReactionInput {
    pub id: String,
    pub channel_id: String,
    pub community_id: Option<String>,
    pub to_peer_id: Option<String>,
    pub emoji: String,
    #[serde(default)]
    pub active: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendTypingInput {
    pub channel_id: String,
    pub community_id: Option<String>,
    pub to_peer_id: Option<String>,
    pub typing: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendRtcSignalInput {
    pub to_peer_id: String,
    pub community_id: Option<String>,
    pub data: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateVoiceStateInput {
    pub community_id: Option<String>,
    pub voice_channel: Option<String>,
    pub muted: bool,
    pub deafened: bool,
    pub screen_sharing: bool,
    pub mic_available: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeNotificationInput {
    pub title: String,
    pub body: String,
}
