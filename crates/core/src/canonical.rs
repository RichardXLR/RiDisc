// Canonical JSON serialization + libp2p Ed25519 PeerId derivation
// Byte-for-byte identical to packages/protocol/src/canonical.ts

use crate::protocol::{
    InviteSignablePayload, SignablePresencePayload, SignedEventBody, DOMAIN_EVENT_V1,
    DOMAIN_INVITE_V1, DOMAIN_PRESENCE_V1,
};
use crate::CoreError;
use serde::Serialize;
use serde_json::Value;
use std::fmt::Write as _;

const LIBP2P_ED25519_PREFIX: [u8; 6] = [0x00, 0x24, 0x08, 0x01, 0x12, 0x20];

/// Formats a finite `f64` according to ECMA-262 §7.1.12.1 (`Number::toString` radix 10)
/// / RFC 8785 (JCS) §3.2.2.3 so canonical JSON matches JavaScript `JSON.stringify` byte-for-byte.
fn format_ecmascript_f64(f: f64, out: &mut String) {
    debug_assert!(f.is_finite());
    if f == 0.0 {
        // Both +0.0 and -0.0 serialize to "0" in ECMA-262 / JCS
        out.push('0');
        return;
    }
    if f.is_sign_negative() {
        out.push('-');
    }
    let abs = f.abs();
    // Rust's `{:e}` emits shortest-roundtrip decimal significand & exponent (Dragonbox/Grisu3)
    let sci = format!("{:e}", abs);
    let (mantissa, exp_str) = sci
        .split_once('e')
        .expect("scientific notation always contains 'e'");
    let exp: i32 = exp_str.parse().expect("valid exponent");

    let mut digits = String::with_capacity(mantissa.len());
    for ch in mantissa.chars() {
        if ch != '.' {
            digits.push(ch);
        }
    }
    while digits.len() > 1 && digits.ends_with('0') {
        digits.pop();
    }

    let k = digits.len() as i32;
    let n = exp + 1;

    if k <= n && n <= 21 {
        out.push_str(&digits);
        for _ in 0..(n - k) {
            out.push('0');
        }
    } else if 0 < n && n <= 21 {
        let split = n as usize;
        out.push_str(&digits[..split]);
        out.push('.');
        out.push_str(&digits[split..]);
    } else if -6 < n && n <= 0 {
        out.push_str("0.");
        for _ in 0..(-n) {
            out.push('0');
        }
        out.push_str(&digits);
    } else {
        out.push_str(&digits[..1]);
        if k > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        out.push('e');
        let e = n - 1;
        if e >= 0 {
            out.push('+');
            let _ = write!(out, "{e}");
        } else {
            out.push('-');
            let _ = write!(out, "{}", -e);
        }
    }
}

fn write_json_escaped_str(s: &str, out: &mut String) {
    out.push('"');
    let bytes = s.as_bytes();
    let mut start = 0;
    for (i, &b) in bytes.iter().enumerate() {
        let esc = match b {
            b'"' => "\\\"",
            b'\\' => "\\\\",
            0x08 => "\\b",
            0x0c => "\\f",
            b'\n' => "\\n",
            b'\r' => "\\r",
            b'\t' => "\\t",
            0x00..=0x1f => {
                if start < i {
                    out.push_str(&s[start..i]);
                }
                let _ = write!(out, "\\u{:04x}", b);
                start = i + 1;
                continue;
            }
            _ => continue,
        };
        if start < i {
            out.push_str(&s[start..i]);
        }
        out.push_str(esc);
        start = i + 1;
    }
    if start < bytes.len() {
        out.push_str(&s[start..]);
    }
    out.push('"');
}

fn write_canonical_value(val: &Value, out: &mut String) -> Result<(), CoreError> {
    match val {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                let _ = write!(out, "{i}");
            } else if let Some(u) = n.as_u64() {
                let _ = write!(out, "{u}");
            } else if let Some(f) = n.as_f64() {
                if !f.is_finite() {
                    return Err(CoreError::Serialization(
                        "Non-finite number in canonical JSON".into(),
                    ));
                }
                format_ecmascript_f64(f, out);
            } else {
                return Err(CoreError::Serialization(
                    "Unsupported number in canonical JSON".into(),
                ));
            }
        }
        Value::String(s) => {
            write_json_escaped_str(s, out);
        }
        Value::Array(arr) => {
            out.push('[');
            for (idx, item) in arr.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_canonical_value(item, out)?;
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            for (idx, k) in keys.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_json_escaped_str(k, out);
                out.push(':');
                write_canonical_value(&map[*k], out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}

pub fn canonical_stringify_value(val: &Value) -> Result<String, CoreError> {
    let mut out = String::with_capacity(256);
    write_canonical_value(val, &mut out)?;
    Ok(out)
}

pub fn to_canonical_json<T: Serialize>(value: &T) -> Result<String, CoreError> {
    let val = serde_json::to_value(value)?;
    canonical_stringify_value(&val)
}

pub fn to_canonical_bytes<T: Serialize>(value: &T) -> Result<Vec<u8>, CoreError> {
    Ok(to_canonical_json(value)?.into_bytes())
}

pub fn derive_peer_id_from_public_key(public_key: &[u8; 32]) -> String {
    let mut multihash = [0u8; 38];
    multihash[..6].copy_from_slice(&LIBP2P_ED25519_PREFIX);
    multihash[6..38].copy_from_slice(public_key);
    bs58::encode(multihash).into_string()
}

pub fn derive_peer_id_from_public_key_hex(public_key_hex: &str) -> Result<String, CoreError> {
    let raw = hex::decode(public_key_hex.trim())
        .map_err(|_| CoreError::Validation("Invalid publicKeyHex".into()))?;
    if raw.len() != 32 {
        return Err(CoreError::Validation(format!(
            "Ed25519 public key must be 32 bytes, got {}",
            raw.len()
        )));
    }
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&raw);
    Ok(derive_peer_id_from_public_key(&arr))
}

