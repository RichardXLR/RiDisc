// Ed25519 identity management, Windows DPAPI secret sealing,
// PBKDF2-HMAC-SHA256 + AES-256-GCM interoperable backup export/import,
// signed invite creation/verification, and HMAC-SHA256 password room derivation.

use crate::canonical::{
    build_event_signing_bytes, build_invite_signing_bytes, build_presence_signing_bytes,
    derive_peer_id_from_public_key, to_canonical_json, verify_peer_id_matches_public_key,
};
use crate::protocol::{
    EncryptedIdentityBackup, IdentityBackupPlaintext, InviteSignablePayload, LocalProfile,
    SignablePresencePayload, SignedEvent, SignedEventBody, SignedInvite, DOMAIN_IDENTITY_BACKUP_V1,
    INVITE_URI_PREFIX, PROTOCOL_VERSION,
};
use crate::security::{is_valid_avatar_url, is_valid_color, validate_invite_payload};
use crate::{now_ms, CoreError};
use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use hmac::{Hmac, Mac};
use pbkdf2::pbkdf2_hmac;
use rand::rngs::OsRng;
use rand::RngCore;
use serde::Serialize;
use sha2::Sha256;
use zeroize::{Zeroize, Zeroizing};

const DEFAULT_PBKDF2_ITERATIONS: u32 = 310_000;
const MAX_PBKDF2_ITERATIONS: u32 = 2_000_000;
const DPAPI_MAGIC: &[u8; 4] = b"RDP1";
const FALLBACK_MAGIC: &[u8; 4] = b"RPL1";
#[cfg(windows)]
const DPAPI_ENTROPY: &[u8] = b"ridisc-windows-dpapi-identity-v1";

pub struct IdentityKeypair {
    signing_key: SigningKey,
    peer_id: String,
    public_key_hex: String,
}

impl std::fmt::Debug for IdentityKeypair {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("IdentityKeypair")
            .field("peer_id", &self.peer_id)
            .field("public_key_hex", &self.public_key_hex)
            .field("signing_key", &"[REDACTED]")
            .finish()
    }
}

impl Clone for IdentityKeypair {
    fn clone(&self) -> Self {
        let seed = Zeroizing::new(self.signing_key.to_bytes());
        Self::from_seed_bytes(*seed)
    }
}

impl IdentityKeypair {
    pub fn generate() -> Self {
        let mut seed = Zeroizing::new([0u8; 32]);
        OsRng.fill_bytes(&mut *seed);
        Self::from_seed_bytes(*seed)
    }

    pub fn from_seed_bytes(mut seed: [u8; 32]) -> Self {
        let signing_key = SigningKey::from_bytes(&seed);
        seed.zeroize();
        let pub_bytes = signing_key.verifying_key().to_bytes();
        let peer_id = derive_peer_id_from_public_key(&pub_bytes);
        let public_key_hex = hex::encode(pub_bytes);
        Self {
            signing_key,
            peer_id,
            public_key_hex,
        }
    }

    pub fn from_seed_hex(seed_hex: &str) -> Result<Self, CoreError> {
        let bytes = Zeroizing::new(
            hex::decode(seed_hex.trim())
                .map_err(|_| CoreError::Crypto("Invalid Ed25519 seed hex".into()))?,
        );
        if bytes.len() != 32 {
            return Err(CoreError::Crypto(format!(
                "Ed25519 seed must be 32 bytes, got {}",
                bytes.len()
            )));
        }
        let mut arr = Zeroizing::new([0u8; 32]);
        arr.copy_from_slice(&bytes);
        Ok(Self::from_seed_bytes(*arr))
    }

    pub fn seed_bytes(&self) -> [u8; 32] {
        self.signing_key.to_bytes()
    }

    pub fn seed_hex(&self) -> String {
        let seed = Zeroizing::new(self.signing_key.to_bytes());
        hex::encode(&*seed)
    }

    pub fn public_key_bytes(&self) -> [u8; 32] {
        self.signing_key.verifying_key().to_bytes()
    }

    pub fn public_key_hex(&self) -> &str {
        &self.public_key_hex
    }

    pub fn peer_id(&self) -> &str {
        &self.peer_id
    }

    pub fn sign_bytes(&self, msg: &[u8]) -> [u8; 64] {
        self.signing_key.sign(msg).to_bytes()
    }

