import { describe, expect, it } from 'vitest';
import {
  MAX_AVATAR_URL_LENGTH,
  MAX_FILE_SIZE_BYTES,
  MAX_MESSAGE_AUDIO_LENGTH,
  MAX_MESSAGE_IMAGE_LENGTH,
  MAX_MESSAGE_TEXT_LENGTH,
  MAX_MULTIADDR_LENGTH,
  MAX_NAME_LENGTH,
  MAX_INVITE_ADDRS,
  DEFAULT_RELAY_CONFIG,
  DEFAULT_APP_BEHAVIOR,
  canAssignRole,
  canModerateMember,
  isValidAvatarUrl,
  isValidColor,
  isValidMultiaddr,
  sanitizeChannelName,
  sanitizeDisplayName,
  sanitizeRelayConfig,
  validateChatMessage,
  validateInviteSignablePayload,
  validateLocalProfile,
  validateSignedEvent,
} from '../packages/protocol/src/index.ts';
import { loadVectors } from './helpers.ts';

const V = loadVectors();

function validMessage(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'msg_1',
    channelId: 'geral',
    communityId: null,
    peerId: V.identity.peerId,
    toPeerId: null,
    name: 'Alice',
    color: '#5865f2',
    avatar: null,
    text: 'oi',
    image: null,
    audio: null,
    file: null,
    replyTo: null,
    ts: 1760000000000,
    reactions: {},
    ...over,
  };
}

describe('limites anti-DoS: nome de exibição (16 chars)', () => {
  it('MAX_NAME_LENGTH == 16', () => {
    expect(MAX_NAME_LENGTH).toBe(16);
  });
  it('sanitizeDisplayName trunca em 16, remove controles e usa fallback', () => {
    expect(sanitizeDisplayName('x'.repeat(100))).toHaveLength(16);
    expect(sanitizeDisplayName('A\u0000B\u001fC\u007f')).toBe('ABC');
    expect(sanitizeDisplayName('   ')).toBe('Usuario');
    expect(sanitizeDisplayName(null)).toBe('Usuario');
    expect(sanitizeDisplayName(undefined, 'x'.repeat(50))).toHaveLength(16);
  });
  it('validateLocalProfile rejeita nome > 16 e aceita 16', () => {
    const base = {
      peerId: V.identity.peerId,
      publicKeyHex: V.identity.publicKeyHex,
      name: 'a'.repeat(16),
      color: '#112233',
      avatar: null,
      updatedAt: 1,
    };
    expect(validateLocalProfile(base)).toBe(true);
    expect(validateLocalProfile({ ...base, name: 'a'.repeat(17) })).toBe(false);
    expect(validateLocalProfile({ ...base, name: '   ' })).toBe(false);
    expect(validateLocalProfile({ ...base, publicKeyHex: 'ab'.repeat(32) })).toBe(false); // PeerId != chave
    expect(validateLocalProfile(null)).toBe(false);
  });
  it('sanitizeChannelName normaliza', () => {
    expect(sanitizeChannelName('  Geral Ção!! ')).toBe('geral-cao');
    expect(sanitizeChannelName('***')).toBe('canal');
    expect(sanitizeChannelName('a'.repeat(200)).length).toBeLessThanOrEqual(32);
  });
});

