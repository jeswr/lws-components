import { randomUUID } from 'node:crypto';
import type { FetchHandler, FetchJson } from '@lws-components/common';
import { expect } from 'vitest';
import type { StorageServer } from '../../storage/src/index.js';
import { createMemoryObjectStore, storageFromEnvironment } from '../../storage/src/index.js';
import type { Table } from '../src/index.js';
import { createMemoryTable, createStorageDirectory } from '../src/index.js';

const EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange';
const ID_TOKEN = 'urn:ietf:params:oauth:token-type:id_token';

export interface Deployment {
  identityOrigin: string;
  accessOrigin: string;
  /** Sends a request to a service of the deployment. */
  send: FetchHandler;
  table: Table;
  /** ID tokens of the existing provider. */
  idToken: (user: 'owner' | 'guest', app: 'manager' | 'reader') => Promise<string>;
  clients: { manager: string; reader: string };
  /** The storage server of the deployment. By default, one that keeps its content in memory. */
  storage?: { origin: string; server: StorageServer };
}

/**
 * What a deployment is for, from sign-in to revocation: a guest asks for access to a storage, its owner grants it,
 * the guest reads, and the owner revokes the access.
 */
export async function runScenario(deployment: Deployment): Promise<void> {
  const { identityOrigin, accessOrigin, send, table, idToken, clients } = deployment;
    const fetchJson: FetchJson = async(url) => (await send(new Request(url))).json();

  const { origin, server } = deployment.storage ?? {
    origin: 'https://storage.example',
    server: storageFromEnvironment({
      env: { AUTHORIZATION_SERVER: accessOrigin },
      accessTable: table, table: createMemoryTable(), objects: createMemoryObjectStore(), fetchJson,
    }),
  };
  const storage = `${origin}/${randomUUID()}`;

  const post = async(url: string, form: Record<string, string>): Promise<any> => {
    const response = await send(new Request(url, { method: 'POST', body: new URLSearchParams({ grant_type: EXCHANGE, ...form }) }));
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json();
  };
  const credential = async(user: 'owner' | 'guest', app: 'manager' | 'reader'): Promise<string> =>
    (await post(`${identityOrigin}/token`, {
      audience: accessOrigin, subject_token: await idToken(user, app), subject_token_type: ID_TOKEN, requested_token_type: ID_TOKEN,
    })).access_token;
  const accessToken = async(user: 'owner' | 'guest', app: 'manager' | 'reader', resource: string): Promise<string> =>
    (await post(`${accessOrigin}/token`, { resource, subject_token: await credential(user, app), subject_token_type: ID_TOKEN }))
      .access_token;
  const claims = (token: string): any => JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());

  const owner = claims(await credential('owner', 'manager')).sub as string;
  const guest = claims(await credential('guest', 'reader')).sub as string;
  expect(owner).not.toBe(guest);
  await expect(fetchJson(owner)).resolves.toMatchObject({ id: owner });

  const directory = createStorageDirectory(table);
  await directory.put({ uri: storage, controllers: [ owner ], clients: [ clients.manager ]});

  const atStorage = async(token: string, method: string, url: string, body?: string, headers = {}): Promise<Response> =>
    server.handler(new Request(url, { method, body, headers: { ...headers, authorization: `Bearer ${token}` }}));
  const ownerStorageToken = await accessToken('owner', 'manager', storage);
  const folder = await atStorage(ownerStorageToken, 'POST', `${storage}/root/`, undefined, {
    slug: 'notes', link: '<https://www.w3.org/ns/lws#Container>; rel="type"',
  });
  expect(folder.status, await folder.clone().text()).toBe(201);
  const created = await atStorage(ownerStorageToken, 'POST', folder.headers.get('location')!, 'Hello', { 'content-type': 'text/plain' });
  expect(created.status, await created.clone().text()).toBe(201);
  const note = created.headers.get('location')!;

  const read = async(token: string): Promise<string | number> => {
    const response = await atStorage(token, 'GET', note);
    return response.ok ? response.text() : response.status;
  };
  const guestStorageToken = await accessToken('guest', 'reader', note);
  await expect(read(guestStorageToken)).resolves.toBe(403);

  const call = async(user: 'owner' | 'guest', app: 'manager' | 'reader', method: string, url: string, body?: object) =>
    send(new Request(url, {
      method,
      headers: { 'authorization': `Bearer ${await accessToken(user, app, url)}`, 'content-type': 'application/ld+json' },
      body: body && JSON.stringify(body),
    }));
  const document = (type: 'Request' | 'Grant'): object => ({
    '@context': [ 'https://www.w3.org/ns/lws/v1', 'https://www.w3.org/ns/lws/odrl/v1' ],
    'type': [ `Access${type}` ],
    storage,
    'access': [{
      type: type === 'Grant' ? 'Agreement' : 'Request',
      profile: 'https://www.w3.org/TR/lws10-odrl-profile/',
      permission: [{
        ...type === 'Grant' ? { assigner: owner } : {},
        assignee: guest,
        action: [ 'read' ],
        target: { type: 'AssetCollection', source: folder.headers.get('location') },
        constraint: [{ leftOperand: 'client', operator: 'eq', rightOperand: clients.reader }],
      }],
    }],
  });

  expect((await send(new Request(`${accessOrigin}/grants/`))).status).toBe(401);
  // A token for the storage is not a token for the access endpoints
  expect((await send(new Request(`${accessOrigin}/grants/`, { headers: { authorization: `Bearer ${guestStorageToken}` }}))).status)
    .toBe(401);

  const requested = await call('guest', 'reader', 'POST', `${accessOrigin}/requests/`, document('Request'));
  expect(requested.status, await requested.clone().text()).toBe(201);
  const seen = await (await call('owner', 'manager', 'GET', `${accessOrigin}/requests/`)).json() as { items: { id: string }[] };
  expect(seen.items.map(({ id }) => id)).toEqual([ requested.headers.get('location') ]);

  // The guest can not grant access, and neither can the owner with another application
  expect((await call('guest', 'reader', 'POST', `${accessOrigin}/grants/`, document('Grant'))).status).toBe(403);
  expect((await call('owner', 'reader', 'POST', `${accessOrigin}/grants/`, document('Grant'))).status).toBe(403);
  const granted = await call('owner', 'manager', 'POST', `${accessOrigin}/grants/`, document('Grant'));
  expect(granted.status, await granted.clone().text()).toBe(201);
  const grant = granted.headers.get('location')!;

  await expect(read(guestStorageToken)).resolves.toBe('Hello');
  await expect(read(await accessToken('guest', 'manager', note))).resolves.toBe(403);

  expect((await atStorage(guestStorageToken, 'DELETE', note)).status).toBe(403);

  expect((await call('guest', 'reader', 'DELETE', grant)).status).toBe(403);
  expect((await call('owner', 'manager', 'DELETE', grant)).status).toBe(204);
  await expect(read(guestStorageToken)).resolves.toBe(403);
}