    pub fn sign_hex(&self, msg: &[u8]) -> String {
        hex::encode(self.sign_bytes(msg))
    }

    pub fn sign_event<T: Serialize + Clone>(
        &self,
        body: SignedEventBody<T>,
    ) -> Result<SignedEvent<T>, CoreError> {
        let signing_bytes = build_event_signing_bytes(&body)?;
        let signature_hex = self.sign_hex(&signing_bytes);
        Ok(SignedEvent {
            version: body.version,
            event_id: body.event_id,
            kind: body.kind,
            community_id: body.community_id,
            channel_id: body.channel_id,
            author_peer_id: body.author_peer_id,
            author_public_key_hex: body.author_public_key_hex.to_lowercase(),
            ts: body.ts,
            payload: body.payload,
            signature_hex,
        })
    }

    pub fn sign_presence(&self, payload: &SignablePresencePayload) -> Result<String, CoreError> {
        let signing_bytes = build_presence_signing_bytes(payload)?;
        Ok(self.sign_hex(&signing_bytes))
    }

    pub fn create_signed_invite(
        &self,
        issuer_name: String,
        addrs: Vec<String>,
        community_id: Option<String>,
        community_name: Option<String>,
        issued_at: i64,
        expires_at: i64,
    ) -> Result<SignedInvite, CoreError> {
        let payload = InviteSignablePayload {
            version: PROTOCOL_VERSION,
            issuer_peer_id: self.peer_id.clone(),
            issuer_public_key_hex: self.public_key_hex.clone(),
            issuer_name,
            addrs,
            community_id,
            community_name,
            issued_at,
            expires_at,
        };
        validate_invite_payload(&payload)?;
        let signing_bytes = build_invite_signing_bytes(&payload)?;
        let signature_hex = self.sign_hex(&signing_bytes);
        encode_signed_invite(payload, signature_hex)
    }
}

// ---------------------------------------------------------------------------
// Standalone Ed25519 Verification
// ---------------------------------------------------------------------------
pub fn verify_ed25519_signature(
    public_key_hex: &str,
    message: &[u8],
    signature_hex: &str,
) -> bool {
    let Ok(pub_bytes) = hex::decode(public_key_hex.trim()) else {
        return false;
    };
    let Ok(sig_bytes) = hex::decode(signature_hex.trim()) else {
        return false;
    };
    if pub_bytes.len() != 32 || sig_bytes.len() != 64 {
        return false;
    }
    let mut pub_arr = [0u8; 32];
    pub_arr.copy_from_slice(&pub_bytes);
    let mut sig_arr = [0u8; 64];
    sig_arr.copy_from_slice(&sig_bytes);

    let Ok(vk) = VerifyingKey::from_bytes(&pub_arr) else {
        return false;
    };
    let sig = Signature::from_bytes(&sig_arr);
    vk.verify(message, &sig).is_ok()
}

pub fn verify_signed_event<T: Serialize + Clone>(event: &SignedEvent<T>) -> bool {
    if event.version != PROTOCOL_VERSION {
        return false;
    }
    if !verify_peer_id_matches_public_key(&event.author_peer_id, &event.author_public_key_hex) {
        return false;
    }
    let body = event.body();
    let Ok(bytes) = build_event_signing_bytes(&body) else {
        return false;
    };
    verify_ed25519_signature(&event.author_public_key_hex, &bytes, &event.signature_hex)
}

pub fn verify_signed_presence(payload: &SignablePresencePayload, signature_hex: &str) -> bool {
    if payload.version != PROTOCOL_VERSION {
        return false;
    }
    if !verify_peer_id_matches_public_key(&payload.peer_id, &payload.public_key_hex) {
        return false;
    }
    let Ok(bytes) = build_presence_signing_bytes(payload) else {
        return false;
    };
    verify_ed25519_signature(&payload.public_key_hex, &bytes, signature_hex)
}

// ---------------------------------------------------------------------------
// Signed Invite Encoding / Parsing / Verification
// ---------------------------------------------------------------------------
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireInvite {
    version: u8,
    issuer_peer_id: String,
    issuer_public_key_hex: String,
    issuer_name: String,
    addrs: Vec<String>,
    community_id: Option<String>,
    community_name: Option<String>,
    issued_at: i64,
    expires_at: i64,
    signature_hex: String,
}

