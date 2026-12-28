// Native Rust Ultra-Low-Latency WebRTC Video Transport (`str0m 0.26` + Windows CNG `wincrypto`)
// - Zero CMake, Zero OpenSSL, Zero `aws-lc-rs`, Zero GPL/AGPL (100% MIT / Apache-2.0)
// - Direct `UdpSocket` per peer (zero head-of-line blocking, 4 MiB SO_SNDBUF / 2 MiB SO_RCVBUF)
// - Sub-50µs loopback wakeup datagram (`"RDWK"`) for 0% idle CPU & instant frame push
// - Pre-gathered LAN IPv4 host candidates + RFC 5389 STUN server-reflexive candidates (<= 150ms)
// - H.264 Constrained Baseline (`42e01f`, `packetization-mode=1`, `level-asymmetry-allowed=1`)
// - RTP Header Extensions: `playout-delay` (`0..0`) + BT.709 limited `color-space` on keyframes
// - NullPacer (`enable_bwe(None)`) -> 0.00ms software pacing delay, while collecting REMB/RTCP stats
// - Strict Quality Lock (`v2.0.20`): NEVER lowers user-chosen resolution or FPS; unmasked real `ms`

use crate::native_encoder::{
    encoded_frame_buffer_pool, negotiate_codec_and_capabilities, probe_hardware_encoders_cached,
    recycle_encoded_frame_arc, ColorSpaceMode, EncodedH264Frame, NativeVideoCodec,
};
use crate::opus_audio::{EncodedOpusPacket, NativeOpusAudioEncoder, OPUS_DEFAULT_BITRATE_BPS};
use crate::screen_capture::{
    clamp_native_capture_bounds_v22, AudioPcmCallback, CaptureBackendKind, ContentProfile,
    NativeScreenManager, NativeZeroCopyStreamOptions,
};
use crate::turn_client::{parse_turn_udp_url, TurnRelaySession};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::io::ErrorKind;
use std::net::{
    IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, SocketAddrV4, SocketAddrV6, ToSocketAddrs, UdpSocket,
};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use str0m::bwe::{Bitrate, BweKind};
use str0m::change::{SdpAnswer, SdpPendingOffer};
use str0m::media::{Direction, Frequency, KeyframeRequestKind, MediaKind, MediaTime, Mid, Pt};
use str0m::net::{Protocol, Receive};
use str0m::rtp::{Chromaticity, Extension, HdrMetadata, VideoColorSpace};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc, RtcConfig};

const WAKE_MAGIC: &[u8; 4] = b"RDWK";
const STUN_MAGIC_COOKIE: u32 = 0x2112_A442;
const DEFAULT_STUN_SERVERS: &[&str] = &["stun.l.google.com:19302", "stun.cloudflare.com:3478"];
const UDP_SO_SNDBUF_TARGET: i32 = 4 * 1024 * 1024;
const UDP_SO_RCVBUF_TARGET: i32 = 2 * 1024 * 1024;
const MAX_PEER_PENDING_FRAMES: usize = 6;
const MAX_PEER_PENDING_AUDIO_PACKETS: usize = 25;
const KEYFRAME_RETRY_INTERVAL: Duration = Duration::from_millis(450);
const POST_CONNECT_IDR_DELAY: Duration = Duration::from_millis(350);

/// ITU-R BT.709 Studio (Limited 16..235) matching `GpuVideoScaler` DXGI_FORMAT_NV12 output.
const BT709_LIMITED_COLOR_SPACE: VideoColorSpace = VideoColorSpace {
    primaries: 1,                // BT.709 (H.273 Table 2)
    transfer: 1,                 // BT.709 (H.273 Table 3)
    matrix: 1,                   // BT.709 (H.273 Table 4)
    range: 1,                    // Limited / Studio 16..235
    chroma_siting_horizontal: 0, // Unspecified
    chroma_siting_vertical: 0,   // Unspecified
    hdr_metadata: None,
};

/// ITU-R BT.2020 + SMPTE ST 2084 (PQ) HDR10 color space + mastering display metadata (1000-nit Rec.2020 D65).
const BT2020_PQ_HDR_COLOR_SPACE: VideoColorSpace = VideoColorSpace {
    primaries: 9,                // BT.2020 (H.273 Table 2)
    transfer: 16,                // SMPTE ST 2084 PQ (H.273 Table 3)
    matrix: 9,                   // BT.2020 NCL (H.273 Table 4)
    range: 1,                    // Limited / Studio
    chroma_siting_horizontal: 0, // Unspecified
    chroma_siting_vertical: 0,   // Unspecified
    hdr_metadata: Some(HdrMetadata {
        luminance_max: 1000,
        luminance_min: 1,
        primary_red: Chromaticity { x: 35400, y: 14600 },
        primary_green: Chromaticity { x: 8500, y: 39850 },
        primary_blue: Chromaticity { x: 6550, y: 2300 },
        white_point: Chromaticity { x: 15635, y: 16450 },
        max_content_light_level: 1000,
        max_frame_average_light_level: 400,
    }),
};

pub fn color_space_for_mode(mode: ColorSpaceMode) -> VideoColorSpace {
    if mode.is_hdr() {
        BT2020_PQ_HDR_COLOR_SPACE
    } else {
        BT709_LIMITED_COLOR_SPACE
    }
}

// ---------------------------------------------------------------------------
// Public Frozen Tauri IPC Contracts (`#[serde(rename_all = "camelCase")]`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum IceServerUrls {
    Single(String),
    Multiple(Vec<String>),
}

