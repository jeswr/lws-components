import type { FetchHandler, FetchJson, Signer } from '@lws-components/common';
import { createLocalSigner, generatePrivateJwk, json } from '@lws-components/common';
import { beforeAll, describe, expect, it } from 'vitest';
import { StoreEnforcement } from '../../access-grants/src/index.js';
import { accessFromEnvironment, createMemoryTable, createStorageDirectory, identityFromEnvironment } from '../src/index.js';
import { runScenario } from './scenario.js';
import { testTable } from './tableContract.js';

describe('the memory table', () => testTable(createMemoryTable));

describe('the storage directory', () => {
  it('finds the most specific storage, and nothing next to it', async() => {
    const directory = createStorageDirectory(createMemoryTable());
    for (const uri of [ 'https://s.example/a', 'https://s.example/a/b/', 'https://t.example/' ]) {
      await directory.put({ uri, controllers: []});
    }
    const find = async(url: string): Promise<string | undefined> => (await directory.find(url))?.uri;
    await expect(find('https://s.example/a')).resolves.toBe('https://s.example/a');
    await expect(find('https://s.example/a/x/y/z/1/2/3')).resolves.toBe('https://s.example/a');
    await expect(find('https://s.example/a/b/c')).resolves.toBe('https://s.example/a/b/');
    await expect(find('https://s.example/a/b')).resolves.toBe('https://s.example/a');
    await expect(find('https://s.example/ab')).resolves.toBeUndefined();
    await expect(find('https://s.example/')).resolves.toBeUndefined();
    await expect(find('https://t.example/x?y')).resolves.toBe('https://t.example/');
    await expect(find('https://t.example.evil/')).resolves.toBeUndefined();
    await expect(find('nonsense')).resolves.toBeUndefined();
  });
});

describe('services configured from the environment', () => {
  const [ IDP, IDENTITY, ACCESS ] = [ 'https://idp.example/tenant', 'https://id.example', 'https://access.example' ];
  const clients = { manager: 'https://manager.example/id', reader: 'https://reader.example/id' };
  const table = createMemoryTable();
  const hosts: Record<string, FetchHandler> = {};
  let idp: Signer;
  const send: FetchHandler = async(request) => hosts[new URL(request.url).origin]!(request);
  const fetchJson: FetchJson = async(url) => (await send(new Request(url))).json();
  const idToken = async(user: string, app: string, claims = {}): Promise<string> => {
    const iat = Math.floor(Date.now() / 1000);
    // Like Microsoft Entra: another sub in every application, and the same oid
    return idp.sign({ iss: IDP, sub: `${user}-${app}`, oid: user, tid: 'tenant', aud: app, iat, exp: iat + 60, ...claims }, 'JWT');
  };

  beforeAll(async() => {
    const signer = async(): Promise<Signer> => createLocalSigner({ alg: 'RS256', privateKey: await generatePrivateJwk('RS256') });
    idp = await signer();
    hosts['https://idp.example'] = async(request) => json(request.url.endsWith('/jwks') ?
      { keys: idp.publicKeys } :
      { issuer: IDP, jwks_uri: 'https://idp.example/jwks' });
    hosts[IDENTITY] = identityFromEnvironment({ table, signer: await signer(), fetchJson, env: {
      ORIGIN: IDENTITY,
      IDENTITY_PROVIDERS: JSON.stringify([{ issuer: IDP, clients, accountClaim: 'oid', requiredClaims: { tid: 'tenant' }}]),
    }});
    hosts[ACCESS] = accessFromEnvironment({
      table, signer: await signer(), fetchJson, env: { ORIGIN: ACCESS, TRUSTED_ISSUERS: IDENTITY },
      enforcement: (store) => new StoreEnforcement(store),
    }).handler;
  });

  it('support the complete scenario', async() => {
    await runScenario({ identityOrigin: IDENTITY, accessOrigin: ACCESS, send, table, idToken, clients });
  });

  it('refuse tokens without the account claim or with other required claims', async() => {
    for (const claims of [{ oid: undefined }, { oid: 7 }, { tid: 'other' }, { tid: undefined }]) {
      const response = await send(new Request(`${IDENTITY}/token`, { method: 'POST', body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', audience: ACCESS,
        subject_token: await idToken('owner', 'manager', claims),
        subject_token_type: 'urn:ietf:params:oauth:token-type:id_token',
        requested_token_type: 'urn:ietf:params:oauth:token-type:id_token',
      }) }));
      expect(response.status).toBe(400);
    }
  });

  it('fail to start without their configuration', () => {
    expect(() => identityFromEnvironment({ env: { ORIGIN: IDENTITY }, table, signer: idp })).toThrow('IDENTITY_PROVIDERS');
    expect(() => identityFromEnvironment({ env: { ORIGIN: IDENTITY, IDENTITY_PROVIDERS: '[]' }, table, signer: idp })).toThrow();
  });
});
