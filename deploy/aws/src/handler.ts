import { createHash } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { KMSClient } from '@aws-sdk/client-kms';
import {
  CreatePolicyCommand, DeletePolicyCommand, IsAuthorizedCommand, VerifiedPermissionsClient,
} from '@aws-sdk/client-verifiedpermissions';
import type { AccessStore, Enforcement } from '@lws-components/access-grants';
import { StoreEnforcement } from '@lws-components/access-grants';
import type { LambdaHttpEvent, LambdaHttpResult } from '@lws-components/common';
import { toLambdaHandler } from '@lws-components/common';
import type { Gateway, ServiceParts, Table } from '@lws-components/gateway';
import {
  accessFromEnvironment, createPolicyIndex, identityFromEnvironment, log, required,
} from '@lws-components/gateway';
import { VerifiedPermissionsEnforcement } from '@lws-components/policy-cedar';
import { createDynamoTable } from './dynamoTable.js';
import { createKmsSigner } from './kmsSigner.js';

const { env } = process;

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

/** Verified Permissions if a policy store is configured, and otherwise the grants in the table. */
export function createEnforcement(table: Table, store: AccessStore, policyStoreId?: string): Enforcement {
  if (!policyStoreId) {
    return new StoreEnforcement(store);
  }
  const client = new VerifiedPermissionsClient();
  return new VerifiedPermissionsEnforcement({
    policyStoreId,
    index: createPolicyIndex(table),
    clientToken: (id, position): string => createHash('sha256').update(`${id} ${position}`).digest('hex'),
    api: {
      createPolicy: async(input) => client.send(new CreatePolicyCommand(input)),
      deletePolicy: async(input) => client.send(new DeletePolicyCommand(input)),
      isAuthorized: async(input) => client.send(new IsAuthorizedCommand(input)),
    },
  });
}

const identityHandler = once(async() => toLambdaHandler(identityFromEnvironment(await parts()), required(env, 'ORIGIN')));

const gateway = once(async(): Promise<Gateway> => {
  const services = await parts();
  return accessFromEnvironment({
    ...services,
    enforcement: (store): Enforcement => createEnforcement(services.table, store, env.POLICY_STORE_ID),
  });
});

/** Lambda handler of the identity bridge. */
export const identity = async(event: LambdaHttpEvent): Promise<LambdaHttpResult> => (await identityHandler())(event);

/** Lambda handler of the authorization server and the access endpoints. */
export const access = async(event: LambdaHttpEvent): Promise<LambdaHttpResult> =>
  toLambdaHandler((await gateway()).handler, required(env, 'ORIGIN'))(event);

/** Scheduled Lambda handler that finishes interrupted grants and revocations. */
export const maintenance = async(): Promise<void> => log('reconciled', await (await gateway()).reconcile());
