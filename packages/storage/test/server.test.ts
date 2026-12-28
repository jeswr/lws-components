import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { toLambdaHandler, toNodeListener } from '@lws-components/common';
import type { Table } from '@lws-components/gateway';
import { createMemoryTable } from '@lws-components/gateway';
import { beforeEach, describe, expect, it } from 'vitest';
import { applyJsonPatch, createMemoryObjectStore, nameFrom, parseRange } from '../src/index.js';
import { testObjectStore } from './objectStoreContract.js';
import { testStorage } from './serverContract.js';
import type { Setup } from './setup.js';
import { CONTAINER, GUEST, linksOf, OWNER, ROOT, setUp, STORAGE } from './setup.js';

const memory = createMemoryObjectStore();
describe('the memory object store', () => testObjectStore(() => memory));
describe('storage in memory', () => testStorage(() => ({ table: createMemoryTable(), objects: createMemoryObjectStore() })));

const LWS = 'https://www.w3.org/ns/lws#';
let s: Setup;
beforeEach(async() => {
  s = await setUp();
});
const text = { 'content-type': 'text/plain' };

describe('the protocol', () => {
  it('describes the storage to anyone', async() => {
    const response = await s.call(STORAGE);
    expect(response.headers.get('content-type')).toBe('application/cid');
    expect(linksOf(response)).toEqual([ `${LWS}storage ${STORAGE}` ]);
    await expect(response.json()).resolves.toMatchObject({
      '@context': [ 'https://www.w3.org/ns/cid/v1', 'https://www.w3.org/ns/lws/v1' ],
      'id': STORAGE,
      'type': 'Storage',
      'service': [
        { type: 'StorageRoot', serviceEndpoint: ROOT, conformsTo: [ 'https://www.w3.org/TR/lws10-core/' ]},
        { type: 'AccessRequestService', serviceEndpoint: 'https://access.example/requests/' },
        { type: 'AccessGrantService' },
      ],
    });
  });

  it('starts with an empty root container without a parent', async() => {
    const response = await s.call(ROOT, { as: OWNER });
    expect(response.headers.get('content-type')).toBe('application/ld+json; profile="https://www.w3.org/ns/lws/v1"');
    expect(linksOf(response)).toEqual([
      `linkset ${STORAGE}/linkset/`, `describedby ${STORAGE}/description/`, `${LWS}storage ${STORAGE}`, `type ${LWS}Container`,
    ]);
    await expect(response.json()).resolves.toEqual({
      '@context': 'https://www.w3.org/ns/lws/v1', 'id': ROOT, 'type': 'Container', 'totalItems': 0, 'items': [],
    });
    expect((await s.call(ROOT, { as: OWNER, method: 'DELETE' })).status).toBe(405);
  });

  it('answers a creation and a read with all links', async() => {
    const created = await s.call(ROOT, { as: OWNER, method: 'POST', body: 'milk', headers: {
      ...text, slug: 'list.txt', link: '<https://type.example/List>; rel="type", <https://licence.example/>; rel=license; title="A, b; c"',
    }});
    expect(created.status).toBe(201);
    expect(created.headers.get('location')).toBe(`${ROOT}list.txt`);
    const expected = [
      `linkset ${STORAGE}/linkset/list.txt`, `describedby ${STORAGE}/description/list.txt`, `${LWS}storage ${STORAGE}`,
      `up ${ROOT}`, `type ${LWS}DataResource`, 'type https://type.example/List', 'license https://licence.example/',
    ];
    expect(linksOf(created)).toEqual(expected);
    const read = await s.call(`${ROOT}list.txt`, { as: OWNER });
    expect(linksOf(read)).toEqual(expected);
    expect(read.headers.get('link')).toContain('title="A, b; c"');
    expect(Object.fromEntries(read.headers)).toMatchObject({
      'content-type': 'text/plain', 'content-length': '4', 'accept-ranges': 'bytes', 'etag': created.headers.get('etag'),
      'x-content-type-options': 'nosniff', 'content-security-policy': 'default-src \'none\'; sandbox',
    });
    const head = await s.call(`${ROOT}list.txt`, { as: OWNER, method: 'HEAD' });
    expect(Object.fromEntries(head.headers)).toEqual(Object.fromEntries(read.headers));
    await expect(head.text()).resolves.toBe('');
  });

  it('supports conditional and partial reads', async() => {
    const url = await s.make(ROOT, 'x', '0123456789');
    const etag = (await s.call(url, { as: OWNER })).headers.get('etag')!;
    const get = async(headers: Record<string, string>): Promise<unknown[]> => {
      const response = await s.call(url, { as: OWNER, headers });
      return [ response.status, response.headers.get('content-range'), response.status < 300 ? await response.text() : '' ];
    };
    await expect(get({ 'if-none-match': `"other", W/${etag}` })).resolves.toEqual([ 304, null, '' ]);
    await expect(get({ 'if-match': '"other"' })).resolves.toEqual([ 412, null, '' ]);
    await expect(get({ range: 'bytes=2-4' })).resolves.toEqual([ 206, 'bytes 2-4/10', '234' ]);
    await expect(get({ range: 'bytes=-3' })).resolves.toEqual([ 206, 'bytes 7-9/10', '789' ]);
    await expect(get({ range: 'bytes=8-99' })).resolves.toEqual([ 206, 'bytes 8-9/10', '89' ]);
    await expect(get({ range: 'bytes=10-' })).resolves.toEqual([ 416, 'bytes */10', '' ]);
    await expect(get({ 'range': 'bytes=1-1', 'if-range': etag })).resolves.toEqual([ 206, 'bytes 1-1/10', '1' ]);
    await expect(get({ 'range': 'bytes=1-1', 'if-range': '"other"' })).resolves.toEqual([ 200, null, '0123456789' ]);
  });

  it('supports conditions on dates, unless there is an entity tag', async() => {
    const url = await s.make(ROOT, 'dated.txt', 'x');
    const current = await s.call(url, { as: OWNER });
    const modified = current.headers.get('last-modified')!;
    const etag = current.headers.get('etag')!;
    const past = 'Sat, 01 Jan 2000 00:00:00 GMT';
    const status = async(headers: Record<string, string>, method = 'GET'): Promise<number> => (await s.call(url, {
      as: OWNER, method, headers: { ...method === 'PUT' ? { 'content-type': 'text/plain' } : {}, ...headers },
      ...method === 'PUT' ? { body: 'y' } : {},
    })).status;
    expect(await status({ 'if-modified-since': modified })).toBe(304);
    expect(await status({ 'if-modified-since': past })).toBe(200);
    expect(await status({ 'if-modified-since': 'yesterday' })).toBe(200);
    expect(await status({ 'if-modified-since': modified, 'if-none-match': '"other"' })).toBe(200);
    expect(await status({ 'if-unmodified-since': modified })).toBe(200);
    expect(await status({ 'if-unmodified-since': past })).toBe(412);
    expect(await status({ 'if-unmodified-since': 'Sat Jan  1 00:00:00 2000' })).toBe(412);
    expect(await status({ 'if-unmodified-since': past, 'if-match': etag })).toBe(200);
    expect(await status({ 'if-unmodified-since': past }, 'DELETE')).toBe(412);
    expect(await status({ 'if-unmodified-since': past }, 'PUT')).toBe(412);
    await expect((await s.call(url, { as: OWNER })).text()).resolves.toBe('x');
    expect(await status({ 'if-unmodified-since': modified }, 'PUT')).toBe(204);
  });

  it('pages through large containers', async() => {
    const paged = await setUp({ options: { pageSize: 2 }});
    for (const name of [ 'e', 'a', 'c', 'b', 'd' ]) {
      await paged.make(ROOT, name, name);
    }
    const names: string[] = [];
    let url: string | undefined = ROOT;
    let pages = 0;
    while (url) {
      const response = await paged.call(url, { as: OWNER });
      const body = await response.json() as { totalItems: number; items: { id: string }[] };
      expect(body.totalItems).toBe(5);
      expect(linksOf(response)).toContain(`first ${ROOT}`);
      names.push(...body.items.map(({ id }) => id.slice(ROOT.length)));
      url = linksOf(response).find((link) => link.startsWith('next '))?.slice(5);
      pages += 1;
    }
    expect([ pages, names ]).toEqual([ 3, [ 'a', 'b', 'c', 'd', 'e' ]]);
  });

  it('negotiates the representation of a container', async() => {
    for (const [ accept, status ] of [ [ '*/*', 200 ], [ 'application/ld+json; profile="https://www.w3.org/ns/lws/v1"', 200 ],
      [ 'text/html, application/json;q=0.5', 200 ], [ 'text/turtle', 406 ] ] as const) {
      expect((await s.call(ROOT, { as: OWNER, headers: { accept }})).status, accept).toBe(status);
    }
  });

  it('changes the entity tag of a container with its content', async() => {
    const tagOf = async(): Promise<string> => (await s.call(ROOT, { as: OWNER, method: 'HEAD' })).headers.get('etag')!;
    const empty = await tagOf();
    const url = await s.make(ROOT, 'x', 'x');
    const one = await tagOf();
    expect(one).not.toBe(empty);
    await s.call(url, { as: OWNER, method: 'PUT', body: 'longer', headers: text });
    expect(await tagOf()).not.toBe(one);
    const sub = await s.make(ROOT, 'sub');
    expect((await s.call(sub, { as: OWNER, method: 'DELETE', headers: { 'if-match': '"no"' }})).status).toBe(412);
    const etag = (await s.call(sub, { as: OWNER })).headers.get('etag')!;
    expect((await s.call(sub, { as: OWNER, method: 'DELETE', headers: { 'if-match': etag }})).status).toBe(204);
  });

  it('does not create resources with PUT, or accept methods that do not fit', async() => {
    const sub = await s.make(ROOT, 'sub');
    const file = await s.make(ROOT, 'file', 'x');
    const status = async(method: string, url: string, headers = text as Record<string, string>): Promise<number> =>
      (await s.call(url, { as: OWNER, method, headers, body: [ 'GET', 'DELETE' ].includes(method) ? undefined : 'x' })).status;
    expect(await status('PUT', `${ROOT}new`)).toBe(404);
    expect(await status('POST', `${ROOT}none/`)).toBe(404);
    expect(await status('PUT', sub)).toBe(405);
    expect(await status('POST', file)).toBe(405);
    expect(await status('DELETE', `${STORAGE}/linkset/file`)).toBe(405);
    expect(await status('PUT', file, {})).toBe(204);
    expect((await s.call(file, { as: OWNER, method: 'PUT', body: new Uint8Array(1) })).status).toBe(400);
    expect((await s.call(`${file}/`, { as: OWNER })).status).toBe(404);
    expect((await s.call(sub.slice(0, -1), { as: OWNER })).status).toBe(404);
    expect((await s.call(`${file}?x`, { as: OWNER })).status).toBe(404);
  });

  it('patches JSON', async() => {
    const url = await s.make(ROOT, 'x.json', '{"a":[1,2]}', { 'content-type': 'application/vnd.x+json' });
    const patch = async(target: string, body: unknown, type = 'application/json-patch+json'): Promise<number> =>
      (await s.call(target, { as: OWNER, method: 'PATCH', headers: { 'content-type': type }, body: JSON.stringify(body) })).status;
    expect(await patch(url, [{ op: 'add', path: '/a/1', value: { b: true }}])).toBe(204);
    const response = await s.call(url, { as: OWNER });
    expect(response.headers.get('content-type')).toBe('application/vnd.x+json');
    await expect(response.json()).resolves.toEqual({ a: [ 1, { b: true }, 2 ]});
    expect(await patch(url, [{ op: 'test', path: '/a/0', value: 5 }])).toBe(409);
    expect(await patch(url, { a: 1 })).toBe(400);
    expect(await patch(url, { a: 1 }, 'application/merge-patch+json')).toBe(415);
    expect(await patch(await s.make(ROOT, 'x.txt', 'x'), [])).toBe(415);
    await expect((await s.call(url, { as: OWNER })).json()).resolves.toEqual({ a: [ 1, { b: true }, 2 ]});
  });

  it('applies all of several patches at the same time', async() => {
    const url = await s.make(ROOT, 'x.json', '[]', { 'content-type': 'application/json' });
    const answers = await Promise.all([ 1, 2, 3 ].map(async(value) => s.call(url, {
      as: OWNER, method: 'PATCH', headers: { 'content-type': 'application/json-patch+json' },
      body: JSON.stringify([{ op: 'add', path: '/-', value }]),
    })));
    expect(answers.map(({ status }) => status)).toEqual([ 204, 204, 204 ]);
    expect((await (await s.call(url, { as: OWNER })).json() as number[]).sort()).toEqual([ 1, 2, 3 ]);
  });

  it('refuses content that is too large, declared or not', async() => {
    const objects = createMemoryObjectStore();
    const small = await setUp({ objects, options: { maxBytes: 10 }});
    const url = await small.make(ROOT, 'x', '0123456789');
    for (const headers of [ text, { ...text, 'content-length': '11' }]) {
      expect((await small.call(url, { as: OWNER, method: 'PUT', body: '0123456789a', headers })).status).toBe(413);
    }
    await expect((await small.call(url, { as: OWNER })).text()).resolves.toBe('0123456789');
    expect(objects.size).toBe(1);
  });

  it('redirects to a signed URL for large resources', async() => {
    const signed = await setUp({
      objects: { ...createMemoryObjectStore(), signedUrl: async(key, seconds) => `https://objects.example/${key}?for=${seconds}` },
      options: { redirectAbove: 3 },
    });
    const response = await signed.call(await signed.make(ROOT, 'x', '1234'), { as: OWNER });
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toMatch(/^https:\/\/objects\.example\/[\da-f-]+\?for=60$/u);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect((await signed.call(await signed.make(ROOT, 'y', '123'), { as: OWNER })).status).toBe(200);
  });
});

