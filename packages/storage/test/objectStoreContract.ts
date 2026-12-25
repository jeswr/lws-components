import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { Bytes, ObjectStore } from '../src/index.js';

const hash = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const streamOf = (bytes: Uint8Array): Bytes => new Blob([ bytes as BlobPart ]).stream();
const read = async(body?: Bytes): Promise<Buffer> => Buffer.from(await new Response(body as BodyInit).arrayBuffer());

/** What every object store must do. Run against each service. */
export function testObjectStore(open: () => ObjectStore): void {
  it.each([ 0, 1, 1000, 12 * 1024 * 1024 ])('stores and returns %i bytes', async(size) => {
    const store = open();
    const key = randomUUID();
    const bytes = randomBytes(size);
    await store.put(key, streamOf(bytes), 'image/png');
    expect(hash(await read(await store.get(key)))).toBe(hash(bytes));
    if (size > 100) {
      expect(hash(await read(await store.get(key, { start: 10, end: 99 })))).toBe(hash(bytes.subarray(10, 100)));
      expect(hash(await read(await store.get(key, { start: size - 1, end: size - 1 })))).toBe(hash(bytes.subarray(-1)));
    }
    await store.delete(key);
    await store.delete(key);
    await expect(store.get(key)).resolves.toBeUndefined();
  });

  it.each([ 100, 7 * 1024 * 1024 ])('keeps nothing of an upload that fails after %i bytes', async(size) => {
    const store = open();
    const key = randomUUID();
    let sent = false;
    const body = new ReadableStream<Uint8Array>({ pull(controller): void {
      if (sent) {
        controller.error(new Error('interrupted'));
      } else {
        sent = true;
        controller.enqueue(randomBytes(size));
      }
    } });
    await expect(store.put(key, body, 'text/plain')).rejects.toThrow();
    await expect(store.get(key)).resolves.toBeUndefined();
  });
}