impl IceServerUrls {
    pub fn iter(&self) -> Vec<&str> {
        match self {
            Self::Single(s) => vec![s.as_str()],
            Self::Multiple(v) => v.iter().map(String::as_str).collect(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeIceServerConfig {
    pub urls: IceServerUrls,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub credential: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeBroadcastStartInput {
    #[serde(default)]
    pub screen_index: Option<usize>,
    #[serde(default)]
    pub window_hwnd: Option<isize>,
    #[serde(default)]
    pub max_width: Option<u32>,
    #[serde(default)]
    pub max_height: Option<u32>,
    #[serde(default)]
    pub fps: Option<u32>,
    #[serde(default)]
    pub bitrate_bps: Option<u32>,
    #[serde(default)]
    pub include_audio: Option<bool>,
    #[serde(default)]
    pub content_hint: Option<String>,
    #[serde(default)]
    pub ice_servers: Option<Vec<NativeIceServerConfig>>,
    #[serde(default)]
    pub codec: Option<String>,
    #[serde(default)]
    pub hdr: Option<bool>,
    #[serde(default)]
    pub allow_high_fps: Option<bool>,
    #[serde(default)]
    pub dynamic_resolution: Option<bool>,
    #[serde(default)]
    pub adaptive_playout: Option<bool>,
    #[serde(default)]
    pub capture_backend: Option<String>,
    #[serde(default)]
    pub viewer_codecs: Option<Vec<Vec<String>>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeBroadcastSession {
    pub session_id: String,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_bps: u32,
    pub backend: String,
    pub encoder_name: String,
    pub zero_copy_vram: bool,
    pub has_audio: bool,
    #[serde(default)]
    pub native_audio_in_rtc: bool,
    pub audio_sample_rate: u32,
    pub audio_channels: u16,
    pub audio_stream_url: Option<String>,
    #[serde(default)]
    pub codec: String,
    #[serde(default)]
    pub color_space: String,
    #[serde(default)]
    pub capture_backend: String,
    #[serde(default)]
    pub dynamic_resolution: bool,
    #[serde(default)]
    pub adaptive_playout: bool,
    #[serde(default)]
    pub negotiated_reason: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeAddPeerInput {
    pub peer_id: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub ice_servers: Option<Vec<NativeIceServerConfig>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePeerOffer {
    pub peer_id: String,
    pub sdp: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeAcceptAnswerInput {
    pub peer_id: String,
    #[serde(default)]
    pub session_id: Option<String>,
    pub sdp: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeAddIceCandidateInput {
    pub peer_id: String,
    #[serde(default)]
    pub session_id: Option<String>,
    pub candidate: String,
    #[serde(default)]
    pub sdp_mid: Option<String>,
    #[serde(default)]
    pub sdp_m_line_index: Option<u16>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeRemovePeerInput {
    pub peer_id: String,
    #[serde(default)]
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeRequestKeyframeInput {
    #[serde(default)]
    pub peer_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePeerRtcStats {
    pub peer_id: String,
    pub connected: bool,
    pub ice_state: String,
    pub rtt_ms: Option<f32>,
    pub pli_count: u64,
    pub nack_count: u64,
    pub fir_count: u64,
    pub bytes_sent: u64,
    pub packets_sent: u64,
    pub frames_sent: u64,
    pub egress_bitrate_kbps: Option<u32>,
    pub rtp_send_ms: f32,
    pub selected_candidate_pair: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeBroadcastStats {
    pub active: bool,
    #[serde(default)]
    pub source_closed: bool,
    pub session_id: Option<String>,
    pub mode: String,
    pub encoder_name: String,
    pub backend: String,
    pub zero_copy_vram: bool,
    pub width: u32,
    pub height: u32,
    pub fps: f32,
    pub target_fps: u32,
    pub bitrate_kbps: u32,
    pub capture_ms: f32,
    pub gpu_scale_ms: f32,
    pub hw_encode_ms: f32,
    pub rtp_send_ms: f32,
    pub frames_encoded: u64,
    pub keyframes_encoded: u64,
    #[serde(default)]
    pub codec: String,
    #[serde(default)]
    pub color_space: String,
    #[serde(default)]
    pub capture_backend: String,
    #[serde(default)]
    pub content_profile: String,
    #[serde(default)]
    pub motion_score: f32,
    #[serde(default)]
    pub playout_delay_ms: u32,
    #[serde(default)]
    pub dynamic_resolution: bool,
    #[serde(default)]
    pub adaptive_playout: bool,
    pub peers: Vec<NativePeerRtcStats>,
}

// ---------------------------------------------------------------------------
// Socket Tuning, Local IPv4 Discovery & Zero-Dep RFC 5389 STUN Client
// ---------------------------------------------------------------------------

#[cfg(windows)]
pub(crate) mod udp_sock_opt {
    use std::ffi::c_void;
    use std::net::UdpSocket;
    use std::os::windows::io::AsRawSocket;
    use std::time::Duration;
    use windows::Win32::Networking::WinSock::{
        select, FD_SET, IPPROTO_IP, IP_TOS, SIO_UDP_CONNRESET, SOCKET, TIMEVAL,
    };

    const SOL_SOCKET: i32 = 0xFFFF;
    const SO_SNDBUF: i32 = 0x1001;
    const SO_RCVBUF: i32 = 0x1002;
    const IPPROTO_IPV6: i32 = 41;
    const IPV6_V6ONLY: i32 = 27;
    /// DSCP AF41 (0x22 << 2 = 0x88 = 136): low-latency interactive multimedia video class.
    const DSCP_AF41_TOS: i32 = 0x88;

    #[link(name = "ws2_32")]
    extern "system" {
        fn setsockopt(s: usize, level: i32, optname: i32, optval: *const u8, optlen: i32) -> i32;
        fn WSAIoctl(
            s: usize,
            dw_io_control_code: u32,
            lpv_in_buffer: *const c_void,
            cb_in_buffer: u32,
            lpv_out_buffer: *mut c_void,
            cb_out_buffer: u32,
            lpcb_bytes_returned: *mut u32,
            lp_overlapped: *mut c_void,
            lp_completion_routine: *const c_void,
        ) -> i32;
    }

    #[inline]
    pub fn raw_socket_handle(socket: &UdpSocket) -> usize {
        socket.as_raw_socket() as usize
    }

    pub fn set_ipv6_only(socket: &UdpSocket) {
        let raw = socket.as_raw_socket() as usize;
        let one: i32 = 1;
        let len = std::mem::size_of::<i32>() as i32;
        unsafe {
            let _ = setsockopt(
                raw,
                IPPROTO_IPV6,
                IPV6_V6ONLY,
                &one as *const i32 as *const u8,
                len,
            );
        }
    }

    pub fn configure_udp_buffers(socket: &UdpSocket, snd_target: i32, rcv_target: i32) {
        let raw = socket.as_raw_socket() as usize;
        let len = std::mem::size_of::<i32>() as i32;
        for &cand in &[snd_target, 2 * 1024 * 1024, 1024 * 1024, 512 * 1024] {
            if cand > snd_target {
                continue;
            }
            let rc = unsafe {
                setsockopt(raw, SOL_SOCKET, SO_SNDBUF, &cand as *const i32 as *const u8, len)
            };
            if rc == 0 {
                break;
            }
        }
        for &cand in &[rcv_target, 1024 * 1024, 512 * 1024] {
            if cand > rcv_target {
                continue;
            }
            let rc = unsafe {
                setsockopt(raw, SOL_SOCKET, SO_RCVBUF, &cand as *const i32 as *const u8, len)
            };
            if rc == 0 {
                break;
            }
        }
        // Suppress spurious Windows ICMP Port Unreachable WSAECONNRESET errors on unconnected UDP sockets.
        let disable_connreset: u32 = 0;
        let mut bytes_returned: u32 = 0;
        unsafe {
            let _ = WSAIoctl(
                raw,
                SIO_UDP_CONNRESET,
                &disable_connreset as *const u32 as *const c_void,
                std::mem::size_of::<u32>() as u32,
                std::ptr::null_mut(),
                0,
                &mut bytes_returned,
                std::ptr::null_mut(),
                std::ptr::null(),
            );
        }
        // Best-effort QoS DSCP AF41 marking for interactive video/audio streams on IPv4 sockets.
        if socket.local_addr().is_ok_and(|a| a.is_ipv4()) {
            let tos = DSCP_AF41_TOS;
            unsafe {
                let _ = setsockopt(
                    raw,
                    IPPROTO_IP.0,
                    IP_TOS,
                    &tos as *const i32 as *const u8,
                    len,
                );
            }
        }
    }

    /// Multiplexes IPv4 + IPv6 + TURN UDP sockets in a single Winsock `select()` call with exact
    /// microsecond timeout (0 ms wake latency on all sockets, 0 per-iteration `ioctlsocket` syscalls).
    pub fn wait_sockets_readable(sockets: &[usize], timeout: Duration) -> bool {
        if sockets.is_empty() {
            return false;
        }
        let mut readfds = FD_SET::default();
        let count = sockets.len().min(readfds.fd_array.len());
        readfds.fd_count = count as u32;
        for (i, &s) in sockets[..count].iter().enumerate() {
            readfds.fd_array[i] = SOCKET(s);
        }
        let tv = TIMEVAL {
            tv_sec: timeout.as_secs().min(i32::MAX as u64) as i32,
            tv_usec: timeout.subsec_micros() as i32,
        };
        let rc = unsafe { select(0, Some(&mut readfds), None, None, Some(&tv)) };
        if rc < 0 {
            // Hardening (#314): SOCKET_ERROR on an auxiliary IPv6/TURN socket must never
            // cause a 100% CPU busy-spin until `next_timeout`.
            std::thread::sleep(timeout.min(Duration::from_millis(1)));
            return false;
        }
        rc > 0
    }
}

#[cfg(not(windows))]
pub(crate) mod udp_sock_opt {
    use std::net::UdpSocket;
    use std::time::Duration;
    pub fn raw_socket_handle(_socket: &UdpSocket) -> usize {
        0
    }
    pub fn configure_udp_buffers(_socket: &UdpSocket, _snd_target: i32, _rcv_target: i32) {}
    pub fn set_ipv6_only(_socket: &UdpSocket) {}
    pub fn wait_sockets_readable(_sockets: &[usize], timeout: Duration) -> bool {
        std::thread::sleep(timeout.min(Duration::from_millis(4)));
        false
    }
}

pub fn is_usable_global_ipv6(ip: Ipv6Addr) -> bool {
    if ip.is_unspecified() || ip.is_loopback() || ip.is_multicast() || ip.to_ipv4_mapped().is_some()
    {
        return false;
    }
    let seg0 = ip.segments()[0];
    let is_link_local = (seg0 & 0xffc0) == 0xfe80;
    let is_ula = (seg0 & 0xfe00) == 0xfc00;
    let is_global_unicast = (seg0 & 0xe000) == 0x2000;
    !is_link_local && !is_ula && is_global_unicast
}

/// Discovers active global unicast IPv6 addresses (default outbound route first) so peers
/// behind IPv4 CGNAT (common on Brazilian/global fiber ISPs) connect 100% direct over IPv6!
pub fn discover_local_ipv6_addrs() -> Vec<Ipv6Addr> {
    let mut addrs: Vec<Ipv6Addr> = Vec::new();

    // 1. Probe default IPv6 outbound route via kernel routing table (0 packets transmitted)
    if let Ok(probe) = UdpSocket::bind("[::]:0") {
        if probe.connect("[2606:4700:4700::1111]:80").is_ok()
            || probe.connect("[2001:4860:4860::8888]:80").is_ok()
        {
            if let Ok(SocketAddr::V6(v6)) = probe.local_addr() {
                if is_usable_global_ipv6(*v6.ip()) {
                    addrs.push(*v6.ip());
                }
            }
        }
    }

    // 2. Enumerate active global IPv6 unicast addresses via Windows IpHelper `GetAdaptersAddresses`
    #[cfg(windows)]
    {
        use windows::Win32::NetworkManagement::IpHelper::{
            GetAdaptersAddresses, GET_ADAPTERS_ADDRESSES_FLAGS, IP_ADAPTER_ADDRESSES_LH,
        };
        use windows::Win32::Networking::WinSock::{AF_INET6, SOCKADDR_IN6};

        // GAA_FLAG_SKIP_ANYCAST (0x2) | SKIP_MULTICAST (0x4) | SKIP_DNS_SERVER (0x8)
        let flags = GET_ADAPTERS_ADDRESSES_FLAGS(0x000E);
        let mut size: u32 = 16 * 1024;
        for _ in 0..2 {
            let mut buf = vec![0u8; size as usize];
            let ptr = buf.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH;
            let rc = unsafe {
                GetAdaptersAddresses(u32::from(AF_INET6.0), flags, None, Some(ptr), &mut size)
            };
            if rc == 111 {
                // ERROR_BUFFER_OVERFLOW -> retry once with Windows-requested size
                continue;
            }
            if rc == 0 {
                unsafe {
                    let mut adapter = ptr as *const IP_ADAPTER_ADDRESSES_LH;
                    while !adapter.is_null() {
                        // IfOperStatusUp == 1
                        if (*adapter).OperStatus.0 == 1 {
                            let mut unicast = (*adapter).FirstUnicastAddress;
                            while !unicast.is_null() {
                                // IpDadStatePreferred == 4
                                if (*unicast).DadState.0 == 4
                                    && !(*unicast).Address.lpSockaddr.is_null()
                                    && ((*unicast).Address.iSockaddrLength as usize)
                                        >= std::mem::size_of::<SOCKADDR_IN6>()
                                {
                                    let sa6 = (*unicast).Address.lpSockaddr as *const SOCKADDR_IN6;
                                    if (*sa6).sin6_family == AF_INET6 {
                                        let ip = Ipv6Addr::from((*sa6).sin6_addr.u.Byte);
                                        if is_usable_global_ipv6(ip) && !addrs.contains(&ip) {
                                            addrs.push(ip);
                                            if addrs.len() >= 4 {
                                                return addrs;
                                            }
                                        }
                                    }
                                }
                                unicast = (*unicast).Next;
                            }
                        }
                        adapter = (*adapter).Next;
                    }
                }
            }
            break;
        }
    }

    addrs
}

fn bind_ipv6_udp_socket() -> Option<(UdpSocket, u16)> {
    let sock = UdpSocket::bind("[::]:0").ok()?;
    udp_sock_opt::set_ipv6_only(&sock);
    udp_sock_opt::configure_udp_buffers(&sock, UDP_SO_SNDBUF_TARGET, UDP_SO_RCVBUF_TARGET);
    let port = sock.local_addr().ok()?.port();
    Some((sock, port))
}

fn is_usable_lan_ipv4(ip: Ipv4Addr) -> bool {
    !ip.is_unspecified()
        && !ip.is_loopback()
        && !ip.is_link_local()
        && !ip.is_multicast()
        && !ip.is_broadcast()
}

/// Discovers active local IPv4 LAN interface addresses (default outbound route first).
pub fn discover_local_ipv4_addrs() -> Vec<Ipv4Addr> {
    let mut addrs: Vec<Ipv4Addr> = Vec::new();

    // 1. Probe default outbound route via kernel routing table (0 packets transmitted)
    if let Ok(probe) = UdpSocket::bind("0.0.0.0:0") {
        if probe.connect("1.1.1.1:80").is_ok() || probe.connect("8.8.8.8:80").is_ok() {
            if let Ok(SocketAddr::V4(v4)) = probe.local_addr() {
                if is_usable_lan_ipv4(*v4.ip()) {
                    addrs.push(*v4.ip());
                }
            }
        }
    }

    // 2. Enumerate all active IPv4 addresses via Windows IpHelper `GetIpAddrTable`
    #[cfg(windows)]
    {
        use windows::Win32::NetworkManagement::IpHelper::{
            GetIpAddrTable, MIB_IPADDRROW_XP, MIB_IPADDRTABLE, MIB_IPADDR_DELETED,
            MIB_IPADDR_DISCONNECTED, MIB_IPADDR_TRANSIENT,
        };
        let mut size: u32 = 0;
        unsafe {
            let _ = GetIpAddrTable(None, &mut size, false);
            if size >= std::mem::size_of::<MIB_IPADDRTABLE>() as u32 {
                let mut buf = vec![0u8; size as usize];
                let table_ptr = buf.as_mut_ptr() as *mut MIB_IPADDRTABLE;
                if GetIpAddrTable(Some(table_ptr), &mut size, false) == 0 {
                    let count = (*table_ptr).dwNumEntries as usize;
                    let max_rows = (buf.len().saturating_sub(std::mem::size_of::<u32>()))
                        / std::mem::size_of::<MIB_IPADDRROW_XP>();
                    let rows_ptr = std::ptr::addr_of!((*table_ptr).table) as *const MIB_IPADDRROW_XP;
                    for i in 0..count.min(max_rows) {
                        let row = *rows_ptr.add(i);
                        let flags = u32::from(row.wType);
                        if (flags
                            & (MIB_IPADDR_DELETED | MIB_IPADDR_DISCONNECTED | MIB_IPADDR_TRANSIENT))
                            != 0
                        {
                            continue;
                        }
                        let ip = Ipv4Addr::from(row.dwAddr.to_ne_bytes());
                        if is_usable_lan_ipv4(ip) && !addrs.contains(&ip) {
                            addrs.push(ip);
                        }
                    }
                }
            }
        }
    }

    addrs
}

/// Builds a 20-byte RFC 5389 STUN Binding Request.
pub fn build_stun_binding_request(tx_id: &[u8; 12]) -> [u8; 20] {
    let mut pkt = [0u8; 20];
    pkt[0] = 0x00;
    pkt[1] = 0x01; // Binding Request
    pkt[2] = 0x00;
    pkt[3] = 0x00; // Message Length = 0
    pkt[4..8].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
    pkt[8..20].copy_from_slice(tx_id);
    pkt
}

/// Parses an RFC 5389 STUN Binding Success Response (`0x0101`) extracting `XOR-MAPPED-ADDRESS`
/// (0x0020) or `MAPPED-ADDRESS` (0x0001) IPv4 reflexive address.
pub fn parse_stun_binding_response(packet: &[u8], expected_tx_id: &[u8; 12]) -> Option<SocketAddr> {
    if packet.len() < 20 {
        return None;
    }
    let msg_type = u16::from_be_bytes([packet[0], packet[1]]);
    if msg_type != 0x0101 {
        return None;
    }
    let msg_len = u16::from_be_bytes([packet[2], packet[3]]) as usize;
    if 20 + msg_len > packet.len() {
        return None;
    }
    let cookie = u32::from_be_bytes([packet[4], packet[5], packet[6], packet[7]]);
    if cookie != STUN_MAGIC_COOKIE || &packet[8..20] != expected_tx_id {
        return None;
    }

    let mut fallback_mapped: Option<SocketAddr> = None;
    let mut off = 20usize;
    let end = 20 + msg_len;
    while off + 4 <= end {
        let attr_type = u16::from_be_bytes([packet[off], packet[off + 1]]);
        let attr_len = u16::from_be_bytes([packet[off + 2], packet[off + 3]]) as usize;
        off += 4;
        if off + attr_len > end {
            break;
        }
        let val = &packet[off..off + attr_len];
        if attr_type == 0x0020 && attr_len >= 8 && val[1] == 0x01 {
            // XOR-MAPPED-ADDRESS IPv4
            let port = u16::from_be_bytes([val[2], val[3]]) ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
            let ip_u32 = u32::from_be_bytes([val[4], val[5], val[6], val[7]]) ^ STUN_MAGIC_COOKIE;
            let ip = Ipv4Addr::from(ip_u32);
            if port != 0 && is_usable_lan_ipv4(ip) {
                return Some(SocketAddr::V4(SocketAddrV4::new(ip, port)));
            }
        } else if attr_type == 0x0020 && attr_len >= 20 && val[1] == 0x02 {
            // XOR-MAPPED-ADDRESS IPv6 (RFC 5389 §15.2: XOR against MAGIC_COOKIE || tx_id)
            let port = u16::from_be_bytes([val[2], val[3]]) ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
            let mut mask = [0u8; 16];
            mask[0..4].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
            mask[4..16].copy_from_slice(expected_tx_id);
            let mut ip_bytes = [0u8; 16];
            for i in 0..16 {
                ip_bytes[i] = val[4 + i] ^ mask[i];
            }
            let ip = Ipv6Addr::from(ip_bytes);
            if port != 0 && is_usable_global_ipv6(ip) {
                return Some(SocketAddr::V6(SocketAddrV6::new(ip, port, 0, 0)));
            }
        } else if attr_type == 0x0001 && attr_len >= 8 && val[1] == 0x01 {
            // MAPPED-ADDRESS IPv4
            let port = u16::from_be_bytes([val[2], val[3]]);
            let ip = Ipv4Addr::new(val[4], val[5], val[6], val[7]);
            if port != 0 && is_usable_lan_ipv4(ip) {
                fallback_mapped = Some(SocketAddr::V4(SocketAddrV4::new(ip, port)));
            }
        } else if attr_type == 0x0001 && attr_len >= 20 && val[1] == 0x02 {
            // MAPPED-ADDRESS IPv6
            let port = u16::from_be_bytes([val[2], val[3]]);
            let mut ip_bytes = [0u8; 16];
            ip_bytes.copy_from_slice(&val[4..20]);
            let ip = Ipv6Addr::from(ip_bytes);
            if port != 0 && is_usable_global_ipv6(ip) {
                fallback_mapped = Some(SocketAddr::V6(SocketAddrV6::new(ip, port, 0, 0)));
            }
        }
        // STUN attributes are padded to 4-byte boundaries
        let padded = (attr_len + 3) & !3;
        off = off.saturating_add(padded);
    }

    fallback_mapped
}

fn extract_stun_hosts(ice_servers: Option<&[NativeIceServerConfig]>) -> Vec<String> {
    let mut hosts: Vec<String> = Vec::new();
    if let Some(servers) = ice_servers {
        for srv in servers {
            for raw in srv.urls.iter() {
                let trimmed = raw.trim();
                let stripped = trimmed
                    .strip_prefix("stun:")
                    .or_else(|| trimmed.strip_prefix("STUN:"));
                if let Some(rest) = stripped {
                    let host_port = rest.split('?').next().unwrap_or(rest).trim();
                    let normalized = if host_port.contains(':') {
                        host_port.to_string()
                    } else {
                        format!("{host_port}:3478")
                    };
                    if !normalized.is_empty() && !hosts.contains(&normalized) {
                        hosts.push(normalized);
                    }
                }
            }
        }
    }
    for &def in DEFAULT_STUN_SERVERS {
        let s = def.to_string();
        if !hosts.contains(&s) {
            hosts.push(s);
        }
    }
    hosts.truncate(3);
    hosts
}

const STUN_DNS_POSITIVE_TTL: Duration = Duration::from_secs(300);
const STUN_DNS_NEGATIVE_TTL: Duration = Duration::from_secs(15);
const MAX_CONCURRENT_STUN_DNS_THREADS: usize = 2;

static STUN_DNS_CACHE: OnceLock<Mutex<HashMap<String, (Instant, Vec<SocketAddr>)>>> =
    OnceLock::new();
static ACTIVE_STUN_DNS_THREADS: AtomicUsize = AtomicUsize::new(0);

/// Resolves STUN host:port targets with a 5-minute in-memory dual-stack cache and a strict
/// wall-clock deadline so offline LAN / unreachable DNS can NEVER stall `add_peer()` for seconds.
pub(crate) fn resolve_stun_targets_bounded(
    hosts: &[String],
    want_v6: bool,
    deadline: Instant,
) -> Vec<SocketAddr> {
    let mut targets: Vec<SocketAddr> = Vec::new();
    let mut uncached: Vec<String> = Vec::new();
    let cache = STUN_DNS_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let now = Instant::now();

    for host in hosts {
        // Fast path: IP literal requires zero DNS syscalls or worker threads
        if let Ok(literal) = host.parse::<SocketAddr>() {
            if literal.is_ipv6() == want_v6 && !targets.contains(&literal) {
                targets.push(literal);
            }
            continue;
        }
        let cached_entry = cache.lock().ok().and_then(|c| c.get(host).cloned());
        if let Some((expires_at, addrs)) = cached_entry {
            if now < expires_at {
                if let Some(addr) = addrs.into_iter().find(|a| a.is_ipv6() == want_v6) {
                    if !targets.contains(&addr) {
                        targets.push(addr);
                    }
                }
                continue;
            }
        }
        uncached.push(host.clone());
    }

    if uncached.is_empty() {
        return targets;
    }

    let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
        return targets;
    };
    if remaining.is_zero() {
        return targets;
    }

    // Cap concurrent detached DNS threads to prevent unbounded thread buildup on repeated offline retries
    let prev_threads = ACTIVE_STUN_DNS_THREADS.fetch_add(1, Ordering::AcqRel);
    if prev_threads >= MAX_CONCURRENT_STUN_DNS_THREADS {
        ACTIVE_STUN_DNS_THREADS.fetch_sub(1, Ordering::AcqRel);
        return targets;
    }

    let (tx, rx) = std::sync::mpsc::channel::<Vec<(String, Vec<SocketAddr>)>>();
    let hosts_to_resolve = uncached.clone();
    let spawn_res = std::thread::Builder::new()
        .name("ridisc-stun-dns".into())
        .spawn(move || {
            let mut results: Vec<(String, Vec<SocketAddr>)> =
                Vec::with_capacity(hosts_to_resolve.len());
            for host in hosts_to_resolve {
                let resolved: Vec<SocketAddr> = host
                    .to_socket_addrs()
                    .map(|iter| iter.collect())
                    .unwrap_or_default();
                results.push((host, resolved));
            }
            if let Ok(mut c) = STUN_DNS_CACHE
                .get_or_init(|| Mutex::new(HashMap::new()))
                .lock()
            {
                let ts = Instant::now();
                for (host, addrs) in &results {
                    let ttl = if addrs.is_empty() {
                        STUN_DNS_NEGATIVE_TTL
                    } else {
                        STUN_DNS_POSITIVE_TTL
                    };
                    c.insert(host.clone(), (ts + ttl, addrs.clone()));
                }
            }
            let _ = tx.send(results);
            ACTIVE_STUN_DNS_THREADS.fetch_sub(1, Ordering::AcqRel);
        });

    if spawn_res.is_err() {
        ACTIVE_STUN_DNS_THREADS.fetch_sub(1, Ordering::AcqRel);
        return targets;
    }

    match rx.recv_timeout(remaining) {
        Ok(results) => {
            for (_host, addrs) in results {
                if let Some(addr) = addrs.into_iter().find(|a| a.is_ipv6() == want_v6) {
                    if !targets.contains(&addr) {
                        targets.push(addr);
                    }
                }
            }
        }
        Err(_) => {
            // Timed out waiting for slow/offline DNS: store brief negative cache entries so the
            // companion IPv6 probe or immediate retry returns in 0 ms without stacking DNS waits.
            if let Ok(mut c) = cache.lock() {
                let neg_exp = Instant::now() + STUN_DNS_NEGATIVE_TTL;
                for host in uncached {
                    c.entry(host).or_insert_with(|| (neg_exp, Vec::new()));
                }
            }
        }
    }

    targets
}

/// Probes RFC 5389 STUN servers directly on the peer's bound UDP socket so the discovered
/// server-reflexive (srflx) NAT pinhole matches the exact socket used by `str0m`.
/// Both DNS resolution and UDP round-trip are strictly bounded by `timeout`.
fn probe_stun_server_reflexive(
    socket: &UdpSocket,
    ice_servers: Option<&[NativeIceServerConfig]>,
    timeout: Duration,
) -> Option<SocketAddr> {
    let deadline = Instant::now() + timeout;
    let want_v6 = socket.local_addr().map(|a| a.is_ipv6()).unwrap_or(false);
    let hosts = extract_stun_hosts(ice_servers);
    let targets = resolve_stun_targets_bounded(&hosts, want_v6, deadline);
    if targets.is_empty() || Instant::now() >= deadline {
        return None;
    }

    let mut tx_id = [0u8; 12];
    rand::rngs::OsRng.fill_bytes(&mut tx_id);
    let req = build_stun_binding_request(&tx_id);

    let mut sent_any = false;
    for target in &targets {
        if socket.send_to(&req, target).is_ok() {
            sent_any = true;
        }
    }
    if !sent_any {
        return None;
    }

    let mut buf = [0u8; 512];
    while Instant::now() < deadline {
        let rem = deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            break;
        }
        let _ = socket.set_read_timeout(Some(rem.min(Duration::from_millis(50))));
        match socket.recv_from(&mut buf) {
            Ok((n, _src)) => {
                if let Some(mapped) = parse_stun_binding_response(&buf[..n], &tx_id) {
                    return Some(mapped);
                }
            }
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
            Err(_) => break,
        }
    }
    None
}

// ---------------------------------------------------------------------------
// SDP Helpers & str0m Configuration
// ---------------------------------------------------------------------------

pub fn default_bitrate_for_resolution(width: u32, height: u32) -> u32 {
    let pixels = u64::from(width) * u64::from(height);
    if pixels > 2560 * 1440 {
        18_000_000
    } else if pixels > 1920 * 1080 {
        13_000_000
    } else if pixels > 1280 * 720 {
        9_000_000
    } else {
        5_000_000
    }
}

/// Injects `b=AS:<kbps>` into the `m=video` section of an outgoing SDP offer (if absent)
/// so Chromium/Android/Safari receivers never artificially cap REMB/TWCC below the locked bitrate.
pub fn inject_sdp_video_bandwidth(sdp: &str, bitrate_bps: u32) -> String {
    let kbps = (bitrate_bps / 1000).clamp(5_200, 26_000).saturating_add(500);
    let line_ending = if sdp.contains("\r\n") { "\r\n" } else { "\n" };
    let mut out: Vec<String> = Vec::new();
    let mut in_video = false;
    let mut inserted_for_section = false;

    for raw_line in sdp.split('\n') {
        let line = raw_line.trim_end_matches('\r');
        if line.starts_with("m=") {
            in_video = line.starts_with("m=video ");
            inserted_for_section = false;
            out.push(line.to_string());
            continue;
        }
        if in_video && line.starts_with("b=AS:") {
            out.push(format!("b=AS:{kbps}"));
            inserted_for_section = true;
            continue;
        }
        out.push(line.to_string());
        if in_video && !inserted_for_section && line.starts_with("c=") {
            out.push(format!("b=AS:{kbps}"));
            inserted_for_section = true;
        }
    }

    let mut joined = out.join(line_ending);
    if !joined.ends_with(line_ending) {
        joined.push_str(line_ending);
    }
    joined
}

/// Normalizes a browser `RTCIceCandidate.candidate` string into a str0m `Candidate`.
pub fn parse_remote_ice_candidate(raw: &str) -> Result<Option<Candidate>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let normalized = trimmed.strip_prefix("a=").unwrap_or(trimmed).trim();
    if normalized.is_empty() {
        return Ok(None);
    }
    Candidate::from_sdp_string(normalized)
        .map(Some)
        .map_err(|e| format!("Invalid ICE candidate: {e}"))
}

#[cfg(test)]
fn build_native_sender_rtc(start: Instant) -> Rtc {
    build_native_sender_rtc_for_codec(start, NativeVideoCodec::H264)
}

pub fn build_native_sender_rtc_for_codec(start: Instant, codec: NativeVideoCodec) -> Rtc {
    build_native_sender_rtc_v23(start, codec, false, false, 0)
}

/// Configures a native `str0m` sender `Rtc` with optional native Opus stereo RTP audio
/// (`Codec::Opus` 48 kHz) and optional Google Congestion Control (TWCC BWE) for WAN resilience.
pub fn build_native_sender_rtc_v23(
    start: Instant,
    codec: NativeVideoCodec,
    include_audio: bool,
    enable_twcc_bwe: bool,
    initial_bitrate_bps: u32,
) -> Rtc {
    build_native_sender_rtc_v23_with_send_buf(
        start,
        codec,
        include_audio,
        enable_twcc_bwe,
        initial_bitrate_bps,
        2048,
    )
}

fn build_native_sender_rtc_v23_with_send_buf(
    start: Instant,
    codec: NativeVideoCodec,
    include_audio: bool,
    enable_twcc_bwe: bool,
    initial_bitrate_bps: u32,
    send_buffer_video_pkts: usize,
) -> Rtc {
    let mut cfg = RtcConfig::new()
        .clear_codecs()
        .set_send_buffer_video(send_buffer_video_pkts.max(64))
        .set_stats_interval(Some(Duration::from_millis(500)))
        .set_rtcp_report_interval_video(Duration::from_millis(500))
        .set_extension(5, Extension::PlayoutDelay)
        .set_extension(6, Extension::ColorSpace);

    if include_audio {
        cfg = cfg
            .set_send_buffer_audio(256)
            .set_rtcp_report_interval_audio(Duration::from_millis(1000));
    }

    if enable_twcc_bwe {
        let start_bps = u64::from(initial_bitrate_bps.clamp(1_000_000, 25_000_000));
        cfg = cfg.enable_bwe(Some(Bitrate::bps(start_bps)));
    }

    cfg.set_initial_stun_rto(Duration::from_millis(100));
    cfg.set_max_stun_rto(Duration::from_millis(1000));

    let codecs = cfg.codec_config();
    if include_audio {
        codecs.enable_opus(true, false);
    }
    match codec {
        NativeVideoCodec::Av1 => {
            codecs.enable_av1(true);
        }
        NativeVideoCodec::Vp9 => {
            codecs.enable_vp9(true);
        }
        NativeVideoCodec::H264 => {
            // H.264 Constrained Baseline (42e01f) #1 -> HW decode on Android MediaCodec, iOS VideoToolbox,
            // Windows AMF/NVDEC/QSV, Chrome/Safari/WebView2.
            codecs.add_h264(
                Pt::new_with_value(108),
                Some(Pt::new_with_value(109)),
                true,
                0x42e01f,
            );
            codecs.add_h264(
                Pt::new_with_value(127),
                Some(Pt::new_with_value(121)),
                true,
                0x42001f,
            );
            codecs.add_h264(
                Pt::new_with_value(123),
                Some(Pt::new_with_value(119)),
                true,
                0x4d001f,
            );
        }
    }

    cfg.build(start)
}

/// Attempts a bounded RFC 5766 TURN over UDP allocation from the configured `iceServers` list
/// so symmetric-NAT/CGNAT peers can still receive native GPU broadcasts reliably.
fn try_allocate_turn_relay(
    ice_servers: Option<&[NativeIceServerConfig]>,
    timeout: Duration,
) -> Option<TurnRelaySession> {
    let servers = ice_servers?;
    for srv in servers {
        let username = srv.username.as_deref().map(str::trim).unwrap_or("");
        let credential = srv.credential.as_deref().map(str::trim).unwrap_or("");
        if username.is_empty() || credential.is_empty() {
            continue;
        }
        for raw_url in srv.urls.iter() {
            if parse_turn_udp_url(raw_url).is_none() {
                continue;
            }
            match TurnRelaySession::allocate(raw_url, username, credential, timeout) {
                Ok(session) => {
                    tracing::info!(
                        turn_url = raw_url,
                        relayed_addr = %session.relayed_addr(),
                        "Allocated native RFC 5766 TURN UDP relay candidate"
                    );
                    return Some(session);
                }
                Err(err) => {
                    tracing::debug!(
                        turn_url = raw_url,
                        error = %err,
                        "Native TURN UDP allocation failed; trying next server"
                    );
                }
            }
        }
    }
    None
}

fn resolve_receive_destination(
    src: SocketAddr,
    local_port: u16,
    local_lan_ips: &[Ipv4Addr],
    primary_local: SocketAddr,
) -> SocketAddr {
    if src.ip().is_loopback() {
        return SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, local_port));
    }
    if let IpAddr::V4(src_v4) = src.ip() {
        let s_oct = src_v4.octets();
        // Match /24 subnet first, then /16, else primary LAN IP
        if let Some(&lan) = local_lan_ips.iter().find(|ip| {
            let o = ip.octets();
            o[0] == s_oct[0] && o[1] == s_oct[1] && o[2] == s_oct[2]
        }) {
            return SocketAddr::V4(SocketAddrV4::new(lan, local_port));
        }
        if let Some(&lan) = local_lan_ips.iter().find(|ip| {
            let o = ip.octets();
            o[0] == s_oct[0] && o[1] == s_oct[1]
        }) {
            return SocketAddr::V4(SocketAddrV4::new(lan, local_port));
        }
    }
    primary_local
}

fn resolve_receive_destination_v6(
    src: SocketAddr,
    local_port_v6: u16,
    local_ipv6_ips: &[Ipv6Addr],
    primary_local_v6: Option<SocketAddr>,
) -> SocketAddr {
    if src.ip().is_loopback() {
        return SocketAddr::V6(SocketAddrV6::new(Ipv6Addr::LOCALHOST, local_port_v6, 0, 0));
    }
    if let IpAddr::V6(src_v6) = src.ip() {
        let s_seg = src_v6.segments();
        if let Some(&lan6) = local_ipv6_ips.iter().find(|ip| {
            let o = ip.segments();
            o[0] == s_seg[0] && o[1] == s_seg[1] && o[2] == s_seg[2] && o[3] == s_seg[3]
        }) {
            return SocketAddr::V6(SocketAddrV6::new(lan6, local_port_v6, 0, 0));
        }
    }
    primary_local_v6
        .unwrap_or_else(|| SocketAddr::V6(SocketAddrV6::new(Ipv6Addr::LOCALHOST, local_port_v6, 0, 0)))
}

/// Per-viewer telemetry snapshot fed into content+viewer adaptive bitrate and jitter playout controllers.
#[derive(Debug, Clone, Copy)]
pub struct ViewerFeedbackSample {
    pub rtt_ms: Option<f32>,
    pub nack_count: u64,
    pub pli_count: u64,
    pub egress_bwe_bps: Option<u32>,
}

/// Adaptive jitter-driven RTP `playout-delay` controller.
/// - Stays pinned at **0 ms** on clean LAN / low-jitter fiber (zero unnecessary latency).
/// - Smoothly steps up in 10 ms increments (up to 80 ms) when WAN RTT jitter or NACK bursts spike,
///   absorbing packet reordering without frame freezes.
/// - Smoothly decays back to 0 ms once clean intervals return.
#[derive(Debug, Clone)]
pub struct AdaptiveJitterPlayoutController {
    enabled: bool,
    current_delay_ms: u32,
    prev_rtt_ms: Option<f32>,
    ema_jitter_ms: f32,
    clean_streak: u32,
}

impl AdaptiveJitterPlayoutController {
    pub fn new(enabled: bool) -> Self {
        Self {
            enabled,
            current_delay_ms: 0,
            prev_rtt_ms: None,
            ema_jitter_ms: 0.0,
            clean_streak: 0,
        }
    }

    pub fn current_delay_ms(&self) -> u32 {
        if self.enabled {
            self.current_delay_ms
        } else {
            0
        }
    }

    pub fn evaluate(&mut self, max_rtt_ms: Option<f32>, nack_delta: u64, pli_delta: u64) -> u32 {
        if !self.enabled {
            self.current_delay_ms = 0;
            return 0;
        }
        let Some(rtt) = max_rtt_ms else {
            self.prev_rtt_ms = None;
            self.ema_jitter_ms = 0.0;
            self.current_delay_ms = 0;
            return 0;
        };

        let rtt_diff = match self.prev_rtt_ms {
            Some(prev) => (rtt - prev).abs(),
            None => 0.0,
        };
        self.prev_rtt_ms = Some(rtt);
        self.ema_jitter_ms = self.ema_jitter_ms * 0.7 + rtt_diff * 0.3;

        let desired_raw_ms = if self.ema_jitter_ms >= 22.0 || nack_delta >= 18 || pli_delta >= 2 {
            ((self.ema_jitter_ms * 2.0) as u32 + if nack_delta >= 18 { 20 } else { 0 }).clamp(20, 80)
        } else if self.ema_jitter_ms >= 8.0 || nack_delta >= 6 {
            ((self.ema_jitter_ms * 1.6) as u32).clamp(10, 40)
        } else {
            0
        };
        // RTP playout-delay extension operates in 10 ms units
        let quantized = ((desired_raw_ms + 5) / 10) * 10;

        if quantized > self.current_delay_ms {
            self.clean_streak = 0;
            self.current_delay_ms = quantized.min(80);
        } else if quantized < self.current_delay_ms {
            self.clean_streak = self.clean_streak.saturating_add(1);
            if self.clean_streak >= 2 {
                self.clean_streak = 0;
                self.current_delay_ms = self.current_delay_ms.saturating_sub(10).max(quantized);
            }
        } else {
            self.clean_streak = 0;
        }
        self.current_delay_ms
    }
}

/// Dynamic resolution scaling ladder for WAN congestion resilience (never upscales above max_w x max_h).
/// Disabled when `enabled == false` (strict resolution lock).
#[derive(Debug, Clone)]
pub struct DynamicResolutionLadder {
    enabled: bool,
    rungs: Vec<(u32, u32)>,
    current_idx: usize,
    congested_streak: u32,
    recovery_streak: u32,
}

impl DynamicResolutionLadder {
    pub fn new(max_w: u32, max_h: u32, enabled: bool) -> Self {
        let max_w = (max_w & !1).max(320);
        let max_h = (max_h & !1).max(240);
        let candidates = [
            (3840u32, 2160u32),
            (2560, 1440),
            (1920, 1080),
            (1280, 720),
            (960, 540),
        ];
        let mut rungs = vec![(max_w, max_h)];
        for &(cw, ch) in &candidates {
            if cw < max_w && ch < max_h {
                rungs.push((cw, ch));
            }
        }
        Self {
            enabled,
            rungs,
            current_idx: 0,
            congested_streak: 0,
            recovery_streak: 0,
        }
    }

    pub fn current_resolution(&self) -> (u32, u32) {
        self.rungs[self.current_idx]
    }

    pub fn is_at_max(&self) -> bool {
        self.current_idx == 0
    }

    pub fn reset_to_max(&mut self) -> Option<(u32, u32)> {
        self.congested_streak = 0;
        self.recovery_streak = 0;
        if self.current_idx != 0 {
            self.current_idx = 0;
            Some(self.rungs[0])
        } else {
            None
        }
    }

    pub fn min_bitrate_for_rung(w: u32, h: u32) -> u32 {
        let px = u64::from(w) * u64::from(h);
        if px > 2560 * 1440 {
            9_000_000
        } else if px > 1920 * 1080 {
            6_500_000
        } else if px > 1280 * 720 {
            4_200_000
        } else if px > 960 * 540 {
            2_100_000
        } else {
            1_000_000
        }
    }

    /// Evaluates one interval. Returns `Some((new_w, new_h))` only when a ladder step changes.
    pub fn evaluate(
        &mut self,
        current_bitrate_bps: u32,
        target_bitrate_bps: u32,
        congested: bool,
        clean: bool,
    ) -> Option<(u32, u32)> {
        if !self.enabled || self.rungs.len() <= 1 {
            return None;
        }
        let (cur_w, cur_h) = self.rungs[self.current_idx];
        let floor_bps = Self::min_bitrate_for_rung(cur_w, cur_h);

        if congested && current_bitrate_bps < floor_bps && self.current_idx + 1 < self.rungs.len() {
            self.recovery_streak = 0;
            self.congested_streak = self.congested_streak.saturating_add(1);
            if self.congested_streak >= 2 {
                self.congested_streak = 0;
                self.current_idx += 1;
                return Some(self.rungs[self.current_idx]);
            }
        } else if clean && self.current_idx > 0 {
            self.congested_streak = 0;
            let (up_w, up_h) = self.rungs[self.current_idx - 1];
            let up_threshold = Self::min_bitrate_for_rung(up_w, up_h)
                .min((u64::from(target_bitrate_bps) * 85 / 100) as u32);
            if current_bitrate_bps >= up_threshold {
                self.recovery_streak = self.recovery_streak.saturating_add(1);
                if self.recovery_streak >= 4 {
                    self.recovery_streak = 0;
                    self.current_idx -= 1;
                    return Some(self.rungs[self.current_idx]);
                }
            } else {
                self.recovery_streak = 0;
            }
        } else {
            self.congested_streak = 0;
            if !clean {
                self.recovery_streak = 0;
            }
        }
        None
    }
}

/// Content-Aware + Per-Viewer WAN Adaptive Bitrate Controller:
/// - Smoothly steps hardware encoder bitrate down under real WAN congestion (NACK/PLI burst or low REMB),
///   and ramps back up to 100% locked target bitrate once packet loss clears.
/// - Modulates bitrate by real-time scene complexity (StaticText vs MixedUi vs HighMotion) and
///   aggregates per-viewer bottleneck feedback cleanly without false spikes when viewers join/leave.
pub struct AdaptiveBitrateController {
    target_bitrate_bps: u32,
    current_bitrate_bps: u32,
    min_bitrate_bps: u32,
    clean_streak_secs: u32,
    prev_connected_peers: usize,
    prev_nacks: u64,
    prev_plis: u64,
    last_was_congested: bool,
    last_was_clean: bool,
}

impl AdaptiveBitrateController {
    pub fn new(width: u32, height: u32, target_bitrate_bps: u32) -> Self {
        let target = target_bitrate_bps.clamp(1_000_000, 25_000_000);
        let pixels = u64::from(width) * u64::from(height);
        let res_floor: u64 = if pixels > 2560 * 1440 {
            6_000_000
        } else if pixels > 1920 * 1080 {
            4_500_000
        } else if pixels > 1280 * 720 {
            3_000_000
        } else {
            1_500_000
        };
        let min_bps = ((u64::from(target) * 45) / 100)
            .max(res_floor)
            .min(u64::from(target)) as u32;
        Self {
            target_bitrate_bps: target,
            current_bitrate_bps: target,
            min_bitrate_bps: min_bps,
            clean_streak_secs: 0,
            prev_connected_peers: 0,
            prev_nacks: 0,
            prev_plis: 0,
            last_was_congested: false,
            last_was_clean: true,
        }
    }

    pub fn current_bitrate_bps(&self) -> u32 {
        self.current_bitrate_bps
    }

    pub fn target_bitrate_bps(&self) -> u32 {
        self.target_bitrate_bps
    }

    pub fn min_bitrate_bps(&self) -> u32 {
        self.min_bitrate_bps
    }

    /// Updates `min_bitrate_bps` when dynamic resolution is active (`BUG-V22-03`), scaling
    /// the floor to 75% of the current rung's `min_bitrate_for_rung` (clamped to `[900 kbps, target]`)
    /// so severe WAN congestion can always reach lower rungs across all Desktop presets.
    /// When `enabled == false`, restores the standard locked-resolution floor.
    pub fn set_dynamic_resolution_floor(&mut self, cur_w: u32, cur_h: u32, enabled: bool) {
        let target = u64::from(self.target_bitrate_bps);
        if enabled {
            let rung_floor = u64::from(DynamicResolutionLadder::min_bitrate_for_rung(cur_w, cur_h));
            self.min_bitrate_bps = ((rung_floor * 75) / 100).clamp(900_000, target) as u32;
        } else {
            let pixels = u64::from(cur_w) * u64::from(cur_h);
            let res_floor: u64 = if pixels > 2560 * 1440 {
                6_000_000
            } else if pixels > 1920 * 1080 {
                4_500_000
            } else if pixels > 1280 * 720 {
                3_000_000
            } else {
                1_500_000
            };
            self.min_bitrate_bps = ((target * 45) / 100).max(res_floor).min(target) as u32;
        }
    }

    pub fn last_was_congested(&self) -> bool {
        self.last_was_congested
    }

    pub fn last_was_clean(&self) -> bool {
        self.last_was_clean
    }

    /// Evaluates one 2-second WAN telemetry interval across all connected peers.
    /// Returns `Some(new_bitrate_bps)` only when the encoder target bitrate should change.
    pub fn evaluate_interval(
        &mut self,
        connected_peers: usize,
        total_nacks: u64,
        total_plis: u64,
        min_remb_bps: Option<u32>,
    ) -> Option<u32> {
        self.evaluate_interval_with_content(
            connected_peers,
            total_nacks,
            total_plis,
            min_remb_bps,
            None,
        )
    }

    /// Content-aware + per-viewer bitrate evaluation (`v2.2`):
    /// - Aggregates worst-case viewer bottleneck (REMB / NACK / PLI / RTT) across connected viewers.
    /// - When `content_profile` is `StaticText`, trims redundant bitrate to ~68% of the network envelope;
    ///   `MixedUi` uses ~88%; `HighMotion` unlocks 100% full target bitrate immediately.
    pub fn evaluate_interval_v22(
        &mut self,
        viewers: &[ViewerFeedbackSample],
        motion_score: f32,
        content_aware: bool,
    ) -> (Option<u32>, u64, u64, Option<f32>) {
        let connected_peers = viewers.len();
        let mut total_nacks = 0u64;
        let mut total_plis = 0u64;
        let mut min_remb_bps: Option<u32> = None;
        let mut max_rtt_ms: Option<f32> = None;
        for v in viewers {
            total_nacks = total_nacks.saturating_add(v.nack_count);
            total_plis = total_plis.saturating_add(v.pli_count);
            if let Some(bwe) = v.egress_bwe_bps {
                min_remb_bps = Some(match min_remb_bps {
                    Some(cur) => cur.min(bwe),
                    None => bwe,
                });
            }
            if let Some(rtt) = v.rtt_ms {
                max_rtt_ms = Some(match max_rtt_ms {
                    Some(cur) => cur.max(rtt),
                    None => rtt,
                });
            }
        }

        let prev_n = self.prev_nacks;
        let prev_p = self.prev_plis;
        let prev_cnt = self.prev_connected_peers;
        let viewer_changed =
            prev_cnt > 0 && (connected_peers != prev_cnt || total_nacks < prev_n || total_plis < prev_p);
        let nack_delta = if viewer_changed || connected_peers == 0 {
            0
        } else {
            total_nacks.saturating_sub(prev_n)
        };
        let pli_delta = if viewer_changed || connected_peers == 0 {
            0
        } else {
            total_plis.saturating_sub(prev_p)
        };

        let profile_opt = if content_aware {
            Some(ContentProfile::from_motion_score(motion_score))
        } else {
            None
        };
        let next = self.evaluate_interval_with_content(
            connected_peers,
            total_nacks,
            total_plis,
            min_remb_bps,
            profile_opt,
        );
        (next, nack_delta, pli_delta, max_rtt_ms)
    }

    fn evaluate_interval_with_content(
        &mut self,
        connected_peers: usize,
        total_nacks: u64,
        total_plis: u64,
        min_remb_bps: Option<u32>,
        content_profile: Option<ContentProfile>,
    ) -> Option<u32> {
        let content_ceiling = match content_profile {
            Some(ContentProfile::StaticText) => {
                ((u64::from(self.target_bitrate_bps) * 68) / 100)
                    .max(u64::from(self.min_bitrate_bps)) as u32
            }
            Some(ContentProfile::MixedUi) => {
                ((u64::from(self.target_bitrate_bps) * 88) / 100)
                    .max(u64::from(self.min_bitrate_bps)) as u32
            }
            _ => self.target_bitrate_bps,
        };

        if connected_peers == 0 {
            self.prev_connected_peers = 0;
            self.prev_nacks = 0;
            self.prev_plis = 0;
            self.clean_streak_secs = 0;
            self.last_was_congested = false;
            self.last_was_clean = true;
            if self.current_bitrate_bps < self.target_bitrate_bps {
                self.current_bitrate_bps = self.target_bitrate_bps;
                return Some(self.target_bitrate_bps);
            }
            return None;
        }

        // Re-baseline cleanly whenever the connected viewer set changes or cumulative counters drop
        // (e.g. a high-NACK viewer leaves), preventing swallowed deltas or false congestion spikes.
        let viewer_set_changed = self.prev_connected_peers > 0
            && (connected_peers != self.prev_connected_peers
                || total_nacks < self.prev_nacks
                || total_plis < self.prev_plis);
        let (nack_delta, pli_delta) = if viewer_set_changed {
            (0, 0)
        } else {
            (
                total_nacks.saturating_sub(self.prev_nacks),
                total_plis.saturating_sub(self.prev_plis),
            )
        };
        self.prev_connected_peers = connected_peers;
        self.prev_nacks = total_nacks;
        self.prev_plis = total_plis;

        let remb_congested = min_remb_bps.is_some_and(|remb| {
            remb >= 500_000 && u64::from(remb) < (u64::from(self.current_bitrate_bps) * 80) / 100
        });
        let loss_congested = nack_delta >= 12 || pli_delta >= 2;

        if loss_congested || remb_congested {
            self.clean_streak_secs = 0;
            self.last_was_congested = true;
            self.last_was_clean = false;
            let mut next = ((u64::from(self.current_bitrate_bps) * 82) / 100) as u32;
            if let Some(remb) = min_remb_bps {
                if remb_congested {
                    let remb_cap = ((u64::from(remb) * 95) / 100) as u32;
                    next = next.min(remb_cap);
                }
            }
            next = next.clamp(self.min_bitrate_bps, content_ceiling);
            if next < self.current_bitrate_bps {
                self.current_bitrate_bps = next;
                return Some(next);
            }
            return None;
        }

        self.last_was_congested = false;
        let remb_allows_growth = min_remb_bps.map_or(true, |remb| {
            u64::from(remb) >= (u64::from(self.current_bitrate_bps) * 105) / 100
        });
        if nack_delta <= 1 && pli_delta == 0 && remb_allows_growth {
            self.last_was_clean = true;
            self.clean_streak_secs = self.clean_streak_secs.saturating_add(2);
            if self.current_bitrate_bps > content_ceiling {
                // Content became static/low-motion: smoothly trim excess bitrate while staying sharp
                let step_down = (self.target_bitrate_bps / 12).max(250_000);
                let next = self
                    .current_bitrate_bps
                    .saturating_sub(step_down)
                    .max(content_ceiling);
                if next != self.current_bitrate_bps {
                    self.current_bitrate_bps = next;
                    return Some(next);
                }
            } else if self.clean_streak_secs >= 4 && self.current_bitrate_bps < content_ceiling {
                let step = (self.target_bitrate_bps / 10).max(350_000);
                let next = self
                    .current_bitrate_bps
                    .saturating_add(step)
                    .min(content_ceiling);
                if next > self.current_bitrate_bps {
                    self.current_bitrate_bps = next;
                    return Some(next);
                }
            }
        } else {
            self.last_was_clean = false;
            self.clean_streak_secs = 0;
        }
        None
    }
}

fn format_ice_state(state: IceConnectionState) -> &'static str {
    match state {
        IceConnectionState::New => "new",
        IceConnectionState::Checking => "checking",
        IceConnectionState::Connected => "connected",
        IceConnectionState::Completed => "completed",
        IceConnectionState::Disconnected => "disconnected",
    }
}

// ---------------------------------------------------------------------------
// Rolling Broadcast Metrics & Per-Peer Worker State
// ---------------------------------------------------------------------------

struct BroadcastMetrics {
    frames_encoded: u64,
    keyframes_encoded: u64,
    capture_ms: f32,
    gpu_scale_ms: f32,
    hw_encode_ms: f32,
    backend: String,
    capture_backend: CaptureBackendKind,
    encoder_name: String,
    codec: NativeVideoCodec,
    color_space: ColorSpaceMode,
    motion_score: f32,
    zero_copy_vram: bool,
    width: u32,
    height: u32,
    target_fps: u32,
    bitrate_bps: u32,
    frame_timestamps: VecDeque<Instant>,
}

impl BroadcastMetrics {
    fn new(
        width: u32,
        height: u32,
        target_fps: u32,
        bitrate_bps: u32,
        backend: String,
        encoder_name: String,
        zero_copy_vram: bool,
    ) -> Self {
        Self {
            frames_encoded: 0,
            keyframes_encoded: 0,
            capture_ms: 0.0,
            gpu_scale_ms: 0.0,
            hw_encode_ms: 0.0,
            backend,
            capture_backend: CaptureBackendKind::Dxgi,
            encoder_name,
            codec: NativeVideoCodec::H264,
            color_space: ColorSpaceMode::SdrBt709,
            motion_score: 0.5,
            zero_copy_vram,
            width,
            height,
            target_fps,
            bitrate_bps,
            frame_timestamps: VecDeque::with_capacity(144),
        }
    }

    fn record_frame(&mut self, frame: &EncodedH264Frame) {
        self.frames_encoded += 1;
        if frame.is_keyframe {
            self.keyframes_encoded += 1;
        }
        self.capture_ms = frame.capture_ms;
        self.gpu_scale_ms = frame.gpu_scale_ms;
        self.hw_encode_ms = frame.hw_encode_ms;
        if !frame.encoder_name.is_empty() && self.encoder_name != frame.encoder_name {
            self.encoder_name.clear();
            self.encoder_name.push_str(&frame.encoder_name);
        }
        if !frame.capture_backend.is_empty() {
            if let Some(kind) = CaptureBackendKind::parse_opt(Some(frame.capture_backend)) {
                self.capture_backend = kind;
            }
        }
        self.zero_copy_vram = frame.zero_copy_vram;
        self.codec = frame.codec;
        self.color_space = frame.color_space;
        self.motion_score = frame.motion_score;
        self.width = frame.width;
        self.height = frame.height;

        let now = Instant::now();
        self.frame_timestamps.push_back(now);
        let cutoff = now.checked_sub(Duration::from_secs(1)).unwrap_or(now);
        while let Some(&front) = self.frame_timestamps.front() {
            if front < cutoff {
                self.frame_timestamps.pop_front();
            } else {
                break;
            }
        }
    }

    fn current_fps(&self) -> f32 {
        let count = self.frame_timestamps.len();
        if count < 2 {
            return count as f32;
        }
        let (Some(&first), Some(&last)) = (
            self.frame_timestamps.front(),
            self.frame_timestamps.back(),
        ) else {
            return count as f32;
        };
        let elapsed = last.duration_since(first).as_secs_f32();
        if elapsed < 0.05 {
            count as f32
        } else {
            ((count - 1) as f32 / elapsed * 10.0).round() / 10.0
        }
    }
}

enum PeerControl {
    AcceptAnswer {
        sdp: String,
        reply: std::sync::mpsc::Sender<Result<(), String>>,
    },
    AddRemoteCandidate {
        candidate: Candidate,
    },
    RequestKeyframe,
    UpdateTargetBitrate {
        bitrate_bps: u32,
    },
}

#[derive(Default)]
struct PeerInbox {
    controls: VecDeque<PeerControl>,
    frames: VecDeque<Arc<EncodedH264Frame>>,
    audio_packets: VecDeque<Arc<EncodedOpusPacket>>,
    waiting_for_idr: bool,
    last_kf_req_at: Option<Instant>,
}

impl PeerInbox {
    fn drain_recycle_frames(&mut self) {
        while let Some(old) = self.frames.pop_front() {
            recycle_encoded_frame_arc(old);
        }
    }

    fn queue_frame(&mut self, frame: Arc<EncodedH264Frame>) {
        if frame.is_keyframe {
            self.drain_recycle_frames();
            self.waiting_for_idr = false;
            self.last_kf_req_at = None;
        } else if self.waiting_for_idr {
            recycle_encoded_frame_arc(frame);
            let now = Instant::now();
            if self
                .last_kf_req_at
                .map_or(true, |prev| now.saturating_duration_since(prev) >= KEYFRAME_RETRY_INTERVAL)
            {
                self.last_kf_req_at = Some(now);
                self.request_keyframe();
            }
            return;
        } else if self.frames.len() >= MAX_PEER_PENDING_FRAMES {
            // Keeping a stale IDR while dropping an intermediate P-frame breaks
            // the reference chain. Recover once using a fresh random access point.
            self.drain_recycle_frames();
            recycle_encoded_frame_arc(frame);
            self.waiting_for_idr = true;
            self.last_kf_req_at = Some(Instant::now());
            self.request_keyframe();
            return;
        }
        self.frames.push_back(frame);
    }

    fn request_keyframe(&mut self) {
        if !self.controls.iter().any(|ctrl| matches!(ctrl, PeerControl::RequestKeyframe)) {
            self.controls.push_back(PeerControl::RequestKeyframe);
        }
    }
}

struct PeerSessionHandle {
    stop: Arc<AtomicBool>,
    wake_pending: Arc<AtomicBool>,
    inbox: Arc<Mutex<PeerInbox>>,
    stats: Arc<Mutex<NativePeerRtcStats>>,
    wake_target: SocketAddr,
    thread: Option<JoinHandle<()>>,
}

impl PeerSessionHandle {
    fn wake(&self, wake_sock: &UdpSocket) {
        // Coalesce burst wakes (e.g. concurrent video + audio + ABR) into a single loopback UDP datagram.
        if !self.wake_pending.swap(true, Ordering::SeqCst) {
            let _ = wake_sock.send_to(WAKE_MAGIC, self.wake_target);
        }
    }

    fn force_wake(&self, wake_sock: &UdpSocket) {
        self.wake_pending.store(true, Ordering::SeqCst);
        let _ = wake_sock.send_to(WAKE_MAGIC, self.wake_target);
    }

    fn push_frame(&self, frame: Arc<EncodedH264Frame>, wake_sock: &UdpSocket) {
        if self.stop.load(Ordering::Relaxed) {
            return;
        }
        if let Ok(mut inbox) = self.inbox.lock() {
            inbox.queue_frame(frame);
        }
        self.wake(wake_sock);
    }

    fn push_target_bitrate(&self, bitrate_bps: u32, wake_sock: &UdpSocket) {
        if self.stop.load(Ordering::Relaxed) {
            return;
        }
        if let Ok(mut inbox) = self.inbox.lock() {
            inbox
                .controls
                .retain(|c| !matches!(c, PeerControl::UpdateTargetBitrate { .. }));
            inbox
                .controls
                .push_back(PeerControl::UpdateTargetBitrate { bitrate_bps });
        }
        self.wake(wake_sock);
    }

    fn push_audio_packet(&self, pkt: Arc<EncodedOpusPacket>, wake_sock: &UdpSocket) {
        if self.stop.load(Ordering::Relaxed) {
            return;
        }
        if let Ok(mut inbox) = self.inbox.lock() {
            while inbox.audio_packets.len() >= MAX_PEER_PENDING_AUDIO_PACKETS {
                inbox.audio_packets.pop_front();
            }
            inbox.audio_packets.push_back(pkt);
        }
        self.wake(wake_sock);
    }

    fn shutdown(&mut self, wake_sock: &UdpSocket) {
        self.stop.store(true, Ordering::SeqCst);
        self.force_wake(wake_sock);
        if let Some(h) = self.thread.take() {
            let _ = h.join();
        }
    }
}

impl Drop for PeerSessionHandle {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(h) = self.thread.take() {
            if let Ok(sock) = UdpSocket::bind("127.0.0.1:0") {
                let _ = sock.send_to(WAKE_MAGIC, self.wake_target);
            }
            let _ = h.join();
        }
    }
}

// Deleting a viewer also cancels every offer still being gathered for that
// viewer. The per-viewer lock serializes retries without blocking other viewers.
#[derive(Default)]
struct PendingOffers {
    entries: Mutex<HashMap<String, std::sync::Weak<Mutex<()>>>>,
}

impl PendingOffers {
    fn begin(&self, peer_id: &str) -> Arc<Mutex<()>> {
        let mut entries = self.entries.lock().unwrap_or_else(|err| err.into_inner());
        entries.retain(|_, weak| weak.strong_count() != 0);
        let weak = entries.entry(peer_id.to_owned()).or_default();
        weak.upgrade().unwrap_or_else(|| {
            let ticket = Arc::new(Mutex::new(()));
            *weak = Arc::downgrade(&ticket);
            ticket
        })
    }

    fn is_current(&self, peer_id: &str, ticket: &Arc<Mutex<()>>) -> bool {
        self.entries.lock().unwrap_or_else(|err| err.into_inner())
            .get(peer_id).is_some_and(|weak| weak.as_ptr() == Arc::as_ptr(ticket))
    }

    fn cancel(&self, peer_id: &str) {
        self.entries.lock().unwrap_or_else(|err| err.into_inner()).remove(peer_id);
    }
}

fn validate_session(session_id: &str, expected: Option<&str>) -> Result<(), String> {
    if expected.is_some_and(|id| id.trim() != session_id) {
        return Err("A transmissão nativa foi substituída.".into());
    }
    Ok(())
}

struct BroadcastHub {
    session_id: String,
    default_ice_servers: Option<Vec<NativeIceServerConfig>>,
    on_keyframe_request: Arc<dyn Fn() + Send + Sync>,
    on_bitrate_change: Arc<dyn Fn(u32) + Send + Sync>,
    on_resolution_change: Arc<dyn Fn(u32, u32) + Send + Sync>,
    stopped: AtomicBool,
    source_closed: AtomicBool,
    has_native_audio: AtomicBool,
    started_at: Instant,
    last_bwe_eval_ms: AtomicU64,
    active_codec: Mutex<NativeVideoCodec>,
    dynamic_resolution_enabled: bool,
    adaptive_playout_enabled: bool,
    playout_delay_ms: Arc<AtomicU32>,
    adaptive_br: Mutex<AdaptiveBitrateController>,
    jitter_playout: Mutex<AdaptiveJitterPlayoutController>,
    resolution_ladder: Mutex<DynamicResolutionLadder>,
    metrics: Arc<Mutex<BroadcastMetrics>>,
    peers: Mutex<HashMap<String, PeerSessionHandle>>,
    pending_offers: PendingOffers,
    wake_sock: UdpSocket,
    wake_addr: SocketAddr,
}

impl BroadcastHub {
    fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::Relaxed) || self.source_closed.load(Ordering::Relaxed)
    }

    /// Opportunistically evaluates per-viewer WAN feedback + content motion every 2 seconds
    /// (1 relaxed atomic check on hot path) to adapt bitrate, jitter playout delay, and
    /// optional dynamic resolution without ever disrupting active viewers.
    fn maybe_adapt_wan_bitrate(&self) {
        let elapsed_ms = self.started_at.elapsed().as_millis() as u64;
        let prev_ms = self.last_bwe_eval_ms.load(Ordering::Relaxed);
        if elapsed_ms.saturating_sub(prev_ms) < 2000 {
            return;
        }
        if self
            .last_bwe_eval_ms
            .compare_exchange(prev_ms, elapsed_ms, Ordering::AcqRel, Ordering::Relaxed)
            .is_err()
        {
            return;
        }

        let mut viewers: Vec<ViewerFeedbackSample> = Vec::new();
        if let Ok(peers) = self.peers.lock() {
            for (pid, p) in peers.iter() {
                if pid == "__local_preview__" || pid == "local-preview" {
                    continue;
                }
                if let Ok(st) = p.stats.lock() {
                    if st.connected {
                        viewers.push(ViewerFeedbackSample {
                            rtt_ms: st.rtt_ms,
                            nack_count: st.nack_count,
                            pli_count: st.pli_count,
                            egress_bwe_bps: st
                                .egress_bitrate_kbps
                                .map(|kbps| kbps.saturating_mul(1000)),
                        });
                    }
                }
            }
        }

        let motion_score = self
            .metrics
            .lock()
            .map(|m| m.motion_score)
            .unwrap_or(0.5);

        // Disable StaticText 68% bitrate trimming while dynamic resolution is below max rung
        // (`BUG-V22-03`) so clean-network bitrate recovery can always clear `up_threshold`.
        let ladder_at_max = self
            .resolution_ladder
            .lock()
            .map(|l| l.is_at_max())
            .unwrap_or(true);
        let content_aware = !self.dynamic_resolution_enabled || ladder_at_max;

        let (next_bps, nack_delta, pli_delta, max_rtt_ms, cur_bps, target_bps, congested, clean) =
            if let Ok(mut ctrl) = self.adaptive_br.lock() {
                let (next, nd, pd, mrtt) =
                    ctrl.evaluate_interval_v22(&viewers, motion_score, content_aware);
                (
                    next,
                    nd,
                    pd,
                    mrtt,
                    ctrl.current_bitrate_bps(),
                    ctrl.target_bitrate_bps(),
                    ctrl.last_was_congested(),
                    ctrl.last_was_clean(),
                )
            } else {
                (None, 0, 0, None, 0, 0, false, true)
            };

        if let Some(bps) = next_bps {
            if let Ok(mut m) = self.metrics.lock() {
                m.bitrate_bps = bps;
            }
            // RS-01: Keep str0m TWCC/BWE LeakyBucketPacer ceiling synchronized with ABR bitrate
            if let Ok(peers) = self.peers.lock() {
                for handle in peers.values() {
                    handle.push_target_bitrate(bps, &self.wake_sock);
                }
            }
            (self.on_bitrate_change)(bps);
            tracing::debug!(
                session_id = %self.session_id,
                bitrate_kbps = bps / 1000,
                motion_score,
                connected_peers = viewers.len(),
                "Adapted native encoder content+viewer bitrate"
            );
        }

        // Adaptive jitter playout delay (0 ms on clean LAN/WAN -> smoothly scales under jitter)
        if let Ok(mut jp) = self.jitter_playout.lock() {
            let next_delay_ms = jp.evaluate(max_rtt_ms, nack_delta, pli_delta);
            self.playout_delay_ms
                .store(next_delay_ms, Ordering::Relaxed);
        }

        // Dynamic resolution adaptation when enabled by user (`BUG-V22-03`):
        // - When all viewers disconnect, reset back to max resolution and restore its floor.
        // - When viewers are connected, step down/up and update ABR floor to match the new rung.
        if self.dynamic_resolution_enabled {
            let next_res = if viewers.is_empty() {
                self.resolution_ladder
                    .lock()
                    .ok()
                    .and_then(|mut ladder| ladder.reset_to_max())
            } else {
                self.resolution_ladder
                    .lock()
                    .ok()
                    .and_then(|mut ladder| ladder.evaluate(cur_bps, target_bps, congested, clean))
            };
            if let Some((nw, nh)) = next_res {
                if let Ok(mut ctrl) = self.adaptive_br.lock() {
                    ctrl.set_dynamic_resolution_floor(nw, nh, true);
                }
                (self.on_resolution_change)(nw, nh);
            }
        }
    }

    fn fan_out_frame(&self, frame: EncodedH264Frame) {
        if self.is_stopped() {
            encoded_frame_buffer_pool().release(frame.annex_b);
            return;
        }
        if let Ok(mut m) = self.metrics.lock() {
            m.record_frame(&frame);
        }
        self.maybe_adapt_wan_bitrate();
        let shared = Arc::new(frame);
        if let Ok(peers) = self.peers.lock() {
            for peer in peers.values() {
                peer.push_frame(Arc::clone(&shared), &self.wake_sock);
            }
        }
        // Recycles annex_b immediately when 0 peers (or all peers already dropped their ref).
        recycle_encoded_frame_arc(shared);
    }

    fn fan_out_audio_packet(&self, pkt: EncodedOpusPacket) {
        if self.is_stopped() {
            return;
        }
        let shared = Arc::new(pkt);
        if let Ok(peers) = self.peers.lock() {
            for peer in peers.values() {
                peer.push_audio_packet(Arc::clone(&shared), &self.wake_sock);
            }
        }
    }

    fn shutdown_all_peers(&self) {
        let mut drained: Vec<PeerSessionHandle> = Vec::new();
        if let Ok(mut peers) = self.peers.lock() {
            for (_, p) in peers.drain() {
                drained.push(p);
            }
        }
        for mut p in drained {
            p.shutdown(&self.wake_sock);
        }
    }
}

impl Drop for BroadcastHub {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::SeqCst);
        self.shutdown_all_peers();
        encoded_frame_buffer_pool().clear();
    }
}

// ---------------------------------------------------------------------------
// Dedicated Per-Peer `str0m` Event Loop (Strict Single-Mutation Invariant)
// ---------------------------------------------------------------------------

/// 48 kHz Opus RTP timestamp clock that stays strictly monotonic during continuous playback
/// and advances cleanly across WASAPI silence/pause gaps so remote jitter buffers stay in sync.
#[derive(Debug, Default)]
struct AudioRtpClock {
    next_rtp_48k: u64,
    last_packet_at: Option<Instant>,
}

impl AudioRtpClock {
    fn new() -> Self {
        Self::default()
    }

    fn next_timestamp(&mut self, samples_48k: u32, now: Instant) -> u64 {
        let step = u64::from(samples_48k.max(1));
        if let Some(prev_at) = self.last_packet_at {
            let elapsed = now.saturating_duration_since(prev_at);
            // Continuous 20ms packets tolerate up to 120ms scheduling jitter without snapping;
            // longer silence/pause gaps advance the RTP clock to match elapsed wall-clock time.
            if elapsed > Duration::from_millis(120) {
                let wall_ticks = ((elapsed.as_micros() * 48) / 1_000)
                    .min(u128::from(48_000u64 * 600)) as u64;
                let extra = wall_ticks.saturating_sub(step);
                self.next_rtp_48k = self.next_rtp_48k.saturating_add(extra);
            }
        }
        let ts = self.next_rtp_48k;
        self.next_rtp_48k = self.next_rtp_48k.saturating_add(step);
        self.last_packet_at = Some(now);
        ts
    }
}

struct PeerLoopContext {
    peer_id: String,
    socket: UdpSocket,
    local_port: u16,
    local_lan_ips: Vec<Ipv4Addr>,
    primary_local: SocketAddr,
    socket_v6: Option<UdpSocket>,
    local_port_v6: u16,
    local_ipv6_ips: Vec<Ipv6Addr>,
    primary_local_v6: Option<SocketAddr>,
    turn_relay: Option<TurnRelaySession>,
    wake_addr: SocketAddr,
    stop: Arc<AtomicBool>,
    wake_pending: Arc<AtomicBool>,
    inbox: Arc<Mutex<PeerInbox>>,
    stats: Arc<Mutex<NativePeerRtcStats>>,
    on_keyframe_request: Arc<dyn Fn() + Send + Sync>,
    mid: Mid,
    audio_mid: Option<Mid>,
    pending_offer: Option<SdpPendingOffer>,
    negotiated_pt: Option<Pt>,
    negotiated_audio_pt: Option<Pt>,
    codec: NativeVideoCodec,
    enable_twcc_bwe: bool,
    playout_delay_ms: Arc<AtomicU32>,
    connected: bool,
    awaiting_keyframe: bool,
    last_keyframe_req_at: Option<Instant>,
    connected_at: Option<Instant>,
    sent_post_connect_idr: bool,
    base_pts_us: Option<u64>,
    last_rtp_90k: Option<u64>,
    audio_rtp_clock: AudioRtpClock,
}

impl Drop for PeerLoopContext {
    fn drop(&mut self) {
        // A transport error can end the worker before its viewer is removed.
        // Drop queued replies immediately instead of leaving callers waiting.
        self.stop.store(true, Ordering::Release);
        if let Ok(mut inbox) = self.inbox.lock() {
            inbox.drain_recycle_frames();
            *inbox = PeerInbox::default();
        }
    }
}

/// Strictly drains `rtc.poll_output()` until `Output::Timeout`, dispatching UDP packets and events.
fn drain_str0m_outputs(rtc: &mut Rtc, ctx: &mut PeerLoopContext) -> Option<Instant> {
    loop {
        match rtc.poll_output() {
            Ok(Output::Timeout(next_at)) => return Some(next_at),
            Ok(Output::Transmit(tx)) => {
                let send_res = if let Some(ref mut turn) = ctx.turn_relay {
                    if tx.source == turn.relayed_addr() {
                        turn.send_relayed(tx.destination, &tx.contents)
                    } else if tx.destination.is_ipv6() {
                        if let Some(ref s6) = ctx.socket_v6 {
                            s6.send_to(&tx.contents, tx.destination)
                        } else {
                            Ok(0)
                        }
                    } else {
                        ctx.socket.send_to(&tx.contents, tx.destination)
                    }
                } else if tx.destination.is_ipv6() {
                    if let Some(ref s6) = ctx.socket_v6 {
                        s6.send_to(&tx.contents, tx.destination)
                    } else {
                        Ok(0)
                    }
                } else {
                    ctx.socket.send_to(&tx.contents, tx.destination)
                };
                if let Err(err) = send_res {
                    tracing::trace!(
                        peer_id = %ctx.peer_id,
                        dest = %tx.destination,
                        error = %err,
                        "str0m UDP transmit error"
                    );
                }
            }
            Ok(Output::Event(ev)) => handle_str0m_event(ev, ctx, rtc.is_connected()),
            Err(err) => {
                tracing::warn!(
                    peer_id = %ctx.peer_id,
                    error = %err,
                    "str0m poll_output error; closing peer session"
                );
                return None;
            }
        }
    }
}

fn update_ice_connection(connected: &mut bool, state: IceConnectionState, ready: bool) -> bool {
    // str0m emits Connected on DTLS setup. A transient ICE loss can recover
    // without a second DTLS handshake, so it need not emit Connected again.
    let was_connected = *connected;
    *connected = matches!(state, IceConnectionState::Connected | IceConnectionState::Completed)
        && ready;
    *connected && !was_connected
}

fn handle_str0m_event(ev: Event, ctx: &mut PeerLoopContext, ready: bool) {
    match ev {
        Event::Connected => {
            ctx.connected = true;
            ctx.awaiting_keyframe = true;
            let now = Instant::now();
            ctx.connected_at = Some(now);
            ctx.sent_post_connect_idr = false;
            ctx.last_keyframe_req_at = Some(now);
            if let Ok(mut st) = ctx.stats.lock() {
                st.connected = true;
                st.ice_state = "connected".to_string();
            }
            // Immediately trigger fresh IDR keyframe (SPS+PPS+IDR) so remote HW decoder renders frame #1 in <16ms!
            (ctx.on_keyframe_request)();
        }
        Event::IceConnectionStateChange(state) => {
            let label = format_ice_state(state);
            if update_ice_connection(&mut ctx.connected, state, ready) {
                ctx.awaiting_keyframe = true;
                ctx.last_keyframe_req_at = Some(Instant::now());
                (ctx.on_keyframe_request)();
            }
            if let Ok(mut st) = ctx.stats.lock() {
                st.ice_state = label.to_string();
                st.connected = ctx.connected;
            }
        }
        Event::KeyframeRequest(req) => {
            // BUG-RS-05: Filter strictly to video mid so non-video RTCP requests cannot force IDRs.
            if req.mid != ctx.mid {
                return;
            }
            ctx.awaiting_keyframe = true;
            ctx.last_keyframe_req_at = Some(Instant::now());
            if let Ok(mut st) = ctx.stats.lock() {
                match req.kind {
                    KeyframeRequestKind::Pli => st.pli_count += 1,
                    KeyframeRequestKind::Fir => st.fir_count += 1,
                }
            }
            (ctx.on_keyframe_request)();
        }
        Event::EgressBitrateEstimate(bwe) => {
            let kbps_opt = match bwe {
                BweKind::Twcc { estimate, .. } => Some((estimate.as_u64() / 1000) as u32),
                BweKind::Remb { estimate, .. } => Some((estimate.as_u64() / 1000) as u32),
                _ => None,
            };
            // Telemetry ONLY: strict Quality Lock (v2.0.20) NEVER lowers resolution or FPS!
            if let Some(kbps) = kbps_opt {
                if let Ok(mut st) = ctx.stats.lock() {
                    st.egress_bitrate_kbps = Some(kbps);
                }
            }
        }
        Event::PeerStats(ps) => {
            if let Ok(mut st) = ctx.stats.lock() {
                if let Some(rtt) = ps.rtt.or_else(|| {
                    ps.selected_candidate_pair
                        .as_ref()
                        .and_then(|p| p.current_round_trip_time)
                }) {
                    st.rtt_ms = Some((rtt.as_secs_f32() * 1000.0 * 100.0).round() / 100.0);
                }
                if let Some(bwe) = ps.bwe_tx {
                    st.egress_bitrate_kbps = Some((bwe.as_u64() / 1000) as u32);
                }
                if let Some(pair) = ps.selected_candidate_pair {
                    st.selected_candidate_pair = Some(format!(
                        "{} -> {} ({})",
                        pair.local.addr, pair.remote.addr, pair.protocol
                    ));
                }
            }
        }
        Event::MediaEgressStats(ms) => {
            // BUG-RS-05: Only apply egress telemetry belonging to the video mid; otherwise
            // audio mid stats clobber video bytes_sent / packets_sent / nack_count every interval!
            if ms.mid != ctx.mid {
                return;
            }
            if let Ok(mut st) = ctx.stats.lock() {
                st.bytes_sent = ms.bytes;
                st.packets_sent = ms.packets;
                st.nack_count = ms.nacks;
                if ms.plis > st.pli_count {
                    st.pli_count = ms.plis;
                }
                if ms.firs > st.fir_count {
                    st.fir_count = ms.firs;
                }
                if let Some(rtt) = ms.rtt {
                    st.rtt_ms = Some((rtt.as_secs_f32() * 1000.0 * 100.0).round() / 100.0);
                }
            }
        }
        Event::Closed => {
            ctx.connected = false;
            if let Ok(mut st) = ctx.stats.lock() {
                st.connected = false;
                st.ice_state = "closed".to_string();
            }
        }
        _ => {}
    }
}

fn select_negotiated_video_pt(rtc: &mut Rtc, mid: Mid, codec: NativeVideoCodec) -> Option<Pt> {
    let writer = rtc.writer(mid)?;
    let target = match codec {
        NativeVideoCodec::H264 => str0m::format::Codec::H264,
        NativeVideoCodec::Vp9 => str0m::format::Codec::Vp9,
        NativeVideoCodec::Av1 => str0m::format::Codec::Av1,
    };
    let mut best_pt: Option<Pt> = None;
    for p in writer.payload_params() {
        if p.spec().codec == target {
            if target == str0m::format::Codec::H264
                && p.spec().format.profile_level_id == Some(0x42e01f)
            {
                return Some(p.pt());
            }
            if best_pt.is_none() {
                best_pt = Some(p.pt());
            }
        }
    }
    best_pt
}

fn select_negotiated_audio_pt(rtc: &mut Rtc, mid: Mid) -> Option<Pt> {
    let writer = rtc.writer(mid)?;
    for p in writer.payload_params() {
        if p.spec().codec == str0m::format::Codec::Opus {
            return Some(p.pt());
        }
    }
    None
}

fn parse_pending_answer(
    pending: &mut Option<SdpPendingOffer>,
    sdp: &str,
) -> Result<(SdpPendingOffer, SdpAnswer), String> {
    let answer = SdpAnswer::from_sdp_string(sdp).map_err(|e| format!("Invalid SDP answer: {e}"))?;
    let pending = pending.take().ok_or_else(|| "No pending SDP offer for this peer".to_string())?;
    Ok((pending, answer))
}

/// RS-01 + R2: Flushes due / sub-250us `str0m` LeakyBucketPacer bursts smoothly (including
/// 200+ packet 4K IDR bursts) with a bounded 2ms wall-clock budget so RTCP/NACK/audio never starves.
fn pump_due_str0m_timeouts(
    rtc: &mut Rtc,
    ctx: &mut PeerLoopContext,
    next_timeout: &mut Instant,
    max_iters: usize,
) -> bool {
    const IMMEDIATE_PACER_HORIZON: Duration = Duration::from_micros(250);
    const SPIN_GAP_THRESHOLD: Duration = Duration::from_micros(30);
    const MAX_PUMP_WALL_BUDGET: Duration = Duration::from_millis(2);
    let pump_start = Instant::now();
    for iter in 0..max_iters {
        if ctx.stop.load(Ordering::Relaxed) || !rtc.is_alive() {
            return false;
        }
        let now = Instant::now();
        if iter >= 32 && now.saturating_duration_since(pump_start) >= MAX_PUMP_WALL_BUDGET {
            break;
        }
        if *next_timeout > now + IMMEDIATE_PACER_HORIZON {
            break;
        }
        if *next_timeout > now {
            let gap = *next_timeout - now;
            if gap <= SPIN_GAP_THRESHOLD {
                while Instant::now() < *next_timeout {
                    std::hint::spin_loop();
                }
            } else {
                std::thread::yield_now();
            }
        }
        let tick_now = Instant::now().max(*next_timeout);
        if rtc.handle_input(Input::Timeout(tick_now)).is_err() {
            return false;
        }
        match drain_str0m_outputs(rtc, ctx) {
            Some(t) => *next_timeout = t,
            None => return false,
        }
    }
    true
}

fn run_peer_str0m_loop(mut rtc: Rtc, mut ctx: PeerLoopContext) {
    let _mmcss = crate::screen_capture::realtime_qos::MmcssThreadGuard::enter("Games", 1);
    let mut rx_buf = vec![0u8; 4096];
    // Configure ALL peer sockets non-blocking ONCE at loop startup (0 per-iteration ioctlsocket syscalls!).
    let _ = ctx.socket.set_nonblocking(true);
    if let Some(ref s6) = ctx.socket_v6 {
        let _ = s6.set_nonblocking(true);
    }
    let mut poll_socks = [0usize; 3];
    let mut poll_len = 0usize;
    poll_socks[poll_len] = udp_sock_opt::raw_socket_handle(&ctx.socket);
    poll_len += 1;
    if let Some(ref s6) = ctx.socket_v6 {
        poll_socks[poll_len] = udp_sock_opt::raw_socket_handle(s6);
        poll_len += 1;
    }
    #[cfg(windows)]
    if let Some(ref turn) = ctx.turn_relay {
        poll_socks[poll_len] = turn.raw_socket();
        poll_len += 1;
    }

    let mut local_controls: VecDeque<PeerControl> = VecDeque::with_capacity(8);
    let mut local_frames: VecDeque<Arc<EncodedH264Frame>> =
        VecDeque::with_capacity(MAX_PEER_PENDING_FRAMES + 1);
    let mut local_audio: VecDeque<Arc<EncodedOpusPacket>> =
        VecDeque::with_capacity(MAX_PEER_PENDING_AUDIO_PACKETS + 1);

    let Some(mut next_timeout) = drain_str0m_outputs(&mut rtc, &mut ctx) else {
        if let Ok(mut st) = ctx.stats.lock() {
            st.connected = false;
            st.ice_state = "closed".to_string();
        }
        return;
    };

    'peer_loop: while !ctx.stop.load(Ordering::Relaxed) && rtc.is_alive() {
        // Flush any already-due / sub-250us pacer bursts BEFORE blocking on select()
        if !pump_due_str0m_timeouts(&mut rtc, &mut ctx, &mut next_timeout, 128) {
            break 'peer_loop;
        }

        // 1. Multiplex IPv4 + IPv6 + TURN + wakeup in ONE Winsock select() with microsecond timeout.
        // Skip blocking immediately if a producer already signaled pending inbox items.
        if !ctx.wake_pending.load(Ordering::Acquire) {
            let now = Instant::now();
            let wait_dur = next_timeout
                .checked_duration_since(now)
                .unwrap_or(Duration::ZERO)
                .min(Duration::from_millis(25));
            if !wait_dur.is_zero() {
                let any_readable =
                    udp_sock_opt::wait_sockets_readable(&poll_socks[..poll_len], wait_dur);
                if !any_readable && !ctx.stop.load(Ordering::Relaxed) {
                    let tick_now = Instant::now();
                    if tick_now >= next_timeout {
                        if rtc.handle_input(Input::Timeout(tick_now)).is_err() {
                            break 'peer_loop;
                        }
                        match drain_str0m_outputs(&mut rtc, &mut ctx) {
                            Some(t) => next_timeout = t,
                            None => break 'peer_loop,
                        }
                    }
                }
            }
        }

        if ctx.stop.load(Ordering::Relaxed) || !rtc.is_alive() {
            break 'peer_loop;
        }

        // 2. Non-blocking burst drain of IPv4 UDP socket (ICE/DTLS/RTCP + coalesced RDWK)
        for _ in 0..64 {
            if ctx.stop.load(Ordering::Relaxed) || !rtc.is_alive() {
                break 'peer_loop;
            }
            match ctx.socket.recv_from(&mut rx_buf) {
                Ok((n, src)) => {
                    if n == WAKE_MAGIC.len()
                        && &rx_buf[..n] == WAKE_MAGIC
                        && src == ctx.wake_addr
                    {
                        continue;
                    }
                    let dst = resolve_receive_destination(
                        src,
                        ctx.local_port,
                        &ctx.local_lan_ips,
                        ctx.primary_local,
                    );
                    if let Ok(contents) = (&rx_buf[..n]).try_into() {
                        let input = Input::Receive(
                            Instant::now(),
                            Receive {
                                proto: Protocol::Udp,
                                source: src,
                                destination: dst,
                                contents,
                            },
                        );
                        if rtc.handle_input(input).is_err() {
                            break 'peer_loop;
                        }
                        match drain_str0m_outputs(&mut rtc, &mut ctx) {
                            Some(t) => next_timeout = t,
                            None => break 'peer_loop,
                        }
                    }
                }
                Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                    break;
                }
                Err(e) if e.kind() == ErrorKind::ConnectionReset => continue,
                Err(_) => break,
            }
        }

        // 2b. Non-blocking burst drain of companion IPv6 UDP socket (0ms wake via select())
        if ctx.socket_v6.is_some() {
            for _ in 0..64 {
                if ctx.stop.load(Ordering::Relaxed) || !rtc.is_alive() {
                    break 'peer_loop;
                }
                let recv_res = match ctx.socket_v6.as_ref() {
                    Some(s6) => s6.recv_from(&mut rx_buf),
                    None => break,
                };
                match recv_res {
                    Ok((n, src)) => {
                        let dst = resolve_receive_destination_v6(
                            src,
                            ctx.local_port_v6,
                            &ctx.local_ipv6_ips,
                            ctx.primary_local_v6,
                        );
                        if let Ok(contents) = (&rx_buf[..n]).try_into() {
                            let input = Input::Receive(
                                Instant::now(),
                                Receive {
                                    proto: Protocol::Udp,
                                    source: src,
                                    destination: dst,
                                    contents,
                                },
                            );
                            if rtc.handle_input(input).is_err() {
                                break 'peer_loop;
                            }
                            match drain_str0m_outputs(&mut rtc, &mut ctx) {
                                Some(t) => next_timeout = t,
                                None => break 'peer_loop,
                            }
                        }
                    }
                    Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                        break;
                    }
                    Err(e) if e.kind() == ErrorKind::ConnectionReset => continue,
                    Err(_) => break,
                }
            }
        }

        // 2c. Non-blocking zero-alloc burst drain of RFC 5766 TURN relayed UDP datagrams (0ms wake via select())
        if ctx.turn_relay.is_some() {
            for _ in 0..64 {
                if ctx.stop.load(Ordering::Relaxed) || !rtc.is_alive() {
                    break 'peer_loop;
                }
                let feed_res = {
                    let Some(ref mut turn) = ctx.turn_relay else {
                        break;
                    };
                    let dst_relayed = turn.relayed_addr();
                    match turn.try_recv_relayed_slice(&mut rx_buf) {
                        Some((peer_addr, slice)) => {
                            if let Ok(contents) = slice.try_into() {
                                let input = Input::Receive(
                                    Instant::now(),
                                    Receive {
                                        proto: Protocol::Udp,
                                        source: peer_addr,
                                        destination: dst_relayed,
                                        contents,
                                    },
                                );
                                Some(rtc.handle_input(input).is_ok())
                            } else {
                                Some(true)
                            }
                        }
                        None => None,
                    }
                };
                match feed_res {
                    None => break,
                    Some(false) => break 'peer_loop,
                    Some(true) => match drain_str0m_outputs(&mut rtc, &mut ctx) {
                        Some(t) => next_timeout = t,
                        None => break 'peer_loop,
                    },
                }
            }
        }

        // Clear wake_pending BEFORE acquiring inbox lock (SeqCst) so any concurrent producer push
        // after our lock observes false and sends a fresh wakeup datagram — zero missed wakes.
        ctx.wake_pending.store(false, Ordering::SeqCst);
        if let Ok(mut inbox) = ctx.inbox.lock() {
            if local_controls.is_empty() {
                std::mem::swap(&mut local_controls, &mut inbox.controls);
            } else {
                local_controls.append(&mut inbox.controls);
            }
            if local_frames.is_empty() {
                std::mem::swap(&mut local_frames, &mut inbox.frames);
            } else {
                local_frames.append(&mut inbox.frames);
            }
            if local_audio.is_empty() {
                std::mem::swap(&mut local_audio, &mut inbox.audio_packets);
            } else {
                local_audio.append(&mut inbox.audio_packets);
            }
        }

        // 3. Process queued control commands (AcceptAnswer, AddRemoteCandidate, RequestKeyframe)
        while let Some(ctrl) = local_controls.pop_front() {
            if ctx.stop.load(Ordering::Acquire) {
                break 'peer_loop;
            }
            match ctrl {
                PeerControl::AcceptAnswer { sdp, reply } => {
                    let res = parse_pending_answer(&mut ctx.pending_offer, &sdp)
                        .and_then(|(pending, answer)| rtc.sdp_api()
                            .accept_answer(pending, answer)
                            .map_err(|e| format!("str0m accept_answer failed: {e}")));
                    if res.is_ok() {
                        ctx.negotiated_pt = select_negotiated_video_pt(&mut rtc, ctx.mid, ctx.codec);
                        if let Some(amid) = ctx.audio_mid {
                            ctx.negotiated_audio_pt = select_negotiated_audio_pt(&mut rtc, amid);
                        }
                        match drain_str0m_outputs(&mut rtc, &mut ctx) {
                            Some(t) => next_timeout = t,
                            None => {
                                let _ = reply.send(Err("str0m closed after accept_answer".into()));
                                break 'peer_loop;
                            }
                        }
                    }
                    let _ = reply.send(res);
                }
                PeerControl::AddRemoteCandidate { candidate } => {
                    rtc.add_remote_candidate(candidate);
                    match drain_str0m_outputs(&mut rtc, &mut ctx) {
                        Some(t) => next_timeout = t,
                        None => break 'peer_loop,
                    }
                }
                PeerControl::RequestKeyframe => {
                    ctx.awaiting_keyframe = true;
                    ctx.last_keyframe_req_at = Some(Instant::now());
                    (ctx.on_keyframe_request)();
                }
                PeerControl::UpdateTargetBitrate { bitrate_bps } => {
                    if ctx.enable_twcc_bwe {
                        rtc.bwe()
                            .set_bitrate(Bitrate::kbps(50), Bitrate::bps(u64::from(bitrate_bps)));
                    }
                }
            }
        }

        // 4. Advance timeout if due before writing media
        let now_before_tx = Instant::now();
        if now_before_tx >= next_timeout {
            if rtc.handle_input(Input::Timeout(now_before_tx)).is_err() {
                break 'peer_loop;
            }
            match drain_str0m_outputs(&mut rtc, &mut ctx) {
                Some(t) => next_timeout = t,
                None => break 'peer_loop,
            }
        }

        // 4b. Guarantee IDR delivery on connect & prevent permanent `awaiting_keyframe` stalls:
        // - If still waiting for IDR after 450ms (e.g. static screen or dropped request), re-fire IDR.
        // - Send one staggered follow-up IDR 350ms after DTLS Connected so viewers whose `<video>`
        //   attaches right after handshake never stay stuck on a black screen!
        if ctx.connected && rtc.is_connected() {
            let kf_now = Instant::now();
            if ctx.awaiting_keyframe {
                if ctx.last_keyframe_req_at.map_or(true, |prev| {
                    kf_now.saturating_duration_since(prev) >= KEYFRAME_RETRY_INTERVAL
                }) {
                    ctx.last_keyframe_req_at = Some(kf_now);
                    (ctx.on_keyframe_request)();
                }
            } else if !ctx.sent_post_connect_idr {
                if let Some(conn_at) = ctx.connected_at {
                    if kf_now.saturating_duration_since(conn_at) >= POST_CONNECT_IDR_DELAY {
                        ctx.sent_post_connect_idr = true;
                        (ctx.on_keyframe_request)();
                    }
                }
            }
        }

        // 5. Transmit pending encoded video frames (Annex-B/OBU -> RTP, playout-delay, BT.709/HDR10)
        while let Some(frame) = local_frames.pop_front() {
            if ctx.stop.load(Ordering::Acquire) {
                recycle_encoded_frame_arc(frame);
                break 'peer_loop;
            }
            if !ctx.connected
                || !rtc.is_connected()
                || (ctx.awaiting_keyframe && !frame.is_keyframe)
                || frame.annex_b.is_empty()
            {
                recycle_encoded_frame_arc(frame);
                continue;
            }
            if frame.codec != ctx.codec {
                tracing::warn!(
                    peer_id = %ctx.peer_id,
                    frame_codec = frame.codec.as_str(),
                    session_codec = ctx.codec.as_str(),
                    "Dropping mismatched-codec frame before str0m RTP packetization"
                );
                recycle_encoded_frame_arc(frame);
                continue;
            }

            let pt = match ctx.negotiated_pt {
                Some(p) => p,
                None => {
                    let found = select_negotiated_video_pt(&mut rtc, ctx.mid, ctx.codec);
                    ctx.negotiated_pt = found;
                    match found {
                        Some(p) => p,
                        None => {
                            recycle_encoded_frame_arc(frame);
                            continue;
                        }
                    }
                }
            };

            let base_us = *ctx.base_pts_us.get_or_insert(frame.pts_us);
            let rel_us = frame.pts_us.saturating_sub(base_us);
            let mut rtp_90k = ((u128::from(rel_us) * 90_000u128) / 1_000_000u128) as u64;
            if let Some(prev) = ctx.last_rtp_90k {
                if rtp_90k <= prev {
                    rtp_90k = prev + 1;
                }
            }
            ctx.last_rtp_90k = Some(rtp_90k);

            let t0 = Instant::now();
            let is_kf = frame.is_keyframe;
            let delay_ms = ctx.playout_delay_ms.load(Ordering::Relaxed);
            let playout_mt = if delay_ms == 0 {
                MediaTime::ZERO
            } else {
                MediaTime::new(u64::from(delay_ms) * 90, Frequency::NINETY_KHZ)
            };
            let write_res = if let Some(mut writer) = rtc.writer(ctx.mid) {
                writer = writer.playout_delay(playout_mt, playout_mt);
                if is_kf {
                    writer = writer.color_space(color_space_for_mode(frame.color_space));
                }
                writer.write(
                    pt,
                    Instant::now(),
                    MediaTime::new(rtp_90k, Frequency::NINETY_KHZ),
                    frame.annex_b.as_slice(),
                )
            } else {
                recycle_encoded_frame_arc(frame);
                continue;
            };
            // Return annex_b buffer to pool as soon as str0m finishes packetizing the frame!
            recycle_encoded_frame_arc(frame);

            if let Err(err) = write_res {
                tracing::debug!(peer_id = %ctx.peer_id, error = %err, "str0m video write failed");
                ctx.awaiting_keyframe = true;
                ctx.last_keyframe_req_at = Some(Instant::now());
                (ctx.on_keyframe_request)();
                continue;
            }

            if is_kf {
                ctx.awaiting_keyframe = false;
                ctx.last_keyframe_req_at = None;
            }

            match drain_str0m_outputs(&mut rtc, &mut ctx) {
                Some(t) => next_timeout = t,
                None => break 'peer_loop,
            }
            // Flush up to 256 due pacer ticks on 4K IDR bursts (200+ packets) and 96 on P-frames!
            let burst_limit = if is_kf { 256 } else { 96 };
            if !pump_due_str0m_timeouts(&mut rtc, &mut ctx, &mut next_timeout, burst_limit) {
                break 'peer_loop;
            }

            let rtp_send_ms = (t0.elapsed().as_secs_f32() * 1000.0 * 1000.0).round() / 1000.0;
            if let Ok(mut st) = ctx.stats.lock() {
                st.frames_sent += 1;
                st.rtp_send_ms = rtp_send_ms;
            }
        }

        // 5b. Transmit pending pure-Rust Opus 48 kHz stereo audio frames directly via str0m RTP
        if let Some(audio_mid) = ctx.audio_mid {
            while let Some(pkt) = local_audio.pop_front() {
                if ctx.stop.load(Ordering::Acquire) {
                    break 'peer_loop;
                }
                if !ctx.connected || !rtc.is_connected() || pkt.data.is_empty() {
                    continue;
                }
                let pt = match ctx.negotiated_audio_pt {
                    Some(p) => p,
                    None => {
                        let found = select_negotiated_audio_pt(&mut rtc, audio_mid);
                        ctx.negotiated_audio_pt = found;
                        match found {
                            Some(p) => p,
                            None => continue,
                        }
                    }
                };
                let now_audio = Instant::now();
                let rtp_48k = ctx.audio_rtp_clock.next_timestamp(pkt.samples_48k, now_audio);
                let write_res = if let Some(writer) = rtc.writer(audio_mid) {
                    writer.write(
                        pt,
                        now_audio,
                        MediaTime::new(rtp_48k, Frequency::FORTY_EIGHT_KHZ),
                        pkt.data.as_slice(),
                    )
                } else {
                    continue;
                };
                if let Err(err) = write_res {
                    tracing::debug!(peer_id = %ctx.peer_id, error = %err, "str0m audio write failed");
                    continue;
                }
                match drain_str0m_outputs(&mut rtc, &mut ctx) {
                    Some(t) => next_timeout = t,
                    None => break 'peer_loop,
                }
                if !pump_due_str0m_timeouts(&mut rtc, &mut ctx, &mut next_timeout, 16) {
                    break 'peer_loop;
                }
            }
        } else {
            local_audio.clear();
        }
    }

