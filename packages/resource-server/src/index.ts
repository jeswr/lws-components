import type { FetchJson } from '@lws-components/common';
import { ASYMMETRIC_ALGORITHMS, createSafeFetchJson, isWithin, IssuerKeys, json, parseHttpUrl } from '@lws-components/common';
import type { JWTPayload } from 'jose';
import { jwtVerify } from 'jose';

const METADATA_PATH = '/.well-known/oauth-protected-resource';

export interface Credentials {
  /** URI of the agent. */
  subject: string;
  /** URI of the client application. */
  client: string;
  claims: JWTPayload;
}

/** The request carries no usable access token. `response` is the 401 that LWS prescribes. */
export class UnauthorizedError extends Error {
  public constructor(message: string, public readonly response: Response) {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

export interface ResourceServerOptions {
  /** Realm URIs, usually one per storage. The most specific realm that contains a resource applies. */
  realms: readonly string[];
  /** Issuer identifier of the trusted authorization server. */
  authorizationServer: string;
  /** Used for the metadata and keys of the authorization server. */
  fetchJson?: FetchJson;
  /** Key cache to use instead of a new one. Share it between servers that trust the same authorization server. */
  keys?: IssuerKeys;
  algorithms?: readonly string[];
  clockToleranceSeconds?: number;
}

/**
 * The resource server side of the Linked Web Storage OAuth Profile.
 *
 * URLs passed to this class must be the public URLs that clients use, not those behind a proxy.
 * This class authenticates. Whether the agent may perform the operation is a separate policy decision.
 */
export class LwsResourceServer {
  private readonly options: ResourceServerOptions;
  private readonly keys: IssuerKeys;

  public constructor(options: ResourceServerOptions) {
    if (options.realms.length === 0 || !options.realms.every((realm): boolean => Boolean(parseHttpUrl(realm)))) {
      throw new Error('At least one realm is required, and every realm must be an absolute URL.');
    }
    this.options = options;
    this.keys = options.keys ?? new IssuerKeys({
      fetchJson: options.fetchJson ?? createSafeFetchJson(),
      metadataPath: '/.well-known/lws-configuration',
    });
  }

  public realmOf(resource: string): string | undefined {
    return this.options.realms.filter((realm): boolean => isWithin(realm, resource))
      .sort((a, b): number => b.length - a.length)[0];
  }

  /**
   * Verifies the access token of a request.
   * Returns undefined for a request without credentials, so public resources can be served to anyone.
   * Throws an {@link UnauthorizedError} for a token that is not valid for the requested resource.
   */
  public async authenticate(request: Request): Promise<Credentials | undefined> {
    const header = request.headers.get('authorization');
    if (header === null) {
      return undefined;
    }
    const token = /^Bearer +([\w~+/.-]+=*)$/iu.exec(header)?.[1];
    const realm = this.realmOf(request.url);
    if (!token || !realm) {
      throw this.unauthorized(request.url, 'The credentials are not a bearer token for this resource.');
    }
    const issuer = this.options.authorizationServer;
    let claims: JWTPayload;
    try {
      ({ payload: claims } = await jwtVerify(token, this.keys.for(issuer), {
        issuer,
        audience: realm,
        typ: 'at+jwt',
        algorithms: [ ...this.options.algorithms ?? ASYMMETRIC_ALGORITHMS ],
        clockTolerance: this.options.clockToleranceSeconds ?? 5,
        requiredClaims: [ 'sub', 'client_id', 'exp', 'iat', 'jti' ],
      }));
      if (claims.iat! > Date.now() / 1000 + (this.options.clockToleranceSeconds ?? 5)) {
        throw new Error('The token was issued in the future.');
      }
      if (!isUri(claims.sub) || !isUri(claims.client_id)) {
        throw new Error('The subject and client must be URIs.');
      }
    } catch (error: unknown) {
      throw this.unauthorized(request.url, (error as Error).message);
    }
    return { subject: claims.sub!, client: claims.client_id as string, claims };
  }

  /** The 401 response for a resource. Pass an error code only when the request had credentials. */
  public challenge(resource: string, error?: 'invalid_token'): Response {
    const realm = this.realmOf(resource);
    if (!realm) {
      return json({ error: 'not_found' }, { status: 404 });
    }
    const url = new URL(resource);
    const metadata = `${url.origin}${METADATA_PATH}${url.pathname === '/' ? '' : url.pathname}${url.search}`;
    const parameters = [ `realm="${realm}"`, `resource_metadata="${metadata}"`, ...error ? [ `error="${error}"` ] : [] ];
    const detail = error ? 'The access token is not valid for this resource.' : 'Credentials are required.';
    return json({ type: 'about:blank', title: 'Unauthorized', status: 401, detail }, {
      status: 401,
      headers: {
        'content-type': 'application/problem+json',
        'www-authenticate': `Bearer ${parameters.join(', ')}`,
        'cache-control': 'no-store',
      },
    });
  }

  /**
   * Answers requests for protected resource metadata (RFC 9728). Returns undefined for all other requests.
   * The answer does not depend on whether the resource exists, so it does not reveal that.
   */
  public metadata(request: Request): Response | undefined {
    const url = new URL(request.url);
    if (url.pathname !== METADATA_PATH && !url.pathname.startsWith(`${METADATA_PATH}/`)) {
      return undefined;
    }
    const resource = `${url.origin}${url.pathname.slice(METADATA_PATH.length) || '/'}${url.search}`;
    if (request.method !== 'GET' || !this.realmOf(resource)) {
      return json({ error: 'not_found' }, { status: 404 });
    }
    return json({ resource, authorization_servers: [ this.options.authorizationServer ] });
  }

  private unauthorized(resource: string, message: string): UnauthorizedError {
    return new UnauthorizedError(message, this.challenge(resource, 'invalid_token'));
  }
}

function isUri(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z\d+.-]*:[^\s"<>\\]+$/iu.test(value);
}
