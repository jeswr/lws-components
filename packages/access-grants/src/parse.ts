import { isWithin, parseHttpUrl } from '@lws-components/common';
import type { Action, Constraint, ParsedAccess, Permission, Refinement, SetOperator, Target, TimeOperator } from './model.js';
import { ACTIONS, LWS_CONTEXT, ODRL_CONTEXT, ODRL_PROFILE } from './model.js';

/** The document is not a valid access request or grant, or uses something this library can not enforce. */
export class AccessDocumentError extends Error {
  public constructor(public readonly path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = 'AccessDocumentError';
  }
}

type Json = Record<string, unknown>;

function object(value: unknown, path: string): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new AccessDocumentError(path, 'must be an object');
  }
  return value as Json;
}

/** Refuses properties that are not understood, because ignoring one could grant more than was meant. */
function only(value: Json, allowed: readonly string[], path: string): void {
  const unknown = Object.keys(value).find((key): boolean => !allowed.includes(key));
  if (unknown !== undefined) {
    throw new AccessDocumentError(`${path}.${unknown}`, 'is not supported');
  }
}

function list(value: unknown, path: string): unknown[] {
  const values = Array.isArray(value) ? value : value === undefined || value === null ? [] : [ value ];
  if (values.length === 0) {
    throw new AccessDocumentError(path, 'is required and must not be empty');
  }
  return values;
}

function uri(value: unknown, path: string): string {
  if (typeof value !== 'string' || !/^[a-z][a-z\d+.-]*:[^\s"<>\\^`{|}\p{Cc}]+$/iu.test(value)) {
    throw new AccessDocumentError(path, 'must be an absolute URI');
  }
  return value;
}

function httpUri(value: unknown, path: string): string {
  if (!parseHttpUrl(value)) {
    throw new AccessDocumentError(path, 'must be an absolute HTTP URL without a fragment');
  }
  return value as string;
}

function text(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0 || /\p{Cc}/u.test(value)) {
    throw new AccessDocumentError(path, 'must be a non-empty string without control characters');
  }
  return value;
}

/** Reads a node object such as `{ "id": "https://purpose.example/research" }`. */
function node(value: unknown, path: string): string {
  const entry = object(value, path);
  only(entry, [ 'id' ], path);
  return uri(entry.id, `${path}.id`);
}

function setOperator<T extends string>(
  operator: unknown,
  value: unknown,
  allowed: readonly T[],
  read: (item: unknown, path: string) => string,
  path: string,
): { operator: T; values: string[] } {
  const single = operator === 'eq' ? 'isAnyOf' : operator === 'neq' ? 'isNoneOf' : undefined;
  const name = (single ?? operator) as T;
  if (!allowed.includes(name)) {
    throw new AccessDocumentError(`${path}.operator`, `${String(operator)} is not supported for this operand`);
  }
  const values = list(value, `${path}.rightOperand`)
    .map((item, i): string => read(item, `${path}.rightOperand[${i}]`));
  if (single && (Array.isArray(value) || values.length !== 1)) {
    throw new AccessDocumentError(`${path}.rightOperand`, `must be one value for ${String(operator)}`);
  }
  return { operator: name, values };
}

const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

function dateTime(value: unknown, path: string): number {
  const literal = object(value, path);
  only(literal, [ '@value', 'type' ], path);
  if (literal.type !== 'xsd:dateTime' && literal.type !== 'http://www.w3.org/2001/XMLSchema#dateTime') {
    throw new AccessDocumentError(`${path}.type`, 'must be xsd:dateTime');
  }
  const lexical = literal['@value'];
  // Without a time zone, two servers could disagree by up to 28 hours on when access ends
  if (typeof lexical !== 'string' || !DATE_TIME.test(lexical)) {
    throw new AccessDocumentError(`${path}.@value`, 'must be a date and time with a time zone');
  }
  const epoch = Date.parse(lexical);
  // Date.parse accepts days that do not exist, such as 30 February, and moves them
  const [ year, month, day ] = lexical.slice(0, 10).split('-').map(Number) as [number, number, number];
  if (Number.isNaN(epoch) || month < 1 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) {
    throw new AccessDocumentError(`${path}.@value`, 'is not an existing date and time');
  }
  return epoch;
}

function constraint(value: unknown, path: string): Constraint {
  const entry = object(value, path);
  only(entry, [ 'leftOperand', 'operator', 'rightOperand' ], path);
  const sets: readonly SetOperator[] = [ 'isAnyOf', 'isNoneOf' ];
  switch (entry.leftOperand) {
    case 'client':
      return { operand: 'client', ...setOperator(entry.operator, entry.rightOperand, sets, uri, path) };
    case 'purpose':
      return { operand: 'purpose', ...setOperator(entry.operator, entry.rightOperand, sets, node, path) };
    case 'dateTime':
      if (![ 'lt', 'lteq', 'gt', 'gteq' ].includes(entry.operator as string)) {
        throw new AccessDocumentError(`${path}.operator`, `${String(entry.operator)} is not supported for dateTime`);
      }
      return {
        operand: 'dateTime',
        operator: entry.operator as TimeOperator,
        epochMs: dateTime(entry.rightOperand, `${path}.rightOperand`),
      };
    default:
      throw new AccessDocumentError(`${path}.leftOperand`, `${String(entry.leftOperand)} is not supported`);
  }
}

