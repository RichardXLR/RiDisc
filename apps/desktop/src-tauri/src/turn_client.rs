// Pure-Rust RFC 5766 TURN over UDP Client (Zero External Crypto Dependencies)
// - Enables native `str0m` WebRTC screen broadcasts to traverse symmetric CGNAT networks
// - Supports Allocate -> 401 Realm/Nonce challenge -> Long-Term Credential (MD5 + HMAC-SHA1)
// - Supports CreatePermission, Send Indication wrapping, Data Indication unwrapping & Refresh

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV4, ToSocketAddrs, UdpSocket};
use std::time::{Duration, Instant};

use rand::RngCore;

const STUN_MAGIC_COOKIE: u32 = 0x2112_A442;

// TURN/STUN message types
const MSG_ALLOCATE_REQ: u16 = 0x0003;
const MSG_ALLOCATE_OK: u16 = 0x0103;
const MSG_ALLOCATE_ERR: u16 = 0x0113;
const MSG_REFRESH_REQ: u16 = 0x0004;
const MSG_REFRESH_OK: u16 = 0x0104;
const MSG_REFRESH_ERR: u16 = 0x0114;
const MSG_CREATE_PERM_REQ: u16 = 0x0008;
const MSG_CREATE_PERM_OK: u16 = 0x0108;
const MSG_CREATE_PERM_ERR: u16 = 0x0118;
const MSG_CHANNEL_BIND_REQ: u16 = 0x0009;
const MSG_CHANNEL_BIND_OK: u16 = 0x0109;
const MSG_CHANNEL_BIND_ERR: u16 = 0x0119;
const MSG_SEND_INDICATION: u16 = 0x0016;
const MSG_DATA_INDICATION: u16 = 0x0017;

// STUN/TURN attribute types
const ATTR_USERNAME: u16 = 0x0006;
const ATTR_MESSAGE_INTEGRITY: u16 = 0x0008;
const ATTR_ERROR_CODE: u16 = 0x0009;
const ATTR_CHANNEL_NUMBER: u16 = 0x000C;
const ATTR_LIFETIME: u16 = 0x000D;
const ATTR_XOR_PEER_ADDRESS: u16 = 0x0012;
const ATTR_DATA: u16 = 0x0013;
const ATTR_REALM: u16 = 0x0014;
const ATTR_NONCE: u16 = 0x0015;
const ATTR_XOR_RELAYED_ADDRESS: u16 = 0x0016;
const ATTR_REQUESTED_TRANSPORT: u16 = 0x0019;

pub const TURN_CHANNEL_MIN: u16 = 0x4000;
pub const TURN_CHANNEL_MAX: u16 = 0x7FFF;
const MAX_TURN_CHANNELS: usize = 64;

const TURN_REFRESH_INTERVAL: Duration = Duration::from_secs(240);
/// RFC 5766 permissions expire after 300s; refresh proactively at 240s so long streams never drop.
const TURN_PERMISSION_REFRESH_INTERVAL: Duration = Duration::from_secs(240);
/// RFC 5766 channel bindings expire after 600s; refresh proactively at 480s.
const TURN_CHANNEL_REFRESH_INTERVAL: Duration = Duration::from_secs(480);
/// Safe ceiling before 600s RFC 5766 server channel expiry: demote to Send Indication if unconfirmed past 570s.
const TURN_CHANNEL_SAFE_LIFETIME: Duration = Duration::from_secs(570);
const TURN_ALLOC_LIFETIME_SECS: u32 = 600;

#[inline]
fn turn_retry_backoff(retry_attempts: u8) -> Duration {
    let secs = match retry_attempts {
        0 => 2,
        1 => 4,
        2 => 8,
        _ => 10,
    };
    Duration::from_secs(secs)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedTurnUrl {
    pub host: String,
    pub port: u16,
}

pub fn parse_turn_udp_url(raw: &str) -> Option<ParsedTurnUrl> {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("turn:") {
        return None;
    }
    if lower.contains("transport=tcp") {
        return None;
    }
    let rest = &trimmed[5..];
    let host_port = rest.split('?').next()?.trim();
    if host_port.is_empty() {
        return None;
    }
    if host_port.starts_with('[') {
        let close = host_port.find(']')?;
        let host = &host_port[1..close];
        let port = host_port[close + 1..]
            .strip_prefix(':')
            .and_then(|p| p.parse::<u16>().ok())
            .unwrap_or(3478);
        return Some(ParsedTurnUrl {
            host: host.to_string(),
            port,
        });
    }
    if let Some((h, p)) = host_port.rsplit_once(':') {
        let port = p.parse::<u16>().ok()?;
        Some(ParsedTurnUrl {
            host: h.to_string(),
            port,
        })
    } else {
        Some(ParsedTurnUrl {
            host: host_port.to_string(),
            port: 3478,
        })
    }
}

#[derive(Debug, Clone, Copy)]
struct PermissionState {
    confirmed_at: Option<Instant>,
    last_sent: Instant,
    retry_after: Instant,
    retry_attempts: u8,
    pending_tx_id: Option<[u8; 12]>,
}

#[derive(Debug, Clone, Copy)]
struct ChannelBinding {
    channel: u16,
    peer: SocketAddr,
    confirmed: bool,
    confirmed_at: Option<Instant>,
    retry_after: Instant,
    retry_attempts: u8,
    pending_tx_id: Option<[u8; 12]>,
}

pub struct TurnRelaySession {
    socket: UdpSocket,
    server_addr: SocketAddr,
    relayed_addr: SocketAddr,
    local_addr: SocketAddr,
    username: String,
    password: String,
    realm: String,
    nonce: String,
    key: [u8; 16],
    permitted_ips: HashMap<IpAddr, PermissionState>,
    last_permitted_ip: Option<(IpAddr, Instant)>,
    channels_by_peer: HashMap<SocketAddr, ChannelBinding>,
    peer_by_channel: HashMap<u16, SocketAddr>,
    last_channel_peer: Option<(SocketAddr, u16, Instant)>,
    next_channel_num: u16,
    refresh_confirmed_at: Instant,
    refresh_pending_tx_id: Option<[u8; 12]>,
    refresh_retry_after: Instant,
    refresh_retry_attempts: u8,
    next_refresh_check: Instant,
    tx_buf: Vec<u8>,
    tx_rng_state: u64,
    tx_seq: u32,
}

fn seed_fast_rng() -> u64 {
    let mut b = [0u8; 8];
    rand::rngs::OsRng.fill_bytes(&mut b);
    u64::from_le_bytes(b) | 1
}

fn resolve_turn_addr_bounded(host: &str, port: u16, timeout: Duration) -> Result<SocketAddr, String> {
    if let Ok(ip) = host.trim_matches(|c| c == '[' || c == ']').parse::<IpAddr>() {
        return Ok(SocketAddr::new(ip, port));
    }
    let host_owned = host.trim_matches(|c| c == '[' || c == ']').to_string();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let res = (host_owned.as_str(), port)
            .to_socket_addrs()
            .map(|iter| {
                let mut addrs: Vec<SocketAddr> = iter.collect();
                addrs.sort_by_key(|a| if a.is_ipv4() { 0u8 } else { 1u8 });
                addrs.into_iter().next()
            })
            .map_err(|e| e.to_string());
        let _ = tx.send(res);
    });
    match rx.recv_timeout(timeout) {
        Ok(Ok(Some(addr))) => Ok(addr),
        Ok(Ok(None)) => Err(format!("Sem endereço IP para TURN {host}:{port}")),
        Ok(Err(e)) => Err(format!("DNS TURN falhou ({host}:{port}): {e}")),
        Err(_) => Err(format!("Timeout DNS TURN ({host}:{port})")),
    }
}

impl TurnRelaySession {
    pub fn allocate(
        turn_url: &str,
        username: &str,
        credential: &str,
        timeout: Duration,
    ) -> Result<Self, String> {
        let parsed = parse_turn_udp_url(turn_url)
            .ok_or_else(|| format!("URL TURN UDP inválida: {turn_url}"))?;
        // RS-08: Bounded DNS resolution supporting both IPv4 and IPv6 TURN servers
        let server_addr = resolve_turn_addr_bounded(&parsed.host, parsed.port, timeout)?;

        let bind_addr = if server_addr.is_ipv6() { "[::]:0" } else { "0.0.0.0:0" };
        let socket = UdpSocket::bind(bind_addr)
            .map_err(|e| format!("Falha ao abrir socket UDP TURN: {e}"))?;
        // RS-08: 4 MiB UDP buffers so 1080p/4K IDR bursts over TURN never drop in Winsock kernel queue
        crate::native_webrtc::udp_sock_opt::configure_udp_buffers(
            &socket,
            4 * 1024 * 1024,
            4 * 1024 * 1024,
        );
        let local_addr = socket
            .local_addr()
            .map_err(|e| format!("TURN local_addr: {e}"))?;
        let _ = socket.set_read_timeout(Some(timeout));

        // Step 1: Unauthenticated Allocate to elicit 401 Realm + Nonce
        let tx1 = random_tx_id();
        let req1 = build_allocate_request(&tx1, None);
        socket
            .send_to(&req1, server_addr)
            .map_err(|e| format!("TURN send Allocate #1: {e}"))?;

        let mut buf = [0u8; 2048];
        let (n1, _) = socket
            .recv_from(&mut buf)
            .map_err(|e| format!("TURN recv Allocate #1: {e}"))?;
        let resp1 = parse_stun_message(&buf[..n1])
            .ok_or_else(|| "Resposta TURN #1 malformada".to_string())?;
        if resp1.tx_id != tx1 {
            return Err("TURN tx_id mismatch na resposta #1".into());
        }

        if resp1.msg_type == MSG_ALLOCATE_OK {
            let relayed_addr = resp1
                .xor_relayed_addr
                .ok_or_else(|| "TURN Allocate OK sem XOR-RELAYED-ADDRESS".to_string())?;
            let key = compute_turn_long_term_key(username, "", credential);
            let _ = socket.set_nonblocking(true);
            let now = Instant::now();
            return Ok(Self {
                socket,
                server_addr,
                relayed_addr,
                local_addr,
                username: username.to_string(),
                password: credential.to_string(),
                realm: String::new(),
                nonce: String::new(),
                key,
                permitted_ips: HashMap::new(),
                last_permitted_ip: None,
                channels_by_peer: HashMap::new(),
                peer_by_channel: HashMap::new(),
                last_channel_peer: None,
                next_channel_num: TURN_CHANNEL_MIN,
                refresh_confirmed_at: now,
                refresh_pending_tx_id: None,
                refresh_retry_after: now + TURN_REFRESH_INTERVAL,
                refresh_retry_attempts: 0,
                next_refresh_check: now + Duration::from_secs(1),
                tx_buf: Vec::with_capacity(2048),
                tx_rng_state: seed_fast_rng(),
                tx_seq: 0,
            });
        }

        if resp1.msg_type != MSG_ALLOCATE_ERR || resp1.error_code != Some(401) {
            return Err(format!(
                "TURN Allocate rejeitado (tipo=0x{:04x}, erro={:?})",
                resp1.msg_type, resp1.error_code
            ));
        }

        let realm = resp1
            .realm
            .ok_or_else(|| "TURN 401 sem REALM".to_string())?;
        let nonce = resp1
            .nonce
            .ok_or_else(|| "TURN 401 sem NONCE".to_string())?;
        let key = compute_turn_long_term_key(username, &realm, credential);

        // Step 2: Authenticated Allocate with USERNAME + REALM + NONCE + MESSAGE-INTEGRITY
        let tx2 = random_tx_id();
        let req2 = build_allocate_request(&tx2, Some((username, &realm, &nonce, &key)));
        socket
            .send_to(&req2, server_addr)
            .map_err(|e| format!("TURN send Allocate #2: {e}"))?;

        let (n2, _) = socket
            .recv_from(&mut buf)
            .map_err(|e| format!("TURN recv Allocate #2: {e}"))?;
        let resp2 = parse_stun_message(&buf[..n2])
            .ok_or_else(|| "Resposta TURN #2 malformada".to_string())?;
        if resp2.tx_id != tx2 || resp2.msg_type != MSG_ALLOCATE_OK {
            return Err(format!(
                "TURN Allocate autenticado falhou (tipo=0x{:04x}, erro={:?})",
                resp2.msg_type, resp2.error_code
            ));
        }
        let relayed_addr = resp2
            .xor_relayed_addr
            .ok_or_else(|| "TURN Allocate OK sem XOR-RELAYED-ADDRESS".to_string())?;

        let _ = socket.set_nonblocking(true);
        let now = Instant::now();
        Ok(Self {
            socket,
            server_addr,
            relayed_addr,
            local_addr,
            username: username.to_string(),
            password: credential.to_string(),
            realm,
            nonce,
            key,
            permitted_ips: HashMap::new(),
            last_permitted_ip: None,
            channels_by_peer: HashMap::new(),
            peer_by_channel: HashMap::new(),
            last_channel_peer: None,
            next_channel_num: TURN_CHANNEL_MIN,
            refresh_confirmed_at: now,
            refresh_pending_tx_id: None,
            refresh_retry_after: now + TURN_REFRESH_INTERVAL,
            refresh_retry_attempts: 0,
            next_refresh_check: now + Duration::from_secs(1),
            tx_buf: Vec::with_capacity(2048),
            tx_rng_state: seed_fast_rng(),
            tx_seq: 0,
        })
    }