pub fn encode_signed_invite(
    payload: InviteSignablePayload,
    signature_hex: String,
) -> Result<SignedInvite, CoreError> {
    validate_invite_payload(&payload)?;
    let sig_lower = signature_hex.to_lowercase();
    let wire = WireInvite {
        version: payload.version,
        issuer_peer_id: payload.issuer_peer_id.clone(),
        issuer_public_key_hex: payload.issuer_public_key_hex.to_lowercase(),
        issuer_name: payload.issuer_name.clone(),
        addrs: payload.addrs.clone(),
        community_id: payload.community_id.clone(),
        community_name: payload.community_name.clone(),
        issued_at: payload.issued_at,
        expires_at: payload.expires_at,
        signature_hex: sig_lower.clone(),
    };
    let canonical = to_canonical_json(&wire)?;
    let encoded = URL_SAFE_NO_PAD.encode(canonical.as_bytes());
    Ok(SignedInvite {
        version: payload.version,
        invite_code: format!("{INVITE_URI_PREFIX}{encoded}"),
        issuer_peer_id: payload.issuer_peer_id,
        issuer_public_key_hex: payload.issuer_public_key_hex.to_lowercase(),
        issuer_name: payload.issuer_name,
        addrs: payload.addrs,
        community_id: payload.community_id,
        community_name: payload.community_name,
        issued_at: payload.issued_at,
        expires_at: payload.expires_at,
        signature_hex: sig_lower,
    })
}

pub fn parse_invite_code(raw_code: &str) -> Result<SignedInvite, CoreError> {
    let trimmed = raw_code.trim();
    let token = trimmed.strip_prefix(INVITE_URI_PREFIX).ok_or_else(|| {
        CoreError::Validation(format!("Convite deve começar com {INVITE_URI_PREFIX}"))
    })?;
    if token.is_empty() || token.len() > 8192 {
        return Err(CoreError::Validation(
            "Código de convite inválido ou muito longo.".into(),
        ));
    }
    let decoded = URL_SAFE_NO_PAD
        .decode(token)
        .map_err(|_| CoreError::Validation("Base64URL do convite inválido.".into()))?;
    let wire: WireInvite = serde_json::from_slice(&decoded)
        .map_err(|_| CoreError::Validation("JSON do convite malformado.".into()))?;

    let payload = InviteSignablePayload {
        version: wire.version,
        issuer_peer_id: wire.issuer_peer_id.clone(),
        issuer_public_key_hex: wire.issuer_public_key_hex.to_lowercase(),
        issuer_name: wire.issuer_name.clone(),
        addrs: wire.addrs.clone(),
        community_id: wire.community_id.clone(),
        community_name: wire.community_name.clone(),
        issued_at: wire.issued_at,
        expires_at: wire.expires_at,
    };
    validate_invite_payload(&payload)?;

    Ok(SignedInvite {
        version: wire.version,
        invite_code: trimmed.to_string(),
        issuer_peer_id: wire.issuer_peer_id,
        issuer_public_key_hex: wire.issuer_public_key_hex.to_lowercase(),
        issuer_name: wire.issuer_name,
        addrs: wire.addrs,
        community_id: wire.community_id,
        community_name: wire.community_name,
        issued_at: wire.issued_at,
        expires_at: wire.expires_at,
        signature_hex: wire.signature_hex.to_lowercase(),
    })
}

pub fn verify_signed_invite(raw_code: &str, now_timestamp_ms: i64) -> Result<SignedInvite, CoreError> {
    let invite = parse_invite_code(raw_code)?;
    let payload = InviteSignablePayload {
        version: invite.version,
        issuer_peer_id: invite.issuer_peer_id.clone(),
        issuer_public_key_hex: invite.issuer_public_key_hex.clone(),
        issuer_name: invite.issuer_name.clone(),
        addrs: invite.addrs.clone(),
        community_id: invite.community_id.clone(),
        community_name: invite.community_name.clone(),
        issued_at: invite.issued_at,
        expires_at: invite.expires_at,
    };
    let signing_bytes = build_invite_signing_bytes(&payload)?;
    if !verify_ed25519_signature(
        &invite.issuer_public_key_hex,
        &signing_bytes,
        &invite.signature_hex,
    ) {
        return Err(CoreError::Crypto(
            "Assinatura criptográfica Ed25519 do convite inválida.".into(),
        ));
    }
    if now_timestamp_ms > invite.expires_at {
        return Err(CoreError::Validation("Este convite expirou.".into()));
    }
    Ok(invite)
}

