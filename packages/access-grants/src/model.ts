export const LWS_CONTEXT = 'https://www.w3.org/ns/lws/v1';
export const ODRL_CONTEXT = 'https://www.w3.org/ns/lws/odrl/v1';
export const ODRL_PROFILE = 'https://www.w3.org/TR/lws10-odrl-profile/';
/** Everyone, including agents that are not authenticated. */
export const PUBLIC_AGENT = 'http://xmlns.com/foaf/0.1/Agent';

export const ACTIONS = [ 'read', 'modify', 'create', 'delete' ] as const;
export type Action = typeof ACTIONS[number];

export type SetOperator = 'isAnyOf' | 'isNoneOf';
export type TimeOperator = 'lt' | 'lteq' | 'gt' | 'gteq';

/** Conditions on the request. `eq` and `neq` are represented as `isAnyOf` and `isNoneOf` with one value. */
export type Constraint =
  | { operand: 'client' | 'purpose'; operator: SetOperator; values: string[] }
  | { operand: 'dateTime'; operator: TimeOperator; epochMs: number };

/** Conditions on a member of a collection. For `create`, the new resource has to meet them. */
export interface Refinement { operand: 'type' | 'format'; operator: SetOperator | 'isAllOf'; values: string[] }

export type Target =
  | { kind: 'resource'; uri: string }
  | { kind: 'collection'; container: string; refinements: Refinement[] };

export interface Permission {
  /** Absent on access requests that do not name one. */
  assigner?: string;
  assignee: string;
  actions: Action[];
  targets: Target[];
  constraints: Constraint[];
}

/** An access request or grant after validation. Holds everything that enforcement needs, and nothing else. */
export interface ParsedAccess {
  type: 'AccessRequest' | 'AccessGrant';
  storage: string;
  inbox?: string;
  permissions: Permission[];
}

/** What an enforcement point knows about one operation. */
export interface AccessQuery {
  /** Agent URI. Omit for a request without credentials. */
  subject?: string;
  client?: string;
  /**
   * Purpose stated for this request. LWS does not define how a client states one,
   * so a server that supports purposes has to choose and document a way.
   */
  purpose?: string;
  action: Action;
  /** The resource, or for `create` the container that the resource is created in. */
  resource: string;
  /** All containers of the resource, direct and indirect. LWS containment does not follow from the URL. */
  containers: readonly string[];
  /** Types from the `rel="type"` links of the resource, or for `create` those of the new resource. */
  types: readonly string[];
  /** Media type of the resource, or for `create` that of the new resource, without parameters. */
  format?: string;
  /** Milliseconds since the epoch. */
  now: number;
}
