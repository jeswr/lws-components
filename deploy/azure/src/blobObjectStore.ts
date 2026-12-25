import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import type { ContainerClient } from '@azure/storage-blob';
import { RestError } from '@azure/storage-blob';
import type { Bytes, ObjectStore } from '@lws-components/storage';

/** Keeps objects in a container of Azure Blob Storage. Large ones are uploaded in blocks. */
export function createBlobObjectStore(container: ContainerClient): ObjectStore {
  return {
    put: async(key, body, contentType): Promise<void> => {
      await container.getBlockBlobClient(key).uploadStream(Readable.fromWeb(body as ReadableStream), undefined, undefined, {
        blobHTTPHeaders: { blobContentType: contentType },
      });
    },
    get: async(key, range): Promise<Bytes | undefined> => {
      try {
        const { readableStreamBody } = await container.getBlockBlobClient(key)
          .download(range?.start ?? 0, range && range.end - range.start + 1);
        return Readable.toWeb(Readable.from(readableStreamBody!, { objectMode: false })) as Bytes;
      } catch (error: unknown) {
        if (error instanceof RestError && error.statusCode === 404) {
          return undefined;
        }
        throw error;
      }
    },
    delete: async(key): Promise<void> => {
      await container.getBlockBlobClient(key).deleteIfExists();
    },
  };
}