// ---------------------------------------------------------------------------
// Windows DPAPI Secret Protection (with safe fallback on non-Windows)
// ---------------------------------------------------------------------------
pub fn protect_secret_bytes(secret: &[u8]) -> Result<(Vec<u8>, bool), CoreError> {
    #[cfg(windows)]
    {
        use std::ptr;
        use windows_sys::Win32::Foundation::LocalFree;
        use windows_sys::Win32::Security::Cryptography::{
            CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        };

        let mut in_blob = CRYPT_INTEGER_BLOB {
            cbData: secret.len() as u32,
            pbData: secret.as_ptr() as *mut u8,
        };
        let mut entropy_blob = CRYPT_INTEGER_BLOB {
            cbData: DPAPI_ENTROPY.len() as u32,
            pbData: DPAPI_ENTROPY.as_ptr() as *mut u8,
        };
        let mut out_blob = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: ptr::null_mut(),
        };

        let ok = unsafe {
            CryptProtectData(
                &mut in_blob,
                ptr::null(),
                &mut entropy_blob,
                ptr::null_mut(),
                ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 || out_blob.pbData.is_null() {
            return Err(CoreError::Crypto(
                "Windows DPAPI CryptProtectData failed".into(),
            ));
        }

        let protected_slice =
            unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) };
        let mut framed = Vec::with_capacity(DPAPI_MAGIC.len() + protected_slice.len());
        framed.extend_from_slice(DPAPI_MAGIC);
        framed.extend_from_slice(protected_slice);
        unsafe {
            LocalFree(out_blob.pbData as _);
        }
        Ok((framed, true))
    }

    #[cfg(not(windows))]
    {
        let mut framed = Vec::with_capacity(FALLBACK_MAGIC.len() + secret.len());
        framed.extend_from_slice(FALLBACK_MAGIC);
        framed.extend_from_slice(secret);
        Ok((framed, false))
    }
}

pub fn unprotect_secret_bytes(blob: &[u8]) -> Result<(Vec<u8>, bool), CoreError> {
    if blob.len() < 4 {
        return Err(CoreError::Crypto("Corrupted secret blob".into()));
    }
    let magic = &blob[..4];
    let payload = &blob[4..];

    if magic == DPAPI_MAGIC {
        #[cfg(windows)]
        {
            use std::ptr;
            use windows_sys::Win32::Foundation::LocalFree;
            use windows_sys::Win32::Security::Cryptography::{
                CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
            };

            let mut in_blob = CRYPT_INTEGER_BLOB {
                cbData: payload.len() as u32,
                pbData: payload.as_ptr() as *mut u8,
            };
            let mut entropy_blob = CRYPT_INTEGER_BLOB {
                cbData: DPAPI_ENTROPY.len() as u32,
                pbData: DPAPI_ENTROPY.as_ptr() as *mut u8,
            };
            let mut out_blob = CRYPT_INTEGER_BLOB {
                cbData: 0,
                pbData: ptr::null_mut(),
            };

            let ok = unsafe {
                CryptUnprotectData(
                    &mut in_blob,
                    ptr::null_mut(),
                    &mut entropy_blob,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut out_blob,
                )
            };
            if ok == 0 || out_blob.pbData.is_null() {
                return Err(CoreError::Crypto(
                    "Windows DPAPI CryptUnprotectData failed".into(),
                ));
            }
            let plain_slice = unsafe {
                std::slice::from_raw_parts_mut(out_blob.pbData, out_blob.cbData as usize)
            };
            let out = plain_slice.to_vec();
            plain_slice.zeroize();
            unsafe {
                LocalFree(out_blob.pbData as _);
            }
            return Ok((out, true));
        }

        #[cfg(not(windows))]
        {
            return Err(CoreError::Crypto(
                "Cannot decrypt Windows DPAPI blob on non-Windows OS".into(),
            ));
        }
    }

    if magic == FALLBACK_MAGIC {
        return Ok((payload.to_vec(), false));
    }

    Err(CoreError::Crypto("Unknown secret blob header".into()))
}

