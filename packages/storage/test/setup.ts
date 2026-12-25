import type { Signer } from '@lws-components/common';
import { createLocalSigner, generatePrivateJwk } from '@lws-components/common';
import type { AccessQuery } from '@lws-components/access-grants';
import { parseAccess, permits } from '@lws-components/access-grants';
import type { Table } from '@lws-components/gateway';
import { createMemoryTable, createStorageDirectory } from '@lws-components/gateway';
import { grantDocument } from '../../access-grants/test/fixtures.js';
import type { AccessDecision, ObjectStore, StorageServer, StorageServerOptions } from '../src/index.js';
import { createMemoryObjectStore, createStorageServer } from '../src/index.js';

export const STORAGE = 'https://storage.example/alice';
export const ROOT = `${STORAGE}/root/`;
export const OWNER = 'https://id.example/owner';
export const GUEST = 'https://id.example/guest';
export const CONTAINER = '<https://www.w3.org/ns/lws#Container>; rel="type"';
const AS = 'https://access.example';

export interface Call { method?: string; as?: string; client?: string; headers?: Record<string, string>; body?: BodyInit }

export interface Setup extends StorageServer {
  call: (url: string, call?: Call) => Promise<Response>;
  /** Creates a resource as the owner and returns its URL. */
  make: (parent: string, name: string, body?: string, headers?: Record<string, string>) => Promise<string>;
  grants: object[];
  decisions: AccessDecision[];
  errors: unknown[];
}

let signer: Promise<Signer> | undefined;

export async function setUp(
  parts: { table?: Table; objects?: ObjectStore; options?: Partial<StorageServerOptions> } = {},
): Promise<Setup> {
  signer ??= generatePrivateJwk('ES256').then(async(privateKey) => createLocalSigner({ alg: 'ES256', privateKey }));
  const keys = await signer;
  const directory = createStorageDirectory(createMemoryTable());
  await directory.put({ uri: STORAGE, controllers: [ OWNER ], clients: [ 'https://manager.example/id' ]});
  await directory.put({ uri: 'https://storage.example/bob', controllers: [ 'https://id.example/bob' ]});
  const grants: object[] = [];
  const decisions: AccessDecision[] = [];
  const errors: unknown[] = [];
  const server = createStorageServer({
    directory,
    table: parts.table ?? createMemoryTable(),
    objects: parts.objects ?? createMemoryObjectStore(),
    authorizer: { areAllowed: async(_storage, queries: readonly AccessQuery[]) => queries.map((query) =>
      grants.some((grant) => parseAccess(grantDocument({ assignee: GUEST, ...grant }, { storage: STORAGE })).permissions
        .some((permission) => permits(permission, query)))) },
    authorizationServer: AS,
    accessEndpoints: { requests: `${AS}/requests/`, grants: `${AS}/grants/` },
    fetchJson: async(url) => url.endsWith('/jwks') ? { keys: keys.publicKeys } : { issuer: AS, jwks_uri: `${AS}/jwks` },
    audit: (decision) => void decisions.push(decision),
    onError: (error) => void errors.push(error),
    ...parts.options,
  });
  const call = async(url: string, { method = 'GET', as, client = 'https://manager.example/id', headers, body }: Call = {}): Promise<Response> => {
    const iat = Math.floor(Date.now() / 1000);
    const token = as && await keys.sign({ iss: AS, sub: as, client_id: client, aud: STORAGE, iat, exp: iat + 60, jti: 'x' }, 'at+jwt');
    return server.handler(new Request(url, {
      method, body, headers: { ...headers, ...token ? { authorization: `Bearer ${token}` } : {}}, duplex: 'half',
    } as RequestInit));
  };
  const make = async(parent: string, name: string, body?: string, headers: Record<string, string> = {}): Promise<string> => {
    const response = await call(parent, {
      method: 'POST', as: OWNER, body,
      headers: { slug: name, ...body === undefined ? { link: CONTAINER } : { 'content-type': 'text/plain' }, ...headers },
    });
    if (response.status !== 201) {
      throw new Error(`${response.status} ${await response.text()}`);
    }
    return response.headers.get('location')!;
  };
  return { ...server, call, make, grants, decisions, errors };
}

/** Links of a response as "rel target" strings. */
export const linksOf = (response: Response): string[] =>
  [ ...response.headers.get('link')!.matchAll(/<([^>]*)>; rel="([^"]*)"/gu) ].map(([ , href, rel ]) => `${rel} ${href}`);
