import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { Table } from '../src/index.js';
import { createAccessStore, createStorageDirectory, createTableLinks } from '../src/index.js';

/** What every table must do. Run against each database. */
export function testTable(open: () => Table): void {
  it('stores, replaces, lists and deletes values', async() => {
    const table = open();
    const partition = `test|https://s.example/${randomUUID()}/?a#b\\ü`;
    const key = 'https://s.example/x/y?z=1&ü';
    await expect(table.get(partition, key)).resolves.toBeUndefined();
    await expect(table.list(partition)).resolves.toEqual([]);
    await table.put(partition, key, { a: 1 });
    await table.put(partition, key, { a: [ 'ü', null, true ]});
    await table.put(partition, 'other', 'text');
    await expect(table.get(partition, key)).resolves.toEqual({ a: [ 'ü', null, true ]});
    expect((await table.list(partition)).sort((a, b) => a.key.localeCompare(b.key)))
      .toEqual([{ key, value: { a: [ 'ü', null, true ]}}, { key: 'other', value: 'text' }]);
    await table.delete(partition, key);
    await table.delete(partition, key);
    await expect(table.list(partition)).resolves.toHaveLength(1);
  });

  it('creates a value only once, also when requests race', async() => {
    const table = open();
    const partition = randomUUID();
    const results = await Promise.all(Array.from({ length: 10 }, async(_, i) => table.create(partition, 'k', i)));
    expect(results.filter(Boolean)).toHaveLength(1);
    await expect(table.get(partition, 'k')).resolves.toBe(results.indexOf(true));
  });

  it('swaps a value only if it did not change', async() => {
    const table = open();
    const partition = randomUUID();
    const first = { b: 'ü', a: [ 1, { z: null }]};
    await expect(table.swap(partition, 'k', first, { n: 0 })).resolves.toBe(false);
    await table.put(partition, 'k', first);
    const results = await Promise.all(Array.from({ length: 10 }, async(_, n) =>
      table.swap(partition, 'k', await table.get(partition, 'k'), { n })));
    expect(results.filter(Boolean).length).toBeGreaterThan(0);
    const current = await table.get(partition, 'k');
    await expect(table.swap(partition, 'k', first, undefined)).resolves.toBe(false);
    await expect(table.get(partition, 'k')).resolves.toEqual(current);
    const raced = await Promise.all(Array.from({ length: 10 }, async(_, n) => table.swap(partition, 'k', current, { won: n })));
    expect(raced.filter(Boolean)).toHaveLength(1);
    await expect(table.get(partition, 'k')).resolves.toEqual({ won: raced.indexOf(true) });
    await expect(table.swap(partition, 'k', { won: raced.indexOf(true) }, undefined)).resolves.toBe(true);
    await expect(table.get(partition, 'k')).resolves.toBeUndefined();
  });

  it('lists more values than fit in one page', async() => {
    const table = open();
    const partition = randomUUID();
    const value = 'x'.repeat(20_000);
    await Promise.all(Array.from({ length: 120 }, async(_, i) => table.put(partition, `${i}`, value)));
    await expect(table.list(partition)).resolves.toHaveLength(120);
  });

  it('gives an account one agent, also when its first requests race', async() => {
    const links = createTableLinks(open());
    const account = randomUUID();
    const agents = await Promise.all(Array.from({ length: 10 }, async() => links.identifierFor('https://idp.example', account)));
    expect(new Set(agents).size).toBe(1);
    await expect(links.exists(agents[0]!)).resolves.toBe(true);
    await expect(links.exists('f'.repeat(32))).resolves.toBe(false);
    await expect(links.identifierFor('https://other.example', account)).resolves.not.toBe(agents[0]);
  });

  it('keeps access records by storage', async() => {
    const table = open();
    const directory = createStorageDirectory(table);
    const base = `https://${randomUUID()}.example`;
    await directory.put({ uri: `${base}/a`, controllers: []});
    await directory.put({ uri: `${base}/b/`, controllers: []});
    const store = createAccessStore(table, directory);
    const record = (id: string, storage: string) => ({
      id: `${base}/grants/${id}`, storage: `${base}${storage}`, kind: 'AccessGrant' as const, state: 'active' as const,
      creator: 'https://id.example/x', created: '2026-01-01T00:00:00.000Z', document: { id },
    });
    await store.put(record('1', '/a'));
    await store.put(record('2', '/b/'));
    await expect(store.get(`${base}/grants/1`)).resolves.toEqual(record('1', '/a'));
    await expect(store.list('AccessGrant', `${base}/a`)).resolves.toEqual([ record('1', '/a') ]);
    expect((await store.list('AccessGrant')).filter(({ id }) => id.startsWith(base))).toHaveLength(2);
    await expect(store.list('AccessRequest', `${base}/a`)).resolves.toEqual([]);
    await store.delete(`${base}/grants/1`);
    await expect(store.get(`${base}/grants/1`)).resolves.toBeUndefined();
    await expect(store.list('AccessGrant', `${base}/a`)).resolves.toEqual([]);
  });
}