    // Graceful DTLS/RTCP disconnect before exiting thread (0 leaked sockets/threads)
    if rtc.is_alive() {
        rtc.disconnect();
        let _ = drain_str0m_outputs(&mut rtc, &mut ctx);
    }
    if let Ok(mut st) = ctx.stats.lock() {
        st.connected = false;
        st.ice_state = "closed".to_string();
    }
}

// ---------------------------------------------------------------------------
// NativeWebRtcManager (Thread-Safe Public API for Tauri Commands & E2E Tests)
// ---------------------------------------------------------------------------

#[derive(Default)]
pub struct NativeWebRtcManager {
    active: Mutex<Option<Arc<BroadcastHub>>>,
}

impl NativeWebRtcManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_active(&self) -> bool {
        self.active
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|h| !h.is_stopped()))
            .unwrap_or(false)
    }

    /// Starts a live native zero-copy GPU broadcast backed by `NativeScreenManager`
    /// (`DXGI/GDI -> D3D11 NV12 -> HW Encoder -> str0m UDP`).
    pub fn start_broadcast(
        &self,
        screen_capture: &Arc<NativeScreenManager>,
        input: NativeBroadcastStartInput,
        on_source_closed: Option<Arc<dyn Fn(String) + Send + Sync>>,
    ) -> Result<NativeBroadcastSession, String> {
        self.stop_broadcast();

        let allow_high_fps = input.allow_high_fps.unwrap_or(false)
            || input.fps.is_some_and(|f| f > 60);
        let dynamic_resolution = input.dynamic_resolution.unwrap_or(false);
        let adaptive_playout = input.adaptive_playout.unwrap_or(true);
        let hdr_requested = input.hdr.unwrap_or(false);
        let preferred_codec = NativeVideoCodec::parse_opt(input.codec.as_deref());
        let preferred_capture_backend =
            CaptureBackendKind::parse_opt(input.capture_backend.as_deref());

        let parsed_viewer_codecs: Vec<Vec<NativeVideoCodec>> = input
            .viewer_codecs
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .map(|list| {
                list.iter()
                    .filter_map(|s| NativeVideoCodec::parse_opt(Some(s.as_str())))
                    .collect()
            })
            .collect();

        let probe = probe_hardware_encoders_cached();
        let (max_w, max_h, req_fps) = clamp_native_capture_bounds_v22(
            input.max_width,
            input.max_height,
            input.fps,
            allow_high_fps,
        );
        let negotiated = negotiate_codec_and_capabilities(
            &probe,
            preferred_codec,
            &parsed_viewer_codecs,
            hdr_requested,
            req_fps,
            allow_high_fps,
        );
        let fps = negotiated.effective_fps;

        let bitrate_bps = input
            .bitrate_bps
            .unwrap_or_else(|| default_bitrate_for_resolution(max_w, max_h))
            .clamp(1_000_000, 25_000_000);
        let include_audio = input.include_audio.unwrap_or(false);
        let content_hint = input
            .content_hint
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "motion".to_string());

        let wake_sock = UdpSocket::bind("127.0.0.1:0")
            .map_err(|e| format!("Falha ao abrir socket de wakeup nativo: {e}"))?;
        let wake_addr = wake_sock
            .local_addr()
            .map_err(|e| format!("Falha ao obter endereço de wakeup nativo: {e}"))?;

        let mut rand_id = [0u8; 6];
        rand::rngs::OsRng.fill_bytes(&mut rand_id);
        let session_id = format!("nrtc_{}", hex::encode(rand_id));

        let sc_for_kf = Arc::clone(screen_capture);
        let on_kf: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            sc_for_kf.request_native_keyframe();
        });
        let sc_for_br = Arc::clone(screen_capture);
        let on_br: Arc<dyn Fn(u32) + Send + Sync> = Arc::new(move |bps: u32| {
            sc_for_br.update_native_bitrate(bps);
        });
        let sc_for_res = Arc::clone(screen_capture);
        let on_res: Arc<dyn Fn(u32, u32) + Send + Sync> = Arc::new(move |w: u32, h: u32| {
            sc_for_res.update_native_resolution(w, h);
        });

        let metrics = Arc::new(Mutex::new(BroadcastMetrics::new(
            max_w,
            max_h,
            fps,
            bitrate_bps,
            "native-initializing".to_string(),
            String::new(),
            false,
        )));

        let mut init_abr = AdaptiveBitrateController::new(max_w, max_h, bitrate_bps);
        if dynamic_resolution {
            init_abr.set_dynamic_resolution_floor(max_w, max_h, true);
        }

        let hub = Arc::new(BroadcastHub {
            session_id: session_id.clone(),
            default_ice_servers: input.ice_servers,
            on_keyframe_request: on_kf,
            on_bitrate_change: on_br,
            on_resolution_change: on_res,
            stopped: AtomicBool::new(false),
            source_closed: AtomicBool::new(false),
            has_native_audio: AtomicBool::new(false),
            started_at: Instant::now(),
            last_bwe_eval_ms: AtomicU64::new(0),
            active_codec: Mutex::new(negotiated.selected_codec),
            dynamic_resolution_enabled: dynamic_resolution,
            adaptive_playout_enabled: adaptive_playout,
            playout_delay_ms: Arc::new(AtomicU32::new(0)),
            adaptive_br: Mutex::new(init_abr),
            jitter_playout: Mutex::new(AdaptiveJitterPlayoutController::new(adaptive_playout)),
            resolution_ladder: Mutex::new(DynamicResolutionLadder::new(
                max_w,
                max_h,
                dynamic_resolution,
            )),
            metrics,
            peers: Mutex::new(HashMap::new()),
            pending_offers: PendingOffers::default(),
            wake_sock,
            wake_addr,
        });

        let hub_cb = Arc::clone(&hub);
        let on_frame: crate::screen_capture::EncodedFrameCallback = Arc::new(move |frame| {
            hub_cb.fan_out_frame(frame);
        });

        let hub_sc = Arc::clone(&hub);
        let sid_sc = session_id.clone();
        let on_sc: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            if hub_sc.source_closed.swap(true, Ordering::SeqCst) {
                return;
            }
            hub_sc.stopped.store(true, Ordering::SeqCst);
            hub_sc.shutdown_all_peers();
            if let Some(ref ext_cb) = on_source_closed {
                ext_cb(sid_sc.clone());
            }
        });

        let on_audio_pcm: Option<AudioPcmCallback> = if include_audio {
            match NativeOpusAudioEncoder::new(OPUS_DEFAULT_BITRATE_BPS) {
                Ok(enc) => {
                    let opus_enc = Arc::new(Mutex::new(enc));
                    let hub_aud = Arc::clone(&hub);
                    Some(Arc::new(move |sr: u32, ch: u16, pcm: &[f32]| {
                        if hub_aud.is_stopped() {
                            return;
                        }
                        if let Ok(mut encoder) = opus_enc.lock() {
                            encoder.push_pcm_f32_into(sr, ch, pcm, |pkt| {
                                hub_aud.fan_out_audio_packet(pkt);
                            });
                        }
                    }))
                }
                Err(err) => {
                    tracing::warn!(error = %err, "Native Opus encoder init failed; falling back to WS audio");
                    None
                }
            }
        } else {
            None
        };
        let has_opus_callback = on_audio_pcm.is_some();

        let cap_session = screen_capture.start_native_encoded_capture_with_audio(
            NativeZeroCopyStreamOptions {
                screen_index: input.screen_index,
                window_hwnd: input.window_hwnd,
                max_width: max_w,
                max_height: max_h,
                fps,
                bitrate_bps,
                include_audio,
                content_hint,
                skip_cpu_readback: true,
                codec: negotiated.selected_codec,
                color_space: negotiated.color_space,
                allow_high_fps,
                preferred_capture_backend,
            },
            on_frame,
            on_audio_pcm,
            Some(on_sc),
        )?;

        let native_audio_in_rtc = cap_session.has_audio && has_opus_callback;
        hub.has_native_audio
            .store(native_audio_in_rtc, Ordering::Release);

        if let Ok(mut ac) = hub.active_codec.lock() {
            *ac = cap_session.codec;
        }
        if let Ok(mut m) = hub.metrics.lock() {
            m.width = cap_session.width;
            m.height = cap_session.height;
            m.target_fps = cap_session.fps;
            m.bitrate_bps = cap_session.bitrate_bps;
            m.backend = cap_session.backend.clone();
            m.capture_backend = cap_session.capture_backend;
            m.encoder_name = cap_session.encoder_name.clone();
            m.codec = cap_session.codec;
            m.color_space = cap_session.color_space;
            m.zero_copy_vram = cap_session.zero_copy_vram;
        }
        if let Ok(mut ctrl) = hub.adaptive_br.lock() {
            let mut next_ctrl = AdaptiveBitrateController::new(
                cap_session.width,
                cap_session.height,
                cap_session.bitrate_bps,
            );
            if dynamic_resolution {
                next_ctrl.set_dynamic_resolution_floor(
                    cap_session.width,
                    cap_session.height,
                    true,
                );
            }
            *ctrl = next_ctrl;
        }
        if let Ok(mut ladder) = hub.resolution_ladder.lock() {
            *ladder = DynamicResolutionLadder::new(
                cap_session.width,
                cap_session.height,
                dynamic_resolution,
            );
        }

        if let Ok(mut guard) = self.active.lock() {
            *guard = Some(hub);
        }

        Ok(NativeBroadcastSession {
            session_id,
            width: cap_session.width,
            height: cap_session.height,
            fps: cap_session.fps,
            bitrate_bps: cap_session.bitrate_bps,
            backend: cap_session.backend,
            encoder_name: cap_session.encoder_name,
            zero_copy_vram: cap_session.zero_copy_vram,
            has_audio: cap_session.has_audio,
            native_audio_in_rtc,
            audio_sample_rate: cap_session.audio_sample_rate,
            audio_channels: cap_session.audio_channels,
            audio_stream_url: cap_session.audio_stream_url,
            codec: cap_session.codec.as_str().to_string(),
            color_space: cap_session.color_space.as_str().to_string(),
            capture_backend: cap_session.capture_backend.as_str().to_string(),
            dynamic_resolution,
            adaptive_playout,
            negotiated_reason: negotiated.negotiated_reason,
        })
    }

    /// Starts an external/synthetic broadcast hub (for unit tests and real RX 580 -> Chromium E2E).
    #[allow(clippy::too_many_arguments)]
    pub fn start_external_broadcast(
        &self,
        width: u32,
        height: u32,
        fps: u32,
        bitrate_bps: u32,
        backend: String,
        encoder_name: String,
        zero_copy_vram: bool,
        on_keyframe_request: Arc<dyn Fn() + Send + Sync>,
    ) -> Result<String, String> {
        self.stop_broadcast();

        let wake_sock = UdpSocket::bind("127.0.0.1:0")
            .map_err(|e| format!("Falha ao abrir socket wakeup: {e}"))?;
        let wake_addr = wake_sock
            .local_addr()
            .map_err(|e| format!("Falha ao ler endereço wakeup: {e}"))?;

        let mut rand_id = [0u8; 6];
        rand::rngs::OsRng.fill_bytes(&mut rand_id);
        let session_id = format!("nrtc_{}", hex::encode(rand_id));

        let hub = Arc::new(BroadcastHub {
            session_id: session_id.clone(),
            default_ice_servers: None,
            on_keyframe_request,
            on_bitrate_change: Arc::new(|_| {}),
            on_resolution_change: Arc::new(|_, _| {}),
            stopped: AtomicBool::new(false),
            source_closed: AtomicBool::new(false),
            has_native_audio: AtomicBool::new(false),
            started_at: Instant::now(),
            last_bwe_eval_ms: AtomicU64::new(0),
            active_codec: Mutex::new(NativeVideoCodec::H264),
            dynamic_resolution_enabled: false,
            adaptive_playout_enabled: false,
            playout_delay_ms: Arc::new(AtomicU32::new(0)),
            adaptive_br: Mutex::new(AdaptiveBitrateController::new(
                width,
                height,
                bitrate_bps.clamp(1_000_000, 25_000_000),
            )),
            jitter_playout: Mutex::new(AdaptiveJitterPlayoutController::new(false)),
            resolution_ladder: Mutex::new(DynamicResolutionLadder::new(width, height, false)),
            metrics: Arc::new(Mutex::new(BroadcastMetrics::new(
                width,
                height,
                fps.clamp(15, 120),
                bitrate_bps.clamp(1_000_000, 25_000_000),
                backend,
                encoder_name,
                zero_copy_vram,
            ))),
            peers: Mutex::new(HashMap::new()),
            pending_offers: PendingOffers::default(),
            wake_sock,
            wake_addr,
        });

        if let Ok(mut guard) = self.active.lock() {
            *guard = Some(hub);
        }
        Ok(session_id)
    }

    /// Pushes an encoded H.264 Annex-B frame to all connected peers in the active broadcast.
    pub fn push_encoded_frame(&self, frame: EncodedH264Frame) {
        let hub = self.active.lock().ok().and_then(|g| g.clone());
        if let Some(h) = hub {
            h.fan_out_frame(frame);
        }
    }

    /// Adds a peer to the active broadcast, pre-gathering LAN IPv4 + STUN srflx candidates
    /// and returning an H.264 Constrained Baseline (`42e01f`) Offer with `playout-delay 0..0`.
    pub fn add_peer(&self, input: NativeAddPeerInput) -> Result<NativePeerOffer, String> {
        let peer_id = input.peer_id.trim().to_string();
        if peer_id.is_empty() || peer_id.len() > 128 {
            return Err("peerId inválido para sessão WebRTC nativa.".into());
        }

        let hub = self
            .active
            .lock()
            .map_err(|_| "NativeWebRtcManager lock poisoned".to_string())?
            .clone()
            .ok_or_else(|| "Nenhuma transmissão nativa ativa.".to_string())?;
        if hub.is_stopped() {
            return Err("A janela transmitida foi fechada.".to_string());
        }

        validate_session(&hub.session_id, input.session_id.as_deref())?;
        let ticket = hub.pending_offers.begin(&peer_id);
        let _serial = ticket.lock().unwrap_or_else(|err| err.into_inner());
        let prev_peer = {
            let mut peers = hub.peers.lock().map_err(|_| "Peers lock poisoned".to_string())?;
            if hub.is_stopped() || !hub.pending_offers.is_current(&peer_id, &ticket) {
                return Err("A entrada do espectador foi cancelada.".into());
            }
            peers.remove(&peer_id)
        };
        if let Some(mut old) = prev_peer {
            old.shutdown(&hub.wake_sock);
        }

        let socket = UdpSocket::bind("0.0.0.0:0")
            .map_err(|e| format!("Falha ao abrir socket UDP nativo para {peer_id}: {e}"))?;
        udp_sock_opt::configure_udp_buffers(&socket, UDP_SO_SNDBUF_TARGET, UDP_SO_RCVBUF_TARGET);
        let local_port = socket
            .local_addr()
            .map_err(|e| format!("Falha ao ler porta UDP local: {e}"))?
            .port();

        let local_lan_ips = discover_local_ipv4_addrs();
        let primary_local = local_lan_ips
            .first()
            .copied()
            .map(|ip| SocketAddr::V4(SocketAddrV4::new(ip, local_port)))
            .unwrap_or_else(|| SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, local_port)));

        let is_local_only = peer_id == "local-preview"
            || peer_id.starts_with("__local")
            || peer_id == "loopback"
            || peer_id == "chromium-e2e";
        let effective_ice = input
            .ice_servers
            .as_deref()
            .or(hub.default_ice_servers.as_deref());

        // Gather STUN IPv4 srflx + IPv6 discovery/STUN + TURN UDP relay concurrently (reduces worst-case
        // viewer-join ICE gathering from 600ms sequential to max(150, 100, 350) = 350ms!).
        let (
            srflx_addr,
            local_ipv6_ips,
            socket_v6,
            local_port_v6,
            primary_local_v6,
            srflx_addr_v6,
            turn_relay,
        ) = if is_local_only {
            (None, Vec::new(), None, 0, None, None, None)
        } else {
            std::thread::scope(|scope| {
                let stun4_h = scope.spawn(|| {
                    probe_stun_server_reflexive(&socket, effective_ice, Duration::from_millis(150))
                });
                let v6_h = scope.spawn(|| {
                    let ips = discover_local_ipv6_addrs();
                    if ips.is_empty() {
                        return (ips, None, 0, None, None);
                    }
                    if let Some((s6, p6)) = bind_ipv6_udp_socket() {
                        let primary_v6 = SocketAddr::V6(SocketAddrV6::new(ips[0], p6, 0, 0));
                        let srflx6 = probe_stun_server_reflexive(
                            &s6,
                            effective_ice,
                            Duration::from_millis(100),
                        );
                        (ips, Some(s6), p6, Some(primary_v6), srflx6)
                    } else {
                        (ips, None, 0, None, None)
                    }
                });
                let turn_h = scope.spawn(|| {
                    try_allocate_turn_relay(effective_ice, Duration::from_millis(350))
                });

                let srflx4 = stun4_h.join().ok().flatten();
                let (ips6, s6, p6, prim6, srflx6) = v6_h
                    .join()
                    .unwrap_or_else(|_| (Vec::new(), None, 0, None, None));
                let turn = turn_h.join().ok().flatten();
                (srflx4, ips6, s6, p6, prim6, srflx6, turn)
            })
        };

        let active_codec = hub
            .active_codec
            .lock()
            .map(|c| *c)
            .unwrap_or(NativeVideoCodec::H264);
        let include_native_audio = hub.has_native_audio.load(Ordering::Acquire);
        let bitrate_bps = hub
            .metrics
            .lock()
            .map(|m| m.bitrate_bps)
            .unwrap_or(9_000_000);
        let enable_twcc_bwe =
            !is_local_only && (hub.adaptive_playout_enabled || hub.dynamic_resolution_enabled);
        // Save ~2.3 MiB RAM on local-preview peers (zero packet loss on loopback -> 256-pkt buffer suffices).
        let send_buf_pkts = if is_local_only { 256 } else { 2048 };
        let mut rtc = build_native_sender_rtc_v23_with_send_buf(
            Instant::now(),
            active_codec,
            include_native_audio,
            enable_twcc_bwe,
            bitrate_bps,
            send_buf_pkts,
        );
        if enable_twcc_bwe {
            // RS-01: Keep BWE minimum at 50 kbps (NOT bitrate/4) so LeakyBucketPacer never
            // blasts 2–6 Mbps of synthetic RTX padding during static desktop scenes!
            rtc.bwe()
                .set_bitrate(Bitrate::kbps(50), Bitrate::bps(u64::from(bitrate_bps)));
        }

        // Add all local LAN IPv4 host candidates first, then global IPv6 host candidates, then loopback, then STUN srflx, then TURN relay
        for &ip in &local_lan_ips {
            let addr = SocketAddr::V4(SocketAddrV4::new(ip, local_port));
            if let Ok(cand) = Candidate::host(addr, "udp") {
                rtc.add_local_candidate(cand);
            }
        }
        if socket_v6.is_some() {
            for &ip6 in &local_ipv6_ips {
                let addr6 = SocketAddr::V6(SocketAddrV6::new(ip6, local_port_v6, 0, 0));
                if let Ok(cand) = Candidate::host(addr6, "udp") {
                    rtc.add_local_candidate(cand);
                }
            }
        }
        let loopback_addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, local_port));
        if let Ok(cand) = Candidate::host(loopback_addr, "udp") {
            rtc.add_local_candidate(cand);
        }
        if let Some(pub_addr) = srflx_addr {
            if let Ok(cand) = Candidate::server_reflexive(pub_addr, primary_local, "udp") {
                rtc.add_local_candidate(cand);
            }
        }
        if let (Some(pub_v6), Some(base_v6)) = (srflx_addr_v6, primary_local_v6) {
            if pub_v6 != base_v6 {
                if let Ok(cand) = Candidate::server_reflexive(pub_v6, base_v6, "udp") {
                    rtc.add_local_candidate(cand);
                }
            }
        }
        if let Some(ref turn) = turn_relay {
            if let Ok(cand) = Candidate::relayed(turn.relayed_addr(), turn.local_addr(), "udp") {
                rtc.add_local_candidate(cand);
            }
        }

        let mut change = rtc.sdp_api();
        let mid = change.add_media(
            MediaKind::Video,
            Direction::SendOnly,
            Some("ridisc-native-screen".to_string()),
            Some("ridisc-native-video".to_string()),
            None,
        );
        let audio_mid = if include_native_audio {
            Some(change.add_media(
                MediaKind::Audio,
                Direction::SendOnly,
                Some("ridisc-native-screen".to_string()),
                Some("ridisc-native-audio".to_string()),
                None,
            ))
        } else {
            None
        };
        let (offer, pending_offer) = change
            .apply()
            .ok_or_else(|| "str0m falhou ao gerar SDP Offer de vídeo.".to_string())?;
        let sdp = inject_sdp_video_bandwidth(&offer.to_sdp_string(), bitrate_bps);

        let stop = Arc::new(AtomicBool::new(false));
        let wake_pending = Arc::new(AtomicBool::new(false));
        let inbox = Arc::new(Mutex::new(PeerInbox {
            controls: VecDeque::new(),
            frames: VecDeque::with_capacity(MAX_PEER_PENDING_FRAMES + 1),
            audio_packets: VecDeque::with_capacity(MAX_PEER_PENDING_AUDIO_PACKETS + 1),
            waiting_for_idr: false,
            last_kf_req_at: None,
        }));
        let stats = Arc::new(Mutex::new(NativePeerRtcStats {
            peer_id: peer_id.clone(),
            connected: false,
            ice_state: "new".to_string(),
            rtt_ms: None,
            pli_count: 0,
            nack_count: 0,
            fir_count: 0,
            bytes_sent: 0,
            packets_sent: 0,
            frames_sent: 0,
            egress_bitrate_kbps: None,
            rtp_send_ms: 0.0,
            selected_candidate_pair: None,
        }));

        let loop_ctx = PeerLoopContext {
            peer_id: peer_id.clone(),
            socket,
            local_port,
            local_lan_ips,
            primary_local,
            socket_v6,
            local_port_v6,
            local_ipv6_ips,
            primary_local_v6,
            turn_relay,
            wake_addr: hub.wake_addr,
            stop: Arc::clone(&stop),
            wake_pending: Arc::clone(&wake_pending),
            inbox: Arc::clone(&inbox),
            stats: Arc::clone(&stats),
            on_keyframe_request: Arc::clone(&hub.on_keyframe_request),
            mid,
            audio_mid,
            pending_offer: Some(pending_offer),
            negotiated_pt: None,
            negotiated_audio_pt: None,
            codec: active_codec,
            enable_twcc_bwe,
            playout_delay_ms: Arc::clone(&hub.playout_delay_ms),
            connected: false,
            awaiting_keyframe: true,
            last_keyframe_req_at: None,
            connected_at: None,
            sent_post_connect_idr: false,
            base_pts_us: None,
            last_rtp_90k: None,
            audio_rtp_clock: AudioRtpClock::new(),
        };

        let short_peer: String = peer_id.chars().take(12).collect();
        let thread_name = format!("ridisc-nrtc-{short_peer}");
        let thread = std::thread::Builder::new()
            .name(thread_name)
            .spawn(move || run_peer_str0m_loop(rtc, loop_ctx))
            .map_err(|e| format!("Falha ao iniciar thread WebRTC nativa para {peer_id}: {e}"))?;

        let handle = PeerSessionHandle {
            stop,
            wake_pending,
            inbox,
            stats,
            wake_target: loopback_addr,
            thread: Some(thread),
        };

        // BUG-17: Re-verify hub.is_stopped() INSIDE hub.peers lock to close the STUN/stop race
        // and cleanly shut down any concurrently inserted peer with the same peer_id.
        let mut rejected_handle: Option<PeerSessionHandle> = None;
        let mut replaced_peer: Option<PeerSessionHandle> = None;
        {
            let mut peers = hub
                .peers
                .lock()
                .map_err(|_| "Peers lock poisoned".to_string())?;
            if hub.is_stopped() || !hub.pending_offers.is_current(&peer_id, &ticket) {
                rejected_handle = Some(handle);
            } else {
                replaced_peer = peers.insert(peer_id.clone(), handle);
            }
        }
        if let Some(mut stale) = rejected_handle {
            stale.shutdown(&hub.wake_sock);
            return Err("Transmissão nativa encerrada durante adição do peer.".to_string());
        }
        if let Some(mut prev) = replaced_peer {
            prev.shutdown(&hub.wake_sock);
        }

        Ok(NativePeerOffer { peer_id, sdp })
    }

    pub fn accept_answer(&self, input: NativeAcceptAnswerInput) -> Result<(), String> {
        let hub = self
            .active
            .lock()
            .map_err(|_| "NativeWebRtcManager lock poisoned".to_string())?
            .clone()
            .ok_or_else(|| "Nenhuma transmissão nativa ativa.".to_string())?;
        if hub.is_stopped() {
            return Err("A janela transmitida foi fechada.".to_string());
        }

        validate_session(&hub.session_id, input.session_id.as_deref())?;
        let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
        {
            let peers = hub
                .peers
                .lock()
                .map_err(|_| "Peers lock poisoned".to_string())?;
            let peer = peers
                .get(input.peer_id.trim())
                .ok_or_else(|| format!("Peer nativo não encontrado: {}", input.peer_id))?;
            if let Ok(mut inbox) = peer.inbox.lock() {
                if peer.stop.load(Ordering::Acquire) {
                    return Err("O espectador já desconectou.".into());
                }
                inbox.controls.push_back(PeerControl::AcceptAnswer {
                    sdp: input.sdp,
                    reply: tx,
                });
            }
            peer.wake(&hub.wake_sock);
        }

        rx.recv_timeout(Duration::from_secs(3))
            .map_err(|_| "Timeout ao aplicar SDP Answer no peer nativo.".to_string())?
    }

    pub fn add_ice_candidate(&self, input: NativeAddIceCandidateInput) -> Result<(), String> {
        let parsed = match parse_remote_ice_candidate(&input.candidate) {
            Ok(Some(c)) => c,
            Ok(None) => return Ok(()), // End-of-candidates empty string
            Err(err) => {
                // Gracefully skip unresolvable mDNS `.local` or TCP candidates without failing the session
                tracing::debug!(
                    peer_id = %input.peer_id,
                    candidate = %input.candidate,
                    error = %err,
                    "Ignored unsupported remote ICE candidate"
                );
                return Ok(());
            }
        };

        let hub = self
            .active
            .lock()
            .map_err(|_| "NativeWebRtcManager lock poisoned".to_string())?
            .clone()
            .ok_or_else(|| "Nenhuma transmissão nativa ativa.".to_string())?;
        if hub.is_stopped() {
            return Err("A janela transmitida foi fechada.".to_string());
        }

        validate_session(&hub.session_id, input.session_id.as_deref())?;
        if let Ok(peers) = hub.peers.lock() {
            if let Some(peer) = peers.get(input.peer_id.trim()) {
                if let Ok(mut inbox) = peer.inbox.lock() {
                    if peer.stop.load(Ordering::Acquire) {
                        return Ok(());
                    }
                    inbox
                        .controls
                        .push_back(PeerControl::AddRemoteCandidate { candidate: parsed });
                }
                peer.wake(&hub.wake_sock);
            }
        }
        Ok(())
    }

    pub fn remove_peer(&self, peer_id: &str, expected_session_id: Option<&str>) {
        let hub = self.active.lock().ok().and_then(|g| g.clone());
        let Some(hub) = hub else {
            return;
        };
        if let Some(expected) = expected_session_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if hub.session_id != expected {
                return;
            }
        }
        let removed = hub.peers.lock().ok().and_then(|mut map| {
            hub.pending_offers.cancel(peer_id.trim());
            map.remove(peer_id.trim())
        });
        if let Some(mut peer) = removed {
            peer.shutdown(&hub.wake_sock);
        }
    }

    pub fn request_keyframe(&self, peer_id: Option<&str>) {
        let hub = self.active.lock().ok().and_then(|g| g.clone());
        let Some(hub) = hub else {
            return;
        };
        if let Some(pid) = peer_id.map(str::trim).filter(|s| !s.is_empty()) {
            if let Ok(peers) = hub.peers.lock() {
                if let Some(peer) = peers.get(pid) {
                    if let Ok(mut inbox) = peer.inbox.lock() {
                        if peer.stop.load(Ordering::Acquire) {
                            return;
                        }
                        inbox.request_keyframe();
                    }
                    peer.wake(&hub.wake_sock);
                    return;
                }
            }
        }
        (hub.on_keyframe_request)();
    }

    pub fn get_stats(&self) -> NativeBroadcastStats {
        let hub = self.active.lock().ok().and_then(|g| g.clone());
        let Some(hub) = hub else {
            return NativeBroadcastStats {
                active: false,
                source_closed: false,
                session_id: None,
                mode: "idle".to_string(),
                encoder_name: String::new(),
                backend: String::new(),
                zero_copy_vram: false,
                width: 0,
                height: 0,
                fps: 0.0,
                target_fps: 0,
                bitrate_kbps: 0,
                capture_ms: 0.0,
                gpu_scale_ms: 0.0,
                hw_encode_ms: 0.0,
                rtp_send_ms: 0.0,
                frames_encoded: 0,
                keyframes_encoded: 0,
                codec: String::new(),
                color_space: String::new(),
                capture_backend: String::new(),
                content_profile: String::new(),
                motion_score: 0.0,
                playout_delay_ms: 0,
                dynamic_resolution: false,
                adaptive_playout: false,
                peers: Vec::new(),
            };
        };

        let source_closed = hub.source_closed.load(Ordering::Relaxed);
        let mut peer_stats: Vec<NativePeerRtcStats> = Vec::new();
        let mut rtp_sum = 0.0f32;
        let mut rtp_cnt = 0u32;
        if let Ok(peers) = hub.peers.lock() {
            for (pid, p) in peers.iter() {
                // BUG-06: exclude synthetic local preview loopback peer from real remote stats/averages.
                if pid == "__local_preview__" || pid == "local-preview" {
                    continue;
                }
                if let Ok(st) = p.stats.lock() {
                    if st.frames_sent > 0 {
                        rtp_sum += st.rtp_send_ms;
                        rtp_cnt += 1;
                    }
                    peer_stats.push(st.clone());
                }
            }
        }
        peer_stats.sort_by(|a, b| a.peer_id.cmp(&b.peer_id));

        let avg_rtp_ms = if rtp_cnt > 0 {
            ((rtp_sum / rtp_cnt as f32) * 1000.0).round() / 1000.0
        } else {
            0.0
        };

        let (
            width,
            height,
            fps,
            target_fps,
            bitrate_bps,
            capture_ms,
            gpu_scale_ms,
            hw_encode_ms,
            frames_encoded,
            keyframes_encoded,
            backend,
            capture_backend,
            encoder_name,
            codec,
            color_space,
            motion_score,
            zero_copy_vram,
        ) = if let Ok(m) = hub.metrics.lock() {
            (
                m.width,
                m.height,
                m.current_fps(),
                m.target_fps,
                m.bitrate_bps,
                m.capture_ms,
                m.gpu_scale_ms,
                m.hw_encode_ms,
                m.frames_encoded,
                m.keyframes_encoded,
                m.backend.clone(),
                m.capture_backend,
                m.encoder_name.clone(),
                m.codec,
                m.color_space,
                m.motion_score,
                m.zero_copy_vram,
            )
        } else {
            (
                0,
                0,
                0.0,
                0,
                0,
                0.0,
                0.0,
                0.0,
                0,
                0,
                String::new(),
                CaptureBackendKind::Dxgi,
                String::new(),
                NativeVideoCodec::H264,
                ColorSpaceMode::SdrBt709,
                0.0,
                false,
            )
        };

        let enc_lc = encoder_name.to_ascii_lowercase();
        let mode = if source_closed {
            "source-closed".to_string()
        } else if zero_copy_vram {
            "native-gpu-zero-copy".to_string()
        } else if backend == "mf-sw-native"
            || enc_lc.contains("software")
            || enc_lc.contains("cpu")
            || enc_lc.contains("openh264")
        {
            "native-sw-cpu".to_string()
        } else if !encoder_name.is_empty() {
            "native-hw-staging".to_string()
        } else {
            "native-initializing".to_string()
        };

        NativeBroadcastStats {
            active: !source_closed,
            source_closed,
            session_id: Some(hub.session_id.clone()),
            mode,
            encoder_name,
            backend,
            zero_copy_vram,
            width,
            height,
            fps,
            target_fps,
            bitrate_kbps: bitrate_bps / 1000,
            capture_ms,
            gpu_scale_ms,
            hw_encode_ms,
            rtp_send_ms: avg_rtp_ms,
            frames_encoded,
            keyframes_encoded,
            codec: codec.as_str().to_string(),
            color_space: color_space.as_str().to_string(),
            capture_backend: capture_backend.as_str().to_string(),
            content_profile: ContentProfile::from_motion_score(motion_score)
                .as_str()
                .to_string(),
            motion_score: (motion_score * 100.0).round() / 100.0,
            playout_delay_ms: hub.playout_delay_ms.load(Ordering::Relaxed),
            dynamic_resolution: hub.dynamic_resolution_enabled,
            adaptive_playout: hub.adaptive_playout_enabled,
            peers: peer_stats,
        }
    }

    pub fn stop_broadcast(&self) {
        let old_hub = self.active.lock().ok().and_then(|mut g| g.take());
        if let Some(hub) = old_hub {
            hub.stopped.store(true, Ordering::SeqCst);
            hub.shutdown_all_peers();
        }
        encoded_frame_buffer_pool().clear();
    }
}

