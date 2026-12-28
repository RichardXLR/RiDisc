import { describe, expect, it } from 'vitest';
import {
  base58Decode,
  base58Encode,
  base64UrlDecode,
  base64UrlEncode,
  buildEventSigningBytes,
  buildInviteSigningBytes,
  bytesToHex,
  canonicalBytes,
  canonicalStringify,
  decryptIdentityBackup,
  derivePasswordRoom,
  derivePeerIdFromPublicKeyHex,
  derivePublicKeyHexFromSeed,
  encryptIdentityBackup,
  extractPublicKeyHexFromPeerId,
  generateEd25519KeyPair,
  signEd25519Bytes,
  signEventBody,
  utf8Decode,
  utf8Encode,
  verifyEd25519Signature,
  verifySignedEvent,
  type EncryptedIdentityBackup,
  type IdentityBackupPlaintext,
  type SignedEvent,
} from '../packages/protocol/src/index.ts';
import { loadVectors } from './helpers.ts';

const V = loadVectors();

describe('canonical JSON (vetores canonical-v1.json)', () => {
  it('produz o JSON esperado byte-a-byte', () => {
    expect(canonicalStringify(V.canonical.input)).toBe(V.canonical.expectedJson);
    expect(bytesToHex(canonicalBytes(V.canonical.input))).toBe(V.canonical.expectedUtf8Hex);
  });

  it('é independente da ordem de inserção das chaves e ignora undefined', () => {
    expect(canonicalStringify({ b: 1, a: 2 })).toBe(canonicalStringify({ a: 2, b: 1 }));
    expect(canonicalStringify({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(canonicalStringify([undefined, 1])).toBe('[null,1]');
  });

  it('normaliza -0 e rejeita números não finitos', () => {
    expect(canonicalStringify(-0)).toBe('0');
    expect(() => canonicalStringify(Number.NaN)).toThrow();
    expect(() => canonicalStringify(Number.POSITIVE_INFINITY)).toThrow();
  });
});

describe('Ed25519 / libp2p PeerId', () => {
  it('seed fixa -> publicKeyHex esperado', async () => {
    expect(await derivePublicKeyHexFromSeed(V.identity.seedHex)).toBe(V.identity.publicKeyHex);
  });

  it('publicKeyHex -> PeerId 12D3KooW... esperado e round-trip', () => {
    const pid = derivePeerIdFromPublicKeyHex(V.identity.publicKeyHex);
    expect(pid).toBe(V.identity.peerId);
    expect(pid.startsWith('12D3KooW')).toBe(true);
    expect(extractPublicKeyHexFromPeerId(pid)).toBe(V.identity.publicKeyHex);
  });

  it('PeerId malformado/não-Ed25519 retorna null', () => {
    expect(extractPublicKeyHexFromPeerId('abc')).toBeNull();
    expect(extractPublicKeyHexFromPeerId('')).toBeNull();
    expect(extractPublicKeyHexFromPeerId('0OIl')).toBeNull(); // chars fora do alfabeto base58
  });

  it('base58/base64url/hex round-trip (inclui zeros à esquerda)', () => {
    const samples = [new Uint8Array([0, 0, 1, 2, 3]), new Uint8Array([255, 254, 0]), new Uint8Array(32).fill(7)];
    for (const s of samples) {
      expect(Array.from(base58Decode(base58Encode(s)))).toEqual(Array.from(s));
      expect(Array.from(base64UrlDecode(base64UrlEncode(s)))).toEqual(Array.from(s));
    }
    expect(base64UrlEncode(new Uint8Array([251, 255, 254]))).not.toMatch(/[+/=]/);
  });

  it('chaves geradas aleatoriamente produzem PeerId consistente e assinam/verificam', async () => {
    const kp = await generateEd25519KeyPair();
    expect(kp.seedHex).toMatch(/^[0-9a-f]{64}$/);
    expect(kp.peerId).toBe(derivePeerIdFromPublicKeyHex(kp.publicKeyHex));
    const msg = utf8Encode('olá');
    const sig = await signEd25519Bytes(kp.seedHex, msg);
    expect(sig).toMatch(/^[0-9a-f]{128}$/);
    expect(await verifyEd25519Signature(kp.publicKeyHex, msg, sig)).toBe(true);
    expect(await verifyEd25519Signature(kp.publicKeyHex, utf8Encode('olA'), sig)).toBe(false);
  });
});

describe('assinaturas de convite e evento (vetores)', () => {
  it('bytes de assinatura do convite coincidem e assinatura Ed25519 é determinística/idêntica', async () => {
    const bytes = buildInviteSigningBytes(V.signedInvite.payload);
    expect(utf8Decode(bytes)).toBe(V.signedInvite.signingBytesUtf8);
    expect(await signEd25519Bytes(V.identity.seedHex, bytes)).toBe(V.signedInvite.signatureHex);
    expect(await verifyEd25519Signature(V.identity.publicKeyHex, bytes, V.signedInvite.signatureHex)).toBe(true);
  });

  it('bytes de assinatura do evento coincidem; assinatura reproduzida e verificada', async () => {
    const bytes = buildEventSigningBytes(V.signedChatEvent.body);
    expect(utf8Decode(bytes)).toBe(V.signedChatEvent.signingBytesUtf8);
    expect(await signEd25519Bytes(V.identity.seedHex, bytes)).toBe(V.signedChatEvent.signatureHex);
    const ev: SignedEvent = { ...V.signedChatEvent.body, signatureHex: V.signedChatEvent.signatureHex };
    expect(await verifySignedEvent(ev)).toBe(true);
  });

  it('signEventBody -> verifySignedEvent; adulteração de payload/autor/assinatura é rejeitada', async () => {
    const ev = await signEventBody(V.signedChatEvent.body, V.identity.seedHex);
    expect(ev.signatureHex).toBe(V.signedChatEvent.signatureHex);
    expect(await verifySignedEvent(ev)).toBe(true);

    const tamperedPayload = { ...ev, payload: { ...(ev.payload as object), text: 'hack' } };
    expect(await verifySignedEvent(tamperedPayload)).toBe(false);

    const tamperedTs = { ...ev, ts: ev.ts + 1 };
    expect(await verifySignedEvent(tamperedTs)).toBe(false);

    const other = await generateEd25519KeyPair();
    const impersonated = {
      ...ev,
      authorPeerId: other.peerId,
      authorPublicKeyHex: other.publicKeyHex,
    };
    expect(await verifySignedEvent(impersonated)).toBe(false);

    // PeerId não corresponde à chave pública declarada
    const mismatch = { ...ev, authorPeerId: other.peerId };
    expect(await verifySignedEvent(mismatch)).toBe(false);

    const flipped = ev.signatureHex.slice(0, -1) + (ev.signatureHex.endsWith('0') ? '1' : '0');
    expect(await verifySignedEvent({ ...ev, signatureHex: flipped })).toBe(false);
    expect(await verifySignedEvent({ ...ev, signatureHex: 'zz' })).toBe(false);
  });
});

describe('derivePasswordRoom (HMAC-SHA256, sem servidor)', () => {
  it('bate com o vetor (roomId, tópico gossipsub, chave)', async () => {
    const r = await derivePasswordRoom(V.passwordRoom.password);
    expect(r.roomId).toBe(V.passwordRoom.roomId);
    expect(r.gossipTopic).toBe(V.passwordRoom.gossipTopic);
    expect(r.roomKeyHex).toBe(V.passwordRoom.roomKeyHex);
  });

  it('trim é aplicado; senhas diferentes -> salas diferentes; senha curta rejeitada', async () => {
    const a = await derivePasswordRoom(`  ${V.passwordRoom.password}  `);
    expect(a.roomId).toBe(V.passwordRoom.roomId);
    const b = await derivePasswordRoom(`${V.passwordRoom.password}!`);
    expect(b.roomId).not.toBe(a.roomId);
    expect(b.gossipTopic).not.toBe(a.gossipTopic);
    await expect(derivePasswordRoom('ab')).rejects.toThrow();
    await expect(derivePasswordRoom('   ')).rejects.toThrow();
  });

  it('o tópico público não revela a chave da sala (derivações independentes)', async () => {
    const r = await derivePasswordRoom('segredo-teste');
    expect(r.gossipTopic.endsWith(r.roomKeyHex)).toBe(false);
    expect(r.roomKeyHex).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('backup de identidade criptografado (PBKDF2 + AES-256-GCM)', () => {
  it('decifra o vetor gerado pelo Rust/JS e confere identidade', async () => {
    const plain = await decryptIdentityBackup(
      V.encryptedBackup.backup as unknown as EncryptedIdentityBackup,
      V.encryptedBackup.password
    );
    expect(plain.secretKeyHex).toBe(V.identity.seedHex);
    expect(plain.publicKeyHex).toBe(V.identity.publicKeyHex);
    expect(plain.peerId).toBe(V.identity.peerId);
  });

  it('senha errada e ciphertext adulterado falham', async () => {
    const backup = V.encryptedBackup.backup as unknown as EncryptedIdentityBackup;
    await expect(decryptIdentityBackup(backup, 'senha-errada')).rejects.toThrow(/Senha incorreta/);
    const ct = backup.ciphertextHex;
    const bad = { ...backup, ciphertextHex: (ct.startsWith('00') ? '01' : '00') + ct.slice(2) };
    await expect(decryptIdentityBackup(bad, V.encryptedBackup.password)).rejects.toThrow();
  });

  it('rejeita formato inválido e iterações abaixo do mínimo', async () => {
    const backup = V.encryptedBackup.backup as unknown as EncryptedIdentityBackup;
    await expect(decryptIdentityBackup({ ...backup, iterations: 1 }, V.encryptedBackup.password)).rejects.toThrow(
      /inválido/
    );
    await expect(decryptIdentityBackup({ ...backup, cipher: 'AES-128-CBC' } as never, 'x')).rejects.toThrow();
  });

  it('encrypt -> decrypt round-trip (iterações reduzidas para o teste) e senha curta rejeitada', async () => {
    const kp = await generateEd25519KeyPair();
    const plaintext: IdentityBackupPlaintext = {
      version: 1,
      peerId: kp.peerId,
      publicKeyHex: kp.publicKeyHex,
      secretKeyHex: kp.seedHex,
      createdAt: 1760000000000,
    } as IdentityBackupPlaintext;
    const enc = await encryptIdentityBackup(plaintext, 'minha-senha-forte', 10_000);
    expect(enc.ciphertextHex).not.toContain(kp.seedHex);
    expect(JSON.stringify(enc)).not.toContain(kp.seedHex);
    const dec = await decryptIdentityBackup(JSON.stringify(enc), 'minha-senha-forte');
    expect(dec.secretKeyHex).toBe(kp.seedHex);
    await expect(encryptIdentityBackup(plaintext, '123', 10_000)).rejects.toThrow();
  });
});
