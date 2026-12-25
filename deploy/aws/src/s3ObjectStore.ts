import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import type { S3Client } from '@aws-sdk/client-s3';
import { DeleteObjectCommand, GetObjectCommand, NoSuchKey } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Bytes, ObjectStore } from '@lws-components/storage';

/** Keeps objects in an S3 bucket. Large ones are uploaded in parts, so they do not have to fit in memory. */
export function createS3ObjectStore(client: S3Client, bucket: string): ObjectStore {
  return {
    put: async(key, body, contentType): Promise<void> => {
      await new Upload({
        client,
        params: { Bucket: bucket, Key: key, Body: Readable.fromWeb(body as ReadableStream), ContentType: contentType },
      }).done();
    },
    get: async(key, range): Promise<Bytes | undefined> => {
      try {
        const { Body } = await client.send(new GetObjectCommand({
          Bucket: bucket, Key: key, ...range ? { Range: `bytes=${range.start}-${range.end}` } : {},
        }));
        return Body!.transformToWebStream() as Bytes;
      } catch (error: unknown) {
        if (error instanceof NoSuchKey) {
          return undefined;
        }
        throw error;
      }
    },
    delete: async(key): Promise<void> => {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },
    signedUrl: async(key, seconds): Promise<string> => getSignedUrl(client, new GetObjectCommand({
      Bucket: bucket, Key: key, ResponseCacheControl: 'private, no-store',
    }), { expiresIn: seconds }),
  };
}