describe('metadata', () => {
  const linkset = `${STORAGE}/linkset/x`;
  const write = async(method: string, document: unknown, url = linkset): Promise<number> => (await s.call(url, {
    as: OWNER, method, body: JSON.stringify(document),
    headers: { 'content-type': method === 'PUT' ? 'application/linkset+json' : 'application/json-patch+json' },
  })).status;
  const read = async(): Promise<any> => (await s.call(linkset, { as: OWNER })).json();
  beforeEach(async() => s.make(ROOT, 'x', 'content'));

  it('has a linkset for every resource', async() => {
    const response = await s.call(linkset, { as: OWNER });
    expect(response.headers.get('content-type')).toBe('application/linkset+json');
    await expect(response.json()).resolves.toEqual({ linkset: [{
      anchor: `${ROOT}x`,
      linkset: [{ href: linkset, type: 'application/linkset+json' }],
      describedby: [{ href: `${STORAGE}/description/x`, type: 'text/turtle' }],
      [`${LWS}storage`]: [{ href: STORAGE }],
      up: [{ href: ROOT }],
      type: [{ href: `${LWS}DataResource` }],
    }]});
  });

  it('lets clients replace and patch their own links, without touching the content', async() => {
    const before = await s.call(`${ROOT}x`, { as: OWNER });
    expect(await write('PUT', { linkset: [
      { anchor: 'x', license: [{ href: 'https://licence.example/', title: 'L' }], type: [{ href: 'https://type.example/T' }]},
      { anchor: 'https://other.example/', seealso: [{ href: '../y' }]},
    ]})).toBe(204);
    const after = await s.call(`${ROOT}x`, { as: OWNER });
    expect(linksOf(after)).toEqual(expect.arrayContaining([ 'type https://type.example/T', 'license https://licence.example/', `up ${ROOT}` ]));
    expect(after.headers.get('link')).toContain(`<${STORAGE}/y>; rel="seealso"; anchor="https://other.example/"`);
    expect(after.headers.get('etag')).toBe(before.headers.get('etag'));

    expect(await write('PATCH', [
      { op: 'test', path: '/linkset/0/license/0/title', value: 'L' },
      { op: 'remove', path: '/linkset/0/license' },
      { op: 'remove', path: '/linkset/1' },
    ])).toBe(204);
    expect(await read()).toMatchObject({ linkset: [{ up: [{ href: ROOT }], type: [{ href: `${LWS}DataResource` }, { href: 'https://type.example/T' }]}]});
    expect(await write('PUT', await read())).toBe(204);
  });

  it('refuses to change links that the server manages', async() => {
    const before = await read();
    const changes: [string, unknown, number][] = [
      [ 'PATCH', [{ op: 'replace', path: '/linkset/0/up/0/href', value: `${ROOT}other/` }], 409 ],
      [ 'PATCH', [{ op: 'remove', path: '/linkset/0/up' }], 409 ],
      [ 'PATCH', [{ op: 'remove', path: '/linkset/0/type/0' }], 409 ],
      [ 'PATCH', [{ op: 'add', path: '/linkset/0/up/-', value: { href: 'https://x.example/' }}], 409 ],
      [ 'PUT', { linkset: [{ anchor: `${ROOT}x`, up: [{ href: STORAGE }]}]}, 409 ],
      [ 'PUT', { linkset: [{ anchor: `${ROOT}x`, type: [{ href: `${LWS}Container` }]}]}, 409 ],
      [ 'PUT', { linkset: [{ anchor: 'https://x.example/', linkset: [{ href: linkset }]}]}, 409 ],
      [ 'PUT', { linkset: [{ license: [{ href: 'https://x.example/' }]}]}, 400 ],
      [ 'PUT', { linkset: [{ anchor: 'x', license: 'https://x.example/' }]}, 400 ],
      [ 'PUT', { linkset: [{ anchor: 'x', license: [{ href: 'https://x.example/', title: 'a"\r\nx-evil: 1' }]}]}, 400 ],
      [ 'PUT', { linkset: [{ anchor: 'x', 'bad rel>': [{ href: 'https://x.example/' }]}]}, 400 ],
      [ 'PUT', { linkset: [{ anchor: 'x', item: Array.from({ length: 40 }, (_, i) => ({ href: `https://x.example/${i}` })) }]}, 400 ],
      [ 'PUT', null, 400 ],
    ];
    for (const [ method, document, status ] of changes) {
      expect(await write(method, document), JSON.stringify(document)).toBe(status);
    }
    expect(await read()).toEqual(before);
    expect((await s.call(ROOT, { as: OWNER, method: 'POST', body: 'x', headers: { ...text, link: '<https://x.example/>; rel="up"' }})).status).toBe(400);
  });

  it('protects links with their own entity tag', async() => {
    const etag = (await s.call(linkset, { as: OWNER })).headers.get('etag')!;
    const put = async(): Promise<number> => (await s.call(linkset, {
      as: OWNER, method: 'PUT', body: '{"linkset":[]}', headers: { 'content-type': 'application/linkset+json', 'if-match': etag },
    })).status;
    expect([ await put(), await put() ]).toEqual([ 204, 412 ]);
  });

  it('keeps a Turtle description until the resource is deleted', async() => {
    const url = `${STORAGE}/description/x`;
    const empty = await s.call(url, { as: OWNER });
    expect([ empty.status, empty.headers.get('content-type'), await empty.text() ]).toEqual([ 200, 'text/turtle', '' ]);
    const put = async(body: string, type = 'text/turtle'): Promise<number> =>
      (await s.call(url, { as: OWNER, method: 'PUT', body, headers: { 'content-type': type }})).status;
    expect(await put('<> <https://x.example/p> "v" .')).toBe(204);
    await expect((await s.call(url, { as: OWNER })).text()).resolves.toBe('<> <https://x.example/p> "v" .');
    expect(await put('not turtle')).toBe(400);
    expect(await put('{}', 'application/json')).toBe(415);
    await s.call(`${ROOT}x`, { as: OWNER, method: 'DELETE' });
    expect((await s.call(url, { as: OWNER })).status).toBe(404);
    await s.make(ROOT, 'x', 'new');
    await expect((await s.call(url, { as: OWNER })).text()).resolves.toBe('');
  });
});

