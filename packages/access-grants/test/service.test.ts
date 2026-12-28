import { beforeEach, describe, expect, it } from 'vitest';
import type { AccessStore, Enforcement } from '../src/index.js';
import { createAccessService, createMemoryStore, reconcile } from '../src/index.js';
import { grantDocument } from './fixtures.js';

const OWNER = 'https://id.example/owner';
const AGENT = 'https://id.example/agent';
const REQUESTS = 'https://access.example/request/';
const GRANTS = 'https://access.example/grant/';

let store: AccessStore;
let active: Set<string>;
let broken: boolean;
let enforcement: Enforcement;
let call: (method: string, url: string, who?: string, body?: unknown, client?: string) => Promise<Response>;

beforeEach(() => {
  store = createMemoryStore();
  active = new Set();
  broken = false;
  enforcement = {
    apply: async(id) => {
      if (broken) {
        throw new Error('down');
      }
      active.add(id);
    },
    revoke: async(id) => {
      if (broken) {
        throw new Error('down');
      }
      active.delete(id);
    },
  };
  const service = createAccessService({
    requestEndpoint: REQUESTS,
    grantEndpoint: GRANTS,
    store,
    enforcement,
    authenticate: async({ headers }) => headers.has('x-user') ?
      { subject: headers.get('x-user')!, client: headers.get('x-client')! } :
      undefined,
    challenge: () => new Response(null, { status: 401 }),
    isController: async({ subject }) => subject === OWNER,
  });
  call = async(method, url, who, body, client = 'https://app.example/id') => service(new Request(url, {
    method,
    headers: { ...who ? { 'x-user': who, 'x-client': client } : {}, ...body ? { 'content-type': 'application/ld+json' } : {}},
    ...body ? { body: JSON.stringify(body) } : {},
  }));
});

const accessRequest = (assignee = AGENT): object => grantDocument({ assignee }, {
  type: 'AccessRequest',
  access: [{ ...(grantDocument({ assignee }).access as object[])[0], type: 'Request' }],
});

describe('the access service', () => {
  it('takes a request, a grant and a revocation', async() => {
    const requested = await call('POST', REQUESTS, AGENT, accessRequest());
    expect(requested.status).toBe(201);
    expect(requested.headers.get('location')).toMatch(/^https:\/\/access\.example\/request\/[\w-]+$/u);
    const listing = await call('GET', REQUESTS, OWNER);
    expect(listing.headers.get('link')).toBe('<https://www.w3.org/ns/lws#Container>; rel="type"');
    await expect(listing.json()).resolves.toMatchObject({ type: 'Container', totalItems: 1 });

    const granted = await call('POST', GRANTS, OWNER, grantDocument());
    expect(granted.status).toBe(201);
    const id = granted.headers.get('location')!;
    expect(active).toEqual(new Set([ id ]));
    await expect((await call('GET', id, AGENT)).json()).resolves.toMatchObject({ id, type: [ 'AccessGrant' ]});

    expect((await call('DELETE', id, AGENT)).status).toBe(403);
    expect((await call('DELETE', id, OWNER)).status).toBe(204);
    expect(active.size).toBe(0);
    expect((await call('GET', id, OWNER)).status).toBe(404);
  });

  it('only lets controllers grant, and agents request for themselves', async() => {
    expect((await call('POST', GRANTS, AGENT, grantDocument())).status).toBe(403);
    expect((await call('POST', GRANTS, OWNER, grantDocument({ assigner: AGENT }))).status).toBe(422);
    expect((await call('POST', REQUESTS, AGENT, accessRequest('https://id.example/other'))).status).toBe(422);
    expect((await call('POST', REQUESTS, AGENT, grantDocument())).status).toBe(422);
    expect((await call('POST', REQUESTS, undefined, accessRequest())).status).toBe(401);
    expect(active.size).toBe(0);
  });

  it('hides documents from other agents, and from clients they are not for', async() => {
    const id = (await call('POST', GRANTS, OWNER, grantDocument({
      constraint: { leftOperand: 'client', operator: 'eq', rightOperand: 'https://app.example/id' },
    }))).headers.get('location')!;
    expect((await call('GET', id, AGENT)).status).toBe(200);
    expect((await call('GET', id, AGENT, undefined, 'https://other.example/')).status).toBe(404);
    expect((await call('GET', id, 'https://id.example/other')).status).toBe(404);
    await expect((await call('GET', GRANTS, 'https://id.example/other')).json()).resolves.toMatchObject({ totalItems: 0 });
  });

  it('keeps a grant visible as revoking until enforcement confirms', async() => {
    const id = (await call('POST', GRANTS, OWNER, grantDocument())).headers.get('location')!;
    broken = true;
    expect((await call('DELETE', id, OWNER)).status).toBe(500);
    await expect(store.get(id)).resolves.toMatchObject({ state: 'revoking' });
    broken = false;
    await expect(reconcile(store, enforcement)).resolves.toEqual({ removed: [ id ]});
    expect(active.size).toBe(0);
  });

  it('withdraws a grant that could not be enforced', async() => {
    broken = true;
    expect((await call('POST', GRANTS, OWNER, grantDocument())).status).toBe(500);
    broken = false;
    await expect(reconcile(store, enforcement, -1)).resolves.toMatchObject({ removed: [ expect.any(String) ]});
    await expect(store.list('AccessGrant')).resolves.toEqual([]);
  });

  it('limits the size of documents', async() => {
    expect((await call('POST', REQUESTS, AGENT, { x: 'a'.repeat(70_000) })).status).toBe(413);
  });
});
