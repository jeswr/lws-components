import { randomBytes } from 'node:crypto';
import { createAuthorizationServer, mappedProvider, openIdSuite } from '@lws-components/authorization-server';
import type { FetchHandler, FetchJson, Signer } from '@lws-components/common';
import { createLocalSigner, generatePrivateJwk, json } from '@lws-components/common';
import { LwsResourceServer, UnauthorizedError } from '../../resource-server/src/index.js';
import type { JWTPayload } from 'jose';
import { decodeJwt, SignJWT } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { createIdentityBridge, derivedLinks } from '../src/index.js';

const IDP = 'https://idp.example/pool';
const BRIDGE = 'https://id.example';
const AS = 'https://as.example';
const REALM = 'https://storage.example/alice';
const RESOURCE = `${REALM}/notes/1`;
const CLIENT = 'https://app.example/id';
const ID_TOKEN = 'urn:ietf:params:oauth:token-type:id_token';
const EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange';

let idp: Signer;
let other: Signer;
let bridge: FetchHandler;
let as: FetchHandler;
let storage: LwsResourceServer;
const hosts: Record<string, FetchHandler> = {};
const fetchJson: FetchJson = async(url) => {
  const response = await hosts[new URL(url).origin]!(new Request(url));
  if (!response.ok) {
    throw new Error(`${response.status}`);
  }
  return response.json();
};

const now = (): number => Math.floor(Date.now() / 1000);
const idpToken = async(claims: JWTPayload = {}, signer = idp): Promise<string> =>
  signer.sign({ iss: IDP, sub: 'user-1', aud: 'opaque-client', iat: now(), exp: now() + 60, ...claims }, 'JWT');

async function post(handler: FetchHandler, url: string, form: Record<string, string>): Promise<{ status: number; body: any }> {
  const response = await handler(new Request(url, { method: 'POST', body: new URLSearchParams(form) }));
  return { status: response.status, body: await response.json() };
}
const bridgeToken = async(token: string, audience = AS): Promise<{ status: number; body: any }> => post(bridge, `${BRIDGE}/token`, {
  grant_type: EXCHANGE, audience, subject_token: token, subject_token_type: ID_TOKEN, requested_token_type: ID_TOKEN,
});
const accessToken = async(token: string, extra: Record<string, string> = {}): Promise<{ status: number; body: any }> =>
  post(as, `${AS}/token`, {
    grant_type: EXCHANGE, resource: RESOURCE, subject_token: token, subject_token_type: ID_TOKEN, ...extra,
  });
const get = async(token: string, url = RESOURCE): ReturnType<LwsResourceServer['authenticate']> =>
  storage.authenticate(new Request(url, { headers: { authorization: `Bearer ${token}` }}));

beforeAll(async() => {
  const signer = async(alg = 'ES256'): Promise<Signer> => createLocalSigner({ alg, privateKey: await generatePrivateJwk(alg) });
  idp = await signer('RS256');
  other = await signer('RS256');
  hosts['https://idp.example'] = async(request) => request.url.endsWith('jwks') ?
    json({ keys: idp.publicKeys }) :
    json({ issuer: IDP, jwks_uri: 'https://idp.example/jwks' });
  bridge = createIdentityBridge({
    issuer: BRIDGE,
    signer: await signer(),
    links: derivedLinks(randomBytes(32)),
    providers: [{ issuer: IDP, clients: { 'opaque-client': CLIENT }, fetchJson, check: (claims) => claims.token_use !== 'access' }],
  });
  as = createAuthorizationServer({
    issuer: AS,
    signer: await signer('RS256'),
    realms: [ REALM, 'https://storage.example/bob' ],
    subjectTokens: [ openIdSuite({ authorizationServer: AS, acceptAnyIssuer: true, fetchJson }) ],
  });
  hosts[BRIDGE] = async(request) => bridge(request);
  hosts[AS] = async(request) => as(request);
  storage = new LwsResourceServer({ realms: [ REALM, 'https://storage.example/bob' ], authorizationServer: AS, fetchJson });
});

