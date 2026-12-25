import { randomUUID } from 'node:crypto';
import type { Table } from '@lws-components/gateway';
import type { ClientLinks } from './links.js';
import type { Bytes, ByteRange, ObjectStore } from './objectStore.js';

export interface Content { object: string; size: number; contentType: string; version: string }

interface BaseRecord extends ClientLinks {
  /** Never reused, also not for a new resource with the same name. */
  id: string;
  /** Changes with every write to this record, so that writes can not overwrite each other. */
  revision: string;
  created: string;
  modified: string;
  linksVersion: string;
  /** Turtle about the resource. Absent if a client never wrote any. */
  description?: Content;
}
export interface DataRecord extends BaseRecord { kind: 'data'; content: Content }
export interface ContainerRecord extends BaseRecord {
  kind: 'container';
  /** Set while the container is checked for members before it is deleted. */
  deleting?: boolean;
}
export type ResourceRecord = DataRecord | ContainerRecord;

export interface Resource<T extends ResourceRecord = ResourceRecord> {
  uri: string;
  record: T;
  /** The containers from the storage root down to the parent. Empty for the root. */
  ancestors: Resource<ContainerRecord>[];
  /** Where the record is kept. */
  address: { partition: string; key: string };
}

/** Something to clean up unless the write that it belongs to completed. */
type JournalEntry = { time: number; partition: string; key: string } & ({ object: string } | { container: string });

const HOUR = 3_600_000;
const JOURNAL = 'journal';
const members = (container: string): string => `in|${container}`;

export type ChangeOutcome = 'done' | 'changed' | 'not-empty';

/**
 * Keeps resources in a table, and their bytes in an object store.
 *
 * The members of a container are the entries of one table partition, named after the internal ID of the container.
 * So one write both creates a resource and lists it in its container, and deleting the entry of a container makes
 * everything in it unreachable at once.
 *
 * Bytes are written before the entry that refers to them, and removed after it. A journal remembers what to clean up
 * if the process stops in between: see {@link sweep}.
 */
export class StorageRepository {
  public constructor(private readonly table: Table, private readonly objects: ObjectStore) {}

  /** The root container of a storage, which is created when it is first needed. */
  public async root(storage: string, uri: string): Promise<Resource<ContainerRecord>> {
    const address = { partition: 'root', key: storage };
    let record = await this.table.get(address.partition, address.key) as ContainerRecord | undefined;
    if (!record) {
      await this.table.create(address.partition, address.key, newContainer({ types: [], links: []}));
      record = await this.table.get(address.partition, address.key) as ContainerRecord;
    }
    return { uri, record, ancestors: [], address };
  }

  /**
   * Finds a resource by the segments of its path below the root. Segments of containers end in a slash.
   * If it does not exist, returns the containers that do exist on the way to it.
   */
  public async find(
    root: Resource<ContainerRecord>,
    segments: readonly string[],
  ): Promise<{ resource?: Resource; nearest: Resource<ContainerRecord>[] }> {
    const nearest = [ root ];
    let resource: Resource = root;
    for (const segment of segments) {
      const parent = nearest.at(-1)!;
      const address = { partition: members(parent.record.id), key: segment };
      const record = await this.table.get(address.partition, address.key) as ResourceRecord | undefined;
      if (!record) {
        return { nearest };
      }
      resource = { uri: `${parent.uri}${segment}`, record, ancestors: [ ...nearest ], address };
      if (record.kind === 'container') {
        nearest.push(resource as Resource<ContainerRecord>);
      }
    }
    return { resource, nearest };
  }

  /** All members of a container, sorted by name. */
  public async members(container: Resource<ContainerRecord>): Promise<Resource[]> {
    const partition = members(container.record.id);
    return (await this.table.list(partition))
      .sort((a, b): number => a.key < b.key ? -1 : 1)
      .map(({ key, value }): Resource => ({
        uri: `${container.uri}${key}`,
        record: value as ResourceRecord,
        ancestors: [ ...container.ancestors, container ],
        address: { partition, key },
      }));
  }

