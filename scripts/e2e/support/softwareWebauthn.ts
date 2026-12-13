/**
 * Minimal software WebAuthn authenticator for acceptance tests.
 *
 * It produces a spec-shaped "none" attestation and ES256 assertions. The real
 * `@simplewebauthn/server` verifier consumes them, so the acceptance suite
 * proves the production verification path instead of mocking it. Nothing here
 * is imported by production code.
 */
import type { KeyObject } from 'node:crypto';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

export interface SoftwareWebAuthn {
  /** Relying-party id the credential is scoped to (a hostname, no scheme). */
  rpId: string;
  /** Exact browser origin expected in clientDataJSON. */
  origin: string;
}

export interface SoftwarePasskey {
  /** base64url credential id, also used as the database id. */
  id: string;
  privateKey: KeyObject;
  /** P-256 public key coordinates for the COSE key. */
  x: Buffer;
  y: Buffer;
}

function cborHead(major: number, length: number): Buffer {
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length < 256) return Buffer.from([(major << 5) | 24, length]);
  if (length < 65536) {
    const head = Buffer.alloc(3);
    head[0] = (major << 5) | 25;
    head.writeUInt16BE(length, 1);
    return head;
  }
  const head = Buffer.alloc(5);
  head[0] = (major << 5) | 26;
  head.writeUInt32BE(length, 1);
  return head;
}

/**
 * Definite-length CBOR for the small subset WebAuthn needs: byte strings,
 * text strings, non-negative/negative integers and maps. No dependency.
 */
function cbor(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) {
    return Buffer.concat([cborHead(2, value.length), value]);
  }
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([cborHead(3, bytes.length), bytes]);
  }
  if (typeof value === 'number' && Number.isInteger(value)) {
    return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  }
  if (value instanceof Map) {
    const parts = [cborHead(5, value.size)];
    for (const [key, item] of value) parts.push(cbor(key), cbor(item));
    return Buffer.concat(parts);
  }
  throw new Error(`unsupported CBOR value: ${String(value)}`);
}

function base64url(value: Buffer): string {
  return value.toString('base64url');
}

export function createSoftwarePasskey(): SoftwarePasskey {
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
  });
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  return {
    id: base64url(randomBytes(16)),
    privateKey,
    x: Buffer.from(jwk.x, 'base64url'),
    y: Buffer.from(jwk.y, 'base64url'),
  };
}

function clientData(type: 'webauthn.create' | 'webauthn.get', challenge: string, origin: string): Buffer {
  return Buffer.from(
    JSON.stringify({
      type,
      challenge,
      origin,
      crossOrigin: false,
    })
  );
}

export function registrationResponse(
  passkey: SoftwarePasskey,
  challenge: string,
  context: SoftwareWebAuthn
): Record<string, unknown> {
  const rpIdHash = createHash('sha256').update(context.rpId).digest();
  const coseKey = cbor(
    new Map<number, unknown>([
      [1, 2], // kty: EC2
      [3, -7], // alg: ES256
      [-1, 1], // crv: P-256
      [-2, passkey.x],
      [-3, passkey.y],
    ])
  );
  const credentialId = Buffer.from(passkey.id, 'base64url');
  const authData = Buffer.concat([
    rpIdHash,
    Buffer.from([0x45]), // user present + user verified + attested credential
    Buffer.from([0, 0, 0, 0]),
    Buffer.alloc(16), // AAGUID
    Buffer.from([(credentialId.length >> 8) & 0xff, credentialId.length & 0xff]),
    credentialId,
    coseKey,
  ]);
  const attestationObject = cbor(
    new Map<string, unknown>([
      ['fmt', 'none'],
      ['attStmt', new Map()],
      ['authData', authData],
    ])
  );
  return {
    id: passkey.id,
    rawId: passkey.id,
    type: 'public-key',
    clientExtensionResults: {},
    response: {
      clientDataJSON: base64url(
        clientData('webauthn.create', challenge, context.origin)
      ),
      attestationObject: base64url(attestationObject),
      transports: ['internal'],
    },
  };
}

export function assertionResponse(
  passkey: SoftwarePasskey,
  challenge: string,
  counter: number,
  context: SoftwareWebAuthn
): Record<string, unknown> {
  const rpIdHash = createHash('sha256').update(context.rpId).digest();
  const signedClientData = clientData('webauthn.get', challenge, context.origin);
  const authData = Buffer.concat([
    rpIdHash,
    Buffer.from([0x05]), // user present + user verified
    Buffer.from([
      (counter >> 24) & 0xff,
      (counter >> 16) & 0xff,
      (counter >> 8) & 0xff,
      counter & 0xff,
    ]),
  ]);
  const signed = Buffer.concat([
    authData,
    createHash('sha256').update(signedClientData).digest(),
  ]);
  return {
    id: passkey.id,
    rawId: passkey.id,
    type: 'public-key',
    clientExtensionResults: {},
    response: {
      clientDataJSON: base64url(signedClientData),
      authenticatorData: base64url(authData),
      signature: base64url(sign('sha256', signed, passkey.privateKey)),
      userHandle: null,
    },
  };
}
