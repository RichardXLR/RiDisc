import { describe, expect, it } from 'vitest';
import {
  MAX_AUDIO_DURATION_SECS,
  MAX_AUDIO_PEAKS,
  MAX_AVATAR_URL_LENGTH,
  MAX_FILE_ID_LENGTH,
  MAX_FILE_MIME_LENGTH,
  MAX_FILE_NAME_LENGTH,
  MAX_FILE_SIZE_BYTES,
  MAX_MESSAGE_AUDIO_LENGTH,
  MAX_MESSAGE_IMAGE_LENGTH,
  MAX_REACTIONS_PER_MESSAGE,
  base64UrlDecode,
  base64UrlEncode,
  bytesToHex,
  canonicalStringify,
  decryptIdentityBackup,
  encryptIdentityBackup,
  generateEd25519KeyPair,
  isValidAudioDataUrl,
  isValidAvatarUrl,
  isValidChatAudioPayload,
  isValidColor,
  isValidImageDataUrl,
  isValidReactionEmoji,
  sanitizeDisplayName,
  validateChatMessage,
  type IdentityBackupPlaintext,
} from '../packages/protocol/src/index.ts';
import { loadVectors, readText } from './helpers.ts';

const V = loadVectors();

function baseMsg(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'msg_sec_1',
    channelId: 'geral',
    communityId: null,
    peerId: V.identity.peerId,
    toPeerId: null,
    name: 'Alice',
    color: '#5865f2',
    avatar: null,
    text: 'olá',
    image: null,
    audio: null,
    file: null,
    replyTo: null,
    ts: 1760000000000,
    reactions: {},
    ...over,
  };
}

