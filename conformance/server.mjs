// Starts the access service and the storage server on this machine, in memory, for conformance tests.
// They are put together by the same functions as the deployments. Only the parts that a cloud provides are replaced.
import { createServer } from 'node:http';
import { StoreEnforcement } from '@lws-components/access-grants';
import { createLocalSigner, toNodeListener } from '@lws-components/common';
import { accessFromEnvironment, createMemoryTable, createStorageDirectory } from '@lws-components/gateway';
import { createMemoryObjectStore, storageFromEnvironment } from '@lws-components/storage';

/** The deployed services refuse to fetch from private addresses. The tests host identity documents on this machine. */
async function fetchLocalJson(url) {
  if (new URL(url).hostname !== '127.0.0.1') {
    throw new Error('The conformance server only fetches from this machine.');
  }
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
  if (response.status !== 200) {
    throw new Error(`Unexpected status ${response.status}.`);
  }
  return response.json();
}

async function listen(port, createHandler) {
  const origin = `http://127.0.0.1:${port}`;
  const server = createServer(toNodeListener(await createHandler(origin), origin));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return server;
}

/** Returns the URI of a storage that `owner` controls, and a function that stops the servers. */
export async function startServers({ accessPort, storagePort, privateKey, owner }) {
  const access = `http://127.0.0.1:${accessPort}`;
  const storage = `http://127.0.0.1:${storagePort}/alice`;
  const table = createMemoryTable();
  await createStorageDirectory(table).put({ uri: storage, controllers: [ owner ]});
  const signer = await createLocalSigner({ alg: 'ES256', privateKey });

  const servers = [
    await listen(accessPort, (origin) => accessFromEnvironment({
      env: { ORIGIN: origin, ACCEPT_ANY_ISSUER: 'true' },
      table,
      signer,
      fetchJson: fetchLocalJson,
      enforcement: (store) => new StoreEnforcement(store),
    }).handler),
    await listen(storagePort, () => storageFromEnvironment({
      env: { AUTHORIZATION_SERVER: access },
      accessTable: table,
      table: createMemoryTable(),
      objects: createMemoryObjectStore(),
      fetchJson: fetchLocalJson,
      // Small, so that the tests about pages apply
      pageSize: 4,
    }).handler),
  ];
  return {
    access,
    storage,
    stop: () => servers.forEach((server) => {
      server.close();
      server.closeAllConnections();
    }),
  };
}
