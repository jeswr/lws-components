import { randomUUID } from 'node:crypto';
import type { FetchHandler } from '@lws-components/common';
import { json, parseHttpUrl, readLimited } from '@lws-components/common';
import { LWS_CONTEXT, PUBLIC_AGENT } from './model.js';
import type { ParsedAccess } from './model.js';
import type { ParseOptions } from './parse.js';
import { AccessDocumentError, parseAccess } from './parse.js';

const MEDIA_TYPE = `application/ld+json; profile="${LWS_CONTEXT}"`;

export interface AccessRecord {
  id: string;
  kind: ParsedAccess['type'];
  storage: string;
  /** Agent that created the document. */
  creator: string;
  created: string;
  /**
   * A grant is `pending` until enforcement confirms it, and `revoking` until enforcement confirms that it is gone.
   * Records left in one of these states after a crash must be reconciled: see {@link reconcile}.
   */
  state: 'pending' | 'active' | 'revoking';
  document: Record<string, unknown>;
}

/** Durable storage for requests and grants. It must be shared by all instances of the service. */
export interface AccessStore {
  put: (record: AccessRecord) => Promise<void>;
  get: (id: string) => Promise<AccessRecord | undefined>;
  /** Must include every write that completed before, because revocation depends on it. */
  list: (kind: AccessRecord['kind'], storage?: string) => Promise<AccessRecord[]>;
  delete: (id: string) => Promise<void>;
}

/** Applies grants to the system that decides on access. Both operations must be safe to repeat. */
export interface Enforcement {
  apply: (id: string, grant: ParsedAccess) => Promise<void>;
  revoke: (id: string) => Promise<void>;
}

export interface Caller { subject: string; client: string }

export interface AccessServiceOptions extends ParseOptions {
  /** URL of the access request endpoint, ending in a slash. */
  requestEndpoint: string;
  /** URL of the access grant endpoint, ending in a slash. */
  grantEndpoint: string;
  /**
   * Returns the caller, undefined for a request without credentials,
   * or a response to send instead, such as a 401 challenge.
   */
  authenticate: (request: Request) => Promise<Caller | Response | undefined>;
  /** The response to a caller that has to authenticate first. */
  challenge: (request: Request) => Response;
  /**
   * Whether the caller controls a storage, and so may create and revoke its grants.
   * Consider the client too: LWS advises to limit this to specific clients.
   */
  isController: (caller: Caller, storage: string) => Promise<boolean>;
  /** Whether this service handles requests and grants for a storage. */
  isKnownStorage?: (storage: string) => Promise<boolean>;
  store: AccessStore;
  enforcement: Enforcement;
  /** Called after a request or grant is created or removed. Failures do not fail the operation. */
  notify?: (event: 'created' | 'removed', record: AccessRecord, access: ParsedAccess) => Promise<void>;
  /** Called with the cause of every 500 response. */
  onError?: (error: unknown) => void;
  maxBytes?: number;
}

function problem(status: number, title: string, detail?: string): Response {
  return json({ type: 'about:blank', title, status, detail }, {
    status,
    headers: { 'content-type': 'application/problem+json', 'cache-control': 'no-store' },
  });
}