describe('paridade de segurança TS/Rust: validação estrita de áudio, imagem, arquivo e reações', () => {
  it('isValidAudioDataUrl aceita apenas MIMEs de áudio suportados com ;base64, válido', () => {
    const validUrls = [
      'data:audio/webm;base64,AAAA',
      'data:audio/webm;codecs=opus;base64,GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibQ==',
      'data:audio/ogg; codecs=opus;base64,T2dnUwAC',
      'data:audio/mp4;codecs="mp4a.40.2";base64,AAAA',
      'data:audio/mpeg;base64,SUQz',
      'data:audio/wav;base64,UklGRg==',
      'data:audio/aac;base64,AAAA',
      'data:audio/x-m4a;base64,AAAA',
      'data:audio/opus;base64,AAAA',
      'data:audio/flac;base64,ZkxhQw==',
      'DATA:AUDIO/WEBM;CODECS=OPUS;BASE64,AAAA',
    ];
    for (const u of validUrls) {
      expect(isValidAudioDataUrl(u), u).toBe(true);
    }

    const invalidUrls = [
      '',
      'data:audio/webm,notbase64',
      'data:audio/webm,<script>alert(1)</script>',
      'data:audio/svg+xml;base64,PHN2Zz4=',
      'data:audio/html;base64,PGh0bWw+',
      'data:text/html;base64,PHNjcmlwdD4=',
      'data:audio/webm;base64,',
      'data:audio/webm;base64,====',
      'data:audio/webm;base64,AAA===',
      'data:audio/webm;base64,AA!@',
      'data:audio/webm;base64,AA=A',
      'data:audio/webm;codecs="<script>";base64,AAAA',
      'data:audio/webm;a=1;b=2;c=3;d=4;e=5;base64,AAAA',
      'javascript:alert(1)',
      'https://evil.example/audio.webm',
      'data:audio/webm;base64,' + 'A'.repeat(MAX_MESSAGE_AUDIO_LENGTH),
    ];
    for (const u of invalidUrls) {
      expect(isValidAudioDataUrl(u), u).toBe(false);
    }
  });

  it('isValidChatAudioPayload valida duration <= 3600 e peaks finitos 0..100', () => {
    const ok = {
      dataUrl: 'data:audio/webm;codecs=opus;base64,AAAA',
      duration: 12.5,
      peaks: [0, 12.5, 50, 100],
    };
    expect(isValidChatAudioPayload(ok)).toBe(true);
    expect(validateChatMessage(baseMsg({ audio: ok }))).toBe(true);

    expect(isValidChatAudioPayload({ ...ok, duration: MAX_AUDIO_DURATION_SECS })).toBe(true);
    expect(isValidChatAudioPayload({ ...ok, duration: MAX_AUDIO_DURATION_SECS + 0.1 })).toBe(false);
    expect(isValidChatAudioPayload({ ...ok, duration: -0.01 })).toBe(false);
    expect(isValidChatAudioPayload({ ...ok, duration: Number.NaN })).toBe(false);
    expect(isValidChatAudioPayload({ ...ok, duration: Number.POSITIVE_INFINITY })).toBe(false);

    expect(isValidChatAudioPayload({ ...ok, peaks: [-0.1] })).toBe(false);
    expect(isValidChatAudioPayload({ ...ok, peaks: [100.1] })).toBe(false);
    expect(isValidChatAudioPayload({ ...ok, peaks: [Number.NaN] })).toBe(false);
    expect(isValidChatAudioPayload({ ...ok, peaks: [Number.POSITIVE_INFINITY] })).toBe(false);
    expect(isValidChatAudioPayload({ ...ok, peaks: ['50' as never] })).toBe(false);
    expect(isValidChatAudioPayload({ ...ok, peaks: new Array(MAX_AUDIO_PEAKS + 1).fill(10) })).toBe(false);
  });

  it('política de imagem unificada: gif aceito em mensagem, bloqueado em avatar; svg sempre bloqueado', () => {
    const gif = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    const png = 'data:image/png;base64,iVBORw0KGgo=';
    const svg = 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=';

    expect(isValidImageDataUrl(gif, MAX_MESSAGE_IMAGE_LENGTH)).toBe(true);
    expect(isValidAvatarUrl(gif)).toBe(false);
    expect(isValidAvatarUrl(png)).toBe(true);
    expect(isValidImageDataUrl(svg, MAX_MESSAGE_IMAGE_LENGTH)).toBe(false);
    expect(isValidAvatarUrl(svg)).toBe(false);
    expect(isValidImageDataUrl('data:image/png;base64,====', MAX_MESSAGE_IMAGE_LENGTH)).toBe(false);
    expect(isValidAvatarUrl('data:image/webp;base64,' + 'A'.repeat(MAX_AVATAR_URL_LENGTH))).toBe(false);
    expect(validateChatMessage(baseMsg({ image: gif }))).toBe(true);
    expect(validateChatMessage(baseMsg({ avatar: gif }))).toBe(false);
  });

  it('validateChatMessage valida file.id, file.name, file.mime, name.trim() e reactions <= 32', () => {
    // Whitespace-only or control chars in name
    expect(validateChatMessage(baseMsg({ name: '   ' }))).toBe(false);
    expect(validateChatMessage(baseMsg({ name: 'Al\u0000ice' }))).toBe(false);
    expect(validateChatMessage(baseMsg({ name: '🚀'.repeat(16) }))).toBe(true);
    expect(validateChatMessage(baseMsg({ name: '🚀'.repeat(17) }))).toBe(false);

    // File bounds
    const goodFile = {
      id: 'f_ok_1',
      name: 'relatorio.pdf',
      mime: 'application/pdf',
      size: 1024,
      ownerPeerId: V.identity.peerId,
    };
    expect(validateChatMessage(baseMsg({ file: goodFile }))).toBe(true);
    expect(validateChatMessage(baseMsg({ file: { ...goodFile, id: '' } }))).toBe(false);
    expect(validateChatMessage(baseMsg({ file: { ...goodFile, id: '   ' } }))).toBe(false);
    expect(validateChatMessage(baseMsg({ file: { ...goodFile, id: 'x'.repeat(MAX_FILE_ID_LENGTH + 1) } }))).toBe(
      false
    );
    expect(validateChatMessage(baseMsg({ file: { ...goodFile, name: '' } }))).toBe(false);
    expect(validateChatMessage(baseMsg({ file: { ...goodFile, name: '   ' } }))).toBe(false);
    expect(
      validateChatMessage(baseMsg({ file: { ...goodFile, name: 'a'.repeat(MAX_FILE_NAME_LENGTH + 1) } }))
    ).toBe(false);
    expect(validateChatMessage(baseMsg({ file: { ...goodFile, name: 'bad\u0000.exe' } }))).toBe(false);
    expect(
      validateChatMessage(baseMsg({ file: { ...goodFile, mime: 'x'.repeat(MAX_FILE_MIME_LENGTH + 1) } }))
    ).toBe(false);
    expect(validateChatMessage(baseMsg({ file: { ...goodFile, size: MAX_FILE_SIZE_BYTES + 1 } }))).toBe(false);

    // CSS injection in color
    expect(isValidColor('#000000;position:fixed;inset:0')).toBe(false);
    expect(validateChatMessage(baseMsg({ color: '#000000;position:fixed' }))).toBe(false);

    // Reactions bounds (<= 32 distinct emojis, valid keys, valid peer lists)
    const reactions32: Record<string, string[]> = {};
    for (let i = 0; i < MAX_REACTIONS_PER_MESSAGE; i++) {
      reactions32[`e${i}`] = [V.identity.peerId];
    }
    expect(validateChatMessage(baseMsg({ reactions: reactions32 }))).toBe(true);

    const reactions33 = { ...reactions32, e32: [V.identity.peerId] };
    expect(validateChatMessage(baseMsg({ reactions: reactions33 }))).toBe(false);

    expect(validateChatMessage(baseMsg({ reactions: { '   ': [V.identity.peerId] } }))).toBe(false);
    expect(validateChatMessage(baseMsg({ reactions: { '🔥\u0000': [V.identity.peerId] } }))).toBe(false);
    expect(validateChatMessage(baseMsg({ reactions: { '🔥': [''] } }))).toBe(false);
    expect(validateChatMessage(baseMsg({ reactions: { '🔥': 'not-array' as never } }))).toBe(false);
    expect(isValidReactionEmoji('🔥')).toBe(true);
    expect(isValidReactionEmoji('🚀'.repeat(9))).toBe(false); // 36 UTF-8 bytes > 32
    expect(sanitizeDisplayName('A\u0085B\u0000C')).toBe('ABC');
  });

  it('decryptIdentityBackup sanitiza profile.color, profile.avatar e profile.name como o Rust', async () => {
    const kp = await generateEd25519KeyPair();
    const dirty: IdentityBackupPlaintext = {
      version: 1,
      secretKeyHex: kp.seedHex,
      publicKeyHex: kp.publicKeyHex,
      peerId: kp.peerId,
      profile: {
        peerId: 'spoofed',
        publicKeyHex: '00'.repeat(32),
        name: 'Ev\u0000il' + 'x'.repeat(30),
        color: 'red;position:fixed;inset:0',
        avatar: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
        updatedAt: -5,
      },
    };
    const enc = await encryptIdentityBackup(dirty, 'segredo-forte-123', 10_000);
    const restored = await decryptIdentityBackup(enc, 'segredo-forte-123');
    expect(restored.profile.peerId).toBe(kp.peerId);
    expect(restored.profile.publicKeyHex).toBe(kp.publicKeyHex);
    expect(restored.profile.color).toBe('#5865f2');
    expect(restored.profile.avatar).toBeNull();
    expect(restored.profile.name.length).toBeLessThanOrEqual(16);
    expect(restored.profile.name).not.toContain('\u0000');
  });
});

