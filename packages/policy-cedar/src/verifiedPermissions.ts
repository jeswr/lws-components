import type { AccessQuery, Enforcement } from '@lws-components/access-grants';
import { toCedar, toCedarRequest } from './translate.js';

type AttributeValue = { string: string } | { long: number } | { set: { string: string }[] };
interface AvpEntityId { entityType: string; entityId: string }

/** The operations that are used, in terms of their request and response. Wrap the AWS SDK client to provide them. */
export interface VerifiedPermissionsApi {
  createPolicy: (input: {
    policyStoreId: string;
    clientToken: string;
    definition: { static: { description: string; statement: string }};
  }) => Promise<{ policyId?: string }>;
  /** Must succeed if the policy does not exist, as DeletePolicy does. */
  deletePolicy: (input: { policyStoreId: string; policyId: string }) => Promise<unknown>;
  isAuthorized: (input: {
    policyStoreId: string;
    principal: AvpEntityId;
    action: { actionType: string; actionId: string };
    resource: AvpEntityId;
    context: { contextMap: Record<string, AttributeValue> };
    entities: { entityList: { identifier: AvpEntityId; attributes: Record<string, AttributeValue>; parents: AvpEntityId[] }[] };
  }) => Promise<{ decision?: string }>;
}

/** Remembers which policies belong to a grant. It must be durable and shared, like the grant store. */
export interface PolicyIndex {
  get: (grantId: string) => Promise<string[]>;
  add: (grantId: string, policyId: string) => Promise<void>;
  remove: (grantId: string) => Promise<void>;
}

export interface VerifiedPermissionsOptions {
  api: VerifiedPermissionsApi;
  policyStoreId: string;
  index: PolicyIndex;
  /** Turns a grant ID and position into a stable idempotency token of at most 64 characters. */
  clientToken: (grantId: string, position: number) => string;
}

/**
 * Enforces grants with Amazon Verified Permissions.
 *
 * The service is eventually consistent, so a revoked policy can apply for a few seconds after `revoke` returns.
 */
export class VerifiedPermissionsEnforcement implements Enforcement {
  public constructor(private readonly options: VerifiedPermissionsOptions) {}

  public readonly apply: Enforcement['apply'] = async(id, grant): Promise<void> => {
    const { api, policyStoreId, index, clientToken } = this.options;
    try {
      for (const [ position, statement ] of toCedar(grant).entries()) {
        const { policyId } = await api.createPolicy({
          policyStoreId,
          clientToken: clientToken(id, position),
          definition: { static: { description: id.slice(0, 150), statement }},
        });
        if (!policyId) {
          throw new Error('Verified Permissions did not return a policy ID.');
        }
        await index.add(id, policyId);
      }
    } catch (error: unknown) {
      // A grant applies completely or not at all
      await this.revoke(id);
      throw error;
    }
  };

  public readonly revoke: Enforcement['revoke'] = async(id): Promise<void> => {
    const { api, policyStoreId, index } = this.options;
    for (const policyId of await index.get(id)) {
      await api.deletePolicy({ policyStoreId, policyId });
    }
    await index.remove(id);
  };

  public async isAllowed(query: AccessQuery): Promise<boolean> {
    const request = toCedarRequest(query);
    const entity = ({ type, id }: { type: string; id: string }): AvpEntityId => ({ entityType: type, entityId: id });
    const value = (input: string | number | string[]): AttributeValue => {
      if (Array.isArray(input)) {
        return { set: input.map((string) => ({ string })) };
      }
      return typeof input === 'number' ? { long: input } : { string: input };
    };
    const values = (input: Record<string, string | number | string[]>): Record<string, AttributeValue> =>
      Object.fromEntries(Object.entries(input).map(([ key, item ]) => [ key, value(item) ]));
    const { decision } = await this.options.api.isAuthorized({
      policyStoreId: this.options.policyStoreId,
      principal: entity(request.principal),
      action: { actionType: request.action.type, actionId: request.action.id },
      resource: entity(request.resource),
      context: { contextMap: values(request.context) },
      entities: {
        entityList: request.entities.map(({ uid, attrs, parents }) =>
          ({ identifier: entity(uid), attributes: values(attrs), parents: parents.map(entity) })),
      },
    });
    return decision === 'ALLOW';
  }
}
