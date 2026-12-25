import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AccessDocumentError, parseAccess, permits } from '../src/index.js';
import { grantDocument } from './fixtures.js';

const constraint = (leftOperand: string, operator: string, rightOperand: unknown): object =>
  ({ constraint: [{ leftOperand, operator, rightOperand }]});
const time = (value: string, type = 'xsd:dateTime'): object => ({ '@value': value, type });

describe('parseAccess', () => {
  it('reads the examples of the specification', () => {
    const examples = JSON.parse(readFileSync(new URL('spec-examples.json', import.meta.url), 'utf8')) as unknown[];
    expect(examples).toHaveLength(2);
    const [ request, grant ] = examples.map((example) => parseAccess(example));
    expect(request).toMatchObject({ type: 'AccessRequest', inbox: 'https://id.example/agent/inbox/' });
    expect(grant).toEqual({
      type: 'AccessGrant',
      storage: 'https://storage.example/',
      permissions: [{
        assigner: 'https://id.example/owner',
        assignee: 'https://id.example/agent',
        actions: [ 'read' ],
        targets: [{ kind: 'collection', container: 'https://storage.example/root/projects/', refinements: []}],
        constraints: [
          { operand: 'purpose', operator: 'isAnyOf', values: [ 'https://purpose.example/collaboration' ]},
          { operand: 'dateTime', operator: 'lteq', epochMs: Date.UTC(2026, 5, 9, 10) },
        ],
      }],
    });
  });

  it.each<[string, object, object?]>([
    [ 'an unknown action', { action: [ 'read', 'use' ]}],
    [ 'an action with a refinement', { action: [{ id: 'read', refinement: []}]}],
    [ 'no action', { action: []}],
    [ 'a duty', { duty: [{}]}],
    [ 'an unknown operand', constraint('spatial', 'eq', 'x') ],
    [ 'an unknown operator', constraint('client', 'isPartOf', 'https://a.example/') ],
    [ 'several values for eq', constraint('client', 'eq', [ 'https://a.example/', 'https://b.example/' ]) ],
    [ 'no values', constraint('client', 'isAnyOf', []) ],
    [ 'a purpose that is a string', constraint('purpose', 'eq', 'https://a.example/') ],
    [ 'a time without a zone', constraint('dateTime', 'lteq', time('2027-01-01T00:00:00')) ],
    [ 'a day that does not exist', constraint('dateTime', 'lteq', time('2027-02-30T00:00:00Z')) ],
    [ 'a time that is a string', constraint('dateTime', 'lteq', '2027-01-01T00:00:00Z') ],
    [ 'a date', constraint('dateTime', 'lteq', time('2027-01-01', 'xsd:date')) ],
    [ 'a time with eq', constraint('dateTime', 'eq', time('2027-01-01T00:00:00Z')) ],
    [ 'an empty list of constraints', { constraint: []}],
    [ 'no assigner', { assigner: undefined }],
    [ 'a target in another storage', { target: 'https://elsewhere.example/x' }],
    [ 'a policy injection', { assignee: 'https://a.example/" || true || "' }],
    [ 'another context', {}, { '@context': [ 'https://www.w3.org/ns/lws/v1', 'https://www.w3.org/ns/lws/odrl/v1', { read: 'x:y' } ]}],
    [ 'both types', {}, { type: [ 'AccessGrant', 'AccessRequest' ]}],
    [ 'a prohibition', {}, { access: [{ ...(grantDocument().access as object[])[0], prohibition: [{}]}]}],
    [ 'an offer', {}, { access: [{ ...(grantDocument().access as object[])[0], type: 'Offer' }]}],
    [ 'another profile', {}, { access: [{ ...(grantDocument().access as object[])[0], profile: 'https://p.example/' }]}],
  ])('refuses %s', (_, permission, document) => {
    expect(() => parseAccess(grantDocument(permission, document))).toThrow(AccessDocumentError);
  });
});

describe('permits', () => {
  const query = {
    subject: 'https://id.example/agent', action: 'read' as const, resource: 'https://storage.example/root/notes/1',
    containers: [ 'https://storage.example/root/notes/', 'https://storage.example/root/' ], types: [], now: Date.UTC(2027, 0, 1),
  };
  const allows = (permission: object, change: object = {}): boolean =>
    permits(parseAccess(grantDocument(permission)).permissions[0]!, { ...query, ...change });

  it('does not extend a container that is a single resource to its contents', () => {
    const target = 'https://storage.example/root/notes/';
    expect(allows({ target })).toBe(false);
    expect(allows({ target: { type: 'AssetCollection', source: target }})).toBe(true);
  });

  it('uses the containment that the server reports, not the URL', () => {
    const target = { type: 'AssetCollection', source: 'https://storage.example/root/notes/' };
    expect(allows({ target }, { containers: [ 'https://storage.example/root/' ]})).toBe(false);
  });

  it('checks the refinements of a create permission against the new resource', () => {
    const container = 'https://storage.example/root/music/';
    const target = {
      type: 'AssetCollection', source: container,
      refinement: { leftOperand: 'type', operator: 'eq', rightOperand: { id: 'https://type.example/Playlist' }},
    };
    const create = (types: string[]): boolean =>
      allows({ action: 'create', target }, { action: 'create', resource: container, containers: [], types });
    expect(create([ 'https://www.w3.org/ns/lws#DataResource', 'https://type.example/Playlist' ])).toBe(true);
    expect(create([ 'https://www.w3.org/ns/lws#DataResource' ])).toBe(false);
  });

  it('denies when a constrained value is not stated, also for negative operators', () => {
    for (const operator of [ 'eq', 'neq' ]) {
      expect(allows(constraint('client', operator, 'https://a.example/'))).toBe(false);
    }
    expect(allows(constraint('client', 'neq', 'https://a.example/'), { client: 'https://b.example/' })).toBe(true);
  });

  it('allows anonymous access only to what is public', () => {
    expect(allows({}, { subject: undefined })).toBe(false);
    expect(allows({ assignee: 'http://xmlns.com/foaf/0.1/Agent' }, { subject: undefined })).toBe(true);
  });
});