// ---------------------------------------------------------------------------
// Encrypted Identity Export/Import (PBKDF2-HMAC-SHA256 + AES-256-GCM)
// 100% interoperable with packages/protocol/src/invite.ts
// ---------------------------------------------------------------------------
pub fn encrypt_identity_backup(
    keypair: &IdentityKeypair,
    profile: &LocalProfile,
    password: &str,
) -> Result<EncryptedIdentityBackup, CoreError> {
    encrypt_identity_backup_with_iterations(keypair, profile, password, DEFAULT_PBKDF2_ITERATIONS)
}

pub fn encrypt_identity_backup_with_iterations(
    keypair: &IdentityKeypair,
    profile: &LocalProfile,
    password: &str,
    iterations: u32,
) -> Result<EncryptedIdentityBackup, CoreError> {
    if password.len() < 6 {
        return Err(CoreError::Validation(
            "A senha de backup deve ter pelo menos 6 caracteres.".into(),
        ));
    }
    if iterations < 10_000 || iterations > MAX_PBKDF2_ITERATIONS {
        return Err(CoreError::Validation(
            "Iterações PBKDF2 fora do intervalo seguro (10000..2000000).".into(),
        ));
    }

    let mut plaintext = IdentityBackupPlaintext {
        version: PROTOCOL_VERSION,
        secret_key_hex: keypair.seed_hex(),
        public_key_hex: keypair.public_key_hex().to_string(),
        peer_id: keypair.peer_id().to_string(),
        profile: profile.clone(),
    };
    let plaintext_json_res = to_canonical_json(&plaintext);
    plaintext.secret_key_hex.zeroize();
    let plaintext_json = Zeroizing::new(plaintext_json_res?);

    let mut salt = [0u8; 16];
    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut salt);
    OsRng.fill_bytes(&mut nonce_bytes);

    let mut aes_key = Zeroizing::new([0u8; 32]);
    pbkdf2_hmac::<Sha256>(password.as_bytes(), &salt, iterations, &mut *aes_key);

    let cipher = Aes256Gcm::new_from_slice(&*aes_key)
        .map_err(|_| CoreError::Crypto("AES-256-GCM init failed".into()))?;
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ciphertext = cipher
        .encrypt(
            nonce,
            Payload {
                msg: plaintext_json.as_bytes(),
                aad: DOMAIN_IDENTITY_BACKUP_V1.as_bytes(),
            },
        )
        .map_err(|_| CoreError::Crypto("AES-256-GCM encryption failed".into()))?;

    Ok(EncryptedIdentityBackup {
        version: PROTOCOL_VERSION,
        kdf: "PBKDF2-HMAC-SHA256".to_string(),
        iterations,
        cipher: "AES-256-GCM".to_string(),
        salt_hex: hex::encode(salt),
        nonce_hex: hex::encode(nonce_bytes),
        ciphertext_hex: hex::encode(ciphertext),
        peer_id: keypair.peer_id().to_string(),
        public_key_hex: keypair.public_key_hex().to_string(),
        created_at: now_ms(),
    })
}

