// Ed25519 Signing/Verification (Web Crypto Standard — Node 20+ & Browsers)
// and Signed Invite (`ridisc://invite/<base64url>`) Encoding/Parsing/Verification.

import {
  base64UrlDecode,
  base64UrlEncode,
  buildEventSigningBytes,
  buildInviteSigningBytes,
  bytesToHex,
  canonicalStringify,
  derivePeerIdFromPublicKeyHex,
  hexToBytes,
  toArrayBufferBytes,
  utf8Decode,
  utf8Encode,
} from './canonical.js';
import {
  DOMAIN_IDENTITY_BACKUP_V1,
  INVITE_URI_PREFIX,
  PROTOCOL_VERSION,
  type EncryptedIdentityBackup,
  type IdentityBackupPlaintext,
  type InviteSignablePayload,
  type SignedEvent,
  type SignedEventBody,
  type SignedInvite,
} from './schema.js';
import {
  isValidAvatarUrl,
  isValidColor,
  isValidPublicKeyHex,
  isValidSignatureHex,
  sanitizeDisplayName,
  validateInviteSignablePayload,
  validateSignedEvent,
} from './validation.js';

// PKCS#8 DER prefix for a 32-byte Ed25519 private seed (RFC 8410)
const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

export function ed25519SeedToPkcs8(seed: Uint8Array): Uint8Array<ArrayBuffer> {
  if (seed.length !== 32) {
    throw new Error(`Ed25519 seed must be 32 bytes, got ${seed.length}`);
  }
  const der = new Uint8Array(new ArrayBuffer(ED25519_PKCS8_PREFIX.length + 32));
  der.set(ED25519_PKCS8_PREFIX, 0);
  der.set(seed, ED25519_PKCS8_PREFIX.length);
  return der;
}

export async function importEd25519PrivateKeyFromSeed(
  seedHex: string,
  extractable = false
): Promise<CryptoKey> {
  const pkcs8 = ed25519SeedToPkcs8(hexToBytes(seedHex));
  return globalThis.crypto.subtle.importKey(
    'pkcs8',
    pkcs8,
    { name: 'Ed25519' },
    extractable,
    ['sign']
  );
}

export async function importEd25519PublicKey(publicKeyHex: string): Promise<CryptoKey> {
  if (!isValidPublicKeyHex(publicKeyHex)) {
    throw new Error('Invalid Ed25519 publicKeyHex');
  }
  return globalThis.crypto.subtle.importKey(
    'raw',
    hexToBytes(publicKeyHex),
    { name: 'Ed25519' },
    true,
    ['verify']
  );
}

export async function derivePublicKeyHexFromSeed(seedHex: string): Promise<string> {
  const key = await importEd25519PrivateKeyFromSeed(seedHex, true);
  const jwk = await globalThis.crypto.subtle.exportKey('jwk', key);
  if (!jwk.x) {
    throw new Error('Ed25519 JWK export did not contain public key x coordinate');
  }
  return bytesToHex(base64UrlDecode(jwk.x));
}

export async function generateEd25519KeyPair(): Promise<{
  seedHex: string;
  publicKeyHex: string;
  peerId: string;
}> {
  const seed = new Uint8Array(32);
  globalThis.crypto.getRandomValues(seed);
  const seedHex = bytesToHex(seed);
  const publicKeyHex = await derivePublicKeyHexFromSeed(seedHex);
  const peerId = derivePeerIdFromPublicKeyHex(publicKeyHex);
  return { seedHex, publicKeyHex, peerId };
}

export async function signEd25519Bytes(seedHex: string, message: Uint8Array): Promise<string> {
  const privateKey = await importEd25519PrivateKeyFromSeed(seedHex, false);
  const sig = await globalThis.crypto.subtle.sign('Ed25519', privateKey, toArrayBufferBytes(message));
  return bytesToHex(new Uint8Array(sig));
}

