import type { AccessQuery, Constraint, ParsedAccess, Permission, Refinement, Target } from '../src/index.js';
import { ACTIONS, PUBLIC_AGENT } from '../src/index.js';

/** A small seeded generator (mulberry32), so a failing case can be repeated. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6D2B79F5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ROOT = 'https://storage.example/root/';
const AGENTS = [ 'https://id.example/a', 'https://id.example/b' ];
const CLIENTS = [ 'https://app.example/1', 'https://app.example/2' ];
const PURPOSES = [ 'https://purpose.example/care', 'https://purpose.example/research' ];
const TYPES = [ 'https://type.example/Song', 'https://type.example/Playlist' ];
const FORMATS = [ 'text/plain', 'application/json' ];
const CONTAINERS = [ ROOT, `${ROOT}x/`, `${ROOT}x/y/` ];
const NOW = Date.UTC(2027, 0, 1);

/** Grants and queries drawn from few values, so that conditions are often met and often just not met. */
export function scenarios(count: number, seed = 1): { grant: ParsedAccess; query: AccessQuery }[] {
  const next = random(seed);
  const chance = (p: number): boolean => next() < p;
  const pick = <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!;
  const some = <T>(values: readonly T[]): T[] => {
    const chosen = values.filter(() => chance(0.5));
    return chosen.length > 0 ? chosen : [ pick(values) ];
  };
  const refinement = (): Refinement => chance(0.5) ?
    { operand: 'type', operator: pick([ 'isAnyOf', 'isAllOf', 'isNoneOf' ]), values: some(TYPES) } :
    { operand: 'format', operator: pick([ 'isAnyOf', 'isNoneOf' ]), values: some(FORMATS) };
  const target = (): Target => chance(0.3) ?
    { kind: 'resource', uri: pick([ ...CONTAINERS, `${ROOT}x/y/z` ]) } :
    { kind: 'collection', container: pick(CONTAINERS), refinements: chance(0.4) ? [ refinement() ] : []};
  const constraint = (): Constraint => {
    const operand = pick([ 'client', 'purpose', 'dateTime' ] as const);
    return operand === 'dateTime' ?
      { operand, operator: pick([ 'lt', 'lteq', 'gt', 'gteq' ]), epochMs: NOW + pick([ -1, 0, 1 ]) } :
      { operand, operator: pick([ 'isAnyOf', 'isNoneOf' ]), values: some(operand === 'client' ? CLIENTS : PURPOSES) };
  };
  const permission = (): Permission => ({
    assigner: 'https://id.example/owner',
    assignee: pick([ ...AGENTS, PUBLIC_AGENT ]),
    actions: some(ACTIONS),
    targets: Array.from({ length: chance(0.3) ? 2 : 1 }, target),
    constraints: Array.from({ length: pick([ 0, 0, 1, 2 ]) }, constraint),
  });
  return Array.from({ length: count }, () => {
    const depth = pick([ 0, 1, 2, 3 ]);
    return {
      grant: {
        type: 'AccessGrant' as const,
        storage: 'https://storage.example/',
        permissions: Array.from({ length: chance(0.3) ? 2 : 1 }, permission),
      },
      query: {
        subject: chance(0.1) ? undefined : pick(AGENTS),
        client: chance(0.2) ? undefined : pick(CLIENTS),
        purpose: chance(0.2) ? undefined : pick(PURPOSES),
        action: pick(ACTIONS),
        resource: depth < 3 ? CONTAINERS[depth]! : `${ROOT}x/y/z`,
        containers: CONTAINERS.slice(0, depth),
        types: chance(0.3) ? [] : some(TYPES),
        format: chance(0.3) ? undefined : pick(FORMATS),
        now: NOW,
      },
    };
  });
}