pub fn decrypt_identity_backup(
    backup: &EncryptedIdentityBackup,
    password: &str,
) -> Result<(IdentityKeypair, LocalProfile), CoreError> {
    if backup.version != PROTOCOL_VERSION
        || backup.kdf != "PBKDF2-HMAC-SHA256"
        || backup.cipher != "AES-256-GCM"
        || backup.iterations < 10_000
        || backup.iterations > MAX_PBKDF2_ITERATIONS
    {
        return Err(CoreError::Validation(
            "Formato de backup de identidade inválido.".into(),
        ));
    }

    let salt = hex::decode(&backup.salt_hex)
        .map_err(|_| CoreError::Crypto("Backup saltHex inválido".into()))?;
    let nonce_bytes = hex::decode(&backup.nonce_hex)
        .map_err(|_| CoreError::Crypto("Backup nonceHex inválido".into()))?;
    let ciphertext = hex::decode(&backup.ciphertext_hex)
        .map_err(|_| CoreError::Crypto("Backup ciphertextHex inválido".into()))?;

    if salt.len() != 16 || nonce_bytes.len() != 12 || ciphertext.len() < 16 {
        return Err(CoreError::Crypto(
            "Parâmetros criptográficos do backup corrompidos.".into(),
        ));
    }

    let mut aes_key = Zeroizing::new([0u8; 32]);
    pbkdf2_hmac::<Sha256>(password.as_bytes(), &salt, backup.iterations, &mut *aes_key);

    let cipher = Aes256Gcm::new_from_slice(&*aes_key)
        .map_err(|_| CoreError::Crypto("AES-256-GCM init failed".into()))?;
    let nonce = Nonce::from_slice(&nonce_bytes);
    let decrypted = Zeroizing::new(
        cipher
            .decrypt(
                nonce,
                Payload {
                    msg: ciphertext.as_slice(),
                    aad: DOMAIN_IDENTITY_BACKUP_V1.as_bytes(),
                },
            )
            .map_err(|_| CoreError::Crypto("Senha incorreta ou backup corrompido.".into()))?,
    );

    let mut plaintext: IdentityBackupPlaintext = serde_json::from_slice(&decrypted)?;
    let keypair_res = IdentityKeypair::from_seed_hex(&plaintext.secret_key_hex);
    plaintext.secret_key_hex.zeroize();
    let keypair = keypair_res?;
    if !keypair
        .public_key_hex()
        .eq_ignore_ascii_case(&plaintext.public_key_hex)
        || keypair.peer_id() != plaintext.peer_id
    {
        return Err(CoreError::Crypto(
            "Integridade criptográfica da identidade restaurada falhou.".into(),
        ));
    }
    let mut profile = plaintext.profile;
    profile.name = crate::security::sanitize_display_name(&profile.name, "Usuario");
    if !is_valid_color(&profile.color) {
        profile.color = "#5865f2".to_string();
    }
    profile.avatar = profile.avatar.filter(|a| is_valid_avatar_url(a));
    Ok((keypair, profile))
}

// ---------------------------------------------------------------------------
// Decentralized Password Room Derivation (HMAC-SHA256)
// Identical to packages/protocol/src/canonical.ts::derivePasswordRoom
// ---------------------------------------------------------------------------
type HmacSha256 = Hmac<Sha256>;

fn hmac_sha256_hex(key: &str, msg: &str) -> Result<String, CoreError> {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(key.as_bytes())
        .map_err(|_| CoreError::Crypto("HMAC init failed".into()))?;
    mac.update(msg.as_bytes());
    Ok(hex::encode(mac.finalize().into_bytes()))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DerivedPasswordRoom {
    pub room_id: String,
    pub gossip_topic: String,
    pub room_key_hex: String,
}

pub fn derive_password_room(password: &str) -> Result<DerivedPasswordRoom, CoreError> {
    let normalized = password.trim();
    if normalized.chars().count() < 3 {
        return Err(CoreError::Validation(
            "A senha da sala deve ter pelo menos 3 caracteres.".into(),
        ));
    }
    let id_mac = hmac_sha256_hex("ridisc:password-room-id:v1", normalized)?;
    let topic_mac = hmac_sha256_hex("ridisc:password-room-topic:v1", normalized)?;
    let key_mac = hmac_sha256_hex("ridisc:password-room-key:v1", normalized)?;
    Ok(DerivedPasswordRoom {
        room_id: format!("pw_{}", &id_mac[..32]),
        gossip_topic: format!("/ridisc/room/v1/{topic_mac}"),
        room_key_hex: key_mac,
    })
}

/// Computes a non-reversible HMAC-SHA256 proof binding a peer's knowledge of a
/// password-room's secret gossip topic to a specific (requester, responder) pair.
pub fn compute_room_sync_proof(
    gossip_topic: &str,
    requester_peer_id: &str,
    responder_peer_id: &str,
) -> Result<String, CoreError> {
    let msg = format!("ridisc:sync-proof:v1:{requester_peer_id}:{responder_peer_id}");
    hmac_sha256_hex(gossip_topic, &msg)
}

pub fn verify_room_sync_proof(
    gossip_topic: &str,
    requester_peer_id: &str,
    responder_peer_id: &str,
    provided_proof: &str,
) -> bool {
    let Ok(expected) = compute_room_sync_proof(gossip_topic, requester_peer_id, responder_peer_id)
    else {
        return false;
    };
    let a = expected.as_bytes();
    let b = provided_proof.trim().as_bytes();
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}