describe('estresse & segurança de canonical.ts (base64url buffers grandes, profundidade, hex)', () => {
  it('base64UrlEncode/Decode suporta buffers de 2 MiB sem estouro de pilha', () => {
    for (const size of [0, 1, 2, 3, 4, 5, 31, 32, 33, 65_537, 2 * 1024 * 1024 + 1, 2 * 1024 * 1024 + 2]) {
      const buf = new Uint8Array(size);
      for (let i = 0; i < size; i++) {
        buf[i] = (i * 31 + 17) & 0xff;
      }
      const encoded = base64UrlEncode(buf);
      expect(encoded).not.toMatch(/[+/=]/);
      const decoded = base64UrlDecode(encoded);
      expect(decoded.byteLength).toBe(size);
      // Spot-check start, middle, end + exact match on smaller buffers
      if (size <= 65_537) {
        expect(Buffer.compare(decoded, buf)).toBe(0);
      } else {
        expect(decoded[0]).toBe(buf[0]);
        expect(decoded[size >> 1]).toBe(buf[size >> 1]);
        expect(decoded[size - 1]).toBe(buf[size - 1]);
      }
    }
  });

  it('base64UrlDecode rejeita comprimento inválido, caracteres inválidos e trailing bits não-canônicos', () => {
    expect(() => base64UrlDecode('a')).toThrow();
    expect(() => base64UrlDecode('abcde')).toThrow();
    expect(() => base64UrlDecode('ab+c')).toThrow();
    expect(() => base64UrlDecode('ab/c')).toThrow();
    expect(() => base64UrlDecode('ab==')).toThrow();
    expect(() => base64UrlDecode('AB')).toThrow(); // trailing non-zero bits (rem == 2)
    expect(() => base64UrlDecode('AAB')).toThrow(); // trailing non-zero bits (rem == 3)
  });

  it('bytesToHex produz saída em minúsculas para todos os 256 valores de byte', () => {
    const all = new Uint8Array(256);
    for (let i = 0; i < 256; i++) all[i] = i;
    const hex = bytesToHex(all);
    expect(hex).toHaveLength(512);
    expect(hex.startsWith('00010203')).toBe(true);
    expect(hex.endsWith('fcfdfeff')).toBe(true);
  });

  it('canonicalStringify protege contra profundidade excessiva de aninhamento', () => {
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 150; i++) {
      deep = { next: deep };
    }
    expect(() => canonicalStringify(deep)).toThrow(/depth/i);
  });
});