describe('limites anti-DoS: mensagens de chat recebidas da rede', () => {
  it('aceita mensagem válida', () => {
    expect(validateChatMessage(validMessage())).toBe(true);
  });
  it('texto: limite exato 4000 aceito, 4001 rejeitado', () => {
    expect(validateChatMessage(validMessage({ text: 'a'.repeat(MAX_MESSAGE_TEXT_LENGTH) }))).toBe(true);
    expect(validateChatMessage(validMessage({ text: 'a'.repeat(MAX_MESSAGE_TEXT_LENGTH + 1) }))).toBe(false);
  });
  it('nome > 16, cor inválida, id gigante, canal vazio rejeitados', () => {
    expect(validateChatMessage(validMessage({ name: 'n'.repeat(17) }))).toBe(false);
    expect(validateChatMessage(validMessage({ color: 'red' }))).toBe(false);
    expect(validateChatMessage(validMessage({ id: 'i'.repeat(97) }))).toBe(false);
    expect(validateChatMessage(validMessage({ channelId: '' }))).toBe(false);
    expect(validateChatMessage(validMessage({ channelId: 'c'.repeat(65) }))).toBe(false);
  });
  it('imagem: prefixo data:image/ e limite de tamanho', () => {
    const okImg = 'data:image/png;base64,' + 'A'.repeat(100);
    expect(validateChatMessage(validMessage({ image: okImg }))).toBe(true);
    expect(validateChatMessage(validMessage({ image: 'http://evil/x.png' }))).toBe(false);
    expect(
      validateChatMessage(validMessage({ image: 'data:image/png;base64,' + 'A'.repeat(MAX_MESSAGE_IMAGE_LENGTH) }))
    ).toBe(false);
  });
  it('áudio: prefixo, tamanho, duração e picos limitados', () => {
    const audio = (over: Record<string, unknown> = {}) => ({
      dataUrl: 'data:audio/webm;base64,AAAA',
      duration: 3.2,
      peaks: [0.1, 0.2],
      ...over,
    });
    expect(validateChatMessage(validMessage({ audio: audio() }))).toBe(true);
    expect(validateChatMessage(validMessage({ audio: audio({ dataUrl: 'data:text/html,xx' }) }))).toBe(false);
    expect(
      validateChatMessage(validMessage({ audio: audio({ dataUrl: 'data:audio/webm;base64,' + 'A'.repeat(MAX_MESSAGE_AUDIO_LENGTH) }) }))
    ).toBe(false);
    expect(validateChatMessage(validMessage({ audio: audio({ duration: -1 }) }))).toBe(false);
    expect(validateChatMessage(validMessage({ audio: audio({ duration: Number.NaN }) }))).toBe(false);
    expect(validateChatMessage(validMessage({ audio: audio({ peaks: new Array(257).fill(0) }) }))).toBe(false);
  });
  it('arquivo: tamanho máximo 4 GiB', () => {
    const file = (size: number) => ({ id: 'f1', name: 'a.bin', mime: 'application/octet-stream', size });
    expect(validateChatMessage(validMessage({ file: file(MAX_FILE_SIZE_BYTES) }))).toBe(true);
    expect(validateChatMessage(validMessage({ file: file(MAX_FILE_SIZE_BYTES + 1) }))).toBe(false);
    expect(validateChatMessage(validMessage({ file: file(-1) }))).toBe(false);
  });
  it('tipos errados / null / array rejeitados', () => {
    expect(validateChatMessage(null)).toBe(false);
    expect(validateChatMessage('x')).toBe(false);
    expect(validateChatMessage(validMessage({ ts: 0 }))).toBe(false);
    expect(validateChatMessage(validMessage({ reactions: [] }))).toBe(false);
  });
  it('avatar data URL: formatos permitidos e limite', () => {
    expect(isValidAvatarUrl('data:image/webp;base64,AAAA')).toBe(true);
    expect(isValidAvatarUrl('data:image/svg+xml;base64,AAAA')).toBe(false); // SVG bloqueado (XSS)
    expect(isValidAvatarUrl('javascript:alert(1)')).toBe(false);
    expect(isValidAvatarUrl('data:image/png;base64,' + 'A'.repeat(MAX_AVATAR_URL_LENGTH))).toBe(false);
    expect(isValidColor('#ABCDEF')).toBe(true);
    expect(isValidColor('#ABCDE')).toBe(false);
  });
});

