import { createHash } from 'node:crypto';
import {
  CreatePolicyCommand, DeletePolicyCommand, IsAuthorizedCommand, VerifiedPermissionsClient,
} from '@aws-sdk/client-verifiedpermissions';
import type { Table } from '@lws-components/gateway';
import { createPolicyIndex } from '@lws-components/gateway';
import { VerifiedPermissionsEnforcement } from '@lws-components/policy-cedar';

export function createVerifiedPermissions(table: Table, policyStoreId: string): VerifiedPermissionsEnforcement {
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