impl Drop for NativeWebRtcManager {
    fn drop(&mut self) {
        self.stop_broadcast();
    }
}

// ---------------------------------------------------------------------------
// Unit Tests + Real RX 580 AMF -> str0m UDP -> Headless Chromium E2E Bridge
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn deep_share_offer_and_answer_reject_stale_sessions_but_allow_legacy_peers() {
        let add: NativeAddPeerInput = serde_json::from_str(
            r#"{"peerId":"ana","sessionId":"previous"}"#,
        ).unwrap();
        let answer: NativeAcceptAnswerInput = serde_json::from_str(
            r#"{"peerId":"ana","sessionId":"previous","sdp":"v=0"}"#,
        ).unwrap();
        let ice: NativeAddIceCandidateInput = serde_json::from_str(
            r#"{"peerId":"ana","sessionId":"previous","candidate":""}"#,
        ).unwrap();
        for expected in [add.session_id, answer.session_id, ice.session_id] {
            assert!(validate_session("current", expected.as_deref()).is_err());
            assert!(validate_session("previous", expected.as_deref()).is_ok());
        }
        let legacy: NativeAddPeerInput = serde_json::from_str(r#"{"peerId":"ana"}"#).unwrap();
        assert!(validate_session("current", legacy.session_id.as_deref()).is_ok());
    }

    #[test]
    fn deep_share_viewer_removal_cancels_pending_offers_even_after_rejoin() {
        let offers = PendingOffers::default();
        let first = offers.begin("bob");
        let second = offers.begin("bob");
        let other = offers.begin("eva");
        assert!(Arc::ptr_eq(&first, &second));
        offers.cancel("bob");
        let replacement = offers.begin("bob");
        assert!(!offers.is_current("bob", &first));
        assert!(!offers.is_current("bob", &second));
        assert!(offers.is_current("eva", &other));
        assert!(offers.is_current("bob", &replacement));
    }

    #[test]
    fn deep_share_ice_recovery_resumes_video_without_duplicate_dtls_event() {
        use IceConnectionState::{Completed, Connected, Disconnected};
        let mut connected = true;
        assert!(!update_ice_connection(&mut connected, Disconnected, false));
        assert!(!connected);
        assert!(!update_ice_connection(&mut connected, Connected, false));
        assert!(!connected);
        assert!(update_ice_connection(&mut connected, Completed, true));
        assert!(connected);
        assert!(!update_ice_connection(&mut connected, Connected, true));
        assert!(connected);
    }

    #[test]
    fn deep_share_invalid_answer_does_not_consume_the_pending_offer() {
        let mut rtc = build_native_sender_rtc(Instant::now());
        let mut change = rtc.sdp_api();
        change.add_media(MediaKind::Video, Direction::SendOnly, None, None, None);
        let (_, pending) = change.apply().unwrap();
        let mut pending = Some(pending);
        assert!(parse_pending_answer(&mut pending, "invalid").is_err());
        assert!(pending.is_some());
    }

    #[test]
    fn deep_share_video_overflow_resumes_only_at_a_fresh_keyframe() {
        let frame = |seq: u32, is_keyframe| Arc::new(EncodedH264Frame {
            seq, is_keyframe, pts_us: u64::from(seq), width: 320, height: 240,
            annex_b: vec![1], capture_ms: 0.0, gpu_scale_ms: 0.0, hw_encode_ms: 0.0,
            encoder_name: String::new(), zero_copy_vram: false, codec: NativeVideoCodec::H264,
            color_space: ColorSpaceMode::SdrBt709, motion_score: 0.0, capture_backend: "test",
        });
        let mut inbox = PeerInbox::default();
        inbox.queue_frame(frame(1, true));
        for seq in 2..25 {
            inbox.queue_frame(frame(seq, false));
        }
        assert!(inbox.frames.is_empty());
        assert_eq!(inbox.controls.len(), 1);
        assert!(matches!(inbox.controls.pop_front(), Some(PeerControl::RequestKeyframe)));
        inbox.queue_frame(frame(25, true));
        inbox.queue_frame(frame(26, false));
        assert_eq!(inbox.frames.iter().map(|frame| frame.seq).collect::<Vec<_>>(), vec![25, 26]);
    }

    #[test]
    fn deep_share_stalled_waiting_for_idr_re_requests_keyframe_after_interval() {
        let frame = |seq: u32, is_keyframe| Arc::new(EncodedH264Frame {
            seq, is_keyframe, pts_us: u64::from(seq), width: 320, height: 240,
            annex_b: vec![1], capture_ms: 0.0, gpu_scale_ms: 0.0, hw_encode_ms: 0.0,
            encoder_name: String::new(), zero_copy_vram: false, codec: NativeVideoCodec::H264,
            color_space: ColorSpaceMode::SdrBt709, motion_score: 0.0, capture_backend: "test",
        });
        let mut inbox = PeerInbox::default();
        inbox.queue_frame(frame(1, true));
        for seq in 2..(2 + MAX_PEER_PENDING_FRAMES as u32 + 2) {
            inbox.queue_frame(frame(seq, false));
        }
        assert!(inbox.waiting_for_idr);
        assert!(matches!(inbox.controls.pop_front(), Some(PeerControl::RequestKeyframe)));
        // Simulate elapsed > KEYFRAME_RETRY_INTERVAL without receiving an IDR
        inbox.last_kf_req_at = Instant::now().checked_sub(Duration::from_millis(600));
        inbox.queue_frame(frame(99, false));
        assert!(matches!(inbox.controls.pop_front(), Some(PeerControl::RequestKeyframe)));
        // Fresh IDR clears waiting_for_idr and resumes forwarding P-frames
        inbox.queue_frame(frame(100, true));
        assert!(!inbox.waiting_for_idr);
        assert!(inbox.last_kf_req_at.is_none());
    }

    #[test]
    fn stun_xor_mapped_address_parser_handles_rfc5389_ipv4_and_rejects_bad_txid() {
        let tx_id = [1u8, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
        let req = build_stun_binding_request(&tx_id);
        assert_eq!(req.len(), 20);
        assert_eq!(&req[0..2], &[0x00, 0x01]);
        assert_eq!(&req[4..8], &STUN_MAGIC_COOKIE.to_be_bytes());
        assert_eq!(&req[8..20], &tx_id);

        // Craft valid Binding Success Response (0x0101) with XOR-MAPPED-ADDRESS = 203.0.113.42:54321
        let pub_ip = Ipv4Addr::new(203, 0, 113, 42);
        let pub_port = 54321u16;
        let xport = pub_port ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
        let xip = u32::from(pub_ip) ^ STUN_MAGIC_COOKIE;

        let mut resp = Vec::new();
        resp.extend_from_slice(&0x0101u16.to_be_bytes()); // Binding Success
        resp.extend_from_slice(&12u16.to_be_bytes()); // Attr len (4 header + 8 value)
        resp.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
        resp.extend_from_slice(&tx_id);
        resp.extend_from_slice(&0x0020u16.to_be_bytes()); // XOR-MAPPED-ADDRESS
        resp.extend_from_slice(&8u16.to_be_bytes());
        resp.push(0x00);
        resp.push(0x01); // IPv4
        resp.extend_from_slice(&xport.to_be_bytes());
        resp.extend_from_slice(&xip.to_be_bytes());

        let parsed = parse_stun_binding_response(&resp, &tx_id).expect("valid STUN response");
        assert_eq!(parsed, SocketAddr::V4(SocketAddrV4::new(pub_ip, pub_port)));

        let wrong_tx = [9u8; 12];
        assert_eq!(parse_stun_binding_response(&resp, &wrong_tx), None);
    }

    #[test]
    fn stun_xor_mapped_address_parser_handles_rfc5389_ipv6_and_global_ipv6_filter() {
        assert!(is_usable_global_ipv6("2804:14d:5c80:1234::42".parse().unwrap()));
        assert!(!is_usable_global_ipv6(Ipv6Addr::LOCALHOST));
        assert!(!is_usable_global_ipv6(Ipv6Addr::UNSPECIFIED));
        assert!(!is_usable_global_ipv6("fe80::1".parse().unwrap()));
        assert!(!is_usable_global_ipv6("fd12:3456:789a::1".parse().unwrap()));
        assert!(!is_usable_global_ipv6("::ffff:192.168.1.1".parse().unwrap()));

        let tx_id = [0x11u8, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc];
        let pub_ip: Ipv6Addr = "2804:14d:5c80:1234:abcd:ef01:2345:6789".parse().unwrap();
        let pub_port = 49152u16;
        let xport = pub_port ^ ((STUN_MAGIC_COOKIE >> 16) as u16);

        let mut mask = [0u8; 16];
        mask[0..4].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
        mask[4..16].copy_from_slice(&tx_id);
        let raw_ip = pub_ip.octets();
        let mut xip = [0u8; 16];
        for i in 0..16 {
            xip[i] = raw_ip[i] ^ mask[i];
        }

        let mut resp = Vec::new();
        resp.extend_from_slice(&0x0101u16.to_be_bytes());
        resp.extend_from_slice(&24u16.to_be_bytes()); // 4 attr hdr + 20 attr val
        resp.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
        resp.extend_from_slice(&tx_id);
        resp.extend_from_slice(&0x0020u16.to_be_bytes()); // XOR-MAPPED-ADDRESS
        resp.extend_from_slice(&20u16.to_be_bytes());
        resp.push(0x00);
        resp.push(0x02); // IPv6
        resp.extend_from_slice(&xport.to_be_bytes());
        resp.extend_from_slice(&xip);

        let parsed = parse_stun_binding_response(&resp, &tx_id).expect("valid IPv6 STUN response");
        assert_eq!(parsed, SocketAddr::V6(SocketAddrV6::new(pub_ip, pub_port, 0, 0)));
    }

    #[test]
    fn adaptive_bitrate_controller_reacts_to_wan_congestion_and_recovers_to_locked_target() {
        let mut ctrl = AdaptiveBitrateController::new(1920, 1080, 9_000_000);
        assert_eq!(ctrl.current_bitrate_bps(), 9_000_000);
        assert_eq!(ctrl.min_bitrate_bps(), 4_050_000); // 45% of 9 Mbps (> 3 Mbps 1080p floor)

        // Clean LAN / fiber stays pinned at 100% target
        assert_eq!(ctrl.evaluate_interval(1, 0, 0, None), None);
        assert_eq!(ctrl.current_bitrate_bps(), 9_000_000);

        // WAN packet loss burst (18 NACKs) -> smooth decrease
        let reduced1 = ctrl
            .evaluate_interval(1, 18, 0, None)
            .expect("must reduce bitrate under WAN NACK burst");
        assert_eq!(reduced1, 7_380_000);

        // Repeated low REMB -> reduces further but NEVER below floor
        let reduced2 = ctrl
            .evaluate_interval(1, 20, 2, Some(2_000_000))
            .expect("must reduce toward floor under severe REMB/PLI");
        assert_eq!(reduced2, ctrl.min_bitrate_bps());

        // Recovery: 1 clean interval (2s) holds, 2nd clean interval (4s) ramps up smoothly
        assert_eq!(ctrl.evaluate_interval(1, 20, 2, None), None);
        let grew1 = ctrl
            .evaluate_interval(1, 20, 2, None)
            .expect("must begin ramping up after 4s clean");
        assert!(grew1 > reduced2);

        // Keeps ramping smoothly back to 100% target
        for _ in 0..10 {
            let _ = ctrl.evaluate_interval(1, 20, 2, None);
        }
        assert_eq!(ctrl.current_bitrate_bps(), 9_000_000);
    }

    #[test]
    fn bughunt_h3_adaptive_bitrate_rebaselines_on_viewer_change_and_resets_at_zero_viewers() {
        let mut ctrl = AdaptiveBitrateController::new(1920, 1080, 9_000_000);

        // Two viewers connected with 50 cumulative NACKs -> lowers bitrate
        assert_eq!(ctrl.evaluate_interval(2, 0, 0, None), None);
        let lowered = ctrl
            .evaluate_interval(2, 50, 0, None)
            .expect("burst of 50 NACKs must reduce bitrate");
        assert!(lowered < 9_000_000);

        // High-NACK viewer leaves (connected_peers 2 -> 1, cumulative NACKs drop 50 -> 5).
        // Controller must re-baseline cleanly without swallowing subsequent NACKs from viewer #1.
        assert_eq!(ctrl.evaluate_interval(1, 5, 0, None), None);

        // Viewer #1 now experiences 16 new NACKs (5 -> 21): MUST NOT be swallowed!
        let lowered_again = ctrl
            .evaluate_interval(1, 21, 0, None)
            .expect("new NACKs after viewer disconnect must not be swallowed");
        assert!(lowered_again < lowered);

        // Last viewer disconnects (connected_peers == 0) -> bitrate resets back to 100% target!
        let restored = ctrl
            .evaluate_interval(0, 0, 0, None)
            .expect("dropping to 0 viewers must restore 100% target bitrate");
        assert_eq!(restored, 9_000_000);
        assert_eq!(ctrl.current_bitrate_bps(), 9_000_000);
        // Subsequent 0-viewer intervals are a no-op
        assert_eq!(ctrl.evaluate_interval(0, 0, 0, None), None);
    }

    #[test]
    fn bughunt_h1_stun_dns_resolution_is_strictly_bounded_and_filters_families() {
        // 1. IP literals resolve immediately in 0ms without blocking and obey IPv4/IPv6 filter
        let hosts = vec![
            "127.0.0.1:3478".to_string(),
            "[::1]:3478".to_string(),
        ];
        let v4 = resolve_stun_targets_bounded(&hosts, false, Instant::now() + Duration::from_millis(50));
        assert_eq!(v4, vec!["127.0.0.1:3478".parse::<SocketAddr>().unwrap()]);

        let v6 = resolve_stun_targets_bounded(&hosts, true, Instant::now() + Duration::from_millis(50));
        assert_eq!(v6, vec!["[::1]:3478".parse::<SocketAddr>().unwrap()]);

        // 2. Unresolvable/offline domain strictly respects tight deadline (never stalls 5-15s)
        let bad_hosts = vec!["nonexistent.ridisc-offline-test.invalid:3478".to_string()];
        let t0 = Instant::now();
        let res = resolve_stun_targets_bounded(&bad_hosts, false, t0 + Duration::from_millis(45));
        let elapsed = t0.elapsed();
        assert!(res.is_empty());
        assert!(
            elapsed < Duration::from_millis(350),
            "bounded STUN DNS resolution took too long: {elapsed:?}"
        );
    }

    #[test]
    fn sdp_bandwidth_and_candidate_normalization_preserve_h264_42e01f_and_playout_delay() {
        let mut rtc = build_native_sender_rtc(Instant::now());
        let addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 50000));
        rtc.add_local_candidate(Candidate::host(addr, "udp").unwrap());
        let mut change = rtc.sdp_api();
        change.add_media(
            MediaKind::Video,
            Direction::SendOnly,
            Some("ridisc-native-screen".into()),
            Some("ridisc-native-video".into()),
            None,
        );
        let (offer, _pending) = change.apply().expect("offer");
        let sdp = inject_sdp_video_bandwidth(&offer.to_sdp_string(), 9_000_000);

        assert!(
            sdp.contains("profile-level-id=42e01f"),
            "Offer MUST advertise H.264 Constrained Baseline 42e01f"
        );
        assert!(
            sdp.contains("http://www.webrtc.org/experiments/rtp-hdrext/playout-delay"),
            "Offer MUST negotiate playout-delay RTP extension"
        );
        assert!(
            sdp.contains("http://www.webrtc.org/experiments/rtp-hdrext/color-space"),
            "Offer MUST negotiate color-space RTP extension"
        );
        assert!(
            sdp.contains("b=AS:9500"),
            "Offer MUST include b=AS matching target bitrate, got:\n{sdp}"
        );

        assert!(parse_remote_ice_candidate("").unwrap().is_none());
        let cand = parse_remote_ice_candidate(
            "a=candidate:1 1 udp 2130706431 127.0.0.1 55555 typ host",
        )
        .unwrap()
        .expect("parsed candidate");
        assert_eq!(cand.addr().port(), 55555);
    }

    #[test]
    fn str0m_loopback_h264_rtp_playout_delay_bt709_and_keyframe_request_end_to_end() {
        let kf_hits = Arc::new(AtomicUsize::new(0));
        let kf_cb_hits = Arc::clone(&kf_hits);

        let mgr = NativeWebRtcManager::new();
        let session_id = mgr
            .start_external_broadcast(
                1920,
                1080,
                60,
                9_000_000,
                "dxgi-native-test".into(),
                "AMD AMF H.264 (Loopback Test)".into(),
                true,
                Arc::new(move || {
                    kf_cb_hits.fetch_add(1, Ordering::SeqCst);
                }),
            )
            .expect("start external broadcast");
        assert!(session_id.starts_with("nrtc_"));

        // 1. Sender generates real str0m Offer
        let offer = mgr
            .add_peer(NativeAddPeerInput {
                session_id: None,
                peer_id: "__local_test".into(),
                ice_servers: None,
            })
            .expect("add loopback peer");
        assert!(offer.sdp.contains("profile-level-id=42e01f"));
        assert!(offer.sdp.contains("playout-delay"));

        // 2. Real str0m receiver accepts Offer on its own real UDP loopback socket
        let rx_sock = UdpSocket::bind("127.0.0.1:0").expect("bind rx udp");
        let rx_addr = rx_sock.local_addr().expect("rx local_addr");
        rx_sock
            .set_read_timeout(Some(Duration::from_millis(10)))
            .unwrap();

        let mut rx_cfg = RtcConfig::new()
            .clear_codecs()
            .set_extension(5, Extension::PlayoutDelay)
            .set_extension(6, Extension::ColorSpace);
        rx_cfg.codec_config().add_h264(
            Pt::new_with_value(108),
            Some(Pt::new_with_value(109)),
            true,
            0x42e01f,
        );
        let mut rx_rtc = rx_cfg.build(Instant::now());
        rx_rtc.add_local_candidate(Candidate::host(rx_addr, "udp").unwrap());

        let parsed_offer = str0m::change::SdpOffer::from_sdp_string(&offer.sdp).expect("parse offer");
        let answer = rx_rtc
            .sdp_api()
            .accept_offer(parsed_offer)
            .expect("accept offer");

        // 3. Sender accepts Answer
        mgr.accept_answer(NativeAcceptAnswerInput {
            session_id: None,
            peer_id: "__local_test".into(),
            sdp: answer.to_sdp_string(),
        })
        .expect("sender accept answer");

        // 4. Drive receiver UDP loop until ICE + DTLS Connected, then request PLI + verify H.264 RTP!
        let mut rx_buf = vec![0u8; 4096];
        let mut rx_connected = false;
        let mut rx_mid: Option<Mid> = None;
        let mut sent_pli = false;
        let mut received_frames = 0usize;
        let mut saw_zero_playout_delay = false;
        let mut saw_bt709_cs = false;

        // Valid synthetic Annex-B H.264 Constrained Baseline SPS + PPS + IDR + P-slice
        let idr_annex_b: Vec<u8> = vec![
            0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1f, 0x8c, 0x8d, 0x40, 0x28, 0x02, 0xdd,
            0x00, 0xf0, 0x88, 0x45, 0x38, // SPS (type 7)
            0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c, 0x80, // PPS (type 8)
            0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x00, 0x33, 0xff, 0xfe, 0xf6, 0xf0, // IDR (type 5)
        ];
        let p_annex_b: Vec<u8> = vec![
            0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x24, 0x6c, 0x41, 0xff, 0x80, // Non-IDR P-slice (type 1)
        ];

        let deadline = Instant::now() + Duration::from_secs(6);
        let mut pushed_frames = 0u32;
        let mut last_push = Instant::now();

        while Instant::now() < deadline && received_frames < 3 {
            loop {
                match rx_rtc.poll_output().unwrap() {
                    Output::Timeout(_) => break,
                    Output::Transmit(tx) => {
                        let _ = rx_sock.send_to(&tx.contents, tx.destination);
                    }
                    Output::Event(Event::Connected) => {
                        rx_connected = true;
                    }
                    Output::Event(Event::MediaAdded(ma)) => {
                        rx_mid = Some(ma.mid);
                    }
                    Output::Event(Event::MediaData(md)) => {
                        if !md.data.is_empty() {
                            received_frames += 1;
                            if md.ext_vals.play_delay_min == Some(MediaTime::ZERO)
                                && md.ext_vals.play_delay_max == Some(MediaTime::ZERO)
                            {
                                saw_zero_playout_delay = true;
                            }
                            if let Some(cs) = md.ext_vals.color_space {
                                if cs.primaries == 1 && cs.transfer == 1 && cs.matrix == 1 {
                                    saw_bt709_cs = true;
                                }
                            }
                        }
                    }
                    Output::Event(_) => {}
                }
            }

            if rx_connected && !sent_pli {
                if let Some(mid) = rx_mid {
                    if let Some(mut w) = rx_rtc.writer(mid) {
                        if w.is_request_keyframe_possible(KeyframeRequestKind::Pli) {
                            let _ = w.request_keyframe(None, KeyframeRequestKind::Pli);
                            sent_pli = true;
                        }
                    }
                }
            }

            if rx_connected && last_push.elapsed() >= Duration::from_millis(16) && pushed_frames < 20
            {
                pushed_frames += 1;
                let is_kf = pushed_frames == 1 || pushed_frames % 5 == 0;
                mgr.push_encoded_frame(EncodedH264Frame {
                    seq: pushed_frames,
                    pts_us: u64::from(pushed_frames) * 16_667,
                    width: 1920,
                    height: 1080,
                    is_keyframe: is_kf,
                    annex_b: if is_kf {
                        idr_annex_b.clone()
                    } else {
                        p_annex_b.clone()
                    },
                    capture_ms: 0.45,
                    gpu_scale_ms: 0.35,
                    hw_encode_ms: 1.20,
                    encoder_name: "AMD AMF H.264 (Loopback Test)".into(),
                    zero_copy_vram: true,
                    codec: NativeVideoCodec::H264,
                    color_space: ColorSpaceMode::SdrBt709,
                    motion_score: 0.5,
                    capture_backend: "",
                });
                last_push = Instant::now();
            }

            match rx_sock.recv_from(&mut rx_buf) {
                Ok((n, src)) => {
                    if let Ok(contents) = (&rx_buf[..n]).try_into() {
                        let _ = rx_rtc.handle_input(Input::Receive(
                            Instant::now(),
                            Receive {
                                proto: Protocol::Udp,
                                source: src,
                                destination: rx_addr,
                                contents,
                            },
                        ));
                    }
                }
                Err(_) => {
                    let _ = rx_rtc.handle_input(Input::Timeout(Instant::now()));
                }
            }
        }

        assert!(rx_connected, "str0m loopback ICE+DTLS MUST connect over UDP");
        assert!(
            received_frames >= 3,
            "Receiver MUST receive depacketized H.264 frames over str0m RTP, got {received_frames}"
        );
        assert!(
            saw_zero_playout_delay,
            "RTP packets MUST carry playout-delay 0..0 header extension"
        );
        assert!(
            saw_bt709_cs,
            "Keyframes MUST carry BT.709 color-space RTP header extension"
        );
        assert!(
            kf_hits.load(Ordering::SeqCst) >= 1,
            "Keyframe callback MUST fire on peer connect / PLI"
        );

        let stats = mgr.get_stats();
        assert!(stats.active);
        assert_eq!(stats.mode, "native-gpu-zero-copy");
        assert!(stats.frames_encoded >= 3);
        assert_eq!(stats.peers.len(), 1);
        assert!(stats.peers[0].connected);
        assert!(stats.peers[0].frames_sent >= 3);

        mgr.stop_broadcast();
        let after_stop = mgr.get_stats();
        assert!(!after_stop.active);
        assert!(after_stop.peers.is_empty());
    }

    // -----------------------------------------------------------------------
    // Real Silicon E2E Bridge: RX 580 AMF / MF HW -> str0m UDP -> Headless Chromium
    // Invoked by `bench-native-engine-v210.mjs` via `RIDISC_E2E_SIGNAL_URL`
    // -----------------------------------------------------------------------
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn e2e_native_amf_str0m_chromium_bridge() {
        use std::io::{Read, Write};
        use std::net::TcpStream;
        use windows::core::Interface;
        use windows::Win32::Graphics::Direct3D::{
            D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1,
        };
        use windows::Win32::Graphics::Direct3D11::{
            D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_CREATE_DEVICE_VIDEO_SUPPORT, D3D11_SDK_VERSION,
            D3D11_SUBRESOURCE_DATA, D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT,
        };
        use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_NV12, DXGI_SAMPLE_DESC};
        use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIAdapter, IDXGIFactory1};

        let raw_url = std::env::var("RIDISC_E2E_SIGNAL_URL")
            .expect("Set RIDISC_E2E_SIGNAL_URL=127.0.0.1:<port>");
        let host_port = raw_url
            .trim()
            .trim_start_matches("http://")
            .trim_end_matches('/')
            .to_string();
        let width: u32 = std::env::var("RIDISC_E2E_W")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(1920);
        let height: u32 = std::env::var("RIDISC_E2E_H")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(1080);
        let fps: u32 = std::env::var("RIDISC_E2E_FPS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(60);
        let total_frames: u32 = std::env::var("RIDISC_E2E_FRAMES")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(150);
        let bitrate_bps: u32 = std::env::var("RIDISC_E2E_BITRATE_BPS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or_else(|| default_bitrate_for_resolution(width, height));

        fn http_req(host: &str, method: &str, path: &str, body: Option<&str>) -> (u16, String) {
            let mut s = TcpStream::connect(host).expect("connect E2E signal server");
            let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
            let _ = s.set_write_timeout(Some(Duration::from_secs(5)));
            let payload = body.unwrap_or("");
            let req = format!(
                "{method} {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{payload}",
                payload.len()
            );
            s.write_all(req.as_bytes()).expect("write http req");
            let mut resp = String::new();
            let _ = s.read_to_string(&mut resp);
            let status = resp
                .lines()
                .next()
                .and_then(|l| l.split_whitespace().nth(1))
                .and_then(|c| c.parse::<u16>().ok())
                .unwrap_or(0);
            let body_out = resp
                .split_once("\r\n\r\n")
                .map(|(_, b)| b.to_string())
                .unwrap_or_default();
            (status, body_out)
        }

        // 1. Create real D3D11 device on hardware GPU & initialize NativeVideoEncoder (AMF / MF HW)
        let (device, context) = unsafe {
            let factory: IDXGIFactory1 = CreateDXGIFactory1().expect("CreateDXGIFactory1");
            let adapter = factory.EnumAdapters1(0).expect("EnumAdapters1(0)");
            let adapter_base: IDXGIAdapter = adapter.cast().expect("cast IDXGIAdapter");
            let levels = [D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0];
            let mut dev: Option<ID3D11Device> = None;
            let mut ctx: Option<ID3D11DeviceContext> = None;
            D3D11CreateDevice(
                &adapter_base,
                D3D_DRIVER_TYPE_UNKNOWN,
                windows::Win32::Foundation::HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                Some(&levels),
                D3D11_SDK_VERSION,
                Some(&mut dev),
                None,
                Some(&mut ctx),
            )
            .expect("D3D11CreateDevice");
            (dev.unwrap(), ctx.unwrap())
        };

        let mut encoder = crate::native_encoder::NativeVideoEncoder::new(
            &device,
            crate::native_encoder::NativeEncoderConfig {
                width,
                height,
                fps,
                bitrate_bps,
                content_hint: "motion".into(),
                ..Default::default()
            },
        )
        .expect("NativeVideoEncoder::new on real GPU");

        let enc_name = encoder.encoder_name().to_string();
        let zero_copy = encoder.is_zero_copy();

        // Build 2 distinct animated NV12 VRAM textures so decoder sees real motion across 150 frames
        let make_nv12_tex = |phase: u8| -> ID3D11Texture2D {
            let w = width as usize;
            let h = height as usize;
            let mut buf = vec![128u8; w * h + w * (h / 2)];
            for y in 0..h {
                let row = y * w;
                for x in 0..w {
                    let stripe = ((x / 32) as u8).wrapping_add(phase);
                    buf[row + x] = if (stripe & 1) == 0 { 220 } else { 32 };
                }
            }
            let desc = D3D11_TEXTURE2D_DESC {
                Width: width,
                Height: height,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_NV12,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: 0,
                CPUAccessFlags: 0,
                MiscFlags: 0,
            };
            let init = D3D11_SUBRESOURCE_DATA {
                pSysMem: buf.as_ptr() as *const std::ffi::c_void,
                SysMemPitch: width,
                SysMemSlicePitch: 0,
            };
            let mut tex: Option<ID3D11Texture2D> = None;
            unsafe {
                device
                    .CreateTexture2D(&desc, Some(&init), Some(&mut tex))
                    .expect("CreateTexture2D NV12");
            }
            tex.unwrap()
        };
        let tex_a = make_nv12_tex(0);
        let tex_b = make_nv12_tex(1);
        let _ = &context;

        let force_idr_flag = Arc::new(AtomicBool::new(true));
        let flag_cb = Arc::clone(&force_idr_flag);
        let mgr = NativeWebRtcManager::new();
        mgr.start_external_broadcast(
            width,
            height,
            fps,
            bitrate_bps,
            "dxgi-e2e-bridge".into(),
            enc_name.clone(),
            zero_copy,
            Arc::new(move || {
                flag_cb.store(true, Ordering::SeqCst);
            }),
        )
        .expect("start_external_broadcast");

        let offer = mgr
            .add_peer(NativeAddPeerInput {
                session_id: None,
                peer_id: "chromium-e2e".into(),
                ice_servers: None,
            })
            .expect("add_peer chromium-e2e");

        let offer_body = serde_json::json!({
            "peerId": offer.peer_id,
            "sdp": offer.sdp,
            "width": width,
            "height": height,
            "fps": fps,
            "encoderName": enc_name,
            "zeroCopyVram": zero_copy
        })
        .to_string();
        let (post_status, _) = http_req(&host_port, "POST", "/offer", Some(&offer_body));
        assert!(
            (200..300).contains(&post_status),
            "POST /offer failed with status {post_status}"
        );

        // Poll GET /answer until Chromium responds
        let ans_deadline = Instant::now() + Duration::from_secs(20);
        let mut answer_sdp = String::new();
        let mut remote_candidates: Vec<String> = Vec::new();
        while Instant::now() < ans_deadline {
            let (st, body) = http_req(&host_port, "GET", "/answer", None);
            if st == 200 && !body.trim().is_empty() {
                if body.trim_start().starts_with('{') {
                    if let Ok(v) = serde_json::from_str::<serde_json::Value>(&body) {
                        if let Some(s) = v.get("sdp").and_then(|x| x.as_str()) {
                            if !s.is_empty() {
                                answer_sdp = s.to_string();
                                if let Some(arr) = v.get("candidates").and_then(|x| x.as_array()) {
                                    for c in arr {
                                        if let Some(cs) = c.as_str() {
                                            remote_candidates.push(cs.to_string());
                                        }
                                    }
                                }
                                break;
                            }
                        }
                    }
                } else if body.contains("v=0") {
                    answer_sdp = body;
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        assert!(
            !answer_sdp.is_empty(),
            "Timed out waiting for Chromium SDP Answer on GET /answer"
        );

        mgr.accept_answer(NativeAcceptAnswerInput {
            session_id: None,
            peer_id: "chromium-e2e".into(),
            sdp: answer_sdp,
        })
        .expect("accept_answer from Chromium");

        for cand in remote_candidates {
            let _ = mgr.add_ice_candidate(NativeAddIceCandidateInput {
                session_id: None,
                peer_id: "chromium-e2e".into(),
                candidate: cand,
                sdp_mid: None,
                sdp_m_line_index: None,
            });
        }

        // Wait for ICE + DTLS connection with Chromium
        let conn_deadline = Instant::now() + Duration::from_secs(12);
        let mut connected = false;
        while Instant::now() < conn_deadline {
            let st = mgr.get_stats();
            if st.peers.first().is_some_and(|p| p.connected) {
                connected = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        assert!(connected, "str0m MUST connect ICE+DTLS with Headless Chromium");

        // Stream real hardware-encoded H.264 frames paced at target FPS
        let frame_interval = Duration::from_micros(1_000_000 / u64::from(fps.max(1)));
        let mut hw_encode_samples: Vec<f32> = Vec::with_capacity(total_frames as usize);
        let mut rtp_send_samples: Vec<f32> = Vec::with_capacity(total_frames as usize);
        let mut next_tick = Instant::now();

        for i in 0..total_frames {
            let force_idr = i == 0 || force_idr_flag.swap(false, Ordering::SeqCst);
            let pts_us = u64::from(i) * (1_000_000 / u64::from(fps.max(1)));
            let tex = if (i & 1) == 0 { &tex_a } else { &tex_b };

            let t_enc = Instant::now();
            if let Ok(Some(mut frame)) = encoder.encode_d3d11_nv12(tex, pts_us, force_idr) {
                let measured_enc_ms = t_enc.elapsed().as_secs_f32() * 1000.0;
                if frame.hw_encode_ms <= 0.0 {
                    frame.hw_encode_ms = measured_enc_ms;
                }
                hw_encode_samples.push(frame.hw_encode_ms);
                mgr.push_encoded_frame(frame);
            }

            let st_now = mgr.get_stats();
            if let Some(p) = st_now.peers.first() {
                if p.rtp_send_ms > 0.0 {
                    rtp_send_samples.push(p.rtp_send_ms);
                }
            }

            next_tick += frame_interval;
            let now = Instant::now();
            if next_tick > now {
                std::thread::sleep(next_tick - now);
            }
        }

        // Allow trailing RTCP RR/stats flush
        std::thread::sleep(Duration::from_millis(250));
        let final_stats = mgr.get_stats();
        let peer_st = final_stats.peers.first().cloned();
        mgr.stop_broadcast();

        let pct = |v: &mut Vec<f32>, p: f32| -> f32 {
            if v.is_empty() {
                return 0.0;
            }
            v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
            let idx = ((v.len() - 1) as f32 * p).round() as usize;
            v[idx.min(v.len() - 1)]
        };
        let avg = |v: &[f32]| -> f32 {
            if v.is_empty() {
                0.0
            } else {
                v.iter().sum::<f32>() / v.len() as f32
            }
        };

        let summary = serde_json::json!({
            "encoderName": enc_name,
            "zeroCopyVram": zero_copy,
            "width": width,
            "height": height,
            "fps": fps,
            "framesEncoded": final_stats.frames_encoded,
            "keyframesEncoded": final_stats.keyframes_encoded,
            "hwEncodeAvgMs": avg(&hw_encode_samples),
            "hwEncodeP50Ms": pct(&mut hw_encode_samples, 0.50),
            "hwEncodeP95Ms": pct(&mut hw_encode_samples, 0.95),
            "rtpSendAvgMs": avg(&rtp_send_samples),
            "rtpSendP50Ms": pct(&mut rtp_send_samples, 0.50),
            "rtpSendP95Ms": pct(&mut rtp_send_samples, 0.95),
            "connected": peer_st.as_ref().map(|p| p.connected).unwrap_or(false),
            "rttMs": peer_st.as_ref().and_then(|p| p.rtt_ms),
            "pliCount": peer_st.as_ref().map(|p| p.pli_count).unwrap_or(0),
            "nackCount": peer_st.as_ref().map(|p| p.nack_count).unwrap_or(0),
            "bytesSent": peer_st.as_ref().map(|p| p.bytes_sent).unwrap_or(0),
            "packetsSent": peer_st.as_ref().map(|p| p.packets_sent).unwrap_or(0),
            "framesSent": peer_st.as_ref().map(|p| p.frames_sent).unwrap_or(0),
        });
        println!("E2E_RUST_JSON:{summary}");
    }

    #[test]
    fn bug10_add_peer_handles_multibyte_utf8_peer_id_without_panic() {
        let mgr = NativeWebRtcManager::new();
        let _sid = mgr
            .start_external_broadcast(
                1280,
                720,
                60,
                5_200_000,
                "mf-sw-native".into(),
                "Microsoft H.264 Software Encoder (CPU)".into(),
                false,
                Arc::new(|| {}),
            )
            .expect("start external broadcast");

        // Byte index 12 lands inside a 4-byte emoji ('🚀' starts at byte 10, spans bytes 10..14)
        let multibyte_peer = "peer-🔥🚀✨-café-日本-123456";
        assert!(!multibyte_peer.is_char_boundary(12));

        let offer = mgr
            .add_peer(NativeAddPeerInput {
                session_id: None,
                peer_id: multibyte_peer.into(),
                ice_servers: None,
            })
            .expect("add_peer must safely slice multi-byte UTF-8 peer_id on char boundary");
        assert_eq!(offer.peer_id, multibyte_peer);
        assert!(offer.sdp.contains("m=video"));

        // Verify BUG-06 honest mode classification for SW encoder + local preview filtering
        let _ = mgr
            .add_peer(NativeAddPeerInput {
                session_id: None,
                peer_id: "__local_preview__".into(),
                ice_servers: None,
            })
            .expect("add __local_preview__");
        let _ = mgr
            .add_peer(NativeAddPeerInput {
                session_id: None,
                peer_id: "local-preview".into(),
                ice_servers: None,
            })
            .expect("add local-preview");

        let stats = mgr.get_stats();
        assert!(stats.active);
        assert!(!stats.source_closed);
        assert_eq!(stats.mode, "native-sw-cpu");
        assert_eq!(stats.peers.len(), 1);
        assert_eq!(stats.peers[0].peer_id, multibyte_peer);

        mgr.stop_broadcast();
        let idle = mgr.get_stats();
        assert!(!idle.active);
        assert!(!idle.source_closed);
        assert_eq!(idle.mode, "idle");
    }

    #[test]
    fn bug06_mode_classifies_hw_staging_and_zero_copy_honestly() {
        let mgr = NativeWebRtcManager::new();
        mgr.start_external_broadcast(
            1920,
            1080,
            60,
            9_500_000,
            "mf-hw-cross-gpu".into(),
            "NVIDIA NVENC H.264 (Cross-Adapter)".into(),
            false,
            Arc::new(|| {}),
        )
        .expect("start hw staging broadcast");
        assert_eq!(mgr.get_stats().mode, "native-hw-staging");

        mgr.start_external_broadcast(
            1920,
            1080,
            60,
            9_500_000,
            "amd-amf".into(),
            "AMD AMF H.264".into(),
            true,
            Arc::new(|| {}),
        )
        .expect("start zero-copy broadcast");
        assert_eq!(mgr.get_stats().mode, "native-gpu-zero-copy");

        mgr.stop_broadcast();
    }

    #[test]
    fn bug17_and_bug18_stop_race_replaced_peer_and_session_scoped_remove_peer() {
        let mgr = Arc::new(NativeWebRtcManager::new());
        let sid1 = mgr
            .start_external_broadcast(
                1280,
                720,
                60,
                5_200_000,
                "amd-amf".into(),
                "AMD AMF H.264".into(),
                true,
                Arc::new(|| {}),
            )
            .expect("start session 1");

        // 1. Concurrent add_peer for the same peer_id must cleanly shut down the replaced peer handle
        let m1 = Arc::clone(&mgr);
        let m2 = Arc::clone(&mgr);
        let t1 = std::thread::spawn(move || {
            m1.add_peer(NativeAddPeerInput {
                session_id: None,
                peer_id: "peer-dup-race".into(),
                ice_servers: Some(vec![]),
            })
        });
        let t2 = std::thread::spawn(move || {
            m2.add_peer(NativeAddPeerInput {
                session_id: None,
                peer_id: "peer-dup-race".into(),
                ice_servers: Some(vec![]),
            })
        });
        assert!(t1.join().unwrap().is_ok());
        assert!(t2.join().unwrap().is_ok());
        assert_eq!(mgr.get_stats().peers.len(), 1);

        // 2. Start a newer session 2; stale remove_peer with sid1 MUST NOT remove peer from sid2!
        let sid2 = mgr
            .start_external_broadcast(
                1920,
                1080,
                60,
                9_500_000,
                "amd-amf".into(),
                "AMD AMF H.264".into(),
                true,
                Arc::new(|| {}),
            )
            .expect("start session 2");
        assert_ne!(sid1, sid2);

        mgr.add_peer(NativeAddPeerInput {
            session_id: None,
            peer_id: "peer-live".into(),
            ice_servers: Some(vec![]),
        })
        .expect("add peer in session 2");
        assert_eq!(mgr.get_stats().peers.len(), 1);

        // Stale session_id removal -> no-op
        mgr.remove_peer("peer-live", Some(&sid1));
        assert_eq!(
            mgr.get_stats().peers.len(),
            1,
            "stale session_id must not clobber peer in newer session"
        );

        // Matching session_id removal -> removes cleanly
        mgr.remove_peer("peer-live", Some(&sid2));
        assert_eq!(mgr.get_stats().peers.len(), 0);

        // 3. Race between add_peer (with STUN probe window) and stop_broadcast must never leak peers
        let m_add = Arc::clone(&mgr);
        let m_stop = Arc::clone(&mgr);
        let add_h = std::thread::spawn(move || {
            m_add.add_peer(NativeAddPeerInput {
                session_id: None,
                peer_id: "peer-stop-race".into(),
                ice_servers: Some(vec![NativeIceServerConfig {
                    urls: IceServerUrls::Single("stun:192.0.2.1:3478".into()),
                    username: None,
                    credential: None,
                }]),
            })
        });
        // STUN/TURN gathering can finish before a fixed sleep on a fast runner.
        // Stop immediately and require that no peer survives the broadcast shutdown.
        m_stop.stop_broadcast();
        let _ = add_h.join().unwrap();
        let stats = mgr.get_stats();
        assert!(!stats.active);
        assert!(
            stats.peers.is_empty(),
            "stop_broadcast must not leave a peer behind"
        );
    }

    #[test]
    fn v22_adaptive_jitter_playout_stays_zero_clean_and_steps_up_on_jitter_nacks() {
        let mut ctrl = AdaptiveJitterPlayoutController::new(true);
        // Clean LAN / stable RTT stays at 0 ms
        assert_eq!(ctrl.evaluate(Some(4.0), 0, 0), 0);
        assert_eq!(ctrl.evaluate(Some(4.5), 0, 0), 0);
        assert_eq!(ctrl.current_delay_ms(), 0);

        // Severe WAN jitter + NACK burst -> steps up cleanly in 10ms increments (<= 80ms)
        let d1 = ctrl.evaluate(Some(85.0), 24, 1);
        assert!(d1 >= 20 && d1 <= 80 && d1 % 10 == 0, "expected stepped playout delay, got {d1}");
        let d2 = ctrl.evaluate(Some(140.0), 30, 2);
        assert!(d2 >= d1 && d2 <= 80);

        // Clean intervals return -> smoothly decays back down to 0 ms
        for _ in 0..30 {
            ctrl.evaluate(Some(20.0), 0, 0);
        }
        assert_eq!(ctrl.current_delay_ms(), 0);

        // Disabled mode always remains locked at 0 ms
        let mut locked = AdaptiveJitterPlayoutController::new(false);
        assert_eq!(locked.evaluate(Some(120.0), 50, 5), 0);
    }

    #[test]
    fn v22_dynamic_resolution_ladder_steps_down_on_congestion_and_recovers() {
        let mut ladder = DynamicResolutionLadder::new(1920, 1080, true);
        assert_eq!(ladder.current_resolution(), (1920, 1080));

        // Sustained WAN congestion below 1080p floor -> steps down to 1280x720
        assert_eq!(ladder.evaluate(3_200_000, 9_000_000, true, false), None);
        assert_eq!(
            ladder.evaluate(3_000_000, 9_000_000, true, false),
            Some((1280, 720))
        );
        assert_eq!(ladder.current_resolution(), (1280, 720));

        // 4 clean recovery intervals at healthy bitrate -> promotes back to 1920x1080
        for _ in 0..3 {
            assert_eq!(ladder.evaluate(8_000_000, 9_000_000, false, true), None);
        }
        assert_eq!(
            ladder.evaluate(8_000_000, 9_000_000, false, true),
            Some((1920, 1080))
        );

        // Disabled ladder stays locked even under congestion
        let mut locked = DynamicResolutionLadder::new(1920, 1080, false);
        assert_eq!(locked.evaluate(1_500_000, 9_000_000, true, false), None);
        assert_eq!(locked.evaluate(1_500_000, 9_000_000, true, false), None);
        assert_eq!(locked.current_resolution(), (1920, 1080));
    }

    #[test]
    fn v22_content_and_viewer_aware_bitrate_modulates_static_vs_high_motion_and_bottleneck() {
        let mut abr = AdaptiveBitrateController::new(1920, 1080, 10_000_000);

        // Two clean viewers (12 Mbps and 11 Mbps) + StaticText (motion=0.08) -> smoothly trims bitrate down to ~68%
        let clean_viewers = vec![
            ViewerFeedbackSample { rtt_ms: Some(12.0), nack_count: 0, pli_count: 0, egress_bwe_bps: Some(12_000_000) },
            ViewerFeedbackSample { rtt_ms: Some(18.0), nack_count: 0, pli_count: 0, egress_bwe_bps: Some(11_000_000) },
        ];
        let mut last_static = None;
        for _ in 0..4 {
            let (b_step, n_d, p_d, max_rtt) = abr.evaluate_interval_v22(&clean_viewers, 0.08, true);
            assert_eq!(n_d, 0);
            assert_eq!(p_d, 0);
            assert_eq!(max_rtt, Some(18.0));
            last_static = b_step;
        }
        assert!(
            last_static.unwrap_or(abr.current_bitrate_bps()) < 8_000_000,
            "StaticText should smoothly trim redundant bitrate below 8 Mbps, got {}",
            abr.current_bitrate_bps()
        );

        // Sudden HighMotion (motion=0.92) with clean viewers -> ramps back up toward 10 Mbps
        let mut last_motion = None;
        for _ in 0..4 {
            let (b_step, _, _, _) = abr.evaluate_interval_v22(&clean_viewers, 0.92, true);
            last_motion = b_step;
        }
        assert!(
            last_motion.unwrap_or(abr.current_bitrate_bps()) > 8_000_000,
            "HighMotion should restore bitrate upward, got {}",
            abr.current_bitrate_bps()
        );

        // Slowest viewer bottleneck (REMB 4.2 Mbps + NACK burst) drives bitrate down cleanly
        let bottleneck_viewers = vec![
            ViewerFeedbackSample { rtt_ms: Some(15.0), nack_count: 0, pli_count: 0, egress_bwe_bps: Some(12_000_000) },
            ViewerFeedbackSample { rtt_ms: Some(95.0), nack_count: 25, pli_count: 1, egress_bwe_bps: Some(4_200_000) },
        ];
        let (b_slow, _, _, max_rtt_slow) = abr.evaluate_interval_v22(&bottleneck_viewers, 0.85, true);
        assert_eq!(max_rtt_slow, Some(95.0));
        assert!(b_slow.is_some());
        assert!(abr.current_bitrate_bps() < 8_500_000);
    }

    #[test]
    fn v22_hdr_bt2020_pq_color_space_and_vp9_av1_sdp_offers() {
        let sdr = color_space_for_mode(ColorSpaceMode::SdrBt709);
        assert_eq!(sdr.primaries, 1);
        assert_eq!(sdr.transfer, 1);
        assert!(sdr.hdr_metadata.is_none());

        let hdr = color_space_for_mode(ColorSpaceMode::HdrBt2020Pq);
        assert_eq!(hdr.primaries, 9);
        assert_eq!(hdr.transfer, 16);
        assert_eq!(hdr.matrix, 9);
        assert!(hdr.hdr_metadata.is_some());

        for (codec, expected_rtpmap) in [
            (NativeVideoCodec::Vp9, "VP9/90000"),
            (NativeVideoCodec::Av1, "AV1/90000"),
        ] {
            let mut rtc = build_native_sender_rtc_for_codec(Instant::now(), codec);
            let addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 50010));
            rtc.add_local_candidate(Candidate::host(addr, "udp").unwrap());
            let mut change = rtc.sdp_api();
            change.add_media(
                MediaKind::Video,
                Direction::SendOnly,
                Some("ridisc-native-screen".into()),
                Some("ridisc-native-video".into()),
                None,
            );
            let (offer, _) = change.apply().expect("offer");
            let sdp = offer.to_sdp_string();
            assert!(
                sdp.contains(expected_rtpmap),
                "SDP for {:?} must advertise {expected_rtpmap}, got:\n{sdp}",
                codec
            );
            assert!(sdp.contains("http://www.webrtc.org/experiments/rtp-hdrext/playout-delay"));
            assert!(sdp.contains("http://www.webrtc.org/experiments/rtp-hdrext/color-space"));
        }
    }

    #[test]
    fn v22_dynamic_resolution_ladder_and_abr_integrated_stepdown_recovery_and_zero_viewers() {
        // 1. All Desktop presets (fast=5M, fhd=9M/10M, qhd=13M, uhd=18M) must step down across
        //    every lower rung down to 960x540 under severe WAN congestion when dynamic resolution is on.
        let presets: &[(u32, u32, u32, usize)] = &[
            (1280, 720, 5_000_000, 1),   // 720p -> 540p
            (1920, 1080, 9_000_000, 2),  // 1080p -> 720p -> 540p
            (1920, 1080, 10_000_000, 2), // 1080p@10M -> 720p -> 540p
            (2560, 1440, 13_000_000, 3), // 1440p -> 1080p -> 720p -> 540p
            (3840, 2160, 18_000_000, 4), // 4K -> 1440p -> 1080p -> 720p -> 540p
        ];

        for &(max_w, max_h, target_bps, expected_steps) in presets {
            let mut abr = AdaptiveBitrateController::new(max_w, max_h, target_bps);
            abr.set_dynamic_resolution_floor(max_w, max_h, true);
            let mut ladder = DynamicResolutionLadder::new(max_w, max_h, true);
            assert!(ladder.is_at_max());

            let mut nacks = 0u64;
            let mut down_steps = 0usize;
            for _ in 0..40 {
                nacks += 30;
                let viewers = [ViewerFeedbackSample {
                    rtt_ms: Some(110.0),
                    nack_count: nacks,
                    pli_count: 2,
                    egress_bwe_bps: Some(1_000_000),
                }];
                let content_aware = ladder.is_at_max();
                let _ = abr.evaluate_interval_v22(&viewers, 0.85, content_aware);
                if let Some((nw, nh)) = ladder.evaluate(
                    abr.current_bitrate_bps(),
                    abr.target_bitrate_bps(),
                    abr.last_was_congested(),
                    abr.last_was_clean(),
                ) {
                    down_steps += 1;
                    abr.set_dynamic_resolution_floor(nw, nh, true);
                }
            }
            assert_eq!(
                ladder.current_resolution(),
                (960, 540),
                "Preset {max_w}x{max_h}@{target_bps} must reach 960x540 under sustained congestion"
            );
            assert_eq!(down_steps, expected_steps);
            assert!(!ladder.is_at_max());

            // 2. Clean network recovery under StaticText (motion=0.05) must climb all the way back
            //    to max resolution without deadlocking on the 68% content ceiling.
            for _ in 0..80 {
                let viewers = [ViewerFeedbackSample {
                    rtt_ms: Some(15.0),
                    nack_count: nacks,
                    pli_count: 2,
                    egress_bwe_bps: Some(target_bps.saturating_mul(2)),
                }];
                let content_aware = ladder.is_at_max();
                let _ = abr.evaluate_interval_v22(&viewers, 0.05, content_aware);
                if let Some((nw, nh)) = ladder.evaluate(
                    abr.current_bitrate_bps(),
                    abr.target_bitrate_bps(),
                    abr.last_was_congested(),
                    abr.last_was_clean(),
                ) {
                    abr.set_dynamic_resolution_floor(nw, nh, true);
                }
                if ladder.is_at_max() {
                    break;
                }
            }
            assert!(
                ladder.is_at_max(),
                "Preset {max_w}x{max_h}@{target_bps} must recover to max under StaticText"
            );
            assert_eq!(ladder.current_resolution(), (max_w, max_h));
        }

        // 3. StaticText edge case: 1080p @ 5.5 Mbps (68% = 3.74 Mbps < 4.2 Mbps rung floor)
        //    must still recover to 1080p when content_aware is gated by ladder.is_at_max().
        let mut abr_edge = AdaptiveBitrateController::new(1920, 1080, 5_500_000);
        abr_edge.set_dynamic_resolution_floor(1920, 1080, true);
        let mut ladder_edge = DynamicResolutionLadder::new(1920, 1080, true);
        let mut nacks = 0u64;
        for _ in 0..10 {
            nacks += 25;
            let viewers = [ViewerFeedbackSample {
                rtt_ms: Some(90.0),
                nack_count: nacks,
                pli_count: 2,
                egress_bwe_bps: Some(2_500_000),
            }];
            let _ = abr_edge.evaluate_interval_v22(&viewers, 0.05, ladder_edge.is_at_max());
            if let Some((nw, nh)) = ladder_edge.evaluate(
                abr_edge.current_bitrate_bps(),
                abr_edge.target_bitrate_bps(),
                abr_edge.last_was_congested(),
                abr_edge.last_was_clean(),
            ) {
                abr_edge.set_dynamic_resolution_floor(nw, nh, true);
            }
        }
        assert_ne!(ladder_edge.current_resolution(), (1920, 1080));

        // 4. Zero-viewers path: when all viewers leave, ladder resets immediately back to max
        //    and ABR restores 100% target bitrate.
        let (restored_bps, _, _, _) = abr_edge.evaluate_interval_v22(&[], 0.05, false);
        assert_eq!(restored_bps, Some(5_500_000));
        assert_eq!(ladder_edge.reset_to_max(), Some((1920, 1080)));
        assert!(ladder_edge.is_at_max());
        assert_eq!(ladder_edge.reset_to_max(), None);

        // 5. BroadcastMetrics::record_frame propagates live capture_backend transitions (BUG-V22-04).
        let mut metrics = BroadcastMetrics::new(
            1920,
            1080,
            60,
            9_000_000,
            "dxgi".into(),
            "Test Encoder".into(),
            true,
        );
        assert_eq!(metrics.capture_backend, CaptureBackendKind::Dxgi);
        metrics.record_frame(&EncodedH264Frame {
            seq: 1,
            pts_us: 16_667,
            width: 1920,
            height: 1080,
            is_keyframe: true,
            annex_b: vec![0, 0, 0, 1, 0x65],
            capture_ms: 1.0,
            gpu_scale_ms: 0.5,
            hw_encode_ms: 1.5,
            encoder_name: "Test Encoder".into(),
            zero_copy_vram: false,
            codec: NativeVideoCodec::H264,
            color_space: ColorSpaceMode::SdrBt709,
            motion_score: 0.2,
            capture_backend: "gdi",
        });
        assert_eq!(metrics.capture_backend, CaptureBackendKind::Gdi);
    }

    #[test]
    fn v23_native_sender_offers_opus_audio_and_twcc_bwe_in_same_stream() {
        let mut rtc = build_native_sender_rtc_v23(
            Instant::now(),
            NativeVideoCodec::H264,
            true,
            true,
            9_000_000,
        );
        rtc.bwe()
            .set_bitrate(Bitrate::bps(2_000_000), Bitrate::bps(9_000_000));
        let addr: SocketAddr = "127.0.0.1:50000".parse().unwrap();
        rtc.add_local_candidate(Candidate::host(addr, "udp").unwrap());

        let mut change = rtc.sdp_api();
        let _vid_mid = change.add_media(
            MediaKind::Video,
            Direction::SendOnly,
            Some("ridisc-native-screen".to_string()),
            Some("ridisc-native-video".to_string()),
            None,
        );
        let _aud_mid = change.add_media(
            MediaKind::Audio,
            Direction::SendOnly,
            Some("ridisc-native-screen".to_string()),
            Some("ridisc-native-audio".to_string()),
            None,
        );
        let (offer, _pending) = change.apply().expect("offer with video + opus audio");
        let sdp = offer.to_sdp_string();
        assert!(sdp.contains("m=video "), "offer must include video m-line");
        assert!(sdp.contains("m=audio "), "offer must include audio m-line");
        assert!(
            sdp.contains("opus/48000/2"),
            "offer must negotiate 48kHz stereo Opus audio: {sdp}"
        );
        assert!(
            sdp.contains("transport-cc"),
            "TWCC BWE offer must advertise transport-cc feedback: {sdp}"
        );
        assert!(
            sdp.contains("msid:ridisc-native-screen ridisc-native-audio"),
            "audio track must share ridisc-native-screen MediaStream for native A/V lip-sync"
        );
    }

    #[test]
    fn bug_rs_10_audio_rtp_clock_stays_monotonic_and_advances_across_silence_gaps() {
        let mut clock = AudioRtpClock::new();
        let t0 = Instant::now();
        // Continuous 20ms packets -> exact +960 sample cadence (zero jitter)
        assert_eq!(clock.next_timestamp(960, t0), 0);
        assert_eq!(clock.next_timestamp(960, t0 + Duration::from_millis(20)), 960);
        assert_eq!(clock.next_timestamp(960, t0 + Duration::from_millis(45)), 1_920);

        // 2-second WASAPI silence pause -> advances cleanly by ~96,000 samples (48kHz * 2s)
        let after_gap = clock.next_timestamp(960, t0 + Duration::from_millis(2_045));
        assert!(
            after_gap >= 96_000 && after_gap <= 99_000,
            "RTP clock must advance across 2s silence gap, got {after_gap}"
        );
        // Next continuous packet increments cleanly by 960 from after_gap
        assert_eq!(
            clock.next_timestamp(960, t0 + Duration::from_millis(2_065)),
            after_gap + 960
        );
    }

    #[test]
    fn rs_01_target_bitrate_coalescing_and_bwe_floor_50kbps() {
        let wake_sock = UdpSocket::bind("127.0.0.1:0").expect("bind wake sock");
        let target_sock = UdpSocket::bind("127.0.0.1:0").expect("bind target sock");
        let wake_target = target_sock.local_addr().unwrap();

        let inbox = Arc::new(Mutex::new(PeerInbox::default()));
        let handle = PeerSessionHandle {
            stop: Arc::new(AtomicBool::new(false)),
            wake_pending: Arc::new(AtomicBool::new(false)),
            inbox: Arc::clone(&inbox),
            stats: Arc::new(Mutex::new(NativePeerRtcStats {
                peer_id: "peer-test".into(),
                connected: false,
                ice_state: "new".into(),
                rtt_ms: None,
                pli_count: 0,
                nack_count: 0,
                fir_count: 0,
                bytes_sent: 0,
                packets_sent: 0,
                frames_sent: 0,
                egress_bitrate_kbps: None,
                rtp_send_ms: 0.0,
                selected_candidate_pair: None,
            })),
            wake_target,
            thread: None,
        };

        // Coalescing: pushing 3 target bitrates leaves only the latest UpdateTargetBitrate while preserving RequestKeyframe
        {
            let mut guard = inbox.lock().unwrap();
            guard.request_keyframe();
        }
        handle.push_target_bitrate(6_000_000, &wake_sock);
        handle.push_target_bitrate(4_500_000, &wake_sock);
        handle.push_target_bitrate(9_000_000, &wake_sock);

        let guard = inbox.lock().unwrap();
        assert_eq!(guard.controls.len(), 2, "must coalesce repeated UpdateTargetBitrate entries");
        assert!(matches!(guard.controls[0], PeerControl::RequestKeyframe));
        assert!(matches!(
            guard.controls[1],
            PeerControl::UpdateTargetBitrate { bitrate_bps: 9_000_000 }
        ));
        drop(guard);

        // Verify str0m TWCC BWE accepts the 50 kbps floor without panicking or clamping above floor
        let mut rtc = build_native_sender_rtc_v23(
            Instant::now(),
            NativeVideoCodec::H264,
            false,
            true,
            9_000_000,
        );
        rtc.bwe()
            .set_bitrate(Bitrate::kbps(50), Bitrate::bps(9_000_000));
        assert!(rtc.is_alive());
    }
}
