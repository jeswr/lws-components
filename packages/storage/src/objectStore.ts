export type Bytes = ReadableStream<Uint8Array>;
/** First and last byte, both included. */
export interface ByteRange { start: number; end: number }

/**
 * Keeps the bytes of resources. Every key is written once and never changed, so a reader can not see a mix of two
 * versions, and the store needs no locks. Names and metadata are kept in a table.
 */
export interface ObjectStore {
  /** Must fail, and keep nothing that `get` can return, if the stream fails. */
  put: (key: string, body: Bytes, contentType: string) => Promise<void>;
  /** Returns undefined if there is no object. */
  get: (key: string, range?: ByteRange) => Promise<Bytes | undefined>;
  /** Must succeed if there is no object. */
  delete: (key: string) => Promise<void>;
  /** A URL that anyone can use to download the object for a short time. */
  signedUrl?: (key: string, seconds: number) => Promise<string>;
}

/** Keeps objects in memory, for tests and development. */
export function createMemoryObjectStore(): ObjectStore & { readonly size: number } {
  const objects = new Map<string, Uint8Array>();
  return {
    get size(): number {
      return objects.size;
    },
    put: async(key, body): Promise<void> => void objects.set(key, new Uint8Array(await new Response(body).arrayBuffer())),
    get: async(key, range): Promise<Bytes | undefined> => {
      const bytes = objects.get(key);
      return bytes && new Blob([ (range ? bytes.slice(range.start, range.end + 1) : bytes) as BlobPart ]).stream();
    },
    delete: async(key): Promise<void> => void objects.delete(key),
  };
}
