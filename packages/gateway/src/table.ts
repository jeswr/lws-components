/**
 * The little that this repository needs from a database, so that DynamoDB, Azure Table Storage and others are easy
 * to support. Reads must be strongly consistent: revocation depends on it.
 */
export interface Table {
  put: (partition: string, key: string, value: unknown) => Promise<void>;
  /** Writes the value only if there is none. Returns whether it was written. Must be atomic. */
  create: (partition: string, key: string, value: unknown) => Promise<boolean>;
  get: (partition: string, key: string) => Promise<unknown>;
  list: (partition: string) => Promise<{ key: string; value: unknown }[]>;
  /** Must succeed if there is no value. */
  delete: (partition: string, key: string) => Promise<void>;
}

/** Keeps values in memory, for tests and development. */
export function createMemoryTable(): Table {
  const partitions = new Map<string, Map<string, string>>();
  const of = (name: string): Map<string, string> => {
    const partition = partitions.get(name) ?? new Map<string, string>();
    partitions.set(name, partition);
    return partition;
  };
  return {
    put: async(partition, key, value): Promise<void> => void of(partition).set(key, JSON.stringify(value)),
    create: async(partition, key, value): Promise<boolean> => {
      if (of(partition).has(key)) {
        return false;
      }
      of(partition).set(key, JSON.stringify(value));
      return true;
    },
    get: async(partition, key): Promise<unknown> => {
      const value = of(partition).get(key);
      return value === undefined ? undefined : JSON.parse(value);
    },
    list: async(partition) => [ ...of(partition) ].map(([ key, value ]) => ({ key, value: JSON.parse(value) as unknown })),
    delete: async(partition, key): Promise<void> => void of(partition).delete(key),
  };
}
