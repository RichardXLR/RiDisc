import { describe, expect, it } from 'vitest';
import {
  INVITE_URI_PREFIX,
  base64UrlDecode,
  base64UrlEncode,
  canonicalStringify,
  createSignedInvite,
  encodeSignedInvite,
  generateEd25519KeyPair,
  parseInviteCode,
  utf8Decode,
  utf8Encode,
  verifySignedInvite,
  type InviteSignablePayload,
} from '../packages/protocol/src/index.ts';
import { loadVectors } from './helpers.ts';

const V = loadVectors();
const P = V.signedInvite.payload;

function mutateInvite(code: string, mut: (o: Record<string, unknown>) => void): string {
  const token = code.slice(INVITE_URI_PREFIX.length);
  const obj = JSON.parse(utf8Decode(base64UrlDecode(token))) as Record<string, unknown>;
  mut(obj);
  return INVITE_URI_PREFIX + base64UrlEncode(utf8Encode(canonicalStringify(obj)));
}

describe('convite ridisc://invite/ — vetor compartilhado', () => {
  it('parse do vetor reproduz payload e assinatura', () => {
    const inv = parseInviteCode(V.signedInvite.inviteCode);
    expect(inv.issuerPeerId).toBe(P.issuerPeerId);
    expect(inv.signatureHex).toBe(V.signedInvite.signatureHex);
    expect(inv.addrs).toEqual(P.addrs);
    expect(inv.communityId).toBe('comm_demo_01');
  });

  it('verifica OK dentro da validade', async () => {
    const r = await verifySignedInvite(V.signedInvite.inviteCode, P.issuedAt + 1000);
    expect(r).toMatchObject({ valid: true, expired: false });
  });

  it('expirado (após expiresAt) é rejeitado com expired=true', async () => {
    const r = await verifySignedInvite(V.signedInvite.inviteCode, P.expiresAt + 1);
    expect(r.valid).toBe(false);
    expect(r.expired).toBe(true);
    // fronteira exata ainda válida
    expect((await verifySignedInvite(V.signedInvite.inviteCode, P.expiresAt)).valid).toBe(true);
  });

  it('gerar com a seed fixa reproduz EXATAMENTE o inviteCode do vetor', async () => {
    const inv = await createSignedInvite(P as InviteSignablePayload, V.identity.seedHex);
    expect(inv.signatureHex).toBe(V.signedInvite.signatureHex);
    expect(inv.inviteCode).toBe(V.signedInvite.inviteCode);
  });
});

describe('convite adulterado', () => {
  const code = V.signedInvite.inviteCode;

  it('alterar nome do emissor invalida a assinatura', async () => {
    const t = mutateInvite(code, (o) => (o.issuerName = 'Mallory'));
    const r = await verifySignedInvite(t, P.issuedAt + 1);
    expect(r.valid).toBe(false);
    expect(r.reason).toMatch(/Assinatura/);
  });
  it('alterar endereços (redirecionar para atacante) invalida', async () => {
    const t = mutateInvite(code, (o) => (o.addrs = ['/ip4/6.6.6.6/tcp/4001']));
    expect((await verifySignedInvite(t, P.issuedAt + 1)).valid).toBe(false);
  });
  it('estender expiresAt invalida', async () => {
    const t = mutateInvite(code, (o) => (o.expiresAt = (o.expiresAt as number) + 10 ** 9));
    expect((await verifySignedInvite(t, P.issuedAt + 1)).valid).toBe(false);
  });
  it('trocar comunidade invalida', async () => {
    const t = mutateInvite(code, (o) => (o.communityId = 'comm_evil'));
    expect((await verifySignedInvite(t, P.issuedAt + 1)).valid).toBe(false);
  });
  it('trocar a chave pública/PeerId por outra identidade (re-assinando com outra chave mas mantendo campos) é rejeitado', async () => {
    const attacker = await generateEd25519KeyPair();
    // atacante forja convite dizendo ser Alice, mas assina com a própria chave
    const forged = await createSignedInvite(P as InviteSignablePayload, attacker.seedHex);
    const r = await verifySignedInvite(forged, P.issuedAt + 1);
    expect(r.valid).toBe(false);
  });
  it('assinatura de outro convite não é reaproveitável', async () => {
    const a = await createSignedInvite({ ...(P as InviteSignablePayload), issuerName: 'Outro' }, V.identity.seedHex);
    const t = mutateInvite(V.signedInvite.inviteCode, (o) => (o.signatureHex = a.signatureHex));
    expect((await verifySignedInvite(t, P.issuedAt + 1)).valid).toBe(false);
  });
  it('um bit alterado na assinatura é rejeitado', async () => {
    const sig = V.signedInvite.signatureHex;
    const flipped = (sig.startsWith('5') ? '6' : '5') + sig.slice(1);
    const t = mutateInvite(code, (o) => (o.signatureHex = flipped));
    expect((await verifySignedInvite(t, P.issuedAt + 1)).valid).toBe(false);
  });
});

describe('convite malformado', () => {
  it('prefixo errado / vazio / grande demais / base64 inválido / JSON inválido', async () => {
    for (const bad of [
      'http://x',
      INVITE_URI_PREFIX,
      INVITE_URI_PREFIX + 'A'.repeat(8193),
      INVITE_URI_PREFIX + '!!!notbase64!!!',
      INVITE_URI_PREFIX + base64UrlEncode(utf8Encode('not json')),
      INVITE_URI_PREFIX + base64UrlEncode(utf8Encode('123')),
      INVITE_URI_PREFIX + base64UrlEncode(utf8Encode('{}')),
    ]) {
      expect(() => parseInviteCode(bad)).toThrow();
      const r = await verifySignedInvite(bad);
      expect(r.valid).toBe(false);
    }
  });
  it('convite sem assinatura é rejeitado', () => {
    const t = mutateInvite(V.signedInvite.inviteCode, (o) => delete o.signatureHex);
    expect(() => parseInviteCode(t)).toThrow(/Assinatura/);
  });
  it('espaços ao redor são tolerados (trim)', () => {
    expect(() => parseInviteCode(`  ${V.signedInvite.inviteCode}\n`)).not.toThrow();
  });
});

describe('ciclo completo gerar -> codificar -> parse -> verificar', () => {
  it('convite novo com identidade aleatória e TTL', async () => {
    const kp = await generateEd25519KeyPair();
    const now = Date.now();
    const inv = await createSignedInvite(
      {
        version: 1,
        issuerPeerId: kp.peerId,
        issuerPublicKeyHex: kp.publicKeyHex,
        issuerName: 'Bob',
        addrs: ['/ip4/192.168.0.5/udp/4001/quic-v1'],
        communityId: null,
        communityName: null,
        issuedAt: now,
        expiresAt: now + 60_000,
      },
      kp.seedHex
    );
    expect(inv.inviteCode.startsWith(INVITE_URI_PREFIX)).toBe(true);
    const parsed = parseInviteCode(inv.inviteCode);
    expect(parsed.issuerName).toBe('Bob');
    expect((await verifySignedInvite(inv.inviteCode, now + 1)).valid).toBe(true);
    expect((await verifySignedInvite(inv.inviteCode, now + 60_001)).expired).toBe(true);
  });

  it('encodeSignedInvite recusa payload ou assinatura inválidos', () => {
    expect(() => encodeSignedInvite({ ...(P as InviteSignablePayload), issuerName: '' }, V.signedInvite.signatureHex)).toThrow();
    expect(() => encodeSignedInvite(P as InviteSignablePayload, 'abcd')).toThrow();
  });
});
