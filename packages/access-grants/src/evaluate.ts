import type { AccessQuery, Constraint, Permission, Refinement, Target } from './model.js';
import { PUBLIC_AGENT } from './model.js';

/** A condition on something the request does not state is never satisfied, also not a negative one. */
function matches(operator: Refinement['operator'], expected: readonly string[], actual: readonly string[]): boolean {
  switch (operator) {
    case 'isAnyOf': return expected.some((value): boolean => actual.includes(value));
    case 'isAllOf': return expected.every((value): boolean => actual.includes(value));
    case 'isNoneOf': return actual.length > 0 && !expected.some((value): boolean => actual.includes(value));
  }
}

function constraintHolds(constraint: Constraint, query: AccessQuery): boolean {
  if (constraint.operand === 'dateTime') {
    switch (constraint.operator) {
      case 'lt': return query.now < constraint.epochMs;
      case 'lteq': return query.now <= constraint.epochMs;
      case 'gt': return query.now > constraint.epochMs;
      case 'gteq': return query.now >= constraint.epochMs;
    }
  }
  const actual = query[constraint.operand];
  return actual !== undefined && matches(constraint.operator, constraint.values, [ actual ]);
}

function targetMatches(target: Target, query: AccessQuery): boolean {
  if (target.kind === 'resource') {
    return target.uri === query.resource;
  }
  return (target.container === query.resource || query.containers.includes(target.container)) &&
    target.refinements.every(({ operand, operator, values }): boolean => {
      const actual = operand === 'type' ? query.types : query.format === undefined ? [] : [ query.format.toLowerCase() ];
      return matches(operator, values, actual);
    });
}

/** Whether a permission allows an operation. This is the reference that the policy engine packages are tested against. */
export function permits(permission: Permission, query: AccessQuery): boolean {
  return (permission.assignee === PUBLIC_AGENT || permission.assignee === query.subject) &&
    permission.actions.includes(query.action) &&
    permission.targets.some((target): boolean => targetMatches(target, query)) &&
    permission.constraints.every((constraint): boolean => constraintHolds(constraint, query));
}