describe('limites de convite/multiaddr/evento', () => {
  it('multiaddr: prefixo "/", sem espaços, <= 256', () => {
    expect(isValidMultiaddr('/ip4/127.0.0.1/tcp/1')).toBe(true);
    expect(isValidMultiaddr('ip4/1')).toBe(false);
    expect(isValidMultiaddr('/ip4/1 2')).toBe(false);
    expect(isValidMultiaddr('/' + 'a'.repeat(MAX_MULTIADDR_LENGTH))).toBe(false);
  });
  it('convite: máximo de endereços e janela expiresAt>issuedAt', () => {
    const p = V.signedInvite.payload;
    expect(validateInviteSignablePayload(p)).toBe(true);
    expect(
      validateInviteSignablePayload({ ...p, addrs: new Array(MAX_INVITE_ADDRS + 1).fill('/ip4/1.1.1.1/tcp/1') })
    ).toBe(false);
    expect(validateInviteSignablePayload({ ...p, expiresAt: p.issuedAt })).toBe(false);
    expect(validateInviteSignablePayload({ ...p, issuerName: 'x'.repeat(17) })).toBe(false);
    expect(validateInviteSignablePayload({ ...p, issuerPeerId: 'notapeerid' })).toBe(false);
    expect(validateInviteSignablePayload({ ...p, version: 2 })).toBe(false);
  });
  it('evento assinado: campos inválidos rejeitados', () => {
    const ev = { ...V.signedChatEvent.body, signatureHex: V.signedChatEvent.signatureHex };
    expect(validateSignedEvent(ev)).toBe(true);
    expect(validateSignedEvent({ ...ev, eventId: 'abc' })).toBe(false);
    expect(validateSignedEvent({ ...ev, eventId: 'e'.repeat(129) })).toBe(false);
    expect(validateSignedEvent({ ...ev, signatureHex: 'ab' })).toBe(false);
    expect(validateSignedEvent({ ...ev, ts: -5 })).toBe(false);
  });
});

describe('Relay: ativado por padrão com parâmetros ótimos e limites seguros', () => {
  it('padrões ótimos ativos', () => {
    expect(DEFAULT_RELAY_CONFIG).toEqual({
      enabled: true,
      maxCircuits: 16,
      maxBandwidthKbps: 4096,
    });
    expect(DEFAULT_APP_BEHAVIOR).toBeTypeOf('object');
  });
  it('sanitizeRelayConfig aplica padrões ótimos e clampa limites', () => {
    expect(sanitizeRelayConfig(null)).toEqual({
      enabled: true,
      maxCircuits: 16,
      maxBandwidthKbps: 4096,
    });
    expect(sanitizeRelayConfig({ enabled: false }).enabled).toBe(false);
    expect(sanitizeRelayConfig({ enabled: 'true' as never }).enabled).toBe(false);
    expect(sanitizeRelayConfig({ enabled: true, maxCircuits: 10_000, maxBandwidthKbps: 10_000_000 })).toEqual({
      enabled: true,
      maxCircuits: 64,
      maxBandwidthKbps: 51_200,
    });
    expect(sanitizeRelayConfig({ enabled: true, maxCircuits: -5, maxBandwidthKbps: 1 })).toEqual({
      enabled: true,
      maxCircuits: 1,
      maxBandwidthKbps: 64,
    });
    expect(sanitizeRelayConfig({ enabled: true, maxCircuits: Number.NaN })).toMatchObject({ maxCircuits: 16 });
  });
});

describe('RBAC (espelho de crates/core/src/sync.rs)', () => {
  it('ninguém atribui owner; owner atribui a qualquer não-owner', () => {
    expect(canAssignRole('owner', 'member', 'owner')).toBe(false);
    expect(canAssignRole('owner', 'member', 'admin')).toBe(true);
    expect(canAssignRole('owner', 'owner', 'member')).toBe(false);
  });
  it('admin só mexe abaixo de admin; member/moderator nunca', () => {
    expect(canAssignRole('admin', 'member', 'moderator')).toBe(true);
    expect(canAssignRole('admin', 'member', 'admin')).toBe(false);
    expect(canAssignRole('admin', 'admin', 'member')).toBe(false);
    expect(canAssignRole('moderator', 'member', 'member')).toBe(false);
    expect(canAssignRole('member', 'member', 'moderator')).toBe(false);
  });
  it('moderação respeita hierarquia; ban exige admin; owner imune', () => {
    expect(canModerateMember('moderator', 'member', 'kick')).toBe(true);
    expect(canModerateMember('moderator', 'member', 'ban')).toBe(false);
    expect(canModerateMember('admin', 'member', 'ban')).toBe(true);
    expect(canModerateMember('admin', 'admin', 'kick')).toBe(false);
    expect(canModerateMember('admin', 'owner', 'kick')).toBe(false);
    expect(canModerateMember('owner', 'owner', 'ban')).toBe(false);
    expect(canModerateMember('member', 'member', 'mute')).toBe(false);
  });
});