describe('access', () => {
  const status = async(url: string, call: Parameters<Setup['call']>[1] = {}): Promise<number> => (await s.call(url, { as: GUEST, ...call })).status;
  let notes: string;
  let note: string;
  beforeEach(async() => {
    notes = await s.make(ROOT, 'notes');
    note = await s.make(notes, 'one', 'x', { link: '<https://type.example/Note>; rel="type"' });
  });
  const collection = (refinement?: object): object => ({ target: { type: 'AssetCollection', source: `${ROOT}notes/`, ...refinement ? { refinement } : {}}});

  it('challenges anonymous requests in the same way whether or not the resource exists', async() => {
    const answers = await Promise.all([ note, `${notes}none`, `${ROOT}no/thing`, `${STORAGE}/nonsense` ].map(async(url) => s.call(url)));
    for (const answer of answers) {
      expect(answer.status).toBe(401);
      expect(answer.headers.get('www-authenticate')).toContain(`realm="${STORAGE}"`);
      expect(answer.headers.get('content-type')).toBe('application/problem+json');
      await expect(answer.json()).resolves
        .toEqual({ type: 'about:blank', title: 'Unauthorized', status: 401, detail: 'Credentials are required.' });
    }
    const metadata = await s.call('https://storage.example/.well-known/oauth-protected-resource/alice/root/x');
    await expect(metadata.json()).resolves.toMatchObject({ authorization_servers: [ 'https://access.example' ]});
  });

  it('does not tell whether a resource exists without access to it', async() => {
    expect([ await status(note), await status(`${notes}none`), await status(`${notes}none/deeper`) ]).toEqual([ 403, 403, 403 ]);
    s.grants.push(collection());
    expect([ await status(note), await status(`${notes}none`), await status(`${ROOT}none`) ]).toEqual([ 200, 404, 403 ]);
  });

  it('does not accept tokens for other storages', async() => {
    expect((await s.call('https://storage.example/bob/root/', { as: 'https://id.example/bob' })).status).toBe(401);
    expect((await s.call('https://storage.example/alicex/root/', { as: OWNER })).status).toBe(404);
  });

  it('gives the owner full access only through the clients of the storage', async() => {
    expect(await status(note, { as: OWNER })).toBe(200);
    expect(await status(note, { as: OWNER, client: 'https://game.example/id' })).toBe(403);
  });

  it('gives each action only what it covers', async() => {
    s.grants.push({ ...collection(), action: 'read' });
    expect(await status(note)).toBe(200);
    expect(await status(`${STORAGE}/linkset/notes/one`)).toBe(200);
    const put = { method: 'PUT', body: 'y', headers: text };
    const post = { method: 'POST', body: 'y', headers: text };
    expect([ await status(note, put), await status(notes, post), await status(note, { method: 'DELETE' }) ]).toEqual([ 403, 403, 403 ]);
    s.grants.push({ ...collection(), action: 'modify' });
    expect([ await status(note, put), await status(notes, post), await status(note, { method: 'DELETE' }) ]).toEqual([ 204, 403, 403 ]);
    s.grants.push({ ...collection(), action: 'create' });
    expect([ await status(notes, post), await status(ROOT, post), await status(note, { method: 'DELETE' }) ]).toEqual([ 201, 403, 403 ]);
    s.grants.push({ ...collection(), action: 'delete' });
    expect(await status(notes, { method: 'DELETE', headers: { depth: 'infinity' }})).toBe(403);
    expect(await status(note, { method: 'DELETE' })).toBe(204);
  });

  it('lets a guest create only the types and formats that a grant allows', async() => {
    s.grants.push({ ...collection({ leftOperand: 'type', operator: 'eq', rightOperand: { id: 'https://type.example/Note' }}), action: 'create' });
    s.grants.push({ ...collection({ leftOperand: 'format', operator: 'eq', rightOperand: 'image/png' }), action: 'create' });
    const post = async(headers: Record<string, string>): Promise<number> => status(notes, { method: 'POST', body: 'x', headers });
    expect(await post(text)).toBe(403);
    expect(await post({ ...text, link: '<https://type.example/Note>; rel="type"' })).toBe(201);
    expect(await post({ 'content-type': 'Image/PNG; x=y' })).toBe(201);
    expect(await status(notes, { method: 'POST', headers: { link: CONTAINER }})).toBe(403);
  });

  it('does not let a guest change a resource into something that the grant does not cover', async() => {
    s.grants.push({ ...collection({ leftOperand: 'type', operator: 'eq', rightOperand: { id: 'https://type.example/Note' }}), action: [ 'read', 'modify' ]});
    const relabel = async(type: string): Promise<number> => status(`${STORAGE}/linkset/notes/one`, {
      method: 'PUT', headers: { 'content-type': 'application/linkset+json' },
      body: JSON.stringify({ linkset: [{ anchor: note, type: [{ href: type }]}]}),
    });
    expect(await relabel('https://type.example/Other')).toBe(403);
    expect(await relabel('https://type.example/Note')).toBe(204);
    s.grants.length = 0;
    s.grants.push({ ...collection({ leftOperand: 'format', operator: 'eq', rightOperand: 'text/plain' }), action: 'modify' });
    expect(await status(note, { method: 'PUT', body: '<p>', headers: { 'content-type': 'text/html' }})).toBe(403);
    expect(await status(note, { method: 'PUT', body: 'y', headers: text })).toBe(204);
    const page = await s.make(notes, 'page', '<p>', { 'content-type': 'text/html' });
    expect(await status(page, { method: 'PUT', body: 'y', headers: text })).toBe(403);
  });

  it('lists only what the agent may read', async() => {
    await s.make(notes, 'two', 'x');
    s.grants.push({ target: [ notes, `${notes}two` ]});
    const body = await (await s.call(notes, { as: GUEST })).json() as { totalItems: number; items: { id: string }[] };
    expect([ body.totalItems, body.items.map(({ id }) => id) ]).toEqual([ 1, [ `${notes}two` ]]);
  });

  it('supports public resources', async() => {
    s.grants.push({ assignee: 'http://xmlns.com/foaf/0.1/Agent', target: note });
    expect((await s.call(note)).status).toBe(200);
    expect((await s.call(note, { method: 'DELETE' })).status).toBe(401);
  });

  it('is not misled by other spellings of a URL', async() => {
    s.grants.push(collection());
    await s.make(ROOT, 'secret', 'x');
    for (const path of [ 'notes/../secret', 'notes/%2e%2e/secret', 'notes/..%2fsecret', 'notes//..//secret', 'notes/%6fne', '/notes/one', 'notes/one/', 'NOTES/one' ]) {
      expect(await status(`${ROOT}${path}`), path).not.toBe(200);
    }
  });

  it('records every decision, and does nothing if it can not', async() => {
    s.decisions.length = 0;
    await status(note);
    await s.call(note, { as: OWNER });
    expect(s.decisions).toEqual([
      { storage: STORAGE, action: 'read', resource: note, subject: GUEST, client: 'https://manager.example/id', allowed: false, by: 'grant' },
      { storage: STORAGE, action: 'read', resource: note, subject: OWNER, client: 'https://manager.example/id', allowed: true, by: 'controller' },
    ]);
    const broken = await setUp({ options: { audit: () => {
      throw new Error('full');
    } }});
    const response = await broken.call(ROOT, { as: OWNER });
    expect([ response.status, await response.text() ]).toEqual([ 500, expect.not.stringContaining('full') ]);
  });
});

