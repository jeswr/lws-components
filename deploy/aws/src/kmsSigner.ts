import { createPublicKey } from 'node:crypto';
import type { KMSClient } from '@aws-sdk/client-kms';
import { GetPublicKeyCommand, SignCommand } from '@aws-sdk/client-kms';
import type { Signer } from '@lws-components/common';
import { createRemoteSigner } from '@lws-components/common';
import type { JWK } from 'jose';

/** Signs with an RSA key in AWS KMS. RSA, because the JWT authorizer of API Gateway supports nothing else. */
export async function createKmsSigner(
  client: KMSClient,
  keyId: string,
  previousKeyIds: readonly string[] = [],
): Promise<Signer> {
  const publicKey = async(id: string): Promise<JWK> => {
    const { PublicKey } = await client.send(new GetPublicKeyCommand({ KeyId: id }));
    return createPublicKey({ key: Buffer.from(PublicKey!), format: 'der', type: 'spki' }).export({ format: 'jwk' }) as JWK;
  };
  return createRemoteSigner({
    alg: 'RS256',
    publicKey: await publicKey(keyId),
    previousKeys: await Promise.all(previousKeyIds.map(publicKey)),
    signBytes: async(data): Promise<Uint8Array> => {
      const { Signature } = await client.send(new SignCommand({
        KeyId: keyId, Message: data, MessageType: 'RAW', SigningAlgorithm: 'RSASSA_PKCS1_V1_5_SHA_256',
      }));
      return Signature!;
    },
  });
}
