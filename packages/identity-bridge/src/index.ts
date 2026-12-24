import { createHmac } from 'node:crypto';
import type { VerifiedSubject, SubjectTokenVerifier } from '@lws-components/authorization-server';
import { invalidSubjectToken, mappedProvider } from '@lws-components/authorization-server';
import type { MappedProviderOptions } from '@lws-components/authorization-server';
import type { FetchHandler, Signer } from '@lws-components/common';
import {
  GRANT_TYPE_TOKEN_EXCHANGE, json, LWS_OPENID_PROVIDER, OAuthError, oauthErrorResponse, parseHttpUrl, readForm,
  TOKEN_TYPE_ID_TOKEN,
} from '@lws-components/common';
import { decodeJwt } from 'jose';

/** Links accounts at existing providers to the last path segment of an agent URI. */
export interface AccountLinks {
  /** Returns the same identifier for the same account every time, or undefined to refuse the account. */
  identifierFor: (issuer: string, subject: string) => Promise<string | undefined>;
  /** Whether an identifier belongs to an agent. */
  exists: (identifier: string) => Promise<boolean>;
}

/**
 * Derives identifiers from the account with a secret, so no database is needed.
 *
 * The secret must be kept for as long as the identifiers are in use: with another secret, every user gets a new URI
 * and loses their grants. Moving a user to another provider needs a database, so use that if you expect it.
 */
export function derivedLinks(secret: Uint8Array): AccountLinks {
  if (secret.byteLength < 32) {
    throw new Error('The secret must have at least 32 bytes.');
  }
  const mac = (...parts: string[]): Buffer =>
    createHmac('sha256', secret).update(JSON.stringify(parts)).digest();
  const check = (id: string): string => mac('check', id).subarray(0, 6).toString('hex');
  return {
    identifierFor: async(issuer, subject): Promise<string> => {
      const id = mac('account', issuer, subject).subarray(0, 16).toString('hex');
      return `${id}${check(id)}`;
    },
    // The last part proves that this bridge made the identifier, so documents are not served for invented ones
    exists: async(identifier): Promise<boolean> =>
      /^[\da-f]{44}$/u.test(identifier) && identifier.slice(32) === check(identifier.slice(0, 32)),
  };
}

export interface BridgedProvider extends Omit<MappedProviderOptions, 'mapSubject'> {
  /**
   * Claim that identifies the account, `sub` by default. Set it to `oid` for Microsoft Entra:
   * the `sub` of Entra differs per application, so a user would be another agent in every application.
   */
  accountClaim?: string;
}

export interface IdentityBridgeOptions {
  /** Issuer identifier: an origin. Agent URIs are created below it. */
  issuer: string;
  providers: readonly BridgedProvider[];
  links: AccountLinks;
  signer: Signer;
  /** Authorization servers that credentials may be issued for. Defaults to any HTTPS origin. */
  allowAudience?: (authorizationServer: string) => boolean;
  lifetimeSeconds?: number;
  onIssued?: (event: VerifiedSubject & { audience: string }) => Promise<void> | void;
  onRefused?: (error: unknown) => void;
}

/**
 * Turns ID tokens of an existing provider into LWS authentication credentials.
 *
 * - `POST /token` exchanges an ID token of the provider for one with an agent URI as subject, for the authorization
 *   server in the `audience` parameter.
 * - `GET /agents/:id` returns the controlled identifier document of an agent.
 * - `GET /.well-known/openid-configuration` and `GET /jwks` let any authorization server verify the credentials.
 */
