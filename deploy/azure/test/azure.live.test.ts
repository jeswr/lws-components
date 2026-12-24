import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { constants, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AzureNamedKeyCredential, TableClient } from '@azure/data-tables';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testTable } from '../../../packages/gateway/test/tableContract.js';
import { createAzureTable } from '../src/azureTable.js';
import { createKeyVaultSigner } from '../src/keyVaultSigner.js';

/** Runs against Azurite, Microsoft's emulator of Azure Storage: run with `npm run test:live`. */
describe.runIf(process.env.LIVE)('Azure Table Storage', () => {
  // The public credentials that every Azurite instance has
  const credential = new AzureNamedKeyCredential(
    'devstoreaccount1',
    'Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==',
  );
  const client = new TableClient('http://127.0.0.1:18083/devstoreaccount1', 'access', credential, { allowInsecureConnection: true });
  let azurite: ChildProcess;

  beforeAll(async() => {
    azurite = spawn('npx', [
      '--yes', '--package', 'azurite@3.38.0', 'azurite-table', '--tablePort', '18083', '--silent',
      '--location', mkdtempSync(join(tmpdir(), 'lws-azurite-')),
    ], { detached: true, stdio: 'ignore' });
    for (let i = 0; !await client.createTable().then(() => true, () => false); i++) {
      if (i > 40) {
        throw new Error('The emulator did not start.');
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  });
  afterAll(() => void process.kill(-azurite.pid!));

  testTable(() => createAzureTable(client));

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
