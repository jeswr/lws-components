import { expect, it } from 'vitest';
import type { Table } from '@lws-components/gateway';
import type { ObjectStore } from '../src/index.js';
import { OWNER, ROOT, setUp } from './setup.js';

/** The behaviour that depends on the database and object store. Run against each pair. */
export function testStorage(open: () => { table: Table; objects: ObjectStore }): void {
  it('creates, reads, replaces, lists and deletes', async() => {
    const { call, make, sweep, errors } = await setUp(open());
    const base = await make(ROOT, crypto.randomUUID());
    const notes = await make(base, 'nötes & more');
    const note = await make(notes, 'one.txt', 'first', { link: '<https://type.example/Note>; rel="type"' });
    await expect((await call(note, { as: OWNER })).text()).resolves.toBe('first');
    expect((await call(note, { as: OWNER, method: 'PUT', body: 'second', headers: { 'content-type': 'text/markdown' }})).status).toBe(204);
    const ranged = await call(note, { as: OWNER, headers: { range: 'bytes=1-3' }});
    expect([ ranged.status, await ranged.text() ]).toEqual([ 206, 'eco' ]);
    await expect((await call(notes, { as: OWNER })).json()).resolves.toMatchObject({
      totalItems: 1,
      items: [{ id: note, type: [ 'DataResource', 'https://type.example/Note' ], representations: [{ format: 'text/markdown', size: 6 }]}],
    });
    expect((await call(notes, { as: OWNER, method: 'DELETE' })).status).toBe(409);
    expect((await call(note, { as: OWNER, method: 'DELETE' })).status).toBe(204);
    expect((await call(note, { as: OWNER })).status).toBe(404);
    await make(notes, 'two.txt', 'x');
    expect((await call(base, { as: OWNER, method: 'DELETE', headers: { depth: 'infinity' }})).status).toBe(204);
    expect((await call(notes, { as: OWNER })).status).toBe(404);
    expect((await sweep(0)).containers).toBeGreaterThan(0);
    expect(errors).toEqual([]);
  });

  it('gives racing creations with one name different URLs, and loses none', async() => {
    const { call, make } = await setUp(open());
    const base = await make(ROOT, crypto.randomUUID());
    const urls = await Promise.all([ 'a', 'b', 'c', 'd', 'e' ].map(async(body) => make(base, 'same.txt', body)));
    expect(new Set(urls).size).toBe(5);
    const bodies = await Promise.all(urls.map(async(url) => (await call(url, { as: OWNER })).text()));
    expect(bodies).toEqual([ 'a', 'b', 'c', 'd', 'e' ]);
  });

  it('lets one of several conditional updates win', async() => {
    const { call, make } = await setUp(open());
    const url = await make(await make(ROOT, crypto.randomUUID()), 'x', 'old');
    const etag = (await call(url, { as: OWNER, method: 'HEAD' })).headers.get('etag')!;
    const answers = await Promise.all([ '1', '2', '3', '4' ].map(async(body) => call(url, {
      as: OWNER, method: 'PUT', body, headers: { 'content-type': 'text/plain', 'if-match': etag },
    })));
    expect(answers.map(({ status }) => status).sort()).toEqual([ 204, 412, 412, 412 ]);
    const winner = answers.findIndex(({ status }) => status === 204);
    const now = await call(url, { as: OWNER });
    expect([ await now.text(), now.headers.get('etag') ]).toEqual([ `${winner + 1}`, answers[winner]!.headers.get('etag') ]);
  });

  it('never loses a resource when its container is deleted at the same time', async() => {
    const { call, make } = await setUp(open());
    const base = await make(ROOT, crypto.randomUUID());
    for (let i = 0; i < 8; i++) {
      const container = await make(base, `c${i}`);
      const [ created, deleted ] = await Promise.all([
        call(container, { as: OWNER, method: 'POST', body: 'x', headers: { 'content-type': 'text/plain', slug: 'x' }}),
        call(container, { as: OWNER, method: 'DELETE' }),
      ]);
      if (created.status === 201) {
        expect(deleted.status).toBe(409);
        expect((await call(created.headers.get('location')!, { as: OWNER })).status).toBe(200);
      } else {
        expect([ 404, 409 ]).toContain(created.status);
        expect([ 204, 409 ]).toContain(deleted.status);
      }
    }
  });
}
