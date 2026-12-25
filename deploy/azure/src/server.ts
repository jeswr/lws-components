import { createServer } from 'node:http';
import { TableClient } from '@azure/data-tables';
import { DefaultAzureCredential } from '@azure/identity';
import { CryptographyClient, KeyClient } from '@azure/keyvault-keys';
import { BlobServiceClient } from '@azure/storage-blob';
import { StoreEnforcement } from '@lws-components/access-grants';
import type { FetchHandler, Signer } from '@lws-components/common';
import { toNodeListener } from '@lws-components/common';
import type { Table } from '@lws-components/gateway';
import { accessFromEnvironment, identityFromEnvironment, log, required } from '@lws-components/gateway';
import { storageFromEnvironment } from '@lws-components/storage';
import { createAzureTable } from './azureTable.js';
import { createBlobObjectStore } from './blobObjectStore.js';
import { createKeyVaultSigner } from './keyVaultSigner.js';

const { env } = process;
const credential = new DefaultAzureCredential();

/** Uses the newest enabled version of the key, and publishes the others until they are disabled. */
async function createSigner(): Promise<Signer> {
  const keys = new KeyClient(required(env, 'KEY_VAULT_URL'), credential);
  const name = required(env, 'SIGNING_KEY_NAME');
  const versions = [];
  for await (const { version, enabled, createdOn } of keys.listPropertiesOfKeyVersions(name)) {
    if (enabled) {
      versions.push({ version, createdOn: createdOn?.getTime() ?? 0 });
    }
  }
  versions.sort((a, b): number => b.createdOn - a.createdOn);
  const [ active, ...previous ] = await Promise.all(versions.map(async({ version }) => keys.getKey(name, { version })));
  if (!active) {
    throw new Error('The signing key has no enabled version.');
  }
  return createKeyVaultSigner(new CryptographyClient(active, credential), active, previous);
}

const openTable = (name: string): Table =>
  createAzureTable(new TableClient(required(env, 'TABLE_URL'), required(env, name), credential));

/** Repeats a task every five minutes. All of these are safe to run in every instance, because their steps can be repeated. */
function maintain(name: string, task: () => Promise<object>): void {
  setInterval((): void => {
    task().then(
      (result): void => log(`${name}-completed`, result),
      (error: unknown): void => log(`${name}-failed`, { reason: String(error) }),
    );
  }, 5 * 60_000).unref();
}

async function createHandler(): Promise<FetchHandler> {
  const table = openTable('TABLE_NAME');
  switch (required(env, 'SERVICE')) {
    case 'identity': return identityFromEnvironment({ env, table, signer: await createSigner() });
    case 'access': {
      const gateway = accessFromEnvironment({
        env,
        table,
        signer: await createSigner(),
        enforcement: (store): StoreEnforcement => new StoreEnforcement(store),
        // Azure Table Storage limits the size of a value
        maxBytes: 24 * 1024,
      });
      maintain('reconcile', gateway.reconcile);
      return gateway.handler;
    }
    case 'storage': {
      const blobs = new BlobServiceClient(required(env, 'BLOB_URL'), credential);
      const storage = storageFromEnvironment({
        env,
        table,
        accessTable: openTable('ACCESS_TABLE_NAME'),
        objects: createBlobObjectStore(blobs.getContainerClient(required(env, 'CONTAINER_NAME'))),
      });
      maintain('sweep', async() => storage.sweep());
      return storage.handler;
    }
    default: throw new Error('SERVICE must be identity, access or storage.');
  }
}

const server = createServer(toNodeListener(await createHandler(), required(env, 'ORIGIN')));
server.listen(Number(env.PORT ?? 8080));
process.on('SIGTERM', (): void => void server.close());
