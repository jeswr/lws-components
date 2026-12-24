import type { CryptoKey, JWK, JWTPayload } from 'jose';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, importJWK, SignJWT } from 'jose';

export interface Signer {
  readonly alg: string;
  /** Public keys to publish: the active key, and any previous keys whose tokens may still be in use. */
  readonly publicKeys: readonly JWK[];
  sign: (payload: JWTPayload, typ: string) => Promise<string>;
}

const PRIVATE_MEMBERS = new Set([ 'd', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k' ]);

/** Reduces a key to what may be published, and makes sure it has a key ID. */
async function toPublishable(key: JWK, alg: string): Promise<JWK> {
  const jwk = Object.fromEntries(Object.entries(key).filter(([ name ]): boolean => !PRIVATE_MEMBERS.has(name))) as JWK;
  return { ...jwk, alg: key.alg ?? alg, use: 'sig', kid: key.kid ?? await calculateJwkThumbprint(jwk) };
}

/** Signs with a private key held in memory. Meant for development and small deployments. */
export async function createLocalSigner(
  options: { privateKey: JWK; alg: string; previousKeys?: readonly JWK[] },
): Promise<Signer> {
  const { alg, privateKey, previousKeys = [] } = options;
  const key = await importJWK(privateKey, alg) as CryptoKey;
  const active = await toPublishable(privateKey, alg);
  return {
    alg,
    publicKeys: [ active, ...await Promise.all(previousKeys.map(async(k): Promise<JWK> => toPublishable(k, alg))) ],
    sign: async(payload, typ): Promise<string> =>
      new SignJWT(payload).setProtectedHeader({ alg, kid: active.kid!, typ }).sign(key),
  };
}

export async function generatePrivateJwk(alg = 'ES256'): Promise<JWK> {
  const { privateKey } = await generateKeyPair(alg, { extractable: true });
  return exportJWK(privateKey);
}

export interface RemoteSignerOptions {
  alg: 'RS256' | 'PS256' | 'ES256';
  publicKey: JWK;
  previousKeys?: readonly JWK[];
  /** Signs the bytes. AWS KMS returns ECDSA signatures as DER, Azure Key Vault returns them raw. */
  signBytes: (data: Uint8Array) => Promise<Uint8Array>;
  ecdsaFormat?: 'der' | 'raw';
}

/** Signs with a key that never leaves a key service, such as AWS KMS or Azure Key Vault. */
export async function createRemoteSigner(options: RemoteSignerOptions): Promise<Signer> {
  const { alg, previousKeys = [], signBytes, ecdsaFormat = 'raw' } = options;
  const active = await toPublishable(options.publicKey, alg);
  return {
    alg,
    publicKeys: [ active, ...await Promise.all(previousKeys.map(async(k): Promise<JWK> => toPublishable(k, alg))) ],
    sign: async(payload, typ): Promise<string> => {
      const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
      const input = `${encode({ alg, kid: active.kid, typ })}.${encode(payload)}`;
      let signature = await signBytes(new TextEncoder().encode(input));
      if (alg === 'ES256' && ecdsaFormat === 'der') {
        signature = derToRaw(signature, 32);
      }
      return `${input}.${Buffer.from(signature).toString('base64url')}`;
    },
  };
}

/** Converts a DER ECDSA signature to the fixed-length form that JWS uses. */
export function derToRaw(der: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(size * 2);
  let offset = 0;
  const read = (tag: number): number => {
    if (der[offset] !== tag) {
      throw new Error('Not a DER ECDSA signature.');
    }
    const length = der[offset + 1]!;
    if (length > 0x7F) {
      throw new Error('Unsupported DER length.');
    }
    offset += 2;
    return length;
  };
  read(0x30);
  for (const half of [ 0, 1 ]) {
    const length = read(0x02);
    let value = der.subarray(offset, offset + length);
    offset += length;
    while (value.length > size && value[0] === 0) {
      value = value.subarray(1);
    }
    if (value.length > size) {
      throw new Error('The signature does not fit the curve.');
    }
    out.set(value, half * size + size - value.length);
  }
  return out;
}