pub fn extract_public_key_hex_from_peer_id(peer_id: &str) -> Option<String> {
    let raw = bs58::decode(peer_id.trim()).into_vec().ok()?;
    if raw.len() != 38 || raw[..6] != LIBP2P_ED25519_PREFIX {
        return None;
    }
    Some(hex::encode(&raw[6..38]))
}

pub fn verify_peer_id_matches_public_key(peer_id: &str, public_key_hex: &str) -> bool {
    match extract_public_key_hex_from_peer_id(peer_id) {
        Some(extracted) => extracted.eq_ignore_ascii_case(public_key_hex.trim()),
        None => false,
    }
}

pub fn build_invite_signing_bytes(payload: &InviteSignablePayload) -> Result<Vec<u8>, CoreError> {
    let json = to_canonical_json(payload)?;
    let mut out = Vec::with_capacity(DOMAIN_INVITE_V1.len() + json.len());
    out.extend_from_slice(DOMAIN_INVITE_V1.as_bytes());
    out.extend_from_slice(json.as_bytes());
    Ok(out)
}

pub fn build_event_signing_bytes<T: Serialize>(
    body: &SignedEventBody<T>,
) -> Result<Vec<u8>, CoreError> {
    let json = to_canonical_json(body)?;
    let mut out = Vec::with_capacity(DOMAIN_EVENT_V1.len() + json.len());
    out.extend_from_slice(DOMAIN_EVENT_V1.as_bytes());
    out.extend_from_slice(json.as_bytes());
    Ok(out)
}

pub fn build_presence_signing_bytes(
    payload: &SignablePresencePayload,
) -> Result<Vec<u8>, CoreError> {
    let json = to_canonical_json(payload)?;
    let mut out = Vec::with_capacity(DOMAIN_PRESENCE_V1.len() + json.len());
    out.extend_from_slice(DOMAIN_PRESENCE_V1.as_bytes());
    out.extend_from_slice(json.as_bytes());
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::{verify_signed_event, IdentityKeypair};
    use crate::protocol::{
        ChatAudioPayload, ChatMessageEventPayload, EventKind, SignedEventBody, PROTOCOL_VERSION,
    };
    use serde_json::json;

    #[test]
    fn bug_r2_01_ecmascript_f64_canonical_formatting_matches_js() {
        let cases: &[(f64, &str)] = &[
            (0.0, "0"),
            (-0.0, "0"),
            (3.0, "3"),
            (-12.0, "-12"),
            (45.0, "45"),
            (100.0, "100"),
            (0.5, "0.5"),
            (-0.5, "-0.5"),
            (12.25, "12.25"),
            (1e-6, "0.000001"),
            (-1e-6, "-0.000001"),
            (1e-7, "1e-7"),
            (-1.25e-7, "-1.25e-7"),
            (1e20, "100000000000000000000"),
            (1e21, "1e+21"),
            (-1.5e21, "-1.5e+21"),
            (1e15, "1000000000000000"),
        ];
        for (input, expected) in cases {
            let val = serde_json::to_value(input).unwrap();
            let got = canonical_stringify_value(&val).unwrap();
            assert_eq!(got, *expected, "mismatch for f64 {input:?}");
        }
    }

    #[test]
    fn bug_r2_01_preserves_exact_i64_and_u64_integers() {
        assert_eq!(
            to_canonical_json(&i64::MAX).unwrap(),
            i64::MAX.to_string()
        );
        assert_eq!(
            to_canonical_json(&i64::MIN).unwrap(),
            i64::MIN.to_string()
        );
        assert_eq!(
            to_canonical_json(&u64::MAX).unwrap(),
            u64::MAX.to_string()
        );
        let obj = json!({
            "b": 3.0_f64,
            "a": 0.0_f64,
            "c": -0.0_f64,
            "ts": 1765149000123_i64,
        });
        assert_eq!(
            canonical_stringify_value(&obj).unwrap(),
            r#"{"a":0,"b":3,"c":0,"ts":1765149000123}"#
        );
    }

    #[test]
    fn bug_r2_01_chat_audio_payload_canonical_json_omits_dot_zero() {
        let audio = ChatAudioPayload {
            data_url: "data:audio/webm;base64,AAAA".to_string(),
            duration: 3.0,
            peaks: vec![0.0, 12.0, 45.5, 100.0],
        };
        assert_eq!(
            to_canonical_json(&audio).unwrap(),
            r#"{"dataUrl":"data:audio/webm;base64,AAAA","duration":3,"peaks":[0,12,45.5,100]}"#
        );

        let kp = IdentityKeypair::generate();
        let payload = ChatMessageEventPayload {
            id: "msg-audio-1".to_string(),
            to_peer_id: None,
            name: "Alice".to_string(),
            color: "#5865f2".to_string(),
            avatar: None,
            text: String::new(),
            image: None,
            audio: Some(audio),
            file: None,
            reply_to: None,
        };
        let signed = kp
            .sign_event(SignedEventBody {
                version: PROTOCOL_VERSION,
                event_id: "msg-audio-1".to_string(),
                kind: EventKind::ChatMessage,
                community_id: Some("pw_room1".to_string()),
                channel_id: Some("geral".to_string()),
                author_peer_id: kp.peer_id().to_string(),
                author_public_key_hex: kp.public_key_hex().to_string(),
                ts: 1765149000123,
                payload,
            })
            .unwrap();
        assert!(verify_signed_event(&signed));
    }
}