/** The access request and access grant endpoints of Linked Web Storage Access Requests and Grants. */
export function createAccessService(options: AccessServiceOptions): FetchHandler {
  const { requestEndpoint, grantEndpoint, store, enforcement, isController, maxBytes = 64 * 1024 } = options;
  for (const endpoint of [ requestEndpoint, grantEndpoint ]) {
    if (!parseHttpUrl(endpoint) || !endpoint.endsWith('/')) {
      throw new Error('Endpoints must be absolute URLs that end in a slash.');
    }
  }

  async function notify(event: 'created' | 'removed', record: AccessRecord): Promise<void> {
    try {
      await options.notify?.(event, record, parseAccess(record.document, options));
    } catch {
      // Notifications are best effort
    }
  }

  /** Who may see a record: controllers of the storage, its creator, and its assignees using an allowed client. */
  async function visible(caller: Caller, record: AccessRecord): Promise<boolean> {
    if (record.creator === caller.subject || await isController(caller, record.storage)) {
      return true;
    }
    return parseAccess(record.document, options).permissions.some((permission): boolean =>
      permission.assignee === caller.subject && permission.constraints.every((constraint): boolean =>
        constraint.operand !== 'client' ||
        constraint.values.includes(caller.client) === (constraint.operator === 'isAnyOf')));
  }

  async function create(request: Request, caller: Caller, kind: AccessRecord['kind'], base: string): Promise<Response> {
    if (!/^application\/(?:ld\+)?json(?:\s*;|$)/iu.test(request.headers.get('content-type') ?? '')) {
      return problem(415, 'Unsupported media type', `Use ${MEDIA_TYPE}`);
    }
    const body = await readLimited(request, maxBytes);
    if (body === undefined) {
      return problem(413, 'Content too large');
    }
    let document: Record<string, unknown>;
    let access: ParsedAccess;
    try {
      document = JSON.parse(body) as Record<string, unknown>;
      access = parseAccess(document, options);
    } catch (error: unknown) {
      const detail = error instanceof AccessDocumentError ? error.message : 'The body is not JSON.';
      return problem(422, 'Invalid access document', detail);
    }
    if (access.type !== kind) {
      return problem(422, 'Invalid access document', `$.type: this endpoint only accepts ${kind}`);
    }
    if (options.isKnownStorage && !await options.isKnownStorage(access.storage)) {
      return problem(422, 'Invalid access document', '$.storage: this service does not manage that storage');
    }
    if (kind === 'AccessGrant') {
      if (!await isController(caller, access.storage)) {
        return problem(403, 'Forbidden', 'Only a controller of the storage can grant access.');
      }
      if (access.permissions.some((permission): boolean => permission.assigner !== caller.subject)) {
        return problem(422, 'Invalid access document', 'The assigner must be the agent that creates the grant.');
      }
    } else if (access.permissions.some(({ assignee }): boolean =>
      assignee !== caller.subject || assignee === PUBLIC_AGENT)) {
      return problem(422, 'Invalid access document', 'The assignee must be the agent that makes the request.');
    }

    const id = `${base}${randomUUID()}`;
    const record: AccessRecord = {
      id,
      kind,
      storage: access.storage,
      creator: caller.subject,
      created: new Date().toISOString(),
      state: kind === 'AccessGrant' ? 'pending' : 'active',
      document: { ...document, id },
    };
    // Stored before it is enforced, so there is never a policy without a record of it
    await store.put(record);
    if (kind === 'AccessGrant') {
      await enforcement.apply(id, access);
      record.state = 'active';
      await store.put(record);
    }
    await notify('created', record);
    return new Response(JSON.stringify(record.document), {
      status: 201,
      headers: { location: id, 'content-type': MEDIA_TYPE, 'cache-control': 'no-store' },
    });
  }

  async function listing(caller: Caller, kind: AccessRecord['kind'], base: string): Promise<Response> {
    const items = [];
    for (const record of await store.list(kind)) {
      if (record.state === 'active' && await visible(caller, record)) {
        items.push({
          id: record.id,
          type: [ 'DataResource', `https://www.w3.org/ns/lws#${kind}` ],
          representations: [{ format: 'application/ld+json' }],
          modified: record.created,
        });
      }
    }
    const container = { '@context': LWS_CONTEXT, id: base, type: 'Container', totalItems: items.length, items };
    return json(container, { headers: {
      'content-type': MEDIA_TYPE,
      'cache-control': 'no-store',
      'link': '<https://www.w3.org/ns/lws#Container>; rel="type"',
    }});
  }

  async function remove(caller: Caller, record: AccessRecord): Promise<Response> {
    const controls = await isController(caller, record.storage);
    if (!controls && !(record.kind === 'AccessRequest' && record.creator === caller.subject)) {
      return problem(403, 'Forbidden');
    }
    if (record.kind === 'AccessGrant') {
      // The record stays until enforcement confirms, so a failed revocation is visible and can be repeated
      await store.put({ ...record, state: 'revoking' });
      await enforcement.revoke(record.id);
    }
    await store.delete(record.id);
    await notify('removed', record);
    return new Response(null, { status: 204 });
  }

  return async(request): Promise<Response> => {
    const url = request.url;
    const base = [ requestEndpoint, grantEndpoint ].find((endpoint): boolean => url.startsWith(endpoint));
    if (!base) {
      return problem(404, 'Not found');
    }
    const kind = base === grantEndpoint ? 'AccessGrant' : 'AccessRequest';
    try {
      const caller = await options.authenticate(request);
      if (caller instanceof Response) {
        return caller;
      }
      if (!caller) {
        return options.challenge(request);
      }
      if (url === base) {
        switch (request.method) {
          case 'POST': return await create(request, caller, kind, base);
          case 'GET': return await listing(caller, kind, base);
          default: return methodNotAllowed('GET, POST');
        }
      }
      const record = await store.get(url);
      if (!record || record.kind !== kind || !await visible(caller, record)) {
        return problem(404, 'Not found');
      }
      switch (request.method) {
        case 'GET': return record.state === 'active' ?
          json(record.document, { headers: { 'content-type': MEDIA_TYPE, 'cache-control': 'no-store' }}) :
          problem(409, 'Conflict', `This grant is ${record.state}.`);
        case 'DELETE': return await remove(caller, record);
        default: return methodNotAllowed('GET, DELETE');
      }
    } catch (error: unknown) {
      options.onError?.(error);
      return problem(500, 'Internal server error');
    }
  };
}

function methodNotAllowed(allow: string): Response {
  const response = problem(405, 'Method not allowed');
  response.headers.set('allow', allow);
  return response;
}

/**
 * Finishes grants and revocations that were interrupted. Run this at an interval.
 * A pending grant is withdrawn, because its creator never received a confirmation.
 */
export async function reconcile(
  store: AccessStore,
  enforcement: Enforcement,
  olderThanMs = 60_000,
): Promise<{ removed: string[] }> {
  const removed: string[] = [];
  for (const record of await store.list('AccessGrant')) {
    if (record.state === 'revoking' ||
      (record.state === 'pending' && Date.now() - Date.parse(record.created) > olderThanMs)) {
      await enforcement.revoke(record.id);
      await store.delete(record.id);
      removed.push(record.id);
    }
  }
  return { removed };
}

/** Keeps records in memory, for tests and development. They are lost on restart. */
export function createMemoryStore(): AccessStore {
  const records = new Map<string, AccessRecord>();
  return {
    put: async(record): Promise<void> => void records.set(record.id, structuredClone(record)),
    get: async(id): Promise<AccessRecord | undefined> => structuredClone(records.get(id)),
    list: async(kind, storage): Promise<AccessRecord[]> => [ ...records.values() ]
      .filter((record): boolean => record.kind === kind && (storage === undefined || record.storage === storage)).map((record): AccessRecord => structuredClone(record)),
    delete: async(id): Promise<void> => void records.delete(id),
  };
}
