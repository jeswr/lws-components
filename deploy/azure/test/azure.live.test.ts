import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { constants, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AzureNamedKeyCredential, TableClient } from '@azure/data-tables';
import { ContainerClient, StorageSharedKeyCredential } from '@azure/storage-blob';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testTable } from '../../../packages/gateway/test/tableContract.js';
import { testObjectStore } from '../../../packages/storage/test/objectStoreContract.js';
import { testStorage } from '../../../packages/storage/test/serverContract.js';
import { createAzureTable } from '../src/azureTable.js';
import { createBlobObjectStore } from '../src/blobObjectStore.js';
import { createKeyVaultSigner } from '../src/keyVaultSigner.js';

/** Runs against Azurite, Microsoft's emulator of Azure Storage: run with `npm run test:live`. */
describe.runIf(process.env.LIVE)('Azure Storage', () => {
  // The public credentials that every Azurite instance has
  const name = 'devstoreaccount1';
  const key = 'Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==';
  const client = new TableClient('http://127.0.0.1:18083/devstoreaccount1', 'access', new AzureNamedKeyCredential(name, key), { allowInsecureConnection: true });
  const container = new ContainerClient('http://127.0.0.1:18085/devstoreaccount1/content', new StorageSharedKeyCredential(name, key));
  let azurite: ChildProcess;

  beforeAll(async() => {
    azurite = spawn('npx', [
      '--yes', '--package', 'azurite@3.38.0', 'azurite', '--silent', '--skipApiVersionCheck', '--disableTelemetry',
      '--tablePort', '18083', '--blobPort', '18085', '--queuePort', '18086',
      '--location', mkdtempSync(join(tmpdir(), 'lws-azurite-')),
    ], { detached: true, stdio: 'ignore' });
    for (let i = 0; !await client.createTable().then(async() => container.create()).then(() => true, () => false); i++) {
      if (i > 40) {
        throw new Error('The emulator did not start.');
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  });
  afterAll(() => void process.kill(-azurite.pid!));

  describe('tables', () => testTable(() => createAzureTable(client)));
  describe('blobs', () => testObjectStore(() => createBlobObjectStore(container)));
  describe('storage on blobs and tables', () => testStorage(() => ({ table: createAzureTable(client), objects: createBlobObjectStore(container) })));

  it('refuses values that do not fit instead of cutting them', async() => {
    await expect(createAzureTable(client).put('p', 'k', 'x'.repeat(40_000))).rejects.toThrow('too large');
  });
});

/** Key Vault has no emulator, so this only checks the use of its data formats. */
it('makes valid tokens from the signatures and keys of Key Vault', async() => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const { n, e } = createPublicKey(publicKey.export({ format: 'pem', type: 'spki' })).export({ format: 'jwk' });
  const key = { key: { n: Buffer.from(n!, 'base64url'), e: Buffer.from(e!, 'base64url') }};
  const signer = await createKeyVaultSigner({
    signData: async(algorithm, data) => ({
      algorithm, result: sign('sha256', data as Buffer, { key: privateKey, padding: constants.RSA_PKCS1_PADDING }),
    }),
  }, key);
  const token = await signer.sign({ sub: 'x' }, 'at+jwt');
  await expect(jwtVerify(token, createLocalJWKSet({ keys: [ ...signer.publicKeys ]}))).resolves.toMatchObject({ payload: { sub: 'x' }});
});