    pub fn relayed_addr(&self) -> SocketAddr {
        self.relayed_addr
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    #[cfg(windows)]
    pub fn raw_socket(&self) -> usize {
        use std::os::windows::io::AsRawSocket;
        self.socket.as_raw_socket() as usize
    }

    /// Fast xorshift64* + sequence tx_id generator for unacknowledged RFC 5766 Send Indications
    /// (eliminates ~2,000 `BCryptGenRandom` OS syscalls/sec on 20 Mbps TURN video streams).
    #[inline]
    fn next_indication_tx_id(&mut self) -> [u8; 12] {
        let mut x = self.tx_rng_state;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.tx_rng_state = x;
        let rnd = x.wrapping_mul(0x2545_F491_4F6C_DD1D);
        self.tx_seq = self.tx_seq.wrapping_add(1);
        let mut tx = [0u8; 12];
        tx[0..8].copy_from_slice(&rnd.to_le_bytes());
        tx[8..12].copy_from_slice(&self.tx_seq.to_le_bytes());
        tx
    }

    fn send_create_permission(&self, peer_ip: IpAddr) -> Option<[u8; 12]> {
        let peer_addr = SocketAddr::new(peer_ip, 0);
        let tx = random_tx_id();
        let pkt = build_create_permission_request(
            &tx,
            peer_addr,
            &self.username,
            &self.realm,
            &self.nonce,
            &self.key,
        );
        if self.socket.send_to(&pkt, self.server_addr).is_ok() {
            Some(tx)
        } else {
            None
        }
    }

    fn send_refresh_now(&self) -> Option<[u8; 12]> {
        let tx = random_tx_id();
        let pkt = build_refresh_request(
            &tx,
            TURN_ALLOC_LIFETIME_SECS,
            &self.username,
            &self.realm,
            &self.nonce,
            &self.key,
        );
        if self.socket.send_to(&pkt, self.server_addr).is_ok() {
            Some(tx)
        } else {
            None
        }
    }

    pub fn ensure_permission(&mut self, peer_addr: SocketAddr) {
        let ip = peer_addr.ip();
        if let Some((cached_ip, ref_ts)) = self.last_permitted_ip {
            if cached_ip == ip && ref_ts.elapsed() < TURN_PERMISSION_REFRESH_INTERVAL {
                return;
            }
        }
        if let Some(&perm) = self.permitted_ips.get(&ip) {
            let ref_ts = perm.confirmed_at.unwrap_or(perm.last_sent);
            if ref_ts.elapsed() < TURN_PERMISSION_REFRESH_INTERVAL {
                self.last_permitted_ip = Some((ip, ref_ts));
                return;
            }
            if let Some(tx_id) = self.send_create_permission(ip) {
                let now = Instant::now();
                if let Some(entry) = self.permitted_ips.get_mut(&ip) {
                    entry.last_sent = now;
                    entry.retry_attempts = 0;
                    entry.retry_after = now + turn_retry_backoff(0);
                    entry.pending_tx_id = Some(tx_id);
                }
                self.last_permitted_ip = Some((ip, now));
            }
            return;
        }
        if let Some(tx_id) = self.send_create_permission(ip) {
            let now = Instant::now();
            self.permitted_ips.insert(
                ip,
                PermissionState {
                    confirmed_at: None,
                    last_sent: now,
                    retry_after: now + turn_retry_backoff(0),
                    retry_attempts: 0,
                    pending_tx_id: Some(tx_id),
                },
            );
            self.last_permitted_ip = Some((ip, now));
        }
    }

    fn send_channel_bind_req(&self, channel: u16, peer_addr: SocketAddr) -> Option<[u8; 12]> {
        let tx = random_tx_id();
        let pkt = build_channel_bind_request(
            &tx,
            channel,
            peer_addr,
            &self.username,
            &self.realm,
            &self.nonce,
            &self.key,
        );
        if self.socket.send_to(&pkt, self.server_addr).is_ok() {
            Some(tx)
        } else {
            None
        }
    }

    fn alloc_channel_number(&mut self) -> Option<u16> {
        if self.channels_by_peer.len() >= MAX_TURN_CHANNELS {
            return None;
        }
        let mut cand = self.next_channel_num.clamp(TURN_CHANNEL_MIN, TURN_CHANNEL_MAX);
        for _ in 0..=MAX_TURN_CHANNELS {
            if !self.peer_by_channel.contains_key(&cand) {
                self.next_channel_num = if cand >= TURN_CHANNEL_MAX {
                    TURN_CHANNEL_MIN
                } else {
                    cand + 1
                };
                return Some(cand);
            }
            cand = if cand >= TURN_CHANNEL_MAX {
                TURN_CHANNEL_MIN
            } else {
                cand + 1
            };
        }
        None
    }

    /// Resolves a confirmed RFC 5766 ChannelData channel for `peer_addr`, initiating or
    /// retrying a non-blocking `ChannelBind` request in the background when unconfirmed,
    /// and falling back safely to Send Indication before the 600s server expiry if unrenewed.
    fn resolve_or_bind_channel_at(&mut self, peer_addr: SocketAddr, now: Instant) -> Option<u16> {
        if let Some((cached_peer, ch, confirmed_at)) = self.last_channel_peer {
            if cached_peer == peer_addr
                && now.saturating_duration_since(confirmed_at) < TURN_CHANNEL_SAFE_LIFETIME
            {
                return Some(ch);
            }
        }
        if let Some(binding) = self.channels_by_peer.get(&peer_addr).copied() {
            if binding.confirmed {
                if let Some(confirmed_at) = binding.confirmed_at {
                    if now.saturating_duration_since(confirmed_at) < TURN_CHANNEL_SAFE_LIFETIME {
                        self.last_channel_peer = Some((peer_addr, binding.channel, confirmed_at));
                        return Some(binding.channel);
                    }
                }
                // Safe lifetime (570s) elapsed without renewal ACK: demote to unconfirmed and
                // fall back to Send Indication so media never suffers a silent 600s blackout.
                if let Some(entry) = self.channels_by_peer.get_mut(&peer_addr) {
                    entry.confirmed = false;
                }
                if self.last_channel_peer.is_some_and(|(p, _, _)| p == peer_addr) {
                    self.last_channel_peer = None;
                }
            }
            if now >= binding.retry_after {
                if let Some(tx_id) = self.send_channel_bind_req(binding.channel, peer_addr) {
                    if let Some(entry) = self.channels_by_peer.get_mut(&peer_addr) {
                        let next_attempts = if entry.pending_tx_id.is_some() {
                            entry.retry_attempts.saturating_add(1)
                        } else {
                            0
                        };
                        entry.retry_attempts = next_attempts;
                        entry.retry_after = now + turn_retry_backoff(next_attempts);
                        entry.pending_tx_id = Some(tx_id);
                    }
                }
            }
            return None;
        }
        let ch = self.alloc_channel_number()?;
        if let Some(tx_id) = self.send_channel_bind_req(ch, peer_addr) {
            self.peer_by_channel.insert(ch, peer_addr);
            self.channels_by_peer.insert(
                peer_addr,
                ChannelBinding {
                    channel: ch,
                    peer: peer_addr,
                    confirmed: false,
                    confirmed_at: None,
                    retry_after: now + turn_retry_backoff(0),
                    retry_attempts: 0,
                    pending_tx_id: Some(tx_id),
                },
            );
        }
        None
    }

    fn send_relayed_at(
        &mut self,
        peer_addr: SocketAddr,
        payload: &[u8],
        now: Instant,
    ) -> std::io::Result<usize> {
        self.ensure_permission(peer_addr);
        self.maybe_refresh_at(now);
        if payload.len() <= usize::from(u16::MAX) {
            if let Some(channel) = self.resolve_or_bind_channel_at(peer_addr, now) {
                write_channel_data_into(&mut self.tx_buf, channel, payload);
                return self.socket.send_to(&self.tx_buf, self.server_addr);
            }
        }
        let tx = self.next_indication_tx_id();
        write_send_indication_into(&mut self.tx_buf, &tx, peer_addr, payload);
        self.socket.send_to(&self.tx_buf, self.server_addr)
    }

    pub fn send_relayed(&mut self, peer_addr: SocketAddr, payload: &[u8]) -> std::io::Result<usize> {
        self.send_relayed_at(peer_addr, payload, Instant::now())
    }

    /// Zero-copy non-blocking drain returning `(remote_peer_addr, &scratch[start..end])` directly
    /// from the caller's scratch buffer without allocating a `Vec<u8>` per RTP/RTCP packet.
    /// Supports both 4-byte RFC 5766 `ChannelData` (`0x4000..=0x7FFF`) and `Data Indication`.
    pub fn try_recv_relayed_slice<'a>(
        &mut self,
        scratch: &'a mut [u8],
    ) -> Option<(SocketAddr, &'a [u8])> {
        self.maybe_refresh();
        let (peer, start, end) = loop {
            match self.socket.recv_from(scratch) {
                Ok((n, src)) if src == self.server_addr => {
                    // Fast path: 4-byte RFC 5766 ChannelData (top 2 bits == 01, saves 32B/pkt)
                    if let Some((ch, (start, end))) = parse_channel_data_range(&scratch[..n]) {
                        if let Some(&peer) = self.peer_by_channel.get(&ch) {
                            break Some((peer, start, end));
                        }
                        continue;
                    }
                    if let Some((peer, (start, end))) = parse_data_indication_range(&scratch[..n]) {
                        break Some((peer, start, end));
                    }
                    // Handle ChannelBind Success/Error and 438 Stale Nonce responses seamlessly.
                    self.handle_control_packet(&scratch[..n]);
                }
                Ok(_) => continue,
                Err(_) => break None,
            }
        }?;
        Some((peer, &scratch[start..end]))
    }

