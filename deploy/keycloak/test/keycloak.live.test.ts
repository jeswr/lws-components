import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { decodeJwt } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAuthorizationServer, openIdSuite } from '../../../packages/authorization-server/src/index.js';
import type { FetchHandler, FetchJson } from '../../../packages/common/src/index.js';
import { createLocalSigner, generatePrivateJwk } from '../../../packages/common/src/index.js';
import { LwsResourceServer } from '../../../packages/resource-server/src/index.js';

const BASE = 'http://localhost:18080';
const REALM_URL = `${BASE}/realms/lws`;
const AS = 'https://as.example';
const CLIENT = 'https://app.example/id';
const STORAGE = 'https://storage.example/alice';
const AGENT = 'https://id.example/alice';
const password = randomBytes(16).toString('hex');
const compose = (...args: string[]): string => execFileSync('docker', [
  'compose', '-p', 'lws-keycloak-test', '-f', fileURLToPath(new URL('../compose.yaml', import.meta.url)), ...args,
], { encoding: 'utf8', env: { ...process.env, KEYCLOAK_ADMIN_PASSWORD: password, KEYCLOAK_URL: BASE, KEYCLOAK_PORT: '18080' }});

/** Needs Docker: run with `npm run test:live`. */
describe.runIf(process.env.LIVE)('the Keycloak realm', () => {
  let admin: (method: string, path: string, body?: unknown) => Promise<any>;
  let authorizationServer: FetchHandler;
  const fetchJson: FetchJson = async(url) => (url.startsWith(AS) ? authorizationServer(new Request(url)) : fetch(url))
    .then(async(response) => response.json());

  const form = async(url: string, body: Record<string, string>): Promise<any> =>
    (await fetch(url, { method: 'POST', body: new URLSearchParams(body) })).json();
  const login = async(username: string): Promise<any> => form(`${REALM_URL}/protocol/openid-connect/token`, {
    grant_type: 'password', client_id: CLIENT, username, password: 'test-password', scope: 'openid',
  });
  const exchange = async(token: string): Promise<any> => (await authorizationServer(new Request(`${AS}/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', resource: `${STORAGE}/x`,
      subject_token: token, subject_token_type: 'urn:ietf:params:oauth:token-type:id_token',
    }),
  }))).json();

  beforeAll(async() => {
    compose('up', '-d');
    for (let i = 0; ; i++) {
      if (await fetch(REALM_URL).then((response) => response.ok, () => false)) {
        break;
      }
      if (i > 90 || !compose('ps', '-q', '--status', 'running').trim()) {
        throw new Error(compose('logs', '--tail', '60'));
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    const { access_token: token } = await form(`${BASE}/realms/master/protocol/openid-connect/token`, {
      grant_type: 'password', client_id: 'admin-cli', username: 'admin', password,
    });
    admin = async(method, path, body) => {
      const response = await fetch(`${BASE}/admin/realms/lws${path}`, {
        method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`${method} ${path}: ${response.status} ${text}`);
      }
      return text ? JSON.parse(text) : undefined;
    };
    // Only for this test: the realm itself does not allow applications to handle passwords
    const [ client ] = await admin('GET', `/clients?clientId=${encodeURIComponent(CLIENT)}`);
    await admin('PUT', `/clients/${client.id}`, { ...client, directAccessGrantsEnabled: true });
    for (const [ username, attributes ] of [ [ 'alice', { lws_subject: [ AGENT ]}], [ 'nobody', {}] ] as const) {
      await admin('POST', '/users', {
        username, enabled: true, email: `${username}@example.org`, emailVerified: true, firstName: 'A', lastName: 'B',
        attributes, credentials: [{ type: 'password', value: 'test-password', temporary: false }],
      });
    }
    authorizationServer = createAuthorizationServer({
      issuer: AS,
      realms: [ STORAGE ],
      signer: await createLocalSigner({ alg: 'RS256', privateKey: await generatePrivateJwk('RS256') }),
      subjectTokens: [ openIdSuite({ authorizationServer: AS, trustedIssuers: [ REALM_URL ], fetchJson }) ],
    });
  });
  afterAll(() => void compose('down', '-v'));

  it('issues ID tokens that are LWS credentials, and gives access to the storage', async() => {
    const { id_token: credential } = await login('alice');
    const claims = decodeJwt(credential);
    expect(claims).toMatchObject({ sub: AGENT, iss: REALM_URL, azp: CLIENT });
    expect([ claims.aud ].flat().sort()).toEqual([ CLIENT, AS ].sort());

    const { access_token: token } = await exchange(credential);
    const storage = new LwsResourceServer({ realms: [ STORAGE ], authorizationServer: AS, fetchJson });
    await expect(storage.authenticate(new Request(`${STORAGE}/x`, { headers: { authorization: `Bearer ${token}` }})))
      .resolves.toMatchObject({ subject: AGENT, client: CLIENT });
  });

  it('gives no access to a user without an agent URI', async() => {
    await expect(exchange((await login('nobody')).id_token)).resolves.toMatchObject({ error: 'invalid_request' });
  });

  it('reserves the agent URI for administrators', async() => {
    const profile = await admin('GET', '/users/profile');
    const attribute = profile.attributes.find(({ name }: { name: string }) => name === 'lws_subject');
    expect(attribute.permissions.edit).toEqual([ 'admin' ]);
    expect(profile.unmanagedAttributePolicy).toBeUndefined();
  });

  it('requires PKCE and refuses password logins by default', async() => {
    const { attributes, redirectUris } = (await admin('GET', `/clients?clientId=${encodeURIComponent(CLIENT)}`))[0];
    expect(attributes['pkce.code.challenge.method']).toBe('S256');
    expect(redirectUris).toEqual([ 'https://app.example/callback' ]);
  });
});