describe('failures', () => {
  /** Runs an operation again and again, failing at the first call to the database or object store, then the second, and so on. */
  it.each([
    [ 'a creation', async({ call }: Setup) => call(ROOT, { as: OWNER, method: 'POST', body: 'new', headers: { ...text, slug: 'new' }}) ],
    [ 'a replacement', async({ call }: Setup) => call(`${ROOT}old`, { as: OWNER, method: 'PUT', body: 'new', headers: text }) ],
    [ 'a deletion', async({ call }: Setup) => call(`${ROOT}old`, { as: OWNER, method: 'DELETE' }) ],
    [ 'a recursive deletion', async({ call }: Setup) => call(`${ROOT}sub/`, { as: OWNER, method: 'DELETE', headers: { depth: 'infinity' }}) ],
    [ 'a refused deletion', async({ call }: Setup) => call(`${ROOT}sub/`, { as: OWNER, method: 'DELETE' }) ],
  ])('never leave %s half done, wherever it stops', async(_name, operation) => {
    let completed = false;
    let steps = 0;
    for (; !completed; steps++) {
      for (const lost of [ 'before', 'after' ]) {
        let remaining = Infinity;
        const failing = <T extends object>(target: T): T => new Proxy(target, { get(object, name): unknown {
          const member = Reflect.get(object, name) as unknown;
          return typeof member !== 'function' ? member : async(...args: unknown[]): Promise<unknown> => {
            // Nothing works after the failure, as if the process stopped
            if (remaining-- <= 0) {
              throw new Error('stopped');
            }
            // The write is made, but its answer is lost
            const result = await (member as (...input: unknown[]) => unknown).apply(object, args);
            if (remaining === 0 && lost === 'after') {
              throw new Error('stopped');
            }
            return result;
          };
        } });
        const [ table, objects ] = [ createMemoryTable(), createMemoryObjectStore() ];
        const healthy = await setUp({ table, objects });
        await healthy.make(ROOT, 'old', 'old');
        await healthy.make(await healthy.make(ROOT, 'sub'), 'child', 'child');
        const broken = await setUp({ table: failing(table), objects: failing(objects) });
        remaining = steps;
        const response = await operation(broken);
        completed = response.status !== 500;

        const age = Date.now;
        try {
          Date.now = () => age() + 48 * 3_600_000;
          await healthy.sweep();
          await healthy.sweep();
        } finally {
          Date.now = age;
        }
        // Everything that is listed can be read, and nothing else is kept
        let contents = 0;
        const visit = async(url: string): Promise<void> => {
          const list = await healthy.call(url, { as: OWNER });
          expect(list.status).toBe(200);
          for (const item of (await list.json() as { items: { id: string; type: string }[] }).items) {
            if (item.type === 'Container') {
              await visit(item.id);
            } else {
              const read = await healthy.call(item.id, { as: OWNER });
              expect([ read.status, [ 'old', 'new', 'child' ].includes(await read.text()) ]).toEqual([ 200, true ]);
              contents += 1;
            }
          }
        };
        await visit(ROOT);
        expect(objects.size, `${steps} ${lost}`).toBe(contents);
        await expect(table.list('journal')).resolves.toEqual([]);
        // The container is usable, also if its deletion was interrupted
        if ((await healthy.call(`${ROOT}sub/`, { as: OWNER })).status === 200) {
          await healthy.make(`${ROOT}sub/`, 'more', 'x');
        }
      }
    }
    expect(steps).toBeGreaterThan(3);
  });

  it('recognise their own write if the database client repeats it', async() => {
    const table = createMemoryTable();
    const repeating: Table = {
      ...table,
      create: async(...args) => await table.create(...args) && table.create(...args),
      swap: async(...args) => await table.swap(...args) && table.swap(...args),
    };
    const { make, call, errors } = await setUp({ table: repeating });
    const url = await make(ROOT, 'x', 'a');
    expect(url).toBe(`${ROOT}x`);
    expect((await call(url, { as: OWNER, method: 'PUT', body: 'b', headers: { ...text, 'if-match': '*' }})).status).toBe(204);
    await expect((await call(url, { as: OWNER })).text()).resolves.toBe('b');
    expect(errors).toEqual([]);
  });

  it('do not lose a resource that is created after a deletion found its container empty', async() => {
    const table = createMemoryTable();
    let interrupt: (() => Promise<Response>) | undefined;
    const { make, call } = await setUp({ table: { ...table, list: async(partition) => {
      const result = await table.list(partition);
      const run = interrupt;
      interrupt = undefined;
      late = await run?.();
      return result;
    } }});
    let late: Response | undefined;
    const sub = await make(ROOT, 'sub');
    interrupt = async() => call(sub, { as: OWNER, method: 'POST', body: 'x', headers: text });
    expect((await call(sub, { as: OWNER, method: 'DELETE' })).status).toBe(204);
    expect(late?.status).toBe(409);
    expect((await call(sub, { as: OWNER })).status).toBe(404);
  });

  it('do not lose a resource that got another name than it asked for', async() => {
    const table = createMemoryTable();
    let broken = false;
    const { make, call, sweep } = await setUp({ table: { ...table, delete: async(...args) => {
      if (broken) {
        throw new Error('stopped');
      }
      return table.delete(...args);
    } }});
    await make(ROOT, 'x', 'first');
    broken = true;
    expect((await call(ROOT, { as: OWNER, method: 'POST', body: 'second', headers: { ...text, slug: 'x' }})).status).toBe(500);
    broken = false;
    await sweep(0);
    const { items } = await (await call(ROOT, { as: OWNER })).json() as { items: { id: string }[] };
    const bodies = await Promise.all(items.map(async({ id }) => (await call(id, { as: OWNER })).text()));
    expect(bodies.sort()).toEqual([ 'first', 'second' ]);
  });

  it('do not reuse the bytes of an interrupted upload', async() => {
    const url = await s.make(ROOT, 'x', 'old');
    let sent = false;
    const body = new ReadableStream({ pull(controller): void {
      if (sent) {
        controller.error(new Error('gone'));
      }
      sent = true;
      controller.enqueue(new TextEncoder().encode('half'));
    } });
    expect((await s.call(url, { as: OWNER, method: 'PUT', body, headers: text })).status).toBe(500);
    await expect((await s.call(url, { as: OWNER })).text()).resolves.toBe('old');
  });
});

