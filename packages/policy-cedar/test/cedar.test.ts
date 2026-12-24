import * as cedar from '@cedar-policy/cedar-wasm/nodejs';
import { parseAccess, permits } from '@lws-components/access-grants';
import { describe, expect, it } from 'vitest';
import { grantDocument } from '../../access-grants/test/fixtures.js';
import { scenarios } from '../../access-grants/test/scenarios.js';
import type { VerifiedPermissionsApi } from '../src/index.js';
import { CEDAR_SCHEMA, toCedar, toCedarRequest, VerifiedPermissionsEnforcement } from '../src/index.js';

const asPolicies = (statements: string[]): Record<string, string> =>
  Object.fromEntries(statements.map((statement, i) => [ `p${i}`, statement ]));

describe('the Cedar translation', () => {
  it('decides like the reference for 5000 generated cases, and satisfies the schema', () => {
    let allowed = 0;
    for (const { grant, query } of scenarios(5000)) {
      const staticPolicies = asPolicies(toCedar(grant));
      const { entities, ...request } = toCedarRequest(query);
      const answer = cedar.isAuthorized({
        ...request, entities, schema: CEDAR_SCHEMA, validateRequest: true, policies: { staticPolicies },
      });
      if (answer.type === 'failure') {
        throw new Error(JSON.stringify(answer.errors));
      }
      expect(answer.response.diagnostics.errors).toEqual([]);
      const expected = grant.permissions.some((permission) => permits(permission, query));
      expect(answer.response.decision, JSON.stringify({ grant, query })).toBe(expected ? 'allow' : 'deny');
      allowed += Number(expected);
    }
    // Guards against a generator that only makes trivial cases
    expect(allowed).toBeGreaterThan(400);
  });

  it('produces policies that pass strict validation', () => {
    for (const { grant } of scenarios(300, 2)) {
      const result = cedar.validate({ schema: CEDAR_SCHEMA, policies: { staticPolicies: asPolicies(toCedar(grant)) }});
      expect(result).toMatchObject({ type: 'success', validationErrors: []});
    }
  });

  it('only translates grants', () => {
    expect(() => toCedar({ type: 'AccessRequest', storage: 'https://s.example/', permissions: []})).toThrow();
  });
});

describe('Verified Permissions', () => {
  function setup(failAt = Infinity): { policies: Map<string, string>; enforcement: VerifiedPermissionsEnforcement } {
    const policies = new Map<string, string>();
    const index = new Map<string, string[]>();
    let created = 0;
    const api: VerifiedPermissionsApi = {
      createPolicy: async({ definition }) => {
        created += 1;
        if (created >= failAt) {
          throw new Error('quota');
        }
        policies.set(`policy-${created}`, definition.static.statement);
        return { policyId: `policy-${created}` };
      },
      deletePolicy: async({ policyId }) => policies.delete(policyId),
      isAuthorized: async() => ({ decision: 'DENY' }),
    };
    return {
      policies,
      enforcement: new VerifiedPermissionsEnforcement({
        api,
        policyStoreId: 'store',
        clientToken: (id, position) => `${id}-${position}`,
        index: {
          get: async(id) => index.get(id) ?? [],
          add: async(id, policyId) => void index.set(id, [ ...index.get(id) ?? [], policyId ]),
          remove: async(id) => void index.delete(id),
        },
      }),
    };
  }
  const twoTargets = parseAccess(grantDocument({ target: [ 'https://storage.example/a', 'https://storage.example/b' ]}));

  it('creates and removes the policies of a grant', async() => {
    const { policies, enforcement } = setup();
    await enforcement.apply('grant', twoTargets);
    expect(policies.size).toBe(2);
    await enforcement.revoke('grant');
    expect(policies.size).toBe(0);
  });

  it('leaves nothing behind when a grant can only be applied in part', async() => {
    const { policies, enforcement } = setup(2);
    await expect(enforcement.apply('grant', twoTargets)).rejects.toThrow('quota');
    expect(policies.size).toBe(0);
  });
});
