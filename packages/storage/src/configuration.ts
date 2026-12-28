import type { AccessStore } from '@lws-components/access-grants';
import { StoreEnforcement } from '@lws-components/access-grants';
import type { FetchJson } from '@lws-components/common';
import type { Table } from '@lws-components/gateway';
import { createAccessStore, createStorageDirectory, log, required } from '@lws-components/gateway';
import type { ObjectStore } from './objectStore.js';
import type { Authorizer, StorageServer } from './server.js';
import { createStorageServer } from './server.js';

export interface StorageParts {
  env: Record<string, string | undefined>;
  /** The table of the access service, which this only reads: it has the storages and the grants. */
  accessTable: Table;
  /** The table for the metadata of resources. */
  table: Table;
  objects: ObjectStore;
  /** Decides about grants. By default, this reads them from the table. */
  authorizer?: (store: AccessStore) => Authorizer;
  fetchJson?: FetchJson;
  /** Limits of the platform. `MAX_UPLOAD_BYTES` replaces the first one. */
  maxBytes?: number;
  redirectAbove?: number;
  /** Members on one page of a container listing. */
  pageSize?: number;
}

/** A storage server next to a deployed gateway, configured with `AUTHORIZATION_SERVER` and optionally `MAX_UPLOAD_BYTES`. */
export function storageFromEnvironment(parts: StorageParts): StorageServer {
  const { env, accessTable, table, objects, fetchJson, redirectAbove, pageSize } = parts;
  const directory = createStorageDirectory(accessTable);
  const store = createAccessStore(accessTable, directory);
  const authorizationServer = required(env, 'AUTHORIZATION_SERVER');
  const maxBytes = env.MAX_UPLOAD_BYTES ? Number(env.MAX_UPLOAD_BYTES) : parts.maxBytes;
  if (maxBytes !== undefined && !(maxBytes > 0)) {
    throw new Error('MAX_UPLOAD_BYTES must be a positive number.');
  }
  return createStorageServer({
    directory,
    table,
    objects,
    authorizer: parts.authorizer?.(store) ?? new StoreEnforcement(store),
    authorizationServer,
    accessEndpoints: { requests: `${authorizationServer}/requests/`, grants: `${authorizationServer}/grants/` },
    fetchJson,
    maxBytes,
    redirectAbove,
    pageSize,
    audit: (decision): void => log('access', decision),
    onError: (error): void => log('error', { reason: error instanceof Error ? error.message : 'unknown' }),
  });
}