describe('small parts', () => {
  it('makes safe names', () => {
    expect(nameFrom('../../etc/passwd', false)).toBe('etc-passwd');
    expect(nameFrom('%2e%2e%2f', false)).toBeUndefined();
    expect(nameFrom('Caf%C3%A9 menu.txt', false)).toBe('Caf%C3%A9-menu.txt');
    expect(nameFrom('100%', true)).toBe('100/');
    expect(nameFrom('😀\uD800', false)).toBeUndefined();
    expect(nameFrom('𠀀'.repeat(100), false)).toBe('%F0%A0%80%80'.repeat(60));
    expect(nameFrom(null, true)).toBeUndefined();
  });

  it('reads ranges', () => {
    expect(parseRange('bytes=0-', 0)).toBe('unsatisfiable');
    expect(parseRange('bytes=-0', 5)).toBe('unsatisfiable');
    expect(parseRange('bytes=3-1', 5)).toBeUndefined();
    expect(parseRange('bytes=0-1,3-4', 5)).toBeUndefined();
    expect(parseRange('items=0-1', 5)).toBeUndefined();
    expect(applyJsonPatch(1, [])).toBe(1);
  });
});

describe('adapters', () => {
  const bytes = Buffer.from([ 0xFF, 0xD8, 0, 1, 2, 0x80 ]);

  it('stream binary content through a Node.js server', async() => {
    const { call } = await setUp();
    const server = createServer(toNodeListener(async(request) => {
      const headers = new Headers(request.headers);
      headers.delete('authorization');
      return call(request.url, {
        as: OWNER, method: request.method, body: request.body ?? undefined, headers: Object.fromEntries(headers),
      });
    }, 'https://storage.example'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const large = Buffer.alloc(3 * 1024 * 1024, 'abc');
      for (const body of [ bytes, large ]) {
        const created = await fetch(`${origin}/alice/root/`, { method: 'POST', body, headers: { 'content-type': 'image/jpeg', 'slug': randomUUID() }});
        expect(created.status).toBe(201);
        const path = new URL(created.headers.get('location')!).pathname;
        const read = await fetch(`${origin}${path}`);
        expect(Buffer.from(await read.arrayBuffer()).equals(body)).toBe(true);
        const head = await fetch(`${origin}${path}`, { method: 'HEAD' });
        expect(head.headers.get('content-length')).toBe(`${body.length}`);
      }
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });

  it('carry binary content through Lambda', async() => {
    const { call } = await setUp();
    const lambda = toLambdaHandler(async(request) => call(request.url, {
      as: OWNER, method: request.method, body: request.body ?? undefined, headers: Object.fromEntries(request.headers),
    }), 'https://storage.example');
    const event = (method: string, rawPath: string, body?: Buffer): Parameters<typeof lambda>[0] => ({
      rawPath, rawQueryString: '', headers: { 'content-type': 'text/plain' }, isBase64Encoded: true,
      body: body?.toString('base64'), requestContext: { http: { method }},
    });
    const created = await lambda(event('POST', '/alice/root/', bytes));
    const read = await lambda(event('GET', new URL(created.headers.location!).pathname));
    expect([ read.isBase64Encoded, Buffer.from(read.body, 'base64').equals(bytes) ]).toEqual([ true, true ]);

    // Lambda refuses answers of more than 6 MB, after encoding
    for (const content of [ Buffer.alloc(4 * 1024 * 1024, '"\n'), Buffer.alloc(4 * 1024 * 1024, 'text'), Buffer.alloc(4 * 1024 * 1024, 0xFF) ]) {
      const large = await lambda(event('POST', '/alice/root/', content));
      const answer = await lambda(event('GET', new URL(large.headers.location!).pathname));
      expect(JSON.stringify(answer).length).toBeLessThan(6 * 1024 * 1024);
      expect(Buffer.from(answer.body, answer.isBase64Encoded ? 'base64' : 'utf8').equals(content)).toBe(true);
    }
  });
});