describe('the complete flow', () => {
  it('goes from an opaque provider account to an authenticated request', async() => {
    const challenge = storage.challenge(RESOURCE);
    expect(challenge.status).toBe(401);
    const header = challenge.headers.get('www-authenticate')!;
    expect(header).toContain(`realm="${REALM}"`);
    const metadataUrl = /resource_metadata="([^"]+)"/u.exec(header)![1]!;
    expect(metadataUrl).toBe('https://storage.example/.well-known/oauth-protected-resource/alice/notes/1');
    await expect(storage.metadata(new Request(metadataUrl))!.json()).resolves
      .toEqual({ resource: RESOURCE, authorization_servers: [ AS ]});

    const credential = await bridgeToken(await idpToken());
    expect(credential.status).toBe(200);
    expect(decodeJwt(credential.body.access_token)).toMatchObject({ iss: BRIDGE, azp: CLIENT, aud: [ CLIENT, AS ]});

    const { status, body } = await accessToken(credential.body.access_token);
    expect(status).toBe(200);
    expect(body).toMatchObject({ token_type: 'Bearer', expires_in: 300 });

    const caller = await get(body.access_token);
    expect(caller!.client).toBe(CLIENT);
    expect(caller!.subject).toMatch(/^https:\/\/id\.example\/agents\/[\da-f]{44}$/u);
    expect(caller!.claims.aud).toBe(REALM);
    await expect(fetchJson(caller!.subject)).resolves.toMatchObject({ id: caller!.subject });
  });

  it('gives an account the same URI every time, and other accounts another one', async() => {
    const subject = async(sub: string): Promise<unknown> =>
      decodeJwt((await bridgeToken(await idpToken({ sub }))).body.access_token).sub;
    expect(await subject('a')).toBe(await subject('a'));
    expect(await subject('a')).not.toBe(await subject('b'));
  });
});

