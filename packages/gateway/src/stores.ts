import { createHash, randomBytes } from 'node:crypto';
import type { AccessRecord, AccessStore } from '@lws-components/access-grants';
import { isWithin, parseHttpUrl } from '@lws-components/common';
import type { AccountLinks } from '@lws-components/identity-bridge';
import type { PolicyIndex } from '@lws-components/policy-cedar';
import type { Table } from './table.js';

export interface Storage {
  /** URI of the storage, which is also its realm. */
  uri: string;
  /** Agents that may grant and revoke access. */
  controllers: string[];
  /** Clients that controllers may do this with. Any client if absent, which LWS advises against. */
  clients?: string[];
}

/** The storages that a deployment manages. */
export interface StorageDirectory {
  get: (uri: string) => Promise<Storage | undefined>;
  /** Finds the most specific storage that contains a resource. */
  find: (resource: string) => Promise<Storage | undefined>;
  list: () => Promise<Storage[]>;
  put: (storage: Storage) => Promise<void>;
}

/** Storages are found at most this many path segments below the origin. */
const MAX_DEPTH = 4;

export function createStorageDirectory(table: Table): StorageDirectory {
  const get = async(uri: string): Promise<Storage | undefined> => {
    const value = await table.get('storage', uri) as Omit<Storage, 'uri'> | undefined;
    return value && { ...value, uri };
  };
  return {
    get,
    find: async(resource): Promise<Storage | undefined> => {
      const url = parseHttpUrl(resource);
      if (!url) {
        return undefined;
      }
      const segments = url.pathname.split('/').slice(1, MAX_DEPTH + 1);
      const candidates = new Set([ url.origin, `${url.origin}/` ]);
      for (let i = 1; i <= segments.length; i++) {
        const path = `${url.origin}/${segments.slice(0, i).join('/')}`;
        candidates.add(path).add(`${path}/`);
      }
      const found = await Promise.all([ ...candidates ].filter((uri): boolean => isWithin(uri, resource)).map(get));
      return found.filter((storage): boolean => storage !== undefined)
        .sort((a, b): number => b!.uri.length - a!.uri.length)[0];
    },
    list: async(): Promise<Storage[]> => (await table.list('storage'))
      .map(({ key, value }): Storage => ({ ...value as Omit<Storage, 'uri'>, uri: key })),
    put: async({ uri, ...storage }): Promise<void> => {
      if (!parseHttpUrl(uri)) {
        throw new Error('The storage must be an absolute URL.');
      }
      await table.put('storage', uri, storage);
    },
  };
}

/**
 * Keeps access requests and grants.
 *
 * Records are grouped by storage, so decisions read one group. A second entry leads from the ID of a record to its
 * storage. It is written first and removed last, so an interrupted write never hides an enforced grant.
 */
export function createAccessStore(table: Table, directory: StorageDirectory): AccessStore {
  const group = (kind: AccessRecord['kind'], storage: string): string => `${kind}|${storage}`;
  const locate = async(id: string): Promise<string | undefined> => await table.get('record', id) as string | undefined;
  return {
    put: async(record): Promise<void> => {
      await table.put('record', record.id, group(record.kind, record.storage));
      await table.put(group(record.kind, record.storage), record.id, record);
    },
    get: async(id): Promise<AccessRecord | undefined> => {
      const partition = await locate(id);
      return partition === undefined ? undefined : await table.get(partition, id) as AccessRecord | undefined;
    },
    list: async(kind, storage): Promise<AccessRecord[]> => {
      const storages = storage === undefined ? (await directory.list()).map(({ uri }): string => uri) : [ storage ];
      const lists = await Promise.all(storages.map(async(uri) => table.list(group(kind, uri))));
      return lists.flat().map(({ value }): AccessRecord => value as AccessRecord);
    },
    delete: async(id): Promise<void> => {
      const partition = await locate(id);
      if (partition !== undefined) {
        await table.delete(partition, id);
        await table.delete('record', id);
      }
    },
  };
}

export function createPolicyIndex(table: Table): PolicyIndex {
  const partition = (grant: string): string => `policy|${grant}`;
  const get = async(grant: string): Promise<string[]> => (await table.list(partition(grant))).map(({ key }): string => key);
  return {
    get,
    add: async(grant, policy): Promise<void> => table.put(partition(grant), policy, true),
    remove: async(grant): Promise<void> => {
      for (const policy of await get(grant)) {
        await table.delete(partition(grant), policy);
      }
    },
  };
}

/**
 * Gives every account a random agent identifier when it is first seen, and remembers it.
 * An operator can link a second account to the same agent by writing its entry, for example to change provider.
 */
export function createTableLinks(table: Table): AccountLinks {
  return {
    identifierFor: async(issuer, subject): Promise<string> => {
      const account = createHash('sha256').update(JSON.stringify([ issuer, subject ])).digest('hex');
      const known = await table.get('account', account) as string | undefined;
      if (known !== undefined) {
        return known;
      }
      const agent = randomBytes(16).toString('hex');
      await table.put('agent', agent, true);
      if (await table.create('account', account, agent)) {
        return agent;
      }
      // Another request for the same account was faster
      await table.delete('agent', agent);
      return await table.get('account', account) as string;
    },
    exists: async(identifier): Promise<boolean> => await table.get('agent', identifier) !== undefined,
  };
}
