import type { CryptographyClient, KeyVaultKey } from '@azure/keyvault-keys';
import type { Signer } from '@lws-components/common';
import { createRemoteSigner } from '@lws-components/common';
import type { JWK } from 'jose';

/** Converts the public part of a Key Vault key. */
export function toJwk({ key }: Pick<KeyVaultKey, 'key'>): JWK {
  if (!key?.n || !key.e) {
    throw new Error('The signing key must be an RSA key.');
  }
  const text = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');
  return { kty: 'RSA', n: text(key.n), e: text(key.e) };
}

/** Signs with an RSA key in Azure Key Vault. `client` must be bound to the version of `key`. */
export async function createKeyVaultSigner(
  client: Pick<CryptographyClient, 'signData'>,
  key: Pick<KeyVaultKey, 'key'>,
  previousKeys: readonly Pick<KeyVaultKey, 'key'>[] = [],
): Promise<Signer> {
  return createRemoteSigner({
    alg: 'RS256',
    publicKey: toJwk(key),
    previousKeys: previousKeys.map(toJwk),
    signBytes: async(data): Promise<Uint8Array> => (await client.signData('RS256', data)).result,
  });
}
