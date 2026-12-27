import type { AccessServiceOptions, AccessStore, Enforcement } from '@lws-components/access-grants';
import { createAccessService, reconcile } from '@lws-components/access-grants';
import type { SubjectTokenVerifier, TokenIssued } from '@lws-components/authorization-server';
import { createAuthorizationServer } from '@lws-components/authorization-server';
import type { FetchHandler, Signer } from '@lws-components/common';
import { LwsResourceServer, UnauthorizedError } from '@lws-components/resource-server';
import type { StorageDirectory } from './stores.js';

export interface GatewayOptions {
  /** Origin that clients use for this service, and the issuer of its access tokens. */
  origin: string;
  signer: Signer;
  subjectTokens: readonly SubjectTokenVerifier[];
  directory: StorageDirectory;
  store: AccessStore;
  enforcement: Enforcement;
  notify?: AccessServiceOptions['notify'];
  onIssued?: (event: TokenIssued) => Promise<void> | void;
  onRefused?: (error: unknown) => void;
  /** Called with the cause of every 500 response of the access endpoints. */
  onError?: (error: unknown) => void;
  maxBytes?: number;
}

export interface Gateway {
  handler: FetchHandler;
  /** Finishes interrupted grants and revocations. Run this every few minutes. */
  reconcile: () => Promise<{ removed: string[] }>;
}

/**
 * Combines what a storage needs next to it:
 *
 * - `/token`, `/jwks` and `/.well-known/lws-configuration`: the authorization server
 * - `/requests/` and `/grants/`: the access request and access grant endpoints
 *
 * The two endpoints are protected by the same authorization server, with the origin of the gateway as realm.
 */
export function createGateway(options: GatewayOptions): Gateway {
  const { origin, directory, store, enforcement } = options;
  const authorizationServer = createAuthorizationServer({
    issuer: origin,
    signer: options.signer,
    subjectTokens: options.subjectTokens,
    realms: async(resource): Promise<string | undefined> =>
      new URL(resource).origin === origin ? origin : (await directory.find(resource))?.uri,
    onIssued: options.onIssued,
    onRefused: options.onRefused,
  });
  const resourceServer = new LwsResourceServer({
    realms: [ origin ],
    authorizationServer: origin,
    // The gateway does not have to reach itself over the network
    fetchJson: async(url) => (await authorizationServer(new Request(url))).json(),
  });
  const access = createAccessService({
    requestEndpoint: `${origin}/requests/`,
    grantEndpoint: `${origin}/grants/`,
    store,
    enforcement,
    notify: options.notify,
    maxBytes: options.maxBytes,
    onError: options.onError,
    isKnownStorage: async(storage): Promise<boolean> => await directory.get(storage) !== undefined,
    isController: async(caller, uri): Promise<boolean> => {
      const storage = await directory.get(uri);
      return storage !== undefined && storage.controllers.includes(caller.subject) &&
        (storage.clients === undefined || storage.clients.includes(caller.client));
    },
    authenticate: async(request) => {
      try {
        return await resourceServer.authenticate(request);
      } catch (error: unknown) {
        if (error instanceof UnauthorizedError) {
          return error.response;
        }
        throw error;
      }
    },
    challenge: (request): Response => resourceServer.challenge(request.url),
  });

  return {
    handler: async(request): Promise<Response> => {
      const { pathname } = new URL(request.url);
      if (/^\/(?:requests|grants)\//u.test(pathname)) {
        return withCors(request.method === 'OPTIONS' ? new Response(null, { status: 204 }) : await access(request));
      }
      const metadata = resourceServer.metadata(request);
      return metadata ? withCors(metadata) : authorizationServer(request);
    },
    reconcile: async() => reconcile(store, enforcement),
  };
}

/** Browser applications call these endpoints directly. No cookies are used, so any origin is safe. */
function withCors(response: Response): Response {
  response.headers.set('access-control-allow-origin', '*');
  response.headers.set('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS');
  response.headers.set('access-control-allow-headers', 'authorization, content-type');
  response.headers.set('access-control-expose-headers', 'link, location, www-authenticate');
  return response;
}