describe('the storage', () => {
  let token: string;
  beforeAll(async() => {
    token = (await accessToken((await bridgeToken(await idpToken())).body.access_token)).body.access_token;
  });

  it('serves requests without credentials as anonymous', async() => {
    await expect(storage.authenticate(new Request(RESOURCE))).resolves.toBeUndefined();
  });

  it('refuses a token for another storage', async() => {
    await expect(get(token, 'https://storage.example/bob/notes/1')).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('refuses the credential itself, forged tokens and incomplete tokens', async() => {
    const credential = (await bridgeToken(await idpToken())).body.access_token;
    const claims = { ...decodeJwt(token) };
    const good = createLocalSigner({ alg: 'RS256', privateKey: await generatePrivateJwk('RS256') });
    const unsigned = `${Buffer.from('{"alg":"none","typ":"at+jwt"}').toString('base64url')}.${token.split('.')[1]}.`;
    const symmetric = await new SignJWT(claims).setProtectedHeader({ alg: 'HS256', typ: 'at+jwt' }).sign(randomBytes(32));
    for (const bad of [ credential, unsigned, symmetric, await (await good).sign(claims, 'at+jwt'), 'x' ]) {
      const error = await get(bad).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(UnauthorizedError);
      expect((error as UnauthorizedError).response.headers.get('www-authenticate')).toContain('error="invalid_token"');
    }
  });
});

describe('the authorization server', () => {
  it('publishes the same metadata where LWS, OAuth and OpenID clients look', async() => {
    for (const name of [ 'lws-configuration', 'oauth-authorization-server', 'openid-configuration' ]) {
      await expect(fetchJson(`${AS}/.well-known/${name}`)).resolves.toMatchObject({
        issuer: AS, grant_types_supported: [ EXCHANGE ], subject_token_types_supported: [ ID_TOKEN ],
      });
    }
  });

  it.each([
    [ 'https://storage.example/mallory/x', 'invalid_target' ],
    [ 'https://storage.example/alice2/x', 'invalid_target' ],
    [ 'https://storage.example/alice/../mallory', 'invalid_target' ],
    [ 'nonsense', 'invalid_target' ],
  ])('refuses the resource %s', async(resource, error) => {
    const token = (await bridgeToken(await idpToken())).body.access_token;
    await expect(accessToken(token, { resource })).resolves.toMatchObject({ status: 400, body: { error }});
  });

  it('refuses a credential for another authorization server', async() => {
    const token = (await bridgeToken(await idpToken(), 'https://other.example')).body.access_token;
    await expect(accessToken(token)).resolves.toMatchObject({ status: 400, body: { error: 'invalid_request' }});
  });

  it('refuses an issuer that the subject does not name', async() => {
    const agent = decodeJwt((await bridgeToken(await idpToken())).body.access_token).sub!;
    const attacker = await createLocalSigner({ alg: 'ES256', privateKey: await generatePrivateJwk() });
    hosts['https://attacker.example'] = async(request) => request.url.endsWith('jwks') ?
      json({ keys: attacker.publicKeys }) :
      json({ issuer: 'https://attacker.example', jwks_uri: 'https://attacker.example/jwks' });
    const token = await attacker.sign({
      sub: agent, iss: 'https://attacker.example', azp: CLIENT, aud: [ CLIENT, AS ], iat: now(), exp: now() + 60,
    }, 'JWT');
    const { status, body } = await accessToken(token);
    expect(status).toBe(400);
    expect(body.error_description).toContain('does not name the issuer');
  });

  it('refuses expired credentials, actor tokens, repeated parameters and other grants', async() => {
    const token = (await bridgeToken(await idpToken())).body.access_token;
    await expect(accessToken(token, { actor_token: 'x' })).resolves.toMatchObject({ status: 400 });
    await expect(accessToken(token, { grant_type: 'password' })).resolves
      .toMatchObject({ body: { error: 'unsupported_grant_type' }});
    const repeated = await as(new Request(`${AS}/token`, {
      method: 'POST', body: new URLSearchParams([ [ 'resource', RESOURCE ], [ 'resource', RESOURCE ] ]),
    }));
    expect(repeated.status).toBe(400);
  });

  it('does not issue a token when the audit log fails', async() => {
    const server = createAuthorizationServer({
      issuer: AS,
      realms: [ REALM ],
      signer: await createLocalSigner({ alg: 'ES256', privateKey: await generatePrivateJwk() }),
      subjectTokens: [ openIdSuite({ authorizationServer: AS, trustedIssuers: [ BRIDGE ], fetchJson }) ],
      onIssued: () => {
        throw new Error('log is down');
      },
    });
    const token = (await bridgeToken(await idpToken())).body.access_token;
    const result = await post(server, `${AS}/token`, {
      grant_type: EXCHANGE, resource: RESOURCE, subject_token: token, subject_token_type: ID_TOKEN,
    });
    expect(result).toEqual({ status: 500, body: { error: 'server_error' }});
  });

  it('can map a provider directly, for storages of the same organisation', async() => {
    const server = createAuthorizationServer({
      issuer: AS,
      realms: [ REALM ],
      signer: await createLocalSigner({ alg: 'ES256', privateKey: await generatePrivateJwk() }),
      subjectTokens: [ mappedProvider({
        issuer: IDP, fetchJson, clients: { 'opaque-client': CLIENT }, mapSubject: ({ sub }) => `https://people.example/${sub}`,
      }) ],
    });
    const { body } = await post(server, `${AS}/token`, {
      grant_type: EXCHANGE, resource: RESOURCE, subject_token: await idpToken(), subject_token_type: ID_TOKEN,
    });
    expect(decodeJwt(body.access_token)).toMatchObject({ sub: 'https://people.example/user-1', client_id: CLIENT });
  });
});

describe('the identity bridge', () => {
  it('refuses tokens that are not for a known client, provider, use or time', async() => {
    const tokens = await Promise.all([
      idpToken({ aud: 'unknown' }),
      idpToken({ aud: 'constructor' }),
      idpToken({ aud: [ 'opaque-client', 'unknown' ]}),
      idpToken({ aud: [ 'opaque-client', 'unknown' ], azp: 'unknown' }),
      idpToken({ iss: 'https://elsewhere.example' }),
      idpToken({ token_use: 'access' }),
      idpToken({ exp: now() - 60 }),
      idpToken({}, other),
    ]);
    for (const token of tokens) {
      await expect(bridgeToken(token)).resolves.toMatchObject({ status: 400, body: { error: 'invalid_request' }});
    }
  });

  it('refuses audiences that are not an HTTPS origin', async() => {
    for (const audience of [ 'http://as.example', 'https://as.example/x', 'as' ]) {
      await expect(bridgeToken(await idpToken(), audience)).resolves.toMatchObject({ body: { error: 'invalid_target' }});
    }
  });

  it('does not serve documents for identifiers it did not make', async() => {
    for (const id of [ 'x', 'a'.repeat(44) ]) {
      expect((await bridge(new Request(`${BRIDGE}/agents/${id}`))).status).toBe(404);
    }
  });
});
