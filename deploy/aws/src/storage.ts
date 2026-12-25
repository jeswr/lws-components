import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import type { FetchJson } from '@lws-components/common';
import { required } from '@lws-components/gateway';
import type { Authorizer, StorageServer } from '@lws-components/storage';
import { authorizeEach, storageFromEnvironment } from '@lws-components/storage';
import { createDynamoTable } from './dynamoTable.js';
import { createVerifiedPermissions } from './enforcement.js';
import { createS3ObjectStore } from './s3ObjectStore.js';

export interface StorageOptions {
  maxBytes?: number;
  redirectAbove?: number;
  fetchJson?: FetchJson;
}

/** The storage server, configured by the environment variables that the Terraform module sets. */
export function createStorage(env: Record<string, string | undefined>, options: StorageOptions = {}): StorageServer {
  const database = new DynamoDBClient();
  const accessTable = createDynamoTable(database, required(env, 'TABLE_NAME'));
  const policyStoreId = env.POLICY_STORE_ID;
  return storageFromEnvironment({
    ...options,
    env,
    accessTable,
    table: createDynamoTable(database, required(env, 'CONTENT_TABLE_NAME')),
    objects: createS3ObjectStore(new S3Client(), required(env, 'BUCKET_NAME')),
    ...policyStoreId ?
      { authorizer: (): Authorizer => {
        const engine = createVerifiedPermissions(accessTable, policyStoreId);
        return authorizeEach(async(query) => engine.isAllowed(query));
      } } :
      {},
  });
}