describe('guardrails Rust/Tauri: higiene criptográfica (zeroize), validação IPC e CSP endurecida', () => {
  it('crates/core aplica zeroize em buffers de seed Ed25519 e chaves AES-256-GCM', () => {
    const cargo = readText('crates', 'core', 'Cargo.toml');
    const identity = readText('crates', 'core', 'src', 'identity.rs');
    const storage = readText('crates', 'core', 'src', 'storage.rs');
    expect(cargo).toContain('zeroize = "1"');
    expect(identity).toContain('Zeroizing::new');
    expect(identity).toContain('.zeroize()');
    expect(storage).toContain('Zeroizing::new');
  });

  it('tauri.conf.json inclui form-action e font-src além das diretivas base', () => {
    const conf = JSON.parse(readText('apps', 'desktop', 'src-tauri', 'tauri.conf.json')) as {
      app: { security: { csp: string } };
    };
    const csp = conf.app.security.csp;
    expect(csp).toContain("form-action 'self'");
    expect(csp).toContain("font-src 'self' data:");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it('src-tauri serializa respawn_p2p_node, valida RTC/Typing/dial_peer e limita backup_json', () => {
    const libRs = readText('apps', 'desktop', 'src-tauri', 'src', 'lib.rs');
    const cmdRs = readText('apps', 'desktop', 'src-tauri', 'src', 'commands.rs');
    expect(libRs).toContain('respawn_lock');
    expect(libRs).toContain('validate_rtc_signal_json(&data)');
    expect(libRs).toContain('sanitize_display_name(&name');
    expect(cmdRs).toContain('MAX_BACKUP_JSON_BYTES');
    expect(cmdRs).toContain('is_valid_multiaddr_str');
    expect(cmdRs).toContain('sanitize_notification_text');
  });
});
