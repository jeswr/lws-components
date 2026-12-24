import { createServer } from 'node:http';
import { TableClient } from '@azure/data-tables';
import { DefaultAzureCredential } from '@azure/identity';
import { CryptographyClient, KeyClient } from '@azure/keyvault-keys';
import { StoreEnforcement } from '@lws-components/access-grants';
import type { FetchHandler, Signer } from '@lws-components/common';
import { toNodeListener } from '@lws-components/common';
import { accessFromEnvironment, identityFromEnvironment, log, required } from '@lws-components/gateway';
import { createAzureTable } from './azureTable.js';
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

const table = createAzureTable(new TableClient(required(env, 'TABLE_URL'), required(env, 'TABLE_NAME'), credential));
const parts = { env, table, signer: await createSigner() };

let handler: FetchHandler;
if (required(env, 'SERVICE') === 'identity') {
  handler = identityFromEnvironment(parts);
} else {
  const gateway = accessFromEnvironment({
    ...parts,
    enforcement: (store): StoreEnforcement => new StoreEnforcement(store),
    // Azure Table Storage limits the size of a value
    maxBytes: 24 * 1024,
  });
  ({ handler } = gateway);
  // Safe to run in every instance, because all steps can be repeated
  setInterval((): void => {
    gateway.reconcile().then(
      (result): void => log('reconciled', result),
      (error: unknown): void => log('reconcile-failed', { reason: String(error) }),
    );
  }, 5 * 60_000).unref();
}

const server = createServer(toNodeListener(handler, required(env, 'ORIGIN')));
server.listen(Number(env.PORT ?? 8080));
process.on('SIGTERM', (): void => void server.close());
