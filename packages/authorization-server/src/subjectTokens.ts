import type { FetchJson } from '@lws-components/common';
import {
  ASYMMETRIC_ALGORITHMS, createSafeFetchJson, IssuerKeys, LWS_OPENID_PROVIDER, OAuthError, parseHttpUrl,
  TOKEN_TYPE_ID_TOKEN,
} from '@lws-components/common';
import type { JWTPayload } from 'jose';
import { decodeJwt, jwtVerify } from 'jose';

export interface VerifiedSubject {
  /** URI of the agent. */
  subject: string;
  /** URI of the client application. */
  client: string;
}

/** Validates one kind of subject token. */
export interface SubjectTokenVerifier {
  readonly tokenType: string;
  /** Whether this verifier is responsible for tokens of this issuer. */
  accepts: (claims: JWTPayload) => boolean;
  /** Throws if the token is not valid. */
  verify: (token: string) => Promise<VerifiedSubject>;
}

export function invalidSubjectToken(reason: string): OAuthError {
  return new OAuthError('invalid_request', `The subject token is not valid: ${reason}`);
}

function audienceList(claims: JWTPayload): string[] {
  return typeof claims.aud === 'string' ? [ claims.aud ] : claims.aud ?? [];
}

export interface OpenIdSuiteOptions {
  /** Identifier of the authorization server. Tokens must name it in their audience. */
  authorizationServer: string;
  /** Issuers that are trusted for every subject, without looking at the subject's identifier document. */
  trustedIssuers?: readonly string[];
  /** Whether users of any other OpenID provider are accepted, based on their identifier document. */
  acceptAnyIssuer?: boolean;
  fetchJson?: FetchJson;
  clockToleranceSeconds?: number;
}

/**
 * The LWS 1.0 Authentication Suite for OpenID Connect.
 *
 * The suite allows an ID token without an audience for this server. Such a token can be replayed here by any other
 * party that receives it, so this implementation requires the authorization server to be in the audience.
 */
export function openIdSuite(options: OpenIdSuiteOptions): SubjectTokenVerifier {
  const fetchJson = options.fetchJson ?? createSafeFetchJson();
  const keys = new IssuerKeys({ fetchJson, metadataPath: '/.well-known/openid-configuration' });
  const trusted = new Set(options.trustedIssuers);
  return {
    tokenType: TOKEN_TYPE_ID_TOKEN,
    accepts: ({ iss }): boolean => typeof iss === 'string' && (trusted.has(iss) || options.acceptAnyIssuer === true),
    verify: async(token): Promise<VerifiedSubject> => {
      const { sub, iss, azp, aud } = decodeJwt(token) as JWTPayload & { azp?: unknown };
      if (!parseHttpUrl(sub) || !parseHttpUrl(iss) || !parseHttpUrl(azp)) {
        throw invalidSubjectToken('sub, iss and azp must be absolute URLs.');
      }
      const audience = audienceList({ aud });
      if (!audience.includes(azp as string) || !audience.includes(options.authorizationServer)) {
        throw invalidSubjectToken('aud must include the client and this authorization server.');
      }
      if (!trusted.has(iss!)) {
        await checkIdentifierDocument(fetchJson, sub!, iss!);
      }
      await jwtVerify(token, keys.for(iss!), {
        issuer: iss!,
        audience: options.authorizationServer,
        algorithms: [ ...ASYMMETRIC_ALGORITHMS ],
        clockTolerance: options.clockToleranceSeconds ?? 5,
        requiredClaims: [ 'sub', 'azp', 'exp', 'iat' ],
      });
      return { subject: sub!, client: azp as string };
    },
  };
}

/** Checks that the subject's controlled identifier document names the issuer as an OpenID provider of the subject. */
async function checkIdentifierDocument(fetchJson: FetchJson, subject: string, issuer: string): Promise<void> {
  const document = await fetchJson(subject) as { id?: unknown; service?: unknown } | null;
  const services: unknown[] = Array.isArray(document?.service) ? document.service : [ document?.service ];
  const named = document?.id === subject && services.some((entry): boolean => {
    const service = entry as { type?: unknown; serviceEndpoint?: unknown } | null | undefined;
    return [ service?.type ].flat().includes(LWS_OPENID_PROVIDER) && service?.serviceEndpoint === issuer;
  });
  if (!named) {
    throw invalidSubjectToken('the subject does not name the issuer as its OpenID provider.');
  }
}

export interface MappedProviderOptions {
  /** Issuer identifier of the existing provider, such as a Cognito user pool or an Entra tenant. */
  issuer: string;
  /** Client URI for each client ID that the provider issues tokens to. Tokens for other clients are refused. */
  clients: Readonly<Record<string, string>>;
  /** Returns the URI of the agent. Return undefined to refuse. Runs only after the token was verified. */
  mapSubject: (claims: JWTPayload) => Promise<string | undefined> | string | undefined;
  /** Extra checks on the claims, such as `token_use` for Cognito or `tid` for Entra. */
  check?: (claims: JWTPayload) => boolean;
  fetchJson?: FetchJson;
  clockToleranceSeconds?: number;
}

/**
 * Accepts ID tokens of a provider whose subjects are not URIs, and maps them.
 *
 * These tokens are not LWS authentication credentials. The mapping is a private agreement between this
 * authorization server and the provider, so it only works for storages that use this authorization server.
 * Use the identity bridge if users also need to reach other storages.
 */
export function mappedProvider(options: MappedProviderOptions): SubjectTokenVerifier {
  const fetchJson = options.fetchJson ?? createSafeFetchJson();
  const keys = new IssuerKeys({ fetchJson, metadataPath: '/.well-known/openid-configuration' });
  const clients = new Map(Object.entries(options.clients));
  if (clients.size === 0 || ![ ...clients.values() ].every((uri): boolean => Boolean(parseHttpUrl(uri)))) {
    throw new Error('At least one client is required, and every client must map to an absolute URL.');
  }
  return {
    tokenType: TOKEN_TYPE_ID_TOKEN,
    accepts: ({ iss }): boolean => iss === options.issuer,
    verify: async(token): Promise<VerifiedSubject> => {
      const { payload } = await jwtVerify(token, keys.for(options.issuer), {
        issuer: options.issuer,
        audience: [ ...clients.keys() ],
        algorithms: [ ...ASYMMETRIC_ALGORITHMS ],
        clockTolerance: options.clockToleranceSeconds ?? 5,
        requiredClaims: [ 'sub', 'exp', 'iat' ],
      });
      const audience = audienceList(payload);
      // With several audiences, only azp says which client the token was issued to
      const clientId = payload.azp ?? (audience.length === 1 ? audience[0] : undefined);
      const client = typeof clientId === 'string' ? clients.get(clientId) : undefined;
      if (!client || (options.check && !options.check(payload))) {
        throw invalidSubjectToken('it was not issued for an accepted client or use.');
      }
      const subject = await options.mapSubject(payload);
      if (!parseHttpUrl(subject)) {
        throw invalidSubjectToken('the user has no agent URI.');
      }
      return { subject: subject!, client };
    },
  };
}
