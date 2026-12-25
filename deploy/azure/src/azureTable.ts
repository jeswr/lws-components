import type { TableClient } from '@azure/data-tables';
import { odata, RestError } from '@azure/data-tables';
import type { Table } from '@lws-components/gateway';

/** Longest value that fits in one string property. */
const MAX_LENGTH = 32_000;

/** Keys are encoded, because Azure does not allow slashes and some other characters in them. */
const encode = (value: string): string => Buffer.from(value).toString('base64url');
const decode = (value: string): string => Buffer.from(value, 'base64url').toString('utf8');

/** Azure Table Storage, or the table API of Cosmos DB if its account uses strong consistency. */
export function createAzureTable(client: TableClient): Table {
  const entity = (partition: string, key: string, value: unknown) => {
    const text = JSON.stringify(value);
    if (text.length > MAX_LENGTH) {
      throw new Error('The value is too large for Azure Table Storage.');
    }
    return { partitionKey: encode(partition), rowKey: encode(key), value: text };
  };
  const has = (error: unknown, status: number): boolean => error instanceof RestError && error.statusCode === status;
  return {
    put: async(partition, key, value): Promise<void> => {
      await client.upsertEntity(entity(partition, key, value), 'Replace');
    },
    create: async(partition, key, value): Promise<boolean> => {
      try {
        await client.createEntity(entity(partition, key, value));
        return true;
      } catch (error: unknown) {
        if (has(error, 409)) {
          return false;
        }
        throw error;
      }
    },
    swap: async(partition, key, previous, next): Promise<boolean> => {
      try {
        const { value, etag } = await client.getEntity<{ value: string }>(encode(partition), encode(key));
        if (value !== JSON.stringify(previous)) {
          return false;
        }
        // The entity tag makes sure that this is still the value that was compared
        await (next === undefined ?
          client.deleteEntity(encode(partition), encode(key), { etag }) :
          client.updateEntity(entity(partition, key, next), 'Replace', { etag }));
        return true;
      } catch (error: unknown) {
        if (has(error, 404) || has(error, 412)) {
          return false;
        }
        throw error;
      }
    },
    get: async(partition, key): Promise<unknown> => {
      try {
        const { value } = await client.getEntity<{ value: string }>(encode(partition), encode(key));
        return JSON.parse(value);
      } catch (error: unknown) {
        if (has(error, 404)) {
          return undefined;
        }
        throw error;
      }
    },
    list: async(partition) => {
      const entries: { key: string; value: unknown }[] = [];
      const filter = odata`PartitionKey eq ${encode(partition)}`;
      for await (const { rowKey, value } of client.listEntities<{ value: string }>({ queryOptions: { filter }})) {
        entries.push({ key: decode(rowKey!), value: JSON.parse(value) as unknown });
      }
      return entries;
    },
    delete: async(partition, key): Promise<void> => {
      try {
        await client.deleteEntity(encode(partition), encode(key));
      } catch (error: unknown) {
        if (!has(error, 404)) {
          throw error;
        }
      }
    },
  };
}
