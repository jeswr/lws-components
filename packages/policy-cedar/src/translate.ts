import type { AccessQuery, Constraint, ParsedAccess, Permission, Refinement, Target } from '@lws-components/access-grants';
import { PUBLIC_AGENT } from '@lws-components/access-grants';

/**
 * The schema of the policies, in Cedar's own syntax.
 * Times are milliseconds since the epoch, so the policies do not need the datetime extension.
 */
export const CEDAR_SCHEMA = `namespace LWS {
  entity Agent;
  entity Resource in [Resource] { types: Set<String>, format?: String };
  action "read", "modify", "create", "delete" appliesTo {
    principal: [Agent],
    resource: [Resource],
    context: { now: Long, client?: String, purpose?: String }
  };
}
`;

function literal(value: string): string {
  if (/\p{Cc}/u.test(value)) {
    throw new Error('Control characters are not allowed in policy values.');
  }
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function setLiteral(values: readonly string[]): string {
  return `[${values.map(literal).join(', ')}]`;
}

const COMPARE = { lt: '<', lteq: '<=', gt: '>', gteq: '>=' } as const;

function constraintCondition(constraint: Constraint): string {
  if (constraint.operand === 'dateTime') {
    return `context.now ${COMPARE[constraint.operator]} ${constraint.epochMs}`;
  }
  const { operand, operator, values } = constraint;
  const contained = `${setLiteral(values)}.contains(context.${operand})`;
  return `context has ${operand} && ${operator === 'isAnyOf' ? contained : `!${contained}`}`;
}

function refinementCondition({ operand, operator, values }: Refinement): string {
  if (operand === 'format') {
    const contained = `${setLiteral(values)}.contains(resource.format)`;
    return `resource has format && ${operator === 'isAnyOf' ? contained : `!${contained}`}`;
  }
  switch (operator) {
    case 'isAnyOf': return `resource.types.containsAny(${setLiteral(values)})`;
    case 'isAllOf': return `resource.types.containsAll(${setLiteral(values)})`;
    case 'isNoneOf': return `!resource.types.isEmpty() && !resource.types.containsAny(${setLiteral(values)})`;
  }
}

function policy(permission: Permission, target: Target): string {
  const principal = permission.assignee === PUBLIC_AGENT ?
    'principal' :
    `principal == LWS::Agent::${literal(permission.assignee)}`;
  const actions = permission.actions.map((action): string => `LWS::Action::"${action}"`).join(', ');
  const resource = target.kind === 'resource' ?
    `resource == LWS::Resource::${literal(target.uri)}` :
    `resource in LWS::Resource::${literal(target.container)}`;
  const conditions = [
    ...permission.constraints.map(constraintCondition),
    ...target.kind === 'collection' ? target.refinements.map(refinementCondition) : [],
  ];
  return `permit (\n  ${principal},\n  action in [${actions}],\n  ${resource}\n)${
    conditions.map((condition): string => `\nwhen { ${condition} }`).join('')};`;
}

/** Translates a grant to Cedar policies: one for each target of each permission. */
export function toCedar(grant: ParsedAccess): string[] {
  if (grant.type !== 'AccessGrant') {
    throw new Error('Only access grants can be enforced.');
  }
  return grant.permissions.flatMap((permission): string[] =>
    permission.targets.map((target): string => policy(permission, target)));
}

export interface EntityId { type: string; id: string }

/** An authorization request in the JSON form that Cedar's own libraries accept. */
export interface CedarRequest {
  principal: EntityId;
  action: EntityId;
  resource: EntityId;
  context: Record<string, string | number>;
  entities: { uid: EntityId; attrs: Record<string, string | string[]>; parents: EntityId[] }[];
}

const resourceId = (id: string): EntityId => ({ type: 'LWS::Resource', id });

export function toCedarRequest(query: AccessQuery): CedarRequest {
  return {
    principal: { type: 'LWS::Agent', id: query.subject ?? PUBLIC_AGENT },
    action: { type: 'LWS::Action', id: query.action },
    resource: resourceId(query.resource),
    context: {
      now: query.now,
      ...query.client === undefined ? {} : { client: query.client },
      ...query.purpose === undefined ? {} : { purpose: query.purpose },
    },
    entities: [
      {
        uid: resourceId(query.resource),
        attrs: { types: [ ...query.types ], ...query.format === undefined ? {} : { format: query.format.toLowerCase() } },
        parents: query.containers.map(resourceId),
      },
      ...query.containers.filter((uri): boolean => uri !== query.resource)
        .map((uri) => ({ uid: resourceId(uri), attrs: { types: []}, parents: []})),
    ],
  };
}