  public async read(content: Content, range?: ByteRange): Promise<Bytes | undefined> {
    return this.objects.get(content.object, range);
  }

  public async signedUrl(content: Content, seconds: number): Promise<string | undefined> {
    return this.objects.signedUrl?.(content.object, seconds);
  }

  /** Stores bytes that `address` will refer to. Call `discard` if that does not happen. */
  public async write(address: Resource['address'], body: Bytes, contentType: string, maxBytes: number): Promise<Content> {
    const object = randomUUID();
    let size = 0;
    const counter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller): void {
        size += chunk.byteLength;
        if (size > maxBytes) {
          controller.error(new ContentTooLargeError());
        } else {
          controller.enqueue(chunk);
        }
      },
    });
    await this.remember({ ...address, object });
    try {
      await this.objects.put(object, body.pipeThrough(counter), contentType);
    } catch (error: unknown) {
      await this.discard(object);
      throw size > maxBytes ? new ContentTooLargeError() : error;
    }
    return { object, size, contentType, version: randomUUID() };
  }

  /** Changes which address will refer to bytes that were already stored. */
  public async readdress(address: Resource['address'], { object }: Content): Promise<void> {
    await this.remember({ ...address, object });
  }

  /** Removes bytes that nothing refers to. */
  public async discard(object: string): Promise<void> {
    await this.objects.delete(object);
    await this.table.delete(JOURNAL, object);
  }

  /**
   * Adds a member to a container. Returns undefined if the name is taken,
   * or 'gone' if the container was deleted at the same time.
   */
  public async create(
    root: Resource<ContainerRecord>,
    parent: Resource<ContainerRecord>,
    name: string,
    record: ResourceRecord,
  ): Promise<Resource | 'gone' | undefined> {
    const address = { partition: members(parent.record.id), key: name };
    if (!await this.table.create(address.partition, address.key, record) && !await this.holds(address, record)) {
      return undefined;
    }
    // A deletion marks the container before it looks for members, and this looks for the mark after adding one.
    // So at least one of the two sees the other, and no resource is lost in a deleted container.
    const names = [ ...parent.ancestors.slice(1), parent ].filter(({ address: { partition }}): boolean => partition !== 'root')
      .map(({ address: { key }}): string => key);
    const { resource } = await this.find(root, names);
    if (resource?.record.id !== parent.record.id || (resource.record as ContainerRecord).deleting) {
      await this.table.swap(address.partition, address.key, record, undefined);
      return 'gone';
    }
    if (record.kind === 'data') {
      await this.table.delete(JOURNAL, record.content.object);
    }
    return { uri: `${parent.uri}${name}`, record, ancestors: [ ...parent.ancestors, parent ], address };
  }

  /** Changes a resource. Returns undefined if it was changed or deleted in the meantime. */
  public async update<T extends ResourceRecord>(resource: Resource<T>, change: Partial<T>): Promise<Resource<T> | undefined> {
    const { address: { partition, key }, record } = resource;
    const next: T = { ...record, ...change, revision: randomUUID() };
    const [ before, after ] = [ objectsOf(record), objectsOf(next) ];
    const replaced = before.filter((object): boolean => !after.includes(object));
    for (const object of replaced) {
      await this.remember({ partition, key, object });
    }
    if (!await this.table.swap(partition, key, record, next) && !await this.holds(resource.address, next)) {
      return undefined;
    }
    for (const object of after.filter((entry): boolean => !before.includes(entry))) {
      await this.table.delete(JOURNAL, object);
    }
    for (const object of replaced) {
      await this.discard(object);
    }
    return { ...resource, record: next };
  }

  /** Deletes a resource. With `recursive`, a container is deleted with everything in it. */
  public async delete(resource: Resource, recursive: boolean): Promise<ChangeOutcome> {
    const { address: { partition, key }, record } = resource;
    let current = record;
    if (record.kind === 'container') {
      await this.remember({ partition, key, container: record.id });
      if (!recursive) {
        current = { ...record, deleting: true, revision: randomUUID() };
        if (!await this.table.swap(partition, key, record, current)) {
          return 'changed';
        }
        if ((await this.table.list(members(record.id))).length > 0) {
          const { deleting, ...restored } = current;
          await this.table.swap(partition, key, current, { ...restored, revision: randomUUID() });
          return 'not-empty';
        }
      }
    }
    const objects = objectsOf(record);
    for (const object of objects) {
      await this.remember({ partition, key, object });
    }
    if (!await this.table.swap(partition, key, current, undefined)) {
      return 'changed';
    }
    for (const object of objects) {
      await this.discard(object);
    }
    if (record.kind === 'container' && !recursive) {
      await this.table.delete(JOURNAL, record.id);
    }
    return 'done';
  }

  /**
   * Removes what interrupted writes and recursive deletions left behind. Run this every few minutes.
   * Uploads must not take longer than `maxUploadMs`: after that, their bytes count as abandoned.
   */
  public async sweep(maxUploadMs = 24 * HOUR): Promise<{ objects: number; containers: number }> {
    const result = { objects: 0, containers: 0 };
    for (const { key: id, value } of await this.table.list(JOURNAL)) {
      const entry = value as JournalEntry;
      const age = Date.now() - entry.time;
      const record = await this.table.get(entry.partition, entry.key) as ResourceRecord | undefined;
      if ('object' in entry) {
        if (age < maxUploadMs) {
          continue;
        }
        if (record && objectsOf(record).includes(entry.object)) {
          await this.table.delete(JOURNAL, id);
        } else {
          await this.discard(entry.object);
          result.objects += 1;
        }
      } else if (record?.id !== entry.container) {
        await this.empty(entry.container, result);
        await this.table.delete(JOURNAL, id);
        result.containers += 1;
      } else if (age > HOUR) {
        // The deletion did not complete
        if ((record as ContainerRecord).deleting) {
          const { deleting, ...restored } = record as ContainerRecord;
          await this.table.swap(entry.partition, entry.key, record, { ...restored, revision: randomUUID() });
        }
        await this.table.delete(JOURNAL, id);
      }
    }
    return result;
  }

  /** Removes the members of a container that can no longer be reached. */
  private async empty(container: string, result: { objects: number }): Promise<void> {
    const partition = members(container);
    for (const { key, value } of await this.table.list(partition)) {
      const record = value as ResourceRecord;
      if (record.kind === 'container') {
        await this.empty(record.id, result);
      }
      for (const object of objectsOf(record)) {
        await this.discard(object);
        result.objects += 1;
      }
      await this.table.delete(partition, key);
    }
  }

  /**
   * Whether a write that seemed to fail was made after all. That happens if the answer of the database is lost
   * and its client repeats the write, which then finds its own result.
   */
  private async holds({ partition, key }: Resource['address'], record: ResourceRecord): Promise<boolean> {
    const current = await this.table.get(partition, key) as ResourceRecord | undefined;
    return current?.revision === record.revision;
  }

  private async remember(
    entry: { partition: string; key: string } & ({ object: string } | { container: string }),
  ): Promise<void> {
    await this.table.put(JOURNAL, 'object' in entry ? entry.object : entry.container, { ...entry, time: Date.now() });
  }
}

export class ContentTooLargeError extends Error {}

function objectsOf(record: ResourceRecord): string[] {
  return [
    ...record.kind === 'data' ? [ record.content.object ] : [],
    ...record.description ? [ record.description.object ] : [],
  ];
}

function base(client: ClientLinks): Omit<BaseRecord, 'description'> {
  const now = new Date().toISOString();
  return {
    types: client.types, links: client.links,
    id: randomUUID(), revision: randomUUID(), linksVersion: randomUUID(), created: now, modified: now,
  };
}

export const newContainer = (client: ClientLinks): ContainerRecord => ({ kind: 'container', ...base(client) });
export const newData = (client: ClientLinks, content: Content): DataRecord => ({ kind: 'data', ...base(client), content });