    /// Drains one relayed UDP datagram from the TURN socket (non-blocking),
    /// unwrapping RFC 5766 Data Indications into `(remote_peer_addr, inner_payload)`
    /// and transparently handling RFC 5389 `438 Stale Nonce` challenges on Refresh/CreatePermission.
    pub fn try_recv_relayed(&mut self, scratch: &mut [u8]) -> Option<(SocketAddr, Vec<u8>)> {
        self.try_recv_relayed_slice(scratch)
            .map(|(peer, slice)| (peer, slice.to_vec()))
    }

    fn handle_control_packet(&mut self, pkt: &[u8]) {
        if let Some(parsed) = parse_stun_message(pkt) {
            if parsed.msg_type == MSG_REFRESH_OK {
                if self.refresh_pending_tx_id == Some(parsed.tx_id) {
                    let now = Instant::now();
                    self.refresh_confirmed_at = now;
                    self.refresh_pending_tx_id = None;
                    self.refresh_retry_attempts = 0;
                    self.refresh_retry_after = now + TURN_REFRESH_INTERVAL;
                }
                return;
            }
            if parsed.msg_type == MSG_REFRESH_ERR && parsed.error_code != Some(438) {
                if self.refresh_pending_tx_id == Some(parsed.tx_id) {
                    let now = Instant::now();
                    let next_attempts = self.refresh_retry_attempts.saturating_add(1);
                    self.refresh_retry_attempts = next_attempts;
                    self.refresh_retry_after = now + turn_retry_backoff(next_attempts);
                }
                return;
            }
            if parsed.msg_type == MSG_CREATE_PERM_OK {
                let now = Instant::now();
                let mut confirmed_ip: Option<IpAddr> = None;
                for (&ip, perm) in self.permitted_ips.iter_mut() {
                    if perm.pending_tx_id == Some(parsed.tx_id) {
                        perm.confirmed_at = Some(now);
                        perm.pending_tx_id = None;
                        perm.retry_attempts = 0;
                        perm.retry_after = now + TURN_PERMISSION_REFRESH_INTERVAL;
                        confirmed_ip = Some(ip);
                        break;
                    }
                }
                if let Some(ip) = confirmed_ip {
                    if self.last_permitted_ip.is_some_and(|(c, _)| c == ip) {
                        self.last_permitted_ip = Some((ip, now));
                    }
                }
                return;
            }
            if parsed.msg_type == MSG_CREATE_PERM_ERR && parsed.error_code != Some(438) {
                let now = Instant::now();
                for perm in self.permitted_ips.values_mut() {
                    if perm.pending_tx_id == Some(parsed.tx_id) {
                        let next_attempts = perm.retry_attempts.saturating_add(1);
                        perm.retry_attempts = next_attempts;
                        perm.retry_after = now + turn_retry_backoff(next_attempts);
                        break;
                    }
                }
                return;
            }
            if parsed.msg_type == MSG_CHANNEL_BIND_OK {
                let now = Instant::now();
                let mut confirmed_entry: Option<(SocketAddr, u16)> = None;
                for binding in self.channels_by_peer.values_mut() {
                    if binding.pending_tx_id == Some(parsed.tx_id) {
                        binding.confirmed = true;
                        binding.confirmed_at = Some(now);
                        binding.pending_tx_id = None;
                        binding.retry_attempts = 0;
                        binding.retry_after = now + TURN_CHANNEL_REFRESH_INTERVAL;
                        confirmed_entry = Some((binding.peer, binding.channel));
                        break;
                    }
                }
                if let Some((peer, ch)) = confirmed_entry {
                    self.last_channel_peer = Some((peer, ch, now));
                }
                return;
            }
            if parsed.msg_type == MSG_CHANNEL_BIND_ERR && parsed.error_code != Some(438) {
                // Server rejected ChannelBind (non-438): back off for 60s and continue on Send/Data Indications.
                let now = Instant::now();
                for binding in self.channels_by_peer.values_mut() {
                    if binding.pending_tx_id == Some(parsed.tx_id) {
                        binding.confirmed = false;
                        binding.confirmed_at = None;
                        binding.pending_tx_id = None;
                        binding.retry_attempts = 0;
                        binding.retry_after = now + Duration::from_secs(60);
                        if self.last_channel_peer.is_some_and(|(p, _, _)| p == binding.peer) {
                            self.last_channel_peer = None;
                        }
                        break;
                    }
                }
                return;
            }
            if parsed.error_code == Some(438) {
                if let Some(new_nonce) = parsed.nonce {
                    if !new_nonce.is_empty() && new_nonce != self.nonce {
                        self.nonce = new_nonce;
                        if let Some(new_realm) = parsed.realm {
                            if !new_realm.is_empty() && new_realm != self.realm {
                                self.realm = new_realm;
                                // RS-08: Recompute RFC 5389 long-term key when TURN server rotates realm
                                self.key = compute_turn_long_term_key(
                                    &self.username,
                                    &self.realm,
                                    &self.password,
                                );
                            }
                        }
                        let now = Instant::now();
                        self.next_refresh_check = now + Duration::from_secs(1);
                        // NOTE: Never advance `*_confirmed_at` on 438 re-send; only server 0x0104/0x0108/0x0109 ACKs confirm!
                        if let Some(tx_id) = self.send_refresh_now() {
                            self.refresh_pending_tx_id = Some(tx_id);
                            self.refresh_retry_attempts = 0;
                            self.refresh_retry_after = now + turn_retry_backoff(0);
                        }
                        let active_ips: Vec<IpAddr> =
                            self.permitted_ips.keys().copied().collect();
                        for ip in active_ips {
                            if let Some(tx_id) = self.send_create_permission(ip) {
                                if let Some(entry) = self.permitted_ips.get_mut(&ip) {
                                    entry.last_sent = now;
                                    entry.retry_attempts = 0;
                                    entry.retry_after = now + turn_retry_backoff(0);
                                    entry.pending_tx_id = Some(tx_id);
                                }
                            }
                        }
                        if !self.channels_by_peer.is_empty() {
                            let active_channels: Vec<(SocketAddr, u16)> = self
                                .channels_by_peer
                                .values()
                                .map(|b| (b.peer, b.channel))
                                .collect();
                            for (peer, ch) in active_channels {
                                if let Some(tx_id) = self.send_channel_bind_req(ch, peer) {
                                    if let Some(entry) = self.channels_by_peer.get_mut(&peer) {
                                        entry.retry_attempts = 0;
                                        entry.retry_after = now + turn_retry_backoff(0);
                                        entry.pending_tx_id = Some(tx_id);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    fn maybe_refresh(&mut self) {
        self.maybe_refresh_at(Instant::now());
    }

    fn maybe_refresh_at(&mut self, now: Instant) {
        if now < self.next_refresh_check {
            return;
        }
        self.next_refresh_check = now + Duration::from_secs(1);

        // 1. Allocation Refresh: retry unacknowledged requests OR proactively renew at 240s after ACK.
        let refresh_retry_due =
            self.refresh_pending_tx_id.is_some() && now >= self.refresh_retry_after;
        let refresh_renew_due = self.refresh_pending_tx_id.is_none()
            && now.saturating_duration_since(self.refresh_confirmed_at) >= TURN_REFRESH_INTERVAL;
        if refresh_retry_due || refresh_renew_due {
            if let Some(tx_id) = self.send_refresh_now() {
                let next_attempts = if refresh_retry_due {
                    self.refresh_retry_attempts.saturating_add(1)
                } else {
                    0
                };
                self.refresh_pending_tx_id = Some(tx_id);
                self.refresh_retry_attempts = next_attempts;
                self.refresh_retry_after = now + turn_retry_backoff(next_attempts);
            }
        }

        // 2. Peer CreatePermission: retry unacknowledged requests OR proactively renew at 240s after ACK.
        let any_perm_due = self.permitted_ips.values().any(|p| {
            (p.pending_tx_id.is_some() && now >= p.retry_after)
                || (p.pending_tx_id.is_none()
                    && p.confirmed_at.is_some_and(|c| {
                        now.saturating_duration_since(c) >= TURN_PERMISSION_REFRESH_INTERVAL
                    }))
                || (p.pending_tx_id.is_none() && p.confirmed_at.is_none() && now >= p.retry_after)
        });
        if any_perm_due {
            let due_ips: Vec<(IpAddr, bool)> = self
                .permitted_ips
                .iter()
                .filter_map(|(&ip, p)| {
                    let retry_due = p.pending_tx_id.is_some() && now >= p.retry_after;
                    let renew_due = p.pending_tx_id.is_none()
                        && p.confirmed_at.is_some_and(|c| {
                            now.saturating_duration_since(c) >= TURN_PERMISSION_REFRESH_INTERVAL
                        });
                    let unconfirmed_due = p.pending_tx_id.is_none()
                        && p.confirmed_at.is_none()
                        && now >= p.retry_after;
                    if retry_due || renew_due || unconfirmed_due {
                        Some((ip, retry_due))
                    } else {
                        None
                    }
                })
                .collect();
            for (ip, was_retry) in due_ips {
                if let Some(tx_id) = self.send_create_permission(ip) {
                    if let Some(entry) = self.permitted_ips.get_mut(&ip) {
                        let next_attempts = if was_retry {
                            entry.retry_attempts.saturating_add(1)
                        } else {
                            0
                        };
                        entry.last_sent = now;
                        entry.retry_attempts = next_attempts;
                        entry.retry_after = now + turn_retry_backoff(next_attempts);
                        entry.pending_tx_id = Some(tx_id);
                    }
                }
            }
        }

        // 3. ChannelBind: retry ANY pending binding (including confirmed==true in renewal!)
        //    OR start proactive renewal at 480s after last confirmed_at ACK.
        let any_chan_due = self.channels_by_peer.values().any(|b| {
            (b.pending_tx_id.is_some() && now >= b.retry_after)
                || (b.pending_tx_id.is_none()
                    && b.confirmed
                    && b.confirmed_at.is_some_and(|c| {
                        now.saturating_duration_since(c) >= TURN_CHANNEL_REFRESH_INTERVAL
                    }))
        });
        if any_chan_due {
            let due_chans: Vec<(SocketAddr, u16, bool)> = self
                .channels_by_peer
                .values()
                .filter_map(|b| {
                    let retry_due = b.pending_tx_id.is_some() && now >= b.retry_after;
                    let renew_due = b.pending_tx_id.is_none()
                        && b.confirmed
                        && b.confirmed_at.is_some_and(|c| {
                            now.saturating_duration_since(c) >= TURN_CHANNEL_REFRESH_INTERVAL
                        });
                    if retry_due || renew_due {
                        Some((b.peer, b.channel, retry_due))
                    } else {
                        None
                    }
                })
                .collect();
            for (peer, ch, was_retry) in due_chans {
                if let Some(tx_id) = self.send_channel_bind_req(ch, peer) {
                    if let Some(entry) = self.channels_by_peer.get_mut(&peer) {
                        let next_attempts = if was_retry {
                            entry.retry_attempts.saturating_add(1)
                        } else {
                            0
                        };
                        entry.retry_attempts = next_attempts;
                        entry.retry_after = now + turn_retry_backoff(next_attempts);
                        entry.pending_tx_id = Some(tx_id);
                    }
                }
            }
        }
    }
}

impl Drop for TurnRelaySession {
    fn drop(&mut self) {
        let tx = random_tx_id();
        let pkt = build_refresh_request(
            &tx,
            0,
            &self.username,
            &self.realm,
            &self.nonce,
            &self.key,
        );
        let _ = self.socket.send_to(&pkt, self.server_addr);
    }
}

// ---------------------------------------------------------------------------
// RFC 5389 / RFC 5766 Wire Encoding & Decoding
// ---------------------------------------------------------------------------

fn random_tx_id() -> [u8; 12] {
    let mut tx = [0u8; 12];
    rand::rngs::OsRng.fill_bytes(&mut tx);
    tx
}

fn push_attr(buf: &mut Vec<u8>, attr_type: u16, value: &[u8]) {
    buf.extend_from_slice(&attr_type.to_be_bytes());
    buf.extend_from_slice(&(value.len() as u16).to_be_bytes());
    buf.extend_from_slice(value);
    let pad = (4 - (value.len() % 4)) % 4;
    for _ in 0..pad {
        buf.push(0);
    }
}

#[inline]
fn encode_xor_addr_stack(addr: SocketAddr, tx_id: &[u8; 12]) -> ([u8; 20], usize) {
    let mut out = [0u8; 20];
    let xport = addr.port() ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
    match addr.ip() {
        IpAddr::V4(v4) => {
            out[0] = 0;
            out[1] = 0x01; // IPv4
            out[2..4].copy_from_slice(&xport.to_be_bytes());
            let xip = u32::from(v4) ^ STUN_MAGIC_COOKIE;
            out[4..8].copy_from_slice(&xip.to_be_bytes());
            (out, 8)
        }
        IpAddr::V6(v6) => {
            out[0] = 0;
            out[1] = 0x02; // IPv6
            out[2..4].copy_from_slice(&xport.to_be_bytes());
            let mut mask = [0u8; 16];
            mask[..4].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
            mask[4..].copy_from_slice(tx_id);
            let octs = v6.octets();
            for i in 0..16 {
                out[4 + i] = octs[i] ^ mask[i];
            }
            (out, 20)
        }
    }
}

fn decode_xor_addr(val: &[u8], tx_id: &[u8; 12]) -> Option<SocketAddr> {
    if val.len() < 8 {
        return None;
    }
    let family = val[1];
    let xport = u16::from_be_bytes([val[2], val[3]]);
    let port = xport ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
    if family == 0x01 && val.len() >= 8 {
        let xip = u32::from_be_bytes([val[4], val[5], val[6], val[7]]);
        let ip = Ipv4Addr::from(xip ^ STUN_MAGIC_COOKIE);
        Some(SocketAddr::V4(SocketAddrV4::new(ip, port)))
    } else if family == 0x02 && val.len() >= 20 {
        let mut mask = [0u8; 16];
        mask[..4].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
        mask[4..].copy_from_slice(tx_id);
        let mut ip = [0u8; 16];
        for i in 0..16 {
            ip[i] = val[4 + i] ^ mask[i];
        }
        Some(SocketAddr::new(IpAddr::V6(ip.into()), port))
    } else {
        None
    }
}

fn finalize_stun_header(buf: &mut [u8]) {
    let body_len = (buf.len().saturating_sub(20)) as u16;
    buf[2..4].copy_from_slice(&body_len.to_be_bytes());
}

fn append_message_integrity(buf: &mut Vec<u8>, key: &[u8; 16]) {
    // Length field during HMAC calculation includes the 24-byte MESSAGE-INTEGRITY attribute itself
    let len_with_mi = (buf.len().saturating_sub(20) + 24) as u16;
    buf[2..4].copy_from_slice(&len_with_mi.to_be_bytes());
    let mac = hmac_sha1(key, buf);
    push_attr(buf, ATTR_MESSAGE_INTEGRITY, &mac);
    finalize_stun_header(buf);
}

fn init_stun_header(msg_type: u16, tx_id: &[u8; 12]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(128);
    buf.extend_from_slice(&msg_type.to_be_bytes());
    buf.extend_from_slice(&0u16.to_be_bytes());
    buf.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
    buf.extend_from_slice(tx_id);
    buf
}

pub fn build_allocate_request(
    tx_id: &[u8; 12],
    auth: Option<(&str, &str, &str, &[u8; 16])>,
) -> Vec<u8> {
    let mut buf = init_stun_header(MSG_ALLOCATE_REQ, tx_id);
    // REQUESTED-TRANSPORT = UDP (17 << 24)
    push_attr(&mut buf, ATTR_REQUESTED_TRANSPORT, &[17, 0, 0, 0]);
    push_attr(&mut buf, ATTR_LIFETIME, &TURN_ALLOC_LIFETIME_SECS.to_be_bytes());
    if let Some((user, realm, nonce, key)) = auth {
        push_attr(&mut buf, ATTR_USERNAME, user.as_bytes());
        if !realm.is_empty() {
            push_attr(&mut buf, ATTR_REALM, realm.as_bytes());
        }
        if !nonce.is_empty() {
            push_attr(&mut buf, ATTR_NONCE, nonce.as_bytes());
        }
        append_message_integrity(&mut buf, key);
    } else {
        finalize_stun_header(&mut buf);
    }
    buf
}

pub fn build_refresh_request(
    tx_id: &[u8; 12],
    lifetime_secs: u32,
    user: &str,
    realm: &str,
    nonce: &str,
    key: &[u8; 16],
) -> Vec<u8> {
    let mut buf = init_stun_header(MSG_REFRESH_REQ, tx_id);
    push_attr(&mut buf, ATTR_LIFETIME, &lifetime_secs.to_be_bytes());
    if !user.is_empty() {
        push_attr(&mut buf, ATTR_USERNAME, user.as_bytes());
    }
    if !realm.is_empty() {
        push_attr(&mut buf, ATTR_REALM, realm.as_bytes());
    }
    if !nonce.is_empty() {
        push_attr(&mut buf, ATTR_NONCE, nonce.as_bytes());
    }
    append_message_integrity(&mut buf, key);
    buf
}

pub fn build_create_permission_request(
    tx_id: &[u8; 12],
    peer_addr: SocketAddr,
    user: &str,
    realm: &str,
    nonce: &str,
    key: &[u8; 16],
) -> Vec<u8> {
    let mut buf = init_stun_header(MSG_CREATE_PERM_REQ, tx_id);
    let (xpeer, xlen) = encode_xor_addr_stack(peer_addr, tx_id);
    push_attr(&mut buf, ATTR_XOR_PEER_ADDRESS, &xpeer[..xlen]);
    if !user.is_empty() {
        push_attr(&mut buf, ATTR_USERNAME, user.as_bytes());
    }
    if !realm.is_empty() {
        push_attr(&mut buf, ATTR_REALM, realm.as_bytes());
    }
    if !nonce.is_empty() {
        push_attr(&mut buf, ATTR_NONCE, nonce.as_bytes());
    }
    append_message_integrity(&mut buf, key);
    buf
}

pub fn build_channel_bind_request(
    tx_id: &[u8; 12],
    channel_number: u16,
    peer_addr: SocketAddr,
    user: &str,
    realm: &str,
    nonce: &str,
    key: &[u8; 16],
) -> Vec<u8> {
    let mut buf = init_stun_header(MSG_CHANNEL_BIND_REQ, tx_id);
    let ch_bytes = channel_number.to_be_bytes();
    push_attr(&mut buf, ATTR_CHANNEL_NUMBER, &[ch_bytes[0], ch_bytes[1], 0, 0]);
    let (xpeer, xlen) = encode_xor_addr_stack(peer_addr, tx_id);
    push_attr(&mut buf, ATTR_XOR_PEER_ADDRESS, &xpeer[..xlen]);
    if !user.is_empty() {
        push_attr(&mut buf, ATTR_USERNAME, user.as_bytes());
    }
    if !realm.is_empty() {
        push_attr(&mut buf, ATTR_REALM, realm.as_bytes());
    }
    if !nonce.is_empty() {
        push_attr(&mut buf, ATTR_NONCE, nonce.as_bytes());
    }
    append_message_integrity(&mut buf, key);
    buf
}

/// Encodes a 4-byte RFC 5766 `ChannelData` packet (`0x4000..=0x7FFF`) directly into `buf`
/// (-32 bytes wire overhead vs Send Indication, zero heap allocation when `buf` is reused).
#[inline]
pub fn write_channel_data_into(buf: &mut Vec<u8>, channel_number: u16, payload: &[u8]) {
    buf.clear();
    let needed = 4 + payload.len();
    if buf.capacity() < needed {
        buf.reserve(needed);
    }
    buf.extend_from_slice(&channel_number.to_be_bytes());
    buf.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    buf.extend_from_slice(payload);
}

/// Zero-allocation RFC 5766 §11.4 `ChannelData` parser returning `(channel_number, (start, end))`.
/// Accepts optional 4-byte trailing padding over UDP (`packet.len() >= 4 + length`).
#[inline]
pub fn parse_channel_data_range(packet: &[u8]) -> Option<(u16, (usize, usize))> {
    if packet.len() < 4 {
        return None;
    }
    let ch = u16::from_be_bytes([packet[0], packet[1]]);
    if !(TURN_CHANNEL_MIN..=TURN_CHANNEL_MAX).contains(&ch) {
        return None;
    }
    let data_len = u16::from_be_bytes([packet[2], packet[3]]) as usize;
    let end = 4usize.checked_add(data_len)?;
    if end > packet.len() {
        return None;
    }
    Some((ch, (4, end)))
}

#[inline]
pub fn write_send_indication_into(
    buf: &mut Vec<u8>,
    tx_id: &[u8; 12],
    peer_addr: SocketAddr,
    payload: &[u8],
) {
    buf.clear();
    let needed = 20 + 24 + 4 + payload.len() + 3;
    if buf.capacity() < needed {
        buf.reserve(needed - buf.len());
    }
    buf.extend_from_slice(&MSG_SEND_INDICATION.to_be_bytes());
    buf.extend_from_slice(&0u16.to_be_bytes());
    buf.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
    buf.extend_from_slice(tx_id);
    let (xpeer, xlen) = encode_xor_addr_stack(peer_addr, tx_id);
    push_attr(buf, ATTR_XOR_PEER_ADDRESS, &xpeer[..xlen]);
    push_attr(buf, ATTR_DATA, payload);
    finalize_stun_header(buf);
}

pub fn build_send_indication(tx_id: &[u8; 12], peer_addr: SocketAddr, payload: &[u8]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(20 + 24 + 4 + payload.len() + 3);
    write_send_indication_into(&mut buf, tx_id, peer_addr, payload);
    buf
}

/// Zero-allocation parser for RFC 5766 Data Indication (`0x0017`) returning `(peer_addr, (data_start, data_end))`.
#[inline]
fn parse_data_indication_range(packet: &[u8]) -> Option<(SocketAddr, (usize, usize))> {
    if packet.len() < 20 {
        return None;
    }
    let msg_type = u16::from_be_bytes([packet[0], packet[1]]);
    if msg_type != MSG_DATA_INDICATION {
        return None;
    }
    let cookie = u32::from_be_bytes([packet[4], packet[5], packet[6], packet[7]]);
    if cookie != STUN_MAGIC_COOKIE {
        return None;
    }
    let body_len = u16::from_be_bytes([packet[2], packet[3]]) as usize;
    let end = 20usize.checked_add(body_len)?;
    if end > packet.len() {
        return None;
    }
    let mut tx_id = [0u8; 12];
    tx_id.copy_from_slice(&packet[8..20]);

    let mut peer_addr: Option<SocketAddr> = None;
    let mut data_range: Option<(usize, usize)> = None;
    let mut pos = 20usize;
    while pos + 4 <= end {
        let atype = u16::from_be_bytes([packet[pos], packet[pos + 1]]);
        let alen = u16::from_be_bytes([packet[pos + 2], packet[pos + 3]]) as usize;
        pos += 4;
        if pos + alen > end {
            break;
        }
        match atype {
            ATTR_XOR_PEER_ADDRESS => {
                peer_addr = decode_xor_addr(&packet[pos..pos + alen], &tx_id);
            }
            ATTR_DATA => {
                data_range = Some((pos, pos + alen));
            }
            _ => {}
        }
        let pad = (4 - (alen % 4)) % 4;
        pos = pos.saturating_add(alen + pad);
    }
    Some((peer_addr?, data_range?))
}

pub fn parse_data_indication(packet: &[u8]) -> Option<(SocketAddr, Vec<u8>)> {
    let (peer, (start, end)) = parse_data_indication_range(packet)?;
    Some((peer, packet[start..end].to_vec()))
}

#[derive(Debug)]
pub struct ParsedStunMessage {
    pub msg_type: u16,
    pub tx_id: [u8; 12],
    pub xor_relayed_addr: Option<SocketAddr>,
    pub xor_peer_addr: Option<SocketAddr>,
    pub data: Option<Vec<u8>>,
    pub realm: Option<String>,
    pub nonce: Option<String>,
    pub error_code: Option<u16>,
}

pub fn parse_stun_message(packet: &[u8]) -> Option<ParsedStunMessage> {
    if packet.len() < 20 {
        return None;
    }
    let cookie = u32::from_be_bytes([packet[4], packet[5], packet[6], packet[7]]);
    if cookie != STUN_MAGIC_COOKIE {
        return None;
    }
    let msg_type = u16::from_be_bytes([packet[0], packet[1]]);
    let body_len = u16::from_be_bytes([packet[2], packet[3]]) as usize;
    if 20 + body_len > packet.len() {
        return None;
    }
    let mut tx_id = [0u8; 12];
    tx_id.copy_from_slice(&packet[8..20]);

    let mut out = ParsedStunMessage {
        msg_type,
        tx_id,
        xor_relayed_addr: None,
        xor_peer_addr: None,
        data: None,
        realm: None,
        nonce: None,
        error_code: None,
    };

    let mut pos = 20usize;
    let end = 20 + body_len;
    while pos + 4 <= end {
        let atype = u16::from_be_bytes([packet[pos], packet[pos + 1]]);
        let alen = u16::from_be_bytes([packet[pos + 2], packet[pos + 3]]) as usize;
        pos += 4;
        if pos + alen > end {
            break;
        }
        let val = &packet[pos..pos + alen];
        match atype {
            ATTR_XOR_RELAYED_ADDRESS => out.xor_relayed_addr = decode_xor_addr(val, &tx_id),
            ATTR_XOR_PEER_ADDRESS => out.xor_peer_addr = decode_xor_addr(val, &tx_id),
            ATTR_DATA => out.data = Some(val.to_vec()),
            ATTR_REALM => out.realm = std::str::from_utf8(val).ok().map(|s| s.to_string()),
            ATTR_NONCE => out.nonce = std::str::from_utf8(val).ok().map(|s| s.to_string()),
            ATTR_ERROR_CODE if val.len() >= 4 => {
                let class = (val[2] & 0x07) as u16;
                let num = val[3] as u16;
                out.error_code = Some(class * 100 + num);
            }
            _ => {}
        }
        let pad = (4 - (alen % 4)) % 4;
        pos = pos.saturating_add(alen + pad);
    }

    Some(out)
}

// ---------------------------------------------------------------------------
// Compact RFC 1321 MD5 + RFC 3174 SHA-1 + RFC 2104 HMAC-SHA1 (for RFC 5389/5766)
// ---------------------------------------------------------------------------

pub fn compute_turn_long_term_key(username: &str, realm: &str, password: &str) -> [u8; 16] {
    let input = format!("{username}:{realm}:{password}");
    md5_digest(input.as_bytes())
}

fn md5_digest(data: &[u8]) -> [u8; 16] {
    const S: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
        5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
        4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
        6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    const K: [u32; 64] = [
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
        0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
        0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
        0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
        0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
        0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
        0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
        0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = data.to_vec();
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_le_bytes());

    let (mut a0, mut b0, mut c0, mut d0) = (0x67452301u32, 0xefcdab89u32, 0x98badcfeu32, 0x10325476u32);
    for chunk in msg.chunks_exact(64) {
        let mut m = [0u32; 16];
        for i in 0..16 {
            m[i] = u32::from_le_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
        for i in 0..64 {
            let (f, g) = match i {
                0..=15 => ((b & c) | ((!b) & d), i),
                16..=31 => ((d & b) | ((!d) & c), (5 * i + 1) % 16),
                32..=47 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | (!d)), (7 * i) % 16),
            };
            let f = f.wrapping_add(a).wrapping_add(K[i]).wrapping_add(m[g]);
            a = d;
            d = c;
            c = b;
            b = b.wrapping_add(f.rotate_left(S[i]));
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }
    let mut out = [0u8; 16];
    out[0..4].copy_from_slice(&a0.to_le_bytes());
    out[4..8].copy_from_slice(&b0.to_le_bytes());
    out[8..12].copy_from_slice(&c0.to_le_bytes());
    out[12..16].copy_from_slice(&d0.to_le_bytes());
    out
}

fn sha1_digest(data: &[u8]) -> [u8; 20] {
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = data.to_vec();
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    let mut h = [0x67452301u32, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h[0], h[1], h[2], h[3], h[4]);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A827999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDCu32),
                _ => (b ^ c ^ d, 0xCA62C1D6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }
    let mut out = [0u8; 20];
    for i in 0..5 {
        out[i * 4..(i + 1) * 4].copy_from_slice(&h[i].to_be_bytes());
    }
    out
}

pub fn hmac_sha1(key: &[u8], data: &[u8]) -> [u8; 20] {
    let mut k_block = [0u8; 64];
    if key.len() > 64 {
        let d = sha1_digest(key);
        k_block[..20].copy_from_slice(&d);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= k_block[i];
        opad[i] ^= k_block[i];
    }
    let mut inner = Vec::with_capacity(64 + data.len());
    inner.extend_from_slice(&ipad);
    inner.extend_from_slice(data);
    let inner_hash = sha1_digest(&inner);

    let mut outer = Vec::with_capacity(64 + 20);
    outer.extend_from_slice(&opad);
    outer.extend_from_slice(&inner_hash);
    sha1_digest(&outer)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn turn_url_parser_crypto_and_indications_match_rfc5766() {
        // 1. URL parsing
        assert_eq!(
            parse_turn_udp_url("turn:relay.ridisc.dev:3478?transport=udp"),
            Some(ParsedTurnUrl {
                host: "relay.ridisc.dev".into(),
                port: 3478
            })
        );
        assert_eq!(parse_turn_udp_url("turn:relay.ridisc.dev:3478?transport=tcp"), None);
        assert_eq!(parse_turn_udp_url("stun:stun.l.google.com:19302"), None);

        // 2. RFC 1321 MD5 test vector ("abc") & RFC 5389 long-term key vector
        assert_eq!(
            hex::encode(md5_digest(b"abc")),
            "900150983cd24fb0d6963f7d28e17f72"
        );
        assert_eq!(
            hex::encode(sha1_digest(b"abc")),
            "a9993e364706816aba3e25717850c26c9cd0d89d"
        );
        let key = compute_turn_long_term_key("user", "example.org", "pass");
        assert_eq!(key, md5_digest(b"user:example.org:pass"));

        // 3. Allocate request + Send/Data indication roundtrip
        let tx = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
        let alloc = build_allocate_request(&tx, Some(("user", "example.org", "nonce1", &key)));
        let parsed_alloc = parse_stun_message(&alloc).expect("parse allocate");
        assert_eq!(parsed_alloc.msg_type, MSG_ALLOCATE_REQ);
        assert_eq!(parsed_alloc.realm.as_deref(), Some("example.org"));
        assert_eq!(parsed_alloc.nonce.as_deref(), Some("nonce1"));

        let peer = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::new(203, 0, 113, 42), 54321));
        let send_ind = build_send_indication(&tx, peer, b"RTP_PAYLOAD_XYZ");
        // Convert Send Indication header (0x0016) -> Data Indication (0x0017) to verify unwrap
        let mut data_ind = send_ind.clone();
        data_ind[0..2].copy_from_slice(&MSG_DATA_INDICATION.to_be_bytes());
        let (decoded_peer, decoded_payload) =
            parse_data_indication(&data_ind).expect("parse data indication");
        assert_eq!(decoded_peer, peer);
        assert_eq!(decoded_payload, b"RTP_PAYLOAD_XYZ");
    }

    #[test]
    fn bug_rs_07_turn_permission_refresh_and_stale_nonce_438_rotation() {
        // Spin up a mock loopback UDP TURN server to verify permission refresh + 438 Stale Nonce rotation!
        let server = UdpSocket::bind("127.0.0.1:0").expect("bind mock TURN server");
        let server_addr = server.local_addr().unwrap();
        let _ = server.set_read_timeout(Some(Duration::from_millis(400)));

        let client_sock = UdpSocket::bind("127.0.0.1:0").expect("bind mock TURN client");
        let local_addr = client_sock.local_addr().unwrap();
        let _ = client_sock.set_nonblocking(true);

        let key = compute_turn_long_term_key("u", "realm1", "p");
        let peer = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::new(198, 51, 100, 7), 40000));

        let mut sess = TurnRelaySession {
            socket: client_sock,
            server_addr,
            relayed_addr: SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::new(203, 0, 113, 1), 50000)),
            local_addr,
            username: "u".into(),
            password: "p".into(),
            realm: "realm1".into(),
            nonce: "old_nonce".into(),
            key,
            permitted_ips: HashMap::new(),
            last_permitted_ip: None,
            channels_by_peer: HashMap::new(),
            peer_by_channel: HashMap::new(),
            last_channel_peer: None,
            next_channel_num: TURN_CHANNEL_MIN,
            refresh_confirmed_at: Instant::now(),
            refresh_pending_tx_id: None,
            refresh_retry_after: Instant::now() + TURN_REFRESH_INTERVAL,
            refresh_retry_attempts: 0,
            next_refresh_check: Instant::now() + Duration::from_secs(1),
            tx_buf: Vec::with_capacity(2048),
            tx_rng_state: 0x1234_5678_9ABC_DEF1,
            tx_seq: 0,
        };

        // 1. First ensure_permission sends CreatePermission with old_nonce
        sess.ensure_permission(peer);
        let mut srv_buf = [0u8; 1024];
        let (n1, cli_addr) = server.recv_from(&mut srv_buf).expect("recv create_perm #1");
        let p1 = parse_stun_message(&srv_buf[..n1]).expect("parse create_perm #1");
        assert_eq!(p1.msg_type, MSG_CREATE_PERM_REQ);
        assert_eq!(p1.nonce.as_deref(), Some("old_nonce"));

        // 2. Server responds with 438 Stale Nonce containing "fresh_nonce_2"
        let mut err438 = Vec::new();
        err438.extend_from_slice(&0x0118u16.to_be_bytes()); // CreatePermission Error Response
        err438.extend_from_slice(&0u16.to_be_bytes());
        err438.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
        err438.extend_from_slice(&p1.tx_id);
        let mut ec_val = vec![0u8, 0u8, 4u8, 38u8]; // class 4, number 38 -> 438
        ec_val.extend_from_slice(b"Stale Nonce");
        push_attr(&mut err438, ATTR_ERROR_CODE, &ec_val);
        push_attr(&mut err438, ATTR_REALM, b"realm1");
        push_attr(&mut err438, ATTR_NONCE, b"fresh_nonce_2");
        let body_len = (err438.len() - 20) as u16;
        err438[2..4].copy_from_slice(&body_len.to_be_bytes());
        server.send_to(&err438, cli_addr).expect("send 438");

        // 3. try_recv_relayed processes 438, rotates nonce, and immediately renews Refresh + CreatePermission!
        let mut rx_scratch = [0u8; 1024];
        assert!(sess.try_recv_relayed(&mut rx_scratch).is_none());
        assert_eq!(sess.nonce, "fresh_nonce_2");

        let mut saw_refresh = false;
        let mut saw_perm = false;
        for _ in 0..2 {
            let (n, _) = server.recv_from(&mut srv_buf).expect("recv rotated packet");
            let parsed = parse_stun_message(&srv_buf[..n]).expect("parse rotated packet");
            assert_eq!(parsed.nonce.as_deref(), Some("fresh_nonce_2"));
            if parsed.msg_type == MSG_REFRESH_REQ {
                saw_refresh = true;
            } else if parsed.msg_type == MSG_CREATE_PERM_REQ {
                saw_perm = true;
            }
        }
        assert!(saw_refresh && saw_perm, "438 must renew both Refresh and CreatePermission with new nonce");
    }

    #[test]
    fn rs_08_turn_438_realm_rotation_recomputes_key_and_bounded_dns_rejects_bad_host() {
        // 1. Bounded DNS resolves IPv4/IPv6 literals instantly and fails cleanly on invalid hosts
        let v4 = resolve_turn_addr_bounded("127.0.0.1", 3478, Duration::from_millis(200))
            .expect("resolve IPv4 literal");
        assert_eq!(v4, SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 3478)));
        let v6 = resolve_turn_addr_bounded("[::1]", 3478, Duration::from_millis(200))
            .expect("resolve IPv6 literal");
        assert!(v6.is_ipv6());
        assert_eq!(v6.port(), 3478);
        let bad = resolve_turn_addr_bounded(
            "nonexistent-turn-host.invalid",
            3478,
            Duration::from_millis(500),
        );
        assert!(bad.is_err(), "unresolvable TURN host must return Err cleanly");

        // 2. 438 Stale Nonce with rotated ATTR_REALM recomputes sess.key and signs renewed requests with new realm
        let server = UdpSocket::bind("127.0.0.1:0").expect("bind mock TURN server");
        let server_addr = server.local_addr().unwrap();
        let _ = server.set_read_timeout(Some(Duration::from_millis(400)));

        let client_sock = UdpSocket::bind("127.0.0.1:0").expect("bind mock TURN client");
        let local_addr = client_sock.local_addr().unwrap();
        let _ = client_sock.set_nonblocking(true);

        let old_key = compute_turn_long_term_key("alice", "realm-old", "secret123");
        let expected_new_key = compute_turn_long_term_key("alice", "realm-rotated", "secret123");
        assert_ne!(old_key, expected_new_key);

        let peer = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::new(198, 51, 100, 9), 41000));
        let mut sess = TurnRelaySession {
            socket: client_sock,
            server_addr,
            relayed_addr: SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::new(203, 0, 113, 2), 51000)),
            local_addr,
            username: "alice".into(),
            password: "secret123".into(),
            realm: "realm-old".into(),
            nonce: "nonce-1".into(),
            key: old_key,
            permitted_ips: HashMap::new(),
            last_permitted_ip: None,
            channels_by_peer: HashMap::new(),
            peer_by_channel: HashMap::new(),
            last_channel_peer: None,
            next_channel_num: TURN_CHANNEL_MIN,
            refresh_confirmed_at: Instant::now(),
            refresh_pending_tx_id: None,
            refresh_retry_after: Instant::now() + TURN_REFRESH_INTERVAL,
            refresh_retry_attempts: 0,
            next_refresh_check: Instant::now() + Duration::from_secs(1),
            tx_buf: Vec::with_capacity(2048),
            tx_rng_state: 0x1234_5678_9ABC_DEF1,
            tx_seq: 0,
        };

        sess.ensure_permission(peer);
        let mut srv_buf = [0u8; 1024];
        let (n1, cli_addr) = server.recv_from(&mut srv_buf).expect("recv create_perm");
        let p1 = parse_stun_message(&srv_buf[..n1]).expect("parse create_perm");

        // Server returns 438 with NEW realm "realm-rotated" and NEW nonce "nonce-2"
        let mut err438 = Vec::new();
        err438.extend_from_slice(&0x0118u16.to_be_bytes());
        err438.extend_from_slice(&0u16.to_be_bytes());
        err438.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
        err438.extend_from_slice(&p1.tx_id);
        let mut ec_val = vec![0u8, 0u8, 4u8, 38u8];
        ec_val.extend_from_slice(b"Stale Nonce");
        push_attr(&mut err438, ATTR_ERROR_CODE, &ec_val);
        push_attr(&mut err438, ATTR_REALM, b"realm-rotated");
        push_attr(&mut err438, ATTR_NONCE, b"nonce-2");
        let body_len = (err438.len() - 20) as u16;
        err438[2..4].copy_from_slice(&body_len.to_be_bytes());
        server.send_to(&err438, cli_addr).expect("send 438 realm rotate");

        let mut rx_scratch = [0u8; 1024];
        assert!(sess.try_recv_relayed(&mut rx_scratch).is_none());
        assert_eq!(sess.realm, "realm-rotated");
        assert_eq!(sess.nonce, "nonce-2");
        assert_eq!(
            sess.key, expected_new_key,
            "RS-08: 438 realm rotation MUST recompute MD5(user:new_realm:password)"
        );

        let mut verified_packets = 0usize;
        for _ in 0..2 {
            let (n, _) = server.recv_from(&mut srv_buf).expect("recv rotated req");
            let parsed = parse_stun_message(&srv_buf[..n]).expect("parse rotated req");
            assert_eq!(parsed.realm.as_deref(), Some("realm-rotated"));
            assert_eq!(parsed.nonce.as_deref(), Some("nonce-2"));
            // Verify MESSAGE-INTEGRITY HMAC-SHA1 was computed with expected_new_key!
            assert!(n >= 44, "signed TURN packet must include MESSAGE-INTEGRITY");
            let mi_start = n - 24;
            assert_eq!(
                u16::from_be_bytes([srv_buf[mi_start], srv_buf[mi_start + 1]]),
                ATTR_MESSAGE_INTEGRITY
            );
            let expected_hmac = hmac_sha1(&expected_new_key, &srv_buf[..mi_start]);
            assert_eq!(&srv_buf[mi_start + 4..mi_start + 24], &expected_hmac);
            verified_packets += 1;
        }
        assert_eq!(verified_packets, 2);
    }

    #[test]
    fn r2_turn_channel_bind_and_4byte_channel_data_framing_with_fallback() {
        // 1. Pure framing/parsing of RFC 5766 ChannelData (with & without optional 4-byte UDP padding)
        let mut wire = Vec::new();
        write_channel_data_into(&mut wire, 0x4000, b"HELLO_RTP_123");
        assert_eq!(wire.len(), 4 + 13);
        assert_eq!(
            parse_channel_data_range(&wire),
            Some((0x4000, (4, 17)))
        );
        // Optional trailing padding bytes must be ignored cleanly
        wire.extend_from_slice(&[0u8, 0u8, 0u8]);
        let (ch, (s, e)) = parse_channel_data_range(&wire).expect("parse padded ChannelData");
        assert_eq!(ch, 0x4000);
        assert_eq!(&wire[s..e], b"HELLO_RTP_123");
        // STUN message (top bits 00) & truncated ChannelData MUST return None
        assert_eq!(parse_channel_data_range(&[0x00, 0x17, 0x00, 0x04, 1, 2, 3, 4]), None);
        assert_eq!(parse_channel_data_range(&[0x40, 0x00, 0x00, 0x10, 1, 2]), None);

        // 2. End-to-end mock TURN loopback verifying:
        //    - First send_relayed initiates ChannelBind AND falls back to Send Indication (0 dropped packets!)
        //    - Server replies ChannelBind Success (0x0109)
        //    - Subsequent send_relayed switches to 4-byte ChannelData (-32B overhead!)
        //    - Server sends ChannelData back and client unwraps zero-copy via try_recv_relayed_slice!
        let server = UdpSocket::bind("127.0.0.1:0").expect("bind mock TURN server");
        let server_addr = server.local_addr().unwrap();
        let _ = server.set_read_timeout(Some(Duration::from_millis(400)));

        let client_sock = UdpSocket::bind("127.0.0.1:0").expect("bind mock TURN client");
        let local_addr = client_sock.local_addr().unwrap();
        let _ = client_sock.set_nonblocking(true);

        let key = compute_turn_long_term_key("bob", "turn.ridisc", "pw");
        let peer = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::new(198, 51, 100, 42), 51234));
        let mut sess = TurnRelaySession {
            socket: client_sock,
            server_addr,
            relayed_addr: SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::new(203, 0, 113, 9), 60000)),
            local_addr,
            username: "bob".into(),
            password: "pw".into(),
            realm: "turn.ridisc".into(),
            nonce: "nonce-ch".into(),
            key,
            permitted_ips: HashMap::new(),
            last_permitted_ip: None,
            channels_by_peer: HashMap::new(),
            peer_by_channel: HashMap::new(),
            last_channel_peer: None,
            next_channel_num: TURN_CHANNEL_MIN,
            refresh_confirmed_at: Instant::now(),
            refresh_pending_tx_id: None,
            refresh_retry_after: Instant::now() + TURN_REFRESH_INTERVAL,
            refresh_retry_attempts: 0,
            next_refresh_check: Instant::now() + Duration::from_secs(1),
            tx_buf: Vec::with_capacity(2048),
            tx_rng_state: 0xABCD_1234_5678_9EF1,
            tx_seq: 0,
        };

        // First send: emits CreatePermission + ChannelBind + Send Indication fallback
        sess.send_relayed(peer, b"PKT_BEFORE_BIND")
            .expect("send #1");

        let mut srv_buf = [0u8; 2048];
        let mut bind_tx_id: Option<[u8; 12]> = None;
        let mut cli_addr_seen: Option<SocketAddr> = None;
        let mut saw_fallback_ind = false;
        for _ in 0..3 {
            let (n, cli) = server.recv_from(&mut srv_buf).expect("recv initial turn pkt");
            cli_addr_seen = Some(cli);
            let parsed = parse_stun_message(&srv_buf[..n]).expect("parse initial turn pkt");
            match parsed.msg_type {
                MSG_CHANNEL_BIND_REQ => {
                    bind_tx_id = Some(parsed.tx_id);
                    assert_eq!(parsed.xor_peer_addr, Some(peer));
                }
                MSG_SEND_INDICATION => {
                    assert_eq!(parsed.xor_peer_addr, Some(peer));
                    assert_eq!(parsed.data.as_deref(), Some(b"PKT_BEFORE_BIND".as_slice()));
                    saw_fallback_ind = true;
                }
                MSG_CREATE_PERM_REQ => {}
                other => panic!("unexpected msg_type 0x{other:04x}"),
            }
        }
        assert!(saw_fallback_ind, "must fallback to Send Indication until ChannelBind is confirmed");
        let bind_tx = bind_tx_id.expect("ChannelBind request must be sent");
        let cli_addr = cli_addr_seen.unwrap();

        // Server replies with ChannelBind Success Response (0x0109)
        let mut ok_resp = Vec::with_capacity(20);
        ok_resp.extend_from_slice(&MSG_CHANNEL_BIND_OK.to_be_bytes());
        ok_resp.extend_from_slice(&0u16.to_be_bytes());
        ok_resp.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
        ok_resp.extend_from_slice(&bind_tx);
        server.send_to(&ok_resp, cli_addr).expect("send 0x0109");

        // Client drains control response -> Channel 0x4000 becomes confirmed
        let mut rx_scratch = [0u8; 2048];
        assert!(sess.try_recv_relayed_slice(&mut rx_scratch).is_none());

        // Next send MUST use 4-byte ChannelData (4 + 14 = 18 bytes instead of 50+ bytes!)
        sess.send_relayed(peer, b"PKT_AFTER_BIND")
            .expect("send #2");
        let (n2, _) = server.recv_from(&mut srv_buf).expect("recv ChannelData");
        let (tx_ch, (s2, e2)) =
            parse_channel_data_range(&srv_buf[..n2]).expect("must be 4-byte ChannelData");
        assert_eq!(tx_ch, TURN_CHANNEL_MIN);
        assert_eq!(n2, 4 + b"PKT_AFTER_BIND".len());
        assert_eq!(&srv_buf[s2..e2], b"PKT_AFTER_BIND");

        // Server relays inbound ChannelData back to client -> zero-copy unwrap!
        let mut inbound_cd = Vec::new();
        write_channel_data_into(&mut inbound_cd, TURN_CHANNEL_MIN, b"INBOUND_RTCP_ACK");
        server.send_to(&inbound_cd, cli_addr).expect("send inbound ChannelData");
        let (rx_peer, rx_slice) = sess
            .try_recv_relayed_slice(&mut rx_scratch)
            .expect("unwrap inbound ChannelData");
        assert_eq!(rx_peer, peer);
        assert_eq!(rx_slice, b"INBOUND_RTCP_ACK");
    }

    fn make_mock_turn_session(
        user: &str,
        realm: &str,
        pass: &str,
        nonce: &str,
    ) -> (UdpSocket, TurnRelaySession) {
        let server = UdpSocket::bind("127.0.0.1:0").expect("bind mock TURN server");
        let server_addr = server.local_addr().unwrap();
        let _ = server.set_read_timeout(Some(Duration::from_millis(400)));

        let client_sock = UdpSocket::bind("127.0.0.1:0").expect("bind mock TURN client");
        let local_addr = client_sock.local_addr().unwrap();
        let _ = client_sock.set_nonblocking(true);

        let now = Instant::now();
        let key = compute_turn_long_term_key(user, realm, pass);
        let sess = TurnRelaySession {
            socket: client_sock,
            server_addr,
            relayed_addr: SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::new(203, 0, 113, 55), 61000)),
            local_addr,
            username: user.into(),
            password: pass.into(),
            realm: realm.into(),
            nonce: nonce.into(),
            key,
            permitted_ips: HashMap::new(),
            last_permitted_ip: None,
            channels_by_peer: HashMap::new(),
            peer_by_channel: HashMap::new(),
            last_channel_peer: None,
            next_channel_num: TURN_CHANNEL_MIN,
            refresh_confirmed_at: now,
            refresh_pending_tx_id: None,
            refresh_retry_after: now + TURN_REFRESH_INTERVAL,
            refresh_retry_attempts: 0,
            next_refresh_check: now,
            tx_buf: Vec::with_capacity(2048),
            tx_rng_state: 0xFACE_B00C_1234_5679,
            tx_seq: 0,
        };
        (server, sess)
    }

    fn build_stun_ok(msg_type: u16, tx_id: &[u8; 12]) -> Vec<u8> {
        let mut pkt = Vec::with_capacity(20);
        pkt.extend_from_slice(&msg_type.to_be_bytes());
        pkt.extend_from_slice(&0u16.to_be_bytes());
        pkt.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
        pkt.extend_from_slice(tx_id);
        pkt
    }

    #[test]
    fn bug_003_channel_bind_renewal_loss_retries_and_confirms_without_blackout() {
        let (server, mut sess) = make_mock_turn_session("alice", "turn.test", "pw", "nonce1");
        let peer = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::new(198, 51, 100, 77), 52000));
        let mut srv_buf = [0u8; 2048];
        let mut rx_scratch = [0u8; 2048];

        // 1. Initial send establishes CreatePermission + ChannelBind; confirm both.
        sess.send_relayed(peer, b"INIT_PKT").unwrap();
        let mut cli_addr = None;
        let mut init_bind_tx = None;
        let mut init_perm_tx = None;
        for _ in 0..3 {
            let (n, cli) = server.recv_from(&mut srv_buf).expect("recv initial pkt");
            cli_addr = Some(cli);
            let parsed = parse_stun_message(&srv_buf[..n]).expect("parse initial");
            match parsed.msg_type {
                MSG_CHANNEL_BIND_REQ => init_bind_tx = Some(parsed.tx_id),
                MSG_CREATE_PERM_REQ => init_perm_tx = Some(parsed.tx_id),
                MSG_SEND_INDICATION => {}
                other => panic!("unexpected msg_type 0x{other:04x}"),
            }
        }
        let cli_addr = cli_addr.unwrap();
        server
            .send_to(&build_stun_ok(MSG_CREATE_PERM_OK, &init_perm_tx.unwrap()), cli_addr)
            .unwrap();
        server
            .send_to(&build_stun_ok(MSG_CHANNEL_BIND_OK, &init_bind_tx.unwrap()), cli_addr)
            .unwrap();
        assert!(sess.try_recv_relayed_slice(&mut rx_scratch).is_none());

        let confirmed_t0 = sess.channels_by_peer[&peer]
            .confirmed_at
            .expect("confirmed_at must be populated on 0x0109 ACK");
        assert!(sess.channels_by_peer[&peer].confirmed);
        assert!(sess.channels_by_peer[&peer].pending_tx_id.is_none());

        // 2. Advance to t0 + 481s: proactive renewal sends ChannelBind #1 (simulate UDP loss — no ACK!)
        //    Keep Refresh & Permission confirmed_at fresh so only ChannelBind triggers here.
        let t_renew1 = confirmed_t0 + Duration::from_secs(481);
        sess.refresh_confirmed_at = t_renew1;
        sess.permitted_ips.get_mut(&peer.ip()).unwrap().confirmed_at = Some(t_renew1);
        sess.next_refresh_check = t_renew1;
        sess.maybe_refresh_at(t_renew1);

        let (n_r1, _) = server.recv_from(&mut srv_buf).expect("recv renewal ChannelBind #1");
        let r1 = parse_stun_message(&srv_buf[..n_r1]).expect("parse renewal #1");
        assert_eq!(r1.msg_type, MSG_CHANNEL_BIND_REQ);
        assert!(sess.channels_by_peer[&peer].confirmed, "channel stays confirmed during renewal");
        assert_eq!(sess.channels_by_peer[&peer].pending_tx_id, Some(r1.tx_id));
        assert_eq!(sess.channels_by_peer[&peer].confirmed_at, Some(confirmed_t0));

        // 3. First renewal UDP was lost: advance +3s (>= 2s backoff) -> maybe_refresh MUST retry even with confirmed==true!
        let t_retry1 = t_renew1 + Duration::from_secs(3);
        sess.maybe_refresh_at(t_retry1);
        let (n_r2, _) = server.recv_from(&mut srv_buf).expect("recv retry ChannelBind #2");
        let r2 = parse_stun_message(&srv_buf[..n_r2]).expect("parse retry #2");
        assert_eq!(r2.msg_type, MSG_CHANNEL_BIND_REQ);
        assert_ne!(r2.tx_id, r1.tx_id, "retry must generate fresh tx_id");
        assert_eq!(sess.channels_by_peer[&peer].retry_attempts, 1);

        // 4. Server ACKs the retry (0x0109) -> confirmed_at advances, pending_tx_id cleared, retry_attempts reset to 0!
        server
            .send_to(&build_stun_ok(MSG_CHANNEL_BIND_OK, &r2.tx_id), cli_addr)
            .unwrap();
        assert!(sess.try_recv_relayed_slice(&mut rx_scratch).is_none());
        let b = sess.channels_by_peer[&peer];
        assert!(b.confirmed);
        assert!(b.pending_tx_id.is_none());
        assert_eq!(b.retry_attempts, 0);
        assert!(b.confirmed_at.unwrap() >= confirmed_t0);
    }

    #[test]
    fn bug_003_unacked_channel_past_570s_falls_back_to_send_indication() {
        let (server, mut sess) = make_mock_turn_session("bob", "turn.test", "pw", "nonce2");
        let peer = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::new(198, 51, 100, 88), 53000));
        let mut srv_buf = [0u8; 2048];
        let mut rx_scratch = [0u8; 2048];

        // Confirm initial ChannelBind
        sess.send_relayed(peer, b"FIRST").unwrap();
        let mut cli_addr = None;
        let mut bind_tx = None;
        let mut perm_tx = None;
        for _ in 0..3 {
            let (n, cli) = server.recv_from(&mut srv_buf).unwrap();
            cli_addr = Some(cli);
            let p = parse_stun_message(&srv_buf[..n]).unwrap();
            if p.msg_type == MSG_CHANNEL_BIND_REQ {
                bind_tx = Some(p.tx_id);
            } else if p.msg_type == MSG_CREATE_PERM_REQ {
                perm_tx = Some(p.tx_id);
            }
        }
        let cli_addr = cli_addr.unwrap();
        server
            .send_to(&build_stun_ok(MSG_CREATE_PERM_OK, &perm_tx.unwrap()), cli_addr)
            .unwrap();
        server
            .send_to(&build_stun_ok(MSG_CHANNEL_BIND_OK, &bind_tx.unwrap()), cli_addr)
            .unwrap();
        assert!(sess.try_recv_relayed_slice(&mut rx_scratch).is_none());

        let confirmed_t0 = sess.channels_by_peer[&peer].confirmed_at.unwrap();

        // At t0 + 569s (still < 570s safe lifetime): ChannelData is still used
        let t_safe = confirmed_t0 + Duration::from_secs(569);
        sess.refresh_confirmed_at = t_safe;
        sess.permitted_ips.get_mut(&peer.ip()).unwrap().confirmed_at = Some(t_safe);
        sess.next_refresh_check = t_safe + Duration::from_secs(10); // avoid unrelated refresh during this send
        sess.send_relayed_at(peer, b"STILL_CHANNEL", t_safe).unwrap();
        let (n_cd, _) = server.recv_from(&mut srv_buf).unwrap();
        let (ch, (s, e)) =
            parse_channel_data_range(&srv_buf[..n_cd]).expect("must use ChannelData before 570s");
        assert_eq!(ch, TURN_CHANNEL_MIN);
        assert_eq!(&srv_buf[s..e], b"STILL_CHANNEL");

        // At t0 + 571s (>= 570s with NO renewal ACK): MUST demote confirmed=false, clear last_channel_peer,
        // and fall back automatically to Send Indication (0 blackout!)
        let t_expired = confirmed_t0 + Duration::from_secs(571);
        sess.refresh_confirmed_at = t_expired;
        sess.permitted_ips.get_mut(&peer.ip()).unwrap().confirmed_at = Some(t_expired);
        sess.next_refresh_check = t_expired + Duration::from_secs(10);
        sess.send_relayed_at(peer, b"SAFE_FALLBACK", t_expired).unwrap();

        // Expect a retry ChannelBind + the Send Indication carrying SAFE_FALLBACK (never ChannelData!)
        let mut saw_send_ind = false;
        let mut saw_rebind = false;
        for _ in 0..2 {
            let (n, _) = server.recv_from(&mut srv_buf).unwrap();
            assert!(
                parse_channel_data_range(&srv_buf[..n]).is_none(),
                "expired unrenewed channel MUST NOT send ChannelData past 570s"
            );
            let parsed = parse_stun_message(&srv_buf[..n]).unwrap();
            match parsed.msg_type {
                MSG_SEND_INDICATION => {
                    assert_eq!(parsed.xor_peer_addr, Some(peer));
                    assert_eq!(parsed.data.as_deref(), Some(b"SAFE_FALLBACK".as_slice()));
                    saw_send_ind = true;
                }
                MSG_CHANNEL_BIND_REQ => saw_rebind = true,
                other => panic!("unexpected msg_type 0x{other:04x}"),
            }
        }
        assert!(saw_send_ind && saw_rebind);
        assert!(!sess.channels_by_peer[&peer].confirmed);
        assert!(sess.last_channel_peer.is_none());
    }

    #[test]
    fn bug_003_create_permission_and_refresh_loss_retry_and_confirm() {
        let (server, mut sess) = make_mock_turn_session("carol", "turn.test", "pw", "nonce3");
        let peer = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::new(198, 51, 100, 99), 54000));
        let mut srv_buf = [0u8; 2048];
        let mut rx_scratch = [0u8; 2048];

        // 1. Initial CreatePermission sent (simulate UDP loss — no 0x0108 reply!)
        sess.ensure_permission(peer);
        let (n_p1, cli_addr) = server.recv_from(&mut srv_buf).expect("recv CreatePermission #1");
        let p1 = parse_stun_message(&srv_buf[..n_p1]).unwrap();
        assert_eq!(p1.msg_type, MSG_CREATE_PERM_REQ);
        assert!(sess.permitted_ips[&peer.ip()].confirmed_at.is_none());
        assert_eq!(sess.permitted_ips[&peer.ip()].pending_tx_id, Some(p1.tx_id));

        // 2. Advance +3s -> maybe_refresh retries CreatePermission #2; server replies 0x0108 OK!
        let t1 = Instant::now() + Duration::from_secs(3);
        sess.next_refresh_check = t1;
        sess.maybe_refresh_at(t1);
        let (n_p2, _) = server.recv_from(&mut srv_buf).expect("recv retry CreatePermission #2");
        let p2 = parse_stun_message(&srv_buf[..n_p2]).unwrap();
        assert_eq!(p2.msg_type, MSG_CREATE_PERM_REQ);
        assert_ne!(p2.tx_id, p1.tx_id);

        server
            .send_to(&build_stun_ok(MSG_CREATE_PERM_OK, &p2.tx_id), cli_addr)
            .unwrap();
        assert!(sess.try_recv_relayed_slice(&mut rx_scratch).is_none());
        let perm_state = sess.permitted_ips[&peer.ip()];
        assert!(perm_state.confirmed_at.is_some());
        assert!(perm_state.pending_tx_id.is_none());
        assert_eq!(perm_state.retry_attempts, 0);

        // 3. Advance +245s -> Refresh #1 sent (simulate UDP loss — no 0x0104 reply!)
        let t_ref1 = sess.refresh_confirmed_at + Duration::from_secs(245);
        sess.permitted_ips.get_mut(&peer.ip()).unwrap().confirmed_at = Some(t_ref1);
        sess.next_refresh_check = t_ref1;
        sess.maybe_refresh_at(t_ref1);
        let (n_rf1, _) = server.recv_from(&mut srv_buf).expect("recv Refresh #1");
        let rf1 = parse_stun_message(&srv_buf[..n_rf1]).unwrap();
        assert_eq!(rf1.msg_type, MSG_REFRESH_REQ);
        assert_eq!(sess.refresh_pending_tx_id, Some(rf1.tx_id));

        // 4. Advance +3s -> maybe_refresh retries Refresh #2; server replies 0x0104 OK!
        let t_ref2 = t_ref1 + Duration::from_secs(3);
        sess.maybe_refresh_at(t_ref2);
        let (n_rf2, _) = server.recv_from(&mut srv_buf).expect("recv retry Refresh #2");
        let rf2 = parse_stun_message(&srv_buf[..n_rf2]).unwrap();
        assert_eq!(rf2.msg_type, MSG_REFRESH_REQ);
        assert_ne!(rf2.tx_id, rf1.tx_id);
        assert_eq!(sess.refresh_retry_attempts, 1);

        server
            .send_to(&build_stun_ok(MSG_REFRESH_OK, &rf2.tx_id), cli_addr)
            .unwrap();
        assert!(sess.try_recv_relayed_slice(&mut rx_scratch).is_none());
        assert!(sess.refresh_pending_tx_id.is_none());
        assert_eq!(sess.refresh_retry_attempts, 0);
    }
}
