import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { KMSClient } from '@aws-sdk/client-kms';
import type { Enforcement } from '@lws-components/access-grants';
import { StoreEnforcement } from '@lws-components/access-grants';
import type { LambdaHttpEvent, LambdaHttpResult } from '@lws-components/common';
import { toLambdaHandler } from '@lws-components/common';
import type { Gateway, ServiceParts } from '@lws-components/gateway';
import {
  accessFromEnvironment, identityFromEnvironment, log, required,
} from '@lws-components/gateway';
import type { StorageServer } from '@lws-components/storage';
import { createDynamoTable } from './dynamoTable.js';
import { createVerifiedPermissions } from './enforcement.js';
import { createKmsSigner } from './kmsSigner.js';
import { createStorage } from './storage.js';

const { env } = process;

/**
 * Lambda limits requests and responses to 6 MB, and binary content is sent as Base64, which is a third larger.
 * Larger resources are read directly from S3, with a signed URL.
 */
const MAX_LAMBDA_BYTES = 4 * 1024 * 1024;

/** Runs a setup once per Lambda instance, and again on the next request if it failed. */
function once<T>(setup: () => Promise<T>): () => Promise<T> {
  let result: Promise<T> | undefined;
  return async() => {
    result ??= setup();
    try {
      return await result;
    } catch (error: unknown) {
      result = undefined;
      throw error;
    }
  };
}

const parts = async(): Promise<ServiceParts> => ({
  env,
  table: createDynamoTable(new DynamoDBClient(), required(env, 'TABLE_NAME')),
  signer: await createKmsSigner(
    new KMSClient(),
    required(env, 'SIGNING_KEY_ID'),
    (env.PREVIOUS_SIGNING_KEY_IDS ?? '').split(' ').filter(Boolean),
  ),
});

const identityHandler = once(async() => toLambdaHandler(identityFromEnvironment(await parts()), required(env, 'ORIGIN')));

const gateway = once(async(): Promise<Gateway> => {
  const services = await parts();
  return accessFromEnvironment({
    ...services,
    // Verified Permissions if a policy store is configured, and otherwise the grants in the table
    enforcement: (store): Enforcement => env.POLICY_STORE_ID ?
      createVerifiedPermissions(services.table, env.POLICY_STORE_ID) :
      new StoreEnforcement(store),
  });
});

/** Lambda handler of the identity bridge. */
export const identity = async(event: LambdaHttpEvent): Promise<LambdaHttpResult> => (await identityHandler())(event);

/** Lambda handler of the authorization server and the access endpoints. */
export const access = async(event: LambdaHttpEvent): Promise<LambdaHttpResult> =>
  toLambdaHandler((await gateway()).handler, required(env, 'ORIGIN'))(event);

/** Scheduled Lambda handler that finishes interrupted grants and revocations. */
export const maintenance = async(): Promise<void> => log('reconciled', await (await gateway()).reconcile());

const storageServer = once(async(): Promise<StorageServer> =>
  createStorage(env, { maxBytes: MAX_LAMBDA_BYTES, redirectAbove: MAX_LAMBDA_BYTES }));

/** Lambda handler of the storage server. */
export const storage = async(event: LambdaHttpEvent): Promise<LambdaHttpResult> =>
  toLambdaHandler((await storageServer()).handler, required(env, 'ORIGIN'))(event);

/** Scheduled Lambda handler that removes what interrupted uploads and deletions left behind. */
export const storageMaintenance = async(): Promise<void> => log('swept', await (await storageServer()).sweep());