export async function verifyEd25519Signature(
  publicKeyHex: string,
  message: Uint8Array,
  signatureHex: string
): Promise<boolean> {
  try {
    if (!isValidPublicKeyHex(publicKeyHex) || !isValidSignatureHex(signatureHex)) {
      return false;
    }
    const pubKey = await importEd25519PublicKey(publicKeyHex);
    return await globalThis.crypto.subtle.verify(
      'Ed25519',
      pubKey,
      hexToBytes(signatureHex),
      toArrayBufferBytes(message)
    );
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Signed Invite Helpers (`ridisc://invite/<base64url>`)
// ---------------------------------------------------------------------------
interface WireInvite extends InviteSignablePayload {
  signatureHex: string;
}

export function encodeSignedInvite(
  payload: InviteSignablePayload,
  signatureHex: string
): SignedInvite {
  if (!validateInviteSignablePayload(payload)) {
    throw new Error('Invalid invite payload');
  }
  if (!isValidSignatureHex(signatureHex)) {
    throw new Error('Invalid invite signatureHex');
  }
  const wire: WireInvite = {
    version: payload.version,
    issuerPeerId: payload.issuerPeerId,
    issuerPublicKeyHex: payload.issuerPublicKeyHex.toLowerCase(),
    issuerName: payload.issuerName,
    addrs: [...payload.addrs],
    communityId: payload.communityId,
    communityName: payload.communityName,
    issuedAt: payload.issuedAt,
    expiresAt: payload.expiresAt,
    signatureHex: signatureHex.toLowerCase(),
  };
  const encoded = base64UrlEncode(utf8Encode(canonicalStringify(wire)));
  return {
    ...wire,
    inviteCode: `${INVITE_URI_PREFIX}${encoded}`,
  };
}

export async function createSignedInvite(
  payload: InviteSignablePayload,
  seedHex: string
): Promise<SignedInvite> {
  const normalizedPayload: InviteSignablePayload = {
    version: PROTOCOL_VERSION,
    issuerPeerId: payload.issuerPeerId,
    issuerPublicKeyHex: payload.issuerPublicKeyHex.toLowerCase(),
    issuerName: payload.issuerName,
    addrs: [...payload.addrs],
    communityId: payload.communityId,
    communityName: payload.communityName,
    issuedAt: payload.issuedAt,
    expiresAt: payload.expiresAt,
  };
  const signingBytes = buildInviteSigningBytes(normalizedPayload);
  const signatureHex = await signEd25519Bytes(seedHex, signingBytes);
  return encodeSignedInvite(normalizedPayload, signatureHex);
}

export function parseInviteCode(rawCode: string): SignedInvite {
  const trimmed = rawCode.trim();
  if (!trimmed.startsWith(INVITE_URI_PREFIX)) {
    throw new Error(`Convite deve começar com ${INVITE_URI_PREFIX}`);
  }
  const token = trimmed.slice(INVITE_URI_PREFIX.length);
  if (token.length === 0 || token.length > 8192) {
    throw new Error('Código de convite inválido ou muito longo.');
  }
  let parsed: unknown;
  try {
    const json = utf8Decode(base64UrlDecode(token));
    parsed = JSON.parse(json);
  } catch {
    throw new Error('Não foi possível decodificar o convite.');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Estrutura de convite inválida.');
  }
  const obj = parsed as Record<string, unknown>;
  const payload: InviteSignablePayload = {
    version: obj.version as 1,
    issuerPeerId: obj.issuerPeerId as string,
    issuerPublicKeyHex: obj.issuerPublicKeyHex as string,
    issuerName: obj.issuerName as string,
    addrs: obj.addrs as string[],
    communityId: (obj.communityId ?? null) as string | null,
    communityName: (obj.communityName ?? null) as string | null,
    issuedAt: obj.issuedAt as number,
    expiresAt: obj.expiresAt as number,
  };
  if (!validateInviteSignablePayload(payload)) {
    throw new Error('Campos do convite inválidos ou corrompidos.');
  }
  const signatureHex = obj.signatureHex;
  if (!isValidSignatureHex(signatureHex)) {
    throw new Error('Assinatura do convite ausente ou malformada.');
  }
  return {
    ...payload,
    issuerPublicKeyHex: payload.issuerPublicKeyHex.toLowerCase(),
    signatureHex: signatureHex.toLowerCase(),
    inviteCode: trimmed,
  };
}

export interface InviteVerificationResult {
  valid: boolean;
  expired: boolean;
  reason?: string;
  invite?: SignedInvite;
}

export async function verifySignedInvite(
  inviteOrCode: SignedInvite | string,
  nowMs: number = Date.now()
): Promise<InviteVerificationResult> {
  let invite: SignedInvite;
  try {
    invite = typeof inviteOrCode === 'string' ? parseInviteCode(inviteOrCode) : inviteOrCode;
  } catch (err) {
    return {
      valid: false,
      expired: false,
      reason: err instanceof Error ? err.message : 'Convite inválido.',
    };
  }

  const payload: InviteSignablePayload = {
    version: invite.version,
    issuerPeerId: invite.issuerPeerId,
    issuerPublicKeyHex: invite.issuerPublicKeyHex.toLowerCase(),
    issuerName: invite.issuerName,
    addrs: invite.addrs,
    communityId: invite.communityId,
    communityName: invite.communityName,
    issuedAt: invite.issuedAt,
    expiresAt: invite.expiresAt,
  };

  if (!validateInviteSignablePayload(payload)) {
    return { valid: false, expired: false, reason: 'Payload do convite inválido.', invite };
  }

  const signingBytes = buildInviteSigningBytes(payload);
  const sigOk = await verifyEd25519Signature(
    payload.issuerPublicKeyHex,
    signingBytes,
    invite.signatureHex
  );
  if (!sigOk) {
    return {
      valid: false,
      expired: false,
      reason: 'Assinatura criptográfica Ed25519 inválida.',
      invite,
    };
  }

  if (nowMs > invite.expiresAt) {
    return {
      valid: false,
      expired: true,
      reason: 'Este convite expirou.',
      invite,
    };
  }

  return { valid: true, expired: false, invite };
}

// ---------------------------------------------------------------------------
// Signed Event Helpers
// ---------------------------------------------------------------------------
export async function signEventBody<T>(
  body: SignedEventBody<T>,
  seedHex: string
): Promise<SignedEvent<T>> {
  const normalized: SignedEventBody<T> = {
    ...body,
    version: PROTOCOL_VERSION,
    authorPublicKeyHex: body.authorPublicKeyHex.toLowerCase(),
  };
  const signingBytes = buildEventSigningBytes(normalized);
  const signatureHex = await signEd25519Bytes(seedHex, signingBytes);
  return {
    ...normalized,
    signatureHex,
  };
}

export async function verifySignedEvent<T>(event: SignedEvent<T>): Promise<boolean> {
  if (!validateSignedEvent(event)) return false;
  const body: SignedEventBody<T> = {
    version: event.version,
    eventId: event.eventId,
    kind: event.kind,
    communityId: event.communityId,
    channelId: event.channelId,
    authorPeerId: event.authorPeerId,
    authorPublicKeyHex: event.authorPublicKeyHex.toLowerCase(),
    ts: event.ts,
    payload: event.payload,
  };
  const signingBytes = buildEventSigningBytes(body);
  return verifyEd25519Signature(body.authorPublicKeyHex, signingBytes, event.signatureHex);
}

// ---------------------------------------------------------------------------
// Encrypted Identity Backup (PBKDF2-HMAC-SHA256 + AES-256-GCM)
// 100% interoperable with crates/core/src/identity.rs
// ---------------------------------------------------------------------------
const DEFAULT_PBKDF2_ITERATIONS = 310_000;
const MAX_PBKDF2_ITERATIONS = 2_000_000;

async function deriveBackupAesKey(
  password: string,
  salt: Uint8Array,
  iterations: number
): Promise<CryptoKey> {
  const baseKey = await globalThis.crypto.subtle.importKey(
    'raw',
    utf8Encode(password),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return globalThis.crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: toArrayBufferBytes(salt),
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptIdentityBackup(
  plaintext: IdentityBackupPlaintext,
  password: string,
  iterations = DEFAULT_PBKDF2_ITERATIONS
): Promise<EncryptedIdentityBackup> {
  if (password.length < 6) {
    throw new Error('A senha de backup deve ter pelo menos 6 caracteres.');
  }
  if (!Number.isInteger(iterations) || iterations < 10_000 || iterations > MAX_PBKDF2_ITERATIONS) {
    throw new Error('Iterações PBKDF2 fora do intervalo seguro (10000..2000000).');
  }
  const salt = new Uint8Array(16);
  const nonce = new Uint8Array(12);
  globalThis.crypto.getRandomValues(salt);
  globalThis.crypto.getRandomValues(nonce);

  const aesKey = await deriveBackupAesKey(password, salt, iterations);
  const plaintextBytes = utf8Encode(canonicalStringify(plaintext));
  const encrypted = await globalThis.crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: nonce,
      additionalData: utf8Encode(DOMAIN_IDENTITY_BACKUP_V1),
      tagLength: 128,
    },
    aesKey,
    plaintextBytes
  );

  return {
    version: PROTOCOL_VERSION,
    kdf: 'PBKDF2-HMAC-SHA256',
    iterations,
    cipher: 'AES-256-GCM',
    saltHex: bytesToHex(salt),
    nonceHex: bytesToHex(nonce),
    ciphertextHex: bytesToHex(new Uint8Array(encrypted)),
    peerId: plaintext.peerId,
    publicKeyHex: plaintext.publicKeyHex.toLowerCase(),
    createdAt: Date.now(),
  };
}

export async function decryptIdentityBackup(
  backupOrJson: EncryptedIdentityBackup | string,
  password: string
): Promise<IdentityBackupPlaintext> {
  const backup: EncryptedIdentityBackup =
    typeof backupOrJson === 'string'
      ? (JSON.parse(backupOrJson) as EncryptedIdentityBackup)
      : backupOrJson;

  if (
    !backup ||
    backup.version !== PROTOCOL_VERSION ||
    backup.kdf !== 'PBKDF2-HMAC-SHA256' ||
    backup.cipher !== 'AES-256-GCM' ||
    typeof backup.iterations !== 'number' ||
    !Number.isInteger(backup.iterations) ||
    backup.iterations < 10_000 ||
    backup.iterations > MAX_PBKDF2_ITERATIONS
  ) {
    throw new Error('Formato de backup de identidade inválido.');
  }

  const salt = hexToBytes(backup.saltHex);
  const nonce = hexToBytes(backup.nonceHex);
  const ciphertext = hexToBytes(backup.ciphertextHex);
  if (salt.length !== 16 || nonce.length !== 12 || ciphertext.length < 16) {
    throw new Error('Parâmetros criptográficos do backup corrompidos.');
  }

  const aesKey = await deriveBackupAesKey(password, salt, backup.iterations);
  let decrypted: ArrayBuffer;
  try {
    decrypted = await globalThis.crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: nonce,
        additionalData: utf8Encode(DOMAIN_IDENTITY_BACKUP_V1),
        tagLength: 128,
      },
      aesKey,
      ciphertext
    );
  } catch {
    throw new Error('Senha incorreta ou backup corrompido.');
  }

  const parsed = JSON.parse(utf8Decode(new Uint8Array(decrypted))) as IdentityBackupPlaintext;
  const derivedPub = await derivePublicKeyHexFromSeed(parsed.secretKeyHex);
  const derivedPeerId = derivePeerIdFromPublicKeyHex(derivedPub);
  if (
    derivedPub.toLowerCase() !== parsed.publicKeyHex.toLowerCase() ||
    derivedPeerId !== parsed.peerId
  ) {
    throw new Error('Integridade criptográfica da identidade restaurada falhou.');
  }
  const rawProfile = parsed.profile ?? ({} as IdentityBackupPlaintext['profile']);
  parsed.profile = {
    peerId: derivedPeerId,
    publicKeyHex: derivedPub.toLowerCase(),
    name: sanitizeDisplayName(rawProfile.name, 'Usuario'),
    color: isValidColor(rawProfile.color) ? rawProfile.color : '#5865f2',
    avatar: isValidAvatarUrl(rawProfile.avatar) ? rawProfile.avatar : null,
    updatedAt:
      typeof rawProfile.updatedAt === 'number' && Number.isFinite(rawProfile.updatedAt) && rawProfile.updatedAt >= 0
        ? rawProfile.updatedAt
        : Date.now(),
  };
  return parsed;
}