export function createIdentityBridge(options: IdentityBridgeOptions): FetchHandler {
  const { issuer, links, signer, lifetimeSeconds = 300 } = options;
  if (parseHttpUrl(issuer)?.origin !== issuer) {
    throw new Error('The issuer must be an origin, such as https://id.example, without a trailing slash.');
  }
  const allowAudience = options.allowAudience ??
    ((audience: string): boolean => audience.startsWith('https://') && parseHttpUrl(audience)?.origin === audience);
  const verifiers = options.providers.map((provider): SubjectTokenVerifier => mappedProvider({
    ...provider,
    mapSubject: async(claims): Promise<string | undefined> => {
      const account = claims[provider.accountClaim ?? 'sub'];
      const id = typeof account === 'string' && account ? await links.identifierFor(provider.issuer, account) : undefined;
      return id && `${issuer}/agents/${id}`;
    },
  }));

  async function exchange(request: Request): Promise<Response> {
    const form = await readForm(request);
    if (form.get('grant_type') !== GRANT_TYPE_TOKEN_EXCHANGE) {
      throw new OAuthError('unsupported_grant_type', 'Only token exchange is supported.');
    }
    const [ audience, token ] = [ form.get('audience'), form.get('subject_token') ];
    if (!audience || !token || form.get('subject_token_type') !== TOKEN_TYPE_ID_TOKEN ||
      form.get('requested_token_type') !== TOKEN_TYPE_ID_TOKEN) {
      throw new OAuthError(
        'invalid_request',
        'audience and subject_token are required, and both token types must be ID tokens.',
      );
    }
    if (!allowAudience(audience)) {
      throw new OAuthError('invalid_target', 'Credentials are not issued for that authorization server.');
    }
    let agent: VerifiedSubject;
    try {
      const claims = decodeJwt(token);
      const verifier = verifiers.find((entry): boolean => entry.accepts(claims));
      if (!verifier) {
        throw invalidSubjectToken('its issuer is not accepted.');
      }
      agent = await verifier.verify(token);
    } catch (error: unknown) {
      options.onRefused?.(error);
      throw error instanceof OAuthError ? error : invalidSubjectToken('verification failed.');
    }
    const iat = Math.floor(Date.now() / 1000);
    const credential = await signer.sign({
      sub: agent.subject, iss: issuer, azp: agent.client, aud: [ agent.client, audience ], iat, exp: iat + lifetimeSeconds,
    }, 'JWT');
    await options.onIssued?.({ ...agent, audience });
    // RFC 8693 returns every kind of token in access_token. N_A says that it is not an access token.
    return json(
      { access_token: credential, issued_token_type: TOKEN_TYPE_ID_TOKEN, token_type: 'N_A', expires_in: lifetimeSeconds },
      { headers: { 'cache-control': 'no-store' }},
    );
  }

  async function agentDocument(id: string): Promise<Response> {
    if (!await links.exists(id)) {
      return json({ error: 'not_found' }, { status: 404 });
    }
    const uri = `${issuer}/agents/${id}`;
    return json({
      '@context': [ 'https://www.w3.org/ns/cid/v1' ],
      id: uri,
      service: [{ type: LWS_OPENID_PROVIDER, serviceEndpoint: issuer }],
    }, { headers: { 'content-type': 'application/cid', 'cache-control': 'public, max-age=300' }});
  }

  async function route(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204 });
    }
    if (request.method === 'POST' && pathname === '/token') {
      return exchange(request);
    }
    if (request.method === 'GET') {
      if (pathname === '/.well-known/openid-configuration') {
        return json({
          issuer,
          jwks_uri: `${issuer}/jwks`,
          token_endpoint: `${issuer}/token`,
          grant_types_supported: [ GRANT_TYPE_TOKEN_EXCHANGE ],
          response_types_supported: [ 'none' ],
          subject_types_supported: [ 'public' ],
          id_token_signing_alg_values_supported: [ signer.alg ],
        });
      }
      if (pathname === '/jwks') {
        return json({ keys: signer.publicKeys });
      }
      const id = /^\/agents\/([^/]+)$/u.exec(pathname)?.[1];
      if (id) {
        return agentDocument(id);
      }
    }
    return json({ error: 'not_found' }, { status: 404 });
  }

  return async(request): Promise<Response> => {
    let response: Response;
    try {
      response = await route(request);
    } catch (error: unknown) {
      if (error instanceof OAuthError) {
        response = oauthErrorResponse(error);
      } else {
        options.onRefused?.(error);
        response = json({ error: 'server_error' }, { status: 500 });
      }
    }
    response.headers.set('access-control-allow-origin', '*');
    response.headers.set('access-control-allow-methods', 'GET, POST, OPTIONS');
    return response;
  };
}