function refinement(value: unknown, path: string): Refinement {
  const entry = object(value, path);
  only(entry, [ 'leftOperand', 'operator', 'rightOperand' ], path);
  const operand = entry.leftOperand;
  if (operand !== 'type' && operand !== 'format') {
    throw new AccessDocumentError(`${path}.leftOperand`, `${String(operand)} is not supported`);
  }
  const allowed: readonly Refinement['operator'][] =
    operand === 'type' ? [ 'isAnyOf', 'isNoneOf', 'isAllOf' ] : [ 'isAnyOf', 'isNoneOf' ];
  const parsed = setOperator(entry.operator, entry.rightOperand, allowed, operand === 'type' ? node : text, path);
  return {
    operand,
    operator: parsed.operator,
    values: operand === 'format' ? parsed.values.map((item): string => item.toLowerCase()) : parsed.values,
  };
}

function target(value: unknown, path: string): Target {
  if (typeof value === 'string') {
    return { kind: 'resource', uri: httpUri(value, path) };
  }
  const entry = object(value, path);
  only(entry, [ 'type', 'source', 'refinement' ], path);
  const types = list(entry.type, `${path}.type`);
  if (types.length !== 1 || types[0] !== 'AssetCollection') {
    throw new AccessDocumentError(`${path}.type`, 'must be AssetCollection');
  }
  return {
    kind: 'collection',
    container: httpUri(entry.source, `${path}.source`),
    refinements: entry.refinement === undefined ? [] : list(entry.refinement, `${path}.refinement`)
      .map((item, i): Refinement => refinement(item, `${path}.refinement[${i}]`)),
  };
}

function permission(value: unknown, isGrant: boolean, path: string): Permission {
  const entry = object(value, path);
  only(entry, [ 'action', 'assignee', 'assigner', 'target', 'constraint' ], path);
  const actions = list(entry.action, `${path}.action`).map((item, i): Action => {
    if (!ACTIONS.includes(item as Action)) {
      throw new AccessDocumentError(`${path}.action[${i}]`, `${JSON.stringify(item)} is not supported`);
    }
    return item as Action;
  });
  const targets = list(entry.target, `${path}.target`)
    .map((item, i): Target => target(item, `${path}.target[${i}]`));
  if (actions.includes('create') &&
    targets.some((item): boolean => item.kind === 'collection' && item.refinements.length > 0)) {
    // The profile requires both the container and the new resource to satisfy the refinements.
    // Read literally, "create playlists in music/" would never apply, so it is refused instead of guessed at.
    throw new AccessDocumentError(`${path}.target`, 'refinements are not supported together with create');
  }
  return {
    ...isGrant || entry.assigner !== undefined ? { assigner: uri(entry.assigner, `${path}.assigner`) } : {},
    assignee: uri(entry.assignee, `${path}.assignee`),
    actions: [ ...new Set(actions) ],
    targets,
    constraints: entry.constraint === undefined ? [] : list(entry.constraint, `${path}.constraint`)
      .map((item, i): Constraint => constraint(item, `${path}.constraint[${i}]`)),
  };
}

export interface ParseOptions {
  /** Whether a target belongs to the storage. By default, targets must lie below the URL of the storage. */
  isInStorage?: (storage: string, target: string) => boolean;
}

/**
 * Validates an access request or grant that uses the LWS ODRL profile.
 *
 * Anything that is not understood is refused, including prohibitions, duties and unknown operands.
 * Extra properties are only allowed on the outer document, where they can not change what is granted.
 */
export function parseAccess(document: unknown, options: ParseOptions = {}): ParsedAccess {
  const { isInStorage = isWithin } = options;
  const root = object(document, '$');
  const contexts = list(root['@context'], '$.@context');
  for (const required of [ LWS_CONTEXT, ODRL_CONTEXT ]) {
    if (!contexts.includes(required)) {
      throw new AccessDocumentError('$.@context', `must include ${required}`);
    }
  }
  // Another context could give the terms of the profile a different meaning
  if (contexts.length !== 2) {
    throw new AccessDocumentError('$.@context', 'must not include other contexts');
  }
  const types = list(root.type, '$.type');
  const isGrant = types.includes('AccessGrant');
  if (isGrant === types.includes('AccessRequest')) {
    throw new AccessDocumentError('$.type', 'must include either AccessRequest or AccessGrant');
  }
  const storage = httpUri(root.storage, '$.storage');
  const permissions = list(root.access, '$.access').flatMap((item, i): Permission[] => {
    const path = `$.access[${i}]`;
    const policy = object(item, path);
    only(policy, [ 'type', 'uid', 'profile', 'permission' ], path);
    const policyTypes = list(policy.type, `${path}.type`);
    const expected = isGrant ? 'Agreement' : 'Request';
    if (policyTypes.length !== 1 || policyTypes[0] !== expected) {
      throw new AccessDocumentError(`${path}.type`, `must be ${expected}`);
    }
    if (policy.profile !== ODRL_PROFILE) {
      throw new AccessDocumentError(`${path}.profile`, `must be ${ODRL_PROFILE}`);
    }
    if (policy.uid !== undefined) {
      uri(policy.uid, `${path}.uid`);
    }
    return list(policy.permission, `${path}.permission`)
      .map((entry, j): Permission => permission(entry, isGrant, `${path}.permission[${j}]`));
  });
  for (const { targets } of permissions) {
    for (const entry of targets) {
      const location = entry.kind === 'resource' ? entry.uri : entry.container;
      if (!isInStorage(storage, location)) {
        throw new AccessDocumentError('$.access', `${location} is not in the storage ${storage}`);
      }
    }
  }
  return {
    type: isGrant ? 'AccessGrant' : 'AccessRequest',
    storage,
    ...root.inbox === undefined ? {} : { inbox: httpUri(root.inbox, '$.inbox') },
    permissions,
  };
}
