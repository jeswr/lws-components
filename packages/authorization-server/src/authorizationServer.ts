import { randomUUID } from 'node:crypto';
import type { FetchHandler, Signer } from '@lws-components/common';
import {
  GRANT_TYPE_TOKEN_EXCHANGE, isWithin, json, OAuthError, oauthErrorResponse, parseHttpUrl, readForm,
} from '@lws-components/common';
import { decodeJwt } from 'jose';
import type { SubjectTokenVerifier, VerifiedSubject } from './subjectTokens.js';
import { invalidSubjectToken } from './subjectTokens.js';

export interface TokenIssued extends VerifiedSubject { realm: string; jti: string }

export interface AuthorizationServerOptions {
  /** Issuer identifier: an origin, because LWS fixes the path of the metadata document. */
  issuer: string;
  /** Realm URIs of the storages that this server issues tokens for, or a function that finds one. */
  realms: readonly string[] | ((resource: string) => Promise<string | undefined>);
  signer: Signer;
  /** Tried in order. The first that accepts the issuer of a token decides. */
  subjectTokens: readonly SubjectTokenVerifier[];
  /** LWS recommends 300 seconds or less. */
  lifetimeSeconds?: number;
  /** Called for every issued token, for the audit log. The token is not issued if this fails. */
  onIssued?: (event: TokenIssued) => Promise<void> | void;
  /** Called with the cause of refused requests. Clients only see a general description. */
  onRefused?: (error: unknown) => void;
}

/** Finds the most specific realm in a fixed list. */
function findRealm(realms: readonly string[], resource: string): string | undefined {
  return realms.filter((realm): boolean => isWithin(realm, resource)).sort((a, b): number => b.length - a.length)[0];
}

/** The authorization server of the Linked Web Storage OAuth Profile. */
export function createAuthorizationServer(options: AuthorizationServerOptions): FetchHandler {
  const { issuer, realms, signer, subjectTokens, lifetimeSeconds = 300 } = options;
  if (parseHttpUrl(issuer)?.origin !== issuer) {
    throw new Error('The issuer must be an origin, such as https://as.example, without a trailing slash.');
  }

  const metadata = {
    issuer,
    token_endpoint: `${issuer}/token`,
    jwks_uri: `${issuer}/jwks`,
    grant_types_supported: [ GRANT_TYPE_TOKEN_EXCHANGE ],
    response_types_supported: [ 'token' ],
    token_endpoint_auth_methods_supported: [ 'none' ],
    claims_supported: [ 'sub', 'iss', 'client_id', 'aud' ],
    subject_token_types_supported: [ ...new Set(subjectTokens.map((entry): string => entry.tokenType)) ],
    subject_identifier_types_supported: [ 'https' ],
    // Required by OpenID Connect Discovery. API gateways and policy services that only read that document
    // use it to find the keys. This server does not issue ID tokens.
    subject_types_supported: [ 'public' ],
    id_token_signing_alg_values_supported: [ signer.alg ],
  };

  async function verifySubject(token: string, tokenType: string): Promise<VerifiedSubject> {
    let claims;
    try {
      claims = decodeJwt(token);
    } catch {
      throw invalidSubjectToken('it is not a JWT.');
    }
    const verifier = subjectTokens.find((entry): boolean => entry.tokenType === tokenType && entry.accepts(claims));
    if (!verifier) {
      throw invalidSubjectToken('its type or issuer is not accepted.');
    }
    try {
      return await verifier.verify(token);
    } catch (error: unknown) {
      options.onRefused?.(error);
      throw error instanceof OAuthError ? error : invalidSubjectToken('verification failed.');
    }
  }

  async function exchange(request: Request): Promise<Response> {
    const form = await readForm(request);
    if (form.get('grant_type') !== GRANT_TYPE_TOKEN_EXCHANGE) {
      throw new OAuthError('unsupported_grant_type', 'Only token exchange is supported.');
    }
    const [ resource, token, tokenType ] =
      [ 'resource', 'subject_token', 'subject_token_type' ].map((name): string | null => form.get(name));
    if (!resource || !token || !tokenType) {
      throw new OAuthError('invalid_request', 'resource, subject_token and subject_token_type are required.');
    }
    if (form.has('actor_token')) {
      throw new OAuthError('invalid_request', 'Actor tokens are not supported.');
    }
    const requested = form.get('requested_token_type');
    if (requested && !/^urn:ietf:params:oauth:token-type:(?:access_token|jwt)$/u.test(requested)) {
      throw new OAuthError('invalid_request', 'Only access tokens are issued.');
    }
    const realm = parseHttpUrl(resource) &&
      (typeof realms === 'function' ? await realms(resource) : findRealm(realms, resource));
    if (!realm) {
      throw new OAuthError('invalid_target', 'This server does not issue tokens for that resource.');
    }

    const { subject, client } = await verifySubject(token, tokenType);
    const jti = randomUUID();
    const iat = Math.floor(Date.now() / 1000);
    const accessToken = await signer.sign(
      { sub: subject, iss: issuer, client_id: client, aud: realm, iat, exp: iat + lifetimeSeconds, jti },
      'at+jwt',
    );
    await options.onIssued?.({ subject, client, realm, jti });
    return json({
      access_token: accessToken,
      issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      token_type: 'Bearer',
      expires_in: lifetimeSeconds,
    }, { headers: { 'cache-control': 'no-store' }});
  }

  return async(request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    try {
      switch (`${request.method} ${pathname}`) {
        case 'GET /.well-known/lws-configuration':
        case 'GET /.well-known/oauth-authorization-server':
        case 'GET /.well-known/openid-configuration':
          return withCors(json(metadata, { headers: { 'cache-control': 'public, max-age=300' }}));
        case 'GET /jwks':
          return withCors(json({ keys: signer.publicKeys }, { headers: { 'cache-control': 'public, max-age=300' }}));
        case 'POST /token':
          return withCors(await exchange(request));
        case 'OPTIONS /token':
          return withCors(new Response(null, { status: 204 }));
        default:
          return json({ error: 'not_found' }, { status: 404 });
      }
    } catch (error: unknown) {
      if (error instanceof OAuthError) {
        return withCors(oauthErrorResponse(error));
      }
      options.onRefused?.(error);
      return withCors(json({ error: 'server_error' }, { status: 500 }));
    }
  };
}

/** Browser applications call these endpoints directly. No cookies are used, so any origin is safe. */
function withCors(response: Response): Response {
  response.headers.set('access-control-allow-origin', '*');
  response.headers.set('access-control-allow-methods', 'GET, POST, OPTIONS');
  return response;
}
